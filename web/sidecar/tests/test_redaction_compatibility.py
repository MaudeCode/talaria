"""Native PluginContext registration must reach the policy, on supported Agent releases."""
from pathlib import Path

from conftest import AGENT_DIR, isolated_env, requires_agent, run_agent


@requires_agent
def test_native_plugin_redaction_policy(tmp_path):
    probe = Path(__file__).with_name('probe_redaction.py')
    result = run_agent([str(probe), str(AGENT_DIR)],
                       env=isolated_env(tmp_path / 'agent'), capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr
