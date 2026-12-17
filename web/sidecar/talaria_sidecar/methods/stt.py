"""``stt.*``: speech-to-text through the Agent's transcription helpers."""

from __future__ import annotations

import base64
import logging
import re
import secrets
import tempfile
import threading
from pathlib import Path

from ..agent_speech import agent_speech
from ..errors import InvalidParams, RpcError
from ..home import profile_home_param, scoped_home
from ..rpc import CallContext

log = logging.getLogger("talaria_sidecar.stt")


def capability() -> tuple[bool, str]:
    """The provider the Agent's own resolver would transcribe with, so the client never disagrees with ``stt.transcribe``.

    ``_action_provider`` (Agent v1.0.3+) is what ``transcribe_audio`` runs: it counts a Local Whisper that installs on
    first use without installing it (TAL-3195); older Agents only have ``_get_provider``. Both pass an unknown explicit
    name through, so availability takes the Agent's ``check_voice_requirements`` bar: a built-in, a
    ``stt.providers.<name>`` command, or an available plugin. An unset selection is labelled with the Agent's picker
    value, ``auto_stt_provider``, so the managed route reads ``nous`` rather than its ``openai`` backend (TAL-3208)."""
    try:
        transcriber = agent_speech("transcriber")
        stt_config = transcriber._load_stt_config()
        resolve = getattr(transcriber, "_action_provider", transcriber._get_provider)
        provider = str(resolve(stt_config) or "none")
        if provider == "none":
            return False, "none"
        available = (provider in transcriber.BUILTIN_STT_PROVIDERS
                     or transcriber._resolve_command_stt_provider_config(provider, stt_config) is not None
                     or agent_speech("voice_mode")._check_plugin_stt_provider(provider))
        auto_label = getattr(transcriber, "auto_stt_provider", None)
        label = str((auto_label and auto_label(stt_config)) or provider)
    except Exception:  # noqa: BLE001 - an Agent without STT, or a broken STT config
        return False, "none"
    return bool(available), label


def streaming_available() -> bool:
    """``stt.streaming`` is on and the provider has a live wire with credentials (False on an Agent without one)."""
    try:
        return bool(agent_speech("streaming").streaming_available())
    except Exception:  # noqa: BLE001 - an Agent without live STT, or a broken STT config
        return False


def dictation(transcript: str) -> dict:
    """The transcript, emptied with ``filtered`` when it is a phrase Whisper invents on silent audio (TAL-917).

    The Agent's ``transcribe_recording`` filter, without its voice-mode tagging."""
    is_whisper_hallucination = agent_speech("voice_transcript").is_whisper_hallucination

    transcript = transcript.strip()
    if transcript and is_whisper_hallucination(transcript):
        return {"transcript": "", "filtered": True}
    return {"transcript": transcript, "filtered": False}


def warm() -> dict:
    """Pre-load the profile's local engine so the next ``stt.transcribe`` starts hot (TAL-916); a no-op for remote providers.

    Blocking: a first use downloads and loads the model. The Agent's warmer never raises."""
    result = agent_speech("lease").warm_stt_provider()
    out = {"provider": str(result.get("provider") or "none"), "warmed": bool(result.get("warmed")), "action": str(result.get("action") or "noop")}
    if result.get("error"):
        out["error"] = str(result["error"])
    return out


# Open live sessions by stream id: the ``stt.stream`` call owns each entry and removes it on every exit.
_STREAMS: dict[str, tuple[object, threading.Event]] = {}
_STREAMS_LOCK = threading.Lock()


def open_stream(ctx: CallContext):
    """The profile's live session relaying partials as ``partial`` frames, or None (run under the profile's home).

    ``capability`` first, so a plugin provider is discovered before the session opens."""
    available, _ = capability()
    if not (available and streaming_available()):
        return None
    return agent_speech("streaming").open_streaming_session(on_partial=lambda text: ctx.emit("partial", {"text": text}))


def _park(ctx: CallContext, event: threading.Event) -> None:
    """Wait until ``event`` is set or the call is cancelled, raising ``Cancelled`` for the latter. The cancel's waker
    sets ``event`` too, so neither wakes on a timed tick (TAL-3137)."""
    ctx.cancel_event.add_waker(event.set)
    event.wait()
    ctx.check_cancelled()


def run_stream(ctx: CallContext, session, sample_rate: int) -> dict:
    """Announce the session's id, wait for ``stt.stream_audio`` to end the audio, and return its final transcript.

    The session's worker keeps the opener's profile context; every exit other than a final cancels it."""
    ended = threading.Event()
    stream_id = secrets.token_urlsafe(16)
    with _STREAMS_LOCK:
        _STREAMS[stream_id] = (session, ended)
    try:
        session.set_input_rate(sample_rate)
        ctx.emit("ready", {"stream_id": stream_id})
        _park(ctx, ended)
        # Finalize off this thread so a cancel still reaches the session while the provider flushes.
        result = None
        failure = None
        finalized = threading.Event()

        def finalize():
            nonlocal result, failure
            try:
                result = session.finalize()
            except BaseException as exc:
                failure = exc
            finally:
                finalized.set()

        threading.Thread(target=finalize, name="stt-stream-finalize", daemon=True).start()
        _park(ctx, finalized)
        if failure is not None:
            raise RpcError("Live transcription failed", condition="stt_failed") from failure
    except BaseException:
        session.cancel()
        raise
    finally:
        with _STREAMS_LOCK:
            _STREAMS.pop(stream_id, None)
    if not isinstance(result, dict) or not result.get("success"):
        message = str(result.get("error") or "") if isinstance(result, dict) else ""
        raise RpcError(message or "Live transcription failed", condition="stt_failed")
    return {**dictation(str(result.get("transcript") or "")), "provider": str(result.get("provider") or "")}


def stream_audio(stream_id: str, audio_b64: str, end: bool) -> dict:
    with _STREAMS_LOCK:
        entry = _STREAMS.get(stream_id)
    if entry is None:
        raise RpcError("Live transcription stream is closed", condition="stt_stream_closed")
    session, ended = entry
    if audio_b64:
        try:
            session.push_audio(base64.b64decode(audio_b64, validate=True))
        except ValueError as exc:
            raise InvalidParams("audio must be base64") from exc
    if end:
        ended.set()
    return {"ok": True}


# TAL-1608: the one message the Agent's command provider raises after a clean exit with no output file and no stdout.
# A crash quotes its stderr inside "exited with code N: ...", so only this complete single-line form counts.
_CLEAN_EMPTY = re.compile(r"command stt provider wrote no output file at \S(?:[^\r\n]*\S)? and produced no stdout\.?", re.IGNORECASE)


def transcribe(audio_b64: str, suffix: str) -> dict:
    try:
        transcribe_audio = agent_speech("transcriber").transcribe_audio
    except (ImportError, AttributeError) as exc:
        raise RpcError("Speech-to-text is unavailable on this server", condition="stt_unavailable") from exc
    try:
        data = base64.b64decode(audio_b64, validate=True)
    except Exception as exc:  # noqa: BLE001
        raise InvalidParams("audio must be base64") from exc
    suffix = suffix if suffix.startswith(".") and len(suffix) <= 8 and suffix[1:].isalnum() else ".webm"
    with tempfile.NamedTemporaryFile(prefix="talaria-stt-", suffix=suffix, delete=False) as tmp:
        path = tmp.name
        tmp.write(data)
    try:
        result = transcribe_audio(path)
    finally:
        Path(path).unlink(missing_ok=True)
    if not isinstance(result, dict) or not result.get("success"):
        message = str((result or {}).get("error") or "Transcription failed") if isinstance(result, dict) else "Transcription failed"
        if _CLEAN_EMPTY.fullmatch(message.strip()):
            return {"transcript": "", "filtered": False, "no_speech": True}
        lowered = message.lower()
        raise RpcError(message, condition="stt_unavailable" if "unavailable" in lowered or "not configured" in lowered else "stt_failed")
    return dictation(str(result.get("transcript") or ""))


def register(registry) -> None:
    @registry.method("stt.capability", scoped=True)
    def capability_(ctx: CallContext, params: dict) -> dict:
        available, provider = capability()
        streaming = available and streaming_available()
        # Only the local engine has anything resident to load; the Agent's warmer no-ops every other provider.
        warm_supported = bool(available) and provider == "local"
        return {"available": bool(available), "provider": provider, "streaming": bool(streaming), "warm_supported": warm_supported}

    @registry.method("stt.warm", scoped=True)
    def warm_(ctx: CallContext, params: dict) -> dict:
        return warm()

    @registry.method("stt.transcribe", scoped=True)
    def transcribe_(ctx: CallContext, params: dict) -> dict:
        return transcribe(str(params.get("audio_b64") or ""), str(params.get("suffix") or ".webm"))

    @registry.method("stt.stream")
    def stream_(ctx: CallContext, params: dict) -> dict:
        sample_rate = params.get("sample_rate")
        if not isinstance(sample_rate, int) or not 8000 <= sample_rate <= 48000:
            raise InvalidParams("sample_rate must be an integer from 8000 to 48000")
        # Open under the profile's home, then wait outside it: the scope is not held for the whole dictation.
        with scoped_home(profile_home_param(params)):
            session = open_stream(ctx)
        if session is None:
            raise RpcError("Live transcription is unavailable for the configured provider", condition="stt_stream_unavailable")
        return run_stream(ctx, session, sample_rate)

    @registry.method("stt.stream_audio")
    def stream_audio_(ctx: CallContext, params: dict) -> dict:
        return stream_audio(str(params.get("stream_id") or ""), str(params.get("audio_b64") or ""), bool(params.get("end")))
