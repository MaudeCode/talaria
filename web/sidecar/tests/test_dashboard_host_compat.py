"""Only the actual Agent can prove its per-profile executable host and cached-app admission ABI."""
import pathlib
import subprocess

import pytest

from conftest import AGENT_DIR, AGENT_PYTHON, agent_script, isolated_env, requires_agent, share_pm_store


def run_probe(tmp_path, scenario):
    home = tmp_path / '.hermes'
    home.mkdir()
    offline = share_pm_store(home)
    result = subprocess.run([AGENT_PYTHON, str(pathlib.Path(__file__).with_name('probe_dashboard_plugins.py')), str(AGENT_DIR), scenario],
                            env=isolated_env(home, **offline), capture_output=True, text=True, timeout=90)
    assert result.returncode == 0, result.stdout + result.stderr


@requires_agent
def test_native_dashboard_host_profile_and_request_admission(tmp_path):
    run_probe(tmp_path, 'hosts')


@requires_agent
def test_native_dashboard_serves_an_updated_sibling_module_on_the_next_request(tmp_path):
    run_probe(tmp_path, 'sibling')


@requires_agent
@pytest.mark.pm_store
@pytest.mark.parametrize('switch', ['off', 'on'])
def test_native_dashboard_toggle_runs_the_agent_admission(tmp_path, switch):
    run_probe(tmp_path, 'toggle-' + switch)


@requires_agent
def test_native_dashboard_refusal_classes_match_the_agent(tmp_path):
    # The fast dashboard router test owns refusal serialization and rollback. Here the installed
    # Agent supplies the real exception classes, with no package-manager transaction.
    home = tmp_path / '.hermes'
    home.mkdir()
    agent_script(home, """
from hermes_cli import plugins_admission, plugins_cmd
from talaria_sidecar.methods.dashboard_plugins import _toggle_refusals

assert set(_toggle_refusals()) == {plugins_cmd.PluginOperationError, plugins_admission.AdmissionRefused}
""")
