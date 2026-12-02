"""Lazy access to the Agent speech modules that moved in v0.23.6."""

from importlib import import_module

_MODULES = {
    "transcriber": ("speech.transcription.transcriber", "tools.transcription_tools"),
    "streaming": ("speech.transcription.streaming", "tools.transcription_streaming"),
    "lease": ("speech.transcription.lease", "tools.stt_lease"),
    "voice_mode": ("speech.voice.mode", "tools.voice_mode"),
    "voice_transcript": ("speech.voice_mode_transcript", "tools.voice_mode_transcript"),
    "text_normalize": ("speech.synthesis.text_normalize", "tools.tts_text_normalize"),
}


def agent_speech(module: str):
    current, legacy = _MODULES[module]
    try:
        return import_module(current)
    except ModuleNotFoundError as error:
        if error.name != current and not current.startswith(f"{error.name}."):
            raise
    return import_module(legacy)
