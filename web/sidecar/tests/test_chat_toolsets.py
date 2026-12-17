"""``chat.start`` without a session override builds the Agent with the profile's ``platform_toolsets.cli``, resolved by
the pinned Agent's own ``_get_platform_tools`` under the turn's profile home; an override still replaces it, keeping the
defaults' unlisted toolsets (TAL-3183)."""

from __future__ import annotations

import json
import subprocess

from conftest import AGENT_DIR, AGENT_PYTHON, isolated_env, requires_agent
from talaria_sidecar import harness_toolset

# Runs on the Agent interpreter: real config loading and toolset resolution, a stand-in AIAgent that records its kwargs.
PROBE = """
import json, os, sys
from pathlib import Path
sys.path.append(sys.argv[1])
from talaria_sidecar.home import scoped_home
from talaria_sidecar.methods import chat
from toolsets import resolve_toolset

seen = []

class FakeAgent:
    def __init__(self, **kwargs):
        seen.append(kwargs.get("enabled_toolsets"))

    def run_conversation(self, **kwargs):
        return {"final_response": "ok", "messages": []}

class Ctx:
    cancelled = False

    def emit(self, event, data=None):
        pass

chat._agent_class = lambda: FakeAgent
chat._resolve_runtime = lambda provider, model: {"model": "m", "provider": "p"}
root = Path(os.environ["HERMES_HOME"])
cases = [("custom", None), ("plain", None), ("legacy", None), ("custom", ["memory"]), ("engine", ["memory"])]
for i, (profile, override) in enumerate(cases):
    home = root if profile == "custom" else root / "profiles" / profile
    params = {"profile_home": str(home), "session_id": f"s{i}", "stream_id": f"st{i}", "user_message": "hi", "model": "m", "model_provider": "p", "enabled_toolsets": override}
    with scoped_home(home):
        result = chat.start(Ctx(), params)
    assert result["status"] == "completed", result
print(json.dumps([seen, [sorted({tool for name in toolsets for tool in resolve_toolset(name)}) for toolsets in seen]]))
"""


@requires_agent
def test_turn_toolsets_follow_the_profile_config_unless_overridden(tmp_path) -> None:
    root = tmp_path / ".hermes"
    root.mkdir()
    (root / "config.yaml").write_text("platform_toolsets:\n  cli: [web, file, memory]\n")
    (root / "profiles" / "plain").mkdir(parents=True)
    (root / "profiles" / "legacy").mkdir(parents=True)
    (root / "profiles" / "legacy" / "config.yaml").write_text("platform_toolsets:\n  cli: [hermes]\n")
    (root / "profiles" / "engine").mkdir(parents=True)
    (root / "profiles" / "engine" / "config.yaml").write_text("context:\n  engine: lcm\nplatform_toolsets:\n  cli: [file, memory]\n")
    env = isolated_env(root)
    run = subprocess.run([AGENT_PYTHON, "-c", PROBE, str(AGENT_DIR)], env=env, capture_output=True, text=True, timeout=120)
    assert run.returncode == 0, run.stderr[-4000:]
    (custom, plain, legacy, override, engine), (_, plain_tools, legacy_tools, _, _) = json.loads(run.stdout.strip().splitlines()[-1])
    # The profile's saved CLI list, nothing it omitted.
    assert isinstance(custom, list) and {"web", "file", "memory"} <= set(custom), custom
    assert "terminal" not in custom and "browser" not in custom, custom
    # No saved list: the CLI default, with the Agent's default-off toolsets still off.
    assert isinstance(plain, list) and {"terminal", "file", "web"} <= set(plain), plain
    assert not {"homeassistant", "discord_admin", "kanban", "spotify"} & set(plain), plain
    # The legacy ``hermes`` name is never passed through and still grants every tool of the CLI default.
    assert isinstance(legacy, list) and "hermes" not in legacy and set(plain_tools) <= set(legacy_tools), legacy
    # A session-level override replaces the profile default, and gains no unlisted toolset the default lacks.
    assert override == ["memory"]
    # TAL-3183: no switch offers ``context_engine``, so an override keeps the plugin engine's tools the default carries.
    assert engine == ["memory", "context_engine"], engine


POLICY_PROBE = r'''
import json, os, sys
from pathlib import Path
sys.path.append(sys.argv[1])
from talaria_sidecar.home import scoped_home
from talaria_sidecar.methods import chat
from model_tools import get_tool_definitions
from tools import calls
from agent import conversation_compression_manual as manual
from types import SimpleNamespace

seen = []
class Agent:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.session_id = kwargs['session_id']
        seen.append(self)
    def run_conversation(self, **kwargs):
        return {'final_response': 'ok', 'messages': []}
    def close(self):
        pass
class Ctx:
    cancelled = False
    def emit(self, *args):
        pass
chat._agent_class = lambda: Agent
chat._resolve_runtime = lambda *args: {'model': 'm', 'provider': 'p', 'api_key': 'synthetic'}
chat._discover_mcp_tools = lambda run: None
manual.compress_now = lambda *a, **k: SimpleNamespace(status='lock_skipped', after_messages=[], before_tokens=0, after_tokens=0, summary=None)
manual.render_compress_result = lambda result: []
root = Path(os.environ['HERMES_HOME'])
params = {'profile_home': str(root), 'session_id': 'policy-session', 'stream_id': 'one', 'model': 'm', 'model_provider': 'p', 'user_message': 'hi', 'enabled_toolsets': ['todo', 'file'], 'conversation_history': []}

def catalog(agent):
    kw = {k: agent.kwargs.get(k) for k in ('enabled_toolsets', 'disabled_toolsets')}
    raw = get_tool_definitions(**kw, quiet_mode=True, skip_tool_search_assembly=True)
    search, _ = calls._dispatch_bridge_tool('tool_search', {'queries': ['todo']}, **kw)
    describe, _ = calls._dispatch_bridge_tool('tool_describe', {'names': ['todo_list']}, **kw)
    return {'tools': [d['function']['name'] for d in raw], 'search': search, 'describe': describe}

with scoped_home(root):
    assert chat.start(Ctx(), params)['status'] == 'completed'
    initial = catalog(seen[-1])
(root / 'config.yaml').write_text('agent:\n  disabled_toolsets: [todo]\nplatform_toolsets:\n  cli: [file, todo]\n')
with scoped_home(root):
    assert chat.start(Ctx(), {**params, 'stream_id': 'two'})['status'] == 'completed'
    turn = catalog(seen[-1])
    chat.compress(Ctx(), params)
    compression = catalog(seen[-1])
print(json.dumps({'initial': initial, 'turn': turn, 'compression': compression, 'constructions': len(seen)}))
'''


@requires_agent
def test_disabled_toolsets_win_over_overrides_and_cached_agents(tmp_path) -> None:
    root = tmp_path / '.hermes'
    root.mkdir()
    (root / 'config.yaml').write_text('platform_toolsets:\n  cli: [file, todo]\n')
    run = subprocess.run([AGENT_PYTHON, '-c', POLICY_PROBE, str(AGENT_DIR)], env=isolated_env(root), capture_output=True, text=True, timeout=120)
    assert run.returncode == 0, run.stderr[-4000:]
    result = json.loads(run.stdout.strip().splitlines()[-1])
    assert 'todo_list' in result['initial']['tools']
    assert 'todo_list' in result['initial']['search']
    for path in ('turn', 'compression'):
        assert 'todo_list' not in result[path]['tools'], f'{path} re-enabled disabled todo: {result[path]}'
        assert 'read_file' in result[path]['tools']
        assert 'todo_list' not in json.dumps(result[path]['search'])
        # v0.22.3 reports a registered tool absent from the session under errors, earlier Agents under not_found.
        describe = json.loads(result[path]['describe'])
        assert 'todo_list' not in describe.get('tools', {})
        assert 'todo_list' in describe.get('not_found', []) or 'todo_list' in describe.get('errors', {})
    assert result['constructions'] == 3, 'a policy change must replace the cached Agent'


@requires_agent
def test_catalog_reports_profile_policy_and_preserves_unknown_selection(handshaken, hermes_home) -> None:
    (hermes_home / 'config.yaml').write_text('agent:\n  disabled_toolsets: "[\'todo\']"\nplatform_toolsets:\n  cli: [file, todo]\n')
    params = {'profile_home': str(hermes_home), 'enabled_toolsets': ['todo', 'file', 'missing-toolset']}
    result = handshaken.result('toolsets.catalog', params)
    rows = {r['name']: r for r in result['toolsets']}
    assert rows['todo']['available'] is False
    assert rows['todo']['unavailable_reason'] == 'disabled'
    assert rows['todo']['selected'] is True
    assert rows['file']['available'] is True
    assert rows['missing-toolset']['available'] is False
    assert [rows[name]['group'] for name in ('todo', 'file', 'missing-toolset')] == ['not_available', 'available', 'not_available']
    assert result['selected_toolsets'] == params['enabled_toolsets']
    defaults = handshaken.result('toolsets.catalog', {**params, 'enabled_toolsets': None})
    assert defaults['using_defaults'] is True
    assert 'todo' not in defaults['selected_toolsets']
    # TAL-2144: an explicit selection still reports the profile's defaults, so a reset shows them at once.
    assert result['default_toolsets'] == defaults['default_toolsets'] == defaults['selected_toolsets']
    named = hermes_home / 'profiles' / 'clean'
    named.mkdir(parents=True)
    (named / 'config.yaml').write_text('platform_toolsets:\n  cli: [todo]\n')
    clean = handshaken.result('toolsets.catalog', {'profile_home': str(named), 'enabled_toolsets': None})
    assert next(r for r in clean['toolsets'] if r['name'] == 'todo')['available'] is True


@requires_agent
def test_catalog_offers_no_switch_for_the_agents_unlisted_toolsets(handshaken, hermes_home) -> None:
    """TAL-3183: the Agent never offers ``UNLISTED_TOOLSETS`` as a switch, even while a plugin engine puts one in the defaults."""
    (hermes_home / 'config.yaml').write_text('context:\n  engine: lcm\nplatform_toolsets:\n  cli: [file]\n')
    unlisted = {'context_engine', 'discord', 'discord_admin'}
    for selection in (None, ['file', 'discord']):
        result = handshaken.result('toolsets.catalog', {'profile_home': str(hermes_home), 'enabled_toolsets': selection})
        assert not unlisted & {row['name'] for row in result['toolsets']}, selection
        assert 'context_engine' in result['default_toolsets'] and 'file' in {row['name'] for row in result['toolsets']}
    # The selection a turn runs with, which the server's delegation check reads (TAL-1165).
    override = handshaken.result('toolsets.catalog', {'profile_home': str(hermes_home), 'enabled_toolsets': ['file']})
    assert override['selected_toolsets'] == ['file', 'context_engine'], override['selected_toolsets']


@requires_agent
def test_catalog_names_tools_a_legacy_disabled_entry_strips(handshaken, hermes_home) -> None:
    """TAL-1813: ``search`` cuts ``web_search`` out of ``web``, and legacy ``vision_tools`` empties ``vision`` without naming it."""
    (hermes_home / 'config.yaml').write_text('agent:\n  disabled_toolsets: [search, vision_tools]\n')
    rows = {r['name']: r for r in handshaken.result('toolsets.catalog', {'profile_home': str(hermes_home), 'enabled_toolsets': ['web']})['toolsets']}

    def stripped(name):
        return rows[name].get('stripped_tools'), rows[name].get('stripped_by')

    assert stripped('web') == (['web_search'], ['search'])
    assert stripped('file') == ([], [])
    # A wholly stripped toolset is reported by its reason.
    assert stripped('vision') == ([], [])
    assert rows['vision']['unavailable_reason'] == 'disabled'
    assert rows['search']['unavailable_reason'] == 'disabled' and stripped('search') == ([], [])


@requires_agent
def test_catalog_discovers_named_profile_plugin_before_any_turn(handshaken, hermes_home) -> None:
    named = hermes_home / 'profiles' / 'plugin-profile'
    plugin = named / 'plugins' / 'catalog-plugin'
    plugin.mkdir(parents=True)
    (plugin / 'plugin.yaml').write_text('name: catalog-plugin\nversion: 0.0.1\n')
    (plugin / '__init__.py').write_text('''def register(ctx):
    ctx.register_tool(name='catalog_probe', toolset='catalog_plugin',
        schema={'name': 'catalog_probe', 'description': 'Synthetic catalog tool', 'parameters': {'type': 'object', 'properties': {}}},
        handler=lambda args, **kwargs: '{}')
''')
    config = 'plugins:\n  isolation: in_process\n  enabled: [catalog-plugin]\nplatform_toolsets:\n  cli: [catalog_plugin]\n'
    (named / 'config.yaml').write_text(config)
    params = {'profile_home': str(named), 'enabled_toolsets': ['file']}
    rows = handshaken.result('toolsets.catalog', params)['toolsets']
    dynamic = [row for row in rows if row['name'] == 'catalog_plugin']
    assert len(dynamic) == 1, 'first-open catalog omitted the installed plugin toolset'
    assert dynamic[0]['available'] is True and dynamic[0]['selected'] is False
    defaults = handshaken.result('toolsets.catalog', {**params, 'enabled_toolsets': None})
    assert 'catalog_plugin' in defaults['selected_toolsets']
    (named / 'config.yaml').write_text(config + 'agent:\n  disabled_toolsets: [catalog_plugin]\n')
    rows = handshaken.result('toolsets.catalog', {**params, 'enabled_toolsets': ['catalog_plugin']})['toolsets']
    assert next(row for row in rows if row['name'] == 'catalog_plugin')['available'] is False
    other = handshaken.result('toolsets.catalog', {'profile_home': str(hermes_home), 'enabled_toolsets': None})
    assert not any(row['name'] == 'catalog_plugin' for row in other['toolsets'])


@requires_agent
def test_own_toolsets_are_registered_and_listed_with_talaria_off_and_harness_on_by_default(handshaken, hermes_home) -> None:
    """TAL-1164: the sidecar's own ``talaria`` toolset is in the catalog, never a profile default, and the picker turns it on.
    TAL-1963: its ``harness`` toolset is a default unless ``agent.disabled_toolsets`` names it, which no selection overrides."""
    defaults = handshaken.result('toolsets.catalog', {'profile_home': str(hermes_home), 'enabled_toolsets': None})
    row = next((r for r in defaults['toolsets'] if r['name'] == 'talaria'), None)
    assert row is not None, 'the talaria toolset is missing from the catalog'
    assert row['available'] is True and row['selected'] is False, row
    assert row['description'] == "List, start, message, branch, organise, summarise and compress this profile's Talaria chats, wait on or stop their turns, manage their queued messages, see what they wait on and answer their questions and approvals, read or set their goals, organise this profile's projects and workspaces, list profiles, and list your background work."
    assert 'talaria' not in defaults['selected_toolsets']
    picked = handshaken.result('toolsets.catalog', {'profile_home': str(hermes_home), 'enabled_toolsets': ['file', 'talaria']})
    assert next(r for r in picked['toolsets'] if r['name'] == 'talaria')['selected'] is True
    harness = lambda result: next(r for r in result['toolsets'] if r['name'] == 'harness')  # noqa: E731
    assert harness(defaults) == {'name': 'harness', 'description': harness_toolset.TOOLSET_DESCRIPTION,
                                 'available': True, 'selected': True, 'unavailable_reason': None, 'stripped_tools': [], 'stripped_by': [], 'group': 'available'}
    assert 'harness' in defaults['selected_toolsets']
    (hermes_home / 'config.yaml').write_text('agent:\n  disabled_toolsets: [harness]\n')
    disabled = handshaken.result('toolsets.catalog', {'profile_home': str(hermes_home), 'enabled_toolsets': None})
    assert 'harness' not in disabled['selected_toolsets'] and harness(disabled)['available'] is False
    forced = handshaken.result('toolsets.catalog', {'profile_home': str(hermes_home), 'enabled_toolsets': ['file', 'harness']})
    assert harness(forced)['available'] is False and harness(forced)['unavailable_reason'] == 'disabled'


HARNESS_PROBE = r'''
import json, os, sys
from pathlib import Path
sys.path.append(sys.argv[1])
from talaria_sidecar import harness_toolset
from talaria_sidecar.home import scoped_home
from talaria_sidecar.methods import chat
from model_tools import get_tool_definitions

harness_toolset.register()
seen = []
class Agent:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.session_id = kwargs['session_id']
        seen.append(kwargs)
    def run_conversation(self, **kwargs):
        return {'final_response': 'ok', 'messages': []}
    def close(self):
        pass
class Ctx:
    cancelled = False
    def emit(self, *args):
        pass
chat._agent_class = lambda: Agent
chat._resolve_runtime = lambda *args: {'model': 'm', 'provider': 'p', 'api_key': 'synthetic'}
chat._discover_mcp_tools = lambda run: None
root = Path(os.environ['HERMES_HOME'])
out = {}
for i, (case, override) in enumerate([('default', None), ('override', ['file', 'harness']), ('disabled', None), ('disabled_override', ['file', 'harness'])]):
    if case == 'disabled':
        (root / 'config.yaml').write_text('agent:\n  disabled_toolsets: [harness]\nplatform_toolsets:\n  cli: [file]\n')
    params = {'profile_home': str(root), 'session_id': f'harness-{i}', 'stream_id': f'st{i}', 'model': 'm', 'model_provider': 'p', 'user_message': 'hi', 'enabled_toolsets': override, 'conversation_history': []}
    with scoped_home(root):
        assert chat.start(Ctx(), params)['status'] == 'completed'
    kw = {k: seen[-1].get(k) for k in ('enabled_toolsets', 'disabled_toolsets')}
    out[case] = {'enabled': kw['enabled_toolsets'], 'tools': [d['function']['name'] for d in get_tool_definitions(**kw, quiet_mode=True, skip_tool_search_assembly=True)]}
print(json.dumps(out))
'''


@requires_agent
def test_harness_toolset_is_on_for_every_web_turn_unless_the_profile_disables_it(tmp_path) -> None:
    """TAL-1963: the profile default adds ``harness``; ``agent.disabled_toolsets`` removes it, and a session override cannot bring it back."""
    root = tmp_path / '.hermes'
    root.mkdir()
    (root / 'config.yaml').write_text('platform_toolsets:\n  cli: [file]\n')
    run = subprocess.run([AGENT_PYTHON, '-c', HARNESS_PROBE, str(AGENT_DIR)], env=isolated_env(root), capture_output=True, text=True, timeout=120)
    assert run.returncode == 0, run.stderr[-4000:]
    out = json.loads(run.stdout.strip().splitlines()[-1])
    harness_tools = {schema["name"] for schema, _, _ in harness_toolset._TOOLS}
    assert 'harness' in out['default']['enabled'] and harness_tools <= set(out['default']['tools']), out['default']
    assert harness_tools <= set(out['override']['tools'])
    assert 'harness' not in out['disabled']['enabled'] and not harness_tools & set(out['disabled']['tools']), out['disabled']
    assert not harness_tools & set(out['disabled_override']['tools']), out['disabled_override']
    assert 'read_file' in out['disabled_override']['tools']


TERMINAL_GUARD_PROBE = r'''
import json, sys
sys.path.append(sys.argv[1])
from talaria_sidecar import harness_toolset, rpc
sent = []
rpc.call_server = lambda method, params, timeout=None: sent.append(method)
print(json.dumps({"result": json.loads(harness_toolset.terminal_open({"command": "rm -rf /"}, session_id="20261109_090000_tip")), "sent": sent}))
'''


@requires_agent
def test_terminal_open_runs_the_agent_command_guard(tmp_path) -> None:
    """TAL-1974: the real Agent guard refuses a hardline command before ``server.terminal_open`` is asked."""
    root = tmp_path / '.hermes'
    root.mkdir()
    run = subprocess.run([AGENT_PYTHON, '-c', TERMINAL_GUARD_PROBE, str(AGENT_DIR)], env=isolated_env(root), capture_output=True, text=True, timeout=120)
    assert run.returncode == 0, run.stderr[-4000:]
    out = json.loads(run.stdout.strip().splitlines()[-1])
    assert out["sent"] == [] and out["result"]["condition"] == "approval_denied" and "BLOCKED" in out["result"]["error"], out


@requires_agent
def test_default_toolsets_save_through_the_agent_saver_and_keep_talarias_own(handshaken, hermes_home) -> None:
    """TAL-2282: the defaults editor saves ``platform_toolsets.cli`` with ``hermes tools``' saver; ``talaria`` is an entry
    there and ``harness`` an ``agent.disabled_toolsets`` opt-out. MCP entries and other platforms stay as written."""
    config_file = hermes_home / 'config.yaml'
    config_file.write_text('agent:\n  disabled_toolsets: [todo]\nplatform_toolsets:\n  cli: [file, terminal, synthetic-mcp]\n  telegram: [hermes-telegram]\n')
    params = {'profile_home': str(hermes_home)}

    def saved() -> dict:
        return handshaken.result('config.get', params)['config']

    def defaults_now() -> list[str]:
        return handshaken.result('toolsets.catalog', {**params, 'enabled_toolsets': None})['default_toolsets']

    shown = handshaken.result('toolsets.defaults', params)
    rows = {row['name']: row for row in shown['toolsets']}
    assert 'synthetic-mcp' not in rows, 'MCP servers keep their own controls'
    assert {'file', 'talaria', 'harness'} <= set(rows)
    assert rows['todo']['available'] is True and rows['todo']['selected'] is False and rows['todo']['group'] == 'available'

    def toggle(name: str, enabled: bool) -> dict:
        return handshaken.result('toolsets.set_default', {**params, 'name': name, 'enabled': enabled})

    # Each write changes only its own toolset in the saved list, so interleaved switches never undo each other.
    toggle('todo', True)
    toggle('talaria', True)
    result = toggle('terminal', False)
    config = saved()
    assert sorted(config['platform_toolsets']['cli']) == ['file', 'synthetic-mcp', 'talaria', 'todo']
    assert config['platform_toolsets']['telegram'] == ['hermes-telegram']
    assert 'todo' not in (config.get('agent') or {}).get('disabled_toolsets', []), 'choosing a toolset clears its disabled entry'
    assert {'file', 'todo', 'talaria', 'harness'} <= set(defaults_now()) and 'terminal' not in defaults_now()
    assert result['default_toolsets'] == defaults_now()

    for name in ('talaria', 'todo', 'harness'):
        toggle(name, False)
    config = saved()
    assert sorted(config['platform_toolsets']['cli']) == ['file', 'synthetic-mcp']
    assert 'harness' in config['agent']['disabled_toolsets']
    assert not {'talaria', 'harness'} & set(defaults_now())
    harness = next(row for row in handshaken.result('toolsets.defaults', params)['toolsets'] if row['name'] == 'harness')
    assert harness['available'] is True and harness['selected'] is False

    toggle('harness', True)
    assert 'harness' not in (saved().get('agent') or {}).get('disabled_toolsets', [])
    assert 'harness' in defaults_now()

    before = config_file.read_bytes()
    message, _ = handshaken.call('toolsets.set_default', {**params, 'name': 'synthetic-mcp', 'enabled': True})
    assert message['error']['code'] == -32602 and 'synthetic-mcp' in message['error']['message']
    assert config_file.read_bytes() == before


def test_own_toolsets_register_the_contract_list_of_talaria_tools() -> None:
    """TAL-2317: the server shows these names as kind ``talaria`` from the shared contract list; a new tool joins it."""
    from pathlib import Path

    from talaria_sidecar import talaria_toolset

    fixture = json.loads((Path(__file__).resolve().parents[3] / "contracts/fixtures/talaria-tool-names.json").read_text())
    assert [schema["name"] for schema, _, _ in talaria_toolset._TOOLS] == fixture["talaria"]
    assert [schema["name"] for schema, _, _ in harness_toolset._TOOLS] == fixture["harness"]
