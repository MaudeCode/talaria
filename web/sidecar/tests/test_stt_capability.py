"""``stt.capability`` reports the provider the Agent's own transcription would run (TAL-786, TAL-3195)."""

from __future__ import annotations

import subprocess

import pytest

from conftest import AGENT_DIR, AGENT_PYTHON, SidecarProcess, fake_module, isolated_env, requires_agent
from talaria_sidecar.methods import stt

# Synthetic credentials and a local command: every built-in the old hand-rolled resolver knew,
# plus deepinfra, which it did not.
STT_ENV = {
    "HERMES_LOCAL_STT_COMMAND": "echo hi > {output_dir}/out.txt",
    "OPENAI_API_KEY": "sk-synthetic-openai",
    "DEEPINFRA_API_KEY": "synthetic-deepinfra",
}


def agent_provider(hermes_home) -> str:
    """The provider the Agent itself would transcribe with for ``hermes_home`` (its action resolver where it has one)."""
    script = (
        "from talaria_sidecar.agent_speech import agent_speech; transcriber = agent_speech('transcriber'); "
        "resolve = getattr(transcriber, '_action_provider', transcriber._get_provider); "
        "print(resolve(transcriber._load_stt_config()))"
    )
    env = isolated_env(hermes_home, **STT_ENV)
    done = subprocess.run([AGENT_PYTHON, "-c", script], cwd=str(AGENT_DIR), env=env, capture_output=True, text=True, timeout=60, check=True)
    return done.stdout.strip().splitlines()[-1]


COMMAND_PROVIDER = "stt:\n  provider: mycmd\n  providers:\n    mycmd:\n      type: command\n      command: echo hi > {output_dir}/out.txt\n"


@requires_agent
@pytest.mark.parametrize(
    ("config", "expected"),
    [
        ("stt:\n  provider: local_command\n", {"available": True, "provider": "local_command", "streaming": False, "warm_supported": False}),
        ("stt:\n  provider: deepinfra\n", {"available": True, "provider": "deepinfra", "streaming": False, "warm_supported": False}),
        (COMMAND_PROVIDER, {"available": True, "provider": "mycmd", "streaming": False, "warm_supported": False}),
        # The Agent passes an unknown name through; stt.transcribe fails it as not registered.
        ("stt:\n  provider: not-registered\n", {"available": False, "provider": "not-registered", "streaming": False, "warm_supported": False}),
        ("stt:\n  enabled: false\n", {"available": False, "provider": "none", "streaming": False, "warm_supported": False}),
        ("", None),  # auto-detect: whatever the Agent picks
    ],
)
def test_capability_matches_agent_provider(hermes_home, config, expected):
    (hermes_home / "config.yaml").write_text(config)
    if expected is None:
        provider = agent_provider(hermes_home)
        expected = {"available": True, "provider": provider, "streaming": False, "warm_supported": provider == "local"}
    sidecar = SidecarProcess(hermes_home, env=STT_ENV)
    try:
        result = sidecar.result("stt.capability", {"profile_home": str(hermes_home)})
    finally:
        sidecar.close()
    assert result == expected


def _transcriber(monkeypatch, **resolvers) -> list:
    """A stand-in Agent transcriber whose status resolution answers "none" (Local Whisper not installed yet), with
    ``resolvers`` on top. Returns the calls its install and transcription paths saw, which a probe must never reach."""
    installs: list = []
    fake_module(
        monkeypatch, "speech.transcription.transcriber",
        _load_stt_config=lambda: {},
        _get_provider=lambda config: "none",
        BUILTIN_STT_PROVIDERS=("local", "openai"),
        _resolve_command_stt_provider_config=lambda provider, config: None,
        _try_lazy_install_stt=lambda: installs.append("install"),
        transcribe_audio=lambda *args, **kwargs: installs.append("transcribe"),
        **resolvers,
    )
    return installs


def test_capability_counts_local_whisper_that_installs_on_first_use(monkeypatch) -> None:
    installs = _transcriber(monkeypatch, _action_provider=lambda config: "local")
    assert stt.capability() == (True, "local")
    assert installs == []


def test_capability_without_an_action_resolver_keeps_status_resolution(monkeypatch) -> None:
    installs = _transcriber(monkeypatch)
    assert stt.capability() == (False, "none")
    assert installs == []
