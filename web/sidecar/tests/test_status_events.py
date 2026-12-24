"""``chat.start`` turns the Agent's ``status_callback(kind, message)`` lines into the compression span, fallback
warnings, and the captured terminal error. The table holds the pinned Agent's real status strings (its
``conversation_compression`` templates, ``turn_overflow``, ``turn_recovery``, ``turn_api_error``)."""

from __future__ import annotations

import importlib
import json
import subprocess
import sys
from types import SimpleNamespace

import pytest

from conftest import AGENT_DIR, AGENT_PYTHON, fake_module, isolated_env, requires_agent
from test_chat_turn import Ctx, FakeAgent, _params, _patch
from talaria_sidecar.methods import chat
from talaria_sidecar.methods.chat import _status_events

CASES = [
    # The authoritative start marker and its heartbeat; pre-API, 413, and too-large compression.
    ("lifecycle", "🗜️ Compacting context — summarizing earlier conversation so I can continue...", ["compressing"]),
    ("lifecycle", "🗜️ Compacting context — still summarizing earlier conversation so I can continue...", ["compressing"]),
    ("lifecycle", "📦 Pre-API compression: ~123,456 tokens near the context/output limit. Compacting before the next model call.", ["compressing"]),
    ("lifecycle", "🗜️ Context too large (~250,000 tokens) — compressing (1/3)...", ["compressing"]),
    ("lifecycle", "⚠️  Request payload too large (413) — compression attempt 1/3...", ["compressing"]),
    # Preflight and idle notices precede the "Compacting context" line only when compression actually proceeds.
    ("lifecycle", "📦 Preflight compression: ~120,000 tokens >= 100,000 threshold. This may take a moment.", []),
    ("lifecycle", "💤 Resumed after 3600s idle — compacting ~120,000 tokens before continuing.", []),
    # Skips never start compression.
    ("lifecycle", "Skipping Hermes preflight compression for codex app-server (mode=thread); Hermes will not start thread compaction here.", []),
    ("lifecycle", "Skipping preflight compression: same-session cooldown active", []),
    # Post-compression retry chatter is neither a start nor a provider fallback.
    ("lifecycle", "🗜️ Compressed 30 → 12 messages, retrying...", []),
    ("lifecycle", "🗜️ Compressed ~250,000 → ~120,000 tokens, retrying...", []),
    ("lifecycle", "🗜️ Compressed 1,000,000 → 500,000 payload bytes, retrying...", []),
    ("lifecycle", "🗜️ Context reduced to 120,000 tokens (was 250,000), retrying...", []),
    ("lifecycle", "📐 Compression could not reduce the request further — removed retained vision payloads and retrying...", []),
    ("lifecycle", "⚠️  Session compressed 2 times — accuracy may degrade. Consider /new to start fresh.", []),
    # TAL-1006: the Agent's terminal edge of a started compaction closes the compressing span.
    ("compacted", "✓ Context compaction complete — continuing turn...", ["compression_finished"]),
    # Provider retries, rate limits, and fallbacks.
    ("lifecycle", "⏱️ Rate limited. Waiting 2.0s (attempt 1/3)...", ["warning"]),
    ("lifecycle", "⏳ Retrying in 2.0s (attempt 1/3)...", ["warning"]),
    ("lifecycle", "⚠️ Max retries (3) exhausted — trying fallback...", ["warning"]),
    ("lifecycle", "⚠️ Model returning empty responses — switching to fallback provider...", ["warning"]),
    (
        "warn",
        "⚠ Context is over the compression threshold (~120,000 tokens >= 100,000) but compression is currently blocked "
        "(cooldown: 60s). The model may stop responding. Run /new to start a fresh session or /compress to retry immediately.",
        ["warning"],
    ),
    # Agent v0.23.2 sends actionable compression notices at warn severity; no retry or fallback word needed.
    ("warn", "⚠️  Session compressed 2 times — accuracy may degrade. Consider /new to start fresh.", ["warning"]),
    # A non-retryable provider error is the turn's terminal cause; announcing a fallback also warns.
    ("lifecycle", "⚠️ Non-retryable error (HTTP 400) — trying fallback...", ["terminal_error", "warning"]),
    ("lifecycle", "❌ Non-retryable error (HTTP 400): invalid model format or no credentials", ["terminal_error"]),
    ("lifecycle", "❌ API failed after 1 retries: endpoint unavailable", ["warning"]),
    (" Lifecycle ", "⚠️ Connection interrupted", ["warning"]),
    ("lifecycle", "⚠ Connection interrupted", ["warning"]),
    ("lifecycle", "❌ Endpoint unavailable", ["warning"]),
    ("lifecycle", "Connection interrupted", []),
    ("tool", "⚠️ Connection interrupted", []),
    ("lifecycle", "Quoted text contains ⚠️", []),
    ("lifecycle", "", []),
    # TAL-3324: a job card's outcome is its own line, whatever words the job names use.
    ("schedule_outcome", 'Saved: "Retry the backup" · Left out: "Rate limit report"', ["schedule_outcome"]),
]


class CompactionProgressText(str):
    """Stand-in for the Agent's mark on real compaction progress."""


def _stand_in_compaction_classifier(monkeypatch) -> None:
    """The Agent's ``agent.conversation_compression.compaction_status_kind`` for tests without the Agent's dependencies:
    only a marked lifecycle line is compaction progress."""
    fake_module(monkeypatch, "agent.conversation_compression", compaction_status_kind=lambda kind, text: (
        "compacting" if kind == "lifecycle" and isinstance(text, CompactionProgressText) and text.strip() else str(kind)))


@pytest.mark.parametrize(("kind", "message", "expected"), CASES, ids=[message[:48] for _kind, message, _expected in CASES])
def test_status_events_classify_the_agents_real_status_lines(monkeypatch, kind, message, expected):
    _stand_in_compaction_classifier(monkeypatch)
    assert _status_events(kind, message) == expected


@pytest.fixture
def pinned_stream_diag(monkeypatch):
    """The pinned ``agent.stream_diag`` imported as part of its package, as production loads it; v0.22.6 imports a
    sibling lazily. Other tests install fake ``agent.*`` modules, so those are set aside and restored afterwards."""
    def agent_modules():
        return {name: module for name, module in sys.modules.items() if name == "agent" or name.startswith("agent.")}

    saved = agent_modules()
    for name in saved:
        del sys.modules[name]
    monkeypatch.syspath_prepend(str(AGENT_DIR))
    try:
        yield importlib.import_module("agent.stream_diag")
    finally:
        for name in agent_modules():
            del sys.modules[name]
        sys.modules.update(saved)


@pytest.mark.skipif(AGENT_DIR is None, reason="pinned Hermes Agent checkout not found")
@pytest.mark.parametrize("mid_tool_call", [False, True], ids=["response", "tool-call"])
def test_pinned_stream_diagnostics_reach_warning_frames(pinned_stream_diag, monkeypatch, tmp_path, mid_tool_call):
    diagnostics = pinned_stream_diag
    lines = []
    agent = SimpleNamespace(
        provider="custom", base_url="https://provider.invalid/v1",
        _buffer_diagnostic_status=lines.append,
        _touch_activity=lambda message: None,
    )
    for attempt in (1, 2):
        diagnostics.emit_stream_drop(agent, error=ConnectionError("stream closed"), attempt=attempt,
                                     max_attempts=3, mid_tool_call=mid_tool_call)
    assert len(lines) == 2
    lines.append(diagnostics.connect_exhausted_notice(ConnectionError("stream closed"), attempts=3, base_url=agent.base_url))

    _stand_in_compaction_classifier(monkeypatch)
    _patch(monkeypatch)

    def run_conversation(self, **kwargs):
        for line in lines:
            self.kwargs["status_callback"]("lifecycle", line)
        return {"final_response": "", "messages": []}

    monkeypatch.setattr(FakeAgent, "run_conversation", run_conversation)
    ctx = Ctx()
    result = chat.start(ctx, {**_params("diagnostic-stream", "diagnostic-session"), "profile_home": str(tmp_path)})
    assert result["status"] == "completed", result
    assert [data for event, data in ctx.frames if event == "warning"] == [
        {"type": "fallback", "message": line} for line in lines
    ]


def test_a_schedule_outcome_reaches_the_chat_as_a_notice_that_expires(monkeypatch, tmp_path):
    """TAL-3324: Agent v1.1.0 says what a turn-end job card saved once, on the turn's status line."""
    line = 'Saved: "Pay rent" · Left out: "Water plants"'
    _patch(monkeypatch)

    def run_conversation(self, **kwargs):
        self.kwargs["status_callback"]("schedule_outcome", line)
        return {"final_response": "", "messages": []}

    monkeypatch.setattr(FakeAgent, "run_conversation", run_conversation)
    ctx = Ctx()
    result = chat.start(ctx, {**_params("outcome-stream", "outcome-session"), "profile_home": str(tmp_path)})
    assert result["status"] == "completed", result
    [notice] = [data for event, data in ctx.frames if event == "notice"]
    assert (notice["text"], notice["level"], notice["kind"], notice["lapses_with_agent"]) == (line, "info", "ttl", False)
    assert notice["ttl_ms"] > 0


def test_marked_compaction_progress_and_compression_warnings_reach_their_frames(monkeypatch, tmp_path):
    """TAL-2290: the callback classifies the Agent's own object, so a context engine's reworded progress still opens
    the span, and a warn-severity notice about compression warns without opening one. The stand-in mirrors the
    Agent's ``CompactionProgressText`` and ``compaction_status_kind``."""
    _stand_in_compaction_classifier(monkeypatch)
    warning = "⚠️  Session compressed 2 times — accuracy may degrade. Consider /new to start fresh."
    _patch(monkeypatch)

    def run_conversation(self, **kwargs):
        status = self.kwargs["status_callback"]
        status("warn", warning)
        status("lifecycle", CompactionProgressText("Rebuilding older context"))
        status("compacted", "✓ Context compaction complete — continuing turn...")
        return {"final_response": "", "messages": []}

    monkeypatch.setattr(FakeAgent, "run_conversation", run_conversation)
    ctx = Ctx()
    result = chat.start(ctx, {**_params("marked-progress", "marked-session"), "profile_home": str(tmp_path)})
    assert result["status"] == "completed", result
    assert [(event, data) for event, data in ctx.frames if event in ("warning", "compressing", "compression_finished")] == [
        ("warning", {"type": "fallback", "message": warning}),
        ("compressing", {"session_id": "marked-session", "message": "Compressing context"}),
        ("compression_finished", {"session_id": "marked-session"}),
    ]


#: The pinned release's own compaction status producer, classified on the Agent's interpreter as production runs it.
PINNED_COMPACTION_PROBE = r'''
import json, sys
from types import SimpleNamespace
sys.path.append(sys.argv[1])
from agent import conversation_compression
from agent.context_engine import automatic_compaction_status_message
from talaria_sidecar.methods.chat import _status_events

engine = SimpleNamespace(get_automatic_compaction_status_message=lambda **context: sys.argv[2] or context["default_message"])
status = automatic_compaction_status_message(engine, phase="compress", default_message=conversation_compression.COMPACTION_STATUS)
print(json.dumps({"events": _status_events("lifecycle", status)}))
'''


@requires_agent
@pytest.mark.parametrize("engine_text", ["", "Rebuilding older context"], ids=["default", "custom-engine"])
def test_pinned_compaction_progress_opens_the_span(tmp_path, engine_text):
    """The pinned release's default compaction line and a context engine's reworded line both open the span by their
    progress mark."""
    home = tmp_path / "hermes"
    home.mkdir()
    run = subprocess.run([AGENT_PYTHON, "-c", PINNED_COMPACTION_PROBE, str(AGENT_DIR), engine_text],
                         env=isolated_env(home), capture_output=True, text=True, timeout=90)
    assert run.returncode == 0, run.stderr[-4000:]
    probe = json.loads(run.stdout.strip().splitlines()[-1])
    assert probe["events"] == ["compressing"]


def test_network_wait_deduplicates_callbacks_and_clears_on_recovery_or_limit(monkeypatch):
    """Agent v1.0.8 announces on both callbacks, but only lifecycle reports the outcome."""
    _stand_in_compaction_classifier(monkeypatch)
    _patch(monkeypatch)
    notice = ("🌐 Waiting for network — can't reach api.example.test:443. The turn continues by itself "
              "when it's back (up to 360 min)")

    def run_conversation(self, **kwargs):
        status, thinking = self.kwargs["status_callback"], self.kwargs["thinking_callback"]
        status("lifecycle", notice)
        thinking(notice)
        status("lifecycle", "🌐 Network back after 8s — continuing.")
        status("lifecycle", notice)
        status("lifecycle", "🌐 Network back after 2s — continuing.")
        thinking(notice + "; send /stop to cancel")
        status("lifecycle", "🌐 Network wait limit reached after 360 min — giving up the wait.")
        return {"final_response": "", "messages": []}

    monkeypatch.setattr(FakeAgent, "run_conversation", run_conversation)
    ctx = Ctx()
    assert chat.start(ctx, _params("network-wait"))["status"] == "completed"
    wait = {"phase": "network_wait", "host": "api.example.test", "port": 443, "limit_minutes": 360}
    assert [data["phase"] for event, data in ctx.frames if event == "provider_phase"] == [wait, None] * 3
