"""Profile import boundary, using disposable trees and a native structured-API stub."""
from contextlib import nullcontext
import hashlib
import json
from pathlib import Path
import sqlite3
from types import SimpleNamespace

import pytest

from conftest import EVENT_CEILING, fake_module
from talaria_sidecar.errors import InvalidParams
from talaria_sidecar.methods import build_methods
from talaria_sidecar.methods.plugin_catalog import reviewed_importer


@pytest.fixture
def imports(monkeypatch, tmp_path):
    from talaria_sidecar.methods import agent_imports as subject
    root = tmp_path.resolve()
    source = root / '.cursor'
    source.mkdir()
    (source / 'AGENTS.md').write_text('Synthetic instructions')
    (source / 'auth.json').write_text('NEVER-READ-CREDENTIAL')
    target = root / 'profile'
    target.mkdir()
    (target / 'config.yaml').write_text('existing config')
    other = root / 'other-profile'
    other.mkdir()
    (other / 'config.yaml').write_text('untouched')
    effects = []
    state = {'pin': 'da4bf389299e9ffa08923efe89c523efd7e0ecbf', 'supported': True, 'failure': None}
    bots = {}

    class Importer:
        def __init__(self, agent, source_root, target_root, execute=False, overwrite=False):
            assert overwrite is False and agent == 'cursor'
            self.source, self.target, self.execute = Path(source_root), Path(target_root), execute
        def run(self):
            assert self.source != source and self.target != target
            assert not (self.source / 'auth.json').exists()
            if self.execute:
                effects.append('execute')
                if state['failure']:
                    raise RuntimeError('SECRET-NATIVE-ERROR')
                memory = self.target / 'memories'
                memory.mkdir(exist_ok=True)
                (memory / 'MEMORY.md').write_text((self.source / 'AGENTS.md').read_text())
            return {'dry_run': not self.execute, 'items': [{'kind': 'agents-md', 'status': 'imported', 'reason': 'SECRET-REPORT', 'source': 'SECRET-PATH'}, {'kind': 'mcp-servers', 'status': 'conflict'}], 'stripped_secrets': ['mcp_servers.fixture.env.API_TOKEN']}

    def sync(agent, src, dest, overwrite, report, **kwargs):
        assert not overwrite
        effects.append('sync')
        state['sync'] = kwargs
        (dest / 'import-sync.json').write_text('{"agents":{"cursor":{"source":"temporary"}}}')
    monkeypatch.setattr(Path, 'home', lambda: root)
    monkeypatch.setattr(subject.homes, 'scoped_home', lambda *a, **kw: nullcontext())
    def native_importer(_home):
        return (Importer, SimpleNamespace(update_sync_manifest=sync, compute_source_digest=lambda agent, root: 'digest:' + (root / 'AGENTS.md').read_text()), [state['pin']], bots) if state['supported'] else None
    monkeypatch.setattr(subject.plugin_catalog, 'reviewed_importer', native_importer)
    monkeypatch.setattr(subject.config, 'assert_config_writable', lambda _home: None)
    monkeypatch.setattr(subject, '_PREVIEWS', {})
    monkeypatch.setattr(subject, '_refresh_runtime', lambda _home: True)
    methods = build_methods(SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    def call(action, **params):
        return methods['profiles.import'](None, dict(profile_home=str(target), action=action, **params))
    return SimpleNamespace(call=call, target=target, source=source, other=other, effects=effects, state=state, subject=subject, root=root, native_importer=native_importer)


def tree(path):
    return {str(p.relative_to(path)): p.read_bytes() for p in path.rglob('*') if p.is_file()}


def test_preview_cancel_and_explicit_apply_are_isolated_and_redacted(imports):
    i = imports
    before, other = tree(i.target), tree(i.other)
    assert [row['agent'] for row in i.call('discover')['sources'] if row['available']] == ['cursor']
    preview = i.call('preview', agent='cursor')
    assert preview['status'] == 'preview' and preview['can_apply']
    assert tree(i.target) == before and i.effects == []
    assert 'SECRET' not in str(preview)
    assert [item['status'] for item in preview['items']] == ['imported', 'conflict']
    assert preview['stripped_secrets'] == ['mcp_servers.fixture.env.API_TOKEN']
    result = i.call('apply', receipt=preview['receipt'])
    assert result['status'] == 'applied'
    assert (i.target / 'config.yaml').read_text() == 'existing config'
    assert (i.target / 'memories/MEMORY.md').read_text() == 'Synthetic instructions'
    assert tree(i.other) == other
    assert i.effects == ['execute', 'sync']
    assert i.call('apply', receipt=preview['receipt']) == result
    assert i.effects == ['execute', 'sync']
    import json
    assert json.loads((i.target / 'import-sync.json').read_text())['agents']['cursor']['source'] == str(i.source)


@pytest.mark.parametrize('pin, call', [
    ('f814c83d070944b376f16b20379867d64cef3d4b', {'refresh_digest': True}),
    ('da4bf389299e9ffa08923efe89c523efd7e0ecbf', {'source_digest': 'digest:Synthetic instructions'}),
])
def test_sync_manifest_call_follows_the_admitted_revision(imports, pin, call):
    """Agent Importers 1.3.2 takes the staged source's digest; older revisions compute their own."""
    i = imports
    i.state['pin'] = pin
    assert i.call('apply', receipt=i.call('preview', agent='cursor')['receipt'])['status'] == 'applied'
    assert i.state['sync'] == call


@pytest.mark.parametrize('change', ['source', 'target', 'pin', 'profile', 'expiry', 'symlink', 'hardlink'])
def test_changed_identity_never_reaches_native_execute(imports, monkeypatch, change):
    i = imports
    preview = i.call('preview', agent='cursor')
    if change == 'source': (i.source / 'AGENTS.md').write_text('changed')
    elif change == 'target': (i.target / 'config.yaml').write_text('changed')
    elif change == 'pin': i.state['pin'] = 'changed'
    elif change == 'profile':
        result = i.subject.run(None, dict(profile_home=str(i.other), action='apply', receipt=preview['receipt']))
        assert result['status'] == 'changed' and i.effects == []
        return
    elif change == 'expiry': monkeypatch.setattr(i.subject.time, 'monotonic', lambda: 1e20)
    elif change == 'symlink':
        (i.source / 'AGENTS.md').unlink()
        (i.source / 'AGENTS.md').symlink_to(i.other / 'config.yaml')
    else:
        import os
        (i.source / 'AGENTS.md').unlink()
        os.link(i.other / 'config.yaml', i.source / 'AGENTS.md')
    assert i.call('apply', receipt=preview['receipt'])['status'] == 'changed'
    assert i.effects == []
    assert (i.other / 'config.yaml').read_text() == 'untouched'


def test_unavailable_does_not_touch_profile_and_result_never_executes(imports):
    i = imports
    before = tree(i.target)
    i.state['supported'] = False
    assert i.call('discover')['status'] == 'unavailable'
    assert i.call('preview', agent='cursor')['status'] == 'unavailable'
    assert tree(i.target) == before
    i.state['supported'] = True
    preview = i.call('preview', agent='cursor')
    assert i.call('result', receipt=preview['receipt'])['status'] == 'changed'
    assert i.call('apply', receipt=preview['receipt'])['status'] == 'changed'
    assert i.effects == []


@pytest.mark.parametrize('params', [dict(agent='grok-bot'), dict(agent='cursor', export_text='{}'), dict(agent='openbot', export_text='{}')])
def test_only_a_grok_bot_preview_carries_an_export(imports, params):
    with pytest.raises(InvalidParams):
        imports.call('preview', **params)


def test_snapshot_refuses_a_linked_directory_above_a_nested_input(imports):
    i = imports
    (i.other / 'jobs.json').write_text('{}')
    (i.target / 'cron').symlink_to(i.other)
    with pytest.raises(OSError):
        i.subject._snapshot(i.target, ('cron/jobs.json',))
    assert i.subject._snapshot(i.target, ('absent/jobs.json',))[0] == {}


def openbot_database(root, *, rows=('Verified agent',)):
    user_data = root / '.config/OpenBot'
    user_data.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(user_data / 'openbot.db')
    db.execute('PRAGMA journal_mode = WAL')
    db.execute('PRAGMA wal_autocheckpoint = 0')
    db.execute('CREATE TABLE projection_agents (agent_id TEXT PRIMARY KEY, sort_order INTEGER, agent_json TEXT)')
    db.executemany('INSERT INTO projection_agents VALUES (?, 0, ?)', [(name, json.dumps({'name': name, 'workspacePath': str(root / 'absent')})) for name in rows])
    db.commit()
    return user_data, db


OPENBOT = SimpleNamespace(USER_DATA_DIRS=('.config/OpenBot',), DATABASE='openbot.db', _SKILL_DIRS=('.agents/skills',))


def test_openbot_extract_stays_bound_to_the_verified_database(imports, monkeypatch):
    i = imports
    user_data, live = openbot_database(i.root)
    live.close()
    decoy = sqlite3.connect(i.root / 'replacement.db')
    decoy.execute('CREATE TABLE projection_agents (agent_id TEXT PRIMARY KEY, sort_order INTEGER, agent_json TEXT)')
    decoy.execute('INSERT INTO projection_agents VALUES (?, 0, ?)', ('Replacement agent', '{"name": "Replacement agent"}'))
    decoy.commit()
    decoy.close()
    connect = sqlite3.connect

    def swapped_before_open(*args, **kwargs):
        # The window between any path check and SQLite's own open.
        database = user_data / 'openbot.db'
        if not database.is_symlink():
            database.unlink()
            database.symlink_to(i.root / 'replacement.db')
        return connect(*args, **kwargs)

    monkeypatch.setattr(sqlite3, 'connect', swapped_before_open)
    rows = i.subject._openbot_source(OPENBOT)[1][i.subject._OPENBOT_ROWS]
    assert b'Replacement agent' not in rows, 'SQLite followed a database swapped in after its check'
    assert b'Verified agent' in rows


def test_openbot_extract_reads_uncheckpointed_rows_without_touching_the_source(imports):
    i = imports
    user_data, live = openbot_database(i.root)
    try:
        before = {path.name: path.read_bytes() for path in user_data.iterdir() if path.name != 'openbot.db-shm'}
        assert b'Verified agent' in i.subject._openbot_source(OPENBOT)[1][i.subject._OPENBOT_ROWS], 'A committed WAL row was lost'
        assert {path.name: path.read_bytes() for path in user_data.iterdir() if path.name != 'openbot.db-shm'} == before
    finally:
        live.close()
    i.subject._openbot_source(OPENBOT)
    assert [path.name for path in user_data.iterdir()] == ['openbot.db'], 'Reading a closed database left SQLite files behind'


@pytest.mark.parametrize('link', ['database', 'parent'])
def test_openbot_extract_refuses_linked_inputs(imports, link):
    i = imports
    elsewhere = i.root / 'elsewhere'
    _, live = openbot_database(elsewhere)
    live.close()
    (i.root / '.config').mkdir()
    if link == 'parent':
        (i.root / '.config/OpenBot').symlink_to(elsewhere / '.config/OpenBot')
    else:
        (i.root / '.config/OpenBot').mkdir()
        (i.root / '.config/OpenBot/openbot.db').symlink_to(elsewhere / '.config/OpenBot/openbot.db')
    with pytest.raises(OSError):
        i.subject._openbot_source(OPENBOT)


@pytest.fixture
def importer_admission(imports, monkeypatch):
    from talaria_sidecar.methods import dashboard_plugins
    i = imports
    pin = next(iter(i.subject.plugin_catalog.reviewed_importer_revisions()))
    plugins = i.target / 'plugins'
    (plugins / 'agent-importers').mkdir(parents=True)
    entry = SimpleNamespace(name='agent-importers', sha=pin, repo='https://example.invalid/importers', requires_hermes='')
    revision = pin
    pc = SimpleNamespace(PluginOperationError=RuntimeError, _sanitize_plugin_name=lambda name, root: root / name,
                         _read_install_metadata=lambda: {'agent-importers': {'revision': revision, 'catalog': {'name': 'agent-importers', 'sha': revision, 'repo': entry.repo}}})
    native = SimpleNamespace(raise_if_removed=lambda *_: None, _refuse_unsupported_catalog_platform=lambda _: None)
    source = SimpleNamespace(load_catalog=lambda: [entry], load_removed_list=lambda: [], _removed_from_list=lambda _: [])
    for name, values in {'hermes_cli': {'plugin_catalog': source, 'plugins_cmd': pc, 'plugins_cmd_catalog': native},
                         'hermes_cli.plugin_catalog': vars(source) | {'match_removed': lambda *_: False},
                         'hermes_cli.plugins_manifest': {'requires_hermes_error': lambda _: None},
                         'hermes_cli.web_server_dashboard': {'_plugin_enable_sets_here': lambda: ({'agent-importers'}, set())},
                         'pm': {}, 'pm.workspace': {'enabled_plugin_dirs': lambda: {plugins / 'agent-importers'}}}.items():
        fake_module(monkeypatch, name, __path__=[], **values)
    read = []
    monkeypatch.setattr(i.subject.plugin_catalog, '_agent', lambda: (source, pc, native))
    monkeypatch.setattr(dashboard_plugins, '_supported', lambda: True)
    read_bytes = dashboard_plugins._read

    def read_cache_or_record_plugin_read(root, name, *args, **kwargs):
        if name != 'cache/plugin-catalog.json':
            read.append(name)
        return read_bytes(root, name, *args, **kwargs)

    monkeypatch.setattr(dashboard_plugins, '_read', read_cache_or_record_plugin_read)
    monkeypatch.setattr(i.subject.plugin_catalog, 'reviewed_importer', reviewed_importer)
    def set_revision(value):
        nonlocal revision
        revision = value

    return SimpleNamespace(pin=pin, source=source, read=read, set_revision=set_revision)


@pytest.mark.parametrize('moved, reaches_bytes', [(True, False), (False, True)])
def test_auto_update_past_the_reviewed_pin_makes_import_unavailable(imports, importer_admission, moved, reaches_bytes):
    """plugins.auto_apply can move Agent Importers past agent_importer.json; the record alone must fail closed."""
    i = imports
    if moved:
        importer_admission.set_revision('f' * 40)
    before = tree(i.target)
    status = i.call('preview', agent='cursor')
    assert status['status'] == 'unavailable' and status['catalog_required'] is True
    assert ('importer.py' in importer_admission.read) is reaches_bytes, 'The install record decides before the plugin bytes are read'
    assert tree(i.target) == before and i.effects == []


@pytest.mark.parametrize('agent_cap, admitted', [
    (None, True),
    (5 * 1024 * 1024, True),
    (5 * 1024 * 1024 - 1, False),
])
def test_import_preview_catalog_cache_limit(imports, importer_admission, monkeypatch, agent_cap, admitted):
    admission = importer_admission
    if agent_cap is not None:
        admission.source._MAX_LIVE_BYTES = agent_cap
    cache = imports.target / 'cache/plugin-catalog.json'
    cache.parent.mkdir()
    body = json.dumps({'entries': [{'name': 'agent-importers', 'sha': admission.pin}]}).encode()
    cache.write_bytes(body.ljust(5 * 1024 * 1024))

    plugin_file = imports.target / 'plugins/agent-importers/importer.py'
    plugin_file.write_bytes(b'# Synthetic attested importer')
    manifest = Path(imports.subject.plugin_catalog.__file__).parents[2] / 'agent_importer.json'
    read_text = Path.read_text

    def read_manifest(path, *args, **kwargs):
        if path == manifest:
            return json.dumps({'revisions': {admission.pin: {
                'importer.py': hashlib.sha256(plugin_file.read_bytes()).hexdigest(),
            }}})
        return read_text(path, *args, **kwargs)

    monkeypatch.setattr(Path, 'read_text', read_manifest)
    importer, sync, _, _ = imports.native_importer(imports.target)
    package = '_talaria_reviewed_agent_importers'
    fake_module(monkeypatch, package + '.importer', AgentImporter=importer)
    fake_module(monkeypatch, package + '.sync', **vars(sync))
    for bot in ('grok_bot', 'openbot'):
        fake_module(monkeypatch, f'{package}.{bot}')

    result = imports.call('preview', agent='cursor')

    assert result['status'] == ('preview' if admitted else 'unavailable')


def test_unknown_outcome_is_durable_and_never_blindly_replayed(imports):
    i = imports
    preview = i.call('preview', agent='cursor')
    i.state['failure'] = True
    assert i.call('apply', receipt=preview['receipt'])['status'] == 'unknown'
    i.subject._PREVIEWS.clear()
    assert i.call('apply', receipt=preview['receipt'])['status'] == 'unknown'
    assert i.call('result', receipt=preview['receipt'])['status'] == 'unknown'
    assert i.effects == ['execute']
    assert 'SECRET' not in str(tree(i.target))


def test_input_changed_during_native_work_is_not_published(imports, monkeypatch):
    i = imports
    preview = i.call('preview', agent='cursor')
    original = i.subject._project
    def concurrent(report):
        if report.get('dry_run') is False:
            (i.target / 'config.yaml').write_text('concurrent edit')
        return original(report)
    monkeypatch.setattr(i.subject, '_project', concurrent)
    assert i.call('apply', receipt=preview['receipt'])['status'] == 'changed'
    assert (i.target / 'config.yaml').read_text() == 'concurrent edit'
    assert not (i.target / 'memories').exists()


def test_snapshot_preserves_empty_conflicts_and_script_modes(imports):
    i = imports
    empty = i.target / 'skills/cursor-imports/already-here'
    empty.mkdir(parents=True)
    script = i.target / 'skills/fixture/run.sh'
    script.parent.mkdir()
    script.write_text('#!/bin/sh\ntrue\n')
    script.chmod(0o755)
    snapshot = i.subject._snapshot(i.target, i.subject._TARGETS)
    copy = i.root / 'snapshot'
    i.subject._materialize(copy, *snapshot)
    assert (copy / 'skills/cursor-imports/already-here').is_dir()
    assert (copy / 'skills/fixture/run.sh').stat().st_mode & 0o777 == 0o755


def test_partial_publication_reconciles_exact_bytes_without_native_replay(imports, monkeypatch):
    i = imports
    preview = i.call('preview', agent='cursor')
    original = i.subject._ledger
    def lost_ack(root_fd, token, result=None):
        if result is not None and result.get('status') == 'applied':
            raise OSError('ack lost after publication')
        return original(root_fd, token, result)
    monkeypatch.setattr(i.subject, '_ledger', lost_ack)
    assert i.call('apply', receipt=preview['receipt'])['status'] == 'unknown'
    monkeypatch.setattr(i.subject, '_ledger', original)
    assert i.call('result', receipt=preview['receipt'])['status'] == 'applied'
    assert i.effects == ['execute', 'sync']


def test_live_memory_publication_excludes_a_save_at_the_final_rename(imports, monkeypatch):
    import fcntl
    import os

    i = imports
    memory = i.target / 'memories/MEMORY.md'
    memory.parent.mkdir()
    memory.write_text('Before preview')
    snapshot = i.subject._snapshot(i.target, i.subject._TARGETS)
    rename = os.rename
    attempts = []

    def competing_save(src, dst, **kwargs):
        if dst == 'MEMORY.md':
            # A native memory writer uses this exact lock inode before accepting a save.
            with (memory.parent / 'MEMORY.md.lock').open('a+') as writer:
                try:
                    fcntl.flock(writer, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    attempts.append('blocked')
                else:
                    memory.write_text('Accepted concurrent save')
                    attempts.append('accepted')
                    fcntl.flock(writer, fcntl.LOCK_UN)
        return rename(src, dst, **kwargs)

    monkeypatch.setattr(os, 'rename', competing_save)
    with i.subject._directory(i.target) as fd:
        i.subject._write(fd, 'memories/MEMORY.md', b'Imported memory', expected=(snapshot[0]['memories/MEMORY.md'], snapshot[1]['memories/MEMORY.md']))
    assert attempts == ['blocked'], 'Import overwrote a save accepted after its final identity check'
    assert memory.read_text() == 'Imported memory'


@pytest.mark.parametrize('name', ['MEMORY.md', 'USER.md'])
def test_import_waits_for_a_live_memory_save_and_rechecks_its_result(imports, monkeypatch, name):
    from contextlib import contextmanager
    import fcntl
    import threading

    i = imports
    path = i.target / 'memories' / name
    path.parent.mkdir()
    path.write_text('Before preview')
    rel = 'memories/' + name
    snapshot = i.subject._snapshot(i.target, i.subject._TARGETS)
    at_lock = threading.Event()
    finished = threading.Event()
    errors = []
    original = i.subject.memory.file_lock

    @contextmanager
    def observed(*args, **kwargs):
        at_lock.set()
        with original(*args, **kwargs):
            yield

    monkeypatch.setattr(i.subject.memory, 'file_lock', observed)
    def publish():
        try:
            with i.subject._directory(i.target) as fd:
                i.subject._write(fd, rel, b'Imported memory', expected=(snapshot[0][rel], snapshot[1][rel]))
        except OSError as error:
            errors.append(error)
        finally:
            finished.set()

    with path.with_name(name + '.lock').open('a+') as writer:
        fcntl.flock(writer, fcntl.LOCK_EX)
        thread = threading.Thread(target=publish)
        thread.start()
        try:
            assert at_lock.wait(EVENT_CEILING), 'Publication did not reach the shared memory lock'
            assert not finished.is_set(), 'Publication ignored the active memory writer'
            path.write_text('Accepted concurrent save')
        finally:
            fcntl.flock(writer, fcntl.LOCK_UN)
    thread.join(EVENT_CEILING)
    assert finished.is_set() and errors, 'A changed memory target was not refused after acquiring its lock'
    assert path.read_text() == 'Accepted concurrent save'
    assert rel + '.lock' not in i.subject._snapshot(i.target, i.subject._TARGETS)[0]


def test_import_rejects_an_escaped_memory_lock_before_publication(imports):
    i = imports
    (i.target / 'memories').mkdir()
    (i.target / 'memories/MEMORY.md.lock').symlink_to(i.other / 'config.yaml')
    before = tree(i.other)
    assert i.call('preview', agent='cursor')['status'] == 'unavailable'
    assert tree(i.other) == before
    assert i.effects == []


def test_import_rechecks_config_policy_after_native_staging(imports, monkeypatch):
    from talaria_sidecar.errors import RpcError

    i = imports
    preview = i.call('preview', agent='cursor')
    checks = []
    def policy(home):
        checks.append(home)
        if len(checks) > 1:
            raise RpcError('Configuration became managed', condition='config_write_refused')
    monkeypatch.setattr(i.subject.config, 'assert_config_writable', policy)
    assert i.call('apply', receipt=preview['receipt'])['status'] == 'unknown'
    assert (i.target / 'config.yaml').read_text() == 'existing config'
    assert not (i.target / 'memories').exists()
    assert i.call('result', receipt=preview['receipt'])['status'] == 'unknown'
