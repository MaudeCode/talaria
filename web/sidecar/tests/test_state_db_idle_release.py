"""TAL-1746: a burst of ``state_db.*`` writes to one home moves that home's idle deadline instead of starting an idle
timer thread per write. In-process, with a stand-in handle registry and a test-owned monotonic clock (TAL-2163)."""

from __future__ import annotations

import threading
import types

from conftest import EVENT_CEILING
from talaria_sidecar import agent_store
from talaria_sidecar.methods import state_db


def test_a_write_burst_keeps_one_idle_thread_and_releases_every_reference(monkeypatch, tmp_path) -> None:
    acquired, released = [], []
    monkeypatch.setattr(agent_store, "acquire", lambda home: acquired.append(types.SimpleNamespace()) or acquired[-1])
    monkeypatch.setattr(agent_store, "release", released.append)
    monkeypatch.setattr(agent_store, "set_usage", lambda db, session_id, **kwargs: None)
    monkeypatch.setattr(state_db, "_pins", {})
    monkeypatch.setattr(state_db, "_idle_threads", {}, raising=False)
    monkeypatch.setattr(state_db, "_IDLE_RELEASE_S", 0.05)
    # The test owns the idle thread's clock: time stands still and its sleep lasts until the test advances the clock,
    # so it cannot expire on a slow runner. A write unpins the home while it runs, and an idle thread that looks then
    # exits, so each write waits for the thread to park first.
    now, parked, advanced = [1000.0], threading.Event(), threading.Event()
    monkeypatch.setattr(
        state_db, "time", types.SimpleNamespace(monotonic=lambda: now[0], sleep=lambda _: parked.set() or advanced.wait())
    )
    (tmp_path / "state.db").touch()
    started, live = [], []
    start = threading.Thread.start

    def counting_start(thread):
        started.append(thread)
        start(thread)

    monkeypatch.setattr(threading.Thread, "start", counting_start)
    for n in range(20):
        assert state_db.sync_session_usage(tmp_path, f"webui-{n}")
        assert parked.wait(EVENT_CEILING)
        live.append(sum(thread.is_alive() for thread in started))
    assert max(live) == 1
    assert len(started) == 1
    # Idle past the last write's deadline: the one pin is given back and its thread exits.
    now[0] += 1.0
    advanced.set()
    started[0].join(EVENT_CEILING)
    assert not started[0].is_alive()
    assert sorted(map(id, released)) == sorted(map(id, acquired))
