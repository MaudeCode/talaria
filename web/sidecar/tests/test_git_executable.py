"""TAL-2793: the sidecar never launches macOS's uninstalled Git stub, which opens the Command Line Tools installer.
Synthetic platform, PATH and Agent resolver; nothing is launched."""

from __future__ import annotations

import os
import pathlib
import subprocess
import sys
import threading
import types

import pytest

from conftest import patch_subprocess_run
from talaria_sidecar import agent_mutation, git, runtime
from talaria_sidecar.methods import worktree


def _git_at(directory: pathlib.Path) -> str:
    directory.mkdir(parents=True)
    path = directory / "git"
    path.write_text("#!/bin/sh\n")
    path.chmod(0o755)
    return str(path)


@pytest.fixture
def mac(tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> pathlib.Path:
    """A Mac whose Apple Git (``tmp/stub/git``) is the stub: its developer directory ``tmp/none`` ships no Git. The
    Agent resolver is not importable, as before the Agent loads."""
    monkeypatch.setattr(git, "PLATFORM", "darwin")
    monkeypatch.setattr(git, "APPLE_GIT", _git_at(tmp_path / "stub"))
    monkeypatch.setitem(sys.modules, "hermes_platform.resolver.git", None)
    (tmp_path / "none").mkdir()
    monkeypatch.setenv("DEVELOPER_DIR", str(tmp_path / "none"))
    return tmp_path


def test_boot_identity_and_worktree_create_answer_missing_git_on_a_stub_only_path(mac: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PATH", str(mac / "stub"))
    (mac / "repo").mkdir()

    with pytest.raises(runtime._RevisionUnavailable, match="HEAD: Git launch error"):
        runtime._git(mac / "repo", "HEAD", "rev-parse", "HEAD")
    with pytest.raises(FileNotFoundError):
        worktree.create(str(mac / "repo"))


def _pull_receipt(root: pathlib.Path, git_line: str = "") -> None:
    (root / ".git").mkdir(parents=True)
    (root / ".git" / "hermes-update-pull").write_text(f"pid=1\npre={'a' * 40}\ntarget={'b' * 40}\n{git_line}")


@pytest.mark.parametrize("receipt_git", ["", "stub"])
def test_agent_update_and_native_source_repair_answer_missing_git_on_a_stub_only_path(
        mac: pathlib.Path, monkeypatch: pytest.MonkeyPatch, receipt_git: str) -> None:
    """TAL-3259: every Agent update Git launch goes through ``_command``; the repair reads the pull receipt's Git."""
    monkeypatch.setenv("PATH", str(mac / "stub"))
    launch = lambda argv, **_: pytest.fail(f"launched {argv[0]}")
    patch_subprocess_run(monkeypatch, agent_mutation, launch)
    _pull_receipt(mac / "agent", f"git={git.APPLE_GIT}\n" if receipt_git else "")

    with pytest.raises(FileNotFoundError):
        agent_mutation._command(["git", "rev-parse", "HEAD"], mac / "agent", 10, threading.Event(), types.SimpleNamespace(popen=launch))
    with pytest.raises(FileNotFoundError):
        agent_mutation._native_source_repair(mac / "agent")


def _torn_agent_resolver(directory: pathlib.Path, monkeypatch: pytest.MonkeyPatch, source: str) -> None:
    """The repaired checkout's half-written Agent resolver after an interrupted source move: found by name, then
    raising on import or when called."""
    resolver = directory / "torn" / "hermes_platform" / "resolver"
    resolver.mkdir(parents=True)
    (resolver.parent / "__init__.py").write_text("")
    (resolver / "__init__.py").write_text("")
    (resolver / "git.py").write_text(source)
    for name in ("hermes_platform", "hermes_platform.resolver", "hermes_platform.resolver.git"):
        monkeypatch.delitem(sys.modules, name, raising=False)
    monkeypatch.syspath_prepend(str(directory / "torn"))


@pytest.mark.parametrize("torn", ["def is_usable_git_executable(\n", "def is_usable_git_executable(*_, **__): return torn\n"],
                         ids=["import", "call"])
@pytest.mark.parametrize("receipt_git", ["recorded", "stub", ""])
def test_native_source_repair_and_its_receipt_name_one_usable_git(
        mac: pathlib.Path, monkeypatch: pytest.MonkeyPatch, receipt_git: str, torn: str) -> None:
    """The repair launches the receipt's Git unless it is the stub, and records the Git it chose there, because the
    Agent's recorded launch repair launches the receipt's ``git=`` (or the first Git on PATH) without checking it."""
    recorded, real = _git_at(mac / "recorded"), _git_at(mac / "real")
    named = {"recorded": recorded, "stub": git.APPLE_GIT, "": ""}[receipt_git]
    expected = recorded if receipt_git == "recorded" else real
    _torn_agent_resolver(mac, monkeypatch, torn)
    monkeypatch.setenv("PATH", f"{mac / 'stub'}:{mac / 'real'}")
    launched = []
    patch_subprocess_run(monkeypatch, agent_mutation, lambda argv, **_: launched.append(argv[0]) or subprocess.CompletedProcess(argv, 0, "a" * 40, ""))
    _pull_receipt(mac / "agent", f"git={named}\n" if named else "")
    receipt = mac / "agent" / ".git" / "hermes-update-pull"
    os.utime(receipt, ns=(0, 1_000_000_000))  # a stale receipt: the Agent hands a fresh one to a live updater

    with pytest.raises(RuntimeError, match="no complete native launch-repair procedure"):
        agent_mutation._native_source_repair(mac / "agent")
    assert set(launched) == {expected}
    assert receipt.read_text().splitlines() == ["pid=1", f"pre={'a' * 40}", f"target={'b' * 40}", f"git={expected}"]
    assert receipt.stat().st_mtime_ns == 1_000_000_000


def test_a_usable_git_later_on_path_is_launched_instead_of_the_stub(mac: pathlib.Path) -> None:
    real = _git_at(mac / "real")
    none = str(mac / "none")
    assert git.git_executable({"PATH": f"{mac / 'stub'}:{mac / 'real'}", "DEVELOPER_DIR": none}) == real
    assert git.git_executable({"PATH": "real", "DEVELOPER_DIR": none}, cwd=mac) == real


def test_apple_git_is_launched_once_the_developer_directory_ships_git(mac: pathlib.Path) -> None:
    _git_at(mac / "tools" / "usr" / "bin")
    assert git.git_executable({"PATH": str(mac / "stub"), "DEVELOPER_DIR": str(mac / "tools")}) == git.APPLE_GIT


def test_the_agent_resolver_decides_apple_git_when_the_agent_has_one(mac: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> None:
    asked = []
    resolver = types.SimpleNamespace(is_usable_git_executable=lambda path, env, **host: asked.append((path, host)) or True)
    monkeypatch.setitem(sys.modules, "hermes_platform.resolver.git", resolver)

    assert git.git_executable({"PATH": str(mac / "stub")}) == git.APPLE_GIT
    assert asked == [(git.APPLE_GIT, {"platform": "darwin", "apple_stub_path": git.APPLE_GIT})]


def test_off_macos_the_launch_finds_git_as_before(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(git, "PLATFORM", "linux")
    assert git.git_executable({"PATH": ""}) == "git"
