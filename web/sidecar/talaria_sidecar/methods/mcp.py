"""``mcp.*``: the Agent's MCP registry (status, known tools, reconnect).

Config edits and health probes live in the server; this namespace only reads
the Agent's MCP client and ``tools.registry`` state without spawning servers, and
renders the probe's url/headers with the Agent's own ``${VAR}`` rules.
"""

from __future__ import annotations

import hashlib
import json
import logging

from ..errors import InvalidParams, RpcError
from ..home import profile_home_param, scoped_home
from ..rpc import CallContext
from ..runtime import agent_mcp

log = logging.getLogger("talaria_sidecar.mcp")


def status() -> list[dict]:
    try:
        statuses = agent_mcp("discovery").get_mcp_status()
    except Exception:  # noqa: BLE001
        return []
    return [dict(entry) for entry in statuses if isinstance(entry, dict) and entry.get("name")] if isinstance(statuses, list) else []


def registry_tools() -> list[dict]:
    """Already-registered MCP tool schemas, without probing any server."""
    try:
        from tools.registry import registry
    except Exception:  # noqa: BLE001
        return []
    out = []
    try:
        names = registry.get_all_tool_names()
    except Exception:  # noqa: BLE001
        return []
    for tool_name in names:
        try:
            toolset = registry.get_toolset_for_tool(tool_name)
        except Exception:  # noqa: BLE001
            continue
        if not isinstance(toolset, str) or not toolset.startswith("mcp-"):
            continue
        schema = registry.get_schema(tool_name) or {}
        out.append({"name": tool_name, "server": toolset[len("mcp-"):], "schema": schema if isinstance(schema, dict) else {}})
    return out


def probe_targets(servers: dict) -> list[dict]:
    """Each remote server's ``url`` and string ``headers`` rendered as the Agent renders them at connect
    (``${VAR}`` from this profile's secret scope). Unset references keep their placeholder; the values
    are credentials, so they go only to the server's health probe and never into a log or error."""
    try:
        _interpolate_env_vars = agent_mcp("config")._interpolate_env_vars
    except (ImportError, AttributeError):
        return []
    out = []
    for name, cfg in servers.items():
        if not isinstance(cfg, dict) or not isinstance(cfg.get("url"), str):
            continue
        headers = cfg.get("headers") if isinstance(cfg.get("headers"), dict) else {}
        raw = {"url": cfg["url"], "headers": {k: v for k, v in headers.items() if isinstance(k, str) and isinstance(v, str)}}
        try:
            rendered = _interpolate_env_vars(raw)
        except Exception:  # noqa: BLE001 - an exception may quote a resolved value; the probe sees the raw refs
            rendered = raw
        out.append({"name": str(name), "url": str(rendered["url"]), "headers": {k: str(v) for k, v in rendered["headers"].items()}})
    return out


def cost_policies(servers: dict) -> dict:
    """Read declarations using the native parser; inspect cached packages without discovering or connecting."""
    try:
        costs = agent_mcp("costs")
        CONFIG_KEYS, _parse_cost, config_cost_policy = costs.CONFIG_KEYS, costs._parse_cost, costs.config_cost_policy
        from hermes_cli.plugins import get_plugin_manager

        portable = get_plugin_manager().get_portable_mcp_servers()
    except (ImportError, AttributeError):
        return {"supported": False, "policies": []}
    rows = []
    for name in sorted(servers.keys() | portable.keys()):
        native, package = servers.get(name), portable.get(name, {})
        if not isinstance(package, dict):
            package = {}
        editable = isinstance(native, dict) and ("command" in native or "url" in native)
        own = {k: native[k] for k in CONFIG_KEYS if isinstance(native, dict) and k in native}
        # The native loader rejects a malformed package before it can donate inherited keys.
        if native is not None:
            try:
                config_cost_policy(name, package)
            except (ValueError, TypeError):
                package = {}
        inherited = {k: package[k] for k in CONFIG_KEYS if k in package}
        effective = {**inherited, **own}
        sources = {k: "native" if k in own else "package" if k in inherited else "default" for k in CONFIG_KEYS}
        row = {"name": name, "source": "native_override" if native is not None and package else "native" if native is not None else "package",
               "valid": True, "can_edit": editable, "error": None,
               "package_revision": hashlib.sha256(json.dumps(inherited, sort_keys=True, default=str).encode()).hexdigest(),
               "overrides": {"tool_costs": None, "spend_limit": None, "cost_unit": None},
               "tool_costs": [], "spend_limit": 0, "cost_unit": "credits", "budget_enabled": False, "field_sources": sources}
        try:
            # Validate the native entry separately as the Agent does before package inheritance.
            config_cost_policy(name, own)
            policy = config_cost_policy(name, effective)
            costs = effective.get("tool_costs") or {}
            row["tool_costs"] = [{"name": tool, "low": cost.low, "high": cost.high, "note": cost.note}
                                 for tool, value in costs.items() for cost in [_parse_cost(value, "declared cost")]]
            row["spend_limit"] = effective.get("spend_limit") or 0
            row["cost_unit"] = (effective.get("cost_unit") or "credits").strip()
            row["budget_enabled"] = policy is not None and policy.limit > 0
            row["overrides"] = {k: own.get(k) for k in CONFIG_KEYS}
        except (ValueError, TypeError):
            # Native errors may quote arbitrary config values, including mistakenly pasted credentials.
            row.update(valid=False, error="Invalid declared cost policy. Check tool estimates, limit and unit.")
        rows.append(row)
    return {"supported": True, "policies": rows}


def _package_writers():
    """The Agent's profile-scoped package policy owner (``plugins.mcp_tools.<name>``); None on an Agent without it."""
    try:
        from hermes_cli import config as config_mod, managed_scope, mcp_config

        mcp_config.save_mcp_server_enabled, mcp_config.save_mcp_server_tools_filter, mcp_config.server_configs_with_sources
        managed_scope.managed_config_keys, config_mod.is_managed
        return mcp_config, managed_scope, config_mod
    except (ImportError, AttributeError):
        return None


def _managed(owner, name: str) -> bool:
    """A managed install, or an administrator pin on ``plugins.mcp_tools.<name>`` or any key under it: the Agent's
    writer refuses only the exact key, but the managed overlay would hide a write under a pinned sub-key."""
    _, managed_scope, config_mod = owner
    key = f"plugins.mcp_tools.{name}"
    return bool(config_mod.is_managed()) or any(pin == key or pin.startswith(key + ".") for pin in managed_scope.managed_config_keys())


def package_servers() -> dict:
    """TAL-2932: the scoped profile's plugin-owned MCP servers with their effective enabled state and tool filter, as
    the Agent merges ``plugins.mcp_tools`` over each package, and whether its writers may change them here."""
    owner = _package_writers()
    if owner is None:
        return {"supported": False, "servers": []}
    mcp_config = owner[0]
    mcp_server_enabled = agent_mcp("models").mcp_server_enabled
    merged, plugins = mcp_config.server_configs_with_sources(mcp_config._get_mcp_servers())
    rows = []
    for name in sorted(name for name, plugin in plugins.items() if plugin):
        cfg = merged[name]
        try:
            tools = mcp_config.normalize_mcp_tools_filter(cfg.get("tools"))
        except ValueError:
            tools = None  # the Agent ignores a malformed package filter, as here
        rows.append({"name": str(name), "plugin": str(plugins[name]), "enabled": bool(mcp_server_enabled(cfg)), "tools": tools,
                     "managed": _managed(owner, name)})
    return {"supported": True, "servers": rows}


def set_package_server(name: str, params: dict) -> dict:
    """TAL-2932: one enabled-state or tool-filter write through the Agent's own writer, which refuses a managed
    install or key and an unknown server, then the native reconcile of this profile's live MCP scope."""
    has_enabled, has_tools = "enabled" in params, "tools" in params
    if not name or has_enabled == has_tools or has_enabled and not isinstance(params["enabled"], bool):
        raise InvalidParams("mcp.package_set requires a name and exactly one of a boolean enabled or tools")
    owner = _package_writers()
    if owner is None:
        raise RpcError("The installed Agent cannot change plugin MCP servers", condition="mcp_package_unsupported")
    mcp_config = owner[0]
    tools = params.get("tools")
    if _managed(owner, name):
        raise RpcError(f"MCP setting 'plugins.mcp_tools.{name}' is administrator-managed", condition="mcp_managed")
    try:
        if has_enabled:
            mcp_config.save_mcp_server_enabled(name, params["enabled"])
        elif tools is None:
            mcp_config.save_mcp_server_tools_filter(name)
        elif isinstance(tools, dict):
            mcp_config.save_mcp_server_tools_filter(name, include=tools.get("include"), exclude=tools.get("exclude"))
        else:
            raise ValueError("tools filter must be an object with optional 'include' or 'exclude' lists")
    except KeyError as exc:
        raise RpcError(f"MCP server '{name}' not found", condition="mcp_server_not_found") from exc
    except PermissionError as exc:
        raise RpcError(str(exc), condition="mcp_managed") from exc
    except ValueError as exc:
        raise RpcError(str(exc), condition="mcp_invalid_filter") from exc
    from .commands import _reload_mcp

    try:
        _reload_mcp(log_errors=False)
        refreshed = True
    except RpcError:
        # The write stands; the profile's next turn reconciles against it.
        log.warning("MCP reconcile after a plugin server write failed", exc_info=True)
        refreshed = False
    row = next((row for row in package_servers()["servers"] if row["name"] == name), None)
    return {"server": row, "refreshed": refreshed}


# A refresh is due at 80% of the grant and the native loop wakes for it; past this grace it is overdue.
_REFRESH_GRACE_S = 120.0
_NO_SUBSCRIPTIONS = {"active": 0, "refresh_overdue": 0, "lapsed": 0, "pending": 0, "paused": 0}


def _grant_expiry(state: dict) -> float:
    """Epoch seconds the grant expires; ``inf`` for a no-expiry grant, 0 without a readable one."""
    from datetime import datetime

    if state.get("refresh_before") is None:
        return float("inf")
    try:
        return datetime.fromisoformat(str(state["refresh_before"])).timestamp()
    except ValueError:
        return 0.0


def _subscription_state(route: dict, state: dict, now: float) -> str:
    _refresh_due_at = agent_mcp("events")._refresh_due_at
    if route.get("enabled", True) is False:
        return "paused"
    if not isinstance(state.get("granted_at"), (int, float)):
        return "pending"
    if _grant_expiry(state) <= now:
        return "lapsed"
    return "refresh_overdue" if _refresh_due_at(state) + _REFRESH_GRACE_S <= now else "active"


def events(servers: dict, now: float | None = None) -> dict:
    """The native events opt-in owner's durable state, counted per server; never secrets, routes, grants or cursors.

    Reads the webhook route store and ``mcp_event_subscriptions.json`` of the scoped profile, plus this runtime's
    registry for the event utilities. Utilities are counted by their registered names, not the server's parsed
    capabilities: the SDK drops the ``events`` capability, so it cannot say whether a server offers them."""
    import time

    from hermes_cli.webhook import _get_webhook_config, _load_subscriptions

    agent_events, schema = agent_mcp("events"), agent_mcp("schema")
    _load_state, _server_routes = agent_events._load_state, agent_events._server_routes
    _UTILITY_CAPABILITY_ATTRS, mcp_prefixed_tool_name = schema._UTILITY_CAPABILITY_ATTRS, schema.mcp_prefixed_tool_name

    # The Agent's own utility -> capability map names the event utilities; v0.23.2 dropped EVENT_UTILITY_KEYS.
    event_utilities = [key for key, capability in _UTILITY_CAPABILITY_ATTRS.items() if capability == "events"]
    webhook = _get_webhook_config()
    url = (webhook.get("extra") or {}).get("public_url") or webhook.get("public_url") or ""
    url = url.strip() if isinstance(url, str) else ""
    callback = "ready" if url.startswith("https://") else "not_https" if url else "missing"
    routes, states = _load_subscriptions(), _load_state()
    registered = {tool["name"]: tool["server"] for tool in registry_tools()}
    now = time.time() if now is None else now
    rows = []
    for name in sorted(servers):
        counts = dict(_NO_SUBSCRIPTIONS)
        for route_name, route in _server_routes(routes, name).items():
            counts[_subscription_state(route, states.get(route_name, {}), now)] += 1
        utilities = sum(1 for key in event_utilities if registered.get(mcp_prefixed_tool_name(name, key)) == name)
        rows.append({"name": name, "utilities": utilities, "subscriptions": counts})
    return {"supported": True, "callback": callback, "servers": rows}


def register(registry_) -> None:
    @registry_.method("mcp.cost_policies")
    def policies(ctx: CallContext, params: dict) -> dict:
        with scoped_home(profile_home_param(params), load_plugins=False):
            return cost_policies(params.get("servers") or {})

    @registry_.method("mcp.probe_targets", scoped=True)
    def targets(ctx: CallContext, params: dict) -> dict:
        # Plugins load as for mcp.status: a named profile's plugin secret sources hydrate only then.
        return {"targets": probe_targets(params.get("servers") or {})}

    @registry_.method("mcp.status", scoped=True)
    def status_(ctx: CallContext, params: dict) -> dict:
        return {"servers": status()}

    @registry_.method("mcp.events")
    def events_(ctx: CallContext, params: dict) -> dict:
        servers = params.get("servers")
        with scoped_home(profile_home_param(params)):
            return events(servers if isinstance(servers, dict) else {})

    @registry_.method("mcp.package_servers", scoped=True)
    def package_servers_(ctx: CallContext, params: dict) -> dict:
        return package_servers()

    @registry_.method("mcp.package_set", scoped=True)
    def package_set(ctx: CallContext, params: dict) -> dict:
        return set_package_server(str(params.get("name") or ""), params)

    @registry_.method("mcp.registry_tools", scoped=True)
    def tools(ctx: CallContext, params: dict) -> dict:
        return {"tools": registry_tools()}
