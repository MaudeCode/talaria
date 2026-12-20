"""TAL-2740: a deleted or markerless profile home is never listed as a profile, and no read of it writes there."""

from __future__ import annotations

import pathlib

from conftest import SidecarProcess, requires_agent
from talaria_sidecar import SIDECAR_RPC_VERSION


def _profile(base: pathlib.Path, name: str) -> pathlib.Path:
    home = base / "profiles" / name
    home.mkdir(parents=True)
    (home / "config.yaml").write_text(f"model: {name}-model\n")
    return home


def _tombstone(base: pathlib.Path, name: str) -> None:
    deleted = base / "profiles" / ".deleted"
    deleted.mkdir(exist_ok=True)
    (deleted / name).write_bytes(b"deleted\n")


def _sidecar(base: pathlib.Path) -> SidecarProcess:
    sidecar = SidecarProcess(base)
    assert sidecar.result("runtime.handshake", {"rpc_version": SIDECAR_RPC_VERSION})["compatible"]
    return sidecar


@requires_agent
def test_profile_list_shows_only_live_profiles(hermes_home: pathlib.Path) -> None:
    _profile(hermes_home, "live")
    (hermes_home / "profiles" / "ghost").mkdir()  # a cron heartbeat or log rotation leftover: no identity marker
    _profile(hermes_home, "gone")
    _tombstone(hermes_home, "gone")  # a delete in flight or interrupted: identity still on disk
    sidecar = _sidecar(hermes_home)
    try:
        rows = sidecar.result("profiles.list", {"base_home": str(hermes_home)})["profiles"]
        assert [(row["name"], row["is_default"]) for row in rows] == [("default", True), ("live", False)]
    finally:
        sidecar.close()


def _snapshot(home: pathlib.Path) -> list[str]:
    return sorted(str(path.relative_to(home)) for path in home.rglob("*"))


@requires_agent
def test_reads_of_a_dead_profile_return_nothing_and_leave_no_state(tmp_path: pathlib.Path) -> None:
    base = tmp_path / "hermes-data"  # a custom default home: not ``~/.hermes``
    base.mkdir()
    live, stale = _profile(base, "live"), _profile(base, "stale")
    ghost, removed = base / "profiles" / "ghost", base / "profiles" / "removed"
    (ghost / "cron").mkdir(parents=True)  # a markerless leftover of a cron heartbeat
    sidecar = _sidecar(base)
    try:
        def create(home: pathlib.Path) -> str:
            job = {"schedule": "every 1h", "prompt": "say hi", "model": "m", "provider": "p"}
            return sidecar.result("cron.create", {"profile_home": str(home), "job": job})["job"]["id"]

        def listed(home: pathlib.Path) -> list[str]:
            return [job["id"] for job in sidecar.result("cron.list", {"profile_home": str(home), "probe_store": True})["jobs"]]

        saved = {home: create(home) for home in (base, live, stale)}
        _tombstone(base, "stale")
        assert listed(base) == [saved[base]] and listed(live) == [saved[live]]
        # A request that resolved the profile before its delete, or the server's background sweep over profiles/*, reads
        # nothing there and leaves no state behind: a rebuilt identity file would bring a markerless home back as a profile.
        for home in (stale, ghost):
            before = _snapshot(home)
            assert listed(home) == [] and sidecar.result("state_db.prune_advice", {"profile_home": str(home)}) == {"advice": None}
            assert _snapshot(home) == before, home
        assert listed(removed) == [] and sidecar.result("state_db.prune_advice", {"profile_home": str(removed)}) == {"advice": None}
        assert not removed.exists()
    finally:
        sidecar.close()
