"""The installed Agent's private TTS registration and profile credential scope must remain compatible."""
from pathlib import Path
import subprocess

from conftest import AGENT_DIR, AGENT_PYTHON, agent_script, isolated_env, requires_agent


@requires_agent
def test_read_aloud_normalizes_text_before_agent_startup(hermes_home):
    agent_script(hermes_home, """
from talaria_sidecar.methods.text import spoken

assert spoken('**The report is ready.**') == {'spoken_text': 'The report is ready.'}
""")


@requires_agent
def test_native_tts_providers_and_profile_credentials(tmp_path):
    probe = Path(__file__).with_name('probe_tts.py')
    result = subprocess.run([AGENT_PYTHON, str(probe), str(AGENT_DIR)],
                            env=isolated_env(tmp_path / 'agent'), capture_output=True, text=True, timeout=90)
    assert result.returncode == 0, result.stdout + result.stderr
