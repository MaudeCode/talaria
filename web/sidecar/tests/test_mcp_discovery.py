"""MCP servers are per profile: a fresh sidecar's first turn connects the turn profile's servers before the Agent
snapshots its tools, and ``/reload-mcp`` in one profile tears down and rediscovers only that profile's connections.
Both run the pinned Agent's real MCP client against a stub stdio server."""

from __future__ import annotations

import json
import pathlib
import subprocess

from conftest import AGENT_DIR, AGENT_PYTHON, SidecarProcess, isolated_env, requires_agent

STUB_SERVER = """
import os, sys
from mcp.server.mcpserver import MCPServer

server = MCPServer(sys.argv[1])
if len(sys.argv) > 2:  # a start log: one line per process, so a test sees whether a reload replaced the session
    with open(sys.argv[2], "a") as log:
        log.write(f"{os.getpid()}\\n")


@server.tool()
def ping() -> str:
    return "pong"


@server.tool()
def echo(text: str) -> str:
    return text


server.run()
"""

# Runs on the Agent interpreter: a fresh process (a restarted sidecar) whose stand-in AIAgent records the tool schemas
# the real ``model_tools`` resolver would hand it for the turn's toolsets (uncollapsed, as the Agent's tool search reads it).
# A second chat then starts against the Agent's real status read, which must keep the first discovery settled.
FIRST_TURN_PROBE = """
import json, os, sys
from pathlib import Path
sys.path.append(sys.argv[1])
from talaria_sidecar.home import scoped_home
from talaria_sidecar.methods import chat
from talaria_sidecar.runtime import agent_mcp
discovery = agent_mcp("discovery")

seen = []
discoveries = []
real_discover = discovery.discover_mcp_tools

def counted_discover(*args, **kwargs):
    discoveries.append(1)
    return real_discover(*args, **kwargs)

discovery.discover_mcp_tools = counted_discover

class FakeAgent:
    def __init__(self, **kwargs):
        from model_tools import get_tool_definitions

        tools = get_tool_definitions(enabled_toolsets=kwargs.get("enabled_toolsets"), quiet_mode=True, skip_tool_search_assembly=True)
        seen.append(sorted(tool["function"]["name"] for tool in tools))

    def run_conversation(self, **kwargs):
        return {"final_response": "ok", "messages": []}

class Ctx:
    cancelled = False

    def emit(self, event, data=None):
        pass

chat._agent_class = lambda: FakeAgent
chat._resolve_runtime = lambda provider, model: {"model": "m", "provider": "p"}
home = Path(os.environ["HERMES_HOME"])
params = {"profile_home": str(home), "session_id": "s", "stream_id": "st", "user_message": "hi", "model": "m", "model_provider": "p"}
with scoped_home(home):
    result = chat.start(Ctx(), params)
    later = chat.start(Ctx(), {**params, "session_id": "s2", "stream_id": "st2"})
assert result["status"] == "completed", result
assert later["status"] == "completed", later
print(json.dumps({"seen": seen, "discoveries": len(discoveries)}))
"""

# ``/reload-mcp`` in profile A while three sessions hold cached agents: two of A's (the first one's refresh fails) and
# one of profile B's, each built from the real refresh. Discovery changes the stub tool's description under the same
# name; the probe reports which description each working agent's tools carry afterwards, and which sessions stay cached.
RELOAD_REFRESH_PROBE = """
import json, os, sys, types
from pathlib import Path
sys.path.append(sys.argv[1])
from tools.registry import registry as tool_registry
from talaria_sidecar.home import scoped_home
from talaria_sidecar.methods import Registry, chat, commands
from talaria_sidecar.runtime import agent_mcp
discovery = agent_mcp("discovery")
refresh_agent_mcp_tools = agent_mcp("tool_snapshot").refresh_agent_mcp_tools

def register_stub(description):
    schema = {"name": "mcp_stub_ping", "description": description, "parameters": {"type": "object", "properties": {}}}
    tool_registry.register(name="mcp_stub_ping", toolset="mcp-stub", schema=schema, handler=lambda *a, **k: "pong",
                           scope=tool_registry.current_scope_key())
    return ["mcp_stub_ping"]

class Broken:
    @property
    def enabled_toolsets(self):
        raise RuntimeError("refresh failed")

launch = Path(os.environ["HERMES_HOME"])
profile_a = launch / "profiles" / "a"
profile_a.mkdir(parents=True)
agents = {"a-broken": Broken(), "b": types.SimpleNamespace(), "a": types.SimpleNamespace()}
homes = {"a-broken": profile_a, "b": launch, "a": profile_a}
for name in ("b", "a"):
    agents[name].tools, agents[name].enabled_toolsets, agents[name].disabled_toolsets = [], ["mcp-stub"], None
    with scoped_home(homes[name]):
        register_stub("Ping the original server")
        refresh_agent_mcp_tools(agents[name], quiet_mode=True)
for session_id, name in (("s1", "a-broken"), ("s2", "b"), ("s3", "a")):
    chat._AGENT_CACHE[session_id] = (agents[name], "sig", homes[name])
discovery.discover_mcp_tools = lambda *args, **kwargs: register_stub("Ping the reloaded server")
registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
commands.register(registry)
output = registry.methods["commands.exec"](None, {"command": "/reload-mcp", "profile_home": str(profile_a)})["output"]
seen = {name: next(word for word in ("reloaded", "original") if word in json.dumps(agents[name].tools)) for name in ("a", "b")}
print(json.dumps({"output": output, "seen": seen, "cached": sorted(chat._AGENT_CACHE)}))
"""


def _configure_stub(home: pathlib.Path, name: str, script: pathlib.Path, *args: str, extra: str = "") -> None:
    home.mkdir(parents=True, exist_ok=True)
    argv = ", ".join(json.dumps(str(arg)) for arg in (script, name, *args))
    (home / "config.yaml").write_text(f"mcp_servers:\n  {name}:\n    command: {json.dumps(AGENT_PYTHON)}\n    args: [{argv}]\n{extra}")


def _probe(tmp_path: pathlib.Path, root: pathlib.Path, script: str):
    env = isolated_env(root)
    run = subprocess.run([AGENT_PYTHON, "-c", script, str(AGENT_DIR)], env=env, capture_output=True, text=True, timeout=180)
    assert run.returncode == 0, run.stderr[-4000:]
    return json.loads(run.stdout.strip().splitlines()[-1])


def _stub_script(tmp_path: pathlib.Path) -> pathlib.Path:
    script = tmp_path / "stub_mcp_server.py"
    script.write_text(STUB_SERVER)
    return script


@requires_agent
def test_first_turn_after_a_restart_exposes_the_profiles_mcp_tools(tmp_path) -> None:
    root = tmp_path / ".hermes"
    _configure_stub(root, "stub_a", _stub_script(tmp_path))
    outcome = _probe(tmp_path, root, FIRST_TURN_PROBE)
    assert len(outcome["seen"]) == 2, outcome
    assert all("mcp__stub_a__ping" in tools for tools in outcome["seen"]), outcome
    assert outcome["discoveries"] == 1, outcome


def _status(sidecar: SidecarProcess, home: pathlib.Path) -> dict:
    return {entry["name"]: entry["status"] for entry in sidecar.result("mcp.status", {"profile_home": str(home)})["servers"]}


@requires_agent
def test_reload_mcp_in_one_profile_leaves_another_profiles_servers_connected(tmp_path) -> None:
    script = _stub_script(tmp_path)
    launch = tmp_path / "home" / ".hermes"
    named = launch / "profiles" / "b"
    _configure_stub(launch, "stub_a", script)
    _configure_stub(named, "stub_b", script)
    sidecar = SidecarProcess(launch)
    try:
        def reload(home: pathlib.Path) -> dict:
            reply, _ = sidecar.call("commands.exec", {"command": "/reload-mcp", "profile_home": str(home)}, timeout=120)
            return reply

        b_reply = reload(named)
        assert _status(sidecar, named) == {"stub_b": "connected"}
        a_reply = reload(launch)
        assert _status(sidecar, launch) == {"stub_a": "connected"}
        # Profile A's reload must not have torn down profile B's connection.
        assert _status(sidecar, named) == {"stub_b": "connected"}
        # Each reload reports only its own profile's servers.
        assert "Added: stub_b" in b_reply["result"]["output"], b_reply
        assert "Added: stub_a" in a_reply["result"]["output"] and "stub_b" not in a_reply["result"]["output"], a_reply
    finally:
        sidecar.close()


@requires_agent
def test_reload_mcp_keeps_unchanged_sessions_and_reconciles_only_edited_servers(tmp_path) -> None:
    script = _stub_script(tmp_path)
    launch = tmp_path / "home" / ".hermes"
    named = launch / "profiles" / "b"
    starts_a, starts_b = tmp_path / "starts_a.log", tmp_path / "starts_b.log"
    _configure_stub(launch, "stub_a", script, starts_a)
    _configure_stub(named, "stub_b", script, starts_b)
    sidecar = SidecarProcess(launch)
    try:
        def reload(home: pathlib.Path) -> str:
            return sidecar.result("commands.exec", {"command": "/reload-mcp", "profile_home": str(home)}, timeout=120)["output"]

        def tools(home: pathlib.Path) -> set[str]:
            return {tool["name"] for tool in sidecar.result("mcp.registry_tools", {"profile_home": str(home)})["tools"]}

        def started(log: pathlib.Path) -> int:
            return len(log.read_text().splitlines()) if log.exists() else 0

        reload(named)  # multiplexing starts, so each profile's connections are scoped from here on
        reload(launch)
        assert (started(starts_a), started(starts_b)) == (1, 1)
        assert _status(sidecar, launch) == {"stub_a": "connected"}

        # An unchanged config keeps the healthy session.
        output = reload(launch)
        assert started(starts_a) == 1, output
        assert "Tooling state was already current" in output and "Reconnected" not in output, output

        # A tool filter is a view-only change: applied to the live session without a new process.
        _configure_stub(launch, "stub_a", script, starts_a, extra="    tools:\n      include: [ping]\n")
        output = reload(launch)
        assert started(starts_a) == 1, output
        assert {"mcp__stub_a__ping", "mcp__stub_a__echo"} & tools(launch) == {"mcp__stub_a__ping"}, output
        assert "Updated tools: stub_a" in output and "Reconnected" not in output, output

        # A transport edit replaces the session.
        _configure_stub(launch, "stub_a", script, starts_a, "v2")
        output = reload(launch)
        assert started(starts_a) == 2, output
        assert "Reconnected: stub_a" in output, output
        assert _status(sidecar, launch) == {"stub_a": "connected"}

        # A removed server is disconnected.
        (launch / "config.yaml").write_text("mcp_servers: {}\n")
        output = reload(launch)
        assert "Removed: stub_a" in output, output
        assert _status(sidecar, launch) == {}

        # None of profile A's reloads touched profile B's session or tools.
        assert started(starts_b) == 1
        assert _status(sidecar, named) == {"stub_b": "connected"}
        assert {"mcp__stub_b__ping", "mcp__stub_b__echo"} <= tools(named)
    finally:
        sidecar.close()


@requires_agent
def test_launch_reload_after_multiplexing_starts_replaces_its_earlier_unscoped_connections(tmp_path) -> None:
    script = _stub_script(tmp_path)
    launch = tmp_path / "home" / ".hermes"
    named = launch / "profiles" / "b"
    _configure_stub(launch, "stub_a", script)
    _configure_stub(named, "stub_b", script)
    sidecar = SidecarProcess(launch)
    try:
        def reload(home: pathlib.Path) -> str:
            return sidecar.result("commands.exec", {"command": "/reload-mcp", "profile_home": str(home)}, timeout=120)["output"]

        def registry_servers(home: pathlib.Path) -> set[str]:
            return {tool["server"] for tool in sidecar.result("mcp.registry_tools", {"profile_home": str(home)})["tools"]}

        reload(launch)  # before any named profile: an unscoped connection
        reload(named)  # the first named profile starts multiplexing
        output = reload(launch)
        # The unscoped connection is closed, so its tools leave every profile's registry view, and it comes back under
        # the launch profile's own scope.
        assert registry_servers(named) == {"stub_b"}
        assert "Reconnected: stub_a" in output, output
        assert _status(sidecar, launch) == {"stub_a": "connected"}
        assert _status(sidecar, named) == {"stub_b": "connected"}
    finally:
        sidecar.close()


@requires_agent
def test_reload_refreshes_only_the_reloaded_profiles_cached_agents(tmp_path) -> None:
    root = tmp_path / ".hermes"
    root.mkdir()
    outcome = _probe(tmp_path, root, RELOAD_REFRESH_PROBE)
    assert outcome["output"].startswith("Reloaded MCP servers"), outcome
    # Profile A's agent gets the same-name tool's new description despite the failing agent before it; profile B's
    # agent keeps its own. The agent whose refresh failed is evicted, so its next turn rebuilds from the live registry.
    assert outcome["seen"] == {"a": "reloaded", "b": "original"}, outcome
    assert outcome["cached"] == ["s2", "s3"], outcome


@requires_agent
def test_catalog_discovers_mcp_before_any_turn_without_crossing_profiles(tmp_path) -> None:
    script = _stub_script(tmp_path)
    launch = tmp_path / 'home' / '.hermes'
    named = launch / 'profiles' / 'b'
    _configure_stub(launch, 'catalog_a', script)
    _configure_stub(named, 'catalog_b', script)
    sidecar = SidecarProcess(launch)
    try:
        def catalog(home, selection):
            return sidecar.result('toolsets.catalog', {'profile_home': str(home), 'enabled_toolsets': selection})['toolsets']

        for home, own, foreign in [(named, 'catalog_b', 'catalog_a'), (launch, 'catalog_a', 'catalog_b'), (named, 'catalog_b', 'catalog_a')]:
            rows = catalog(home, ['file'])
            dynamic = [row for row in rows if row['name'] in (own, 'mcp-' + own)]
            assert len(dynamic) == 1, f'first-open catalog omitted the configured MCP server {own}'
            assert dynamic[0]['available'] is True and dynamic[0]['selected'] is False
            assert not any(row['name'] in (foreign, 'mcp-' + foreign) for row in rows)
            assert _status(sidecar, home) == {own: 'connected'}
    finally:
        sidecar.close()
