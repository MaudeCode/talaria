"""Talaria preview ownership, paging and refusals run without an Agent or children."""
from dataclasses import dataclass, asdict, field
from types import SimpleNamespace

import pytest

from conftest import fake_module
from talaria_sidecar.errors import InvalidParams, RpcError
from talaria_sidecar.methods import plugin_catalog as subject


@pytest.fixture
def catalog(monkeypatch, tmp_path):
    @dataclass
    class Entry:
        name: str = 'probe'
        title: str = 'Probe'
        repo: str = 'https://example.invalid/plugin'
        sha: str = 'a' * 40
        description: str = 'Synthetic calendar tools'
        tier: str = 'verified'
        category: str = 'tools'
        requires_hermes: str = ''
        platforms: list = field(default_factory=list)
        known_issues: list = field(default_factory=list)
        capabilities: object = field(default_factory=lambda: SimpleNamespace(requires_env=[], provides_tools=[], provides_hooks=[], provides_middleware=[]))
        def to_dict(self):
            return {**asdict(self), 'capabilities': vars(self.capabilities)}

    state = {'home': tmp_path / 'default', 'entries': [Entry()], 'now': 0, 'removed': False,
             'manifest': {'name': 'probe'}, 'deps': [], 'selected': False, 'scan': 'safe', 'tree': 'first', 'metadata': {}}
    effects = []
    class OperationError(Exception):
        pass
    class ScanBlocked(OperationError):
        def __init__(self, scan):
            self.scan_result = scan
            super().__init__(scan.report)
    def removed(*_):
        if state['removed']:
            raise OperationError('Removed by catalog owner')
    def transaction(entry, **kwargs):
        assert kwargs['force'] is False and kwargs['assume_deps_consent'] is False and kwargs['ref'] == entry.sha
        tree = tmp_path / 'stage'
        tree.mkdir(exist_ok=True)
        (tree / 'plugin.yaml').write_text(state['tree'])
        kwargs['before_swap'](state['manifest'], tree)
        scan = SimpleNamespace(verdict=state['scan'], report=state['scan'], scan_provenance={}, findings=[])
        if scan.verdict == 'dangerous':
            raise ScanBlocked(scan)
        effects.append(entry.name)
        return tree, state['manifest'], state['manifest']['name']
    pc = SimpleNamespace(PluginOperationError=OperationError, PluginScanBlocked=ScanBlocked,
        _read_install_metadata=lambda: state['metadata'], _plugins_dir=lambda: state['home'] / 'plugins',
        _sanitize_plugin_name=lambda name, root: root / name)
    native = SimpleNamespace(raise_if_removed=removed, _refuse_unsupported_catalog_platform=lambda _: None, install_catalog_entry=transaction,
        at_catalog_pin=lambda block, sha: sha in (block.get('sha'), block.get('pin')))
    source = SimpleNamespace(load_catalog_live=lambda: state['entries'])
    monkeypatch.setattr(subject, '_agent', lambda: (source, pc, native))
    monkeypatch.setattr(subject, '_receipts', {})
    monkeypatch.setattr(subject, 'time', SimpleNamespace(monotonic=lambda: state['now']))
    def module(name, **values):
        fake_module(monkeypatch, name, **values)
    module('hermes_constants', get_hermes_home=lambda: state['home'])
    module('hermes_cli.plugins_manifest', requires_hermes_error=lambda m: 'Incompatible Hermes version' if m.get('requires_hermes') else None)
    module('hermes_cli.plugin_capabilities', VALID_CAPABILITY_IDS={'tools.override'})
    module('hermes_cli.plugins_auto_update', held_with_ref=lambda row: False)  # no install is held with --ref
    module('pm.plugin_declarations', read_python_declaration=lambda _: SimpleNamespace(install_requirements=state['deps']))
    module('pm.workspace', enabled_plugin_dirs=lambda **_: {state['home'] / 'plugins' / 'probe'} if state['selected'] else set())
    module('hermes_cli.plugins_install_scan', format_scan_report=lambda s: s.report)
    return state, effects, Entry


@pytest.mark.parametrize('change', ['profile', 'pin', 'source', 'requirements', 'tree', 'expired', 'removed', 'unknown', 'missing'])
def test_confirmation_cannot_cross_changed_evidence(catalog, change):
    state, effects, _ = catalog
    token = subject.install('probe')['consent_token']
    if change == 'profile': state['home'] = state['home'].parent / 'other'
    elif change == 'pin': state['entries'][0].sha = 'b' * 40
    elif change == 'source': state['entries'][0].repo += '/different'
    elif change == 'requirements': state['deps'] = ['synthetic-package']
    elif change == 'tree': state['tree'] = 'replacement'
    elif change == 'expired': state['now'] = 301
    elif change == 'removed': state['removed'] = True
    elif change == 'missing': state['entries'] = []
    else: token = 'unknown'
    try:
        result = subject.install('probe', token)
        assert result['status'] == 'blocked'
    except RpcError as exc:
        assert exc.data['condition'] in {'plugin_install_consent_changed', 'plugin_install_refused'}
    assert effects == []


def test_native_dangerous_refusal_cannot_be_overridden_and_tokens_are_single_use(catalog):
    state, effects, _ = catalog
    review = subject.install('probe')
    state['scan'] = 'dangerous'
    assert subject.install('probe', review['consent_token'])['status'] == 'blocked'
    assert effects == []
    state['scan'] = 'safe'
    review = subject.install('probe')
    assert subject.install('probe', review['consent_token'])['enabled'] is False
    assert effects == ['probe']
    with pytest.raises(RpcError): subject.install('probe', review['consent_token'])


@pytest.mark.parametrize('refusal', ['unknown_capability', 'selected', 'version'])
def test_unknown_or_incompatible_or_selected_plugin_is_not_published(catalog, refusal):
    state, effects, _ = catalog
    if refusal == 'unknown_capability': state['manifest']['capabilities'] = ['future.unknown']
    elif refusal == 'selected': state['selected'] = True
    else: state['manifest']['requires_hermes'] = '>=999'
    assert subject.install('probe')['status'] == 'blocked'
    assert effects == []


def test_staged_plugin_active_refuses_default_on_model_provider_until_disabled(catalog, monkeypatch):
    state, effects, _ = catalog
    state['manifest'] = {'name': 'probe', 'kind': 'model-provider'}
    state['tree'] = 'name: probe\nkind: model-provider\n'
    state['deps'] = ['synthetic-dep==1']
    disabled: set[str] = set()

    def staged_plugin_active(staged, target):
        assert staged.is_dir() and target == state['home'] / 'plugins' / 'probe'
        return 'kind: model-provider' in (staged / 'plugin.yaml').read_text() and target.name not in disabled

    fake_module(monkeypatch, 'pm.workspace',
                enabled_plugin_dirs=lambda **_: set(),
                staged_plugin_active=staged_plugin_active)

    blocked = subject.install('probe')
    assert blocked['status'] == 'blocked'
    assert 'activate immediately' in blocked['findings']
    assert effects == []

    # Explicitly disabling the plugin in profile config allows reviewed disabled installation,
    # even when it declares Python dependencies (which stay unapproved and uninstalled).
    disabled.add('probe')
    review = subject.install('probe')
    assert review['status'] == 'needs_consent'
    assert 'synthetic-dep==1' in review['findings']

    # Re-enabling between review and confirmation still blocks before swap.
    disabled.clear()
    reblocked = subject.install('probe', review['consent_token'])
    assert reblocked['status'] == 'blocked'
    assert 'activate immediately' in reblocked['findings']
    assert effects == []

    disabled.add('probe')
    review = subject.install('probe')
    installed = subject.install('probe', review['consent_token'])
    assert installed['status'] == 'installed' and installed['enabled'] is False
    assert effects == ['probe']


# agent-shim: staged-plugin-active
@pytest.mark.parametrize('variant', ['with_staged_param', 'installing_only'])
def test_staged_activation_falls_back_to_enabled_plugin_dirs(catalog, monkeypatch, variant):
    state, effects, _ = catalog
    target_dir = state['home'] / 'plugins' / 'probe'
    seen = []

    if variant == 'with_staged_param':
        def enabled_plugin_dirs(*, installing=None, staged=None):
            seen.append((installing, staged))
            return [target_dir] if state['selected'] else []
    else:
        def enabled_plugin_dirs(*, installing=None):
            seen.append((installing, None))
            return [target_dir] if state['selected'] else []

    fake_module(monkeypatch, 'pm.workspace', enabled_plugin_dirs=enabled_plugin_dirs)

    state['selected'] = True
    blocked = subject.install('probe')
    assert blocked['status'] == 'blocked'
    assert 'activate immediately' in blocked['findings']
    assert effects == []
    assert len(seen) == 1 and seen[0][0] == target_dir
    if variant == 'with_staged_param':
        assert seen[0][1] is not None and seen[0][1].is_dir()

    state['selected'] = False
    review = subject.install('probe')
    assert review['status'] == 'needs_consent'
    installed = subject.install('probe', review['consent_token'])
    assert installed['status'] == 'installed' and installed['enabled'] is False
    assert effects == ['probe']


def test_read_is_bounded_searchable_and_uses_installer_identity(catalog):
    state, effects, Entry = catalog
    state['entries'] += [Entry(name='alpha'), Entry(name='omega', category='memory')]
    installed = state['home'] / 'plugins' / 'different-manifest-name'
    installed.mkdir(parents=True)
    state['metadata'] = {'different-manifest-name': {'revision': 'a' * 40, 'catalog': {'name': 'probe'}}}
    first = subject.catalog('', 0, 2)
    assert [e['name'] for e in first['entries']] == ['alpha', 'omega'] and first['next_offset'] == 2
    row = subject.catalog('verified', 2, 2)['entries'][0]
    assert row['installed_key'] == 'different-manifest-name' and row['can_install'] is False
    assert subject.catalog('memory', 0, 20)['total'] == 1
    assert effects == []


@pytest.mark.parametrize('case, record, can_update', [
    ('behind', {'catalog': {'name': 'probe', 'sha': 'b' * 40, 'pin': 'b' * 40}, 'pinned': True}, True),
    ('at_pin', {'catalog': {'name': 'probe', 'sha': 'a' * 40, 'pin': 'a' * 40}, 'pinned': True}, False),
    ('ref_hold', {'catalog': {'name': 'probe', 'sha': 'b' * 40}, 'pinned': True}, False),
    ('removed', {'catalog': {'name': 'probe', 'sha': 'b' * 40, 'pin': 'b' * 40}, 'pinned': True}, False),
])
def test_only_a_catalog_install_behind_a_movable_pin_can_update(catalog, monkeypatch, case, record, can_update):
    state, _, _ = catalog
    (state['home'] / 'plugins' / 'probe').mkdir(parents=True)
    state['metadata'] = {'probe': record}
    state['removed'] = case == 'removed'
    fake_module(monkeypatch, 'hermes_cli.plugins_auto_update', held_with_ref=lambda row: row.get('pinned') is True and not row['catalog'].get('pin'))
    row = subject.catalog('', 0, 20)['entries'][0]
    assert (row['installed_key'], row.get('can_update', 'missing')) == ('probe', can_update)
    assert subject.catalog_updates(state['metadata']) == ({'probe': 'a' * 40} if can_update else {})


def test_catalog_updates_offers_nothing_without_catalog_installs_or_an_agent(catalog, monkeypatch):
    state, _, _ = catalog
    monkeypatch.setattr(state['entries'][0], 'sha', 'c' * 40)
    assert subject.catalog_updates({'git-plugin': {'source': 'https://example.invalid/git', 'pinned': False}}) == {}
    monkeypatch.setattr(subject, '_agent', lambda: None)
    assert subject.catalog_updates({'probe': {'catalog': {'name': 'probe', 'sha': 'b' * 40}}}) == {}


def test_tree_review_binds_permissions_and_refuses_oversized_content(tmp_path):
    file = tmp_path / 'script.py'
    file.write_text('pass\n')
    before = subject._tree_digest(tmp_path)
    file.chmod(0o755)
    assert subject._tree_digest(tmp_path) != before
    with file.open('wb') as stream:
        stream.truncate(64 * 1024 * 1024 + 1)
    with pytest.raises(RpcError, match='bounded review size'):
        subject._tree_digest(tmp_path)


def test_capability_disclosure_and_opt_in_grant(catalog, monkeypatch):
    state, effects, _ = catalog
    state['manifest'] = {'name': 'probe', 'capabilities': ['tools.override']}
    desc = 'Replace built-in tools (e.g. shell_exec, write_file)'
    cap_hash = '1' * 64
    seen_consents = []
    recorded_consents = []

    class SourceMoved(Exception):
        pass

    def disclosure(manifest):
        declared = [c for c in (manifest.get('capabilities') or []) if c == 'tools.override']
        return {'declared': declared, 'hash': cap_hash, 'descriptions': {c: desc for c in declared}}

    def validate_consent(manifest, sha, consent):
        if consent.get('sha') != sha or consent.get('hash') != disclosure(manifest)['hash']:
            raise SourceMoved('The source or capability review changed.')

    def record_consent(plugin_id, granted, declared):
        recorded_consents.append((plugin_id, list(granted), list(declared)))

    fake_module(monkeypatch, 'hermes_cli.plugin_capabilities',
                VALID_CAPABILITY_IDS={'tools.override'},
                capability_disclosure=disclosure,
                validate_install_consent=validate_consent,
                record_consent=record_consent)

    source, pc, native = subject._agent()
    orig_install = native.install_catalog_entry
    def install_with_consent(entry, **kwargs):
        seen_consents.append(kwargs.get('capability_consent'))
        if kwargs.get('capability_consent') is not None:
            validate_consent(state['manifest'], entry.sha, kwargs['capability_consent'])
        return orig_install(entry, **kwargs)

    native.install_catalog_entry = install_with_consent
    pc.PluginSourceMoved = SourceMoved

    review = subject.install('probe')
    assert review['status'] == 'needs_consent'
    assert review.get('capabilities') == {
        'declared': ['tools.override'],
        'supported': ['tools.override'],
        'unsupported': [],
        'hash': cap_hash,
        'descriptions': {'tools.override': desc},
        'can_grant': True,
    }

    # Unapproved install (grant_capabilities omitted / false) stays zero-grant.
    installed_no_grant = subject.install('probe', review['consent_token'])
    assert installed_no_grant['status'] == 'installed' and installed_no_grant['enabled'] is False
    assert seen_consents[-1] is None
    assert recorded_consents == []

    # Approved install passes bound capability_consent and records consent.
    review2 = subject.install('probe')
    installed_granted = subject.install('probe', review2['consent_token'], grant_capabilities=True)
    assert installed_granted['status'] == 'installed' and installed_granted['enabled'] is False
    assert installed_granted.get('granted_capabilities') == ['tools.override']
    assert seen_consents[-1] == {'sha': 'a' * 40, 'hash': cap_hash, 'approved': ['tools.override']}
    assert recorded_consents == [('probe', ['tools.override'], ['tools.override'])]
    assert len(effects) == 2


def test_capability_consent_refuses_unsupported_and_hash_mismatch(catalog, monkeypatch):
    state, effects, _ = catalog
    state['manifest'] = {'name': 'probe', 'capabilities': ['tools.override']}
    current_hash = {'value': '1' * 64}
    recorded_consents = []

    class SourceMoved(Exception):
        pass

    def disclosure(manifest):
        declared = [c for c in (manifest.get('capabilities') or []) if c == 'tools.override']
        return {'declared': declared, 'hash': current_hash['value'], 'descriptions': {'tools.override': 'Override tools'}}

    fake_module(monkeypatch, 'hermes_cli.plugin_capabilities',
                VALID_CAPABILITY_IDS={'tools.override'},
                capability_disclosure=disclosure,
                validate_install_consent=lambda m, s, c: (_ for _ in ()).throw(SourceMoved('moved')) if c.get('hash') != current_hash['value'] else None,
                record_consent=lambda pid, g, d: recorded_consents.append((pid, list(g), list(d))))

    source, pc, native = subject._agent()
    orig_install = native.install_catalog_entry
    def install_with_consent(entry, **kwargs):
        if kwargs.get('capability_consent') is not None and kwargs['capability_consent'].get('hash') != current_hash['value']:
            raise SourceMoved('moved')
        return orig_install(entry, **kwargs)
    native.install_catalog_entry = install_with_consent
    pc.PluginSourceMoved = SourceMoved

    # Hash mismatch between preview and confirm is refused (even when tree stays identical).
    review = subject.install('probe')
    assert review['status'] == 'needs_consent'
    current_hash['value'] = '2' * 64
    with pytest.raises(RpcError) as exc_info:
        subject.install('probe', review['consent_token'], grant_capabilities=True)
    assert exc_info.value.data['condition'] == 'plugin_install_consent_changed'
    assert effects == [] and recorded_consents == []

    # Unsupported declared capability is refused before publication.
    state['manifest'] = {'name': 'probe', 'capabilities': ['tools.override', 'future.unknown']}
    blocked = subject.install('probe')
    assert blocked['status'] == 'blocked'
    assert effects == [] and recorded_consents == []

    # grant_capabilities without a preview consent_token is rejected as invalid params.
    with pytest.raises(InvalidParams):
        subject.install('probe', grant_capabilities=True)


# agent-shim: plugin-capability-consent
def test_older_agent_without_capability_disclosure_keeps_zero_grant_install(catalog):
    state, effects, _ = catalog
    state['manifest'] = {'name': 'probe', 'capabilities': ['tools.override']}
    source, pc, native = subject._agent()
    orig_install = native.install_catalog_entry

    # Simulate Agent v0.23.6 / v1.0.0 signature: no capability_consent parameter.
    def legacy_install(entry, *, force, ref, allow_removed, assume_deps_consent, before_swap):
        return orig_install(entry, force=force, ref=ref, allow_removed=allow_removed,
                            assume_deps_consent=assume_deps_consent, before_swap=before_swap)

    native.install_catalog_entry = legacy_install

    review = subject.install('probe')
    assert review['status'] == 'needs_consent'
    assert 'capabilities' not in review

    # Requesting grant_capabilities on an older Agent without capability_consent fails closed.
    with pytest.raises(RpcError) as exc_info:
        subject.install('probe', review['consent_token'], grant_capabilities=True)
    assert exc_info.value.data['condition'] == 'plugin_install_refused'
    assert effects == []

    # Normal zero-grant install still works on older Agents.
    review2 = subject.install('probe')
    installed = subject.install('probe', review2['consent_token'])
    assert installed['status'] == 'installed' and installed['enabled'] is False
    assert effects == ['probe']
