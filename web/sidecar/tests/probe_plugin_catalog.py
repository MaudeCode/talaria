"""Real local Git pin, native scan and provenance; no account or dependency downloads."""
import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, sys.argv[1])
from talaria_sidecar.methods import Registry, commands

registry = Registry(SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
commands.register(registry)
home = Path(os.environ['HERMES_HOME'])
home.mkdir(parents=True, exist_ok=True)

def call(method, **params):
    return registry.methods[method](None, {'profile_home': str(home), **params})

from hermes_cli import plugin_capabilities, plugin_catalog as catalog, plugins_cmd as pc, plugins_cmd_catalog as native
from pm import workspace
from talaria_sidecar.errors import RpcError

def make_repo(dirname, manifest_yaml, deps):
    repo = home.parent / dirname
    repo.mkdir()
    def git(*args):
        return subprocess.check_output(['git', '-C', str(repo), *args], text=True).strip()
    git('init', '-q')
    git('config', 'user.name', 'Synthetic')
    git('config', 'user.email', 'test@example.invalid')
    (repo / 'plugin.yaml').write_text(manifest_yaml)
    (repo / '__init__.py').write_text('def register(ctx):\n    pass\n')
    deps_toml = ', '.join(json.dumps(d) for d in deps)
    (repo / 'pyproject.toml').write_text(f'[project]\nname={json.dumps(dirname)}\nversion="1.0.0"\ndependencies=[{deps_toml}]\n')
    git('add', '.')
    git('commit', '-qm', 'synthetic reviewed package')
    return repo, git('rev-parse', 'HEAD')

repo, sha = make_repo('source', 'name: catalog-probe\nversion: 1.0.0\n', [])
mp_nodeps_repo, mp_nodeps_sha = make_repo(
    'mp-nodeps', 'name: mp-nodeps\nkind: model-provider\nversion: 1.0.0\n', [])
mp_deps_repo, mp_deps_sha = make_repo(
    'mp-withdeps', 'name: mp-withdeps\nkind: model-provider\nversion: 1.0.0\n', ['synthetic-never-install==1'])
cap_approved_repo, cap_approved_sha = make_repo(
    'cap-approved', 'name: cap-approved\nversion: 1.0.0\ncapabilities:\n  - tools.override\n', [])
cap_unapproved_repo, cap_unapproved_sha = make_repo(
    'cap-unapproved', 'name: cap-unapproved\nversion: 1.0.0\ncapabilities:\n  - tools.override\n', [])
cap_unsupported_repo, cap_unsupported_sha = make_repo(
    'cap-unsupported', 'name: cap-unsupported\nversion: 1.0.0\ncapabilities:\n  - future.unknown\n', [])

entry = catalog.PluginCatalogEntry(name='catalog-probe', repo=repo.as_uri(), sha=sha,
                                   description='Synthetic pinned plugin', maintainer='Fixture', tier='official', category='tools')
mp_nodeps_entry = catalog.PluginCatalogEntry(name='mp-nodeps', repo=mp_nodeps_repo.as_uri(), sha=mp_nodeps_sha,
                                             description='Synthetic model-provider plugin', maintainer='Fixture', tier='official', category='providers')
mp_deps_entry = catalog.PluginCatalogEntry(name='mp-withdeps', repo=mp_deps_repo.as_uri(), sha=mp_deps_sha,
                                           description='Synthetic model-provider plugin with deps', maintainer='Fixture', tier='official', category='providers')
cap_approved_entry = catalog.PluginCatalogEntry(name='cap-approved', repo=cap_approved_repo.as_uri(), sha=cap_approved_sha,
                                                description='Synthetic capability plugin (approved)', maintainer='Fixture', tier='official', category='tools')
cap_unapproved_entry = catalog.PluginCatalogEntry(name='cap-unapproved', repo=cap_unapproved_repo.as_uri(), sha=cap_unapproved_sha,
                                                  description='Synthetic capability plugin (unapproved)', maintainer='Fixture', tier='official', category='tools')
cap_unsupported_entry = catalog.PluginCatalogEntry(name='cap-unsupported', repo=cap_unsupported_repo.as_uri(), sha=cap_unsupported_sha,
                                                   description='Synthetic unsupported capability plugin', maintainer='Fixture', tier='official', category='tools')
entries = {
    'catalog-probe': entry,
    'mp-nodeps': mp_nodeps_entry,
    'mp-withdeps': mp_deps_entry,
    'cap-approved': cap_approved_entry,
    'cap-unapproved': cap_unapproved_entry,
    'cap-unsupported': cap_unsupported_entry,
}

with patch.object(catalog, 'load_catalog_live', return_value=list(entries.values())), \
     patch.object(native, 'get_live_catalog_entry', side_effect=lambda name: entries.get(name)), \
     patch.object(native, 'raise_if_removed'):
    rows = call('plugins.catalog', query='catalog-probe', offset=0, limit=20)
    assert [r['name'] for r in rows['entries']] == ['catalog-probe'], 'Plugins RPC must expose the reviewed native catalog'
    assert not (home / 'plugins' / 'catalog-probe').exists(), 'A read installed a plugin'
    review = call('plugins.install', name='catalog-probe')
    assert review['status'] == 'needs_consent', review
    assert not (home / 'plugins' / 'catalog-probe').exists()
    # A dangerous verdict at the reviewed pin still cannot reach publication.
    from tools import plugin_guard
    from tools.skills_guard import ScanResult
    with patch.object(plugin_guard, 'scan_plugin', return_value=ScanResult(skill_name='catalog-probe', source=str(repo), trust_level='official', verdict='dangerous')):
        blocked = call('plugins.install', name='catalog-probe', consent_token=review['consent_token'])
    assert blocked['status'] == 'blocked' and not (home / 'plugins' / 'catalog-probe').exists(), blocked
    review = call('plugins.install', name='catalog-probe')
    result = call('plugins.install', name='catalog-probe', consent_token=review['consent_token'])
    assert result['status'] == 'installed' and result['enabled'] is False, result
    record = json.loads((home / 'plugins' / '.install-metadata.json').read_text())['catalog-probe']
    assert record['catalog']['sha'] == sha and record['catalog']['pin'] == sha, record
    assert 'catalog-probe' not in pc._get_enabled_set()
    listed = call('plugins.list', selected_providers={})
    installed_row = next(row for row in listed['plugins'] if row['key'] == 'catalog-probe')
    assert installed_row['enabled'] is False, installed_row
    assert call('plugins.catalog', query='catalog-probe', offset=0, limit=20)['entries'][0]['installed_key'] == 'catalog-probe'
    # On Agent v1.0.1+ (which exposes staged_plugin_active), an unlisted kind: model-provider plugin
    # would activate immediately on swap and must be refused during review before swap (with or without deps).
    # agent-shim: staged-plugin-active
    mp_blocked = None
    if hasattr(workspace, 'staged_plugin_active'):
        mp_blocked = call('plugins.install', name='mp-nodeps')
        assert mp_blocked['status'] == 'blocked' and 'activate immediately' in mp_blocked['findings'], mp_blocked
        assert not (home / 'plugins' / 'mp-nodeps').exists(), 'Default-on model-provider was installed without disabled config'
        mp_deps_blocked = call('plugins.install', name='mp-withdeps')
        assert mp_deps_blocked['status'] == 'blocked' and 'activate immediately' in mp_deps_blocked['findings'], mp_deps_blocked
        assert 'Install declined' not in mp_deps_blocked['findings'], mp_deps_blocked
        assert not (home / 'plugins' / 'mp-withdeps').exists()
    # Explicitly disabling both model-provider plugins in profile config allows reviewed disabled install
    # across all supported Agent releases, without installing declared Python dependencies.
    (home / 'config.yaml').write_text('plugins:\n  disabled:\n    - mp-nodeps\n    - mp-withdeps\n')
    from hermes_cli.plugins import get_plugin_manager
    for mp_name in ('mp-nodeps', 'mp-withdeps'):
        mp_review = call('plugins.install', name=mp_name)
        assert mp_review['status'] == 'needs_consent', mp_review
        mp_installed = call('plugins.install', name=mp_name, consent_token=mp_review['consent_token'])
        assert mp_installed['status'] == 'installed' and mp_installed['enabled'] is False, mp_installed
        get_plugin_manager().discover_and_load(force=True)
        mp_listed = call('plugins.list', selected_providers={})
        mp_row = next(row for row in mp_listed['plugins'] if row['key'] == mp_name)
        assert mp_row['enabled'] is False, mp_row
    # Capability disclosure and install-time consent (TAL-3124): v1.0.1+ exposes capability_disclosure and
    # install_catalog_entry(..., capability_consent=...); older releases keep zero-grant disabled installs.
    # agent-shim: plugin-capability-consent
    cap_unsupported = call('plugins.install', name='cap-unsupported')
    assert cap_unsupported['status'] == 'blocked' and not (home / 'plugins' / 'cap-unsupported').exists(), cap_unsupported
    cap_review = None
    cap_installed = None
    if hasattr(plugin_capabilities, 'capability_disclosure'):
        cap_review = call('plugins.install', name='cap-approved')
        assert cap_review['status'] == 'needs_consent', cap_review
        caps = cap_review.get('capabilities')
        assert isinstance(caps, dict) and caps['declared'] == ['tools.override'] and caps['supported'] == ['tools.override'] and caps['unsupported'] == [] and caps['can_grant'] is True, cap_review
        assert isinstance(caps['hash'], str) and caps['hash'] and caps['descriptions'].get('tools.override'), cap_review
        cap_installed = call('plugins.install', name='cap-approved', consent_token=cap_review['consent_token'], grant_capabilities=True)
        assert cap_installed['status'] == 'installed' and cap_installed['enabled'] is False, cap_installed
        assert cap_installed.get('granted_capabilities') == ['tools.override'], cap_installed
        assert plugin_capabilities.granted_capabilities('cap-approved') == frozenset({'tools.override'})
        # Unapproved install leaves capabilities ungranted.
        unapproved_review = call('plugins.install', name='cap-unapproved')
        assert unapproved_review['status'] == 'needs_consent', unapproved_review
        unapproved_installed = call('plugins.install', name='cap-unapproved', consent_token=unapproved_review['consent_token'], grant_capabilities=False)
        assert unapproved_installed['status'] == 'installed' and unapproved_installed['enabled'] is False, unapproved_installed
        assert plugin_capabilities.granted_capabilities('cap-unapproved') == frozenset()
    else:
        legacy_review = call('plugins.install', name='cap-unapproved')
        assert legacy_review['status'] == 'needs_consent' and 'capabilities' not in legacy_review, legacy_review
        try:
            call('plugins.install', name='cap-unapproved', consent_token=legacy_review['consent_token'], grant_capabilities=True)
            raise AssertionError('Expected older Agent to refuse grant_capabilities=True')
        except RpcError as exc:
            assert exc.data.get('condition') == 'plugin_install_refused', exc.data
        legacy_review2 = call('plugins.install', name='cap-unapproved')
        legacy_installed = call('plugins.install', name='cap-unapproved', consent_token=legacy_review2['consent_token'])
        assert legacy_installed['status'] == 'installed' and legacy_installed['enabled'] is False, legacy_installed
        assert plugin_capabilities.granted_capabilities('cap-unapproved') == frozenset()
    # Use the native dependency-consent boundary; never run the package resolver for this fixture.
    (repo / 'pyproject.toml').write_text('[project]\nname="dependency-probe"\nversion="1.0.0"\ndependencies=["synthetic-never-install==1"]\n')
    consented, _reason = pc._install_plugin_python_deps({'name': 'dependency-probe'}, repo, pc._console(), assume_yes=False)
    assert consented is False, 'Nonempty dependencies were approved without owner consent'
print('TYPED_CATALOG=' + json.dumps({'catalog': rows, 'review': review, 'blocked': blocked, 'installed': result,
                                     **({'mp_blocked': mp_blocked} if mp_blocked is not None else {}),
                                     **({'cap_review': cap_review, 'cap_installed': cap_installed} if cap_review is not None else {}),
                                     'cap_unsupported': cap_unsupported}))
