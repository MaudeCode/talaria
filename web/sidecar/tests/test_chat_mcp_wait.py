"""Turn-start MCP retries use registered tools while slow discovery stays in the background."""

from __future__ import annotations

import io
import json
import logging
import sys
import threading
import types
import uuid

import pytest

from conftest import EVENT_CEILING, fake_module
from test_chat_turn import Ctx, FakeAgent, _params, _patch
from talaria_sidecar.errors import RpcError
from talaria_sidecar.methods import Registry, chat, commands, profiles
from talaria_sidecar.rpc import RpcServer
from talaria_sidecar.runtime import agent_mcp, agent_mcp_name


@pytest.fixture
def discovery(monkeypatch, tmp_path):
    _patch(monkeypatch)
    monkeypatch.setattr(chat, "_DRAINING", threading.Event())
    home = tmp_path / "profiles" / "alpha"
    home.mkdir(parents=True)
    monkeypatch.setattr(chat, "refresh_profile_agents_mcp_tools", lambda home: None)
    # A settled profile's retry gives up at once instead of after the real two seconds: discovery below stays held, so a
    # turn that waits for it can only be one that must, and one that must not returns without a timer deciding.
    monkeypatch.setattr(chat, "_MCP_REDISCOVERY_WAIT", 0)
    # The Agent boundary only. Real Talaria discovery orchestration and chat.start run below.
    release = threading.Event()
    entered = threading.Event()
    calls = []
    def discover():
        calls.append(1)
        entered.set()
        release.wait()
        return ["mcp_stub_ping"]
    fake_module(monkeypatch, "hermes_constants", get_hermes_home=lambda: home)
    fake_module(monkeypatch, agent_mcp_name("discovery"), discover_mcp_tools=discover, get_mcp_status=lambda: [])
    try:
        yield home, release, entered, calls
    finally:
        release.set()
        with chat._MCP_DISCOVERY_LOCK:
            done = chat._MCP_DISCOVERIES.get(str(home.resolve()))
        if done is not None:
            assert done.wait(EVENT_CEILING)


class StopWhenParked(Ctx):
    """Stops the turn on its second poll inside the first-discovery wait. A wait that wrongly gave up would return after
    its first poll, so reaching the second proves the turn stayed parked, with no clock deciding."""

    def __init__(self):
        super().__init__()
        self.polls = 0
        self.agents_while_parked = None

    @property
    def cancelled(self):
        if sys._getframe(1).f_code is chat._discover_mcp_tools.__code__:
            self.polls += 1
            if self.polls == 2:
                self.agents_while_parked = len(FakeAgent.instances)
        return self.polls >= 2


def start(home, stream, session="s1", ctx=None):
    ctx = ctx or Ctx()
    result = {}
    returned = threading.Event()
    ctx.pending = threading.Event()
    ctx.cleared = threading.Event()
    original_emit = ctx.emit
    def emit(event, data=None):
        original_emit(event, data)
        if (data or {}).get("key") == "mcp_discovery_pending":
            if event == "notice":
                ctx.pending.set()
            elif event == "notice_clear":
                ctx.cleared.set()
    ctx.emit = emit
    def turn():
        result.update(chat.start(ctx, {**_params(stream, session), "profile_home": str(home)}))
        returned.set()
    worker = threading.Thread(target=turn)
    worker.start()
    return ctx, result, returned, worker


def test_cached_chat_starts_while_another_agents_mcp_refresh_is_blocked(monkeypatch, tmp_path):
    _patch(monkeypatch)
    monkeypatch.setattr(chat, "_discover_mcp_tools", lambda run: None)
    home = tmp_path / "profile"
    assert chat.start(Ctx(), {**_params("warm"), "profile_home": str(home)})["status"] == "completed"
    cached = FakeAgent.instances[0]
    slow = object()
    chat._AGENT_CACHE["slow"] = (slow, "sig", home)
    entered, release = threading.Event(), threading.Event()

    def refresh(agent, **kwargs):
        if agent is slow:
            entered.set()
            assert release.wait(EVENT_CEILING)

    fake_module(monkeypatch, agent_mcp_name("tool_snapshot"), refresh_agent_mcp_tools=refresh)
    reload_worker = threading.Thread(target=chat.refresh_profile_agents_mcp_tools, args=(home,))
    reload_worker.start()
    turn = None
    try:
        assert entered.wait(EVENT_CEILING)
        turn = start(home, "during-reload")
        assert turn[2].wait(EVENT_CEILING), "chat.start cache lookup blocked behind another agent's MCP refresh"
        assert turn[1]["status"] == "completed"
        assert FakeAgent.instances == [cached], "the concurrent turn must reuse its cached agent"
        assert not release.is_set()
    finally:
        release.set()
        reload_worker.join(EVENT_CEILING)
        if turn is not None:
            turn[3].join(EVENT_CEILING)
    assert not reload_worker.is_alive()


@pytest.mark.parametrize("change", ["keep", "replace", "remove"])
def test_failed_mcp_refresh_only_evicts_the_original_cached_agent(monkeypatch, tmp_path, change):
    home = tmp_path / "profile"
    failed, healthy, foreign, replacement = object(), object(), object(), object()
    original = (failed, "old", home)
    updated = (replacement, "new", home)
    chat._AGENT_CACHE.update({
        "failed": original,
        "healthy": (healthy, "sig", home),
        "foreign": (foreign, "sig", tmp_path / "other"),
    })
    entered, release = threading.Event(), threading.Event()
    refreshed, released = [], []

    def refresh(agent, **kwargs):
        assert kwargs == {"quiet_mode": True, "content_aware": True}
        refreshed.append(agent)
        if agent is failed:
            entered.set()
            assert release.wait(EVENT_CEILING)
            raise RuntimeError("refresh failed")

    fake_module(monkeypatch, agent_mcp_name("tool_snapshot"), refresh_agent_mcp_tools=refresh)
    monkeypatch.setattr(chat, "_release_agents_locked", lambda entries: released.extend(entries))
    worker = threading.Thread(target=chat.refresh_profile_agents_mcp_tools, args=(home,))
    worker.start()
    try:
        assert entered.wait(EVENT_CEILING)
        with chat._AGENT_CACHE_LOCK:
            if change == "replace":
                chat._AGENT_CACHE["failed"] = updated
            elif change == "remove":
                chat._AGENT_CACHE.pop("failed")
    finally:
        release.set()
        worker.join(EVENT_CEILING)
    assert not worker.is_alive()
    assert refreshed == [failed, healthy], "a failed refresh must not skip the next agent or cross profiles"
    if change == "replace":
        assert chat._AGENT_CACHE["failed"] is updated
    else:
        assert "failed" not in chat._AGENT_CACHE
    assert [(entry[0], entry[2]) for entry in released] == [(failed, home)]
    assert chat._AGENT_CACHE["healthy"][0] is healthy
    assert chat._AGENT_CACHE["foreign"][0] is foreign


def test_repeat_discovery_starts_turn_with_pending_notice(discovery):
    home, release, entered, calls = discovery
    # A completed catalog discovery warms this profile before its first chat.
    release.set()
    commands.discover_profile_mcp_tools()
    release.clear()
    entered.clear()
    ctx, result, returned, worker = start(home, "retry")
    try:
        assert entered.wait(EVENT_CEILING)
        assert returned.wait(EVENT_CEILING), "chat.start stayed blocked on a previously discovered profile"
        assert result["status"] == "completed"
        assert any(event == "notice" and data.get("key") == "mcp_discovery_pending" for event, data in ctx.frames)
        assert len(FakeAgent.instances) == 1
        assert ctx.cleared.is_set(), "a finished turn must not retain its pending notice"
        frames = list(ctx.frames)
        release.set()
        assert chat._MCP_DISCOVERIES[str(home.resolve())].wait(EVENT_CEILING)
        assert ctx.frames == frames, "background completion must not emit into a finished stream"
    finally:
        release.set()
        worker.join(EVENT_CEILING)


def test_fresh_home_waits_and_stop_releases_it(discovery):
    home, release, entered, calls = discovery
    ctx, result, returned, worker = start(home, "fresh", ctx=StopWhenParked())
    try:
        assert returned.wait(EVENT_CEILING), "Stop must release the first discovery wait"
        assert result["status"] == "cancelled", "first discovery must finish before the first Agent snapshots tools"
        assert ctx.agents_while_parked == 0
        assert not ctx.pending.is_set()
    finally:
        release.set()
        worker.join(EVENT_CEILING)


@pytest.mark.parametrize("outcome", ["empty", "error"])
def test_only_a_completed_discovery_warms_the_profile(discovery, monkeypatch, outcome):
    home, release, entered, calls = discovery
    def discover():
        if outcome == "error":
            raise RuntimeError("connection failed")
        return []
    monkeypatch.setattr(agent_mcp("discovery"), "discover_mcp_tools", discover)
    if outcome == "error":
        with pytest.raises(RuntimeError):
            commands.discover_profile_mcp_tools()
    else:
        assert commands.discover_profile_mcp_tools() == []
    assert commands.profile_mcp_tools_discovered(home) is (outcome == "empty")
    assert not commands.profile_mcp_tools_discovered(home.parent / "other-profile")


def test_concurrent_turns_share_retry_and_clear_notice_when_tools_arrive(discovery, monkeypatch):
    home, release, entered, calls = discovery
    release.set()
    commands.discover_profile_mcp_tools()
    release.clear()
    entered.clear()
    turn_release = threading.Event()
    refreshed = threading.Event()
    class RunningAgent(FakeAgent):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            self.block = turn_release
    monkeypatch.setattr(chat, "_agent_class", lambda: RunningAgent)
    def refresh(target):
        assert target == home
        with chat._AGENT_CACHE_LOCK:
            if len(chat._AGENT_CACHE) == 2:
                refreshed.set()
    monkeypatch.setattr(chat, "refresh_profile_agents_mcp_tools", refresh)
    turns = [start(home, "shared-" + str(i), "session-" + str(i)) for i in range(2)]
    try:
        assert entered.wait(EVENT_CEILING)
        # Both turns give up on the held retry without releasing discovery or the Agent.
        for ctx, result, returned, worker in turns:
            assert ctx.pending.wait(EVENT_CEILING)
            assert any(e == "notice" and d.get("key") == "mcp_discovery_pending" for e, d in ctx.frames)
        assert len(calls) == 2, "a completed catalog scan plus one shared chat retry"
        release.set()
        assert refreshed.wait(EVENT_CEILING)
        for ctx, result, returned, worker in turns:
            assert ctx.cleared.wait(EVENT_CEILING)
            assert any(e == "notice_clear" and d.get("key") == "mcp_discovery_pending" for e, d in ctx.frames)
    finally:
        release.set()
        turn_release.set()
        for ctx, result, returned, worker in turns:
            worker.join(EVENT_CEILING)
    assert all(result["status"] == "completed" for _, result, _, _ in turns)


@pytest.fixture
def profile_delete(discovery, monkeypatch):
    home, release, entered, calls = discovery
    # No Agent memory or review work in these discovery-only lifecycle cases.
    monkeypatch.setattr(chat, "_cancel_background_reviews", lambda *args: [])
    monkeypatch.setattr(chat, "_release_agents_locked", lambda *args: [])
    deleted = []
    monkeypatch.setattr(profiles, "delete_profile", lambda base, name: deleted.append(name))
    registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    profiles.register(registry)
    def delete():
        return registry.methods["profiles.delete"](Ctx(), {"base_home": str(home.parent.parent), "name": home.name})
    return delete, deleted


def test_profile_deletion_refuses_until_background_discovery_finishes(discovery, profile_delete, monkeypatch):
    home, release, entered, calls = discovery
    delete, deleted = profile_delete
    release.set()
    commands.discover_profile_mcp_tools()
    release.clear()
    ctx, result, returned, worker = start(home, "delete-pending")
    try:
        assert returned.wait(EVENT_CEILING)
        monkeypatch.setattr(chat, "_PROFILE_RELEASE_TIMEOUT", 0.02)
        with pytest.raises(RpcError, match="MCP|discovery"):
            delete()
        assert deleted == [], "profile home was removed while discovery could still publish"
        assert commands.profile_mcp_tools_discovered(home), "refused deletion must preserve the live profile baseline"
        release.set()
        monkeypatch.setattr(chat, "_PROFILE_RELEASE_TIMEOUT", EVENT_CEILING)
        assert delete() == {"ok": True}
        assert deleted == ["alpha"]
    finally:
        release.set()
        worker.join(EVENT_CEILING)


def test_profile_deletion_forgets_readiness_for_recreated_home(discovery, profile_delete):
    home, release, entered, calls = discovery
    delete, deleted = profile_delete
    release.set()
    commands.discover_profile_mcp_tools()
    assert commands.profile_mcp_tools_discovered(home)
    assert delete() == {"ok": True}
    assert not commands.profile_mcp_tools_discovered(home), "recreated profile inherited deleted profile's readiness"
    release.clear()
    ctx, result, returned, worker = start(home, "recreated", ctx=StopWhenParked())
    try:
        assert returned.wait(EVENT_CEILING)
        assert result["status"] == "cancelled", "recreated profile skipped its first tool snapshot"
        assert ctx.agents_while_parked == 0
    finally:
        release.set()
        worker.join(EVENT_CEILING)


def test_shutdown_joins_background_discovery_after_turn_finishes(discovery, monkeypatch):
    home, release, entered, calls = discovery
    monkeypatch.setattr(chat, "_cancel_background_reviews", lambda *args: [])
    monkeypatch.setattr(chat, "_release_agents_locked", lambda *args: [])
    release.set()
    commands.discover_profile_mcp_tools()
    release.clear()
    ctx, result, returned, worker = start(home, "shutdown-pending")
    joined = []
    shutdown = threading.Thread(target=chat.drain_agents, kwargs={"timeout": EVENT_CEILING})
    try:
        assert returned.wait(EVENT_CEILING)
        # The turn ended with its discovery still held. Discovery finishes only once shutdown joins its worker.
        discovering = next(work for work in chat._RELEASES if getattr(work, "name", "").startswith("chat-mcp-"))
        join = discovering.join

        def join_then_finish(timeout=None):
            joined.append(discovering.is_alive())
            release.set()
            return join(timeout)

        discovering.join = join_then_finish
        shutdown.start()
        shutdown.join(EVENT_CEILING * 2)
        assert not shutdown.is_alive()
        assert joined == [True], "shutdown abandoned an active discovery worker"
        assert not discovering.is_alive()
    finally:
        release.set()
        worker.join(EVENT_CEILING)
        if shutdown.ident is not None:
            shutdown.join(EVENT_CEILING)


def test_profile_delete_fences_new_discovery_until_home_is_removed(discovery, profile_delete, monkeypatch):
    home, release, entered, calls = discovery
    delete, deleted = profile_delete
    release.set()
    commands.discover_profile_mcp_tools()
    def remove(base, name):
        with pytest.raises(RpcError, match="profile|Profile"):
            chat.start(Ctx(), {**_params("during-delete"), "profile_home": str(home)})
    monkeypatch.setattr(profiles, "delete_profile", remove)
    assert delete() == {"ok": True}


def test_fast_turn_refreshes_tools_when_discovery_finishes_during_agent_build(discovery, monkeypatch):
    home, release, entered, calls = discovery
    release.set()
    commands.discover_profile_mcp_tools()
    release.clear()

    class BuildingAgent(FakeAgent):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            self.tools = ["old-tool"]
            # Discovery's first cache refresh runs after this snapshot, before the Agent enters the cache.
            release.set()
            assert chat._MCP_DISCOVERIES[str(home.resolve())].wait(EVENT_CEILING)

    def refresh(target):
        with chat._AGENT_CACHE_LOCK:
            for agent, _, cached_home in chat._AGENT_CACHE.values():
                if cached_home == target:
                    agent.tools = ["old-tool", "connected-tool"]

    monkeypatch.setattr(chat, "_agent_class", lambda: BuildingAgent)
    monkeypatch.setattr(chat, "refresh_profile_agents_mcp_tools", refresh)
    result = chat.start(Ctx(), {**_params("fast-build"), "profile_home": str(home)})
    assert result["status"] == "completed"
    assert chat._AGENT_CACHE["s1"][0].tools == ["old-tool", "connected-tool"], "fast completed turn cached an Agent without the newly connected tools"


@pytest.fixture
def settled(discovery, monkeypatch, caplog):
    """Discovery finishes at once; each ``turn()`` runs a real ``chat.start`` and returns its ``mcp_discovery`` span outcome."""
    home, release, entered, calls = discovery
    release.set()
    # Released discovery finishes at once, so the retry ends on its completion; the wait is only a ceiling here.
    monkeypatch.setattr(chat, "_MCP_REDISCOVERY_WAIT", EVENT_CEILING)
    rows = [{"name": "notes", "status": "connected", "connected": True}]
    refreshed = []
    outputs = []
    monkeypatch.setattr(agent_mcp("discovery"), "get_mcp_status", lambda: rows)
    monkeypatch.setattr(chat, "refresh_profile_agents_mcp_tools", refreshed.append)
    caplog.set_level(logging.INFO)

    def turn():
        caplog.clear()
        outputs.append(io.BytesIO())
        server = RpcServer({"chat.start": chat.start}, stdout=outputs[-1])
        request = {"jsonrpc": "2.0", "id": len(outputs), "method": "chat.start", "trace_id": str(uuid.uuid4()),
                   "params": {**_params(f"turn-{len(outputs)}"), "profile_home": str(home)}}
        server._dispatch(request, server._register(request))
        records = [json.loads(r.message) for r in caplog.records if r.message.startswith('{"event":"chat_start_timing"')]
        return records[-1]["spans"]["mcp_discovery"]["outcome"]

    return types.SimpleNamespace(home=home, release=release, calls=calls, rows=rows, refreshed=refreshed, outputs=outputs, turn=turn)


@pytest.mark.parametrize("tools, first", [(["mcp_stub_ping"], "ok"), ([], "noop")])
def test_later_turn_reuses_a_completed_discovery(settled, monkeypatch, tools, first):
    def discover():
        settled.calls.append(1)
        settled.release.wait()
        return tools

    monkeypatch.setattr(agent_mcp("discovery"), "discover_mcp_tools", discover)
    assert settled.turn() == first
    assert len(settled.calls) == 1
    assert settled.refreshed == [settled.home]

    started = []

    class RecordingThread(threading.Thread):
        def start(self):
            started.append(self.name)
            super().start()

    monkeypatch.setattr(threading, "Thread", RecordingThread)
    # A repeat discovery would find discovery held here and surface the turn's pending notice.
    settled.release.clear()
    assert settled.turn() == "cache_hit"
    assert len(settled.calls) == 1, "an unchanged profile ran discovery again"
    assert settled.refreshed == [settled.home], "no discovery ran, so cached agents keep their tool list"
    assert not [name for name in started if name.startswith("chat-mcp-")]
    assert b"mcp_discovery_pending" not in settled.outputs[-1].getvalue()


def test_config_change_between_turns_runs_discovery_again(settled):
    config = settled.home / "config.yaml"
    config.write_text("mcp_servers: {}\n")
    assert settled.turn() == "ok"
    config.write_text("mcp_servers: {notes: {command: notes}}\n")
    assert settled.turn() == "ok"
    assert len(settled.calls) == 2
    assert settled.refreshed == [settled.home, settled.home]
    assert settled.turn() == "cache_hit"
    assert len(settled.calls) == 2


def test_config_edited_during_discovery_runs_it_again_next_turn(settled, monkeypatch):
    config = settled.home / "config.yaml"
    config.write_text("mcp_servers: {}\n")
    discover = agent_mcp("discovery")

    def edit_while_connecting():
        settled.calls.append(1)
        if len(settled.calls) == 1:
            config.write_text("mcp_servers: {notes: {command: notes}}\n")
        return ["mcp_stub_ping"]

    monkeypatch.setattr(discover, "discover_mcp_tools", edit_while_connecting)
    assert settled.turn() == "ok"
    assert settled.turn() == "ok", "the first discovery may have read the config before this edit"
    assert settled.turn() == "cache_hit"


def test_failed_discovery_is_retried_next_turn(settled, monkeypatch):
    discover = agent_mcp("discovery")
    outcomes = iter([RuntimeError("connection failed"), ["mcp_stub_ping"]])

    def flaky():
        settled.calls.append(1)
        outcome = next(outcomes)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    monkeypatch.setattr(discover, "discover_mcp_tools", flaky)
    assert settled.turn() == "error"
    assert settled.turn() == "ok"
    assert len(settled.calls) == 2


def test_server_disconnect_and_recovery_each_run_discovery_once(settled):
    assert settled.turn() == "ok"
    settled.rows[0].update(status="configured", connected=False)
    assert settled.turn() == "ok", "discovery signals a reconnect to a server between sessions"
    assert settled.turn() == "cache_hit", "the server's own reconnect loop owns the outage from here"
    settled.rows[0].update(status="connected", connected=True)
    assert settled.turn() == "ok", "cached agents need the tools a recovered server registered"
    assert settled.turn() == "cache_hit"
    assert len(settled.calls) == 3
    assert len(settled.refreshed) == 3


@pytest.mark.parametrize("state", ["failed", "unreadable"])
def test_failed_or_unknown_server_state_keeps_retrying_each_turn(settled, monkeypatch, state):
    if state == "failed":
        # discover_mcp_tools reports a per-server connect failure only through this status, and retries it only when called.
        settled.rows[0].update(status="failed", connected=False)
    else:
        def unreadable():
            raise RuntimeError("status unavailable")
        monkeypatch.setattr(agent_mcp("discovery"), "get_mcp_status", unreadable)
    assert settled.turn() == "ok"
    assert settled.turn() == "ok"
    assert len(settled.calls) == 2


def test_reload_mcp_forces_discovery_when_the_config_is_unchanged(settled, monkeypatch):
    assert settled.turn() == "ok"
    fake_module(monkeypatch, "agent.secret_scope", is_multiplex_active=lambda: False)
    store = types.SimpleNamespace(lock=threading.Lock(), tool_server_names={}, servers={})
    # Several roles share one Agent module (client and scope are both tools.mcp.models), so merge their stand-ins.
    fakes: dict[str, dict] = {}
    for role, attrs in (("client", {"get_runtime_store": lambda: store, "_server_visible_in_scope": lambda key, scope: True}),
                        ("tool_snapshot", {"reprobe_tool_availability": lambda: None}),
                        ("lifecycle", {"shutdown_mcp_servers": lambda scope=None: None}),
                        ("scope", {"_key_name": lambda key: key})):
        fakes.setdefault(agent_mcp_name(role), {}).update(attrs)
    for name, attrs in fakes.items():
        fake_module(monkeypatch, name, **attrs)
    fake_module(monkeypatch, "tools.registry", registry=None)
    for name, value in (("retry_mcp_connections_now", lambda: None), ("mcp_servers_not_connected", lambda: []),
                        ("reconcile_mcp_servers_with_config", lambda: {"removed": [], "added": [], "pending": []})):
        monkeypatch.setattr(agent_mcp("discovery"), name, value, raising=False)
    commands._reload_mcp()
    assert len(settled.calls) == 2
    assert settled.refreshed == [settled.home, settled.home]
