"""TAL-1716: run listings stay bounded however many run files a job has written."""

from __future__ import annotations

import builtins
import contextlib
import io
import os
import sqlite3
import types

import pytest

from talaria_sidecar.methods import cron

HEAD_LIMIT = 4096
JOB = "job-1"


@pytest.fixture
def run_dir(tmp_path):
    path = tmp_path / "cron" / "output" / JOB
    path.mkdir(parents=True)
    return path


@pytest.fixture
def methods(monkeypatch, tmp_path, run_dir) -> dict:
    jobs = types.SimpleNamespace(use_cron_store=lambda home: contextlib.nullcontext(), get_cron_output_dir=lambda: run_dir.parent)
    monkeypatch.setattr(cron, "_jobs", lambda: jobs)
    registered: dict = {}

    class Registry:
        def method(self, name, **kwargs):
            return lambda fn: registered.setdefault(name, fn)

    cron.register(Registry())
    return registered


@pytest.fixture
def reads(monkeypatch, run_dir) -> dict:
    """Bytes or characters each run file handed out, through either ``open`` a reader can reach."""
    seen: dict[str, int] = {}
    real_open = io.open

    def spying_open(file, *args, **kwargs):
        handle = real_open(file, *args, **kwargs)
        if not str(file).startswith(str(run_dir)) or "r" not in (args[0] if args else kwargs.get("mode", "r")):
            return handle
        name = os.path.basename(str(file))
        seen.setdefault(name, 0)
        real_read = handle.read

        class Spy:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                handle.close()

            def read(self, *read_args):
                data = real_read(*read_args)
                seen[name] += len(data)
                return data

        return Spy()

    monkeypatch.setattr(builtins, "open", spying_open)
    monkeypatch.setattr(io, "open", spying_open)
    return seen


def write_run(run_dir, name: str, modified: int, text: str) -> None:
    path = run_dir / name
    path.write_text(text, encoding="utf-8")
    os.utime(path, (modified, modified))


def params(tmp_path, **extra) -> dict:
    return {"profile_home": str(tmp_path), "job_id": JOB, **extra}


def test_history_of_a_thousand_runs_reads_one_page_and_at_most_the_head_of_each(methods, reads, run_dir, tmp_path) -> None:
    body = "**Model:** head-model\n\n## Response\n\n" + "x" * (HEAD_LIMIT * 4)
    for index in range(1000):
        write_run(run_dir, f"run-{index:04}.md", 1_000_000 + index, body)

    result = methods["cron.history"](None, params(tmp_path, offset=10, limit=5))

    assert [run["filename"] for run in result["runs"]] == [f"run-{989 - index:04}.md" for index in range(5)]
    assert result["total"] == 1000 and result["offset"] == 10
    assert result["runs"][0]["usage"] == {"model": "head-model"}
    assert result["runs"][0]["size"] == len(body)
    assert result["runs"][0]["modified"] == 1_000_989
    assert len(reads) <= 15
    assert max(reads.values()) <= HEAD_LIMIT


def test_history_ignores_a_header_line_the_read_limit_cuts(methods, run_dir, tmp_path) -> None:
    prefix = "**Model:** kept\n" + "p" * (HEAD_LIMIT - len("**Model:** kept\n") - len("**Provider:** par") - 1) + "\n"
    write_run(run_dir, "cut.md", 1, prefix + "**Provider:** partial-name\n\n## Response\n\nanswer\n")

    assert methods["cron.history"](None, params(tmp_path))["runs"][0]["usage"] == {"model": "kept"}


@pytest.mark.parametrize("method", ["cron.history", "cron.output"])
def test_a_job_that_never_ran_has_no_runs(method, methods, run_dir, tmp_path) -> None:
    run_dir.rmdir()
    assert methods[method](None, params(tmp_path)).get("runs" if method == "cron.history" else "outputs") == []


def test_output_returns_only_the_newest_runs_and_skips_other_files(methods, run_dir, tmp_path) -> None:
    write_run(run_dir, "old.md", 1, "old")
    write_run(run_dir, "new.md", 3, "new")
    write_run(run_dir, "middle.md", 2, "middle")
    write_run(run_dir, "notes.txt", 4, "not a run")

    outputs = methods["cron.output"](None, params(tmp_path, limit=2))["outputs"]

    assert [(row["filename"], row["content"]) for row in outputs] == [("new.md", "new"), ("middle.md", "middle")]


def test_list_reports_bounded_terminal_execution_ids_from_the_task_store(methods, monkeypatch, tmp_path) -> None:
    jobs = types.SimpleNamespace(
        use_cron_store=lambda home: contextlib.nullcontext(),
        _jobs_lock=contextlib.nullcontext,
        list_jobs=lambda **params: [{"id": JOB}],
    )
    monkeypatch.setattr(cron, "_jobs", lambda: jobs)
    monkeypatch.setattr(cron, "job_for_api", dict)
    monkeypatch.setattr(cron, "_live_executions", lambda home, ids: {})
    monkeypatch.setattr(cron, "_stoppable", lambda home, live: {})
    path = tmp_path / "cron" / "executions.db"
    stamp = "2026-11-10T12:00:00+00:00"
    with contextlib.closing(sqlite3.connect(path)) as db, db:
        db.execute("CREATE TABLE executions(id TEXT PRIMARY KEY, job_id TEXT, status TEXT, started_at TEXT, finished_at TEXT)")
        db.executemany("INSERT INTO executions VALUES (?, ?, ?, ?, ?)", [
            *((f"run-{i:02}", JOB, "completed", stamp, stamp) for i in range(52)),
            ("not-started", JOB, "failed", None, stamp),
            ("still-running", JOB, "running", stamp, None),
            ("deleted-job-run", "deleted", "failed", stamp, stamp),
        ])

    result = methods["cron.list"](None, params(tmp_path))

    assert [(row["execution_id"], row["finished_at"]) for row in result.get("completions", [])] == [
        (f"run-{i:02}", stamp) for i in range(51, 1, -1)
    ]


def test_list_skips_muted_outcomes_so_noisy_tasks_cannot_crowd_out_notified_runs(methods, monkeypatch, tmp_path) -> None:
    jobs = types.SimpleNamespace(
        use_cron_store=lambda home: contextlib.nullcontext(),
        _jobs_lock=contextlib.nullcontext,
        list_jobs=lambda **params: [
            {"id": "noisy", "notify_on_success": False, "notify_on_failure": True},
            {"id": "ok-only", "notify_on_success": True, "notify_on_failure": False},
            {"id": "quiet", "notify_on_success": False, "notify_on_failure": False},
            {"id": "normal"},
        ],
    )
    monkeypatch.setattr(cron, "_jobs", lambda: jobs)
    monkeypatch.setattr(cron, "job_for_api", lambda job: {**job, "notify_on_success": job.get("notify_on_success") is not False, "notify_on_failure": job.get("notify_on_failure") is not False})
    monkeypatch.setattr(cron, "_live_executions", lambda home, ids: {})
    monkeypatch.setattr(cron, "_stoppable", lambda home, live: {})
    path = tmp_path / "cron" / "executions.db"
    old_stamp = "2026-11-10T11:00:00+00:00"
    new_stamp = "2026-11-10T12:00:00+00:00"
    with contextlib.closing(sqlite3.connect(path)) as db, db:
        db.execute("CREATE TABLE executions(id TEXT PRIMARY KEY, job_id TEXT, status TEXT, started_at TEXT, finished_at TEXT)")
        db.executemany("INSERT INTO executions VALUES (?, ?, ?, ?, ?)", [
            *((f"noisy-ok-{i:02}", "noisy", "completed", new_stamp, new_stamp) for i in range(55)),
            ("noisy-fail", "noisy", "failed", old_stamp, old_stamp),
            ("ok-only-ok", "ok-only", "completed", old_stamp, old_stamp),
            ("ok-only-fail", "ok-only", "failed", new_stamp, new_stamp),
            ("ok-only-stop", "ok-only", "cancelled", new_stamp, new_stamp),
            ("quiet-ok", "quiet", "completed", new_stamp, new_stamp),
            ("quiet-fail", "quiet", "failed", new_stamp, new_stamp),
            ("normal-ok", "normal", "completed", old_stamp, old_stamp),
        ])

    result = methods["cron.list"](None, params(tmp_path))

    assert sorted(row["execution_id"] for row in result.get("completions", [])) == [
        "noisy-fail", "normal-ok", "ok-only-ok",
    ]
