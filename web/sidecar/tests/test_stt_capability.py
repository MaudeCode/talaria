"""``stt.capability`` reports the provider the Agent's own transcription would run (TAL-786, TAL-3195, TAL-3208)."""

from __future__ import annotations

import json
import subprocess

import pytest

from conftest import AGENT_DIR, AGENT_PYTHON, SIDECAR_ROOT, SidecarProcess, fake_module, isolated_env, requires_agent
from talaria_sidecar.methods import stt

# Synthetic credentials and a local command: every built-in the old hand-rolled resolver knew,
# plus deepinfra, which it did not.
STT_ENV = {
    "HERMES_LOCAL_STT_COMMAND": "echo hi > {output_dir}/out.txt",
    "OPENAI_API_KEY": "sk-synthetic-openai",
    "DEEPINFRA_API_KEY": "synthetic-deepinfra",
}


def agent_provider(hermes_home) -> str:
    """The provider label the Agent itself reports for ``hermes_home``: its picker value for an unset selection, else
    what it would transcribe with (its action resolver where it has one)."""
    script = (
        "from talaria_sidecar.agent_speech import agent_speech; transcriber = agent_speech('transcriber'); "
        "resolve = getattr(transcriber, '_action_provider', transcriber._get_provider); "
        "label = getattr(transcriber, 'auto_stt_provider', lambda config: None); "
        "config = transcriber._load_stt_config(); print(label(config) or resolve(config))"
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


# TAL-3208: stub the passive probes the case needs so the release's real resolvers decide. No faster-whisper or
# local command is installed, Local Whisper is installable, and the Nous account is entitled or not. The Agent's
# install hook records any call, since resolving a capability must never install.
ACTION_SCRIPT = """
import json, sys, types
from talaria_sidecar.agent_speech import agent_speech
from talaria_sidecar.methods import Registry, stt
transcriber = agent_speech("transcriber")
transcriber._HAS_FASTER_WHISPER = False
transcriber._has_local_command = lambda: False
transcriber._local_stt_installable = lambda: True
transcriber._nous_stt_ready = lambda: sys.argv[2] == "nous"
installs = []
transcriber._try_lazy_install_stt = lambda *args, **kwargs: installs.append(args) or False
registry = Registry(types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
stt.register(registry)
result = registry.methods["stt.capability"](None, {"profile_home": sys.argv[1]})
print(json.dumps({"result": result, "installs": len(installs)}))
"""


@requires_agent
@pytest.mark.parametrize(
    ("config", "account", "expected"),
    [
        # A Groq key alone selects nothing; the action installs and runs Local Whisper, so warm it.
        ("", "none", {"available": True, "provider": "local", "streaming": False, "warm_supported": True}),
        # The managed route runs the OpenAI backend; the picker names it Nous.
        ("", "nous", {"available": True, "provider": "nous", "streaming": False, "warm_supported": False}),
        ("stt:\n  provider: groq\n", "nous", {"available": True, "provider": "groq", "streaming": False, "warm_supported": False}),
    ],
    ids=["unset-local", "unset-nous", "explicit-groq"],
)
def test_capability_reports_the_provider_the_action_runs(hermes_home, config, account, expected):
    (hermes_home / "config.yaml").write_text(config)
    env = isolated_env(hermes_home, PYTHONPATH=f"{SIDECAR_ROOT}:{AGENT_DIR}", GROQ_API_KEY="gsk-synthetic-groq")
    done = subprocess.run([AGENT_PYTHON, "-c", ACTION_SCRIPT, str(hermes_home), account], cwd=str(AGENT_DIR), env=env,
                          capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout.strip().splitlines()[-1]) == {"result": expected, "installs": 0}
