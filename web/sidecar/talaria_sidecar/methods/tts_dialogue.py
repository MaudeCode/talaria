"""``tts.dialogue_stream`` / ``tts.dialogue_push``: one ElevenLabs websocket per spoken reply (TAL-2907, TAL-3139).

Approved exception to the Agent-only speech policy, the second after TAL-2262's Edge voice: the Agent has no
ElevenLabs websocket, so the sidecar opens one with the profile's Agent config, the Agent's key resolver and TLS
context, and the Agent's ``websockets`` client. The key never leaves this process. ``tts.dialogue_stream`` owns the
socket and relays its audio as ``audio`` frames; ``tts.dialogue_push`` feeds it the reply, as the Agent's read-aloud
script. A v3 or v4 model speaks over Text to Dialogue, sentence by sentence; Flash and Turbo v2.5 over Text to Speech,
word by word, ElevenLabs choosing when to speak. TAL-3141: ``output_format`` picks MP3 or raw 24 kHz PCM.
"""
from __future__ import annotations

import json
import re
import secrets
import threading
import time
from urllib.parse import quote, urlencode

from ..errors import InvalidParams, RpcError
from ..home import profile_home_param, scoped_home
from ..rpc import CallContext
from .text import spoken
from .tts import failure

DIALOGUE_PATH = '/v1/text-to-dialogue/stream-input'
WORDS_PATH = '/v1/text-to-speech/{voice}/stream-input'
DEFAULT_WSS = 'wss://api.elevenlabs.io'
OUTPUT_FORMAT = 'mp3_44100_128'
# TAL-3141: 16-bit signed little-endian mono PCM at 24 kHz, which Talk mode plays without decoding.
OUTPUT_FORMATS = (OUTPUT_FORMAT, 'pcm_24000')
# Text to Dialogue takes only models whose id starts with eleven_v3 or eleven_v4.
DIALOGUE_MODEL = re.compile(r'eleven_v[34](?:_|$)')
# TAL-3139: Text to Speech streams these word by word, ElevenLabs speaking once this many characters wait.
WORDS_MODEL = re.compile(r'eleven_(?:flash|turbo)_v2_5$')
CHUNK_LENGTH_SCHEDULE = [50, 90, 120, 150]
# ElevenLabs closes a socket after 20 s without a client message; a tool call can be silent for longer.
KEEP_ALIVE_SECONDS = 10.0
OPEN_TIMEOUT_SECONDS = 10.0
# After the reply ends, ElevenLabs flushes the rest and answers ``is_final``; it may fall silent this long meanwhile.
FINAL_TIMEOUT_SECONDS = 60.0
# One ElevenLabs message: a base64 audio chunk is far smaller.
MAX_MESSAGE_BYTES = 8 * 1024 * 1024
MAX_PUSH_CHARS = 5000
# The Agent's ``prepare_spoken_text`` cap, which the server's ``text.spoken`` caller applies too.
SPOKEN_MAX_CHARS = 4000
_POLL_SECONDS = 0.25


class Closed(Exception):
    """The socket closed, by either side."""


class Socket:
    """The Agent's ``websockets`` sync client behind the three calls this module makes."""

    def __init__(self, connection):
        self._connection = connection

    def send(self, text: str) -> None:
        from websockets.exceptions import ConnectionClosed

        try:
            self._connection.send(text)
        except ConnectionClosed as error:
            raise Closed() from error

    def recv(self, timeout: float) -> str | bytes | None:
        """The next message, or ``None`` when none arrives within ``timeout``."""
        from websockets.exceptions import ConnectionClosed

        try:
            return self._connection.recv(timeout=timeout)
        except TimeoutError:
            return None
        except ConnectionClosed as error:
            raise Closed() from error

    def close(self) -> None:
        self._connection.close()


def connect(url: str, key: str) -> Socket:
    from websockets.sync.client import connect as ws_connect

    ssl_context = None
    if url.startswith('wss://'):
        from agent.ssl_verify import platform_ssl_context

        ssl_context = platform_ssl_context()
    return Socket(ws_connect(url, additional_headers={'xi-api-key': key}, open_timeout=OPEN_TIMEOUT_SECONDS,
                             ssl=ssl_context, max_size=MAX_MESSAGE_BYTES))


def _default_voice() -> str:
    for module in ('speech.synthesis.providers', 'tools.tts_tool_providers'):
        try:
            return str(__import__(module, fromlist=['DEFAULT_ELEVENLABS_VOICE_ID']).DEFAULT_ELEVENLABS_VOICE_ID)
        except (ImportError, AttributeError):
            continue
    return ''


def target(output_format: str = OUTPUT_FORMAT) -> tuple[str, str, str, bool]:
    """The profile's socket URL, voice, key and whether it takes words; refused unless it speaks ElevenLabs v3/v4 or
    Flash/Turbo v2.5 with a key."""
    from tools import tts_tool

    from .tts import elevenlabs_key

    config = tts_tool._load_tts_config()
    if tts_tool._get_provider(config) != 'elevenlabs':
        raise RpcError('The dialogue stream needs the ElevenLabs speech provider', condition='tts_dialogue_unavailable')
    eleven = config.get('elevenlabs')
    eleven = eleven if isinstance(eleven, dict) else {}
    model = str(eleven.get('model_id') or '').strip()
    words = bool(WORDS_MODEL.match(model))
    if not words and not DIALOGUE_MODEL.match(model):
        raise RpcError('The dialogue stream needs an ElevenLabs v3, v4, Flash v2.5 or Turbo v2.5 model',
                       condition='tts_dialogue_unavailable')
    voice = str(eleven.get('voice_id') or '').strip() or _default_voice()
    key = elevenlabs_key(tts_tool)
    if not voice or not key:
        raise RpcError('The dialogue stream needs an ElevenLabs voice and key', condition='tts_dialogue_unavailable')
    # ``wss_url``, else ``base_url`` with a ws(s) scheme as the Agent's client derives it, else ElevenLabs.
    base_url = str(eleven.get('base_url') or '').strip().rstrip('/')
    host = str(eleven.get('wss_url') or '').strip().rstrip('/') or re.sub(r'^http', 'ws', base_url) or DEFAULT_WSS
    if not host.startswith(('wss://', 'ws://')):
        raise RpcError('tts.elevenlabs.wss_url must be a ws:// or wss:// URL', condition='tts_dialogue_unavailable')
    path = WORDS_PATH.format(voice=quote(voice, safe='')) if words else DIALOGUE_PATH
    return f'{host}{path}?{urlencode({"model_id": model, "output_format": output_format})}', voice, key, words


def spoken_text(text: str) -> str:
    """TAL-3139: the Agent's read-aloud script for ``text``, as ``text.spoken`` gives it; the text as written without it."""
    try:
        text = spoken(text)['spoken_text']
    except Exception:  # noqa: BLE001 - an Agent without it speaks the text as written, as the server did
        pass
    return text[:SPOKEN_MAX_CHARS].rstrip()


class Dialogue:
    """One open socket: pushes from ``tts.dialogue_push`` and the owner's keep-alives share its send lock. ``words``:
    the Text to Speech socket, which takes text as it is written and speaks once enough waits or a flush asks."""

    def __init__(self, socket: Socket, voice: str, words: bool = False):
        self.socket = socket
        self.voice = voice
        self.words = words
        self.ended_at: float | None = None
        self.last_sent = self.last_heard = time.monotonic()
        self._lock = threading.Lock()

    def send(self, message: dict) -> None:
        with self._lock:
            self.socket.send(json.dumps(message))
            self.last_sent = time.monotonic()

    def open(self) -> None:
        if self.words:
            self.send({'text': ' ', 'generation_config': {'chunk_length_schedule': CHUNK_LENGTH_SCHEDULE}})
        else:
            self.send({'voices': [self.voice]})

    def keep_alive(self) -> None:
        self.send({'text': ' '} if self.words else {'keep_alive': True})

    def push(self, text: str, flush: bool, end: bool) -> None:
        if self.ended_at is not None:
            raise RpcError('The dialogue stream already ended', condition='tts_dialogue_closed')
        if self.words:
            if text:
                self.send({'text': f'{text} ', 'try_trigger_generation': True})
            # Words written before a tool call are spoken now, not after it.
            if flush and not end:
                self.send({'text': ' ', 'flush': True})
            if end:
                self.send({'text': ''})
        else:
            if text:
                self.send({'inputs': [{'text': text, 'voice_id': self.voice}]})
                # Each sentence is spoken now, not when ElevenLabs' buffer fills.
                self.send({'flush': True})
            if end:
                self.send({'close_socket': True})
        if end:
            self.ended_at = time.monotonic()


# Open dialogues by stream id: the ``tts.dialogue_stream`` call owns each entry and removes it on every exit.
_STREAMS: dict[str, Dialogue] = {}
_STREAMS_LOCK = threading.Lock()


def run(ctx: CallContext, dialogue: Dialogue) -> dict:
    """Announce the stream, relay its audio until ``is_final``, and close the socket on every exit."""
    stream_id = secrets.token_urlsafe(16)
    with _STREAMS_LOCK:
        _STREAMS[stream_id] = dialogue
    chunks = 0
    try:
        dialogue.open()
        ctx.emit('ready', {'stream_id': stream_id})
        while True:
            ctx.check_cancelled()
            now = time.monotonic()
            if dialogue.ended_at is None:
                if now - dialogue.last_sent >= KEEP_ALIVE_SECONDS:
                    dialogue.keep_alive()
            elif now - max(dialogue.ended_at, dialogue.last_heard) > FINAL_TIMEOUT_SECONDS:
                raise RpcError('ElevenLabs did not finish the dialogue stream', condition='tts_failed')
            raw = dialogue.socket.recv(_POLL_SECONDS)
            if raw is None:
                continue
            dialogue.last_heard = time.monotonic()
            try:
                message = json.loads(raw)
            except ValueError as error:
                raise RpcError('ElevenLabs sent an unreadable message', condition='tts_failed') from error
            if not isinstance(message, dict):
                continue
            if message.get('error'):
                raise failure(f"{message['error']}: {message.get('message') or ''}",
                              f"ElevenLabs refused the dialogue stream: {message.get('message') or message['error']}")
            audio = message.get('audio')
            if isinstance(audio, str) and audio:
                ctx.emit('audio', {'audio_b64': audio})
                chunks += 1
            # Text to Dialogue answers ``is_final``, Text to Speech ``isFinal``.
            if message.get('is_final') is True or message.get('isFinal') is True:
                return {'audio_chunks': chunks}
    except Closed as error:
        # The close reason may name the refusal (a used-up quota).
        raise failure(str(error.__cause__ or ''), 'ElevenLabs closed the dialogue stream') from error
    finally:
        with _STREAMS_LOCK:
            _STREAMS.pop(stream_id, None)
        try:
            dialogue.socket.close()
        except Exception:  # noqa: BLE001 - the socket is gone either way
            pass


def push(stream_id: str, text: str, flush: bool, end: bool) -> dict:
    with _STREAMS_LOCK:
        dialogue = _STREAMS.get(stream_id)
    if dialogue is None:
        raise RpcError('The dialogue stream is closed', condition='tts_dialogue_closed')
    try:
        dialogue.push(spoken_text(text) if text.strip() else '', flush, end)
    except Closed as error:
        raise RpcError('The dialogue stream is closed', condition='tts_dialogue_closed') from error
    return {'ok': True}


def register(registry) -> None:
    @registry.method('tts.dialogue_stream')
    def dialogue_stream_(ctx: CallContext, params: dict) -> dict:
        output_format = params.get('output_format', OUTPUT_FORMAT)
        if output_format not in OUTPUT_FORMATS:
            raise InvalidParams(f'output_format must be one of {", ".join(OUTPUT_FORMATS)}')
        # Resolve under the profile's home, then hold the socket outside it, as ``stt.stream`` does.
        with scoped_home(profile_home_param(params)):
            url, voice, key, words = target(output_format)
        try:
            socket = connect(url, key)
        except Exception as error:  # noqa: BLE001 - refused, unreachable or a bad URL: the server falls back unless refused for good
            raise failure(str(error), f'ElevenLabs dialogue stream did not open: {type(error).__name__}') from error
        return run(ctx, Dialogue(socket, voice, words))

    @registry.method('tts.dialogue_push')
    def dialogue_push_(ctx: CallContext, params: dict) -> dict:
        stream_id, text = params.get('stream_id'), params.get('text', '')
        flush, end = params.get('flush', False), params.get('end', False)
        if not isinstance(stream_id, str) or not stream_id:
            raise InvalidParams('stream_id is required')
        if not isinstance(text, str) or len(text) > MAX_PUSH_CHARS:
            raise InvalidParams(f'text must be at most {MAX_PUSH_CHARS} characters')
        if not isinstance(end, bool) or not isinstance(flush, bool):
            raise InvalidParams('flush and end must be booleans')
        return push(stream_id, text, flush, end)
