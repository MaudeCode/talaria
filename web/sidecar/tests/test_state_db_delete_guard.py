"""TAL-792: ``state_db.delete_cli_session`` refuses a session another Agent process is writing — a live turn lease or
compression lock on the session or a delegate child that would go with it — like the Agent's own user delete
(``delete_session(exclude_active_write_guards=True)``). Expired guards are reclaimed and the delete proceeds. Real
sidecar, pinned Agent."""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

from conftest import SIDECAR_ROOT, SidecarProcess, assert_matches, requires_agent, run_store_script

pytestmark = requires_agent

# An unstructured holder is never probed as a pid, so it stays live until its TTL (another process's turn).
OTHER_PROCESS = "other-terminal-turn"


def _agent(home, body: str) -> None:
    run_store_script(home, body)


def _seed(home, session_id: str, *, delegate: str | None = None) -> None:
    _agent(home, f"""
        db.create_session(session_id={session_id!r}, source="cli")
        db.append_message({session_id!r}, "user", "hi")
        if {delegate!r}:
            db.create_session(session_id={delegate!r}, source="subagent", parent_session_id={session_id!r}, model_config={{"_delegate_from": {session_id!r}}})
    """)


def _rows(home, sql: str) -> list:
    with closing(sqlite3.connect(home / "state.db")) as db:
        return [row[0] for row in db.execute(sql).fetchall()]


def _delete(proc: SidecarProcess, home, session_id: str) -> dict:
    result = proc.result("state_db.delete_cli_session", {"profile_home": str(home), "session_id": session_id})
    assert_matches("state_db.delete_cli_session", result)
    return {key: value for key, value in result.items() if key != "deleted_ids"}


def test_a_live_turn_lease_or_compression_lock_refuses_the_delete(hermes_home) -> None:
    _seed(hermes_home, "cli-a")
    _seed(hermes_home, "cli-b")
    _seed(hermes_home, "cli-c", delegate="cli-c-child")
    # A compressed delegate's continuation goes with the conversation too, so its compression lock refuses the whole delete.
    _seed(hermes_home, "cli-d", delegate="cli-d-child")
    _agent(hermes_home, f"""
        db.end_session("cli-d-child", "compression")
        db.create_session(session_id="cli-d-child-tip", source="subagent", parent_session_id="cli-d-child")
        assert lease("cli-a", {OTHER_PROCESS!r})
        assert lock("cli-b", {OTHER_PROCESS!r})
        assert lease("cli-c-child", {OTHER_PROCESS!r})
        assert lock("cli-d-child-tip", {OTHER_PROCESS!r})
    """)
    proc = SidecarProcess(hermes_home)
    try:
        for sid in ("cli-a", "cli-b", "cli-c", "cli-d"):
            assert _delete(proc, hermes_home, sid) == {"ok": False, "committed": False, "refused": "active_turn"}, sid
    finally:
        proc.close()
    # Nothing was removed: the rows, their transcripts, and the guards the live writer holds all remain.
    assert sorted(_rows(hermes_home, "SELECT id FROM sessions")) == ["cli-a", "cli-b", "cli-c", "cli-c-child", "cli-d", "cli-d-child", "cli-d-child-tip"]
    assert sorted(_rows(hermes_home, "SELECT DISTINCT session_id FROM messages")) == ["cli-a", "cli-b", "cli-c", "cli-d"]
    assert sorted(_rows(hermes_home, "SELECT conversation_id FROM session_turn_leases")) == ["cli-a", "cli-c-child"]
    assert sorted(_rows(hermes_home, "SELECT session_id FROM compression_locks")) == ["cli-b", "cli-d-child-tip"]


def test_an_expired_guard_is_reclaimed_and_the_delete_proceeds(hermes_home) -> None:
    _seed(hermes_home, "cli-a", delegate="cli-a-child")
    _seed(hermes_home, "cli-b")
    _agent(hermes_home, f"""
        assert lease("cli-a", {OTHER_PROCESS!r})
        assert lock("cli-b", {OTHER_PROCESS!r})
    """)
    with closing(sqlite3.connect(hermes_home / "state.db")) as db, db:
        db.execute("UPDATE session_turn_leases SET expires_at = 1")
        db.execute("UPDATE compression_locks SET expires_at = 1")
    proc = SidecarProcess(hermes_home)
    try:
        assert _delete(proc, hermes_home, "cli-a") == {"ok": True, "committed": True}
        assert _delete(proc, hermes_home, "cli-b") == {"ok": True, "committed": True}
    finally:
        proc.close()
    # An unguarded delete keeps its lineage cleanup: the delegate child goes with its parent.
    assert _rows(hermes_home, "SELECT id FROM sessions") == []
    assert _rows(hermes_home, "SELECT conversation_id FROM session_turn_leases") == []
    assert _rows(hermes_home, "SELECT session_id FROM compression_locks") == []


def test_the_lineage_is_resolved_and_guarded_inside_the_delete_transaction(hermes_home) -> None:
    """The Agent's canonical targets find the compression continuations in the delete transaction: a tip the caller
    never named (a compression that finished after the caller looked) is guarded and deleted with its root."""
    _seed(hermes_home, "cli-root")
    _agent(hermes_home, f"""
        db.end_session("cli-root", "compression")
        db.create_session(session_id="cli-tip", source="cli", parent_session_id="cli-root")
        db.append_message("cli-tip", "user", "continued")
        assert lock("cli-tip", {OTHER_PROCESS!r})
    """)
    proc = SidecarProcess(hermes_home)
    try:
        assert _delete(proc, hermes_home, "cli-root") == {"ok": False, "committed": False, "refused": "active_turn"}
        assert sorted(_rows(hermes_home, "SELECT id FROM sessions")) == ["cli-root", "cli-tip"]
        with closing(sqlite3.connect(hermes_home / "state.db")) as db, db:
            db.execute("UPDATE compression_locks SET expires_at = 1")
        assert _delete(proc, hermes_home, "cli-root") == {"ok": True, "committed": True}
    finally:
        proc.close()
    assert _rows(hermes_home, "SELECT id FROM sessions") == []


def test_the_delete_removes_every_segment_of_a_long_compression_lineage(hermes_home) -> None:
    """TAL-893: a session the Agent compressed 29 times loses every segment, not the first 21."""
    _seed(hermes_home, "cli-000")
    _agent(hermes_home, """
        for i in range(1, 30):
            db.end_session(f"cli-{i - 1:03d}", "compression")
            db.create_session(session_id=f"cli-{i:03d}", source="cli", parent_session_id=f"cli-{i - 1:03d}")
            db.append_message(f"cli-{i:03d}", "user", "continued")
    """)
    assert len(_rows(hermes_home, "SELECT id FROM sessions")) == 30
    proc = SidecarProcess(hermes_home)
    try:
        assert _delete(proc, hermes_home, "cli-000") == {"ok": True, "committed": True}
    finally:
        proc.close()
    assert _rows(hermes_home, "SELECT id FROM sessions") == []
    assert _rows(hermes_home, "SELECT DISTINCT session_id FROM messages") == []


def test_the_delete_removes_the_legacy_session_transcript(hermes_home) -> None:
    """TAL-892: like the Agent's own delete, the legacy ``session_<id>.json`` snapshot goes with the session, directly and
    through a pending cleanup manifest; another session's snapshot stays."""
    _seed(hermes_home, "cli-a")
    _seed(hermes_home, "cli-b")
    sessions = hermes_home / "sessions"
    sessions.mkdir(exist_ok=True)
    for name in ("session_cli-a.json", "session_cli-ab.json", "session_cli-b.json", "session_cli-gone.json"):
        (sessions / name).write_text("{}", encoding="utf-8")
    # An earlier delete of cli-gone left its artifacts pending.
    (sessions / ".cleanup_manifest_pending.json").write_text('["cli-gone"]', encoding="utf-8")
    proc = SidecarProcess(hermes_home)
    try:
        assert _delete(proc, hermes_home, "cli-a") == {"ok": True, "committed": True}
    finally:
        proc.close()
    assert sorted(p.name for p in sessions.iterdir()) == ["session_cli-ab.json", "session_cli-b.json"]


def test_the_legacy_name_of_a_live_prefixed_session_is_its_own_transcript(hermes_home) -> None:
    """``session_<id>.json`` is also the current transcript of a live session whose id is ``session_<id>``: deleting
    ``<id>`` keeps it."""
    _seed(hermes_home, "cli-a")
    _seed(hermes_home, "session_cli-a")
    sessions = hermes_home / "sessions"
    sessions.mkdir(exist_ok=True)
    (sessions / "session_cli-a.json").write_text("{}", encoding="utf-8")
    proc = SidecarProcess(hermes_home)
    try:
        assert _delete(proc, hermes_home, "cli-a") == {"ok": True, "committed": True}
    finally:
        proc.close()
    assert sorted(p.name for p in sessions.iterdir()) == ["session_cli-a.json"]


def _settled(home, sid="cli-a") -> None:
    """A settled turn on ``sid`` whose result carries the user's prompt, and a gateway route naming ``sid``."""
    _agent(home, f"""
        sid = {sid!r}
        request = dict(principal_id="human", session_id=sid, request_id="once", payload={{"text": "private prompt"}})
        result = {{"result": {{"messages": [{{"role": "user", "content": "private prompt"}}], "last_reasoning": "private reasoning", "final_response": "done"}}}}
        route = '{{"session_id": "{sid}"}}'
        epoch = store.runtime.begin_epoch(instance_id="fixture")
        admitted, _ = store.admissions.admit(epoch=epoch, **request)
        claim = store.admissions.claim(epoch=epoch, session_id=sid)
        store.admissions.settle(epoch=epoch, admission_id=admitted.admission_id, generation=claim.generation, outcome="completed", result=result)
        store.routing.upsert_routing_entry("route:" + sid, route)
    """)


def test_terminal_ledger_retirement_cleans_files_and_fences_retries(hermes_home) -> None:
    _seed(hermes_home, "cli-a")
    _seed(hermes_home, "cli-b")
    _settled(hermes_home)
    sessions = hermes_home / "sessions"
    sessions.mkdir(exist_ok=True)
    for name in ("cli-a.json", "cli-a.jsonl", "session_cli-a.json", "request_dump_cli-a_1.json", "cli-b.json"):
        (sessions / name).write_text("private prompt", encoding="utf-8")
    proc = SidecarProcess(hermes_home)
    try:
        assert _delete(proc, hermes_home, "cli-a") == {"ok": True, "committed": True}
        assert _delete(proc, hermes_home, "cli-a") == {"ok": True, "committed": True}
    finally:
        proc.close()
    assert _rows(hermes_home, "SELECT id FROM sessions") == ["cli-b"]
    assert _rows(hermes_home, "SELECT DISTINCT session_id FROM messages") == ["cli-b"]
    assert sorted(p.name for p in sessions.iterdir()) == ["cli-b.json"]
    # The retirement fence: an exact retry answers its terminal receipt, the route is gone, and a late write cannot
    # bring the deleted row back.
    _agent(hermes_home, """
        from persistence import AuthorityRefusal
        from persistence.conversation.sessions import NewSession
        epoch = store.runtime.begin_epoch(instance_id="retry")
        assert store.runtime.retired_session("cli-a")
        retry, _ = store.admissions.admit(epoch=epoch, principal_id="human", session_id="cli-a", request_id="once", payload={"text": "private prompt"})
        assert retry.status == "terminal"
        assert store.routing.load_routing_entries() == {}
        try:
            store.sessions.create(NewSession(session_id="cli-a", source="cli"))
        except AuthorityRefusal as exc:
            assert exc.reason == "not_found"
        else:
            raise AssertionError("deleted session was recreated")
        assert store.sessions.get("cli-a") is None
    """)


@pytest.mark.parametrize("state", ["queued", "started", "unknown", "registered_worker", "running_worker", "unknown_worker"])
def test_live_ledger_obligations_refuse_the_entire_delete(hermes_home, state) -> None:
    _seed(hermes_home, "cli-a", delegate="cli-child")
    _agent(hermes_home, f"""
        state = {state!r}
        epoch = store.runtime.begin_epoch(instance_id="fixture")
        if state.endswith("_worker"):
            generation = store.sessions.get("cli-child").runtime_generation
            store.worker_executions.register(epoch=epoch, execution_id="worker", session_id="cli-child", generation=generation, kind="compute", adoption_secret="test-secret")
            if state != "registered_worker":
                import sqlite3
                with sqlite3.connect(HOME / "state.db") as conn:
                    conn.execute("UPDATE worker_executions SET status=?", (state.removesuffix("_worker"),))
        else:
            store.admissions.admit(epoch=epoch, principal_id="human", session_id="cli-child", request_id="live", payload={{"text": "working"}})
            if state != "queued":
                store.admissions.claim(epoch=epoch, session_id="cli-child")
            if state == "unknown":
                store.admissions.recover(epoch=store.runtime.begin_epoch(instance_id="restart"))
    """)
    sessions = hermes_home / "sessions"
    sessions.mkdir(exist_ok=True)
    (sessions / "session_cli-a.json").write_text("keep", encoding="utf-8")
    proc = SidecarProcess(hermes_home)
    try:
        assert _delete(proc, hermes_home, "cli-a") == {"ok": False, "committed": False, "refused": "active_turn"}
    finally:
        proc.close()
    assert sorted(_rows(hermes_home, "SELECT id FROM sessions")) == ["cli-a", "cli-child"]
    assert _rows(hermes_home, "SELECT DISTINCT session_id FROM messages") == ["cli-a"]
    assert sorted(p.name for p in sessions.iterdir()) == ["session_cli-a.json"]


@pytest.mark.parametrize("target", ["root", "tip"])
def test_canonical_compression_targets_include_delegates_and_preserve_forks(hermes_home, target) -> None:
    _seed(hermes_home, "root")
    _agent(hermes_home, """
        db.end_session("root", "compression")
        db.create_session("tip", source="cli", parent_session_id="root")
        db.create_session("branch", source="cli", parent_session_id="root", model_config={"_branched_from": "root"})
        db.create_session("reset-fork", source="cli", parent_session_id="root", model_config={"_reset_from": "root"})
        db.create_session("delegate", source="subagent", parent_session_id="tip", model_config={"_delegate_from": "tip"},
            user_id="human", session_key="delegate-route", chat_id="delegate-peer")
        db.append_message("delegate", "user", "delegate")
        db.end_session("delegate", "compression")
        db.create_session("delegate-tip", source="subagent", parent_session_id="delegate",
            user_id="human", session_key="delegate-route", chat_id="delegate-peer")
        for sid in ("tip", "delegate-tip", "branch", "reset-fork"):
            db.append_message(sid, "user", sid)
    """)
    _settled(hermes_home, "delegate-tip")
    other_profile = hermes_home / "profiles" / "other"
    other_profile.mkdir(parents=True)
    _seed(other_profile, "root")
    sessions = hermes_home / "sessions"
    sessions.mkdir(exist_ok=True)
    for sid in ("root", "tip", "delegate", "delegate-tip", "branch", "reset-fork"):
        (sessions / f"session_{sid}.json").write_text(sid, encoding="utf-8")
    proc = SidecarProcess(hermes_home)
    try:
        assert _delete(proc, hermes_home, target) == {"ok": True, "committed": True}
    finally:
        proc.close()
    assert sorted(_rows(hermes_home, "SELECT id FROM sessions")) == ["branch", "reset-fork"]
    assert sorted(_rows(hermes_home, "SELECT DISTINCT session_id FROM messages")) == ["branch", "reset-fork"]
    assert sorted(p.name for p in sessions.iterdir()) == ["session_branch.json", "session_reset-fork.json"]
    assert _rows(other_profile, "SELECT id FROM sessions") == ["root"]


# TAL-2673: a held write lock or a failed manifest rolls the delete back (``committed`` false, the row kept); an artifact
# or media failure after the commit leaves only file cleanup for the next delete.
@pytest.mark.parametrize("failure", ["write_lock", "manifest", "artifact", "media"])
def test_runtime_delete_cleanup_failure_recovers_after_restart(hermes_home, failure) -> None:
    _seed(hermes_home, "cli-a")
    _settled(hermes_home)
    sessions = hermes_home / "sessions"
    sessions.mkdir(exist_ok=True)
    artifact = sessions / "session_cli-a.json"
    artifact.write_text("keep until committed", encoding="utf-8")
    _agent(hermes_home, f"""
        import sys
        sys.path.insert(0, {str(SIDECAR_ROOT)!r})
        from talaria_sidecar.methods import state_db
        holder = None
        if {failure!r} == "write_lock":  # another process's open write transaction
            import sqlite3
            from persistence.sqlite._holder import StoreHolder as Writer
            Writer._WRITE_PATIENCE_S = 0.5  # the Agent's 20 s lock wait, shortened; the outcome is the same
            holder = sqlite3.connect(Path({str(hermes_home)!r}) / "state.db", isolation_level=None)
            holder.execute("BEGIN IMMEDIATE")
        elif {failure!r} == "manifest":
            original = Path.write_text
            def fail_manifest(path, *args, **kwargs):
                if path.name.startswith(".cleanup_manifest_"):
                    raise OSError("injected manifest failure")
                return original(path, *args, **kwargs)
            Path.write_text = fail_manifest
        elif {failure!r} == "artifact":
            state_db._clean_artifacts = lambda *args, **kwargs: False
        else:
            import session_retention
            def fail_media(*args, **kwargs):
                raise OSError("injected media failure")
            session_retention.collect_retired_media = fail_media
        result = state_db.delete_cli_session(Path({str(hermes_home)!r}), "cli-a")
        if holder is not None:
            holder.rollback()
            holder.close()
        assert result["ok"] is False
        assert result["committed"] is ({failure!r} in ("artifact", "media")), result
        if result["committed"]:
            assert result["deleted_ids"] == ["cli-a"]
    """)
    assert artifact.exists()
    assert bool(_rows(hermes_home, "SELECT id FROM sessions")) == (failure in ("write_lock", "manifest"))
    assert bool(list(sessions.glob(".cleanup_manifest_*.json"))) == (failure in ("artifact", "media"))
    proc = SidecarProcess(hermes_home)
    try:
        assert _delete(proc, hermes_home, "cli-a") == {"ok": True, "committed": True}
    finally:
        proc.close()
    assert _rows(hermes_home, "SELECT id FROM sessions") == []
    assert list(sessions.iterdir()) == []


@pytest.mark.parametrize("mode", ["record", "raises"])
def test_the_delete_fires_the_profile_on_session_delete_hook_once(hermes_home, mode) -> None:
    """TAL-1262: a profile plugin hears one ``on_session_delete`` for the whole compression chain, after the commit; a
    raising hook never fails the delete."""
    profile = hermes_home / "profiles" / "deleting"
    plugin = profile / "plugins" / "delete-test"
    plugin.mkdir(parents=True)
    (plugin / "plugin.yaml").write_text("name: delete-test\nversion: 0.0.1\n")
    action = "raise RuntimeError('synthetic plugin failure')" if mode == "raises" else "pass"
    (plugin / "__init__.py").write_text(f"""import json, sqlite3
from hermes_constants import get_hermes_home

def register(ctx):
    def deleted(**kwargs):
        home = get_hermes_home()
        remaining = sqlite3.connect(home / 'state.db').execute('SELECT COUNT(*) FROM sessions').fetchone()[0]
        with open(home / 'deleted.jsonl', 'a') as events:
            fields = ('session_id', 'reason', 'profile', 'deleted_ids', 'sessions_dir')
            events.write(json.dumps({{**{{key: kwargs.get(key) for key in fields}}, 'remaining': remaining}}) + '\\n')
        {action}
    ctx.register_hook('on_session_delete', deleted)
""")
    (profile / "config.yaml").write_text("plugins:\n  isolation: in_process\n  enabled: [delete-test]\n")
    _seed(profile, "cli-root")
    _agent(profile, """
        db.end_session("cli-root", "compression")
        db.create_session(session_id="cli-tip", source="cli", parent_session_id="cli-root")
        db.append_message("cli-tip", "user", "continued")
    """)
    proc = SidecarProcess(hermes_home)
    try:
        assert _delete(proc, profile, "cli-root") == {"ok": True, "committed": True}
    finally:
        proc.close()
    assert _rows(profile, "SELECT id FROM sessions") == []
    log = profile / "deleted.jsonl"
    events = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    sessions_dirs = [Path(event.pop("sessions_dir") or "").resolve() for event in events]
    assert events == [{"session_id": "cli-root", "reason": "delete", "profile": "deleting", "deleted_ids": ["cli-root", "cli-tip"], "remaining": 0}]
    assert sessions_dirs == [(profile / "sessions").resolve()]
    assert not (hermes_home / "deleted.jsonl").exists()
