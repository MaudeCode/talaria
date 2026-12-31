"""TAL-529: a Web turn's Agent writes the conversation to the profile's state.db under the Web session id, and an agent
rebuilt after a sidecar restart continues a compressed session on its live tip. Real sidecar, pinned Agent, and a stub
OpenAI-compatible endpoint."""

from __future__ import annotations

import json
import sqlite3
import subprocess
import textwrap
from contextlib import closing

import pytest

from conftest import AGENT_DIR, AGENT_PYTHON, FakeModel, SidecarProcess, answer_completion, isolated_env, requires_agent, serve_model

pytestmark = requires_agent


# TAL-2057: like a provider safety filter, the stub judges the whole thread: any request that still holds this ask is refused.
_REFUSED_ASK = "The refused ask"


class _Stub(FakeModel):
    def answer(self, body: dict) -> None:
        refused = _REFUSED_ASK in json.dumps(body.get("messages"))
        reply, finish_reason = ("", "content_filter") if refused else ("pong", "stop")
        stream = bool(body.get("stream"))
        answer_completion(self, [{"role": "assistant", "content": reply}], finish_reason, stream=stream,
                          usage=None if stream else {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2})


@pytest.fixture
def llm():
    with serve_model(_Stub) as url:
        yield url


@pytest.fixture
def home(hermes_home, llm):
    (hermes_home / "config.yaml").write_text(f"model:\n  provider: custom\n  default: stub-model\n  base_url: {llm}\n  api_key: sk-stub\n")
    return hermes_home


def _turn(proc: SidecarProcess, home, session_id: str, text: str, history: list | None = None, reported: list | None = None, **extra) -> dict:
    """The turn's result; ``reported`` collects the row uids its ``turn_rows`` frames name."""
    params = {"profile_home": str(home), "session_id": session_id, "stream_id": f"st-{text}", "user_message": text, "conversation_history": history or [],
              "model": "stub-model", "model_provider": "custom", "workspace": str(home.parent), "enabled_toolsets": [], **extra}
    message, frames = proc.call("chat.start", params, timeout=120)
    result = message.get("result") or message
    assert result.get("status") == "completed", (result, proc.stderr_lines[-20:])
    if reported is not None:
        reported.extend(uid for frame in frames if frame["event"] == "turn_rows" for uid in frame["data"]["message_uids"])
    return result


def _rows(home, session_id: str) -> list[tuple[str, str]]:
    with closing(sqlite3.connect(home / "state.db")) as db:
        return db.execute("SELECT role, content FROM messages WHERE session_id = ? ORDER BY id", (session_id,)).fetchall()


def _session(home, session_id: str):
    with closing(sqlite3.connect(home / "state.db")) as db:
        return db.execute("SELECT source, ended_at FROM sessions WHERE id = ?", (session_id,)).fetchone()


def test_a_web_turn_writes_its_session_and_messages_to_state_db(home) -> None:
    proc = SidecarProcess(home)
    try:
        # The server sends the prompt with its workspace prefix and the user's own text to store.
        reported: list[str] = []
        first = _turn(proc, home, "web-1", "ping", reported=reported, user_message="[Workspace::v1: /w]\nping", persist_user_message="ping")
        assert first["agent_session_id"] == "web-1"
        assert _session(home, "web-1") == ("webui", None)
        assert _rows(home, "web-1") == [("user", "ping"), ("assistant", "pong")]
        assert [row["role"] for row in first["messages"]] == ["user", "assistant"]
        with closing(sqlite3.connect(home / "state.db")) as db:
            db.row_factory = sqlite3.Row
            stored = [dict(row) for row in db.execute("SELECT * FROM messages WHERE session_id = ?", ("web-1",))]
        assert len(stored) == 2
        # TAL-3604: each turn names exactly the rows it wrote, which is how the server tells them from another writer's.
        assert sorted(reported) == sorted(row["message_uid"] for row in stored)
        live_keys = {"_turn_token", "_merged_turn_spans"}
        for row in first["messages"]:
            assert not live_keys.intersection(row)
        persisted = json.dumps(stored, default=str)
        for key in live_keys:
            assert key not in persisted
        # The next turn carries the earlier one as history: only its own rows are appended.
        again: list[str] = []
        _turn(proc, home, "web-1", "again", [{"role": "user", "content": "ping"}, {"role": "assistant", "content": "pong"}], reported=again)
        assert _rows(home, "web-1") == [("user", "ping"), ("assistant", "pong"), ("user", "again"), ("assistant", "pong")]
        with closing(sqlite3.connect(home / "state.db")) as db:
            uids = [uid for (uid,) in db.execute("SELECT message_uid FROM messages WHERE session_id = ? ORDER BY id", ("web-1",))]
        assert sorted(again) == sorted(uids[2:])
    finally:
        proc.close()


def test_a_btw_side_question_stays_out_of_state_db(home) -> None:
    proc = SidecarProcess(home)
    try:
        _turn(proc, home, "web-3", "ping")
        _turn(proc, home, "btw-3", "side question", [{"role": "user", "content": "ping"}, {"role": "assistant", "content": "pong"}], ephemeral=True)
        assert _session(home, "btw-3") is None
        assert _rows(home, "btw-3") == []
    finally:
        proc.close()


def test_server_generated_title_survives_a_cached_agent_turn(home) -> None:
    proc = SidecarProcess(home)
    try:
        first = _turn(proc, home, "web-title", "ping")
        assert proc.result("state_db.sync_title", {"profile_home": str(home), "session_id": "web-title",
                                                   "title": "Server-generated title"}) == {"ok": True}
        _turn(proc, home, "web-title", "again", first["messages"])
        with closing(sqlite3.connect(home / "state.db")) as db:
            assert db.execute("SELECT title, title_source FROM sessions WHERE id = ?", ("web-title",)).fetchone() == ("Server-generated title", "llm")
    finally:
        proc.close()


def _seed_compressed(home) -> None:
    """The Agent compressed ``web-2`` in a sidecar that is gone: the Web id ended, its continuation ``web-2-tip`` is live."""
    script = textwrap.dedent(
        f"""
        from hermes_state import SessionDB
        from pathlib import Path
        db = SessionDB(db_path=Path({str(home / "state.db")!r}))
        db.create_session(session_id="web-2", source="webui")
        db.append_message("web-2", "user", "ping")
        db.append_message("web-2", "assistant", "pong")
        db.end_session("web-2", "compression")
        db.create_session(session_id="web-2-tip", source="webui", parent_session_id="web-2")
        db.append_message("web-2-tip", "user", "[summary] ping/pong")
        db.close()
        """
    )
    env = isolated_env(home, PYTHONPATH=str(AGENT_DIR))
    subprocess.run([AGENT_PYTHON, "-c", script], env=env, check=True, timeout=60)


def test_an_agent_rebuilt_after_restart_runs_on_the_compression_tip(home) -> None:
    _seed_compressed(home)
    proc = SidecarProcess(home)
    try:
        # The server's history for the session, which differs from the tip's stored rows: the server owns the transcript.
        history = [{"role": "user", "content": "[summary] ping/pong"}, {"role": "assistant", "content": "ok"}, {"role": "user", "content": "web-only context"}, {"role": "assistant", "content": "noted"}]
        result = _turn(proc, home, "web-2", "after restart", history)
        assert result["agent_session_id"] == "web-2-tip"
        # The turn ran on that history: the Agent's transcript starts with all of it, so the reply does not repeat it.
        assert result["history_prefix_len"] == len(history)
        assert [m["content"] for m in result["messages"]] == ["after restart", "pong"]
        # Only the turn's own rows land, on the tip; the closed Web id is untouched.
        assert _rows(home, "web-2-tip") == [("user", "[summary] ping/pong"), ("user", "after restart"), ("assistant", "pong")]
        assert _rows(home, "web-2") == [("user", "ping"), ("assistant", "pong")]
    finally:
        proc.close()


def _model_rows(home, session_id: str) -> list[dict]:
    """The session's model context as the Agent stores it (``active`` rows): what a reload, ``/resume`` or Web's merge sends."""
    with closing(sqlite3.connect(home / "state.db")) as db:
        rows = db.execute("SELECT role, content FROM messages WHERE session_id = ? AND active = 1 ORDER BY id", (session_id,)).fetchall()
    return [{"role": role, "content": content} for role, content in rows]


def test_a_refused_turn_leaves_the_model_context_and_stays_on_screen(home) -> None:
    proc = SidecarProcess(home)
    try:
        _turn(proc, home, "web-refused", "ping")
        params = {"profile_home": str(home), "session_id": "web-refused", "stream_id": "st-refused", "user_message": _REFUSED_ASK,
                  "conversation_history": _model_rows(home, "web-refused"), "model": "stub-model", "model_provider": "custom",
                  "workspace": str(home.parent), "enabled_toolsets": []}
        refused = proc.result("chat.start", params, timeout=120)
        assert refused["status"] == "error", (refused, proc.stderr_lines[-20:])
        assert _model_rows(home, "web-refused") == [{"role": "user", "content": "ping"}, {"role": "assistant", "content": "pong"}]
        assert refused.get("failure_reason") == "content_policy_blocked" and refused.get("content_refused_notice")
        with closing(sqlite3.connect(home / "state.db")) as db:
            kept = db.execute("SELECT active, compacted, display_kind, display_metadata FROM messages WHERE session_id = ? AND content = ?", ("web-refused", _REFUSED_ASK)).fetchall()
        assert [(active, compacted, kind, json.loads(meta)["content_refused"]["notice"]) for active, compacted, kind, meta in kept] == [(0, 1, "content_refused", refused["content_refused_notice"])]
        # The chat is not locked: the next message, sent on the model context, is answered.
        _turn(proc, home, "web-refused", "again", _model_rows(home, "web-refused"))
    finally:
        proc.close()
