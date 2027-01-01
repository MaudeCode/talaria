"""``chat.start`` turn lifecycle with a stand-in Agent: no interrupt on a normal finish, interrupt on cancel, stale interrupts cleared."""

from __future__ import annotations

import contextlib
import io
import json
import threading
import types

import pytest

from conftest import AGENT_DIR, EVENT_CEILING, fake_module, isolated_env, requires_agent, run_agent, stub_live_turn_keys
from talaria_sidecar.methods import chat, commands
from talaria_sidecar.errors import RpcError
from talaria_sidecar.runtime import agent_mcp_name
from talaria_sidecar.rpc import CallContext, RpcServer


class FakeAgent:
    instances: list["FakeAgent"] = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.interrupts: list[tuple] = []
        self.cleared = 0
        self.block: threading.Event | None = None
        FakeAgent.instances.append(self)

    def clear_interrupt(self):
        self.cleared += 1

    def interrupt(self, message, hard_cancel=False):
        self.interrupts.append((message, hard_cancel))
        if self.block is not None:
            self.block.set()

    def run_conversation(self, **kwargs):
        if self.block is not None:
            self.block.wait(EVENT_CEILING)
        return {"final_response": "ok", "messages": [{"role": "assistant", "content": "ok"}]}


class Ctx:
    cancelled = False

    def __init__(self):
        self.frames: list[tuple[str, dict]] = []

    def emit(self, event, data=None):
        self.frames.append((event, data or {}))


def _params(stream_id: str, session_id: str = "s1") -> dict:
    return {"profile_home": "/tmp/unused", "session_id": session_id, "stream_id": stream_id, "user_message": "hi", "conversation_history": [], "model": "m", "model_provider": "p"}


def _patch(monkeypatch):
    FakeAgent.instances.clear()
    fake_module(monkeypatch, "hermes_cli.config", load_config_readonly=lambda: {})
    monkeypatch.setattr(chat, "_resolve_runtime", lambda provider, model: {"model": "m", "provider": "p"})
    monkeypatch.setattr(chat, "_agent_class", lambda: FakeAgent)
    monkeypatch.setattr(chat, "_profile_toolsets", lambda cfg=None: ["file", "web"])
    monkeypatch.setattr(chat, "disabled_toolsets", lambda cfg=None: [])
    monkeypatch.setattr(chat, "_profile_fallback_chain", lambda cfg=None: None)
    monkeypatch.setattr(chat, "_profile_prefill_messages", lambda cfg=None: None)
    monkeypatch.setattr(chat, "_compression_prepare_ahead", lambda cfg=None: None)
    monkeypatch.setattr(chat, "_main_model_request_overrides", lambda model, provider, base_url="", cfg=None, service_tier=None: None)
    monkeypatch.setattr(chat, "_provider_routing_kwargs", lambda cfg=None: {})
    monkeypatch.setattr(chat, "checkpoint_kwargs", lambda cfg=None: {})
    monkeypatch.setattr(chat, "scoped_home", lambda home: contextlib.nullcontext(home))
    # Seed the names the resolver checks first so installing the fakes never imports the Agent's real MCP packages.
    monkeypatch.setattr(chat, "_MCP_DISCOVERIES", {})
    monkeypatch.setattr(commands, "_MCP_DISCOVERED_HOMES", set())
    monkeypatch.setattr(commands, "retire_unscoped_launch_mcp_servers", lambda: set())
    fake_module(monkeypatch, agent_mcp_name("discovery"), discover_mcp_tools=lambda: [], get_mcp_status=lambda: [])
    fake_module(monkeypatch, agent_mcp_name("tool_snapshot"), refresh_agent_mcp_tools=lambda agent, **kwargs: None)
    _agent_surface(monkeypatch)


def _agent_surface(monkeypatch):
    """The rest of the supported Agent's surface a turn, its teardown and its release reach, answering as v0.23 does
    with no vault, secret prompt or review in play."""
    fake_module(monkeypatch, "tools.todo_tool", is_todo_tool_name=lambda name: name in ("todo_list", "todo"))
    fake_module(monkeypatch, "tools.skills_tool", bind_turn_secret_capture=contextlib.contextmanager(lambda callback: (yield)))
    stub_live_turn_keys(monkeypatch)
    fake_module(monkeypatch, "tools.toolsets", UNLISTED_TOOLSETS=frozenset({"context_engine", "discord", "discord_admin"}))
    fake_module(monkeypatch, "agent.vault_backends.unlock",
                set_current_session_id=lambda sid: None, release_session=lambda sid: None, set_unlock_prompt_callback=lambda cb: None,
                set_save_login_prompt_callback=lambda cb: None, set_code_prompt_callback=lambda cb: None)
    fake_module(monkeypatch, "agent.context_compressor", MAX_ITERATIONS_SUMMARY_REQUEST="Summarize; no more tools.")
    fake_module(monkeypatch, "agent.background_review", cancel_background_review_for_live_turn=lambda agent, **kwargs: None,
                prepare_background_review_run=lambda agent: object())


@pytest.mark.parametrize("method", ["start", "compress", "refine"])
@pytest.mark.parametrize("requirement", ["no_training", "zero_retention"])
def test_connector_privacy_requires_capable_agent_before_provider_or_agent_use(monkeypatch, method, requirement) -> None:
    _patch(monkeypatch)
    fake_module(monkeypatch, "agent.message_metadata")
    reached_runtime = []
    def resolve(*args):
        reached_runtime.append(args)
        raise RpcError("provider resolution reached", condition="unsafe")
    monkeypatch.setattr(chat, "_resolve_runtime", resolve)
    monkeypatch.setattr(chat, "_refine_agent", resolve)
    history = [{"role": "tool", "tool_call_id": "c1", "content": "private", "data_use": [requirement]}]
    params = {**_params("privacy-guard"), "conversation_history": history, "messages": history}
    with pytest.raises(RpcError) as denied:
        if method == "refine":
            chat.refine(params)
        else:
            getattr(chat, method)(Ctx(), params)
    assert not reached_runtime, "private history reached provider resolution"
    assert "cannot enforce connector privacy" in str(denied.value)
    assert denied.value.data["condition"] == "agent_incompatible"
    assert not FakeAgent.instances
    assert "privacy-guard" not in chat._RUNS


def test_prompt_cache_idle_renewal_only_notifies_for_the_current_agent(monkeypatch, tmp_path) -> None:
    _patch(monkeypatch)
    fake_module(monkeypatch, "agent.prompt_cache_clock", prompt_cache_warm_until=lambda agent: agent.cache_until)
    fake_module(monkeypatch, "gateway.session_usage", plan_gauge=lambda agent: None, safe_warm_until=lambda agent: getattr(agent, "cache_until", None))
    stdout = io.BytesIO()
    server = RpcServer({}, stdout=stdout)
    sid = "idle-cache"
    params = {**_params("cache-one", sid), "profile_home": str(tmp_path)}
    assert chat.start(CallContext(server, 1, "chat.start"), params)["status"] == "completed"
    first = FakeAgent.instances[-1]
    assert chat.start(CallContext(server, 2, "chat.start"), {**params, "stream_id": "cache-two", "enabled_toolsets": ["file"]})["status"] == "completed"
    current = FakeAgent.instances[-1]
    assert current is not first
    before = stdout.tell()
    getattr(first, "prompt_cache_callback", lambda: None)()
    assert stdout.tell() == before
    getattr(current, "prompt_cache_callback", lambda: None)()
    events = [json.loads(line) for line in stdout.getvalue()[before:].splitlines()]
    assert events == [{"jsonrpc": "2.0", "method": "chat.prompt_cache_changed", "params": {"session_id": sid, "profile_home": str(tmp_path)}}]


def test_a_finished_turn_never_interrupts_the_cached_agent(monkeypatch) -> None:
    _patch(monkeypatch)
    first = chat.start(Ctx(), _params("st-1"))
    assert first["status"] == "completed", first
    agent = FakeAgent.instances[0]
    assert agent.interrupts == []
    # The second turn reuses the cached agent and is not aborted by anything the first turn left behind.
    second = chat.start(Ctx(), _params("st-2"))
    assert second["status"] == "completed", second
    assert FakeAgent.instances == [agent]
    assert agent.interrupts == []
    assert agent.cleared == 2


FRESH_ROWS = [{"role": "user", "content": "hi"}, {"role": "assistant", "content": "ok"}]


def _reply_to_history(monkeypatch, transcript) -> tuple[list, list, dict]:
    """One turn over a two-row history; the stand-in Agent builds its transcript from the rows it received."""
    _patch(monkeypatch)
    returned = []

    class TranscriptAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            returned.extend(transcript(self, kwargs["conversation_history"]))
            return {"final_response": "ok", "messages": returned, "current_turn_user_idx": returned.index(FRESH_ROWS[0])} if returned else {"final_response": "ok", "messages": returned}

    monkeypatch.setattr(chat, "_agent_class", lambda: TranscriptAgent)
    monkeypatch.setattr(chat, "_post_compression_context", lambda agent, messages, system: (None, None))
    history = [{"role": "user", "content": "earlier", "timestamp": 1.5}, {"role": "assistant", "content": "before"}]
    return history, returned, chat.start(Ctx(), {**_params("st-prefix"), "conversation_history": history})


def test_an_uncompressed_turn_returns_only_the_rows_after_the_history(monkeypatch) -> None:
    history, _, reply = _reply_to_history(monkeypatch, lambda agent, rows: [*rows, *FRESH_ROWS])
    assert reply["messages"] == FRESH_ROWS
    assert reply["history_prefix_len"] == len(history)
    assert reply["current_turn_index"] == len(history)  # Counted in the whole transcript, not the rows returned.


def _compressed(agent, rows):
    agent.context_compressor = types.SimpleNamespace(compression_count=1)
    return [*rows, *FRESH_ROWS]


def _edited_in_place(agent, rows):
    rows[0]["content"] = "rewritten"  # The Agent shares the request's row objects, so identity cannot see this.
    return [*rows, *FRESH_ROWS]


def _replaced(agent, rows):
    return [{"role": "user", "content": "summary"}, *FRESH_ROWS]


def _empty(agent, rows):
    return []


@pytest.mark.parametrize("transcript", [_compressed, _edited_in_place, _replaced, _empty])
def test_a_transcript_that_is_not_the_history_plus_new_rows_returns_whole(monkeypatch, transcript) -> None:
    _, returned, reply = _reply_to_history(monkeypatch, transcript)
    assert reply["messages"] == returned
    assert "history_prefix_len" not in reply
    assert reply.get("current_turn_index") == (returned.index(FRESH_ROWS[0]) if returned else None)


# The pinned Agent's own turn over server-shaped history rows, with only the provider call stubbed.
REAL_AGENT_PROBE = r'''
import json, os, sys
from types import SimpleNamespace as NS
sys.path.append(sys.argv[1])
from run_agent import AIAgent
from talaria_sidecar.methods import chat

def response():
    message = NS(role="assistant", content="fresh answer", tool_calls=None, reasoning=None, reasoning_content=None, reasoning_details=None, refusal=None)
    usage = NS(prompt_tokens=1, completion_tokens=1, total_tokens=2, prompt_tokens_details=None, completion_tokens_details=None)
    return NS(id="r", model="m", choices=[NS(index=0, message=message, finish_reason="stop")], usage=usage)

class StubbedProvider(AIAgent):
    def _interruptible_api_call(self, kwargs):
        return response()
    def _interruptible_streaming_api_call(self, kwargs, **_):
        return response()

class Ctx:
    cancelled = False
    def emit(self, event, data=None):
        pass

chat._agent_class = lambda: StubbedProvider
chat._resolve_runtime = lambda provider, model: {"model": "fixture-model", "provider": "openrouter", "api_key": "synthetic_key", "base_url": "http://127.0.0.1:9/v1"}
chat._discover_mcp_tools = lambda run: None
history = json.loads(sys.argv[2])
print(json.dumps(chat.start(Ctx(), {"profile_home": os.environ["HERMES_HOME"], "session_id": "s-prefix", "stream_id": "st-prefix", "user_message": "next",
                                    "model": "fixture-model", "model_provider": "openrouter", "enabled_toolsets": [], "conversation_history": history})))
'''


@requires_agent
def test_the_real_agent_keeps_the_sent_history_as_its_transcript_prefix(tmp_path) -> None:
    home = tmp_path / "hermes"
    home.mkdir()
    history = [
        {"role": "user", "content": "hello", "timestamp": 1730000000.5},
        {"role": "assistant", "content": "", "timestamp": 1730000001, "reasoning": "think", "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "c1", "content": "file body", "timestamp": 1730000002, "data_use": ["no_training"]},
        {"role": "assistant", "content": [{"type": "text", "text": "done"}], "timestamp": 1730000003},
        {"role": "user", "content": "next", "timestamp": 1730000004, "api_content": "next with workspace"},
        {"role": "assistant", "content": "ok", "timestamp": 1730000005},
    ]
    run = run_agent(["-c", REAL_AGENT_PROBE, str(AGENT_DIR), json.dumps(history)], env=isolated_env(home), capture_output=True, text=True)
    assert run.returncode == 0, run.stderr[-4000:]
    reply = json.loads(run.stdout.strip().splitlines()[-1])
    assert reply["status"] == "completed", reply["error"]
    assert reply["history_prefix_len"] == len(history)
    assert reply["current_turn_index"] == len(history)  # The new prompt, not the identical one the history holds.
    assert [(row["role"], row["content"]) for row in reply["messages"]] == [("user", "next"), ("assistant", "fresh answer")]


@requires_agent
def test_a_turn_whose_prompt_was_compacted_away_reports_where_its_other_rows_start(tmp_path) -> None:
    """TAL-3598: the Agent's own rule finds the rows by the ids it issued for the turn, never by their text."""
    home = tmp_path / "hermes"
    home.mkdir()
    rows = [
        {"role": "user", "content": "next", "message_uid": "old-1"},
        {"role": "user", "content": "[CONTEXT COMPACTION] summary"},
        {"role": "assistant", "content": "still working", "message_uid": "turn-2"},
        {"role": "assistant", "content": "fresh answer", "message_uid": "turn-3"},
    ]
    result = {"final_response": "fresh answer", "messages": rows, "current_turn_message_uid": "turn-1", "current_turn_message_uids": ["turn-1", "turn-2", "turn-3"]}
    probe = REAL_AGENT_PROBE.replace("class StubbedProvider(AIAgent):", f"class StubbedProvider(AIAgent):\n    def run_conversation(self, **_):\n        return json.loads({json.dumps(result)!r})")
    run = run_agent(["-c", probe, str(AGENT_DIR), "[]"], env=isolated_env(home), capture_output=True, text=True)
    assert run.returncode == 0, run.stderr[-4000:]
    reply = json.loads(run.stdout.strip().splitlines()[-1])
    assert "current_turn_index" not in reply
    assert reply["current_turn_output_index"] == 2


# TAL-2694: the pinned Agent's tool round with only the provider stubbed; each frame records the session's state.db rows.
SAVED_ROW_PROBE = r'''
import json, os, sqlite3, sys
from types import SimpleNamespace as NS
sys.path.append(sys.argv[1])
from run_agent import AIAgent
from talaria_sidecar.methods import chat

calls, stopped = [], {}
def response():
    first = not calls
    calls.append(1)
    if not first:
        # What a Stop after the tool round reads.
        stopped.update(chat._cancel_checkpoint(chat._run_for({"stream_id": "st-saved"})))
    todo = NS(id="c1", type="function", function=NS(name="todo", arguments=json.dumps({"todos": [{"id": "1", "content": "x", "status": "pending"}]})))
    message = NS(role="assistant", content="Let me plan" if first else "done", tool_calls=[todo] if first else None, reasoning=None, reasoning_content=None, reasoning_details=None, refusal=None)
    usage = NS(prompt_tokens=1, completion_tokens=1, total_tokens=2, prompt_tokens_details=None, completion_tokens_details=None)
    return NS(id="r", model="m", choices=[NS(index=0, message=message, finish_reason="tool_calls" if first else "stop")], usage=usage)

class StubbedProvider(AIAgent):
    def _interruptible_api_call(self, kwargs):
        return response()
    def _interruptible_streaming_api_call(self, kwargs, **_):
        return response()

frames = []
class Ctx:
    cancelled = False
    def emit(self, event, data=None):
        db = sqlite3.connect(os.path.join(os.environ["HERMES_HOME"], "state.db"))
        try:
            rows = db.execute("select role, content, tool_calls is not null from messages where session_id = 's-saved' order by id").fetchall()
        except sqlite3.OperationalError:
            rows = []
        frames.append([event, rows])

chat._agent_class = lambda: StubbedProvider
chat._resolve_runtime = lambda provider, model: {"model": "fixture-model", "provider": "openrouter", "api_key": "synthetic_key", "base_url": "http://127.0.0.1:9/v1"}
chat._discover_mcp_tools = lambda run: None
result = chat.start(Ctx(), {"profile_home": os.environ["HERMES_HOME"], "session_id": "s-saved", "stream_id": "st-saved", "user_message": "go",
                            "model": "fixture-model", "model_provider": "openrouter", "enabled_toolsets": ["todo"], "conversation_history": []})
print(json.dumps({"status": result["status"], "frames": frames, "stopped": stopped}))
'''


@requires_agent
def test_the_real_agent_saves_an_assistant_row_before_its_tool_frame(tmp_path) -> None:
    """TAL-2694: a live-tail attach sends only the output streamed since the last tool frame, because the session's rows
    already hold the assistant row that called the tool; the interim commentary before the tool is saved too."""
    home = tmp_path / "hermes"
    home.mkdir()
    run = run_agent(["-c", SAVED_ROW_PROBE, str(AGENT_DIR)], env=isolated_env(home), capture_output=True, text=True)
    assert run.returncode == 0, run.stderr[-4000:]
    reply = json.loads(run.stdout.strip().splitlines()[-1])
    assert reply["status"] == "completed"
    boundaries = [(event, rows) for event, rows in reply["frames"] if event in ("interim_assistant", "tool")]
    assert [event for event, _ in boundaries] == ["interim_assistant", "tool"]
    for _, rows in boundaries:
        assert ["assistant", "Let me plan", 1] in rows
    # TAL-3610: a Stop then names the turn's prompt by the id the Agent gave it.
    checkpoint = reply["stopped"]["checkpoint"]
    assert [row["role"] for row in checkpoint[reply["stopped"]["current_turn_index"]:]] == ["user", "assistant", "tool"]


def test_each_turn_reports_its_cached_agents_counters_when_it_began(monkeypatch) -> None:
    """TAL-1076: ``usage_start`` is the bound agent's counters at the turn's start, so the server can stamp the turn's own
    usage; a cached agent's second turn begins from the first turn's totals."""
    _patch(monkeypatch)

    class CountingAgent(FakeAgent):
        session_prompt_tokens = 0
        session_cache_read_tokens = 0
        session_estimated_cost_usd = 0.0
        session_cost_status = "unknown"

        def run_conversation(self, **kwargs):
            self.session_prompt_tokens += 100
            self.session_cache_read_tokens += 40
            self.session_estimated_cost_usd += 0.25
            self.session_cost_status = "estimated"
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: CountingAgent)
    first = chat.start(Ctx(), _params("st-usage-1"))
    second = chat.start(Ctx(), _params("st-usage-2"))
    assert len(FakeAgent.instances) == 1
    assert first["usage_start"] == {"prompt_tokens": 0, "completion_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0, "estimated_cost_usd": 0.0, "cost_status": "unknown"}
    assert second["usage_start"] == first["usage"]
    assert second["usage"] == {"prompt_tokens": 200, "completion_tokens": 0, "cache_read_tokens": 80, "cache_write_tokens": 0, "estimated_cost_usd": 0.5, "cost_status": "estimated"}


def test_cancel_interrupts_the_running_turn_and_the_next_turn_starts_clean(monkeypatch) -> None:
    _patch(monkeypatch)
    ctx = Ctx()
    result: dict = {}
    gate = threading.Event()
    started = threading.Event()

    def run():
        # Block the fake turn until it is interrupted.
        FakeAgent.instances.clear()
        orig_init = FakeAgent.__init__

        def init(self, **kwargs):
            orig_init(self, **kwargs)
            self.block = gate
            started.set()

        monkeypatch.setattr(FakeAgent, "__init__", init)
        result.update(chat.start(ctx, _params("st-3", "s2")))

    worker = threading.Thread(target=run)
    worker.start()
    assert started.wait(EVENT_CEILING)
    run_obj = chat._run_for({"stream_id": "st-3"})
    assert run_obj is not None
    # `chat.interrupt` drains the Agent's unapplied steer text (predecessor `_finalize_webui_steers`) so the server can
    # settle queued steers before its terminal cancel row.
    run_obj.agent._pending_steer = "prefer tests"
    run_obj.agent._drain_pending_steer = lambda: run_obj.agent.__dict__.pop("_pending_steer", "")
    from talaria_sidecar.methods import Registry

    registry = Registry(runtime=None)  # type: ignore[arg-type]
    chat.register(registry)
    reply = registry.methods["chat.interrupt"](Ctx(), {"stream_id": "st-3"})
    assert {k: reply[k] for k in ("ok", "pending_steer")} == {"ok": True, "pending_steer": "prefer tests"}
    assert getattr(run_obj.agent, "_pending_steer", "") == ""
    worker.join(EVENT_CEILING)
    assert not worker.is_alive()
    agent = FakeAgent.instances[0]
    assert agent.interrupts == [("Cancelled by user", True)]
    assert result["status"] == "cancelled", result
    # The next turn on the same session clears the interrupt the cancel left on the cached agent.
    agent.block = None
    follow = chat.start(Ctx(), _params("st-4", "s2"))
    assert follow["status"] == "completed", follow
    assert agent.cleared >= 2


def test_turn_rows_waits_for_the_write_the_agent_is_committing(monkeypatch) -> None:
    """TAL-3604: the Agent names a row after its commit, so an answer in between would leave the turn's own row out."""
    _patch(monkeypatch)
    from talaria_sidecar.methods import Registry

    registry = Registry(runtime=None)  # type: ignore[arg-type]
    chat.register(registry)
    committed = threading.Event()
    answers: list[dict] = []

    class CommittingAgent(FakeAgent):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            self._session_persist_lock = threading.RLock()

        def run_conversation(self, **kwargs):
            self._current_turn_uids = {"prompt"}
            with self._session_persist_lock:
                committed.set()
                reader.join(0.2)
                assert answers == []
                self._current_turn_uids.add("reply")
            reader.join(EVENT_CEILING)
            return super().run_conversation(**kwargs)

    def read() -> None:
        committed.wait(EVENT_CEILING)
        answers.append(registry.methods["chat.turn_rows"](Ctx(), {"stream_id": "st-rows"}))

    reader = threading.Thread(target=read)
    reader.start()
    monkeypatch.setattr(chat, "_agent_class", lambda: CommittingAgent)
    assert chat.start(Ctx(), _params("st-rows"))["status"] == "completed"
    assert answers == [{"message_uids": ["prompt", "reply"]}]
    assert registry.methods["chat.turn_rows"](Ctx(), {"stream_id": "st-rows"}) == {"message_uids": []}


def test_interrupt_returns_the_agents_checkpoint_only_once_this_turn_published_one(monkeypatch) -> None:
    """TAL-364: Stop hands the server the Agent's canonical transcript for the stopped turn, taken before the interrupt."""
    _patch(monkeypatch)
    from talaria_sidecar.methods import Registry

    registry = Registry(runtime=None)  # type: ignore[arg-type]
    chat.register(registry)
    previous = [{"role": "user", "content": "earlier"}, {"role": "assistant", "content": "earlier answer"}]
    tool_call = {"role": "assistant", "content": "", "tool_calls": [{"id": "call-1", "type": "function", "function": {"name": "terminal", "arguments": "{}"}}]}
    tool_result = {"role": "tool", "tool_call_id": "call-1", "content": "worker-2 CrashLoopBackOff"}
    entered = threading.Event()
    published = threading.Event()
    publish = threading.Event()
    gate = threading.Event()

    class CheckpointingAgent(FakeAgent):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            # The list a cached Agent kept from its previous turn.
            self._session_messages = list(previous)

        def run_conversation(self, **kwargs):
            entered.set()
            publish.wait(EVENT_CEILING)
            # What the Agent's tool round republishes after a completed call.
            self._current_turn_message_uid = "turn"
            self._session_messages = [*kwargs["conversation_history"], {"role": "user", "content": kwargs["user_message"], "message_uid": "turn", "_turn_token": "live"}, tool_call, tool_result]
            published.set()
            gate.wait(EVENT_CEILING)
            self._session_messages.append({"role": "assistant", "content": "Operation interrupted."})
            return {"final_response": "", "messages": self._session_messages}

        def interrupt(self, message, hard_cancel=False):
            super().interrupt(message, hard_cancel)
            gate.set()

    monkeypatch.setattr(chat, "_agent_class", lambda: CheckpointingAgent)
    # TAL-739: the Agent's max-iterations summary request (test_chat_tool_limit pins it to the Agent's constant).
    monkeypatch.setattr(chat, "_max_iterations_summary_request", lambda: "Summarize; no more tools.")
    result: dict = {}
    worker = threading.Thread(target=lambda: result.update(chat.start(Ctx(), {**_params("st-ck", "s-ck"), "conversation_history": previous, "user_message": "check the rollout"})))
    worker.start()
    # The turn calls the Agent only after it registered the run and bound the agent to it.
    assert entered.wait(EVENT_CEILING)
    run = chat._run_for({"stream_id": "st-ck"})
    assert run is not None and run.agent is not None
    # Before the Agent republishes, it still holds the previous turn's list: no checkpoint, never a stale one.
    assert chat._cancel_checkpoint(run) == {}
    publish.set()
    assert published.wait(EVENT_CEILING)
    reply = registry.methods["chat.interrupt"](Ctx(), {"stream_id": "st-ck"})
    assert reply["ok"] is True
    assert reply["checkpoint"] == [*previous, {"role": "user", "content": "check the rollout", "message_uid": "turn"}, tool_call, tool_result]
    assert reply["current_turn_index"] == len(previous)
    assert reply["max_iterations_summary_request"] == "Summarize; no more tools."
    # The reply matches the result schema exported from the contracts package (RPC v2).
    from conftest import assert_matches

    assert_matches("chat.interrupt", reply)
    worker.join(EVENT_CEILING)
    assert not worker.is_alive()
    assert result["status"] == "cancelled"
    # The snapshot is a copy: the Agent's own unwind (its closing row) does not change what the server received.
    assert reply["checkpoint"][-1] == tool_result
    assert registry.methods["chat.interrupt"](Ctx(), {"stream_id": "st-ck"}) == {"ok": False, "reason": "not_running"}


def test_a_rotated_credential_never_reuses_the_cached_agent(monkeypatch) -> None:
    _patch(monkeypatch)
    runtime = {"model": "m", "provider": "p", "api_key": "sk-old"}
    monkeypatch.setattr(chat, "_resolve_runtime", lambda provider, model: dict(runtime))
    assert chat.start(Ctx(), _params("st-5", "s3"))["status"] == "completed"
    assert chat.start(Ctx(), _params("st-6", "s3"))["status"] == "completed"
    assert len(FakeAgent.instances) == 1
    runtime["api_key"] = "sk-rotated"
    assert chat.start(Ctx(), _params("st-7", "s3"))["status"] == "completed"
    assert len(FakeAgent.instances) == 2
    assert FakeAgent.instances[-1].kwargs["api_key"] == "sk-rotated"
    # runtime.env drops every cached agent as well.
    assert chat.evict_all_agents() == 1
    assert chat.start(Ctx(), _params("st-8", "s3"))["status"] == "completed"
    assert len(FakeAgent.instances) == 3
    # A reasoning-effort change from the composer is bound at construction: it never reuses the cached agent.
    assert chat.start(Ctx(), {**_params("st-9", "s3"), "reasoning_config": {"effort": "high"}})["status"] == "completed"
    assert len(FakeAgent.instances) == 4
    assert FakeAgent.instances[-1].kwargs["reasoning_config"] == {"effort": "high"}
    assert chat.start(Ctx(), {**_params("st-10", "s3"), "reasoning_config": {"effort": "high"}})["status"] == "completed"
    assert len(FakeAgent.instances) == 4
    assert chat.start(Ctx(), {**_params("st-11", "s3"), "reasoning_config": {"effort": "low"}})["status"] == "completed"
    assert len(FakeAgent.instances) == 5


def test_the_turn_binds_its_session_identity_and_workspace(monkeypatch, tmp_path) -> None:
    """The approval key, gateway session vars (with the profile), and session cwd are bound for the turn and reset afterwards."""
    import contextvars

    seen: dict = {}
    key_var: contextvars.ContextVar = contextvars.ContextVar("key", default="default")
    fake_module(monkeypatch, "tools.approval_context", set_current_session_key=lambda k: key_var.set(k),
                reset_current_session_key=lambda t: key_var.reset(t))
    sc = fake_module(monkeypatch, "gateway.session_context", **{name: contextvars.ContextVar(name, default="") for name in (
        "_SESSION_KEY", "_SESSION_UI_SESSION_ID", "_SESSION_PLATFORM", "_SESSION_CHAT_ID", "_SESSION_ID", "_SESSION_PROFILE")})
    cwd_mod = fake_module(monkeypatch, "agent.runtime_cwd", _SESSION_CWD=contextvars.ContextVar("cwd", default=""))
    fake_module(monkeypatch, "hermes_constants", get_hermes_home=lambda: tmp_path / "profiles" / "work", profile_name_for_home=lambda home: home.name)
    fake_module(monkeypatch, "hermes_cli.profiles", get_active_profile_name=lambda: "custom")

    class ObservingAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            seen.update(key=key_var.get(), platform=sc._SESSION_PLATFORM.get(), chat_id=sc._SESSION_CHAT_ID.get(), ui=sc._SESSION_UI_SESSION_ID.get(), profile=sc._SESSION_PROFILE.get(), cwd=cwd_mod._SESSION_CWD.get())
            return super().run_conversation(**kwargs)

    _patch(monkeypatch)
    monkeypatch.setattr(chat, "_agent_class", lambda: ObservingAgent)
    monkeypatch.setattr(chat, "agent_scope", lambda home: contextlib.nullcontext(home))
    from talaria_sidecar.methods import Registry

    registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    chat.register(registry)
    workspace = str(tmp_path / "ws")
    reply = registry.methods["chat.start"](Ctx(), {**_params("st-9", "s-ident"), "workspace": workspace})
    assert reply["status"] == "completed"
    assert seen == {"key": "s-ident", "platform": "webui", "chat_id": "s-ident", "ui": "s-ident", "profile": "work", "cwd": workspace}
    # Everything is reset once the turn is over.
    assert key_var.get() == "default" and sc._SESSION_PLATFORM.get() == "" and sc._SESSION_PROFILE.get() == "" and cwd_mod._SESSION_CWD.get() == ""


def test_a_turn_on_a_busy_session_never_shares_the_live_agent(monkeypatch) -> None:
    _patch(monkeypatch)
    gate = threading.Event()
    started = threading.Event()
    blocker = threading.Event()
    second_started = threading.Event()

    class HeldAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            # This tool ignores interrupts. The production bridge has registered before the run reaches it.
            started.set()
            gate.wait(EVENT_CEILING)
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: HeldAgent)
    # A stand-in for the Agent's gateway approval registry: the successor's callback must survive the old run's unwind.
    registry: dict[str, object] = {}
    fake_module(monkeypatch, "approval.gate", register_gateway_notify=lambda key, cb: registry.__setitem__(key, cb),
                unregister_gateway_notify=lambda key: registry.pop(key, None))
    first: dict = {}
    worker = threading.Thread(target=lambda: first.update(chat.start(Ctx(), _params("st-10", "s-busy"))))

    class SuccessorAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            second_started.set()
            blocker.wait(EVENT_CEILING)
            return super().run_conversation(**kwargs)

    second: dict = {}
    successor = threading.Thread(target=lambda: second.update(chat.start(Ctx(), _params("st-11", "s-busy"))))
    worker.start()
    try:
        assert started.wait(EVENT_CEILING)
        first_cb = registry.get("s-busy")
        assert first_cb is not None
        # The stop leaves the first turn in its tool. The successor must bind a separate Agent and callback.
        chat._run_for({"stream_id": "st-10"}).cancel.set()
        monkeypatch.setattr(chat, "_agent_class", lambda: SuccessorAgent)
        successor.start()
        assert second_started.wait(EVENT_CEILING)
        successor_cb = registry.get("s-busy")
        assert successor_cb is not None and successor_cb is not first_cb
        gate.set()
        worker.join(EVENT_CEILING)
        assert first["status"] == "cancelled"
        assert registry.get("s-busy") is successor_cb
    finally:
        gate.set()
        blocker.set()
        worker.join(EVENT_CEILING)
        if successor.ident is not None:
            successor.join(EVENT_CEILING)
    assert second["status"] == "completed"
    assert "s-busy" not in registry
    assert len(FakeAgent.instances) == 2
    assert FakeAgent.instances[0].cleared == 1  # only its own start cleared it


@pytest.mark.parametrize(
    ("flags", "offered", "can_skip"),
    [
        ({"allow_session": False, "allow_permanent": False, "smart_denied": True}, ["once", "deny"], False),
        ({"allow_session": False}, ["once", "always", "deny"], False),
        ({"allow_permanent": False, "allow_session": True}, ["once", "session", "deny"], None),
        ({"allow_session": False, "allow_permanent": False, "allowed_choices": ["deny"]}, ["deny"], False),
        ({"allow_session": True, "allow_permanent": True}, None, None),
        ({}, None, None),
    ],
)
def test_an_approval_offers_only_the_scopes_the_agent_allows(flags, offered, can_skip) -> None:
    frames: list[tuple[str, dict]] = []
    notify = chat._approval_notifier("s1", lambda event, data: frames.append((event, data)))
    notify({"command": "fill card", "description": "payment", **flags})
    assert [(event, data.get("allowed_choices"), data.get("can_enable_yolo")) for event, data in frames] == [("approval", offered, can_skip)]


def test_an_approval_names_the_tool_call_the_agent_is_holding(monkeypatch) -> None:
    """TAL-1783: the Agent parks on the tool's own thread, so its context still names the call that will be unlocked."""
    import contextvars
    held = contextvars.ContextVar("approval_tool_call_id", default="")
    fake_module(monkeypatch, "tools.approval_context", _approval_tool_call_id=held)
    frames: list[tuple[str, dict]] = []
    notify = chat._approval_notifier("s1", lambda event, data: frames.append((event, data)))
    notify({"command": "outside any call"})
    held.set("call-push")
    notify({"command": "git push"})
    assert [data.get("tool_call_id") for _, data in frames] == [None, "call-push"]


class ClarifyCtx(Ctx):
    def __init__(self):
        super().__init__()
        self.prompted = threading.Event()

    def emit(self, event, data=None):
        super().emit(event, data)
        if event == "clarify":
            self.prompted.set()


def _clarify_turn(monkeypatch, questions: list, answer: str) -> tuple[dict, list]:
    """One turn whose Agent asks ``questions`` with the structured clarify call every supported release makes
    (``clarify_tool``'s ``callback(shown)``); the server answers ``answer``. Returns the frame and the Agent's reply."""
    _patch(monkeypatch)
    fake_module(monkeypatch, "tools.clarify_gateway", get_clarify_timeout=lambda: 42)
    replies: list = []

    class ClarifyingAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            replies.append(self.kwargs["clarify_callback"](questions))
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: ClarifyingAgent)
    ctx = ClarifyCtx()
    worker = threading.Thread(target=lambda: chat.start(ctx, _params("st-clarify")), daemon=True)
    worker.start()
    assert ctx.prompted.wait(EVENT_CEILING)
    frame = next(data for e, data in ctx.frames if e == "clarify")
    run = chat._run_for({"stream_id": "st-clarify"})
    assert run is not None
    with run.lock:
        entry = run.clarify_entries[frame["clarify_id"]]
    entry.result = answer
    entry.event.set()
    worker.join(EVENT_CEILING)
    assert not worker.is_alive()
    return frame, replies


def test_clarify_prompts_advertise_the_agent_timeout(monkeypatch) -> None:
    """The clarify frame carries the timeout the sidecar actually waits (predecessor ``_clarify_timeout_seconds``)."""
    question = {"qid": "q0", "question": "Which env?", "choices": ["dev", "prod"], "choices_offered": ["dev", "prod"], "multi_select": False}
    frame, _ = _clarify_turn(monkeypatch, [question], '{"answers": {"q0": "dev"}}')
    assert frame["timeout_seconds"] == 42
    assert chat._clarify_timeout({}) == 42
    assert chat._clarify_timeout({"clarify_timeout_seconds": 7}) == 7
    assert chat._clarify_timeout({"clarify_timeout_seconds": 0}) == 0


def test_batch_clarify_relays_questions_and_returns_the_answers_envelope(monkeypatch) -> None:
    """TAL-362: the frame has no top-level question; the server's keyed answers reach the Agent as a submitted reply."""
    questions = [
        {"qid": "q0", "id": None, "question": "What sounds best for a quiet evening?", "choices": ["A book (Recommended)", "A movie"], "choices_offered": ["A book", "A movie"], "multi_select": False},
        {"qid": "q1", "id": "snacks", "question": "Which snacks?", "choices": ["Popcorn (Recommended)", "Tea"], "choices_offered": ["Popcorn", "Tea"], "multi_select": True},
    ]
    frame, replies = _clarify_turn(monkeypatch, questions, '{"answers": {"q0": "A movie", "q1": ["Popcorn (Recommended)", "Tea"]}}')
    assert frame["question"] == "" and frame["questions"] == questions and "multi_select" not in frame
    assert replies == [{"answers": {"q0": "A movie", "q1": ["Popcorn (Recommended)", "Tea"]}, "outcome": "submitted"}]


def test_tool_frames_keep_content_args_long_and_render_values_like_the_server() -> None:
    """Predecessor caps: content/diff args keep 4000 chars, incidental args 120."""
    snap = chat._args_snapshot({"path": "/very/long/" + "x" * 300, "note": "n" * 300, "old_string": "o" * 5000})
    assert len(snap["path"]) == 311 and not snap["path"].endswith("...")
    assert snap["note"].endswith("...") and len(snap["note"]) == 123
    assert len(snap["old_string"]) == 4003
    # A non-string argument is rendered by the server's rule for the parsed JSON a persisted call carries (Python
    # str() shapes, JavaScript number text), so a call shows one target live and after reload. The same cases are
    # pinned in the server's tool-display.test.ts.
    cases = [
        (1.0, "1"), (3, "3"), (1.5, "1.5"), (-0.0, "0"), (1e21, "1e+21"), (1e20, "100000000000000000000"), (1e-7, "1e-7"),
        (0.000001, "0.000001"), (2**60, "1152921504606847000"), (1.5e-10, "1.5e-10"), (True, "True"), (None, "None"),
        ([1.0, "it's", None, {"a": 1.5, "b": True}], "[1, \"it's\", None, {'a': 1.5, 'b': True}]"),
        (["tab\there", 'q"uote'], "['tab\\there', 'q\"uote']"),
    ]
    for value, shown in cases:
        assert chat._args_snapshot({"task": value}) == {"task": shown}, value


def test_tool_previews_come_from_output_result_or_error() -> None:
    assert chat._snippet('{"output": "hello", "extra": "x"}') == "hello"
    assert chat._snippet({"error": "boom"}) == "boom"
    assert chat._snippet("a" * 5000) == "a" * 4000
    multimodal = {"_multimodal": True, "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}], "text_summary": "Image attached."}
    assert chat._snippet(multimodal) == "Image attached."


def test_a_delegation_reports_its_total_cost_only_when_every_child_priced_its_run() -> None:
    assert chat._delegation_cost_usd("delegate_task", {"results": [{"cost_usd": 0.5}, {"cost_usd": 0.25}]}) == 0.75
    assert chat._delegation_cost_usd("delegate_task", {"results": [{"cost_usd": 0.5}, {"cost_status": "unknown"}]}) is None
    assert chat._delegation_cost_usd("read_file", {"results": [{"cost_usd": 1}]}) is None


def test_tool_complete_ships_the_raw_result_and_no_error_decision(monkeypatch) -> None:
    """The server decides failure from ``raw_result``: a parsed dict (strings capped), else the capped text."""
    _patch(monkeypatch)
    results = [
        {"exit_code": 2, "output": "o" * 5000, "items": list(range(10_000)), "empty": {}},
        '{"error": "boom", "nested": {"text": "' + "n" * 5000 + '"}}',
        "plain " + "p" * 5000,
        None,
        {**{f"k{i}": i for i in range(100)}, "exit_code": 7},
    ]

    class ToolAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            for i, result in enumerate(results):
                self.kwargs["tool_start_callback"](f"t{i}", "terminal", {"command": "x"})
                self.kwargs["tool_complete_callback"](f"t{i}", "terminal", {"command": "x"}, result)
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: ToolAgent)
    ctx = Ctx()
    assert chat.start(ctx, _params("st-raw"))["status"] == "completed"
    frames = [data for event, data in ctx.frames if event == "tool_complete"]
    assert [frame["tid"] for frame in frames] == ["t0", "t1", "t2", "t3", "t4"]
    assert all("is_error" not in frame for frame in frames)
    # Bounded: top-level fields only, nested values as capped JSON text, at most 64 fields.
    assert frames[0]["raw_result"] == {"exit_code": 2, "output": "o" * 4000, "items": json.dumps(list(range(10_000)))[:4000], "empty": {}}
    assert frames[1]["raw_result"] == {"error": "boom", "nested": json.dumps({"text": "n" * 5000})[:4000]}
    assert len(frames[4]["raw_result"]) == 65 and frames[4]["raw_result"]["exit_code"] == 7
    assert frames[2]["raw_result"] == ("plain " + "p" * 5000)[:4000]
    assert frames[3]["raw_result"] == ""


def test_a_reused_call_id_is_announced_as_a_new_call_once_the_first_completed(monkeypatch) -> None:
    """TAL-3616: the Agent hands out ``c1`` again once a compaction dropped the call that had it; a repeated start or
    completion of one call stays one frame."""
    _patch(monkeypatch)

    class ReusingAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            for path in ("first", "second"):
                for _ in range(2):
                    self.kwargs["tool_start_callback"]("c1", "read_file", {"path": path})
                for _ in range(2):
                    self.kwargs["tool_complete_callback"]("c1", "read_file", {"path": path}, path)
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: ReusingAgent)
    ctx = Ctx()
    assert chat.start(ctx, _params("st-reused"))["status"] == "completed"
    assert [(event, data["tid"], data["args"]["path"]) for event, data in ctx.frames if event in ("tool", "tool_complete")] == [
        ("tool", "c1", "first"), ("tool_complete", "c1", "first"), ("tool", "c1", "second"), ("tool_complete", "c1", "second"),
    ]


def test_raw_result_keeps_the_fields_the_shape_rule_reads(monkeypatch) -> None:
    """TAL-1261: a ``results`` batch stays a list of bounded items and ``status`` is kept past the field cap, so the server's
    live outcome matches the settled one (an all-interrupted ``delegate_task`` fails)."""
    _patch(monkeypatch)
    results = [
        json.dumps({"results": [{"task_index": 0, "error": "interrupted", "summary": "s" * 5000}, {"task_index": 1, "error": {"message": "interrupted"}}, '{"error": "as text"}', 7]}),
        {**{f"k{i}": i for i in range(100)}, "status": "failed", "results": [{**{f"f{i}": i for i in range(40)}, "error": "x"}] * 100},
        {"results": [{"error": "x"}] * 80 + [{"error": " "}, {"summary": "done"}, {"error": "x"}]},
    ]

    class BatchAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            for i, result in enumerate(results):
                self.kwargs["tool_start_callback"](f"t{i}", "delegate_task", {"tasks": []})
                self.kwargs["tool_complete_callback"](f"t{i}", "delegate_task", {"tasks": []}, result)
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: BatchAgent)
    ctx = Ctx()
    assert chat.start(ctx, _params("st-batch"))["status"] == "completed"
    frames = [data for event, data in ctx.frames if event == "tool_complete"]
    assert frames[0]["raw_result"] == {"results": [
        {"task_index": 0, "error": "interrupted", "summary": "s" * 400},
        {"task_index": 1, "error": json.dumps({"message": "interrupted"})},
        '{"error": "as text"}', "7",
    ]}
    batch = frames[1]["raw_result"]
    assert batch["status"] == "failed"
    # Bounded: at most 64 items of at most 16 fields each, plus the item's own outcome fields.
    assert len(batch["results"]) == 64 and all(len(item) == 17 and item["error"] == "x" for item in batch["results"])
    # Past the cap, the first item without an error still rides along, so a long batch is judged like the whole one.
    assert frames[2]["raw_result"] == {"results": [{"error": "x"}] * 64 + [{"error": " "}]}


def test_the_call_arguments_reach_the_server_bounded_like_its_result(monkeypatch) -> None:
    """TAL-2335: ``raw_args`` keeps a batch's ``operations`` as JSON text, which the display ``args`` snapshot cuts."""
    _patch(monkeypatch)
    operations = [{"action": "add", "content": "Prefers Postgres"}, {"action": "remove", "old_text": "Lives in Oslo"}]

    class MemoryAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            self.kwargs["tool_start_callback"]("t0", "memory", {"target": "user", "operations": operations})
            self.kwargs["tool_complete_callback"]("t0", "memory", {"target": "user", "operations": operations}, json.dumps({"success": True}))
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: MemoryAgent)
    ctx = Ctx()
    assert chat.start(ctx, _params("st-args"))["status"] == "completed"
    complete = dict(ctx.frames)["tool_complete"]
    assert complete["raw_args"] == {"target": "user", "operations": json.dumps(operations)}
    assert complete["args"]["operations"] != json.dumps(operations)


def test_a_result_diff_reaches_the_server_whole(monkeypatch) -> None:
    """TAL-448: a result's string ``diff`` travels whole as ``result_diff``; other results carry none."""
    _patch(monkeypatch)
    diff = "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+" + "b" * 5000 + "\n"
    results = [json.dumps({"success": True, "diff": diff}), {"diff": diff}, json.dumps({"bytes_written": 3}), "plain", {"diff": 3}]

    class EditAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            for i, result in enumerate(results):
                self.kwargs["tool_start_callback"](f"t{i}", "patch", {"path": "x"})
                self.kwargs["tool_complete_callback"](f"t{i}", "patch", {"path": "x"}, result)
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: EditAgent)
    ctx = Ctx()
    assert chat.start(ctx, _params("st-diff"))["status"] == "completed"
    frames = [data for event, data in ctx.frames if event == "tool_complete"]
    assert [frame.get("result_diff") for frame in frames] == [diff, diff, None, None, None]
    assert len(frames[0]["raw_result"]["diff"]) == 4000


@pytest.mark.parametrize("todo_name", ["todo_list", "todo"])
def test_usage_changes_and_the_full_todo_result_reach_the_server(monkeypatch, todo_name) -> None:
    """TAL-397: a counter change is reported before the next content frame; the todo tool's result travels whole.

    TAL-889: the Agent reports the canonical ``todo_list``; the legacy ``todo`` alias still matches."""
    _patch(monkeypatch)
    todo = json.dumps({"todos": [{"id": str(i), "content": "c" * 200, "status": "pending"} for i in range(40)], "summary": {"total": 40}})

    class MeteredAgent(FakeAgent):
        session_prompt_tokens = 0
        session_completion_tokens = 0
        session_estimated_cost_usd = None

        def run_conversation(self, **kwargs):
            self.kwargs["stream_delta_callback"]("a")
            self.session_prompt_tokens, self.session_completion_tokens, self.session_estimated_cost_usd = 100, 10, 0.5
            self.kwargs["tool_start_callback"]("t1", todo_name, {})
            self.kwargs["tool_complete_callback"]("t1", todo_name, {}, todo)
            self.kwargs["stream_delta_callback"]("b")
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: MeteredAgent)
    ctx = Ctx()
    assert chat.start(ctx, _params("st-meter"))["status"] == "completed"
    events = [event for event, _ in ctx.frames if event not in ("steer_pending", "notices_reset")]
    assert events == ["token", "usage", "tool", "tool_complete", "token"]
    assert dict(ctx.frames)["usage"] == {"prompt_tokens": 100, "completion_tokens": 10, "cache_read_tokens": 0, "cache_write_tokens": 0, "estimated_cost_usd": 0.5, "cost_status": None}
    complete = dict(ctx.frames)["tool_complete"]
    assert complete["todo_result"] == todo
    assert len(complete["raw_result"]["todos"]) == 4000


def test_fast_tokens_are_batched_before_pipe_writes_and_snapshots(monkeypatch) -> None:
    _patch(monkeypatch)
    clock = [0.0]
    monkeypatch.setattr(chat, "time", types.SimpleNamespace(monotonic=lambda: clock[0]))
    snapshots = []
    usage = chat._usage
    monkeypatch.setattr(chat, "_usage", lambda agent: (snapshots.append(clock[0]), usage(agent))[1])
    stdout = io.BytesIO()
    ctx = CallContext(RpcServer({}, stdout=stdout), 1, "chat.start")
    tokens = [f"{i}🙂" for i in range(100)]

    class BurstAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            for i, token in enumerate(tokens):
                clock[0] = i * 0.00005
                self.kwargs["stream_delta_callback"](token)
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: BurstAgent)
    assert chat.start(ctx, _params("st-burst"))["status"] == "completed"
    frames = [json.loads(line)["params"] for line in stdout.getvalue().splitlines()]
    text_frames = [frame for frame in frames if frame["event"] == "token"]
    assert len(text_frames) <= 2
    assert "".join(frame["data"]["text"] for frame in text_frames) == "".join(tokens)
    assert len(snapshots) <= 4  # Initial/final usage plus at most two emitted batches.
    assert [frame["seq"] for frame in frames] == list(range(1, len(frames) + 1))


def test_token_batches_flush_at_deadline_and_before_tool_frames(monkeypatch) -> None:
    _patch(monkeypatch)
    clock = [0.0]
    monkeypatch.setattr(chat, "time", types.SimpleNamespace(monotonic=lambda: clock[0]))
    ctx = Ctx()

    class StreamingAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            token = self.kwargs["stream_delta_callback"]
            token("a")
            token("b")
            clock[0] = 0.016
            token("c")
            assert [data["text"] for event, data in ctx.frames if event == "token"] == ["a", "bc"]
            token("d")
            self.kwargs["tool_start_callback"]("t1", "terminal", {})
            assert [event for event, _ in ctx.frames if event in ("token", "tool")] == ["token", "token", "token", "tool"]
            token("e")
            token("f")
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: StreamingAgent)
    assert chat.start(ctx, _params("st-deadline"))["status"] == "completed"
    assert [data["text"] for event, data in ctx.frames if event == "token"] == ["a", "bc", "d", "ef"]


def test_a_buffered_token_reaches_the_server_during_provider_silence(monkeypatch) -> None:
    """TAL-1720: a token held by the 16 ms batch goes out on the watcher's timer, with no later callback to carry it."""
    _patch(monkeypatch)
    arrived = threading.Event()
    held = {}

    class Watching(Ctx):
        def emit(self, event, data=None):
            super().emit(event, data)
            if event == "token" and "second" in data["text"]:
                arrived.set()

    class SilentAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            token = self.kwargs["stream_delta_callback"]
            token("first")
            token("second")
            # The provider goes quiet: no further callback, so only the watcher can send the held token.
            held["during_silence"] = arrived.wait(EVENT_CEILING)
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: SilentAgent)
    assert chat.start(Watching(), _params("st-silence"))["status"] == "completed"
    assert held["during_silence"]


def test_reasoning_deltas_batch_and_keep_their_order_around_tokens(monkeypatch) -> None:
    """TAL-1720: reasoning shares the 16 ms buffer through both Agent callbacks; a type change flushes the previous type."""
    _patch(monkeypatch)
    monkeypatch.setattr(chat, "time", types.SimpleNamespace(monotonic=lambda: 0.0))
    deltas = [f"r{i} " for i in range(50)]
    ctx = Ctx()

    class ThinkingAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            for delta in deltas:
                self.kwargs["reasoning_callback"](delta)
            self.kwargs["tool_progress_callback"]("reasoning.available", None, "summary")
            self.kwargs["stream_delta_callback"]("answer")
            self.kwargs["reasoning_callback"]("again")
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: ThinkingAgent)
    assert chat.start(ctx, _params("st-reasoning"))["status"] == "completed"
    frames = [(event, data["text"]) for event, data in ctx.frames if event in ("reasoning", "token")]
    assert frames == [("reasoning", "r0 "), ("reasoning", "".join(deltas[1:]) + "summary"), ("token", "answer"), ("reasoning", "again")]


@pytest.mark.parametrize(
    ("name", "result", "expected"),
    [
        ("delegate_task", json.dumps({"output": "x" * 1_000_000, "diff": "d", "results": [{"cost_usd": 0.5}]}),
         {"preview": "x" * 4000, "result_diff": "d", "cost_usd": 0.5}),
        ("terminal", json.dumps({"exit_code": 0, "stdout": "y" * 1_000_000}), {}),
        ("terminal", json.dumps(["z" * 1_000_000]), {}),
    ],
    ids=["object", "object-without-preview-field", "array"],
)
def test_a_tool_completion_decodes_its_result_once(monkeypatch, name, result, expected) -> None:
    """TAL-1720: a large result is decoded once for every field of its completion frame, including an edit's metadata."""
    _patch(monkeypatch)
    monkeypatch.setattr(chat, "_edit_snapshot", lambda *args: object())
    fake_module(monkeypatch, "agent.display", extract_edit_diff=lambda *a, **k: None)
    decoded = []
    loads = json.loads
    monkeypatch.setattr(json, "loads", lambda text, *a, **k: (decoded.append(text) if text == result else None, loads(text, *a, **k))[1])
    ctx = Ctx()

    class ToolAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            self.kwargs["tool_start_callback"]("t1", name, {})
            self.kwargs["tool_complete_callback"]("t1", name, {}, result)
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: ToolAgent)
    assert chat.start(ctx, _params("st-parse"))["status"] == "completed"
    complete = dict(ctx.frames)["tool_complete"]
    assert len(decoded) == 1
    # The frame is what each separate decode produced: no output field keeps the raw text, never a repr of the object.
    assert complete["preview"] == expected.get("preview", result[:4000])
    assert {key: complete[key] for key in ("result_diff", "cost_usd") if key in complete} == {k: v for k, v in expected.items() if k != "preview"}
    assert isinstance(complete["raw_result"], dict) == result.startswith("{")


@pytest.mark.parametrize("exit_kind", ["completed", "cancelled", "error"])
def test_pending_tokens_flush_before_the_rpc_terminal_response(monkeypatch, exit_kind) -> None:
    _patch(monkeypatch)
    monkeypatch.setattr(chat, "time", types.SimpleNamespace(monotonic=lambda: 0.0))

    class ExitingAgent(FakeAgent):
        def run_conversation(self, **kwargs):
            self.kwargs["stream_delta_callback"]("first")
            self.kwargs["stream_delta_callback"]("last")
            if exit_kind == "error":
                raise RpcError("synthetic failure")
            if exit_kind == "cancelled":
                ctx.cancel_event.set()
            return super().run_conversation(**kwargs)

    monkeypatch.setattr(chat, "_agent_class", lambda: ExitingAgent)
    stdout = io.BytesIO()
    server = RpcServer({"chat.start": chat.start}, stdout=stdout)
    ctx = CallContext(server, 1, "chat.start")
    server._dispatch({"id": 1, "method": "chat.start", "params": _params("st-exit")}, ctx)
    frames = [json.loads(line) for line in stdout.getvalue().splitlines()]
    assert frames[-1].get("id") == 1
    assert "".join(frame["params"]["data"]["text"] for frame in frames[:-1] if frame["params"]["event"] == "token") == "firstlast"
    assert frames[-1]["result"]["status"] == exit_kind


def test_a_profile_toolset_change_builds_a_fresh_agent(monkeypatch) -> None:
    _patch(monkeypatch)
    chat.start(Ctx(), _params("st-1", "toolsets"))
    assert FakeAgent.instances[0].kwargs["enabled_toolsets"] == ["file", "web"]
    monkeypatch.setattr(chat, "_profile_toolsets", lambda cfg=None: ["file"])
    chat.start(Ctx(), _params("st-2", "toolsets"))
    assert len(FakeAgent.instances) == 2 and FakeAgent.instances[1].kwargs["enabled_toolsets"] == ["file"]
    chat._AGENT_CACHE.clear()


def test_the_agents_failed_and_partial_results_reach_the_server(monkeypatch) -> None:
    """TAL-506: the pinned Agent reports a failed turn with ``failed``/``partial``/``compression_exhausted`` (never
    ``status``), after text already streamed and with the turn's messages; the sidecar forwards them and fails the turn."""
    _patch(monkeypatch)
    from conftest import assert_matches

    history = [{"role": "user", "content": "hi"}, {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "terminal", "arguments": "{}"}}]}]
    outcomes = {
        # `_billing_failure_result`: failed, with the provider's summary as `error`.
        "billing": {"final_response": "Out of credits.", "messages": history, "completed": False, "failed": True, "error": "HTTP 402: insufficient credits"},
        # `OverflowVerdict.fail_turn`: failed and partial, compression exhausted, `error` mirrors the site copy.
        "overflow": {"final_response": "The conversation no longer fits.", "messages": history, "completed": False, "failed": True, "partial": True, "compression_exhausted": True, "error": "The conversation no longer fits."},
        # `turn_tool_validation._partial_exit`: partial but not failed.
        "truncated": {"final_response": "Stopped after invalid tool calls.", "messages": history, "completed": False, "partial": True, "error": "Stopped after invalid tool calls."},
    }

    class FailingAgent(FakeAgent):
        outcome: dict = {}

        def run_conversation(self, **kwargs):
            self.kwargs["stream_delta_callback"]("Partial answer")
            return dict(FailingAgent.outcome)

    monkeypatch.setattr(chat, "_agent_class", lambda: FailingAgent)
    results = {}
    for name, outcome in outcomes.items():
        FailingAgent.outcome = outcome
        ctx = Ctx()
        results[name] = chat.start(ctx, _params(f"st-{name}", f"s-{name}"))
        assert ("token", {"text": "Partial answer"}) in ctx.frames
        assert_matches("chat.start", results[name])
    assert {k: (r["status"], r.get("failed"), r.get("partial"), r.get("compression_exhausted"), r["error"]) for k, r in results.items()} == {
        "billing": ("error", True, False, False, "HTTP 402: insufficient credits"),
        "overflow": ("error", True, True, True, "The conversation no longer fits."),
        "truncated": ("completed", False, True, False, "Stopped after invalid tool calls."),
    }
    assert all(r["token_sent"] and r["messages"] == history for r in results.values())
