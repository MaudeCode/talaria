"""Dispatch honours the profile's ``kanban.*`` worker limits, pause and default assignee on the selected board (TAL-3233)."""

from __future__ import annotations

import pathlib
import sqlite3
from contextlib import closing

import pytest

from conftest import SidecarProcess, requires_agent


@requires_agent
@pytest.mark.parametrize(("config", "cards", "max_", "spawned"), [
    # A worker running on the current board counts against the host cap only when the dispatch names its own board.
    ("max_in_progress: 1", ["default"], None, []),
    ("max_in_progress_per_profile: 1", ["default", "default"], None, ["default"]),
    ("max_spawn: 0", ["default"], None, []),
    ("max_spawn: 0", ["default"], 8, []),  # the App's own ceiling never lifts a pause
    ("default_assignee: default", [None], None, ["default"]),
], ids=["in-progress", "per-profile", "paused", "paused-with-max", "default-assignee"])
def test_dispatch_applies_the_profile_caps_on_the_selected_board(
    handshaken: SidecarProcess, hermes_home: pathlib.Path, config: str, cards: list, max_, spawned: list,
) -> None:
    home = str(hermes_home)
    (hermes_home / "config.yaml").write_text(f"kanban:\n  {config}\n")
    running = handshaken.result("kanban.create_task", {"profile_home": home, "task": {"title": "busy", "assignee": "default"}})["task"]["id"]
    with closing(sqlite3.connect(hermes_home / "kanban.db")) as conn, conn:
        conn.execute("UPDATE tasks SET status = 'running' WHERE id = ?", (running,))
    handshaken.result("kanban.create_board", {"profile_home": home, "board_spec": {"slug": "proj", "name": "Proj"}})
    for assignee in cards:
        handshaken.result("kanban.create_task", {"profile_home": home, "board": "proj", "task": {"title": "next", "assignee": assignee}})

    params = {"profile_home": home, "board": "proj", "dry_run": True} | ({"max": max_} if max_ else {})
    result = handshaken.result("kanban.dispatch", params)
    assert [assignee for _, assignee, _ in result["spawned"]] == spawned, result
