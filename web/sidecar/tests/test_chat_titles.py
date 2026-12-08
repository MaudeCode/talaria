"""Talaria owns titles; the Agent skips its auxiliary title call on every turn."""

from __future__ import annotations

from test_chat_turn import Ctx, FakeAgent, _params, _patch

from talaria_sidecar.methods import chat


def test_modern_agent_skips_title_calls_on_new_and_cached_turns(monkeypatch):
    _patch(monkeypatch)
    title_calls = []
    turns = []
    session_db = object()
    monkeypatch.setattr(chat, "_acquire_session_db", lambda home: session_db)
    monkeypatch.setattr(chat, "_execution_session_id", lambda db, sid: sid)

    class TitleAgent(FakeAgent):
        def run_conversation(self, user_message, conversation_history, task_id, system_message=None,
                             persist_user_message=None, title_user_message=None):
            assert self.kwargs["session_db"] is session_db
            # Agent's turn-start hook uses the override only for titling, leaving model and stored text alone.
            title_text = user_message if title_user_message is None else title_user_message
            if title_text.strip():
                title_calls.append(title_text)
            turns.append((user_message, persist_user_message, system_message))
            return super().run_conversation()

    monkeypatch.setattr(chat, "_agent_class", lambda: TitleAgent)
    for index in range(2):
        result = chat.start(Ctx(), {**_params(f"st-title-{index}"), "user_message": "[Workspace::v1: /w]\nhello",
                                   "persist_user_message": "hello", "system_message": "system"})
        assert result["status"] == "completed", result
    assert title_calls == []
    assert turns == [("[Workspace::v1: /w]\nhello", "hello", "system")] * 2
    assert len(FakeAgent.instances) == 1
