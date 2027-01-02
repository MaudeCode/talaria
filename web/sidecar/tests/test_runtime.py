"""``runtime.*`` and the transport: handshake, drift guard, cancellation."""

from __future__ import annotations

import contextlib
import os
from pathlib import Path
import subprocess
import sys
import hashlib
import json
import pytest

from agent_fork import ForkedProcess, supported
from conftest import AGENT_DIR, SidecarProcess, assert_matches, fake_module, patch_subprocess_run, requires_agent, run_agent, stub_agent_cli
from talaria_sidecar import SIDECAR_RPC_VERSION
from talaria_sidecar.runtime import read_pin


@pytest.fixture
def receipt_runtime(tmp_path, monkeypatch):
    from talaria_sidecar.runtime import AgentRuntime
    from talaria_sidecar import agent_mutation
    from types import SimpleNamespace

    root, home = tmp_path / 'agent', tmp_path / 'home'
    (root / '.git/refs/talaria/autostash/pending').mkdir(parents=True)
    (root / '.git/packed-refs').write_text('# synthetic refs\n')
    home.mkdir()
    monkeypatch.setenv('TALARIA_WEB_STATE_DIR', str(tmp_path / 'state'))
    monkeypatch.delenv('TALARIA_SIDECAR_WEB_STATE_DIR', raising=False)
    clock = SimpleNamespace(now=100.0)
    monkeypatch.setattr(agent_mutation, 'time', SimpleNamespace(monotonic=lambda: clock.now))
    return AgentRuntime(home, root), clock


def test_ensure_current_caches_expensive_receipt_discovery(receipt_runtime, monkeypatch):
    import os
    from pathlib import Path

    runtime, clock = receipt_runtime
    packed = runtime.agent_dir / '.git/packed-refs'
    calls = {'directory': 0, 'packed': 0}
    glob, scandir, read_text = Path.glob, os.scandir, Path.read_text

    def counted_glob(path, pattern):
        calls['directory'] += 1
        return glob(path, pattern)

    def counted_scandir(path):
        calls['directory'] += 1
        return scandir(path)

    def counted_read(path, *args, **kwargs):
        if path == packed:
            calls['packed'] += 1
        return read_text(path, *args, **kwargs)

    monkeypatch.setattr(Path, 'glob', counted_glob)
    monkeypatch.setattr(os, 'scandir', counted_scandir)
    monkeypatch.setattr(Path, 'read_text', counted_read)
    for _ in range(50):
        runtime.ensure_current()
    assert calls == {'directory': 2, 'packed': 1}
    clock.now += .999
    runtime.ensure_current()
    assert calls == {'directory': 2, 'packed': 1}
    clock.now += .001
    runtime.ensure_current()
    assert calls == {'directory': 4, 'packed': 2}


def _retained_history(runtime, **extra):
    from talaria_sidecar.agent_services import recovery_path

    path = recovery_path(runtime.agent_dir, runtime.hermes_home)
    path.parent.mkdir(exist_ok=True)
    operation = {'operation_id': '-'.join('a' * size for size in (8, 4, 4, 4, 12)), 'baseline_revision': 'a' * 40,
                 'target_revision': 'b' * 40, 'stage': 'agent_ready', 'recovered_revision': 'b' * 40}
    path.write_text(json.dumps({'schema': 1, 'root': str(runtime.agent_dir), 'entries': [], 'tree': {}, 'sync_failed': False,
                                'update_operation': operation, **extra}))
    return path


def test_retained_update_history_is_parsed_once_and_adds_no_stats(receipt_runtime, monkeypatch):
    import os
    from pathlib import Path

    runtime, clock = receipt_runtime
    runtime.ensure_current()
    counts = {'stats': 0, 'reads': 0}
    real_stat, real_lstat, real_read = os.stat, os.lstat, Path.read_text

    def counted(real):
        def stat(*args, **kwargs):
            counts['stats'] += 1
            return real(*args, **kwargs)
        return stat

    def counted_read(path, *args, **kwargs):
        counts['reads'] += path == history
        return real_read(path, *args, **kwargs)

    def stats_over_100_calls():
        counts['stats'] = 0
        for _ in range(100):
            runtime.ensure_current()
        return counts['stats']

    history = Path('/nonexistent')
    monkeypatch.setattr(os, 'stat', counted(real_stat))
    monkeypatch.setattr(os, 'lstat', counted(real_lstat))
    monkeypatch.setattr(Path, 'read_text', counted_read)
    without_history = stats_over_100_calls()
    history = _retained_history(runtime)
    runtime.ensure_current()
    assert stats_over_100_calls() == without_history
    clock.now += 1
    runtime.ensure_current()
    assert counts['reads'] == 1


@pytest.mark.parametrize('change', ['debt', 'malformed', 'symlink-target'])
def test_retained_history_memo_observes_changed_evidence_on_the_next_call(receipt_runtime, tmp_path, change):
    from talaria_sidecar.runtime import AgentRuntimeStale

    runtime, _ = receipt_runtime
    history = _retained_history(runtime)
    settled = history.read_text()
    changed = json.dumps({**json.loads(settled), 'sync_failed': True}) if change == 'debt' else '{'
    target = history
    if change == 'symlink-target':
        target = tmp_path / 'retained.json'
        target.write_text(settled)
        history.unlink()
        history.symlink_to(target)
    runtime.ensure_current()
    runtime.ensure_current()
    target.write_text(changed)
    with pytest.raises(AgentRuntimeStale):
        runtime.ensure_current()
    target.write_text(settled)
    runtime.ensure_current()


def test_unreadable_retained_history_fails_closed_and_is_retried(receipt_runtime, monkeypatch):
    from pathlib import Path
    from talaria_sidecar.runtime import AgentRuntimeStale

    runtime, _ = receipt_runtime
    history = _retained_history(runtime)
    original = Path.read_text

    def unreadable(path, *args, **kwargs):
        if path == history:
            raise PermissionError('synthetic unreadable evidence')
        return original(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, 'read_text', unreadable)
        with pytest.raises(AgentRuntimeStale):
            runtime.ensure_current()
    runtime.ensure_current()


@pytest.mark.parametrize('obligation', ['fixed', 'dependency', 'service', 'claim', 'loose', 'missing-directory', 'packed', 'missing-packed'])
def test_cached_discovery_immediately_refuses_new_recovery_receipts(receipt_runtime, obligation):
    from talaria_sidecar.runtime import AgentRuntimeStale
    from talaria_sidecar.agent_services import recovery_path

    runtime, _ = receipt_runtime
    root, home = runtime.agent_dir, runtime.hermes_home
    pending = root / '.git/refs/talaria/autostash/pending'
    if obligation == 'missing-directory':
        pending.rmdir()
    if obligation == 'missing-packed':
        (root / '.git/packed-refs').unlink()
    runtime.ensure_current()
    key = hashlib.sha256(str(root).encode()).hexdigest()[:12]
    paths = {
        'fixed': root / '.update-incomplete',
        'dependency': home.parent / 'state/agent-dependency-sync' / hashlib.sha256(str(root).encode()).hexdigest(),
        'service': recovery_path(root, home),
        'claim': home / ('.hermes-update-paused-gateways.' + key + '.json.synthetic.claim'),
        'loose': pending / 'synthetic',
        'missing-directory': pending / 'synthetic',
        'packed': root / '.git/packed-refs',
        'missing-packed': root / '.git/packed-refs',
    }
    marker = paths[obligation]
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_text('a' * 40 + ' refs/talaria/autostash/pending/synthetic\n')
    with pytest.raises(AgentRuntimeStale):
        runtime.ensure_current()
    if obligation in {'packed', 'missing-packed'}:
        marker.write_text('# cleared\n')
    else:
        marker.unlink()
    runtime.ensure_current()


@pytest.mark.parametrize('operation', ['stat', 'read'])
def test_cached_discovery_fails_closed_and_retries_unreadable_evidence(receipt_runtime, monkeypatch, operation):
    from pathlib import Path
    from talaria_sidecar.runtime import AgentRuntimeStale

    runtime, clock = receipt_runtime
    runtime.ensure_current()
    if operation == 'read':
        clock.now += 1
    method = 'stat' if operation == 'stat' else 'read_text'
    target = runtime.hermes_home if operation == 'stat' else runtime.agent_dir / '.git/packed-refs'
    original = getattr(Path, method)

    def unreadable(path, *args, **kwargs):
        if path == target:
            raise PermissionError('synthetic unreadable evidence')
        return original(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, method, unreadable)
        with pytest.raises(AgentRuntimeStale) as failure:
            runtime.ensure_current()
        assert failure.value.data['agent_update_state'] == 'unknown'
    runtime.ensure_current()


def test_unreadable_receipt_directory_never_becomes_a_clean_verdict(receipt_runtime):
    import os
    from talaria_sidecar.runtime import AgentRuntimeStale

    if not hasattr(os, 'geteuid') or os.geteuid() == 0:
        pytest.skip('Requires POSIX directory permissions enforced for a non-root user')
    runtime, clock = receipt_runtime
    runtime.ensure_current()
    clock.now += 1
    pending = runtime.agent_dir / '.git/refs/talaria/autostash/pending'
    mode = pending.stat().st_mode
    pending.chmod(0)
    try:
        with pytest.raises(AgentRuntimeStale) as failure:
            runtime.ensure_current()
        assert failure.value.data['agent_update_state'] == 'unknown'
    finally:
        pending.chmod(mode)
    runtime.ensure_current()


@pytest.mark.parametrize('layout', ['worktree', 'common'])
def test_cached_discovery_tracks_git_directory_changes(receipt_runtime, layout):
    from talaria_sidecar.runtime import AgentRuntimeStale

    runtime, _ = receipt_runtime
    root = runtime.agent_dir
    runtime.ensure_current()
    if layout == 'worktree':
        (root / '.git').rename(root / 'metadata')
        (root / '.git').write_text('gitdir: metadata\n')
        common = root / 'metadata'
    else:
        common = root / 'shared'
        (common / 'refs/talaria/autostash/pending').mkdir(parents=True)
        (root / '.git/commondir').write_text('../shared\n')
    (common / 'refs/talaria/autostash/pending/synthetic').write_text('pending\n')
    with pytest.raises(AgentRuntimeStale):
        runtime.ensure_current()


def test_cached_discovery_keeps_runtime_home_and_web_state_isolated(receipt_runtime, tmp_path, monkeypatch):
    from talaria_sidecar.runtime import AgentRuntime, AgentRuntimeStale

    runtime, _ = receipt_runtime
    runtime.ensure_current()
    other_home = tmp_path / 'other-home'
    other_home.mkdir()
    key = hashlib.sha256(str(runtime.agent_dir).encode()).hexdigest()[:12]
    claim = other_home / ('.hermes-update-paused-gateways.' + key + '.json.synthetic.claim')
    claim.write_text('pending\n')
    other = AgentRuntime(other_home, runtime.agent_dir)
    with pytest.raises(AgentRuntimeStale):
        other.ensure_current()
    runtime.ensure_current()
    state = tmp_path / 'other-state'
    marker = state / 'agent-dependency-sync' / hashlib.sha256(str(runtime.agent_dir).encode()).hexdigest()
    marker.parent.mkdir(parents=True)
    marker.write_text('pending\n')
    monkeypatch.setenv('TALARIA_SIDECAR_WEB_STATE_DIR', str(state))
    with pytest.raises(AgentRuntimeStale):
        runtime.ensure_current()
    monkeypatch.delenv('TALARIA_SIDECAR_WEB_STATE_DIR')
    runtime.ensure_current()


def test_cached_discovery_does_not_share_checkout_receipts(receipt_runtime, tmp_path):
    from talaria_sidecar.runtime import AgentRuntime, AgentRuntimeStale

    runtime, _ = receipt_runtime
    runtime.ensure_current()
    root = tmp_path / 'other-agent'
    root.mkdir()
    other = AgentRuntime(runtime.hermes_home, root)
    key = hashlib.sha256(str(root).encode()).hexdigest()[:12]
    claim = runtime.hermes_home / ('.hermes-update-paused-gateways.' + key + '.json.synthetic.claim')
    claim.write_text('pending\n')
    runtime.ensure_current()
    with pytest.raises(AgentRuntimeStale):
        other.ensure_current()


def test_cached_discovery_does_not_hide_revision_drift(receipt_runtime, monkeypatch):
    from talaria_sidecar import runtime as module

    runtime, _ = receipt_runtime
    root = runtime.agent_dir
    (root / '.git/HEAD').write_text('a' * 40)
    runtime.loaded = True
    runtime.revision = 'a' * 40
    monkeypatch.setattr(module, 'read_agent_revision', lambda *_: (root / '.git/HEAD').read_text())
    runtime.ensure_current()
    (root / '.git/HEAD').write_text('b' * 40)
    with pytest.raises(module.AgentRuntimeStale) as failure:
        runtime.ensure_current()
    assert failure.value.data['agent_source_changed'] is True


@pytest.mark.parametrize('obligation', ['dependency', 'service'])
def test_same_revision_agent_work_is_blocked_until_durable_web_repair_intent_is_cleared(tmp_path, monkeypatch, obligation):
    from talaria_sidecar.runtime import AgentRuntime, AgentRuntimeStale
    root, home, state = tmp_path / 'agent', tmp_path / 'home', tmp_path / 'web-state'
    root.mkdir(); home.mkdir()
    runtime = AgentRuntime(home, root)
    monkeypatch.setattr(runtime, 'is_stale', lambda: False)
    monkeypatch.setenv('TALARIA_WEB_STATE_DIR', str(state))
    from talaria_sidecar.agent_services import recovery_path
    marker = recovery_path(root, home) if obligation == 'service' else state / 'agent-dependency-sync' / hashlib.sha256(str(root.resolve()).encode()).hexdigest()
    marker.parent.mkdir(parents=True)
    marker.write_text('pending\n')
    with pytest.raises(AgentRuntimeStale, match='Finish the Agent update') as failure:
        runtime.ensure_current()
    assert failure.value.data['agent_update_state'] == 'incomplete'
    assert 'updated' not in str(failure.value).lower()
    marker.unlink()
    runtime.ensure_current()


@pytest.mark.parametrize('retry, changed, diagnostic', [
    ([OSError('private\nlaunch details')], False, 'worktree: Git launch error'),
    ([subprocess.TimeoutExpired('private\ncommand', 2)], False, 'worktree: timeout'),
    (['root', subprocess.CompletedProcess([], 1, 'private\noutput', 'private\nerror')], False, 'tracked module: Git exit 1'),
    (['root', 'run_agent.py', '  '], False, 'HEAD: empty output'),
    (['root', 'run_agent.py', 'b' * 40], True, None),
    (['root', 'run_agent.py', 'a' * 40], False, None),
])
def test_runtime_refusal_only_reports_verified_source_changes(tmp_path, monkeypatch, caplog, retry, changed, diagnostic):
    import logging
    from unittest.mock import Mock
    from talaria_sidecar import runtime as module
    runtime = module.AgentRuntime(tmp_path / 'home', tmp_path / 'agent')
    runtime.loaded = True
    runtime.revision = 'a' * 40
    runtime.module_path = runtime.agent_dir / 'run_agent.py'
    monkeypatch.setattr(runtime, 'web_repair_state', lambda: 'absent')
    monkeypatch.setattr(runtime, 'update_transaction_state', lambda: 'unverified')
    results = [OSError('private first attempt')]
    for result in retry:
        if isinstance(result, str):
            result = subprocess.CompletedProcess([], 0, str(runtime.agent_dir) if result == 'root' else result, '')
        results.append(result)
    monkeypatch.setattr(module, 'git_executable', lambda: 'git')  # the scripted runs answer Git alone
    patch_subprocess_run(monkeypatch, module, Mock(side_effect=results))
    if not changed and not diagnostic:
        runtime.ensure_current()
        assert not caplog.records
        return
    with pytest.raises(module.AgentRuntimeStale) as failure:
        runtime.ensure_current()
    assert failure.value.data['agent_source_changed'] is changed
    assert failure.value.data['agent_update_state'] == 'unverified'
    assert 'updated' not in str(failure.value).lower()
    assert 'private' not in str(failure.value) + str(failure.value.data)
    assert caplog.record_tuples == ([
        ('talaria_sidecar.runtime', logging.WARNING, f'Cannot verify loaded Agent revision after retry ({diagnostic})')
    ] if diagnostic else [])


def test_active_update_with_retained_recovery_is_not_classified_as_incomplete(tmp_path, monkeypatch):
    from talaria_sidecar import runtime as module
    runtime = module.AgentRuntime(tmp_path / 'home', tmp_path / 'agent')
    monkeypatch.setattr(runtime, 'web_repair_state', lambda: 'present')
    monkeypatch.setattr(module, '_read_live_agent_update', lambda *_: 'active')
    with pytest.raises(module.AgentRuntimeStale) as failure:
        runtime.ensure_current()
    assert failure.value.data['agent_update_state'] == 'active'
    assert 'incomplete' not in str(failure.value).lower()


@pytest.mark.parametrize("method", ["providers.auth_status", "providers.model_ids", "plugins.providers", "usage.pool_providers", "usage.pool", "usage.account"])
def test_catalog_reads_keep_agent_recovery_admission(method):
    from talaria_sidecar.methods import Registry
    from talaria_sidecar.methods import providers, usage, commands
    from talaria_sidecar.methods import runtime as runtime_methods
    from talaria_sidecar.runtime import AgentRuntimeStale

    class HeldRuntime:
        def load(self):
            pass

        def ensure_current(self):
            raise AgentRuntimeStale("incomplete", "Agent update recovery is incomplete.")

    registry = Registry(HeldRuntime())
    providers.register(registry)
    usage.register(registry)
    runtime_methods.register(registry)
    commands.register(registry)
    with pytest.raises(AgentRuntimeStale, match="recovery is incomplete"):
        registry.methods[method](None, {})


def test_handshake_rejects_any_other_rpc_version():
    from types import SimpleNamespace
    from talaria_sidecar.methods import Registry
    from talaria_sidecar.methods import runtime as runtime_methods
    from talaria_sidecar.errors import RpcError

    loaded, stopped = [], []
    runtime = SimpleNamespace(load=lambda: loaded.append(True), describe=lambda: {'compatible': True})
    registry = Registry(runtime)
    runtime_methods.register(registry)
    ctx = SimpleNamespace(server=SimpleNamespace(request_shutdown=lambda **kwargs: stopped.append(kwargs)))
    with pytest.raises(RpcError, match='version mismatch') as refusal:
        registry.methods['runtime.handshake'](ctx, {'rpc_version': SIDECAR_RPC_VERSION - 1})
    assert refusal.value.data['condition'] == 'sidecar_rpc_version_mismatch'
    assert loaded == []
    assert stopped == [{'exit_code': 3}]
    assert registry.methods['runtime.handshake'](ctx, {'rpc_version': SIDECAR_RPC_VERSION}) == {'compatible': True}
    assert loaded == [True]


@requires_agent
@pytest.mark.parametrize("real", [pytest.param("the sidecar's own start", id="ordinary"), pytest.param("", id="default")])
def test_handshake_reports_the_pinned_agent(hermes_home, real) -> None:
    with contextlib.closing(SidecarProcess(hermes_home, real=real)) as sidecar:
        # A helper that cannot start leaves every test passing on ordinary starts; only this fails.
        assert isinstance(sidecar.proc, ForkedProcess) == (supported() and not real)
        result = sidecar.result("runtime.handshake", {"rpc_version": SIDECAR_RPC_VERSION})
    assert_matches("runtime.handshake", result)
    assert result["rpc_version"] == SIDECAR_RPC_VERSION
    assert result["pinned_revision"] == read_pin()["source_revision"]
    assert result["agent_dir"] == str(AGENT_DIR)
    assert result["compatible"] is True
    assert result["stale"] is False
    assert result["import_error"] is None


def test_handshake_rejects_another_rpc_version(tmp_path, hermes_home) -> None:
    # The version gate runs before any Agent import, so a missing checkout still reaches the real exit.
    sidecar = SidecarProcess(hermes_home, python=sys.executable, agent_dir=tmp_path / "missing-agent")
    try:
        message, _ = sidecar.call("runtime.handshake", {"rpc_version": SIDECAR_RPC_VERSION + 1})
        assert message["error"]["data"]["condition"] == "sidecar_rpc_version_mismatch"
    finally:
        code = sidecar.close()
    assert code == 3


@requires_agent
def test_drift_guard_refuses_a_changed_checkout(tmp_path, hermes_home) -> None:
    """A copied checkout whose HEAD moves after import answers agent_runtime_stale."""
    clone = tmp_path / "agent-clone"
    subprocess.run(["git", "clone", "--quiet", "--shared", "--no-checkout", str(AGENT_DIR), str(clone)], check=True)
    subprocess.run(["git", "-C", str(clone), "checkout", "--quiet", "--detach", "HEAD"], check=True)
    proc = SidecarProcess(hermes_home, agent_dir=clone, real="another Agent directory")
    try:
        result = proc.result("runtime.handshake", {"rpc_version": SIDECAR_RPC_VERSION})
        assert result["agent_dir"] == str(clone)
        assert proc.result("runtime.ensure_current")["current"] is True
        identity = {"PATH": "/usr/bin:/bin", "HOME": str(tmp_path), "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}
        subprocess.run(["git", "-C", str(clone), "commit", "--quiet", "--allow-empty", "-m", "drift"], check=True, env=identity)
        message, _ = proc.call("runtime.ensure_current")
        assert message["error"]["data"]["condition"] == "agent_runtime_stale"
        assert proc.result("runtime.status")["stale"] is True
    finally:
        proc.close()


def test_pin_file_is_immutable_shape() -> None:
    pin = read_pin()
    assert len(pin["source_revision"]) == 40
    assert pin["image"].startswith("docker.io/nousresearch/hermes-agent@sha256:")


def test_importable_agent_is_not_rejected_for_an_unpinned_or_unknown_version(tmp_path, monkeypatch) -> None:
    from talaria_sidecar.runtime import AgentRuntime

    runtime = AgentRuntime(tmp_path / "home", None)
    runtime.loaded = True
    runtime.revision = None
    monkeypatch.setattr(type(runtime), "agent_version", property(lambda self: runtime.pin["version"]))
    assert runtime.describe()["compatible"] is True
    monkeypatch.setattr(type(runtime), "agent_version", property(lambda self: "0.0.0-other"))
    assert runtime.describe()["compatible"] is True
    monkeypatch.setattr(type(runtime), "agent_version", property(lambda self: None))
    assert runtime.describe()["compatible"] is True
    runtime.revision = runtime.pin["source_revision"]
    assert runtime.describe()["compatible"] is True
    runtime.revision = "a" * 40
    assert runtime.describe()["compatible"] is True
    runtime.loaded = False
    assert runtime.describe()["compatible"] is False


@requires_agent
def test_config_reads_survive_agent_import_failure(tmp_path, hermes_home) -> None:
    broken_agent = tmp_path / "broken-agent"
    broken_agent.mkdir()
    (broken_agent / "run_agent.py").write_text("raise ImportError('synthetic broken Agent')\n")
    (broken_agent / "hermes_cli").mkdir()
    (broken_agent / "hermes_cli" / "__init__.py").write_text("raise ImportError('synthetic broken Agent')\n")
    config = hermes_home / "config.yaml"
    config.write_text("webui_oidc:\n  issuer: https://idp.example\n")
    proc = SidecarProcess(hermes_home, agent_dir=broken_agent, real="a broken Agent")
    try:
        assert proc.result("runtime.handshake", {"rpc_version": SIDECAR_RPC_VERSION})["compatible"] is False
        read = proc.result("config.get", {"profile_home": str(hermes_home)})
        assert read["config"] == {"webui_oidc": {"issuer": "https://idp.example"}} and read["resolved"] is None
        assert proc.result("config.set", {"profile_home": str(hermes_home), "config": {"webui_oidc": {"issuer": "https://repaired.example"}}})["ok"] is True
        assert proc.result("config.get", {"profile_home": str(hermes_home)})["config"] == {"webui_oidc": {"issuer": "https://repaired.example"}}
        message, _ = proc.call("runtime.ensure_current")
        assert message["error"]["data"]["condition"] == "agent_incompatible"
        marker = "synthetic-profile-yaml-marker"
        config.write_text(f"webui_oidc: {{@{marker}: true}}\n")
        message, _ = proc.call("config.get", {"profile_home": str(hermes_home)})
        assert message["error"]["data"]["condition"] == "config_invalid"
        assert marker not in json.dumps(message["error"])
        config.write_text("- not-a-mapping\n")
        message, _ = proc.call("config.get", {"profile_home": str(hermes_home)})
        assert message["error"]["data"]["condition"] == "config_invalid"
    finally:
        proc.close()


def _load_with_site_packages(tmp_path, monkeypatch, site_packages):
    from talaria_sidecar.runtime import AgentRuntime

    site_packages.mkdir(parents=True)
    monkeypatch.syspath_prepend(str(site_packages))
    fake_module(monkeypatch, "run_agent", AIAgent=object)
    stub_agent_cli(monkeypatch)
    runtime = AgentRuntime(tmp_path / "home", None)
    runtime.load()
    return runtime


def test_load_rejects_agent_packages_built_for_another_python(tmp_path, monkeypatch) -> None:
    import sys

    from talaria_sidecar.runtime import AgentIncompatible, AgentRuntime

    other = f"{sys.version_info[0]}.{sys.version_info[1] + 1}"
    venv = tmp_path / "environments" / "generation" / "venv"
    site_packages = venv / "lib" / f"python{other}" / "site-packages"
    try:
        _load_with_site_packages(tmp_path, monkeypatch, site_packages)
    except AgentIncompatible as error:
        message = str(error)
    else:
        raise AssertionError("load() accepted Agent packages built for another Python")
    running = f"{sys.version_info[0]}.{sys.version_info[1]}"
    assert f"interpreter Python {running} cannot load Agent packages built for Python {other} ({site_packages})" in message
    assert "unset TALARIA_WEB_PYTHON" in message and str(venv / "bin" / "python") in message
    runtime = AgentRuntime(tmp_path / "home", None)
    try:
        runtime.load()
    except AgentIncompatible:
        pass
    described = runtime.describe()
    assert described["compatible"] is False
    assert f"built for Python {other}" in described["import_error"]


def test_load_rejects_a_windows_venv_for_another_python(tmp_path, monkeypatch) -> None:
    import sys

    from talaria_sidecar.runtime import AgentIncompatible

    venv = tmp_path / "venv"
    venv.mkdir()
    (venv / "pyvenv.cfg").write_text(f"home = C:\\Python\nversion = {sys.version_info[0]}.{sys.version_info[1] + 1}.0\n")
    try:
        _load_with_site_packages(tmp_path, monkeypatch, venv / "Lib" / "site-packages")
    except AgentIncompatible as error:
        assert "python.exe" in str(error)
    else:
        raise AssertionError("load() accepted a Windows venv built for another Python")


def test_load_accepts_agent_packages_for_the_running_python(tmp_path, monkeypatch) -> None:
    import sys

    running = f"{sys.version_info[0]}.{sys.version_info[1]}"
    runtime = _load_with_site_packages(tmp_path, monkeypatch, tmp_path / "venv" / "lib" / f"python{running}" / "site-packages")
    assert runtime.loaded is True
    assert runtime.describe()["compatible"] is True


def test_load_rejects_agent_packages_for_the_other_free_threading_abi(tmp_path, monkeypatch) -> None:
    import sys
    import sysconfig

    from talaria_sidecar.runtime import AgentIncompatible

    running = f"{sys.version_info[0]}.{sys.version_info[1]}"
    other = running if sysconfig.get_config_var("Py_GIL_DISABLED") else f"{running}t"
    venv = tmp_path / "venv"
    venv.mkdir()
    (venv / "pyvenv.cfg").write_text(f"version = {running}.0\nexecutable = C:\\Python\\python{other}.exe\n")
    for site_packages in (tmp_path / "posix" / "lib" / f"python{other}" / "site-packages", venv / "Lib" / "site-packages"):
        try:
            _load_with_site_packages(tmp_path, monkeypatch, site_packages)
        except AgentIncompatible as error:
            assert f"built for Python {other} ({site_packages})" in str(error)
        else:
            raise AssertionError(f"load() accepted {site_packages} built for the other free-threading ABI")
        monkeypatch.undo()


@pytest.mark.parametrize("canonical", ["present", "absent", "broken"])
def test_a_moved_agent_module_falls_back_only_when_its_canonical_module_is_absent(tmp_path, monkeypatch, canonical) -> None:
    """TAL-2807: Agent 0.23.6 moved its MCP modules; a retained Agent keeps the old path, and a canonical module whose
    own import fails must surface that failure rather than run the stale copy."""
    import uuid

    from talaria_sidecar.runtime import moved_agent_module

    package = f"synthetic_agent_{uuid.uuid4().hex}"
    (tmp_path / package).mkdir()
    (tmp_path / package / "__init__.py").write_text("")
    (tmp_path / package / "legacy.py").write_text("")
    if canonical != "absent":
        (tmp_path / package / "moved").mkdir()
        (tmp_path / package / "moved/__init__.py").write_text("")
        (tmp_path / package / "moved/module.py").write_text(f"import {package}_dependency\n" if canonical == "broken" else "")
    monkeypatch.syspath_prepend(str(tmp_path))
    try:
        if canonical == "broken":
            with pytest.raises(ModuleNotFoundError) as error:
                moved_agent_module(f"{package}.moved.module", f"{package}.legacy")
            assert error.value.name == f"{package}_dependency"
        else:
            expected = f"{package}.moved.module" if canonical == "present" else f"{package}.legacy"
            assert moved_agent_module(f"{package}.moved.module", f"{package}.legacy") == expected
    finally:
        for name in [name for name in sys.modules if name.startswith(package)]:
            del sys.modules[name]


def test_agent_update_channel_syncs_under_update_lock_and_checks_selectability(tmp_path, monkeypatch) -> None:
    """TAL-3125: unsealed git checkouts sync channel writes under UpdateLock; locked/managed/sealed installs fail closed."""
    from contextlib import nullcontext
    from types import SimpleNamespace

    from talaria_sidecar.methods import runtime as runtime_methods
    from talaria_sidecar.runtime import AgentRuntime

    root, home = tmp_path / "agent", tmp_path / "home"
    (root / ".git").mkdir(parents=True)
    home.mkdir()
    rt = AgentRuntime(home, root)
    rt.loaded = True
    monkeypatch.setattr(rt, "ensure_current", lambda: None)
    monkeypatch.setattr(runtime_methods, "scoped_home", lambda *_a, **_kw: nullcontext())

    events: list[tuple] = []
    state = {"lock_ok": True, "commit": False, "admission": None, "stamp": {}, "managed": False, "pins": [], "saved": None}

    class FakeLock:
        def __init__(self, *, install_root=None):
            events.append(("init", install_root))

        def acquire(self):
            events.append(("acquire", state["lock_ok"]))
            return state["lock_ok"]

        def release(self):
            events.append(("release",))

    def fake_set(channel, project_root=None):
        events.append(("set", channel, project_root))
        state["saved"] = channel
        return "0123456789abcdef"

    fake_module(
        monkeypatch,
        "hermes_cli.update_channel",
        set_install_channel=fake_set,
        install_id=lambda _r: "0123456789abcdef",
        _read_stamp=lambda _r: state["stamp"],
        _package_channel=lambda s: s.get("payload") in ("bundled", "light", "runtime"),
        read_channel_config=lambda _h: {"update": {"installs": {"0123456789abcdef": {"channel": state["saved"]}}}} if state["saved"] else {},
        channel_record=lambda cfg, _r: (cfg.get("update") or {}).get("installs", {}).get("0123456789abcdef", {}),
    )
    fake_module(monkeypatch, "hermes_cli.update_lock", UpdateLock=FakeLock)
    fake_module(
        monkeypatch,
        "hermes_cli.update_contract",
        is_commit_build=lambda _r: state["commit"],
        evaluate_update_admission=lambda _r: state["admission"],
    )
    fake_module(
        monkeypatch,
        "hermes_cli.config",
        detect_install_method=lambda _r: "git",
        is_managed=lambda: state["managed"],
    )
    fake_module(monkeypatch, "hermes_cli.managed_scope", managed_config_keys=lambda: state["pins"])

    assert runtime_methods._agent_update_channel(rt, {"action": "status"}) == {
        "ok": True, "supported": True, "selectable": True,
    }
    assert runtime_methods._agent_update_channel(rt, {"action": "set", "channel": "canary"}) == {
        "ok": True, "supported": True, "selectable": True, "channel": "canary", "synced": True,
    }
    assert events == [("init", root), ("acquire", True), ("set", "canary", root), ("release",)]
    assert runtime_methods._agent_update_channel(rt, {"action": "status"})["channel"] == "canary"

    # Busy UpdateLock refuses without calling set_install_channel.
    events.clear()
    state["lock_ok"] = False
    assert runtime_methods._agent_update_channel(rt, {"action": "set", "channel": "main"}) == {
        "ok": False, "supported": True, "selectable": True, "synced": False, "reason": "update_in_progress",
    }
    assert events == [("init", root), ("acquire", False)]
    state["lock_ok"] = True

    # Commit build, sealed admission, packaged stamp, and managed config pin all report selectable=False and refuse.
    for patch, expected_reason in [
        ({"commit": True}, "commit_build"),
        ({"admission": SimpleNamespace(code="docker")}, "docker"),
        ({"stamp": {"payload": "bundled"}}, "packaged_or_external"),
        ({"managed": True}, "managed"),
        ({"pins": ["update.installs"]}, "managed_config"),
    ]:
        saved_state = dict(state)
        state.update(patch)
        events.clear()
        status = runtime_methods._agent_update_channel(rt, {"action": "status"})
        assert status["selectable"] is False and status["reason"] == expected_reason
        refused = runtime_methods._agent_update_channel(rt, {"action": "set", "channel": "main"})
        assert refused == {"ok": False, "supported": True, "selectable": False, "synced": False, "reason": expected_reason}
        assert events == []
        state.clear()
        state.update(saved_state)


def test_agent_update_channel_falls_back_cleanly_without_update_channel_module(tmp_path, monkeypatch) -> None:
    """TAL-3125: older Agents lacking hermes_cli.update_channel fall back cleanly without failing channel saves."""
    from talaria_sidecar.methods import runtime as runtime_methods
    from talaria_sidecar.runtime import AgentRuntime

    root, home = tmp_path / "agent", tmp_path / "home"
    (root / ".git").mkdir(parents=True)
    home.mkdir()
    rt = AgentRuntime(home, root)
    rt.loaded = True
    monkeypatch.setattr(rt, "ensure_current", lambda: None)
    monkeypatch.setitem(sys.modules, "hermes_cli.update_channel", None)
    monkeypatch.setitem(sys.modules, "hermes_cli.config", None)
    monkeypatch.delenv("HERMES_MANAGED", raising=False)

    assert runtime_methods._agent_update_channel(rt, {"action": "status"}) == {
        "ok": True, "supported": False, "selectable": True,
    }
    assert runtime_methods._agent_update_channel(rt, {"action": "set", "channel": "canary"}) == {
        "ok": True, "supported": False, "selectable": True, "synced": False, "reason": "unsupported",
    }

    (root / ".git").rmdir()
    assert runtime_methods._agent_update_channel(rt, {"action": "status"}) == {
        "ok": True, "supported": False, "selectable": False, "reason": "not_git",
    }
    assert runtime_methods._agent_update_channel(rt, {"action": "set", "channel": "canary"}) == {
        "ok": False, "supported": False, "selectable": False, "synced": False, "reason": "not_git",
    }


@requires_agent
def test_real_agent_update_channel_syncs_per_install_record_under_update_lock(tmp_path) -> None:
    """TAL-3125: real supported Agent set_install_channel + UpdateLock persist update.installs.<sha16>.channel in root config.yaml."""
    home = tmp_path / "home"
    checkout = tmp_path / "checkout"
    home.mkdir()
    (checkout / ".git").mkdir(parents=True)
    (home / "config.yaml").write_text("model:\n  default: synthetic\n", encoding="utf-8")

    probe = (
        "import json, os, sys; from pathlib import Path\n"
        "from talaria_sidecar.methods.runtime import _agent_update_channel\n"
        "from talaria_sidecar.runtime import AgentRuntime\n"
        "from hermes_cli.update_channel import install_id\n"
        "from hermes_cli.update_lock import UpdateLock\n"
        "home, checkout = Path(sys.argv[1]), Path(sys.argv[2])\n"
        "rt = AgentRuntime(home, checkout)\n"
        "rt.loaded = True\n"
        "rt.ensure_current = lambda: None\n"
        "status1 = _agent_update_channel(rt, {'action': 'status'})\n"
        "set_canary = _agent_update_channel(rt, {'action': 'set', 'channel': 'canary'})\n"
        "status2 = _agent_update_channel(rt, {'action': 'status'})\n"
        "set_main = _agent_update_channel(rt, {'action': 'set', 'channel': 'main'})\n"
        "cfg_text = (home / 'config.yaml').read_text(encoding='utf-8')\n"
        "sha16 = install_id(checkout)\n"
        "print(json.dumps({'status1': status1, 'set_canary': set_canary, 'status2': status2, 'set_main': set_main, 'sha16': sha16, 'cfg_text': cfg_text}))\n"
    )
    env = {
        **dict(os.environ),
        "HOME": str(tmp_path),
        "HERMES_HOME": str(home),
        "HERMES_DISABLE_LAZY_INSTALLS": "1",
        "PYTHONPATH": f"{AGENT_DIR}{os.pathsep}{Path(__file__).resolve().parents[1]}",
    }
    env.pop("HERMES_MANAGED", None)
    run = run_agent(["-c", probe, str(home), str(checkout)], env=env, capture_output=True, text=True, check=False)
    assert run.returncode == 0, run.stderr
    payload = json.loads(run.stdout)
    assert payload["status1"]["selectable"] is True
    assert payload["set_canary"] == {"ok": True, "supported": True, "selectable": True, "channel": "canary", "synced": True}
    assert payload["set_main"] == {"ok": True, "supported": True, "selectable": True, "channel": "main", "synced": True}
    assert payload["sha16"] in payload["cfg_text"]
    assert "channel: main" in payload["cfg_text"]
