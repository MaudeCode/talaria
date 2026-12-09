"""TAL-258: the handoff dock's sidecar methods against the pinned Agent: ``aux.complete`` asking an explicit model
(reasoning off, no tools, the provider's ``finish_reason``) through a stub OpenAI-compatible endpoint, and
``state_db.append_message`` through the Agent's ``SessionDB``."""

from __future__ import annotations

import json
import sqlite3
import subprocess
import textwrap
from contextlib import closing

import pytest

from conftest import AGENT_DIR, AGENT_PYTHON, FakeModel, SidecarProcess, answer_completion, assert_matches, isolated_env, requires_agent, serve_model

pytestmark = requires_agent


class _Stub(FakeModel):
    bodies: list[dict] = []

    def answer(self, body: dict) -> None:
        _Stub.bodies.append(body)
        stream = bool(body.get("stream"))
        answer_completion(self, [{"role": "assistant", "content": "- You decided to ship"}], "length", stream=stream,
                          usage=None if stream else {"prompt_tokens": 3, "completion_tokens": 5, "total_tokens": 8})


@pytest.fixture
def llm():
    _Stub.bodies = []
    with serve_model(_Stub) as url:
        yield url


PROMPT = [{"role": "system", "content": "Summarize."}, {"role": "user", "content": "Conversation transcript:\nship it?\nyes"}]


def test_an_explicit_model_answers_with_its_finish_reason_reasoning_off_and_no_tools(hermes_home, llm) -> None:
    (hermes_home / "config.yaml").write_text(f"model:\n  provider: custom\n  default: stub-model\n  base_url: {llm}\n  api_key: sk-stub\n")
    proc = SidecarProcess(hermes_home)
    try:
        params = {"profile_home": str(hermes_home), "task": "handoff_summary", "messages": PROMPT, "model": "stub-model", "provider": "custom", "max_tokens": 700, "temperature": 0.2}
        result = proc.result("aux.complete", params, timeout=60)
        assert_matches("aux.complete", result)
        assert result["text"] == "- You decided to ship"
        assert result["finish_reason"] == "length"
        assert result["model"] == "stub-model"
        (body,) = _Stub.bodies
        assert body["model"] == "stub-model"
        assert body["messages"] == PROMPT
        assert not body.get("tools")
        assert body["reasoning_effort"] == "none"
    finally:
        proc.close()


def test_an_explicit_model_without_a_credential_is_credential_missing(hermes_home) -> None:
    (hermes_home / "config.yaml").write_text("model:\n  provider: openrouter\n  default: openai/gpt-5\n")
    proc = SidecarProcess(hermes_home)
    try:
        message, _ = proc.call("aux.complete", {"profile_home": str(hermes_home), "task": "handoff_summary", "messages": PROMPT, "model": "openai/gpt-5", "provider": "openrouter", "max_tokens": 700}, timeout=60)
        assert message["error"]["data"]["condition"] == "credential_missing", message
    finally:
        proc.close()


def _seed(home, session_id: str) -> None:
    script = textwrap.dedent(
        f"""
        from hermes_state import SessionDB
        from pathlib import Path
        db = SessionDB(db_path=Path({str(home / "state.db")!r}))
        db.create_session(session_id={session_id!r}, source="telegram")
        db.append_message({session_id!r}, "user", "Need help")
        db.close()
        """
    )
    subprocess.run([AGENT_PYTHON, "-c", script], env=isolated_env(home, PYTHONPATH=str(AGENT_DIR)), check=True, timeout=60)


def test_append_message_writes_one_row_and_bumps_message_count(hermes_home) -> None:
    _seed(hermes_home, "gw-1")
    card = json.dumps({"_handoff_summary_card": True, "session_id": "gw-1", "summary": "- Ship it."})
    proc = SidecarProcess(hermes_home)
    try:
        params = {"profile_home": str(hermes_home), "session_id": "gw-1", "role": "tool", "content": card, "tool_name": "handoff_summary", "timestamp": 1234.5}
        result = proc.result("state_db.append_message", params)
        assert_matches("state_db.append_message", result)
        assert result == {"ok": True}
    finally:
        proc.close()
    with closing(sqlite3.connect(hermes_home / "state.db")) as db:
        rows = db.execute("SELECT role, content, tool_name, timestamp FROM messages WHERE session_id = 'gw-1' ORDER BY id").fetchall()
        count = db.execute("SELECT message_count FROM sessions WHERE id = 'gw-1'").fetchone()[0]
    assert rows == [("user", "Need help", None, rows[0][3]), ("tool", card, "handoff_summary", 1234.5)]
    assert count == 2
