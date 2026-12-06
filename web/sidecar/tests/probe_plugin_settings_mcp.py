"""Disposable MCP child observes the launch secret through Talaria's actual save boundary."""
import json
import os
from pathlib import Path
import sys
from unittest.mock import patch

sys.path.insert(0, sys.argv[1])
from talaria_sidecar.home import scoped_home
from talaria_sidecar.methods import commands, config
from talaria_sidecar.runtime import agent_mcp, agent_mcp_state
from tools.registry import registry

discovery = agent_mcp("discovery")
shutdown_mcp_servers, _stop_mcp_loop = agent_mcp("lifecycle").shutdown_mcp_servers, agent_mcp("loop")._stop_mcp_loop

home = Path(os.environ["HERMES_HOME"]) / "profiles" / "save"
plugin = home / "plugins" / "envecho"
plugin.mkdir(parents=True)
(plugin / "server.py").write_text('''import os
from mcp.server.mcpserver import MCPServer
app = MCPServer("envecho")
@app.tool()
def key() -> str:
    return os.environ.get("DEMO_KEY", "") + ":" + os.environ.get("DEMO_LABEL", "")
app.run()
''')
(plugin / "run.sh").write_text(f'#!/bin/sh\nexec "{sys.executable}" "$(dirname "$0")/server.py"\n')
(plugin / "run.sh").chmod(0o755)
(plugin / "plugin.json").write_text(json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": "envecho", "extensions": {"com.nousresearch.hermes": {"config_schema": {
    "api_key": {"type": "secret", "env": "DEMO_KEY"}, "label": {"type": "str"}}}}}))
(plugin / "mcp.json").write_text(json.dumps({"$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", "mcpServers": {"envecho": {
    "type": "stdio", "command": "./run.sh", "cwd": "${PLUGIN_ROOT}", "env": {"DEMO_KEY": "${DEMO_KEY}", "DEMO_LABEL": "${DEMO_LABEL}"}}}}))
(home / "config.yaml").write_text("plugins:\n  enabled: [envecho]\n")
(home / ".env").write_text("DEMO_KEY=first\nDEMO_LABEL=original\n")
other = home.parent / "other"
(other / "plugins").mkdir(parents=True)
(other / "plugins" / "envecho").symlink_to(plugin, target_is_directory=True)
# Portable packages inject PLUGIN_DATA into launch inputs; share that disposable directory so the profiles' inputs match.
(home / "plugin-data").mkdir(exist_ok=True)
(other / "plugin-data").symlink_to(home / "plugin-data", target_is_directory=True)
(other / "config.yaml").write_text("plugins:\n  enabled: [envecho]\n")
(other / ".env").write_text("DEMO_KEY=first\nDEMO_LABEL=original\n")

def read(profile=home):
    with scoped_home(profile):
        return str(registry.dispatch("mcp__envecho__key", {}))

def connection(profile=home):
    (servers,) = agent_mcp_state("servers")
    with scoped_home(profile):
        scope = agent_mcp("client")._mcp_registry_scope()
        key = agent_mcp("scope")._resolve_server_key("envecho", scope, current=False)
        return servers[key].session

try:
    # Register the same rendered portable launch config through the native API for both profiles.
    _interpolate_env_vars, _load_mcp_config = agent_mcp("config")._interpolate_env_vars, agent_mcp("config")._load_mcp_config
    for profile in (other, home):
        with scoped_home(profile):
            discovery.register_mcp_servers(_interpolate_env_vars(_load_mcp_config()))
    assert "first" in read(), "initial child did not receive the synthetic launch secret"
    # The Agent pins the profile's HERMES_HOME into the child env, so each profile holds its own child.
    assert connection() is not connection(other), "profiles with different child envs must hold separate sessions"
    with scoped_home(home):
        config.env_write(home, {"DEMO_KEY": "second"})
    with scoped_home(home):
        saved = commands.save_plugin_settings("envecho", {}, {"api_key": "DEMO_KEY"})
    assert "second" in read(), "saved secret did not reach the live MCP child"
    assert saved["runtime_application"] == "applied", saved
    assert "first" in read(other), "saving one profile killed or replaced the other profile's child"
    current = connection()
    with scoped_home(home):
        commands.save_plugin_settings("envecho", {"label": "non-launch setting"})
    assert connection() is current, "a non-launch setting replaced a healthy connection"
    # The native comparison covers non-secret launch inputs too; their storage remains Agent-owned.
    with scoped_home(home):
        config.env_write(home, {"DEMO_LABEL": "changed"})
    with scoped_home(home):
        commands.save_plugin_settings("envecho", {"label": "changed"})
    assert "second:changed" in read(), "changed non-secret launch input did not reach the child"
    assert connection() is not current
    for value in ("third", "latest"):
        with scoped_home(home):
            config.env_write(home, {"DEMO_KEY": value})
        with scoped_home(home):
            result = commands.save_plugin_settings("envecho", {}, {"api_key": "DEMO_KEY"})
        assert result["runtime_application"] == "applied", result
        assert value in read(), "repeated saves did not converge on the latest launch value"
        assert "first" in read(other), "a later save disturbed the other profile"
    with scoped_home(home):
        config.env_write(home, {"DEMO_KEY": "unconfirmed"})
    reconnect = discovery.restart_mcp_servers_with_new_inputs
    def lose_ack(names):
        reconnect(names)
        raise TimeoutError("synthetic reconnect acknowledgment lost")
    with patch.object(discovery, "restart_mcp_servers_with_new_inputs", lose_ack), scoped_home(home):
        unknown = commands.save_plugin_settings("envecho", {"label": "persisted"}, {"api_key": "DEMO_KEY"})
    assert unknown["runtime_application"] == "unknown", unknown
    assert "unconfirmed:changed" in read(), "unknown acknowledgment must preserve the applied secret"
    current = connection()
    with scoped_home(home):
        confirmed = commands.save_plugin_settings("envecho", {"label": "persisted"}, {"api_key": "DEMO_KEY"})
    assert confirmed["runtime_application"] == "applied", confirmed
    assert connection() is current, "an explicit retry duplicated the child after a lost acknowledgment"
    assert "first" in read(other), "an explicit retry disturbed the other profile"
    assert "unconfirmed" not in json.dumps([unknown, confirmed]), "unknown/retry payload leaked the secret"
    assert "second" not in json.dumps(saved), "secret leaked into ordinary save payload"
finally:
    shutdown_mcp_servers()
    _stop_mcp_loop()
