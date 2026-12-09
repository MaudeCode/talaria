"""TAL-905: a Web turn sends the profile's ``prefill_messages_file`` rows ahead of the user turn, like the CLI, gateway
and Desktop, and an edit to the file applies on the next turn. Real sidecar, pinned Agent, and a stub
OpenAI-compatible endpoint that records each request."""

from __future__ import annotations

import json

import pytest

from conftest import FakeModel, SidecarProcess, answer_completion, requires_agent, serve_model

pytestmark = requires_agent


class _Recorder(FakeModel):
    requests: list[list[tuple[str, str]]] = []

    def answer(self, body: dict) -> None:
        if self.path.endswith("/chat/completions"):  # not the Ollama ``/api/show`` probe
            _Recorder.requests.append([(m.get("role"), m.get("content")) for m in body.get("messages", []) if m.get("role") != "system"])
        answer_completion(self, [{"role": "assistant", "content": "pong"}], "stop")


@pytest.fixture
def llm():
    _Recorder.requests = []
    with serve_model(_Recorder) as url:
        yield url


def _sent(proc: SidecarProcess, home, text: str) -> list[list[tuple[str, str]]]:
    """The turn's model requests that end on its user message (the title request may also run)."""
    params = {"profile_home": str(home), "session_id": "web-1", "stream_id": f"st-{text}", "user_message": text, "conversation_history": [],
              "model": "stub-model", "model_provider": "custom", "workspace": str(home.parent), "enabled_toolsets": []}
    before = len(_Recorder.requests)
    result = proc.result("chat.start", params, timeout=120)
    assert result["status"] == "completed", (result, proc.stderr_lines[-20:])
    sent = [rows for rows in _Recorder.requests[before:] if rows and rows[-1] == ("user", text)]
    assert sent, _Recorder.requests[before:]
    return sent


def test_turns_send_the_profile_prefill_and_follow_its_edits(hermes_home, llm) -> None:
    (hermes_home / "config.yaml").write_text(f"model:\n  provider: custom\n  default: stub-model\n  base_url: {llm}\n  api_key: sk-stub\nprefill_messages_file: prefill.json\n")
    prefill = hermes_home / "prefill.json"
    prefill.write_text(json.dumps([{"role": "user", "content": "always answer in French"}, {"role": "assistant", "content": "compris"}]))
    proc = SidecarProcess(hermes_home)
    try:
        assert [("user", "always answer in French"), ("assistant", "compris"), ("user", "plan it")] in _sent(proc, hermes_home, "plan it")
        # The cached agent is rebuilt for an edited file.
        prefill.write_text(json.dumps([{"role": "user", "content": "answer in German"}, {"role": "assistant", "content": "verstanden"}]))
        assert [("user", "answer in German"), ("assistant", "verstanden"), ("user", "again")] in _sent(proc, hermes_home, "again")
        prefill.write_text("[]")
        assert {tuple(rows) for rows in _sent(proc, hermes_home, "empty")} == {(("user", "empty"),)}
        prefill.unlink()
        assert {tuple(rows) for rows in _sent(proc, hermes_home, "missing")} == {(("user", "missing"),)}
    finally:
        proc.close()
