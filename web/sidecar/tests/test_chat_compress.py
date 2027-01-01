"""TAL-255: ``chat.compress`` drives the Agent's manual ``/compress`` core with ``compress_now`` stubbed (no provider).

The pinned release's own core and result types back the compatibility cases; Talaria's TTL, credential check and profile
scoping run once against a stand-in with the same result shape."""

from __future__ import annotations

import ast
import contextlib
import dataclasses
import importlib.util
import inspect
import sys
import threading
import types

import pytest

from conftest import AGENT_DIR, EVENT_CEILING, fake_module, requires_agent, stub_live_turn_keys
from talaria_sidecar.errors import RpcError
from talaria_sidecar.methods import chat

HISTORY = [
    {"role": "user", "content": "one"},
    {"role": "assistant", "content": "two"},
    {"role": "user", "content": "three"},
    {"role": "assistant", "content": "four"},
]
PREFILL = [{"role": "user", "content": "always answer in French"}, {"role": "assistant", "content": "compris"}]


class Ctx:
    cancelled = False

    def emit(self, event, data=None):
        pass


class ThrowawayAgent:
    instances: list["ThrowawayAgent"] = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.session_id = kwargs["session_id"]
        self.closed = False
        ThrowawayAgent.instances.append(self)

    def close(self):
        self.closed = True


def _pinned_manual_core(monkeypatch):
    """The pinned Agent's ``conversation_compression_manual`` (stdlib-only at import), so the stub keeps its contract."""
    path = AGENT_DIR / "agent" / "conversation_compression_manual.py"
    spec = importlib.util.spec_from_file_location("agent.conversation_compression_manual", path)
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, module)  # dataclasses resolve annotations through sys.modules
    spec.loader.exec_module(module)
    return module


def _finalize_signature_params() -> set[str]:
    tree = ast.parse((AGENT_DIR / "agent" / "conversation_compression.py").read_text())
    fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "finalize_context_engine_compression_notification")
    return {a.arg for a in [*fn.args.args, *fn.args.kwonlyargs]}


@dataclasses.dataclass
class StandInRequest:
    focus_topic: str | None = None


@dataclasses.dataclass
class StandInResult:
    """``CompressResult``'s fields in its order; the compatibility cases use the pinned class itself."""
    status: str
    before_messages: list
    after_messages: list
    before_tokens: int
    after_tokens: int
    request: StandInRequest
    lines: list = dataclasses.field(default_factory=list)
    lock_holder: object = None
    summary: dict | None = None


@pytest.fixture
def agent_env(monkeypatch):
    """The pinned release's manual core, with ``compress_now`` bound against its real signature."""
    manual = _pinned_manual_core(monkeypatch)
    assert "committed" in _finalize_signature_params()
    return _compression_env(monkeypatch, manual, inspect.signature(manual.compress_now).bind)


@pytest.fixture
def stand_in_env(monkeypatch):
    """Talaria's side only: a stand-in core with ``CompressResult``'s shape."""
    manual = fake_module(monkeypatch, "agent.conversation_compression_manual", CompressRequest=StandInRequest, CompressResult=StandInResult)
    return _compression_env(monkeypatch, manual, lambda *args, **kwargs: None)


def _compression_env(monkeypatch, manual, bind):
    calls: dict = {"compress": [], "finalize": []}
    outcome = {"status": "compressed"}

    def compress_now(agent, history, request, **kwargs):
        bind(agent, history, request, **kwargs)
        calls["compress"].append({"agent": agent, "history": history, "request": request, **kwargs})
        if outcome["status"] == "lock_skipped":
            return manual.CompressResult("lock_skipped", list(history), list(history), 400, 400, request, lock_holder="cli")
        after = [history[0], {"role": "user", "content": "[CONTEXT COMPACTION — REFERENCE ONLY] summary", "_db_persisted": object(), "_merged_turn_spans": [[0, 1]]}, history[-1]]
        summary = {"headline": f"Compressed: {len(history)} → 3 messages", "token_line": "Approx request size: ~400 → ~120 tokens", "note": None}
        return manual.CompressResult("compressed", list(history), after, 400, 120, request, summary=summary)

    def finalize(agent, *, committed):
        calls["finalize"].append(committed)
        return committed

    manual.compress_now = compress_now
    stub_live_turn_keys(monkeypatch)
    fake_module(monkeypatch, "agent.manual_compression_feedback", describe_compression_lock_skip=lambda holder: f"⏳ Compression already in progress for this session (holder: {holder}). Please wait for it to finish.")
    fake_module(monkeypatch, "agent.conversation_compression", finalize_context_engine_compression_notification=finalize)
    ThrowawayAgent.instances.clear()
    monkeypatch.setattr(chat, "_PENDING_COMPRESSIONS", {})
    monkeypatch.setattr(chat, "_resolve_runtime", lambda provider, model: {"model": "m", "provider": provider or "p", "api_key": "k", "base_url": "https://example.invalid/v1", "api_mode": "chat_completions"})
    monkeypatch.setattr(chat, "_agent_class", lambda: ThrowawayAgent)
    monkeypatch.setattr(chat, "disabled_toolsets", lambda cfg=None: [])
    monkeypatch.setattr(chat, "_profile_toolsets", lambda cfg=None: ["file", "web"])
    fake_module(monkeypatch, "tools.toolsets", UNLISTED_TOOLSETS=frozenset({"context_engine", "discord", "discord_admin"}))
    monkeypatch.setattr(chat, "_checkpoint_required", lambda: False)
    monkeypatch.setattr(chat, "_main_model_request_overrides", lambda model, provider, base_url="", cfg=None, service_tier=None: None)
    monkeypatch.setattr(chat, "_profile_prefill_messages", lambda cfg=None: PREFILL)
    monkeypatch.setattr(chat, "scoped_home", lambda home: contextlib.nullcontext(home))
    return calls, outcome


def _params(**extra) -> dict:
    return {"profile_home": "/tmp/unused", "session_id": "s1", "model": "m", "model_provider": "p", "conversation_history": HISTORY, **extra}


@requires_agent
def test_compress_runs_the_shared_core_on_a_throwaway_agent_and_commits(agent_env) -> None:
    calls, _ = agent_env
    result = chat.compress(Ctx(), _params(focus_topic="  schema  ", enabled_toolsets=["memory"]))
    assert result["status"] == "compressed"
    assert [m["content"] for m in result["messages"]] == ["one", "[CONTEXT COMPACTION — REFERENCE ONLY] summary", "four"]
    assert isinstance(result["messages"][1]["_db_persisted"], str)  # JSON-safe for the RPC frame
    assert result["summary"]["headline"] == "Compressed: 4 → 3 messages"
    assert (result["before_tokens"], result["after_tokens"], result["message"], result["agent_session_id"]) == (400, 120, None, "s1")
    token = result["commit_token"]
    assert token in chat._PENDING_COMPRESSIONS
    call = calls["compress"][0]
    assert call["history"] == HISTORY and call["request"].focus_topic == "schema" and call["task_id"] == "s1"
    agent = ThrowawayAgent.instances[0]
    assert agent.kwargs["session_id"] == "s1" and agent.kwargs["platform"] == "webui" and agent.kwargs["enabled_toolsets"] == ["memory"]
    assert agent.kwargs["prefill_messages"] == PREFILL  # TAL-905: the profile's prefill, like a turn agent
    # The cached turn agent is never used for a manual compression.
    assert "s1" not in chat._AGENT_CACHE
    # The context-engine notification waits for the server's write (second phase).
    assert calls["finalize"] == [] and not agent.closed
    expiry = chat._PENDING_COMPRESSIONS[token][2]
    assert chat.finalize_compression(token, True) is True
    expiry.join(EVENT_CEILING)
    assert not expiry.is_alive()  # an explicit finalize cancels the expiry timer
    assert calls["finalize"] == [True]
    assert agent.closed and agent._end_session_on_close is False
    assert chat.finalize_compression(token, True) is False  # one shot
    # Without a session override the throwaway agent gets the profile's toolsets, like a turn.
    default = chat.compress(Ctx(), _params())
    assert ThrowawayAgent.instances[-1].kwargs["enabled_toolsets"] == ["file", "web"]
    assert chat.finalize_compression(default["commit_token"], False) is True
    assert "_merged_turn_spans" not in result["messages"][1]


def test_a_server_that_never_finalizes_has_its_compression_discarded(stand_in_env, monkeypatch) -> None:
    calls, _ = stand_in_env
    timers = []

    class RecordedTimer(threading.Timer):
        def start(self):
            timers.append(self)
            super().start()

    monkeypatch.setattr(threading, "Timer", RecordedTimer)
    monkeypatch.setattr(chat, "_PENDING_COMPRESSION_TTL", 0.05)
    token = chat.compress(Ctx(), _params())["commit_token"]
    # No further compression runs: the token's own timer discards it.
    [expiry] = timers
    expiry.join(EVENT_CEILING)
    assert not expiry.is_alive()
    assert token not in chat._PENDING_COMPRESSIONS
    assert calls["finalize"] == [False] and ThrowawayAgent.instances[0].closed


@requires_agent
def test_a_held_lock_is_reported_and_not_committed(agent_env) -> None:
    calls, outcome = agent_env
    outcome["status"] = "lock_skipped"
    result = chat.compress(Ctx(), _params())
    assert result["status"] == "lock_skipped"
    assert result["message"] == "⏳ Compression already in progress for this session (holder: cli). Please wait for it to finish."
    assert result["messages"] == HISTORY
    assert result["commit_token"] is None
    assert calls["finalize"] == [False] and ThrowawayAgent.instances[0].closed


def test_no_api_key_is_refused_before_an_agent_exists(stand_in_env, monkeypatch) -> None:
    monkeypatch.setattr(chat, "_resolve_runtime", lambda provider, model: {"provider": "p"})
    with pytest.raises(RpcError) as raised:
        chat.compress(Ctx(), _params())
    assert raised.value.data["condition"] == "credential_missing"
    assert str(raised.value) == "No provider configured -- cannot compress."
    assert ThrowawayAgent.instances == []


def test_registered_method_scopes_the_profile_home(stand_in_env, monkeypatch) -> None:
    from talaria_sidecar.methods import Registry

    homes = []

    @contextlib.contextmanager
    def scoped(home):
        homes.append(str(home))
        yield home

    monkeypatch.setattr(chat, "scoped_home", scoped)
    registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    chat.register(registry)
    result = registry.methods["chat.compress"](Ctx(), _params(profile_home="/tmp/profiles/work"))
    assert result["status"] == "compressed"
    # The second phase runs in the same profile home, without the runtime gate.
    assert registry.methods["chat.compress_finalize"](Ctx(), {"commit_token": result["commit_token"], "committed": False}) == {"finalized": True}
    assert homes == ["/tmp/profiles/work", "/tmp/profiles/work"]


def test_a_plain_compress_takes_over_what_the_cached_turn_agent_prepared(stand_in_env, monkeypatch) -> None:
    """TAL-3194: like the gateway's ``/compress``, the throwaway agent splices (or waits for) the summary the session's
    cached turn agent prepared ahead instead of paying for a new one; the cached agent stays cached."""
    calls, _ = stand_in_env
    handed = []

    def hand_over(source, target):
        handed.append((source, target, chat._AGENT_CACHE_LOCK.locked(), len(calls["compress"])))

    fake_module(monkeypatch, "agent.prepared_compaction", hand_over=hand_over)
    cached = object()
    chat._AGENT_CACHE["s1"] = entry = (cached, "sig", "/tmp/unused")
    chat._AGENT_CACHE["other"] = (object(), "sig", "/tmp/unused")
    chat.compress(Ctx(), _params())
    [throwaway] = ThrowawayAgent.instances
    # Under the cache lock, before the core runs.
    assert handed == [(cached, throwaway, True, 0)]
    assert chat._AGENT_CACHE["s1"] is entry and list(chat._AGENT_CACHE) == ["s1", "other"]
    # A session with no cached agent has nothing to hand over.
    chat._AGENT_CACHE.pop("s1")
    chat.compress(Ctx(), _params())
    assert len(handed) == 1 and len(calls["compress"]) == 2


def test_an_agent_without_hand_over_compresses_as_before(stand_in_env, monkeypatch) -> None:
    calls, _ = stand_in_env
    monkeypatch.setitem(sys.modules, "agent.prepared_compaction", None)  # a pinned Agent older than v1.0.3
    chat._AGENT_CACHE["s1"] = (object(), "sig", "/tmp/unused")
    assert chat.compress(Ctx(), _params())["status"] == "compressed"
    assert len(calls["compress"]) == 1
