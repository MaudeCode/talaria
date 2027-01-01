#!/usr/bin/env python3
"""Validate Convex in an anonymous local deployment with a disposable HOME."""

from contextlib import suppress
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parent.parent
MAC = sys.platform == "darwin"


def trial_processes(trial, group):
    """Find live group members and detached executors owned by this run."""
    # macOS has no /proc. Ask lsof for just this user's working directories.
    uid = str(os.getuid())
    directories = {}
    if MAC:
        listing = subprocess.check_output(
            ["/usr/sbin/lsof", "-wnP", "-a", "-u", uid, "-d", "cwd", "-Fpn"],
            start_new_session=True, timeout=5)
        for line in listing.splitlines():
            if line.startswith(b"p"):
                pid = int(line[1:])
            elif line.startswith(b"n"):
                directories[pid] = line[1:]

    # Include the initial environment: executors can inherit HOME or TMPDIR
    # while changing directory and replacing their command line.
    marker = re.compile(rb"(?:^|[\s=])" + re.escape(os.fsencode(trial)) + rb"(?=/|\s|$)")
    listing = subprocess.check_output(
        ["ps", "-wwE" if MAC else "eww", "-U", uid, "-o", "pid=,pgid=,stat=,command="],
        start_new_session=True, timeout=5)
    for line in listing.splitlines():
        pid, pgid, state, *command = line.split(None, 3)
        pid = int(pid)
        if pid == os.getpid() or state.startswith(b"Z"):
            continue
        if int(pgid) == group or (command and marker.search(command[0])):
            yield pid
            continue
        if MAC:
            cwd = directories.get(pid, b"")
        else:
            try:
                cwd = os.readlink(os.fsencode(f"/proc/{pid}/cwd"))
            except (FileNotFoundError, PermissionError, ProcessLookupError):
                continue
        if marker.match(cwd):
            yield pid


def stop_deployment(child, trial):
    # The CLI may already have exited while its backend still owns the group.
    try:
        for sig, grace in ((signal.SIGTERM, 1), (signal.SIGKILL, 3)):
            with suppress(ProcessLookupError):
                os.killpg(child.pid, sig)
            deadline = time.monotonic() + grace
            signalled = set()
            while True:
                survivors = set(trial_processes(trial, child.pid))
                if not survivors:
                    return
                for pid in survivors - signalled:
                    with suppress(ProcessLookupError):
                        if os.getpgid(pid) != child.pid:
                            os.kill(pid, sig)
                signalled.update(survivors)
                if time.monotonic() >= deadline:
                    break
                time.sleep(0.05)
        raise RuntimeError(f"Convex processes still running: {sorted(survivors)}")
    finally:
        # Always reap the direct child, even if process enumeration failed.
        if child.poll() is None:
            with suppress(ProcessLookupError):
                os.killpg(child.pid, signal.SIGKILL)
        child.wait(timeout=3)


def main():
    interrupted = None

    def interrupt(signum, frame):
        # Never raise out of Popen before we have its PID, or out of cleanup.
        nonlocal interrupted
        interrupted = interrupted or signum

    signal.signal(signal.SIGINT, interrupt)
    signal.signal(signal.SIGTERM, interrupt)
    node = subprocess.check_output(["node", "-p", "process.execPath"], text=True).strip()
    # The macOS per-user temp path can push .tmpXXXXXX/.executor.sock
    # beyond the Unix socket path limit once the trial directory is added.
    with tempfile.TemporaryDirectory(prefix="talaria-convex-", dir="/tmp" if MAC else None) as temporary:
        trial = Path(temporary).resolve()
        project = trial / "relay"
        project.mkdir()
        for name in ("package.json", "pnpm-lock.yaml", "tsconfig.json"):
            destination = project / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / "relay" / name, destination)
        shutil.copytree(ROOT / "relay/convex", project / "convex")
        (project / "node_modules").symlink_to(ROOT / "relay/node_modules", target_is_directory=True)
        (trial / "home").mkdir()
        (trial / "tmp").mkdir()
        caller_home = os.environ.get("HOME")
        if caller_home:
            # Share only the downloaded binary/dashboard cache across runs; keep ~/.convex deployment state disposable.
            with suppress(OSError):
                cache = Path(caller_home).resolve() / ".cache" / "convex"
                cache.mkdir(parents=True, exist_ok=True)
                trial_cache = trial / "home" / ".cache"
                trial_cache.mkdir(parents=True, exist_ok=True)
                (trial_cache / "convex").symlink_to(cache, target_is_directory=True)
        env = {"PATH": str(Path(node).parent) + os.pathsep + os.environ["PATH"],
               "HOME": str(trial / "home"), "TMPDIR": str(trial / "tmp"),
               "CONVEX_AGENT_MODE": "anonymous", "CONVEX_DISABLE_TELEMETRY": "1"}
        if interrupted:
            return 128 + interrupted
        child = subprocess.Popen([
            node, str(ROOT / "relay/node_modules/convex/bin/main.js"), "dev", "--once",
            "--typecheck", "disable", "--tail-logs", "disable",
        ], cwd=project, env=env, stdin=subprocess.DEVNULL, start_new_session=True)
        try:
            while not interrupted and child.poll() is None:
                with suppress(subprocess.TimeoutExpired):
                    child.wait(timeout=0.2)
        finally:
            stop_deployment(child, trial)
    if interrupted:
        return 128 + interrupted
    if child.returncode:
        return child.returncode if child.returncode > 0 else 128 - child.returncode
    print("PASS isolated local Convex validation")
    return 0


if __name__ == "__main__":
    sys.exit(main())
