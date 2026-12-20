"""TAL-2793: the Git a headless sidecar call may launch. On a Mac without the Command Line Tools ``/usr/bin/git`` is
Apple's stub, and launching it opens the Tools installer. The Agent's ``hermes_platform.resolver.git`` decides when the
Agent is importable; the server's mirror is ``packages/server/src/workspace/git-executable.ts``."""

from __future__ import annotations

import errno
import os
import subprocess
import sys
import time

PLATFORM = sys.platform
APPLE_GIT = "/usr/bin/git"
_selected: tuple[str, float] | None = None


def _ships_git(developer: str) -> bool:
    """A developer directory, or the Xcode app holding one, with Git."""
    return any(os.path.isfile(git) and os.access(git, os.X_OK)
               for git in (os.path.join(root, "usr", "bin", "git") for root in (developer, os.path.join(developer, "Contents", "Developer"))))


def _xcode_select(env) -> str:
    """``xcode-select -p``, held for a minute, or 5 s while it names nothing, so installing or moving the tools takes
    effect promptly."""
    global _selected
    if _selected and time.monotonic() < _selected[1]:
        return _selected[0]
    try:
        found = subprocess.run(["/usr/bin/xcode-select", "-p"], capture_output=True, text=True, stdin=subprocess.DEVNULL,
                               timeout=2, env=None if env is None else dict(env), check=False)
        developer = found.stdout.strip() if found.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        developer = ""
    _selected = (developer, time.monotonic() + (60 if developer else 5))
    return developer


def usable_git(candidate: str, env=None) -> bool:
    """False only for macOS's uninstalled stub, which launching opens the Tools installer."""
    if PLATFORM != "darwin" or os.path.realpath(candidate) != os.path.realpath(APPLE_GIT):
        return True
    try:
        from hermes_platform.resolver.git import is_usable_git_executable
        return is_usable_git_executable(candidate, env, platform=PLATFORM, apple_stub_path=APPLE_GIT)
    except Exception:  # before the Agent loads, an Agent without the resolver, or a torn checkout's half-written one
        developer = (os.environ if env is None else env).get("DEVELOPER_DIR", "").strip() or _xcode_select(env)
        return bool(developer) and _ships_git(developer)


def git_executable(env=None, cwd=None) -> str:
    """The Git to launch from ``cwd`` with ``env``: plain ``git`` off macOS; on macOS the first Git on PATH, a relative
    entry taken from ``cwd`` as the launch does, that is not the uninstalled stub. None raises ``FileNotFoundError``,
    as launching a missing Git would."""
    if PLATFORM != "darwin":
        return "git"
    path = (os.environ if env is None else env).get("PATH", os.defpath)
    base = os.getcwd() if cwd is None else os.fspath(cwd)
    for entry in path.split(os.pathsep):
        candidate = os.path.join(base, entry, "git")
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK) and usable_git(candidate, env):
            return candidate
    raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), "git")
