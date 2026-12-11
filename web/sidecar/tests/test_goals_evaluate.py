"""TAL-3111: ``goals.evaluate`` wraps ``GoalManager.evaluate_after_turn`` with ``unless_replaced()`` when present.

In process against a fake Agent whose ``GoalManager`` keeps upstream's ``unless_replaced()`` contract:
- when ``unless_replaced`` is entered, a save whose stored goal was replaced mid-evaluation skips writing
  and sets ``superseded = True``, and ``goals.evaluate`` returns a clean no-op verdict;
- when ``unless_replaced`` is absent (older supported Agents), ``goals.evaluate`` falls back to
  ``contextlib.nullcontext()`` and returns the normal verdict."""

from __future__ import annotations

import contextlib
import copy
from types import SimpleNamespace

import pytest

from conftest import assert_matches, fake_module
from talaria_sidecar.methods import goals


def _goal_state(goal: str, *, created_at: float, status: str = "active", turns_used: int = 0, max_turns: int = 20):
    return SimpleNamespace(
        goal=goal,
        status=status,
        turns_used=turns_used,
        max_turns=max_turns,
        created_at=created_at,
        last_verdict=None,
        last_reason=None,
        paused_reason=None,
    )


def _harness(monkeypatch: pytest.MonkeyPatch, tmp_path, *, with_guard: bool, verdict: str = "continue", replace_during_eval: bool = False):
    stored = {"state": _goal_state("old objective", created_at=1.0)}
    scope_depth = {"home": 0, "workspace": 0}
    observed: dict[str, object] = {"guard_scope": None}

    @contextlib.contextmanager
    def track_home(home):
        scope_depth["home"] += 1
        try:
            yield home
        finally:
            scope_depth["home"] -= 1

    @contextlib.contextmanager
    def track_workspace(workspace):
        scope_depth["workspace"] += 1
        try:
            yield workspace
        finally:
            scope_depth["workspace"] -= 1

    class GoalManager:
        def __init__(self, session_id: str, default_max_turns: int = 20):
            self.session_id = session_id
            self.default_max_turns = default_max_turns
            self._state = copy.copy(stored["state"])
            if with_guard:
                self._judged: tuple[float, str] | None = None
                self.superseded = False

        @property
        def state(self):
            return self._state

        def is_active(self) -> bool:
            return self._state is not None and self._state.status == "active"

        def _save(self):
            if with_guard and self._judged is not None:
                current = stored["state"]
                if current is None or (current.created_at, current.goal) != self._judged:
                    self.superseded = True
                    return self._state
            stored["state"] = copy.copy(self._state)
            return self._state

        def evaluate_after_turn(self, last_response: str, *, user_initiated: bool = True) -> dict:
            if replace_during_eval:
                stored["state"] = _goal_state("new objective", created_at=2.0)
            self._state.turns_used += 1
            if verdict == "done":
                self._state.status = "done"
                self._state.last_verdict = "done"
                self._state.last_reason = "old goal finished"
                self._save()
                return {
                    "status": "done",
                    "should_continue": False,
                    "continuation_prompt": None,
                    "verdict": "done",
                    "reason": "old goal finished",
                    "message": "✓ Goal achieved: old goal finished",
                }
            self._state.last_verdict = "continue"
            self._state.last_reason = "keep going"
            self._save()
            return {
                "status": "active",
                "should_continue": True,
                "continuation_prompt": "Continue working on old objective",
                "verdict": "continue",
                "reason": "keep going",
                "message": "↻ Continuing toward goal (1/20): keep going",
            }

    if with_guard:
        @contextlib.contextmanager
        def unless_replaced(self):
            observed["guard_scope"] = (scope_depth["home"], scope_depth["workspace"])
            self._judged = (self._state.created_at, self._state.goal) if self._state is not None else None
            try:
                yield
            finally:
                self._judged = None

        GoalManager.unless_replaced = unless_replaced

    fake_module(
        monkeypatch,
        "hermes_cli.goals",
        CONTINUATION_PROMPT_TEMPLATE="",
        DEFAULT_MAX_TURNS=20,
        GoalManager=GoalManager,
        GoalState=None,
        judge_goal=None,
    )
    monkeypatch.setattr(goals, "scoped_home", track_home)
    monkeypatch.setattr(goals, "session_workspace", track_workspace)
    methods = {}

    class Registry:
        def method(self, name, **kwargs):
            return lambda fn: methods.setdefault(name, fn)

    goals.register(Registry())

    def evaluate(**extra) -> dict:
        return methods["goals.evaluate"](
            None,
            {"session_id": "s1", "profile_home": str(tmp_path), "last_response": "finished old step", "workspace": str(tmp_path), **extra},
        )

    return evaluate, stored, observed


@pytest.mark.parametrize("verdict", ["continue", "done"], ids=["continue", "done"])
def test_superseded_verdict_preserves_replacement_goal_and_returns_noop(monkeypatch, tmp_path, verdict):
    evaluate, stored, observed = _harness(monkeypatch, tmp_path, with_guard=True, verdict=verdict, replace_during_eval=True)

    result = evaluate()

    assert_matches("goals.evaluate", result)
    assert (stored["state"].goal, stored["state"].status, stored["state"].turns_used) == ("new objective", "active", 0)
    assert result["verdict"] == "inactive"
    assert result["status"] is None
    assert result["should_continue"] is False
    assert result["continuation_prompt"] is None
    assert result["message"] == ""
    assert "message_key" not in result
    assert observed["guard_scope"] == (1, 1)


def test_unreplaced_goal_with_guard_commits_verdict_normally(monkeypatch, tmp_path):
    evaluate, stored, observed = _harness(monkeypatch, tmp_path, with_guard=True, verdict="continue", replace_during_eval=False)

    result = evaluate()

    assert_matches("goals.evaluate", result)
    assert (stored["state"].goal, stored["state"].status, stored["state"].turns_used) == ("old objective", "active", 1)
    assert result["verdict"] == "continue"
    assert result["should_continue"] is True
    assert result["continuation_prompt"] == "Continue working on old objective"
    assert result["message_key"] == "goal_continuing"
    assert observed["guard_scope"] == (1, 1)


def test_older_agent_without_unless_replaced_falls_back_cleanly(monkeypatch, tmp_path):
    evaluate, stored, _ = _harness(monkeypatch, tmp_path, with_guard=False, verdict="done", replace_during_eval=False)

    result = evaluate()

    assert_matches("goals.evaluate", result)
    assert (stored["state"].goal, stored["state"].status, stored["state"].turns_used) == ("old objective", "done", 1)
    assert result["verdict"] == "done"
    assert result["status"] == "done"
    assert result["should_continue"] is False
    assert result["message_key"] == "goal_achieved"
