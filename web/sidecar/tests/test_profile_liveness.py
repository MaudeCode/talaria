"""TAL-2740: a deleted or markerless profile home is never listed as a profile, and its cron store is never read."""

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
def test_cron_list_reads_no_store_of_a_dead_profile(tmp_path: pathlib.Path) -> None:
    base = tmp_path / "hermes-data"  # a custom default home: not ``~/.hermes``
    base.mkdir()
    live, stale = _profile(base, "live"), _profile(base, "stale")
    removed = base / "profiles" / "removed"
    sidecar = _sidecar(base)
    try:
        def create(home: pathlib.Path) -> str:
            job = {"schedule": "every 1h", "prompt": "say hi", "model": "m", "provider": "p"}
            return sidecar.result("cron.create", {"profile_home": str(home), "job": job})["job"]["id"]

        def listed(home: pathlib.Path) -> list[str]:
            return [job["id"] for job in sidecar.result("cron.list", {"profile_home": str(home), "probe_store": True})["jobs"]]

        saved = {home: create(home) for home in (base, live, stale)}
        _tombstone(base, "stale")
        before = _snapshot(stale)
        assert listed(base) == [saved[base]] and listed(live) == [saved[live]]
        # A request that resolved the profile before its delete reads nothing, and leaves no cron state behind.
        assert listed(stale) == [] and _snapshot(stale) == before
        assert listed(removed) == [] and not removed.exists()
    finally:
        sidecar.close()
