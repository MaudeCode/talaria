"""Native offer policy stays Agent-owned across supported releases."""
from pathlib import Path

from conftest import AGENT_DIR, isolated_env, requires_agent, run_agent


@requires_agent
def test_native_connector_offer_schedule_and_claim_once(tmp_path):
    probe = Path(__file__).with_name('probe_connector_offer.py')
    result = run_agent([str(probe), str(AGENT_DIR)],
                       env=isolated_env(tmp_path / 'agent'), capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr
