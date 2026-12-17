"""The command catalog marks what ``commands.exec`` runs (TAL-561), driven against the pinned Agent in a disposable home."""

from __future__ import annotations

import pathlib
from types import SimpleNamespace

import pytest

from conftest import AGENT_DIR, SidecarProcess, fake_module, load_schema, requires_agent, validate

RUNTIME = {"reload-mcp", "reload-skills", "codex-runtime", "credits"}


@requires_agent
def test_registry_lists_every_runtime_command_once_as_exec(tmp_path: pathlib.Path) -> None:
    home = tmp_path / "home" / ".hermes"
    home.mkdir(parents=True)
    sidecar = SidecarProcess(home)
    try:
        result = sidecar.result("commands.registry", {"profile_home": str(home)})
        assert validate(result, load_schema("commands.registry")) == []
        names = [row["name"] for row in result["commands"]]
        assert len(names) == len(set(names)), names
        executable = {row["name"] for row in result["commands"] if row["exec"]}
        retires = "RETIRED_COMMANDS" in (AGENT_DIR / "hermes_cli" / "commands.py").read_text()
        # Every command exec runs is listed, including one the Agent registry lacks; no other built-in is marked.
        # /autoprune runs through the registry's own executor; v0.23.6's /reload carries the mcp and skills modes (TAL-2820).
        assert executable == RUNTIME | {"autoprune"} | ({"reload"} if retires else set()), executable
        # TAL-2812: an Agent that retires names (v0.23.6) has each reserved as a row nothing runs, naming its replacement, so
        # none reaches the model as text; Talaria's runtime commands stay runnable. An older Agent reserves none.
        retired = {row["name"]: row for row in result["commands"] if "retired" in row}
        assert not any(row["exec"] or row["prompt"] or not row["retired"] for row in retired.values()), retired
        assert RUNTIME.isdisjoint(retired)
        if retires:
            assert {"sessions", "snapshot", "focus", "subscription", "topup"} <= set(retired), sorted(retired)
            assert retired["set-home"]["aliases"] == ["set_home"]
        else:
            assert retired == {}
    finally:
        sidecar.close()


@requires_agent
def test_prompt_builtins_expand_through_the_agents_own_builders(tmp_path: pathlib.Path) -> None:
    """TAL-817: the turn text for ``/plan`` and ``/init`` is the Agent-built prompt; ``/blueprint`` has no expander."""
    home = tmp_path / "home" / ".hermes"
    home.mkdir(parents=True)
    workspace = tmp_path / "project"
    workspace.mkdir()
    sidecar = SidecarProcess(home)
    try:
        rows = {row["name"]: row["prompt"] for row in sidecar.result("commands.registry", {"profile_home": str(home)})["commands"]}
        assert {name: rows.get(name) for name in ("plan", "learn", "init", "blueprint", "new")} == {
            "plan": "expand", "learn": "expand", "init": "expand", "blueprint": "unsupported", "new": None}

        def expand(command: str) -> dict:
            params = {"profile_home": str(home), "command": command, "workspace": str(workspace), "enabled_toolsets": None}
            result = sidecar.result("commands.expand_prompt", params)
            assert validate(result, load_schema("commands.expand_prompt")) == []
            return result

        plan = expand("/plan add a dark mode")
        assert plan["name"] == "plan" and plan["message"].startswith("[/plan") and "add a dark mode" in plan["message"]
        assert str(workspace) in expand("/init")["message"]
        assert expand("/blueprint daily digest") == {"name": "blueprint", "message": None}
        assert expand("/etc/hosts looks wrong") == {"name": None, "message": None}
        assert expand("/") == {"name": None, "message": None}
    finally:
        sidecar.close()


def _agent_registry(monkeypatch, *defs) -> list:
    """A stand-in Agent registry and plugin host recording each ``pre_command`` it fires."""
    fired: list = []
    row = lambda name, **extra: SimpleNamespace(**{"name": name, "description": name, "category": "Tools & Skills", "aliases": (), "args_hint": "",
                                                   "subcommands": (), "cli_only": False, "gateway_only": False, **extra})
    registry = [row(name, **extra) for name, extra in defs]
    fake_module(monkeypatch, "hermes_cli.commands",
                COMMAND_REGISTRY=registry, RETIRED_COMMANDS={}, resolve_command=lambda name: next((c for c in registry if c.name == name), None))
    fake_module(monkeypatch, "hermes_cli.plugins",
                get_plugin_commands=dict, fire_pre_command_hook=lambda **hook: fired.append((hook["command"], hook["args_raw"])))
    return fired


@pytest.mark.parametrize("subcommands,runs", [(("mcp", "skills"), True), ((), False)])
def test_reload_is_runnable_only_where_the_agent_names_its_mcp_and_skills_modes(monkeypatch, subcommands, runs) -> None:
    """TAL-2820: v0.23.6's /reload carries the mcp and skills reloads; an older Agent's /reload is its CLI's .env reload."""
    from talaria_sidecar.methods import commands

    _agent_registry(monkeypatch, ("reload", {"subcommands": subcommands}))
    assert {row["name"]: row["exec"] for row in commands.list_commands()}["reload"] is runs


@pytest.mark.parametrize("typed,reload", [
    ("/reload mcp", "mcp"), ("/reload MCP now", "mcp"), ("/reload skills", "skills"),
    ("/reload-mcp", "mcp"), ("/reload_mcp now", "mcp"), ("/reload-skills", "skills"), ("/reload_skills", "skills"),
    ("/reload", None), ("/reload mcp always", None), ("/reload env", None), ("/reload skills now", None), ("/reload-mcp always", None),
])
def test_reload_modes_run_the_existing_reload_owners(monkeypatch, typed, reload) -> None:
    """TAL-2820: /reload mcp [now] and /reload skills run the reloads the saved hyphen names run. Any other mode, bare
    /reload and /reload mcp always (the Agent's confirmation policy) answer the usage and reload nothing."""
    from talaria_sidecar.methods import commands

    fired = _agent_registry(monkeypatch, ("reload", {"subcommands": ("mcp", "skills")}))
    ran: list = []
    monkeypatch.setattr(commands, "_reload_mcp", lambda: ran.append("mcp") or "mcp reloaded")
    monkeypatch.setattr(commands, "_reload_skills", lambda: ran.append("skills") or "skills reloaded")
    output = commands.execute_agent_command(typed)
    assert (output, ran) == ((f"{reload} reloaded", [reload]) if reload else ("Usage: /reload mcp [now] or /reload skills", []))
    assert len(fired) == (1 if reload else 0)


@pytest.mark.parametrize("managed,typed,applied", [
    (True, "/codex-runtime codex_app_server", False), (True, "/codex-runtime", True),
    (False, "/codex-runtime codex_app_server", True), (False, "/codex-runtime", True),
])
def test_a_managed_install_refuses_a_codex_runtime_switch_before_the_agent_applies_it(monkeypatch, managed, typed, applied) -> None:
    """TAL-3250: the Agent's managed config writer only prints its refusal, so a switch would report a runtime change
    (and migrate ~/.codex) while config.yaml kept the old value. Showing the current runtime stays allowed."""
    from talaria_sidecar.errors import RpcError
    from talaria_sidecar.methods import commands

    _agent_registry(monkeypatch)
    applies: list = []
    fake_module(monkeypatch, "hermes_cli.codex_runtime_switch", parse_args=lambda raw: (raw.strip() or None, []),
                apply=lambda config, value, persist_callback: applies.append(value) or SimpleNamespace(message=f"openai_runtime: auto → {value}"))
    fake_module(monkeypatch, "hermes_cli.config", load_config=dict, save_config=lambda config: None, is_managed=lambda: managed,
                format_managed_message=lambda action: f"Managed install: cannot {action}.")
    if applied:
        assert commands.execute_agent_command(typed).startswith("openai_runtime:")
    else:
        with pytest.raises(RpcError) as refused:
            commands.execute_agent_command(typed)
        assert (refused.value.data, str(refused.value)) == ({"condition": "codex_runtime_managed"}, "Managed install: cannot change the Codex runtime.")
    assert applies == ([typed.partition(" ")[2] or None] if applied else [])
