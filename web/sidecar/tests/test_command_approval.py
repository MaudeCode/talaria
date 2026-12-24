"""``approval.respond`` hands the Agent one answer; the Agent's own gate grants it (test_command_approval_persistence)."""

import contextlib
from types import SimpleNamespace

import pytest

from conftest import fake_module
from talaria_sidecar.methods import Registry, chat


@pytest.mark.parametrize("choice", ["deny", "once", "session", "always"])
@pytest.mark.parametrize("request_id, resolved", [("second", 1), (None, 1), ("absent", 0)])
def test_the_answer_reaches_only_the_request_it_names(monkeypatch, choice, request_id, resolved):
    api = fake_module(monkeypatch, "tools.approval")
    answers = []

    def resolve(session_id, choice, request_id=None):
        answers.append((session_id, choice, request_id))
        return 0 if request_id == "absent" else 1

    api.resolve_gateway_approval = resolve
    monkeypatch.setattr(chat, "scoped_home", contextlib.nullcontext)
    registry = Registry(SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    chat.register(registry)
    params = {"profile_home": "/synthetic", "session_id": "s", "request_id": request_id, "choice": choice}
    assert registry.methods["approval.respond"](None, params) == {"ok": bool(resolved), "resolved": resolved, "choice": choice}
    assert answers == [("s", choice, request_id)]
