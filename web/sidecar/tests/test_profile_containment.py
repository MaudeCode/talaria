"""TAL-579: ``profiles/*`` entries that resolve outside the profiles root are never listed or entered as profiles.
TAL-2740: a contained symlink is checked for liveness under its own name, and an unreadable entry hides only itself."""

from __future__ import annotations

import os
import pathlib

from conftest import SidecarProcess, requires_agent
from talaria_sidecar import SIDECAR_RPC_VERSION


@requires_agent
def test_profile_scans_skip_entries_that_escape_the_profiles_root(hermes_home: pathlib.Path, tmp_path: pathlib.Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "config.yaml").write_text("model: outside-model\n")
    profiles = hermes_home / "profiles"
    (profiles / "work").mkdir(parents=True)
    (profiles / "work" / "config.yaml").write_text("model: work-model\n")
    (profiles / "rogue").symlink_to(outside)
    (profiles / "inside").symlink_to(profiles / "work")
    # The alias was deleted; its target, the live ``work``, was not.
    (profiles / "alias").symlink_to(profiles / "work")
    (profiles / ".deleted").mkdir()
    (profiles / ".deleted" / "alias").write_bytes(b"deleted\n")
    locked = profiles / "locked"
    if os.geteuid() != 0:  # root reads an unreadable home, so only a non-root run has one
        locked.mkdir()
        (locked / "config.yaml").write_text("model: locked-model\n")
        locked.chmod(0)
    sidecar = SidecarProcess(hermes_home)
    try:
        assert sidecar.result("runtime.handshake", {"rpc_version": SIDECAR_RPC_VERSION})["compatible"]
        rows = sidecar.result("profiles.list", {"base_home": str(hermes_home)})["profiles"]
        assert [row["name"] for row in rows] == ["default", "inside", "work"]
        # A contained symlink answers the target it was checked against, so retargeting the link cannot redirect a reader.
        assert {row["name"]: row["path"] for row in rows}["inside"] == str((profiles / "work").resolve())
        recovered, _ = sidecar.call("process.recover", {"base_home": str(hermes_home)})
        assert recovered.get("result") == {"homes": 3}, recovered
    finally:
        if locked.exists():
            locked.chmod(0o700)
        sidecar.close()
