"""Native compatibility probe; all files and child hosts belong to the caller's disposable home.

Usage: probe_dashboard_plugins.py AGENT_DIR SCENARIO. ``hosts`` proves discovery, assets, requests and host isolation;
``toggle-off`` and ``toggle-on`` each make one real switch, since each runs the Agent's admission transaction (TAL-2493);
``sibling`` proves an update that changes only a module the API loads by path serves the new code next (TAL-3182).
"""
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace as NS

sys.path.insert(0, sys.argv[1])
scenario = sys.argv[2]
assert scenario in ('hosts', 'toggle-off', 'toggle-on', 'sibling'), scenario
from talaria_sidecar.methods import Registry, dashboard_plugins
from talaria_sidecar.home import scoped_home

base = Path(os.environ['HERMES_HOME'])
other = base / 'profiles' / 'beta'
api = '''
import os
from fastapi import APIRouter, Request
from hermes_cli.web_deps import late
router = APIRouter()
calls = 0
@router.get("/identity")
async def identity(request: Request):
    global calls
    late("_require_token")(request)
    calls += 1
    from pathlib import Path
    return {"home": os.environ["HERMES_HOME"], "source": __file__, "resource": Path(__file__).with_name("profile-resource.txt").read_text(),
            "origin": __spec__.origin, "loader_source": __loader__.get_filename(__name__), "pid": os.getpid(), "query": str(request.url.query), "calls": calls,
            "credentials": [k for k in request.headers if k.lower() in {"authorization", "cookie", "x-hermes-session-token"}]}
'''
secondary = 'talaria-secondary-probe'
for home in (base, other):
    names = ['board'] + ([secondary] if home == other else [])
    # toggle-on starts with the second profile's board switched off.
    enabled = [name for name in names if not (scenario == 'toggle-on' and home == other and name == 'board')]
    home.mkdir(parents=True, exist_ok=True)
    (home / 'config.yaml').write_text('plugins:\n  isolation: in_process\n  enabled: ' + json.dumps(enabled) + '\n')
    for name in names:
        plugin = home / 'plugins' / name
        (plugin / 'dashboard/dist').mkdir(parents=True)
        (plugin / 'plugin.yaml').write_text(f'name: {name}\nversion: 0.0.1\ndescription: Synthetic dashboard\n')
        (plugin / '__init__.py').write_text('raise AssertionError("dashboard must never import this entrypoint")\n')
        (plugin / 'dashboard/manifest.json').write_text(json.dumps({'name':name, 'panel':'dist/index.html', 'api':'api.py'}))
        (plugin / 'dashboard/dist/index.html').write_text(f'<p>{home.name}:{name}</p>')
        (plugin / 'dashboard/api.py').write_text(api)
        (plugin / 'dashboard/profile-resource.txt').write_text(home.name + ':' + name)
registry = Registry(NS(load=lambda: None, ensure_current=lambda: None))
dashboard_plugins.register(registry)
ctx = NS(check_cancelled=lambda: None)
def call(action, home, **params):
    return registry.methods['plugins.dashboard_' + action](ctx, {'profile_home':str(home), **params})
assert call('list', base)['supported'], 'every supported Agent hosts profile dashboards'
from hermes_cli.plugins import get_plugin_manager
hosts = []
request_params = dict(authenticated=True, path='/identity', method='GET', query='profile=wrong&token=secret&q=ok',
                      headers={'authorization':'secret', 'cookie':'secret'}, body='', websocket=False)
def board_enabled(home):
    return next(p for p in call('list', home)['plugins'] if p['name'] == 'board')['enabled']
try:
    if scenario == 'hosts':
        assert secondary not in [p['name'] for p in call('list', base)['plugins']]
        assert secondary in [p['name'] for p in call('list', other)['plugins']]
        for home in (base, other):
            row = next(p for p in call('list', home)['plugins'] if p['name'] == 'board')
            assert row['panel'] == 'dist/index.html' and row['enabled'], row
            asset = call('asset', home, name='board', path='dist/index.html')
            assert base64.b64decode(asset['body']) == f'<p>{home.name}:board</p>'.encode(), asset
            result = call('request', home, name='board', **request_params)
            assert result['status'] == 200, result
            identity = json.loads(base64.b64decode(result['body']))
            assert Path(identity['home']).resolve() == home.resolve(), identity
            assert Path(identity['source']).resolve() == (home / 'plugins/board/dashboard/api.py').resolve(), identity
            assert identity['origin'] == identity['source'] == identity['loader_source'], identity
            assert identity['resource'] == home.name + ':board', identity
            assert identity['calls'] == 1, identity
            assert identity['pid'] != os.getpid() and identity['credentials'] == [] and identity['query'] == 'q=ok', identity
            with scoped_home(home, load_plugins=False):
                host = get_plugin_manager()._plugin_host()
                hosts.append(host)
            # Same cached app, concurrent admitted/refused IPC calls. No HTTP marker grants admission.
            admitted_dir = str(home / 'plugins/board/dashboard')
            root = Path(admitted_dir).resolve()
            snapshot = dashboard_plugins._api_source(str(root), 'api.py', (root / 'api.py').read_bytes())
            def request(admitted, source=snapshot):
                result = host.asgi_request('board', admitted_dir, source, 'GET', '/identity',
                                          'authenticated=true', [('X-Hosted-Http-Authenticated','true')], b'', timeout=10, authenticated=admitted)
                return result['status'], json.loads(result['body'])['calls'] if result['status'] == 200 else None
            with ThreadPoolExecutor(max_workers=4) as pool:
                results = list(pool.map(request, [True, False, True, False]))
                assert [status for status, _ in results] == [200, 401, 200, 401]
                assert sorted(count for _, count in results if count is not None) == [2, 3], results
            # The host executes the checked snapshot, never the mutable plugin file beside the admitted directory.
            checked = api.replace('calls = 0', 'calls = 100').encode()
            (root / 'api.py').write_text('raise AssertionError("the mutable plugin path was loaded")\n')
            assert request(True, dashboard_plugins._api_source(str(root), 'api.py', checked)) == (200, 101)
        assert call('asset', base, name=secondary, path='dist/index.html')['status'] == 404
        secondary_result = call('request', other, name=secondary, **request_params)
        assert secondary_result['status'] == 200, secondary_result
        secondary_identity = json.loads(base64.b64decode(secondary_result['body']))
        assert Path(secondary_identity['source']).resolve() == (other / 'plugins' / secondary / 'dashboard/api.py').resolve(), secondary_identity
        assert secondary_identity['pid'] == hosts[1].pid
        assert secondary_identity['resource'] == other.name + ':' + secondary
        assert hosts[0].pid != hosts[1].pid
        # A profile whose name now leads to another directory serves nothing, and the Agent's own guard refuses it.
        admitted_dir = str(other / 'plugins' / secondary / 'dashboard')
        snapshot = dashboard_plugins._api_source(admitted_dir, 'api.py', api.encode())
        other.rename(other.with_name('beta-moved'))
        other.symlink_to(other.with_name('beta-moved'))
        assert call('request', other, name=secondary, **request_params)['status'] == 404
        from hermes_cli import plugin_isolation
        if hasattr(plugin_isolation, 'refuse_moved_plugin_dir'):
            from hermes_cli.plugins_loader import PluginHomeMoved
            try:
                hosts[1].asgi_request(secondary, admitted_dir, snapshot, 'GET', '/identity', '', [], b'', timeout=10, authenticated=True)
                raise AssertionError('a moved profile served its dashboard API')
            except PluginHomeMoved:
                pass
        print('native profile discovery, credential stripping, host isolation, concurrent request-local admission, '
              'checked-snapshot execution and moved-profile refusal passed')
    elif scenario == 'sibling':
        # The API loads a sibling by path under the module name the Agent's host tracks for this plugin.
        dashboard = base / 'plugins/board/dashboard'
        (dashboard / 'api.py').write_text('''
import importlib.util
import sys
from pathlib import Path
from fastapi import APIRouter
spec = importlib.util.spec_from_file_location("hermes_dashboard_plugin_board_helper", Path(__file__).with_name("helper.py"))
helper = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = helper
spec.loader.exec_module(helper)
router = APIRouter()
@router.get("/identity")
async def identity():
    return {"version": helper.VERSION}
''')
        def version():
            result = call('request', base, name='board', **request_params)
            assert result['status'] == 200, result
            return json.loads(base64.b64decode(result['body']))['version']
        (dashboard / 'helper.py').write_text('VERSION = "before"\n')
        assert version() == 'before'
        with scoped_home(base, load_plugins=False):
            hosts.append(get_plugin_manager()._plugin_host())
        (dashboard / 'helper.py').write_text('VERSION = "after"\n')
        assert version() == 'after', 'an update that changed only a sibling module kept serving the old app'
        print('an updated sibling module serves on the next request')
    elif scenario == 'toggle-off':
        call('toggle', other, name='board', enabled=False)
        assert not board_enabled(other)
        assert board_enabled(base)
        assert call('request', other, name='board', **request_params)['status'] == 404, 'a disabled plugin serves nothing'
        print('a real switch off persisted for one profile')
    else:
        assert not board_enabled(other)
        call('toggle', other, name='board', enabled=True)
        assert board_enabled(other)
        assert board_enabled(base)
        print('a real switch on persisted for one profile')
finally:
    for host in hosts:
        host.shutdown()
    dashboard_plugins.close_dashboard_sources()
