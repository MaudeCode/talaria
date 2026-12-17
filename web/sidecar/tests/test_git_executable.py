"""TAL-2793: the sidecar never launches macOS's uninstalled Git stub, which opens the Command Line Tools installer.
Synthetic platform, PATH and Agent resolver; nothing is launched."""

from __future__ import annotations

import pathlib
import sys
import types

import pytest

from talaria_sidecar import git, runtime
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
