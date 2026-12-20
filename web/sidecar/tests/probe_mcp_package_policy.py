"""TAL-2932: a plugin-owned MCP server's enabled state and tool filter through the Agent's own writers, two real profiles
and a disposable stdio child per profile; the live registry is read back after each write."""
import json
import os
from pathlib import Path
import sys
from unittest.mock import patch

sys.path.insert(0, sys.argv[1])
from talaria_sidecar.errors import RpcError
from talaria_sidecar.home import scoped_home
from talaria_sidecar.methods import commands
from talaria_sidecar.methods.mcp import register, registry_tools
from talaria_sidecar.runtime import agent_mcp

methods = {}


class Registry:
    def method(self, name, **_):
        def decorate(fn):
            methods[name] = fn
            return fn
        return decorate


register(Registry())
shutdown_mcp_servers, _stop_mcp_loop = agent_mcp("lifecycle").shutdown_mcp_servers, agent_mcp("loop")._stop_mcp_loop

root = Path(os.environ["HERMES_HOME"]) / "profiles"
a, b = root / "a", root / "b"
plugin = a / "plugins" / "pkgmcp"
plugin.mkdir(parents=True)
(plugin / "server.py").write_text('''from mcp.server.mcpserver import MCPServer
app = MCPServer("pkg")
@app.tool()
def alpha() -> str:
    return "a"
@app.tool()
def beta() -> str:
    return "b"
app.run()
''')
(plugin / "run.sh").write_text(f'#!/bin/sh\nexec "{sys.executable}" "$(dirname "$0")/server.py"\n')
(plugin / "run.sh").chmod(0o755)
(plugin / "plugin.json").write_text(json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "pkgmcp"}))
(plugin / "mcp.json").write_text(json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", "mcpServers": {"pkg": {
    "type": "stdio", "command": "./run.sh", "cwd": "${PLUGIN_ROOT}"}}}))
(b / "plugins").mkdir(parents=True)
(b / "plugins" / "pkgmcp").symlink_to(plugin, target_is_directory=True)
for profile in (a, b):
    (profile / "config.yaml").write_text("plugins:\n  enabled: [pkgmcp]\n")


def call(profile, method, **params):
    with scoped_home(profile):
        return methods[method](None, {"profile_home": str(profile), **params})


def refused(profile, condition, **params):
    try:
        call(profile, "mcp.package_set", **params)
    except RpcError as exc:
        assert exc.data.get("condition") == condition, (condition, exc.data)
        return
    raise AssertionError(f"{params} was not refused with {condition}")


def live(profile):
    """The declared tools this profile's runtime registered (the server's prompt/resource utilities aside)."""
    with scoped_home(profile):
        return sorted(name for tool in registry_tools() if tool["server"] == "pkg" for name in [tool["name"].rsplit("__", 1)[-1]] if name in ("alpha", "beta"))


def config(profile):
    return (profile / "config.yaml").read_text()


try:
    for profile in (a, b):
        with scoped_home(profile):
            commands._reload_mcp()
    both = ["alpha", "beta"]
    assert live(a) == both and live(b) == both, (live(a), live(b))
    row = call(a, "mcp.package_servers")
    assert row == {"supported": True, "servers": [{"name": "pkg", "plugin": "pkgmcp", "enabled": True, "tools": None, "managed": False}]}, row
    b_config = config(b)

    filtered = call(a, "mcp.package_set", name="pkg", tools={"exclude": ["beta"]})
    assert filtered == {"server": {**row["servers"][0], "tools": {"exclude": ["beta"]}}, "refreshed": True}, filtered
    # The shared fixture the server and Settings tests read is this answer (contracts/fixtures/mcp-package-servers.json).
    fixture = json.loads((Path(__file__).resolve().parents[3] / "contracts" / "fixtures" / "mcp-package-servers.json").read_text())
    assert call(a, "mcp.package_servers") == fixture, call(a, "mcp.package_servers")
    assert "mcp_servers" not in config(a) and "mcp_tools" in config(a), config(a)
    assert live(a) == ["alpha"] and live(b) == both, "the filter must reach only this profile's live tools"

    off = call(a, "mcp.package_set", name="pkg", enabled=False)
    assert off["server"]["enabled"] is False and off["server"]["tools"] == {"exclude": ["beta"]}, off
    assert live(a) == [] and live(b) == both, "disabling must drop only this profile's live server"
    on = call(a, "mcp.package_set", name="pkg", enabled=True)
    assert on["server"] == filtered["server"], "re-enabling must keep the saved filter"
    assert live(a) == ["alpha"] and live(b) == both
    assert config(b) == b_config, "a write in one profile changed the other profile's config"

    cleared = call(a, "mcp.package_set", name="pkg", tools=None)
    assert cleared["server"]["tools"] is None and "mcp_tools" not in config(a), config(a)

    a_config = config(a)
    refused(a, "mcp_server_not_found", name="missing", enabled=False)
    refused(a, "mcp_invalid_filter", name="pkg", tools={"include": [""]})
    with patch("hermes_cli.config.is_managed", return_value=True):
        assert call(a, "mcp.package_servers")["servers"][0]["managed"] is True
        refused(a, "mcp_managed", name="pkg", enabled=False)
    managed = root.parent / "managed"
    managed.mkdir()
    (managed / "config.yaml").write_text("plugins:\n  mcp_tools:\n    pkg:\n      enabled: true\n")
    with patch.dict(os.environ, {"HERMES_MANAGED_DIR": str(managed)}):
        assert call(a, "mcp.package_servers")["servers"][0]["managed"] is True
        refused(a, "mcp_managed", name="pkg", tools={"include": ["alpha"]})
    assert config(a) == a_config, "a refused write changed config"
finally:
    shutdown_mcp_servers()
    _stop_mcp_loop()
print(json.dumps({"profiles": 2, "writes": "agent-owned", "refusals": 4}))
