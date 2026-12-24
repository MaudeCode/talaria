"""``approval.respond`` hands the Agent one answer; the Agent's own gate grants it (test_command_approval_persistence)."""

import contextlib
from types import SimpleNamespace

import pytest

from conftest import fake_module
from talaria_sidecar.methods import Registry, chat


def answer(monkeypatch, resolve, **params):
    fake_module(monkeypatch, "tools.approval").resolve_gateway_approval = resolve
    monkeypatch.setattr(chat, "scoped_home", contextlib.nullcontext)
    registry = Registry(SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    chat.register(registry)
    return registry.methods["approval.respond"](None, {"profile_home": "/synthetic", "session_id": "s", **params})


@pytest.mark.parametrize("choice", ["deny", "once", "session", "always"])
@pytest.mark.parametrize("request_id, resolved", [("second", 1), (None, 1), ("absent", 0)])
def test_the_answer_reaches_only_the_request_it_names(monkeypatch, choice, request_id, resolved):
    answers = []

    def resolve(session_id, choice, request_id=None):
        answers.append((session_id, choice, request_id))
        return 0 if request_id == "absent" else 1

    assert answer(monkeypatch, resolve, request_id=request_id, choice=choice) == {"ok": bool(resolved), "resolved": resolved, "choice": choice}
    assert answers == [("s", choice, request_id)]


@pytest.mark.parametrize("choice", ["once", "always"])
def test_a_job_selection_reaches_the_agent_that_takes_one(monkeypatch, choice):
    kept = []
    # agent-shim: approval-include
    assert answer(monkeypatch, lambda sid, choice, request_id=None: 1, choice=choice, include=[2])["ok"]

    def resolve(sid, choice, request_id=None, include=None):
        kept.append(include)
        return 1

    assert answer(monkeypatch, resolve, choice=choice, include=[2])["ok"]
    assert answer(monkeypatch, resolve, choice=choice)["ok"]
    assert kept == [[2], None]
