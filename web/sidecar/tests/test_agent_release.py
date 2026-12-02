"""TAL-527: every way a cached agent leaves the cache ends its memory session with the transcript and releases its
LLM clients, under the owning profile's home; shutdown drains the cache. A turn still holding its agent defers the
release until the turn ends."""

from __future__ import annotations

import contextlib
import json
import os
import sys
import threading
import time
import types
from unittest.mock import Mock

import pytest

from talaria_sidecar.errors import InvalidParams, RpcError
from talaria_sidecar.methods import Registry, chat, profiles
from talaria_sidecar.methods import runtime as runtime_methods
from talaria_sidecar.runtime import agent_mcp_name
from test_chat_turn import Ctx, FakeAgent, _params, _patch

EVENTS: list[tuple] = []
_HOME = threading.local()


class MemoryAgent(FakeAgent):
    """The Agent's session-end surface: a turn republishes ``_session_messages``, ``shutdown_memory_provider(messages)``
    hands them to the memory provider's ``on_session_end``, and ``release_clients`` closes the LLM clients."""

    def run_conversation(self, **kwargs):
        result = super().run_conversation(**kwargs)
        self._session_messages = [{"role": "user", "content": kwargs["user_message"]}, *result["messages"]]
        return result

    def shutdown_memory_provider(self, messages=None):
        EVENTS.append(("on_session_end", self.kwargs["session_id"], messages, getattr(_HOME, "home", None)))

    def release_clients(self):
        EVENTS.append(("release_clients", self.kwargs["session_id"]))


TRANSCRIPT = [{"role": "user", "content": "hi"}, {"role": "assistant", "content": "ok"}]


def _setup(monkeypatch):
    _patch(monkeypatch)
    EVENTS.clear()
    # Shutdown closes admission for the rest of the process; each test gets a fresh gate.
    monkeypatch.setattr(chat, "_DRAINING", threading.Event(), raising=False)
    monkeypatch.setattr(chat, "_agent_class", lambda: MemoryAgent)

    @contextlib.contextmanager
    def scoped(home):
        _HOME.home = str(home)
        try:
            yield home
        finally:
            _HOME.home = None

    monkeypatch.setattr(chat, "scoped_home", scoped)


def _reviews(monkeypatch) -> None:
    """TAL-897: the Agent's background-review canceller, recording which session's agent it reached and why."""
    module = types.ModuleType("agent.background_review")
    module.cancel_background_review_for_live_turn = lambda agent, *, message, tool_reason: EVENTS.append(("cancel_review", agent.kwargs["session_id"], message))
    # The Agent admits a run token only while no unfinished review holds the slot.
    module.prepare_background_review_run = lambda agent: None if (r := getattr(agent, "_background_review_run", None)) is not None and not r.request_done.is_set() else object()
    monkeypatch.setitem(sys.modules, "agent", types.ModuleType("agent"))
    monkeypatch.setitem(sys.modules, "agent.background_review", module)


def _cancels(count: int = 0) -> list[tuple]:
    """The review cancels so far, once ``count`` arrived (an eviction's cancels run on their own threads)."""
    deadline = time.monotonic() + 2
    while len(cancels := [e for e in EVENTS if e[0] == "cancel_review"]) < count and time.monotonic() < deadline:
        time.sleep(0.01)
    return cancels


def _ended(session_id: str, timeout: float = 2.0) -> list[tuple]:
    """The session's release events once both arrive (releases run on daemon threads)."""
    deadline = time.monotonic() + timeout
    while True:
        events = [e for e in EVENTS if e[1] == session_id]
        if len(events) >= 2 or time.monotonic() > deadline:
            return events
        time.sleep(0.01)


def _released(session_id: str) -> list[tuple]:
    return [("on_session_end", session_id, TRANSCRIPT, "/tmp/unused"), ("release_clients", session_id)]


def _record_releases(monkeypatch) -> list[threading.Thread]:
    """Every release thread chat starts, in order. The cache decides a release synchronously, so an empty list right
    after an eviction proves it deferred the release."""
    started: list[threading.Thread] = []
    release = chat._release_agent

    def record(agent, home):
        started.append(release(agent, home))
        return started[-1]

    monkeypatch.setattr(chat, "_release_agent", record)
    return started


def test_lru_eviction_ends_the_memory_session_and_releases_clients(monkeypatch) -> None:
    _setup(monkeypatch)
    monkeypatch.setattr(chat, "_AGENT_CACHE_MAX", 2)
    for sid in ("lru-1", "lru-2", "lru-3"):
        assert chat.start(Ctx(), _params(f"st-{sid}", sid))["status"] == "completed"
    assert _ended("lru-1") == _released("lru-1")
    assert [e for e in EVENTS if e[1] != "lru-1"] == []


def test_the_cache_trims_least_recent_idle_agents_to_its_transcript_byte_budget(monkeypatch) -> None:
    """TAL-1746: the count limit alone lets 32 long transcripts stay resident; the byte budget evicts idle agents
    oldest first and never the agent a running turn holds, even when it is the oldest entry."""
    _setup(monkeypatch)
    gate, started = threading.Event(), threading.Event()

    class LongSessionAgent(MemoryAgent):
        """A resumed long session: its transcript is resident before this turn ends."""

        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            self._session_messages = [{"role": "user", "content": "x" * 4000}]

        def run_conversation(self, **kwargs):
            started.set()
            gate.wait(5)
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: LongSessionAgent)
    live = threading.Thread(target=chat.start, args=(Ctx(), _params("st-long", "long")))
    live.start()
    try:
        assert started.wait(5)
        monkeypatch.setattr(chat, "_agent_class", lambda: MemoryAgent)
        assert chat.start(Ctx(), _params("st-old", "old"))["status"] == "completed"
        long_bytes = len(json.dumps(chat._AGENT_CACHE["long"][0]._session_messages))
        transcript = len(json.dumps(TRANSCRIPT))
        # Room for the running session and one short transcript: the next idle transcript trims the oldest idle agent.
        monkeypatch.setattr(chat, "_AGENT_CACHE_MAX_BYTES", long_bytes + transcript + transcript // 2, raising=False)
        assert chat.start(Ctx(), _params("st-new", "new"))["status"] == "completed"
        assert _ended("old") == _released("old")
        assert list(chat._AGENT_CACHE) == ["long", "new"]
        assert [e for e in EVENTS if e[1] != "old"] == []
    finally:
        gate.set()
        live.join(5)


def test_a_turn_that_grows_a_cached_transcript_past_the_budget_trims_idle_agents_when_it_ends(monkeypatch) -> None:
    """Cache hits insert nothing, so the budget is rechecked once a turn gives back its grown agent."""
    _setup(monkeypatch)
    grown = [{"role": "user", "content": "grow"}, {"role": "assistant", "content": "ok"}, {"role": "user", "content": "x" * 4000}]

    class GrowingAgent(MemoryAgent):
        def run_conversation(self, **kwargs):
            result = super().run_conversation(**kwargs)
            if kwargs["user_message"] == "grow":
                self._session_messages.append(grown[-1])
            return result

    monkeypatch.setattr(chat, "_agent_class", lambda: GrowingAgent)
    # Room for the grown transcript alone, not beside another session's.
    monkeypatch.setattr(chat, "_AGENT_CACHE_MAX_BYTES", len(json.dumps(grown)) + len(json.dumps(TRANSCRIPT)) // 2, raising=False)
    for sid in ("grows", "idle"):
        assert chat.start(Ctx(), _params(f"st-{sid}", sid))["status"] == "completed"
    assert chat.start(Ctx(), {**_params("st-grow", "grows"), "user_message": "grow"})["status"] == "completed"
    assert len(GrowingAgent.instances) == 2
    assert _ended("idle") == _released("idle")
    assert list(chat._AGENT_CACHE) == ["grows"]


def test_a_model_switch_releases_the_replaced_agent(monkeypatch) -> None:
    _setup(monkeypatch)
    assert chat.start(Ctx(), _params("st-a", "switch"))["status"] == "completed"
    assert chat.start(Ctx(), {**_params("st-b", "switch"), "model": "other"})["status"] == "completed"
    assert len(MemoryAgent.instances) == 2
    assert _ended("switch") == _released("switch")


def test_evict_agent_and_runtime_env_release_their_agents(monkeypatch) -> None:
    from talaria_sidecar import home

    _setup(monkeypatch)
    releases = _record_releases(monkeypatch)
    registry = _registry()
    chat.register(registry)
    runtime_methods.register(registry)
    assert chat.start(Ctx(), _params("st-e", "evicted"))["status"] == "completed"
    assert registry.methods["chat.evict_agent"](Ctx(), {"session_id": "evicted"}) == {"evicted": True}
    assert len(releases) == 1
    releases[0].join(5)
    assert EVENTS == _released("evicted")
    assert chat.start(Ctx(), _params("st-env", "env"))["status"] == "completed"
    for invalid in ({"set": {"bad name": "x"}}, {"unset": "OPENAI_API_KEY"}):
        with pytest.raises(InvalidParams):
            registry.methods["runtime.env"](Ctx(), invalid)
    assert len(releases) == 1  # a refused edit keeps the cached agent
    # A credential change must not leave a cached agent bound to the old value.
    monkeypatch.setattr(home, "_LAUNCH_ENV", None)
    monkeypatch.setenv("TALARIA_TEST_KEY", "sk-old")
    monkeypatch.setenv("HERMES_DISABLE_LAZY_INSTALLS", "1")
    assert registry.methods["runtime.env"](Ctx(), {"set": {"TALARIA_TEST_KEY": "sk-synthetic"}}) == {"ok": True}
    assert os.environ["TALARIA_TEST_KEY"] == "sk-synthetic"
    assert len(releases) == 2
    releases[1].join(5)
    assert EVENTS == [*_released("evicted"), *_released("env")]


@pytest.mark.parametrize("fail_refresh", [False, True])
def test_mcp_refresh_retains_the_whole_snapshot_across_eviction(monkeypatch, tmp_path, fail_refresh) -> None:
    _setup(monkeypatch)
    agents = [MemoryAgent(session_id=sid) for sid in ("refresh-first", "refresh-next")]
    for agent in agents:
        chat._AGENT_CACHE[agent.kwargs["session_id"]] = (agent, "sig", tmp_path)
    entered, release = threading.Event(), threading.Event()
    attempted, refreshed = [], []
    original_release = chat._release_agent

    def release_agent(agent, home):
        attempted.append(agent)
        return original_release(agent, home)

    def refresh(agent, **kwargs):
        refreshed.append(agent)
        if agent is agents[0]:
            entered.set()
            assert release.wait(5)
            if fail_refresh:
                raise RuntimeError("refresh failed")

    monkeypatch.setattr(chat, "_release_agent", release_agent)
    monkeypatch.setitem(sys.modules, agent_mcp_name("tool_snapshot"), types.SimpleNamespace(refresh_agent_mcp_tools=refresh))
    worker = threading.Thread(target=chat.refresh_profile_agents_mcp_tools, args=(tmp_path,))
    worker.start()
    try:
        assert entered.wait(1)
        assert chat.evict_all_agents() == 2
        assert attempted == [], "eviction released an agent still held by the MCP refresh snapshot"
    finally:
        release.set()
        worker.join(5)
        for agent in agents:
            assert len(_ended(agent.kwargs["session_id"])) == 2
    assert not worker.is_alive()
    assert refreshed == agents
    assert attempted == agents
    assert not chat._holding_home(str(tmp_path.resolve()))


def test_profile_deletion_refuses_while_a_cached_agent_is_refreshing(monkeypatch, tmp_path) -> None:
    _setup(monkeypatch)
    agent = MemoryAgent(session_id="refresh-delete")
    chat._AGENT_CACHE["refresh-delete"] = (agent, "sig", tmp_path)
    entered, release = threading.Event(), threading.Event()
    released, deleted = [], []

    def refresh(agent, **kwargs):
        entered.set()
        assert release.wait(5)

    def release_agent(agent, home):
        released.append(agent)
        return Mock(name="release", failed=False, is_alive=lambda: False, join=lambda timeout: None)

    monkeypatch.setitem(sys.modules, agent_mcp_name("tool_snapshot"), types.SimpleNamespace(refresh_agent_mcp_tools=refresh))
    monkeypatch.setattr(chat, "_release_agent", release_agent)
    monkeypatch.setattr(chat, "_cancel_background_reviews", lambda *args: [])
    monkeypatch.setattr(chat, "_PROFILE_RELEASE_TIMEOUT", 0)
    monkeypatch.setattr(chat, "release_home", lambda home: None)
    worker = threading.Thread(target=chat.refresh_profile_agents_mcp_tools, args=(tmp_path,))
    worker.start()
    try:
        assert entered.wait(1)
        with pytest.raises(RpcError, match="still"):
            with chat.release_profile_agents(tmp_path):
                deleted.append(tmp_path)
        assert deleted == []
        assert released == []
    finally:
        release.set()
        worker.join(5)
    assert not worker.is_alive()
    assert released == [agent]
    with chat.release_profile_agents(tmp_path):
        deleted.append(tmp_path)
    assert deleted == [tmp_path]


def test_an_agent_dropped_during_its_turn_is_released_when_the_turn_ends(monkeypatch) -> None:
    _setup(monkeypatch)
    gate = threading.Event()
    started = threading.Event()

    class BlockingAgent(MemoryAgent):
        def run_conversation(self, **kwargs):
            started.set()
            gate.wait(5)
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: BlockingAgent)
    releases = _record_releases(monkeypatch)
    worker = threading.Thread(target=chat.start, args=(Ctx(), _params("st-live", "live")))
    worker.start()
    assert started.wait(5)
    assert chat.evict_all_agents() == 1
    assert releases == []  # the running turn still owns its memory provider and clients
    gate.set()
    worker.join(5)
    assert len(releases) == 1
    releases[0].join(5)
    assert EVENTS == _released("live")


def _registry():
    return Registry(runtime=types.SimpleNamespace(retire=lambda: None))


class _Server:
    exit_code = None

    def request_shutdown(self, exit_code=0):
        self.exit_code = exit_code


def test_runtime_shutdown_releases_every_cached_agent_before_exiting(monkeypatch) -> None:
    _setup(monkeypatch)
    for sid in ("down-1", "down-2"):
        assert chat.start(Ctx(), _params(f"st-{sid}", sid))["status"] == "completed"
    registry = _registry()
    runtime_methods.register(registry)
    ctx = Ctx()
    ctx.server = _Server()
    assert registry.methods["runtime.shutdown"](ctx, {}) == {"ok": True}
    # The drain waited for the releases: they are complete by the time the shutdown reply goes out.
    assert sorted(EVENTS, key=lambda e: (e[1], e[0])) == [*_released("down-1"), *_released("down-2")]
    assert ctx.server.exit_code == 0
    assert chat._AGENT_CACHE == {}


def test_shutdown_stops_a_running_turn_and_waits_for_its_release(monkeypatch) -> None:
    _setup(monkeypatch)
    started = threading.Event()

    class RunningAgent(MemoryAgent):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            self.block = threading.Event()  # released only by ``interrupt``

        def run_conversation(self, **kwargs):
            started.set()
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: RunningAgent)
    result: dict = {}
    worker = threading.Thread(target=lambda: result.update(chat.start(Ctx(), _params("st-run", "running"))))
    worker.start()
    assert started.wait(5)
    registry = _registry()
    runtime_methods.register(registry)
    ctx = Ctx()
    ctx.server = _Server()
    assert registry.methods["runtime.shutdown"](ctx, {}) == {"ok": True}
    # The drain stopped the turn and waited for the turn's own release before the process may exit.
    assert EVENTS == _released("running")
    worker.join(5)
    assert result["status"] == "cancelled"


def test_no_turn_is_admitted_once_shutdown_has_drained(monkeypatch) -> None:
    _setup(monkeypatch)
    registry = _registry()
    runtime_methods.register(registry)
    ctx = Ctx()
    ctx.server = _Server()
    assert registry.methods["runtime.shutdown"](ctx, {}) == {"ok": True}
    # A call dispatched before stdin closed, or one admitted during the drain, reaches ``start`` after the snapshot.
    with pytest.raises(RpcError) as refused:
        chat.start(Ctx(), _params("st-late", "late"))
    assert refused.value.data.get("condition") == "sidecar_unavailable"
    assert MemoryAgent.instances == [] and chat._AGENT_CACHE == {}


def test_profile_deletion_releases_that_profiles_agents_before_removing_its_home(monkeypatch, tmp_path) -> None:
    _setup(monkeypatch)
    alpha, beta = tmp_path / "profiles" / "alpha", tmp_path / "profiles" / "beta"
    for sid, home in (("alpha-chat", alpha), ("beta-chat", beta)):
        assert chat.start(Ctx(), {**_params(f"st-{sid}", sid), "profile_home": str(home)})["status"] == "completed"
    seen: dict = {}
    monkeypatch.setattr(profiles, "delete_profile", lambda base_home, name: seen.update(name=name, events=list(EVENTS)))
    registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))  # type: ignore[arg-type]
    profiles.register(registry)
    assert registry.methods["profiles.delete"](Ctx(), {"base_home": str(tmp_path), "name": "alpha"}) == {"ok": True}
    # The release finished, under the profile's own home, before the home was removed; other profiles keep theirs.
    assert seen == {"name": "alpha", "events": [("on_session_end", "alpha-chat", TRANSCRIPT, str(alpha)), ("release_clients", "alpha-chat")]}
    assert list(chat._AGENT_CACHE) == ["beta-chat"]


def test_profile_deletion_cancels_that_profiles_background_reviews_before_removing_its_home(monkeypatch, tmp_path) -> None:
    _setup(monkeypatch)
    _reviews(monkeypatch)
    alpha, beta = tmp_path / "profiles" / "alpha", tmp_path / "profiles" / "beta"
    for sid, home in (("alpha-chat", alpha), ("beta-chat", beta)):
        assert chat.start(Ctx(), {**_params(f"st-{sid}", sid), "profile_home": str(home)})["status"] == "completed"
    seen: dict = {}
    monkeypatch.setattr(profiles, "delete_profile", lambda base_home, name: seen.update(cancels=_cancels()))
    registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))  # type: ignore[arg-type]
    profiles.register(registry)
    assert registry.methods["profiles.delete"](Ctx(), {"base_home": str(tmp_path), "name": "alpha"}) == {"ok": True}
    assert seen == {"cancels": [("cancel_review", "alpha-chat", "profile deleted")]}


def test_profile_deletion_waits_for_a_cancelled_review_to_settle(monkeypatch, tmp_path) -> None:
    """A review past the Agent's bounded cancel wait may still save memory: the home stays until it acknowledges."""
    _setup(monkeypatch)
    _reviews(monkeypatch)
    monkeypatch.setattr(chat, "_PROFILE_RELEASE_TIMEOUT", 0.5)
    alpha = tmp_path / "profiles" / "alpha"
    assert chat.start(Ctx(), {**_params("st-slow", "slow"), "profile_home": str(alpha)})["status"] == "completed"
    review = types.SimpleNamespace(cancel_requested=threading.Event(), request_done=threading.Event())
    review.cancel_requested.set()
    MemoryAgent.instances[-1]._background_review_run = review
    deleted: list = []
    monkeypatch.setattr(profiles, "delete_profile", lambda base_home, name: deleted.append(name))
    registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))  # type: ignore[arg-type]
    profiles.register(registry)
    for _attempt in range(2):  # a retry keeps waiting for the cancel the first attempt started
        with pytest.raises(RpcError, match="still saving memory"):
            registry.methods["profiles.delete"](Ctx(), {"base_home": str(tmp_path), "name": "alpha"})
    assert deleted == []
    review.request_done.set()
    assert registry.methods["profiles.delete"](Ctx(), {"base_home": str(tmp_path), "name": "alpha"}) == {"ok": True}
    assert deleted == ["alpha"]


def test_profile_deletion_refuses_once_when_a_review_cancel_fails(monkeypatch, tmp_path) -> None:
    _setup(monkeypatch)
    _reviews(monkeypatch)

    def fail(agent, *, message, tool_reason):
        raise RuntimeError("cancel failed")

    monkeypatch.setattr(sys.modules["agent.background_review"], "cancel_background_review_for_live_turn", fail)
    assert chat.start(Ctx(), {**_params("st-fail", "fail"), "profile_home": str(tmp_path / "profiles" / "alpha")})["status"] == "completed"
    deleted: list = []
    monkeypatch.setattr(profiles, "delete_profile", lambda base_home, name: deleted.append(name))
    registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))  # type: ignore[arg-type]
    profiles.register(registry)
    with pytest.raises(RpcError, match="could not be saved"):
        registry.methods["profiles.delete"](Ctx(), {"base_home": str(tmp_path), "name": "alpha"})
    assert deleted == []
    assert registry.methods["profiles.delete"](Ctx(), {"base_home": str(tmp_path), "name": "alpha"}) == {"ok": True}


def test_concurrent_cancels_of_one_agent_both_settle(monkeypatch) -> None:
    """Two teardowns (say a clear overlapping shutdown) cancel one agent: neither may cancel the other's held slot."""
    _setup(monkeypatch)
    _reviews(monkeypatch)
    module = sys.modules["agent.background_review"]
    installed, contended, hold = threading.Event(), threading.Event(), threading.Event()
    cancels = []

    def cancel(agent, *, message, tool_reason):
        cancels.append(message)
        if len(cancels) > 1:
            contended.set()  # the second teardown reached the slot while the first still claims it
        if (run := getattr(agent, "_background_review_run", None)) is not None:
            run.cancel_requested.set()

    def prepare(agent):
        if (run := getattr(agent, "_background_review_run", None)) is not None and not run.request_done.is_set():
            return None
        run = agent._background_review_run = types.SimpleNamespace(cancel_requested=threading.Event(), request_done=threading.Event())
        installed.set()
        assert hold.wait(10)  # installed, not yet returned to the claimant
        return run

    class ObservedLock:
        """The per-agent cancel lock, reporting a second teardown that waits for it."""

        def __init__(self):
            self._lock = threading.Lock()

        def __enter__(self):
            if not self._lock.acquire(blocking=False):
                contended.set()
                self._lock.acquire()
            return self

        def __exit__(self, *exc):
            self._lock.release()

    monkeypatch.setattr(module, "cancel_background_review_for_live_turn", cancel)
    monkeypatch.setattr(module, "prepare_background_review_run", prepare)
    agent = types.SimpleNamespace(_talaria_review_cancel_lock=ObservedLock())
    threads = chat._cancel_background_reviews([(agent, "/tmp/unused")], "first")
    assert installed.wait(10)
    threads += chat._cancel_background_reviews([(agent, "/tmp/unused")], "second")
    assert contended.wait(10)
    hold.set()
    for thread in threads:
        thread.join(3)
    assert [thread.is_alive() for thread in threads] == [False, False]
    assert not any(thread.failed for thread in threads)


def test_shutdown_closes_turn_admission_before_cancelling_reviews(monkeypatch) -> None:
    """A turn admitted after the review owners were collected would fork a review nobody cancels."""
    _setup(monkeypatch)
    assert chat.start(Ctx(), _params("st-adm", "admission"))["status"] == "completed"
    seen: list = []
    cancel = chat._cancel_background_reviews
    monkeypatch.setattr(chat, "_cancel_background_reviews", lambda agents, message: seen.append(chat._DRAINING.is_set()) or cancel(agents, message))
    chat.drain_agents(timeout=1)
    assert seen == [True]


def test_clearing_a_session_mid_turn_stops_its_agent_forking_a_review(monkeypatch) -> None:
    """The server clears a session without stopping its turn; the Agent would fork that turn's review as it returns."""
    _setup(monkeypatch)
    _reviews(monkeypatch)
    gate = threading.Event()
    started = threading.Event()

    class BlockingAgent(MemoryAgent):
        def run_conversation(self, **kwargs):
            started.set()
            gate.wait(5)
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: BlockingAgent)
    registry = _registry()
    chat.register(registry)
    worker = threading.Thread(target=chat.start, args=(Ctx(), _params("st-clear", "cleared")))
    worker.start()
    assert started.wait(5)
    registry.methods["chat.evict_agent"](Ctx(), {"session_id": "cleared", "clear_session": True})
    assert _cancels(1) == [("cancel_review", "cleared", "session deleted or cleared")]
    assert BlockingAgent.instances[-1].skip_background_review is True
    gate.set()
    worker.join(5)


def test_clearing_a_session_before_its_turn_binds_an_agent_fences_and_never_caches_that_agent(monkeypatch) -> None:
    """A clear between the turn's registration and its agent's construction: the agent it builds is the old session's."""
    _setup(monkeypatch)
    _reviews(monkeypatch)
    gate = threading.Event()
    building = threading.Event()

    class SlowAgent(MemoryAgent):
        def __init__(self, **kwargs):
            building.set()
            gate.wait(5)
            super().__init__(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: SlowAgent)
    registry = _registry()
    chat.register(registry)
    worker = threading.Thread(target=chat.start, args=(Ctx(), _params("st-early", "early")))
    worker.start()
    assert building.wait(5)
    registry.methods["chat.evict_agent"](Ctx(), {"session_id": "early", "clear_session": True})
    gate.set()
    worker.join(5)
    assert SlowAgent.instances[-1].skip_background_review is True
    assert "early" not in chat._AGENT_CACHE
    assert _ended("early") == _released("early")


def test_a_turn_ending_without_a_clear_keeps_its_review(monkeypatch) -> None:
    _setup(monkeypatch)
    _reviews(monkeypatch)
    assert chat.start(Ctx(), _params("st-kept", "kept"))["status"] == "completed"
    registry = _registry()
    chat.register(registry)
    started: list[threading.Thread] = []
    cancel = chat._cancel_background_reviews
    monkeypatch.setattr(chat, "_cancel_background_reviews", lambda entries, message: started.extend(cancel(entries, message)) or started)
    registry.methods["chat.evict_agent"](Ctx(), {"session_id": "kept"})
    for thread in started:  # every cancel the eviction started has run before the check
        thread.join(5)
    assert _cancels() == []
    assert not hasattr(MemoryAgent.instances[-1], "skip_background_review")


def test_shutdown_releases_an_agent_a_running_turn_caches_after_the_first_eviction(monkeypatch) -> None:
    _setup(monkeypatch)
    resolving = threading.Event()
    gate = threading.Event()

    def resolve(provider, model):
        resolving.set()
        gate.wait(5)
        return {"model": "m", "provider": "p"}

    monkeypatch.setattr(chat, "_resolve_runtime", resolve)
    worker = threading.Thread(target=chat.start, args=(Ctx(), _params("st-late-cache", "late-cache")))
    worker.start()
    assert resolving.wait(5)  # the run is registered; its agent is not built or cached yet
    registry = _registry()
    runtime_methods.register(registry)
    ctx = Ctx()
    ctx.server = _Server()
    shutdown = threading.Thread(target=registry.methods["runtime.shutdown"], args=(ctx, {}))
    shutdown.start()
    assert chat._RUNS["st-late-cache"].cancel.wait(5)  # the drain already evicted and is waiting on the turn
    gate.set()
    shutdown.join(5)
    worker.join(5)
    assert EVENTS == _released("late-cache")
    assert chat._AGENT_CACHE == {}


def test_profile_deletion_is_refused_while_a_release_is_still_running(monkeypatch, tmp_path) -> None:
    _setup(monkeypatch)
    monkeypatch.setattr(chat, "_PROFILE_RELEASE_TIMEOUT", 0.2, raising=False)
    flushing = threading.Event()

    class SlowAgent(MemoryAgent):
        def shutdown_memory_provider(self, messages=None):
            flushing.wait(5)
            super().shutdown_memory_provider(messages)

    monkeypatch.setattr(chat, "_agent_class", lambda: SlowAgent)
    alpha = tmp_path / "profiles" / "alpha"
    assert chat.start(Ctx(), {**_params("st-slow", "slow"), "profile_home": str(alpha)})["status"] == "completed"
    deleted: list = []
    monkeypatch.setattr(profiles, "delete_profile", lambda base_home, name: deleted.append(name))
    registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))  # type: ignore[arg-type]
    profiles.register(registry)
    with pytest.raises(RpcError):
        registry.methods["profiles.delete"](Ctx(), {"base_home": str(tmp_path), "name": "alpha"})
    assert deleted == []  # the home stays while the memory flush still runs under it
    flushing.set()
    assert registry.methods["profiles.delete"](Ctx(), {"base_home": str(tmp_path), "name": "alpha"}) == {"ok": True}
    assert deleted == ["alpha"] and EVENTS == [("on_session_end", "slow", TRANSCRIPT, str(alpha)), ("release_clients", "slow")]


def test_an_agent_evicted_during_a_memory_commit_is_released_after_the_commit(monkeypatch) -> None:
    _setup(monkeypatch)
    committing = threading.Event()
    gate = threading.Event()

    class CommittingAgent(MemoryAgent):
        def commit_memory_session(self, messages=None):
            committing.set()
            gate.wait(5)
            EVENTS.append(("commit", self.kwargs["session_id"]))

    monkeypatch.setattr(chat, "_agent_class", lambda: CommittingAgent)
    releases = _record_releases(monkeypatch)
    assert chat.start(Ctx(), _params("st-commit", "commit"))["status"] == "completed"
    registry = _registry()
    chat.register(registry)
    reply: dict = {}
    worker = threading.Thread(target=lambda: reply.update(registry.methods["chat.commit_memory"](Ctx(), {"session_id": "commit", "profile_home": "/tmp/unused"})))
    worker.start()
    assert committing.wait(5)
    assert chat.evict_all_agents() == 1
    assert releases == []  # the provider is not ended or shut down under the running commit
    gate.set()
    worker.join(5)
    assert reply == {"committed": True}
    assert len(releases) == 1
    releases[0].join(5)
    assert EVENTS == [("commit", "commit"), *_released("commit")]


def test_profile_deletion_waits_for_a_memory_commit_under_that_profile(monkeypatch, tmp_path) -> None:
    """A commit runs under the home its Agent was built in, whatever profile the request names, so that home's deletion
    (and its retry) waits for it."""
    _setup(monkeypatch)
    monkeypatch.setattr(chat, "_PROFILE_RELEASE_TIMEOUT", 0.2)
    committing = threading.Event()
    gate = threading.Event()

    class CommittingAgent(MemoryAgent):
        def commit_memory_session(self, messages=None):
            committing.set()
            gate.wait(5)
            EVENTS.append(("commit", self.kwargs["session_id"], getattr(_HOME, "home", None)))

    monkeypatch.setattr(chat, "_agent_class", lambda: CommittingAgent)
    alpha, beta = tmp_path / "profiles" / "alpha", tmp_path / "profiles" / "beta"
    assert chat.start(Ctx(), {**_params("st-commit", "commit"), "profile_home": str(alpha)})["status"] == "completed"
    deleted: list = []
    monkeypatch.setattr(profiles, "delete_profile", lambda base_home, name: deleted.append(name))
    registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))  # type: ignore[arg-type]
    chat.register(registry)
    profiles.register(registry)
    reply: dict = {}
    worker = threading.Thread(target=lambda: reply.update(registry.methods["chat.commit_memory"](Ctx(), {"session_id": "commit", "profile_home": str(beta)})))
    worker.start()
    assert committing.wait(5)
    for _attempt in range(2):  # a retry keeps waiting although the first attempt already took the agent out of the cache
        with pytest.raises(RpcError, match="still saving memory"):
            registry.methods["profiles.delete"](Ctx(), {"base_home": str(tmp_path), "name": "alpha"})
    assert deleted == []
    gate.set()
    worker.join(5)
    assert reply == {"committed": True}
    assert registry.methods["profiles.delete"](Ctx(), {"base_home": str(tmp_path), "name": "alpha"}) == {"ok": True}
    assert deleted == ["alpha"]
    assert EVENTS == [("commit", "commit", str(alpha)), ("on_session_end", "commit", TRANSCRIPT, str(alpha)), ("release_clients", "commit")]


def test_a_release_whose_profile_scope_fails_still_closes_clients_and_blocks_the_delete(monkeypatch, tmp_path) -> None:
    _setup(monkeypatch)
    alpha = tmp_path / "profiles" / "alpha"
    assert chat.start(Ctx(), {**_params("st-unscoped", "unscoped"), "profile_home": str(alpha)})["status"] == "completed"

    @contextlib.contextmanager
    def unreadable(home):
        raise RpcError("terminal policy unreadable")
        yield home  # pragma: no cover

    monkeypatch.setattr(chat, "scoped_home", unreadable)
    deleted: list = []
    monkeypatch.setattr(profiles, "delete_profile", lambda base_home, name: deleted.append(name))
    registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))  # type: ignore[arg-type]
    profiles.register(registry)
    with pytest.raises(RpcError):
        registry.methods["profiles.delete"](Ctx(), {"base_home": str(tmp_path), "name": "alpha"})
    # The memory flush could not run under the profile, so its home stays; the LLM clients are closed regardless.
    assert deleted == [] and EVENTS == [("release_clients", "unscoped")]
    # The failed flush is reported once: the agent is gone, so a retry deletes the profile.
    assert registry.methods["profiles.delete"](Ctx(), {"base_home": str(tmp_path), "name": "alpha"}) == {"ok": True}
    assert deleted == ["alpha"]
