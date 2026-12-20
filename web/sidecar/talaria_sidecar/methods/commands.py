"""``commands.*`` and ``plugins.*`` (ported from api/commands.py, api/plugin_providers.py)."""

from __future__ import annotations

import contextlib
import hashlib
import inspect
import json
import logging
import os
import pathlib
import secrets
import threading
import time
from typing import Any

from ..errors import InvalidParams, RpcError
from ..home import _is_named_profile, profile_home_param, scoped_home
from ..rpc import CallContext
from .providers import plugin_providers

log = logging.getLogger("talaria_sidecar.commands")

_NEVER_EXPOSE = frozenset({"sethome", "restart", "update", "commands"})
_ALIASES = {"reload_mcp": "reload-mcp", "reload_skills": "reload-skills", "codex_runtime": "codex-runtime"}
# The commands ``commands.exec`` runs, with the catalog row the sidecar lists when the Agent registry lacks one.
_RUNTIME_COMMANDS = {
    "reload-mcp": ("Reload MCP servers from config", "Tools & Skills", ""),
    "reload-skills": ("Re-scan skills from disk", "Tools & Skills", ""),
    "codex-runtime": ("Toggle codex app-server runtime for OpenAI/Codex models", "Configuration", "[auto|codex_app_server]"),
    "credits": ("Show your Nous credits", "Info", ""),
}
# Commands ``commands.exec`` runs through the Agent's registry executor (``hermes_cli.slash_exec``), so the reply is the
# Agent's own; an Agent whose registry lacks one neither lists nor runs it.
_REGISTRY_EXECUTED = frozenset({"autoprune"})
_ALLOWED = frozenset(_RUNTIME_COMMANDS) | _REGISTRY_EXECUTED
_RELOAD_MCP_LOCK = threading.Lock()
_RELOAD_SKILLS_LOCK = threading.Lock()
_CODEX_RUNTIME_LOCK = threading.Lock()
_MCP_DISCOVERED_HOMES: set[str] = set()
_MCP_DISCOVERED_LOCK = threading.Lock()
_PLUGIN_UPDATE_CONSENTS: dict[str, dict] = {}
_PLUGIN_UPDATE_CONSENT_LOCK = threading.Lock()


def _split_slash_command(command: str) -> tuple[str, str]:
    """The command name as typed (lowercase, no slash) and its raw arguments."""
    raw = str(command or "").strip()
    if not raw:
        raise InvalidParams("command is required")
    text = raw[1:] if raw.startswith("/") else raw
    parts = text.split(maxsplit=1)
    base = (parts[0] if parts else "").strip().lower()
    if not base:
        raise InvalidParams("command is required")
    return base, parts[1] if len(parts) > 1 else ""


def parse_slash_command(command: str) -> tuple[str, str]:
    base, args = _split_slash_command(command)
    return _ALIASES.get(base, base), args


RELOAD_USAGE = "Usage: /reload mcp [now] or /reload skills"


def reload_request(name: str, arg: str) -> tuple[str, bool] | None:
    """TAL-2820: the reload a typed command asks for, as ``(mode, now)``: ``mcp`` (``now`` when the user typed it) or
    ``skills``, ``""`` for a /reload naming neither (bare, an unknown mode, or ``mcp always``, whose confirmation policy
    stays with the Agent's own surfaces). The saved ``/reload-mcp`` and ``/reload-skills`` (either separator) are those
    modes. None when the command is not a reload."""
    base = name.strip().lstrip("/").lower().replace("_", "-")
    words = arg.lower().split()
    if base in ("reload-mcp", "reload-skills"):
        words = [base.removeprefix("reload-"), *words]
    elif base != "reload":
        return None
    if words[:1] == ["mcp"] and words[1:] in ([], ["now"]):
        return "mcp", len(words) == 2
    return ("skills", False) if words == ["skills"] else ("", False)


def _runs_reload_modes(cmd) -> bool:
    """v0.23.6's /reload carries the mcp and skills reloads; an older Agent's /reload is only its CLI's .env reload."""
    return cmd.name == "reload" and {"mcp", "skills"} <= set(cmd.subcommands)


def _expand_plan(args: str, **_turn) -> str:
    from agent.plan_prompt import build_plan_prompt

    return build_plan_prompt(args)


def _expand_learn(args: str, **_turn) -> str:
    from agent.learn_prompt import build_learn_prompt

    return build_learn_prompt(args)


def _expand_init(args: str, *, workspace: str, **_turn) -> str:
    from hermes_cli.init_command import build_init_prompt_for_cwd

    # The Agent falls back to the process cwd for a missing directory; the sidecar's is never the user's project.
    if not workspace or not os.path.isdir(workspace):
        raise InvalidParams("workspace is not a directory")
    return build_init_prompt_for_cwd(cwd=workspace, extra=args)


# The Agent built-ins every surface answers by rewriting the turn to a builder's prompt (the gateway's
# ``_hm_rewrite_turn_to_prompt``). ``None``: no expander yet, so no client offers it (``/blueprint`` seeds a turn only
# after its own slot parsing and job wiring).
_PROMPT_BUILTINS: dict[str, Any] = {
    "plan": _expand_plan,
    "learn": _expand_learn,
    "init": _expand_init,
    "blueprint": None,
}


def _prompt_mode(name: str) -> str | None:
    if name not in _PROMPT_BUILTINS:
        return None
    return "expand" if _PROMPT_BUILTINS[name] else "unsupported"


def expand_prompt(command: str, workspace: str, enabled_toolsets, session_id: str = "") -> dict[str, Any]:
    """``/<prompt built-in> [args]`` as the turn text the Agent's own builder writes. ``name`` is the built-in's (None
    when the command is not one) and ``message`` None when this Agent has no builder for it."""
    try:
        name, args = parse_slash_command(command)
        from hermes_cli.commands import resolve_command
    except (InvalidParams, ImportError):
        return {"name": None, "message": None}
    cmd = resolve_command(name)
    if cmd is None or cmd.name not in _PROMPT_BUILTINS:
        return {"name": None, "message": None}
    # TAL-1279: as the CLI does, before it expands or refuses the built-in.
    _fire_pre_command(command, session_id, cmd.name, workspace)
    expander = _PROMPT_BUILTINS[cmd.name]
    if expander is None:
        return {"name": cmd.name, "message": None}
    try:
        message = str(expander(args, workspace=workspace, enabled_toolsets=enabled_toolsets) or "").strip()
    except InvalidParams:
        raise
    except Exception as exc:  # noqa: BLE001
        log.warning("Failed to expand /%s", cmd.name, exc_info=True)
        raise RpcError(f"Couldn't start /{cmd.name}", condition="prompt_expand_failed") from exc
    if not message:
        raise RpcError(f"Couldn't start /{cmd.name}", condition="prompt_expand_failed")
    return {"name": cmd.name, "message": message}


def _retired_rows(listed: set[str]) -> list[dict[str, Any]]:
    """TAL-2812: the names this Agent retired (v0.23.6+), each a reserved row nothing runs carrying its replacement, so no
    plugin or quick command takes it and no surface sends it as a prompt. A name Talaria still runs or the registry still
    resolves stays as listed; an older Agent retires none."""
    try:
        from hermes_cli.commands import RETIRED_COMMANDS, resolve_command
    except ImportError:
        return []
    return [{"name": name, "description": f"Replaced by /{replacement}", "category": "Retired",
             "aliases": [name.replace("-", "_")] if "-" in name else [], "args_hint": "", "subcommands": [], "cli_only": False,
             "gateway_only": False, "exec": False, "prompt": None, "retired": replacement}
            for name, replacement in RETIRED_COMMANDS.items() if name not in listed and resolve_command(name) is None]


def list_commands() -> list[dict[str, Any]]:
    try:
        from hermes_cli.commands import COMMAND_REGISTRY
    except ImportError:
        log.warning("hermes_cli.commands not importable; commands.registry returns []")
        return []
    out: list[dict[str, Any]] = []
    for cmd in COMMAND_REGISTRY:
        if cmd.gateway_only or cmd.name in _NEVER_EXPOSE:
            continue
        out.append({
            "name": cmd.name, "description": cmd.description, "category": cmd.category, "aliases": list(cmd.aliases),
            "args_hint": cmd.args_hint, "subcommands": list(cmd.subcommands), "cli_only": bool(cmd.cli_only), "gateway_only": bool(cmd.gateway_only),
            "exec": cmd.name in _ALLOWED or _runs_reload_modes(cmd), "prompt": _prompt_mode(cmd.name),
        })
    listed = {c["name"] for c in out}
    for name, (description, category, args_hint) in _RUNTIME_COMMANDS.items():
        if name not in listed:
            out.append({"name": name, "description": description, "category": category, "aliases": [a for a, n in _ALIASES.items() if n == name],
                        "args_hint": args_hint, "subcommands": [], "cli_only": False, "gateway_only": False, "exec": True, "prompt": None})
    out.extend(_retired_rows({c["name"] for c in out}))
    try:
        from hermes_cli.plugins import get_plugin_commands

        existing = {c["name"] for c in out}
        for name, info in (get_plugin_commands() or {}).items():
            if name in existing or name in _NEVER_EXPOSE:
                continue
            out.append({"name": name, "description": str(info.get("description", "Plugin command")), "category": "Plugin", "aliases": [],
                        "args_hint": str(info.get("args_hint", "")), "subcommands": [], "cli_only": False, "gateway_only": False, "exec": True, "prompt": None})
    except Exception:  # noqa: BLE001 - plugin registry is optional
        log.debug("plugin command listing failed", exc_info=True)
    return out


def retire_unscoped_launch_mcp_servers() -> set[str]:
    """Close the launch profile's connections opened before multiplexing started; returns their server names.

    Until the first named-profile call, the launch profile's connections and tools are unscoped (process-wide). Once
    multiplexing is active, a scoped shutdown never selects them and scoped discovery opens duplicates beside them, so
    the launch profile's own calls close them first and its scope reconnects them from the current config."""
    from agent.secret_scope import is_multiplex_active
    from hermes_constants import get_hermes_home
    from ..runtime import agent_mcp, agent_mcp_state

    if not is_multiplex_active() or _is_named_profile(get_hermes_home()):
        return set()
    scope = agent_mcp("scope")
    lock, servers = agent_mcp_state("lock", "servers")
    with lock:
        names = {scope._key_name(key) for key in servers if scope._key_scope(key) is None}
    if names:
        agent_mcp("lifecycle").shutdown_mcp_servers(scope=None, names=names)
    return names


def discover_profile_mcp_tools() -> list[str]:
    """Connect this profile's configured servers, retiring pre-multiplex launch connections first."""
    from hermes_constants import get_hermes_home

    from ..runtime import agent_mcp

    retire_unscoped_launch_mcp_servers()
    tools = agent_mcp("discovery").discover_mcp_tools()
    with _MCP_DISCOVERED_LOCK:
        _MCP_DISCOVERED_HOMES.add(os.path.realpath(get_hermes_home()))
    return tools


def profile_mcp_tools_discovered(home) -> bool:
    """A completed discovery, including an empty registry, establishes this process's profile baseline."""
    with _MCP_DISCOVERED_LOCK:
        return os.path.realpath(home) in _MCP_DISCOVERED_HOMES


def profile_mcp_connected() -> frozenset[str] | None:
    """This profile's connected servers from the Agent's cached state, or None while one is failed or the state is
    unreadable, since neither may settle a discovery."""
    try:
        from ..runtime import agent_mcp

        rows = agent_mcp("discovery").get_mcp_status()
        if any(row.get("status") == "failed" for row in rows):
            return None
        return frozenset(row["name"] for row in rows if row.get("connected"))
    except Exception:  # noqa: BLE001
        log.warning("MCP status read failed", exc_info=True)
        return None


def forget_profile_mcp_tools(home) -> None:
    """A successfully deleted profile must start cold if its path is recreated."""
    with _MCP_DISCOVERED_LOCK:
        _MCP_DISCOVERED_HOMES.discard(os.path.realpath(home))


def _reload_mcp(*, log_errors=True) -> str:
    with _RELOAD_MCP_LOCK:
        try:
            from agent.secret_scope import is_multiplex_active
            from hermes_constants import get_hermes_home
            from tools.registry import registry

            from ..runtime import agent_mcp, agent_mcp_state
            from .chat import refresh_profile_agents_mcp_tools
            from .mcp import registry_tools

            _server_visible_in_scope = agent_mcp("client")._server_visible_in_scope
            lock, tool_server_names, servers = agent_mcp_state("lock", "tool_server_names", "servers")
            reprobe_tool_availability = agent_mcp("tool_snapshot").reprobe_tool_availability
            shutdown_mcp_servers = agent_mcp("lifecycle").shutdown_mcp_servers
            discovery = agent_mcp("discovery")
            retry_mcp_connections_now = discovery.retry_mcp_connections_now
            mcp_servers_not_connected = discovery.mcp_servers_not_connected
            reconcile_mcp_servers_with_config = discovery.reconcile_mcp_servers_with_config
            _key_name = agent_mcp("scope")._key_name
        except Exception as exc:  # noqa: BLE001
            raise RpcError("MCP runtime unavailable", condition="mcp_unavailable") from exc
        # Under multiplexing only this profile's connections are touched: the Agent's reconciler and the scoped
        # shutdown both select this scope, where the bare shutdown would drop every other profile's servers.
        scope = registry.current_scope_key() if is_multiplex_active() else None

        def server_names() -> set[str]:
            with lock:
                return {_key_name(key) for key in servers if _server_visible_in_scope(key, scope)}

        def server_tools() -> set[tuple[str, str]]:
            return {(tool["name"], tool["server"]) for tool in registry_tools()}

        try:
            retired = retire_unscoped_launch_mcp_servers()
            old, old_tools = server_names() | retired, server_tools()
            # TAL-2931: reconcile against the config instead of replacing every session. A healthy server whose
            # transport is unchanged stays connected, a tool filter or other view policy is applied to it in place,
            # and only removed or edited servers go down. A failed or parked server is restarted, as the full reload
            # used to, and the explicit reload clears its connect backoff as the gateway's does.
            retry_mcp_connections_now()
            unhealthy = set(mcp_servers_not_connected())
            if unhealthy:
                shutdown_mcp_servers(scope=scope, names=unhealthy)
            replaced = set(reconcile_mcp_servers_with_config().get("removed") or ()) | unhealthy | retired
            # As the gateway does: drop the cached tool availability verdicts, then hand the profile's open chats the
            # rediscovered tools.
            reprobe_tool_availability()
            tools = discover_profile_mcp_tools() or []
            refresh_profile_agents_mcp_tools(get_hermes_home())
            connected = server_names()
            if scope is not None:
                with lock:
                    tools = [name for name in tools if tool_server_names.get(name) in connected]
            retooled = {server for _name, server in old_tools ^ server_tools()}
        except Exception as exc:  # noqa: BLE001
            if log_errors:
                log.warning("Failed to reload MCP servers", exc_info=True)
            raise RpcError("Failed to reload MCP servers", condition="mcp_reload_failed") from exc
    added, removed, reconnected = connected - old, old - connected, connected & old & replaced
    updated = (connected & old & retooled) - reconnected
    lines = ["Reloaded MCP servers from configuration."]
    if reconnected:
        lines.append(f"Reconnected: {', '.join(sorted(reconnected))}")
    if added:
        lines.append(f"Added: {', '.join(sorted(added))}")
    if removed:
        lines.append(f"Removed: {', '.join(sorted(removed))}")
    if updated:
        lines.append(f"Updated tools: {', '.join(sorted(updated))}")
    lines.append(f"{len(tools)} tool(s) available across {len(connected)} server(s)" if connected else "No MCP servers connected")
    if not reconnected and not added and not removed and not updated:
        lines.append("Tooling state was already current")
    return "\n".join(lines)


def _reload_skills() -> str:
    with _RELOAD_SKILLS_LOCK:
        try:
            from agent.skill_commands import reload_skills
        except Exception as exc:  # noqa: BLE001
            raise RpcError("Skills runtime unavailable", condition="skills_unavailable") from exc
        try:
            result = reload_skills() or {}
        except Exception as exc:  # noqa: BLE001
            raise RpcError("Failed to reload skills", condition="skills_reload_failed") from exc

    def names(items) -> list[str]:
        out = []
        for item in items or []:
            name = str(item.get("name", "")).strip() if isinstance(item, dict) else str(item).strip()
            if name:
                out.append(name)
        return out

    added, removed = names(result.get("added", [])), names(result.get("removed", []))
    lines = ["Reloaded skills from disk.", f"Added: {len(added)}", f"Removed: {len(removed)}",
             f"Unchanged: {len(list(result.get('unchanged') or []))}", f"Total skills: {int(result.get('total', 0) or 0)}"]
    if added:
        lines.append(f"Added skills: {', '.join(sorted(added))}")
    if removed:
        lines.append(f"Removed skills: {', '.join(sorted(removed))}")
    return "\n".join(lines)


def _codex_runtime(arg_string: str) -> str:
    try:
        from hermes_cli.codex_runtime_switch import apply, parse_args
        from hermes_cli.config import format_managed_message, is_managed, load_config, save_config
    except Exception as exc:  # noqa: BLE001
        raise RpcError("Codex runtime switch unavailable", condition="codex_runtime_unavailable") from exc
    new_value, errors = parse_args(arg_string)
    if errors:
        return "\n".join(str(error) for error in errors)
    # As in set_plugin_enabled: on a managed install ``apply`` would report the switch (and migrate ~/.codex) unsaved.
    if new_value is not None and is_managed():
        raise RpcError(format_managed_message("change the Codex runtime"), condition="codex_runtime_managed")
    with _CODEX_RUNTIME_LOCK:
        try:
            status = apply(load_config(), new_value, persist_callback=save_config)
        except Exception as exc:  # noqa: BLE001
            raise RpcError("Failed to update Codex runtime", condition="codex_runtime_failed") from exc
    return str(getattr(status, "message", "") or "(no output)")


def _credits() -> str:
    try:
        from agent.account_usage import build_credits_view
    except Exception:  # noqa: BLE001
        return "Couldn't fetch credits right now."
    try:
        view = build_credits_view(markdown=True)
    except Exception:  # noqa: BLE001
        log.warning("Failed to build /credits view", exc_info=True)
        return "Couldn't fetch credits right now."
    if not getattr(view, "logged_in", False):
        return "Not logged into Nous. Run `hermes auth login nous` in Hermes CLI, then try /credits again."
    lines = ["💳 **Nous credits**"]
    for line in tuple(getattr(view, "balance_lines", ()) or ()):
        if not str(line).lstrip().startswith("📈"):
            lines.append(str(line))
    identity = str(getattr(view, "identity_line", "") or "").strip()
    if identity:
        lines.extend(["", identity])
    topup = str(getattr(view, "topup_url", "") or "").strip()
    if topup:
        lines.extend(["", f"Top up: {topup}", "Complete your top-up in the browser; credits will appear in /credits shortly."])
    return "\n".join(lines)


def _fire_pre_command(command: str, session_id: str, canonical: str | None = None, workspace: str = "") -> None:
    """The Agent's observer-only ``pre_command`` hook, which every local surface fires before a recognised command runs.
    A chat's observers run under that chat's session and workspace, as its plugin commands and turns do."""
    from hermes_cli.plugins import fire_pre_command_hook

    from .chat import _turn_identity

    typed, arg = _split_slash_command(command)
    with _turn_identity(session_id, workspace) if session_id else contextlib.nullcontext():
        fire_pre_command_hook(surface="webui", command=canonical or _ALIASES.get(typed, typed), alias_used=typed, args_raw=arg,
                              session_key=session_id or None, platform="webui")


def _registry_executor(name: str):
    """The Agent registry's shared executor for ``name``; None when this Agent has none."""
    try:
        from hermes_cli.commands import resolve_command
        from hermes_cli.slash_exec import resolve_executor
    except ImportError:
        return None
    cmd = resolve_command(name)
    return resolve_executor(cmd) if cmd is not None else None


def execute_agent_command(command: str, session_id: str = "", workspace: str = "") -> str | None:
    """Run one of the allowlisted agent-side runtime commands; None when not one."""
    canonical, arg_string = parse_slash_command(command)
    reload = reload_request(canonical, arg_string)
    if reload is not None and not reload[0]:
        return RELOAD_USAGE
    if canonical not in _ALLOWED and reload is None:
        return None
    executor = _registry_executor(canonical) if canonical in _REGISTRY_EXECUTED else None
    if canonical in _REGISTRY_EXECUTED and executor is None:
        return None
    _fire_pre_command(command, session_id, workspace=workspace)
    if executor is not None:
        from hermes_cli.slash_exec import CommandContext

        return str(executor(CommandContext(surface="webui", args=arg_string)).text or "(no output)")
    if reload is not None:
        return _reload_mcp() if reload[0] == "mcp" else _reload_skills()
    if canonical == "codex-runtime":
        return _codex_runtime(arg_string)
    return _credits()


def _invoke_plugin_handler(handler, arg: str, session_id: str):
    """``handler(arg)`` plus the session context it declares, as every Agent surface calls it."""
    from hermes_cli.plugin_command_dispatch import invoke_plugin_command

    return invoke_plugin_command(handler, arg, source=None, session_id=session_id, session_key=session_id, platform="webui")


def execute_plugin_command(command: str, session_id: str = "") -> str | None:
    """Run a plugin-registered slash command; None when no plugin owns it."""
    base, arg = parse_slash_command(command)
    try:
        from hermes_cli.plugins import get_plugin_command_handler, resolve_plugin_command_result
    except ImportError as exc:
        raise RpcError("plugin command runtime unavailable", condition="plugins_unavailable") from exc
    try:
        handler = get_plugin_command_handler(base)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("plugin command lookup failed", condition="plugins_unavailable") from exc
    if not handler:
        return None
    _fire_pre_command(command, session_id)
    try:
        return str(resolve_plugin_command_result(_invoke_plugin_handler(handler, arg, session_id)) or "(no output)")
    except Exception as exc:  # noqa: BLE001 - user-facing text, never a transport error
        log.warning("Plugin command %r execution failed", base, exc_info=True)
        return f"Plugin command error: {type(exc).__name__}"


# TAL-1357: the plugins whose read-only status command reports a provider's off-peak window, by plugin key: the command,
# its arguments, and how its JSON names the fields the server validates. Off-Peak Watch (`offpeak-bekci`) answers
# `/offpeak-durum json` from the clock and the profile's queue file; it writes nothing.
_OFF_PEAK_STATUS = {
    "offpeak-bekci": {"command": "offpeak-durum", "arg": "json", "window": "pencere", "next_window": "gelecek_pencere",
                      "next_change_at": "gelecek_gecis_utc", "queue": "kuyruk", "pending": "onay_bekleyen", "approved": "onaylı",
                      "queue_error": "kuyruk_hata"},
}


def off_peak_status(plugin: str) -> dict:
    """TAL-1357: ``plugin``'s off-peak status as it reports it, unvalidated: ``absent`` unless that enabled plugin registers its
    status command, ``failed`` when plugin discovery or the command raises, or the command answers anything but a JSON
    object. Only the window, its next change and the queue counts leave the sidecar; the queue's item text and paths stay
    here. No pre-command hook fires: a status read is not a command the user typed."""
    spec = _OFF_PEAK_STATUS.get(plugin)
    absent = {"state": "absent", "status": None}
    if spec is None:
        return absent
    try:
        from hermes_cli.plugins import get_plugin_commands, resolve_plugin_command_result
    except ImportError:  # an Agent without plugin commands has no status to read
        return absent
    try:
        entry = (get_plugin_commands() or {}).get(spec["command"])
    except Exception:  # noqa: BLE001 - a failed discovery says nothing about whether the plugin is there
        log.warning("Plugin discovery failed for the off-peak status", exc_info=True)
        return {"state": "failed", "status": None}
    # Another plugin may register the same command name; only the named plugin's answer is its status.
    if not isinstance(entry, dict) or plugin not in (entry.get("plugin_key"), entry.get("plugin")) or not callable(entry.get("handler")):
        return absent
    try:
        raw = json.loads(str(resolve_plugin_command_result(_invoke_plugin_handler(entry["handler"], spec["arg"], ""))))
    except Exception:  # noqa: BLE001 - a plugin failure is an unknown status, never a transport error
        log.warning("Off-peak status of plugin %r failed", plugin, exc_info=True)
        return {"state": "failed", "status": None}
    if not isinstance(raw, dict):
        return {"state": "failed", "status": None}
    queue = raw.get(spec["queue"]) if isinstance(raw.get(spec["queue"]), dict) else {}
    return {"state": "ok", "status": {
        "window": raw.get(spec["window"]), "next_window": raw.get(spec["next_window"]), "next_change_at": raw.get(spec["next_change_at"]),
        "pending": queue.get(spec["pending"]), "approved": queue.get(spec["approved"]), "queue_error": bool(raw.get(spec["queue_error"])),
    }}


def _profile_bundles(skill_bundles) -> dict[str, dict[str, Any]]:
    """The scoped profile's bundles keyed ``/slug``, read from disk the way ``scan_bundles`` reads them.

    ``scan_bundles``/``get_skill_bundles`` publish one profile's bundles in a process-wide cache keyed only by mtime,
    which cron jobs in other profiles read concurrently, so the sidecar never fills it."""
    out: dict[str, dict[str, Any]] = {}
    for path in skill_bundles._iter_bundle_files():
        info = skill_bundles._load_bundle_file(path)
        if info:
            out.setdefault(f"/{info['slug']}", info)
    return out


def list_command_bundles() -> list[dict[str, Any]]:
    """The profile's skill bundles as slash-command rows; [] when the bundle runtime is missing or fails."""
    try:
        import agent.skill_bundles as skill_bundles
    except ImportError:
        return []
    try:
        bundles = sorted(_profile_bundles(skill_bundles).values(), key=lambda b: b["slug"])
    except Exception:  # noqa: BLE001
        log.warning("Failed to list skill bundles", exc_info=True)
        return []
    return [{"name": str(b["slug"]).strip().lower(), "description": str(b.get("description") or "").strip() or "Skill bundle",
             "skill_count": len(b.get("skills") or []), "source": "bundle"} for b in bundles if str(b.get("slug") or "").strip()]


def _bundle_invocation(info: dict[str, Any], instruction: str) -> tuple[str, list[str], list[str]] | None:
    """``build_bundle_invocation_message`` for a bundle read by ``_profile_bundles`` (that one looks it up in the shared cache),
    skipping the skills disabled for Web chat (``skills.platform_disabled.webui``)."""
    from agent.skill_commands import _disabled_skill_names, _load_skill_blocks, _load_skill_payload, _scaffold_header

    name = info["name"]
    loaded, missing, disabled, blocks = _load_skill_blocks(
        [(skill or "").strip() for skill in info["skills"]], _load_skill_payload, lambda _skill: f'[Loaded as part of the "{name}" skill bundle.]',
        None, disabled_names=_disabled_skill_names("webui"))
    if not blocks:
        return None
    header = _scaffold_header(f'"{name}" skill bundle', loaded, lead_lines=[f"Bundle: {name}"], missing=missing, disabled=disabled,
                              extra_instruction=info.get("instruction") or "", user_instruction=instruction)
    return "\n\n".join([header, *blocks]), loaded, missing


def resolve_bundle_command(command: str) -> dict[str, Any]:
    """Expand ``/<bundle> [instruction]`` into the user message that loads the bundle's skills."""
    name, instruction = parse_slash_command(command)
    try:
        import agent.skill_bundles as skill_bundles
        from agent.skill_commands import resolve_slash_key
    except ImportError as exc:
        raise RpcError("Skill bundle runtime unavailable", condition="bundle_unavailable") from exc
    try:
        bundles = _profile_bundles(skill_bundles)
        key = resolve_slash_key(name, bundles)
        result = _bundle_invocation(bundles[key], instruction) if key else None
    except ValueError as exc:
        raise InvalidParams(str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        log.warning("Failed to resolve skill bundle command", exc_info=True)
        raise RpcError("Skill bundle command unavailable", condition="bundle_unavailable") from exc
    if key is None:
        raise RpcError("Bundle command not found", condition="bundle_not_found")
    message, loaded, missing = result or ("", [], [])
    message = str(message or "").strip()
    if not message:
        raise RpcError("Bundle command returned no invocation text", condition="bundle_unavailable")
    return {"name": key.lstrip("/"), "source": "bundle", "message": message, "loaded_skills": [str(s) for s in loaded or []],
            "missing_skills": [str(s) for s in missing or []]}


def resolve_moa_config(preset: str | None) -> dict:
    try:
        from hermes_cli.moa_config import moa_usage, normalize_moa_config, resolve_moa_preset
    except ImportError as exc:
        raise RpcError("MoA runtime unavailable (hermes-agent not installed or too old)", condition="moa_unavailable") from exc
    try:
        from hermes_cli.config import load_config

        cfg = load_config()
        raw = cfg.get("moa") if isinstance(cfg, dict) else {}
        moa_cfg = normalize_moa_config(raw)
    except Exception:  # noqa: BLE001
        raw, moa_cfg = {}, normalize_moa_config({})
    name = str(preset or moa_cfg.get("default_preset") or "default").strip()
    if name not in (moa_cfg.get("presets") or {}):
        name = str(moa_cfg.get("default_preset") or "default")
    try:
        selected = resolve_moa_preset(raw, name)
    except Exception:  # noqa: BLE001
        selected, name = {}, str(moa_cfg.get("default_preset") or "default")
    resolved = dict(moa_cfg)
    resolved.update(selected)
    resolved["preset"] = name
    resolved["usage"] = moa_usage()
    return resolved


PLUGIN_VISIBILITY_HOOKS = ("pre_tool_call", "post_tool_call", "pre_llm_call", "post_llm_call")


def _clean_text(value, limit: int = 240) -> str:
    if value is None:
        return ""
    text = " ".join(str(value).replace("\x00", "").split())
    return text[: limit - 1].rstrip() + "…" if len(text) > limit else text


def _plugin_update_modules():
    from hermes_cli import plugins_cmd, plugins_transaction
    from hermes_cli.plugins_cadence import cached_git_updates

    return plugins_cmd, plugins_transaction, cached_git_updates


def _catalog_agent_module():
    from hermes_cli import plugins_cmd_catalog

    return plugins_cmd_catalog


def _plugin_auto_update():
    """The Agent's unattended-update module: the auto-update switch, Update all and the one-updater lock."""
    from hermes_cli import plugins_auto_update

    return plugins_auto_update


def _plugin_update_lock(target: pathlib.Path):
    """The Agent's one-updater lock; a busy lock raises its ``PluginOperationError``, reported as a refusal."""
    return _plugin_auto_update().plugin_update_lock(target)


def plugin_auto_update_state() -> dict:
    return {"supported": True, **_plugin_auto_update().auto_update_state()}


def set_plugin_auto_update(enabled) -> dict:
    """The Agent writes ``plugins.auto_apply`` for the caller's profile, and refuses a managed config."""
    if not isinstance(enabled, bool):
        raise InvalidParams("plugins.auto_update_set requires a boolean enabled")
    auto = _plugin_auto_update()
    try:
        return {"supported": True, **auto.set_auto_update(enabled)}
    except _plugin_update_modules()[0].PluginOperationError as exc:
        raise RpcError(str(exc), condition="plugin_update_refused") from exc


def set_plugin_enabled(key: str, enabled) -> dict:
    """TAL-2133: the Agent resolves the key, runs its admission transaction and writes ``plugins.enabled``/``disabled``; Talaria never writes config."""
    if not key or not isinstance(enabled, bool):
        raise InvalidParams("plugins.set_enabled requires a key and boolean enabled")
    from hermes_cli.config import format_managed_message, is_managed
    from hermes_cli.plugins_cmd import dashboard_set_agent_plugin_enabled as set_enabled

    # The Agent's config writer only prints its managed refusal, which would read as a successful write.
    if is_managed():
        raise RpcError(format_managed_message("change plugins"), condition="plugin_enable_managed")
    from .dashboard_plugins import _toggle_refusals

    try:
        outcome = set_enabled(key, enabled=enabled)
    except _toggle_refusals() as exc:  # the Agent raises a recalled plugin's refusal instead of returning it
        outcome = {"ok": False, "error": str(exc)}
    if not outcome.get("ok"):
        return {"supported": True, "ok": False, "error": _clean_text(outcome.get("error"), 300) or f"Plugin {key!r} could not be changed"}
    if not outcome.get("unchanged"):
        # The loaded manager still reports the old state until it rediscovers, as after an update.
        from hermes_cli.plugins import discover_plugins
        discover_plugins(force=True)
    return {"supported": True, "ok": True, "name": str(outcome.get("name") or key), "unchanged": bool(outcome.get("unchanged")),
            "restart_required": bool(outcome.get("restart_required"))}


def _gateway_reload(answer: dict | None) -> dict:
    """An ``activate_plugin_now`` answer as update results carry it. No answer means nothing reloaded the plugin."""
    fields = {"restart_required": answer is None or bool(answer.get("restart_required"))}
    if answer and answer.get("platforms_restarted"):
        fields["platforms_restarted"] = [str(platform) for platform in answer["platforms_restarted"]]
    return fields


def _update_all_row(name: str) -> dict:
    """One movable plugin through the Agent's non-interactive dashboard update, mapped as its own Update all row
    (``plugins_auto_update._apply_one``). Its answer carries ``activate_plugin_now``'s gateway reload, which that row
    drops (TAL-3182). A widened plugin or a caution scan is never accepted here: the row comes back ``needs_review``."""
    from hermes_cli.plugins_cmd_update import dashboard_update_user_plugin
    try:
        res = dashboard_update_user_plugin(name, unattended=True)
    except Exception as exc:  # noqa: BLE001  per-plugin batch boundary, as the Agent's: one crash must not stop the rest
        log.warning("update of plugin %s failed", name, exc_info=True)
        return {"name": name, "status": "failed", "detail": f"{type(exc).__name__}: {exc}"}
    detail = str(res.get("error") or "")
    if res.get("held"):
        return {"name": name, "status": "skipped", "detail": detail}
    if res.get("consent_required") or res.get("scan_blocked"):
        return {"name": name, "status": "needs_review", "detail": detail}
    if not res.get("ok"):
        return {"name": name, "status": "failed", "detail": detail}
    if res.get("unchanged"):
        return {"name": str(res.get("name") or name), "status": "current", "detail": ""}
    return {"name": str(res.get("name") or name), "status": "updated", "detail": "", **_gateway_reload(res)}


def update_all_plugins() -> dict:
    """The Agent's unattended batch (``update_all_unattended``) from its own steps under one live catalog fetch: check,
    plan, then each movable plugin's dashboard update. It moves nothing for a widened update, a caution scan or a
    ``--ref`` hold, and each update loads the plugin here and in the running gateway."""
    from hermes_cli.plugin_catalog import refresh_catalog_once
    from hermes_cli.plugins_cadence import record_check_results, snapshot_installs
    from hermes_cli.plugins_cmd_update_all import plan_update_all
    from hermes_cli.plugins_updates import run_checks

    with refresh_catalog_once():
        plugins_dir = _plugin_update_modules()[0]._plugins_dir()
        checked = snapshot_installs(plugins_dir)
        results = run_checks(plugins_dir)
        record_check_results(results, checked)
        plan = plan_update_all(results, checked)
        applied = [_update_all_row(str(row.name)) for row in plan.movable]
    rows = [{**row, "detail": _clean_text(row["detail"], 300)} for row in applied if row["status"] != "skipped"]
    rows += [{"name": str(row.name), "status": "skipped", "detail": _clean_text(reason, 300)} for row, reason in plan.skipped]
    rows += [{**row, "detail": _clean_text(row["detail"], 300)} for row in applied if row["status"] == "skipped"]
    return {"results": rows, "current": plan.current, "restart_required": any(row.get("restart_required") for row in rows)}


def update_plugin(key: str, accept_caution: bool, consent_token: str | None = None) -> dict:
    """The Agent owns Git staging, catalog re-pins, scan consent and publication, under the caller's profile scope."""
    if not key or not isinstance(accept_caution, bool) or (consent_token is not None and not isinstance(consent_token, str)):
        raise InvalidParams("plugins.update requires a key and boolean accept_caution")
    pc, transaction, _cached = _plugin_update_modules()
    native = _catalog_agent_module()
    found = pc._find_plugin_entry(key)
    if found is None or not found[4]:
        raise RpcError(f"plugin {key!r} not found", condition="plugin_not_found")
    from hermes_constants import get_hermes_home
    target = pathlib.Path(str(found[4])).resolve()
    # Only profile-owned installs, never bundled, project or entrypoint plugins.
    if target.parent != (get_hermes_home() / "plugins").resolve():
        raise InvalidParams("Only profile-installed plugins can be updated")
    from pm.store import tree_digest
    from hermes_cli.plugins_install_scan import format_scan_report

    def installed_identity():
        return (str(get_hermes_home().resolve()), str(target.resolve()), found[5], tree_digest(target),
                json.dumps(pc._read_install_metadata().get(target.name, {}), sort_keys=True))

    identity = installed_identity()
    with _PLUGIN_UPDATE_CONSENT_LOCK:
        now = time.monotonic()
        for token, receipt in list(_PLUGIN_UPDATE_CONSENTS.items()):
            if receipt["expires"] <= now:
                _PLUGIN_UPDATE_CONSENTS.pop(token)
        consent = _PLUGIN_UPDATE_CONSENTS.pop(consent_token, None) if accept_caution and consent_token else None
    if accept_caution and consent_token and (consent is None or consent["identity"] != identity):
        raise RpcError("Plugin update confirmation expired or the installation changed; update again to review its scan",
                       condition="plugin_update_consent_changed")

    revision = ""
    consent_changed = False
    changed_message = "The plugin installation or revision changed; update again to review its scan"

    # The Agent staging hook exposes the candidate commit before its scan and publication gates.
    def capture_revision(staged):
        nonlocal revision, consent_changed
        if not staged.resolve().is_relative_to(target.parent) or installed_identity() != identity:
            consent_changed = True
            raise pc.PluginOperationError(changed_message)
        revision = pc._git_head_revision(staged, pc._resolve_git_executable())
        if consent and consent["revision"] != revision:
            consent_changed = True
            raise pc.PluginOperationError(changed_message)
        return []

    def scan_binding(scan):
        payload = json.dumps([format_scan_report(scan), getattr(scan, "scan_provenance", {}),
                              [vars(finding) for finding in getattr(scan, "findings", [])]], sort_keys=True)
        return hashlib.sha256(payload.encode()).hexdigest()

    def accept_scan(scan):
        nonlocal consent_changed
        if installed_identity() != identity:
            consent_changed = True
            return False
        return consent is not None and consent["revision"] == revision and consent["scan"] == scan_binding(scan)

    def issue_consent(verdict: str, findings: str, pin: str, binding: str) -> dict:
        token = secrets.token_urlsafe(32)
        with _PLUGIN_UPDATE_CONSENT_LOCK:
            if len(_PLUGIN_UPDATE_CONSENTS) >= 64:
                _PLUGIN_UPDATE_CONSENTS.pop(next(iter(_PLUGIN_UPDATE_CONSENTS)))
            _PLUGIN_UPDATE_CONSENTS[token] = {"identity": identity, "revision": pin, "scan": binding, "expires": time.monotonic() + 300}
        return {"key": found[5], "status": "needs_consent", "verdict": verdict, "findings": findings, "consent_token": token}

    def delta_binding(delta) -> str:
        return hashlib.sha256(json.dumps(delta, sort_keys=True).encode()).hexdigest()

    from hermes_cli.plugin_catalog import refresh_catalog_once

    catalog_record = None
    moved_as = None
    try:
        # One forced live catalog fetch per explicit update, as every Agent update surface does, not the 6 h cache.
        with refresh_catalog_once(), _plugin_update_lock(target):
            catalog_record = native.catalog_install_record(target)
            if catalog_record:
                auto = _plugin_auto_update()
                if auto.held_with_ref(pc._read_install_metadata().get(target.name)):
                    raise pc.PluginOperationError(auto.HELD_WITH_REF.format(name=found[5]))

                # The Agent's own accept_capabilities is a blanket yes; only the exact widening the user read can accept.
                def accept_widening(delta):
                    nonlocal consent_changed
                    if installed_identity() != identity:
                        consent_changed = True
                        return False
                    if consent is None or consent["scan"] != delta_binding(delta):
                        return False
                    entry = native.get_live_catalog_entry(str(catalog_record["catalog_name"]))
                    return entry is not None and consent["revision"] == entry.sha

                try:
                    repinned = native.repin_catalog_plugin(target, catalog_record, consent_cb=accept_widening)
                    moved_as = repinned.installed_name if repinned.changed else None
                except native.RepinConsentRequired as exc:
                    if consent_changed:
                        raise RpcError(changed_message, condition="plugin_update_consent_changed") from exc
                    return issue_consent("widened", str(exc), exc.sha, delta_binding(exc.delta))
            else:
                # A blanket force would bypass the callback: only the exact scanned identity can accept caution.
                pulled = transaction.update_plugin(target, force=False, scan_decision_cb=accept_scan, carry_user_files=capture_revision)
                # The Agent's own dashboard update reads an unchanged pull from this message the same way.
                moved_as = None if "Already up to date" in str(pulled) else target.name
    except pc.PluginScanBlocked as exc:
        if consent_changed:
            raise RpcError(changed_message, condition="plugin_update_consent_changed") from exc
        scan = exc.scan_result
        verdict = getattr(scan, "verdict", "dangerous")
        # A catalog re-pin has no caution step to confirm: the Agent accepts caution at a reviewed pin, so anything here blocks.
        if verdict == "caution" and not catalog_record:
            return issue_consent(verdict, str(exc), revision, scan_binding(scan))
        return {"key": found[5], "status": "blocked", "verdict": verdict, "findings": str(exc)}
    except pc.PluginOperationError as exc:
        raise RpcError(str(exc), condition="plugin_update_consent_changed" if consent_changed else "plugin_update_refused") from exc
    if moved_as is None:
        return {"key": found[5], "status": "updated", "restart_required": False}
    # TAL-3182: load the new code here and in the running gateway, which rebuilds an updated platform plugin's adapters.
    from hermes_cli.plugins_activation import activate_plugin_now
    return {"key": found[5], "status": "updated", **_gateway_reload(activate_plugin_now(moved_as))}


def _update_disabled_reasons() -> dict:
    """``plugins.disabled_by_update`` reasons (Agent v0.22.6+) for plugins still in ``plugins.disabled``, the Agent doctor's own gate."""
    from hermes_cli.config import load_config

    plugins = (load_config() or {}).get("plugins")
    record = plugins.get("disabled_by_update") if isinstance(plugins, dict) else None
    if not isinstance(record, dict):
        return {}
    disabled = plugins.get("disabled") if isinstance(plugins.get("disabled"), list) else []
    return {name: _clean_text(entry.get("reason"), 300) for name, entry in record.items() if name in disabled and isinstance(entry, dict)}


def plugin_visibility(selected_providers: dict) -> dict:
    """Sanitized plugin/hook rows for Settings (Python ``_plugin_visibility_payload``); no paths or callbacks."""
    try:
        from hermes_cli.plugins import get_plugin_manager

        manager = get_plugin_manager()
        manager.discover_and_load(force=False)
    except Exception as exc:  # noqa: BLE001
        raise RpcError(f"plugin manager unavailable: {exc}", condition="plugins_unavailable") from exc
    from hermes_constants import get_hermes_home

    profile_plugins = (get_hermes_home() / "plugins").resolve()
    from hermes_cli.plugins_provenance import read_sidecar_rows

    from .plugin_catalog import catalog_updates as behind_catalog
    records = read_sidecar_rows(get_hermes_home() / "plugins")
    updates = _plugin_update_modules()[2](records)
    catalog_updates = behind_catalog(records)
    update_disabled = _update_disabled_reasons()
    rows = []
    for key, loaded in sorted((getattr(manager, "_plugins", {}) or {}).items(), key=lambda item: str(item[0])):
        manifest = getattr(loaded, "manifest", None)
        if manifest is None:
            continue
        plugin_key = _clean_text(getattr(manifest, "key", None) or key or getattr(manifest, "name", ""), 120)
        name = _clean_text(getattr(manifest, "name", "") or plugin_key, 120)
        kind = _clean_text(getattr(manifest, "kind", "") or "standalone", 40)
        enabled = bool(getattr(loaded, "enabled", False))
        raw_key = plugin_key.replace("\\", "/")
        category = raw_key.split("/", 1)[0].strip() if "/" in raw_key else ""
        if category in {".", ".."}:
            category = ""
        selected = str(selected_providers.get(category) or "").strip().lower() if category else ""
        slug = plugin_key.rsplit("/", 1)[-1].strip().lower()
        if kind == "exclusive":
            activation = "exclusive"
        elif kind == "model-provider" and enabled:
            activation = "provider"
        else:
            activation = "enabled" if enabled else "disabled"
        row = {
            "name": name, "key": plugin_key or name, "version": _clean_text(getattr(manifest, "version", ""), 80),
            "description": _clean_text(getattr(manifest, "description", ""), 280), "enabled": enabled, "kind": kind, "activation": activation,
            "hooks": sorted({str(h).strip() for h in list(getattr(manifest, "provides_hooks", []) or []) + list(getattr(loaded, "hooks_registered", []) or []) if str(h).strip() in PLUGIN_VISIBILITY_HOOKS}, key=PLUGIN_VISIBILITY_HOOKS.index),
        }
        # TAL-2132: Settings groups the rows by category and lists the profile's own plugins first.
        installed = pathlib.Path(str(getattr(manifest, "path", "") or "")).resolve()
        in_profile = installed.parent == profile_plugins
        row["category"] = category
        row["source"] = "installed" if in_profile else "bundled"
        # TAL-2133: an exclusive backend is chosen through its category's provider setting, never this switch.
        row["can_toggle"] = kind != "exclusive"
        if kind == "exclusive":
            if category:
                row["is_active_provider"] = bool(selected) and slug == selected
        else:
            row["is_active_provider"] = kind == "model-provider" and enabled
        revision = updates.get(installed.name) if in_profile and (installed / ".git").is_dir() else None
        revision = revision or (catalog_updates.get(installed.name) if in_profile else None)
        row["update_available"] = bool(revision)
        if revision:
            row["latest_revision"] = revision
        # The record may spell the plugin any way a plugins list can (pm.plugins_state.plugin_spellings).
        spellings = (plugin_key, plugin_key.rsplit("/", 1)[-1], name, pathlib.Path(str(getattr(manifest, "path", "") or "")).name)
        reason = next(filter(None, map(update_disabled.get, spellings)), "")
        if reason and not enabled:
            row["disabled_reason"] = {"kind": "update", "reason": reason}
        rows.append(row)
    return {"plugins": rows, "supported_hooks": list(PLUGIN_VISIBILITY_HOOKS)}


def isolation_survey(base_home: pathlib.Path) -> list[dict]:
    """Each profile's ``plugins.isolation`` and installed third-party plugin count, read from disk without loading a plugin."""
    from hermes_cli.plugin_isolation import isolation_mode
    from hermes_cli.plugins_cmd import _scan_level

    from .profiles import _yaml_load, named_profile_homes

    # Agent v1.0.8 files a plugin whose manifest does not parse under ``broken``; v1.0.7 and older count it in
    # ``seen`` and take no such argument.  # agent-shim: plugin-scan-broken-manifests
    reports_broken = "broken" in inspect.signature(_scan_level).parameters
    rows = []
    for name, home in [("default", base_home), *named_profile_homes(base_home)]:
        seen: dict = {}
        broken: dict = {}
        _scan_level(home / "plugins", "user", set(), "", 0, seen, *((broken, {}) if reports_broken else ()))
        rows.append({"name": name, "isolation": isolation_mode(_yaml_load(home / "config.yaml") or {}),
                     "third_party_plugins": len(seen.keys() | broken.keys())})
    return rows


def _plugin_settings_modules():
    """The Agent's manifest ``config_schema`` reader/writer (v0.21.6+) and its plugin resolver; ``None`` on older Agents."""
    try:
        import hermes_cli.plugins_cmd as plugins_cmd
        import hermes_cli.plugins_settings as plugins_settings
    except ImportError:
        return None
    return plugins_cmd, plugins_settings


def plugin_settings() -> dict:
    """Every discovered plugin whose manifest declares settings, with its fields (secrets as ``env`` + ``has_value`` only)."""
    modules = _plugin_settings_modules()
    if modules is None:
        return {"supported": False, "plugins": []}
    plugins_cmd, plugins_settings = modules
    rows = []
    for _name, _version, _desc, _source, plugin_dir, key in plugins_cmd._discover_all_plugins():
        fields = plugins_settings.plugin_settings_fields(key, pathlib.Path(str(plugin_dir)) if plugin_dir else None)
        if fields:
            rows.append({"key": key, "fields": fields})
    return {"supported": True, "plugins": rows}


def _apply_plugin_mcp_settings(plugins_cmd, plugin_dir, key: str) -> str:
    """Reconcile package-owned launch inputs on the RPC worker, preserving the request's profile scope."""
    try:
        if not plugin_dir or not plugins_cmd._is_portable_plugin_dir(plugin_dir):
            return "applied"
        from hermes_cli.agent_plugins import load_agent_plugin
        from hermes_cli.plugins_manifest import portable_mcp_server_name

        package = load_agent_plugin(plugin_dir, plugin_dir)
        if any(d.scope == "mcp" or d.scope.startswith("mcp:") for d in package.diagnostics):
            return "unknown"
        names = {portable_mcp_server_name(key, server) for server in package.mcp_servers}
        if not names:
            return "applied"
        from hermes_cli.config import load_config_readonly
        from hermes_cli.plugins import get_plugin_manager

        manager = get_plugin_manager()
        manager.discover_and_load(force=False)
        owners = manager._portable_mcp_server_plugins
        native = (load_config_readonly() or {}).get("mcp_servers") or {}
        names = {name for name in names if owners.get(name) == key and name not in native}
        if not names:
            return "applied"
        from ..runtime import agent_mcp

        discovery = agent_mcp("discovery")

        reconnect = discovery.restart_mcp_servers_with_new_inputs
        # Also exclude the explicit Reload MCP path. The native helper serializes settings-driven reconnects.
        with _RELOAD_MCP_LOCK:
            live = {row["name"] for row in discovery.get_mcp_status() if row["name"] in names and row.get("connected")}
            restarted = reconnect(names)
            if restarted:
                from hermes_constants import get_hermes_home

                from .chat import refresh_profile_agents_mcp_tools

                refresh_profile_agents_mcp_tools(get_hermes_home())
            statuses = {row["name"]: row["status"] for row in discovery.get_mcp_status() if row["name"] in names}
            if any(status == "failed" for status in statuses.values()):
                return "restart_required"
            if any(status == "connecting" for status in statuses.values()) or any(name not in statuses for name in live | set(restarted)):
                return "unknown"
        return "applied"
    except Exception:  # noqa: BLE001
        # Persistence already succeeded. Neither expose launch inputs in an exception nor retry an uncertain reconnect.
        return "unknown"


def save_plugin_settings(key: str, values: Any, secret_envs: Any = None) -> dict:
    """Write manifest-declared, non-secret settings through the Agent's locked writer; returns the refreshed fields.

    ``secret_envs`` (secret key -> ``.env`` name the caller wrote) must still match the manifest before anything is written.
    """
    if not key or not isinstance(values, dict) or not isinstance(secret_envs or {}, dict):
        raise InvalidParams("plugins.settings_save requires a 'key' and a 'values' mapping")
    modules = _plugin_settings_modules()
    if modules is None:
        raise RpcError("This Hermes Agent cannot edit plugin settings", condition="plugin_settings_unsupported")
    plugins_cmd, plugins_settings = modules
    found = plugins_cmd._find_plugin_entry(key)
    if found is None:
        raise RpcError(f"plugin {key!r} not found", condition="plugin_not_found")
    plugin_dir = pathlib.Path(str(found[4])) if found[4] else None
    current = {field["key"]: field for field in plugins_settings.plugin_settings_fields(found[5], plugin_dir)}
    for secret, env in (secret_envs or {}).items():
        field = current.get(str(secret))
        if field is None or field.get("type") != "secret" or field.get("env") != env:
            raise RpcError(f"{secret!r} is no longer stored in {env}", condition="plugin_settings_changed")
    try:
        written = plugins_settings.save_plugin_settings(found[5], plugin_dir, values)
    except PermissionError as exc:
        raise RpcError(str(exc), condition="plugin_settings_managed") from exc
    except ValueError as exc:
        raise InvalidParams(str(exc)) from exc
    fields = plugins_settings.plugin_settings_fields(found[5], plugin_dir)
    application = _apply_plugin_mcp_settings(plugins_cmd, plugin_dir, found[5])
    return {"key": found[5], "written": written, "fields": fields, "runtime_application": application}


def register(registry) -> None:
    @registry.method("commands.registry", scoped=True)
    def registry_(ctx: CallContext, params: dict) -> dict:
        return {"commands": list_commands()}

    @registry.method("commands.exec")
    def exec_(ctx: CallContext, params: dict) -> dict:
        command = str(params.get("command") or "")
        session_id = str(params.get("session_id") or "").strip()
        workspace = str(params.get("workspace") or "")
        with scoped_home(profile_home_param(params)):
            output = execute_agent_command(command, session_id, workspace)
            source = "agent"
            if output is None:
                from .chat import _turn_identity, command_choices

                # TAL-904: a chat's plugin command runs under that chat's session and workspace, as its turns do.
                with command_choices(ctx, params), (_turn_identity(session_id, workspace) if session_id else contextlib.nullcontext()):
                    output = execute_plugin_command(command, session_id)
                ctx.check_cancelled()
                source = "plugin"
        if output is None:
            raise RpcError(f"unknown command {parse_slash_command(command)[0]!r}", condition="command_not_found")
        return {"output": output, "source": source}

    @registry.method("commands.expand_prompt", scoped=True)
    def expand_prompt_(ctx: CallContext, params: dict) -> dict:
        return expand_prompt(str(params.get("command") or ""), str(params.get("workspace") or ""), params.get("enabled_toolsets"),
                             str(params.get("session_id") or "").strip())

    @registry.method("commands.bundles", scoped=True)
    def bundles(ctx: CallContext, params: dict) -> dict:
        return {"bundles": list_command_bundles()}

    @registry.method("commands.bundle_resolve", scoped=True)
    def bundle_resolve(ctx: CallContext, params: dict) -> dict:
        return resolve_bundle_command(str(params.get("command") or ""))

    @registry.method("commands.moa_preset", scoped=True)
    def moa(ctx: CallContext, params: dict) -> dict:
        return {"moa": resolve_moa_config(params.get("preset"))}

    @registry.method("plugins.providers", scoped=True)
    def providers(ctx: CallContext, params: dict) -> dict:
        return {"providers": plugin_providers()}

    @registry.method("plugins.off_peak_status", scoped=True)
    def off_peak(ctx: CallContext, params: dict) -> dict:
        return off_peak_status(str(params.get("plugin") or "").strip())

    @registry.method("plugins.list", scoped=True)
    def list_(ctx: CallContext, params: dict) -> dict:
        return plugin_visibility(params.get("selected_providers") if isinstance(params.get("selected_providers"), dict) else {})

    @registry.method("plugins.catalog")
    def catalog_(ctx: CallContext, params: dict) -> dict:
        from .plugin_catalog import catalog
        with scoped_home(profile_home_param(params)):
            return catalog(params.get('query', ''), params.get('offset', 0), params.get('limit', 20))

    @registry.method("plugins.install")
    def install_(ctx: CallContext, params: dict) -> dict:
        from .plugin_catalog import install
        with scoped_home(profile_home_param(params)):
            return install(
                params.get('name'),
                params.get('consent_token'),
                grant_capabilities=params.get('grant_capabilities', False),
            )

    @registry.method("plugins.update", scoped=True)
    def update(ctx: CallContext, params: dict) -> dict:
        return update_plugin(str(params.get("key") or "").strip(), params.get("accept_caution", False), params.get("consent_token"))

    @registry.method("plugins.update_all", scoped=True)
    def update_all(ctx: CallContext, params: dict) -> dict:
        return update_all_plugins()

    @registry.method("plugins.auto_update", scoped=True)
    def auto_update(ctx: CallContext, params: dict) -> dict:
        return plugin_auto_update_state()

    @registry.method("plugins.auto_update_set", scoped=True)
    def auto_update_set(ctx: CallContext, params: dict) -> dict:
        return set_plugin_auto_update(params.get("enabled"))

    @registry.method("plugins.set_enabled", scoped=True)
    def set_enabled(ctx: CallContext, params: dict) -> dict:
        return set_plugin_enabled(str(params.get("key") or "").strip(), params.get("enabled"))

    @registry.method("plugins.isolation")
    def isolation(ctx: CallContext, params: dict) -> dict:
        return {"profiles": isolation_survey(profile_home_param(params, "base_home"))}

    @registry.method("plugins.settings", scoped=True)
    def settings(ctx: CallContext, params: dict) -> dict:
        return plugin_settings()

    @registry.method("plugins.settings_save", scoped=True)
    def settings_save(ctx: CallContext, params: dict) -> dict:
        return save_plugin_settings(str(params.get("key") or "").strip(), params.get("values"), params.get("secret_envs"))
