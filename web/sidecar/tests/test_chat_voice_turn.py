"""TAL-801: ``chat.start`` with ``voice_turn`` marks the turn for the Agent's ``auxiliary.voice_chat`` route.

The stand-in agent consumes ``_voice_turn_pending`` at turn setup the way ``agent.voice_turn_route`` does: a marked turn
runs on the configured voice model and records its usage under ``voice_chat``; an unmarked one stays on the main model.
"""

from __future__ import annotations

import pytest

from test_chat_turn import Ctx, FakeAgent, _params, _patch

from talaria_sidecar.methods import chat

VOICE_MODEL = "voice-fast"
EXPECTED_TALK_INSTRUCTION = (
    '[Voice input — you are talking out loud. Reply in 1-3 short sentences the way a person speaks: contractions, '
    'plain words, a natural opener like "okay" or "hmm" only when it fits. No lists, headings, code, links or markdown; '
    'say numbers and units the way you would aloud. Run tools quietly: never announce each tool call or repeat lines '
    'like "let me check"; say at most one brief opener when you start a lookup, and speak mid-turn only for a real '
    'finding or a question. If you need something from me, ask one short question. If this needs more than one quick '
    'lookup, hand it to background_start with a self-contained prompt, tell me in one short sentence that you are '
    'on it, and stop.] '
)


class VoiceAgent(FakeAgent):
    turns: list[tuple[str, str]] = []

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.model = kwargs.get("model", "m")
        self._voice_turn_pending = False

    def run_conversation(self, **kwargs):
        # ``begin_voice_turn_route``: consume the mark and bind the configured slot's model for this turn only.
        voice = bool(self._voice_turn_pending)
        self._voice_turn_pending = False
        model = VOICE_MODEL if voice else self.model
        VoiceAgent.turns.append(("voice_chat" if voice else "main", model))
        # The Agent reports the turn's model in its result, then ``end_voice_turn_route`` restores the main one.
        return {**super().run_conversation(**kwargs), "model": model}


def _setup(monkeypatch):
    _patch(monkeypatch)
    VoiceAgent.turns.clear()
    monkeypatch.setattr(chat, "_agent_class", lambda: VoiceAgent)


def test_a_voice_turn_runs_on_the_voice_route_and_the_next_typed_turn_on_the_main_model(monkeypatch) -> None:
    _setup(monkeypatch)
    voice = chat.start(Ctx(), {**_params("st-1"), "voice_turn": True})
    typed = chat.start(Ctx(), _params("st-2"))
    assert VoiceAgent.turns == [("voice_chat", VOICE_MODEL), ("main", "m")]
    # Each turn reports the model it ran on, which the server records as the reply's model.
    assert (voice["status"], voice["model"]) == ("completed", VOICE_MODEL)
    assert (typed["status"], typed["model"]) == ("completed", "m")
    # Both turns ran on the one cached agent: the mark never outlives its turn.
    assert len(FakeAgent.instances) == 1


def test_a_typed_turn_clears_a_mark_the_agent_never_consumed(monkeypatch) -> None:
    _setup(monkeypatch)
    chat.start(Ctx(), _params("st-1"))
    agent = FakeAgent.instances[0]
    # A voice turn that failed before the Agent reached turn setup leaves its mark behind.
    agent._voice_turn_pending = True
    chat.start(Ctx(), _params("st-2"))
    assert VoiceAgent.turns == [("main", "m"), ("main", "m")]


class SendingAgent(VoiceAgent):
    sent: list[tuple[object, object]] = []

    # An explicit signature, as the Agent's: the sidecar passes ``persist_user_message`` only to an Agent that takes it.
    def run_conversation(self, user_message=None, conversation_history=None, task_id=None, persist_user_message=None, **kwargs):
        SendingAgent.sent.append((user_message, persist_user_message))
        return super().run_conversation(user_message=user_message, conversation_history=conversation_history, task_id=task_id, **kwargs)


def test_only_a_voice_turn_sends_the_talk_instruction_and_both_turns_persist_clean_text(monkeypatch) -> None:
    _setup(monkeypatch)
    SendingAgent.sent.clear()
    monkeypatch.setattr(chat, "_agent_class", lambda: SendingAgent)
    chat.start(Ctx(), {**_params("st-1"), "voice_turn": True, "user_message": "what time is it"})
    chat.start(Ctx(), {**_params("st-2"), "user_message": "what time is it"})
    assert SendingAgent.sent == [
        (EXPECTED_TALK_INSTRUCTION + "what time is it", "what time is it"),
        ("what time is it", "what time is it"),
    ]


def test_a_spoken_image_turn_folds_the_voice_instruction_into_its_text_part(monkeypatch) -> None:
    _setup(monkeypatch)
    SendingAgent.sent.clear()
    monkeypatch.setattr(chat, "_agent_class", lambda: SendingAgent)
    image = {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}
    sent = [{"type": "text", "text": "what is this"}, image]
    chat.start(Ctx(), {**_params("st-1"), "voice_turn": True, "user_message": sent, "persist_user_message": "what is this"})
    assert SendingAgent.sent == [
        ([{"type": "text", "text": EXPECTED_TALK_INSTRUCTION + "what is this"}, image], "what is this"),
    ]



# TAL-3131: a spoken turn hands longer work to ``background_start``, so it never offers the voice model ``delegate_task``,
# which would block the voice on the ``voice_chat`` model. Only the harness toolset carries ``background_start``. A
# ``background_start`` task runs as a typed turn of its own session, so it keeps delegation like any typed turn.
@pytest.mark.parametrize(
    ("voice", "override", "expected"),
    [
        (True, None, ["file", "harness"]),
        (False, None, ["delegation", "file", "harness"]),
        (True, ["delegation", "file"], ["delegation", "file"]),
        (True, ["delegation", "harness"], ["harness"]),
    ],
    ids=["spoken-profile-default", "typed", "spoken-harness-disabled", "spoken-session-override"],
)
def test_a_spoken_turn_with_the_harness_runs_without_delegation(monkeypatch, voice, override, expected) -> None:
    _setup(monkeypatch)
    monkeypatch.setattr(chat, "_profile_toolsets", lambda cfg=None: ["delegation", "file", "harness"])
    chat.start(Ctx(), {**_params("st-1"), "enabled_toolsets": override, **({"voice_turn": True} if voice else {})})
    assert FakeAgent.instances[-1].kwargs["enabled_toolsets"] == expected
