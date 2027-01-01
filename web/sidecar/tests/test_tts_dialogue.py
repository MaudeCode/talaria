"""TAL-2907: ``tts.dialogue_stream`` / ``tts.dialogue_push`` over a scripted ElevenLabs Text to Dialogue socket, and
TAL-3139's Text to Speech socket for Flash and Turbo v2.5.

The Agent's config, key resolver and read-aloud script are fake modules and the socket is in-process, so the protocol, keep-alive and
every exit are observable without a network or an account. The installed Agent's ``websockets`` client, key resolver
and TLS context on a real local socket are ``test_tts_compatibility``'s.
"""
import json
import queue
import threading
import types

import pytest

from conftest import EVENT_CEILING, fake_module
from talaria_sidecar.errors import Cancelled, InvalidParams, RpcError
from talaria_sidecar.methods import build_methods

SECRET = 'synthetic-eleven-key'


class Clock:
    """Monotonic time that moves only while the stream waits on its socket."""

    def __init__(self):
        self.now = 1000.0

    def monotonic(self):
        return self.now


class FakeSocket:
    """ElevenLabs' side: records what the sidecar sends and answers with scripted messages."""

    def __init__(self, clock):
        self.clock = clock
        self.sent = []
        self.inbox = queue.Queue()
        self.closed = threading.Event()
        self.idle = threading.Event()

    def send(self, text):
        self.sent.append(json.loads(text))

    def recv(self, timeout):
        try:
            message = self.inbox.get(timeout=0.01)
        except queue.Empty:
            self.clock.now += timeout
            self.idle.set()
            return None
        if isinstance(message, Exception):
            from talaria_sidecar.methods.tts_dialogue import Closed
            raise Closed() from message
        return message

    def close(self):
        self.closed.set()

    def answer(self, **message):
        self.inbox.put(json.dumps(message))

    def drop(self, reason):
        """ElevenLabs closes the socket, as the ``websockets`` client reports it."""
        self.inbox.put(Exception(reason))


class Ctx:
    def __init__(self):
        self.frames = []
        self.ready = threading.Event()
        self.cancel = threading.Event()

    def emit(self, event, data=None):
        self.frames.append((event, data))
        if event == 'ready':
            self.ready.set()

    def check_cancelled(self):
        if self.cancel.is_set():
            raise Cancelled()


@pytest.fixture
def dialogue(monkeypatch, tmp_path):
    """Fake Agent tts config and key resolver, a fake socket per connect, and a runner for the stream call."""
    state = {'config': {'provider': 'elevenlabs', 'elevenlabs': {'voice_id': 'voice-a', 'model_id': 'eleven_v4_turbo'}},
             'env': {'ELEVENLABS_API_KEY': SECRET}, 'connects': [], 'clock': Clock()}
    tool = fake_module(monkeypatch, 'tools.tts_tool')
    tool._load_tts_config = lambda: state['config']
    tool._get_provider = lambda config: (config.get('provider') or 'edge').lower().strip()
    tool._resolve_provider_key = lambda env_var, provider: state['env'].get(env_var, '')
    fake_module(monkeypatch, 'hermes_cli.setup_tts', _TTS_API_KEY_PROVIDERS={'elevenlabs': (('ELEVENLABS_API_KEY',), 'ELEVENLABS_API_KEY', '', '', '')})
    # The Agent's read-aloud script, reduced to dropping bold markers.
    fake_module(monkeypatch, 'speech.synthesis.text_normalize', prepare_spoken_text=lambda text: text.replace('**', '').strip())
    from talaria_sidecar.methods import tts_dialogue

    def connect(url, key):
        socket = FakeSocket(state['clock'])
        state['connects'].append((url, key, socket))
        return socket

    monkeypatch.setattr(tts_dialogue, 'scoped_home', lambda home: __import__('contextlib').nullcontext(home))
    monkeypatch.setattr(tts_dialogue, 'connect', connect)
    monkeypatch.setattr(tts_dialogue, 'time', state['clock'])
    methods = build_methods(types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    threads = []

    def start(**params):
        """Run ``tts.dialogue_stream`` on a thread; returns its context, socket and outcome once it is ready."""
        ctx, outcome = Ctx(), {}

        def call():
            try:
                outcome['result'] = methods['tts.dialogue_stream'](ctx, {'profile_home': str(tmp_path), **params})
            except BaseException as error:  # noqa: BLE001 - the test asserts on it
                outcome['error'] = error

        thread = threading.Thread(target=call, daemon=True)
        threads.append((ctx, thread))
        thread.start()
        assert ctx.ready.wait(EVENT_CEILING), outcome
        stream_id = ctx.frames[0][1]['stream_id']
        push = lambda **params: methods['tts.dialogue_push'](None, {'stream_id': stream_id, **params})  # noqa: E731
        return types.SimpleNamespace(ctx=ctx, socket=state['connects'][-1][2], outcome=outcome, thread=thread,
                                     push=push, stream_id=stream_id)

    state['start'] = start
    state['methods'] = methods
    yield state
    for ctx, thread in threads:
        ctx.cancel.set()
        thread.join(EVENT_CEILING)


def test_a_reply_is_pushed_sentence_by_sentence_and_its_audio_relayed_in_order(dialogue):
    stream = dialogue['start']()
    url, key, socket = dialogue['connects'][0]
    assert url == 'wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input?model_id=eleven_v4_turbo&output_format=mp3_44100_128'
    assert key == SECRET
    assert socket.sent == [{'voices': ['voice-a']}]
    stream.push(text='First sentence.')
    socket.answer(audio='QQ==')
    stream.push(text='Second sentence.')
    socket.answer(audio='Qg==', alignment=None)
    stream.push(end=True)
    socket.answer(is_final=True)
    stream.thread.join(EVENT_CEILING)
    assert stream.outcome == {'result': {'audio_chunks': 2}}
    assert socket.sent == [
        {'voices': ['voice-a']},
        {'inputs': [{'text': 'First sentence.', 'voice_id': 'voice-a'}]}, {'flush': True},
        {'inputs': [{'text': 'Second sentence.', 'voice_id': 'voice-a'}]}, {'flush': True},
        {'close_socket': True},
    ]
    assert stream.ctx.frames[1:] == [('audio', {'audio_b64': 'QQ=='}), ('audio', {'audio_b64': 'Qg=='})]
    assert socket.closed.is_set()
    # The finished stream's id no longer takes text.
    with pytest.raises(RpcError) as refused:
        stream.push(text='Too late.')
    assert refused.value.data['condition'] == 'tts_dialogue_closed'


@pytest.mark.parametrize('model, keep_alive', [('eleven_v4_turbo', {'keep_alive': True}), ('eleven_flash_v2_5', {'text': ' '})])
def test_an_idle_stream_keeps_the_socket_alive_before_elevenlabs_closes_it_at_20_seconds(dialogue, model, keep_alive):
    dialogue['config']['elevenlabs']['model_id'] = model
    stream = dialogue['start']()
    opened = dialogue['clock'].now
    while keep_alive not in stream.socket.sent[1:]:
        stream.socket.idle.clear()
        assert stream.socket.idle.wait(EVENT_CEILING)
    assert dialogue['clock'].now - opened < 20
    assert stream.socket.sent[-1] == keep_alive


def test_each_pushed_text_is_spoken_as_the_agents_read_aloud_script(dialogue):
    """TAL-3139: the server pushes the reply as written; nothing a script leaves empty reaches ElevenLabs."""
    stream = dialogue['start']()
    stream.push(text='**Bold** move.')
    stream.push(text='**')
    stream.push(end=True)
    assert stream.socket.sent[1:] == [{'inputs': [{'text': 'Bold move.', 'voice_id': 'voice-a'}]}, {'flush': True}, {'close_socket': True}]


@pytest.mark.parametrize('model', ['eleven_flash_v2_5', 'eleven_turbo_v2_5'])
def test_flash_and_turbo_v2_5_speak_word_by_word_over_text_to_speech(dialogue, model):
    """TAL-3139: ElevenLabs speaks once 50 characters wait, or at once when a flush asks; ``isFinal`` ends the stream."""
    dialogue['config']['elevenlabs']['model_id'] = model
    stream = dialogue['start']()
    url, _key, socket = dialogue['connects'][0]
    assert url == f'wss://api.elevenlabs.io/v1/text-to-speech/voice-a/stream-input?model_id={model}&output_format=mp3_44100_128'
    assert socket.sent == [{'text': ' ', 'generation_config': {'chunk_length_schedule': [50, 90, 120, 150]}}]
    stream.push(text='Sure, **the')
    stream.push(text='logs**', flush=True)
    socket.answer(audio='QQ==', isFinal=None)
    stream.push(text='are clean.', end=True)
    socket.answer(audio='Qg==')
    socket.answer(isFinal=True)
    stream.thread.join(EVENT_CEILING)
    assert stream.outcome == {'result': {'audio_chunks': 2}}
    assert socket.sent[1:] == [
        {'text': 'Sure, the ', 'try_trigger_generation': True},
        {'text': 'logs ', 'try_trigger_generation': True}, {'text': ' ', 'flush': True},
        {'text': 'are clean. ', 'try_trigger_generation': True}, {'text': ''},
    ]
    assert stream.ctx.frames[1:] == [('audio', {'audio_b64': 'QQ=='}), ('audio', {'audio_b64': 'Qg=='})]
    assert socket.closed.is_set()


@pytest.mark.parametrize('model, path', [('eleven_v4_turbo', 'text-to-dialogue'), ('eleven_flash_v2_5', 'text-to-speech/voice-a')])
def test_a_pcm_stream_asks_elevenlabs_for_24_khz_pcm(dialogue, model, path):
    """TAL-3141: Talk mode plays raw PCM without decoding MP3 frames."""
    dialogue['config']['elevenlabs']['model_id'] = model
    dialogue['start'](output_format='pcm_24000')
    assert dialogue['connects'][0][0] == f'wss://api.elevenlabs.io/v1/{path}/stream-input?model_id={model}&output_format=pcm_24000'


def test_an_unknown_output_format_is_refused_before_any_socket(dialogue, monkeypatch):
    from talaria_sidecar.methods import tts_dialogue

    # An open socket would wait for ElevenLabs forever: opening one fails the test at once.
    monkeypatch.setattr(tts_dialogue, 'connect', lambda url, key: pytest.fail(f'opened {url}'))
    with pytest.raises(InvalidParams):
        dialogue['methods']['tts.dialogue_stream'](Ctx(), {'profile_home': 'unused', 'output_format': 'ulaw_8000'})


def test_a_cancel_closes_the_socket_and_releases_the_stream(dialogue):
    stream = dialogue['start']()
    stream.push(text='Interrupted.')
    stream.ctx.cancel.set()
    stream.thread.join(EVENT_CEILING)
    assert stream.outcome['error'].data['condition'] == 'cancelled'
    assert stream.socket.closed.is_set()
    assert {'close_socket': True} not in stream.socket.sent
    with pytest.raises(RpcError) as refused:
        stream.push(text='After the cancel.')
    assert refused.value.data['condition'] == 'tts_dialogue_closed'


def test_an_elevenlabs_error_fails_the_stream_and_closes_the_socket(dialogue):
    stream = dialogue['start']()
    stream.socket.answer(message='The synthesis backend is overloaded', error='internal_error', code=1011)
    stream.thread.join(EVENT_CEILING)
    error = stream.outcome['error']
    assert error.data['condition'] == 'tts_failed' and 'overloaded' in str(error)
    assert SECRET not in str(error)
    assert stream.socket.closed.is_set()


@pytest.mark.parametrize('case, condition', [
    ('quota error', 'tts_quota_exceeded'),
    ('key error', 'tts_auth_failed'),
    ('quota close', 'tts_quota_exceeded'),
])
def test_an_elevenlabs_refusal_no_retry_fixes_is_named_without_its_message(dialogue, case, condition):
    """TAL-3085: ElevenLabs refuses a used-up quota or a bad key on the socket, or closes it with the reason."""
    stream = dialogue['start']()
    if case == 'quota error':
        stream.socket.answer(message='You have 0 credits remaining, while 21 credits are required', error='quota_exceeded', code=1008)
    elif case == 'key error':
        stream.socket.answer(message='Invalid API key', error='authentication_required', code=1008)
    else:
        stream.socket.drop('received 1008 (policy violation) quota_exceeded; then sent 1008 (policy violation) quota_exceeded')
    stream.thread.join(EVENT_CEILING)
    error = stream.outcome['error']
    assert error.data['condition'] == condition
    assert not any(detail in str(error) for detail in ('credits', 'Invalid API key', '1008', SECRET))
    assert stream.socket.closed.is_set()


def test_a_socket_elevenlabs_refuses_with_401_is_an_auth_failure(dialogue, monkeypatch):
    from talaria_sidecar.methods import tts_dialogue

    def refuse(url, key):
        raise ConnectionRefusedError('server rejected WebSocket connection: HTTP 401')

    monkeypatch.setattr(tts_dialogue, 'connect', refuse)
    with pytest.raises(RpcError) as error:
        dialogue['methods']['tts.dialogue_stream'](Ctx(), {'profile_home': 'unused'})
    assert error.value.data['condition'] == 'tts_auth_failed'
    assert 'HTTP 401' not in str(error.value)


@pytest.mark.parametrize('case, eleven, expected', [
    ('wss_url', {'wss_url': 'ws://127.0.0.1:9/'}, 'ws://127.0.0.1:9/v1/text-to-dialogue/stream-input'),
    ('base_url', {'base_url': 'https://eu.example/'}, 'wss://eu.example/v1/text-to-dialogue/stream-input'),
    ('wss_url over base_url', {'base_url': 'https://eu.example', 'wss_url': 'wss://ws.example'}, 'wss://ws.example/v1/text-to-dialogue/stream-input'),
])
def test_the_socket_host_follows_the_profiles_elevenlabs_endpoint(dialogue, case, eleven, expected):
    dialogue['config']['elevenlabs'].update(eleven)
    dialogue['start']()
    assert dialogue['connects'][0][0].split('?')[0] == expected


@pytest.mark.parametrize('case', ['edge engine', 'multilingual v2', 'no key', 'http wss_url'])
def test_the_stream_is_refused_before_any_socket_unless_elevenlabs_speaks_a_streaming_model_with_a_key(dialogue, case):
    config, eleven = dialogue['config'], dialogue['config']['elevenlabs']
    if case == 'edge engine':
        config['provider'] = 'edge'
    elif case == 'multilingual v2':
        eleven['model_id'] = 'eleven_multilingual_v2'
    elif case == 'no key':
        dialogue['env'].clear()
    else:
        eleven['wss_url'] = 'https://not-a-socket.example'
    with pytest.raises(RpcError) as refused:
        dialogue['methods']['tts.dialogue_stream'](Ctx(), {'profile_home': 'unused'})
    assert refused.value.data['condition'] == 'tts_dialogue_unavailable'
    assert dialogue['connects'] == []
