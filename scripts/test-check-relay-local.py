#!/usr/bin/env python3
"""Exercise the local check with an offline Convex process tree."""

from contextlib import ExitStack
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import unittest

CHECK = Path(__file__).with_name("check-relay-local.py")
TIMEOUT = 20

# Each worker holds a connection until killed or the test closes its end. Only
# one ownership marker survives per worker, like an executor leaving the session.
NODE = r'''
import json, os, signal, socket, subprocess, sys
from pathlib import Path

if sys.argv[1] == "-p":
    print(__file__)
    sys.exit()

trial = Path.cwd().parent
tmp = Path(os.environ.get("TMPDIR", os.getcwd()))
worker = r"""
import os, signal, socket, sys
signal.signal(signal.SIGTERM, signal.SIG_IGN)
if sys.argv[1] == 'executor':
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(sys.argv[2])
control = socket.socket(socket.AF_UNIX)
control.settimeout(TIMEOUT)
control.connect(CONTROL)
control.sendall(sys.argv[1].encode() + b"\n")
control.recv(1)
"""
for role in ("backend", "executor", "cwd", "env"):
    args = [sys.executable, "-c", worker, role]
    if role == "executor":
        args.append(str(tmp / ".executor.sock"))
    subprocess.Popen(args, cwd=Path.cwd() if role == "cwd" else "/",
                     env=os.environ if role == "env" else {},
                     start_new_session=role != "backend")

control = socket.socket(socket.AF_UNIX)
control.settimeout(TIMEOUT)
control.connect(CONTROL)
control.sendall(json.dumps([str(trial), str(tmp), os.getsid(0) == os.getpid()]).encode() + b"\n")
sys.exit(int(control.recv(1) or b"1"))
'''


CACHE_NODE = r'''
import json, os, sys
from pathlib import Path

if sys.argv[1] == "-p":
    print(__file__)
    sys.exit()

home = Path(os.environ["HOME"])
cache_dir = home / ".cache" / "convex"
cached_hit = (cache_dir / "binaries" / "v1" / "backend").read_text() if (cache_dir / "binaries" / "v1" / "backend").exists() else None
(cache_dir / "binaries" / "v1").mkdir(parents=True, exist_ok=True)
(cache_dir / "binaries" / "v1" / "downloaded").write_text("cached-binary\n")
(home / ".convex").mkdir(parents=True, exist_ok=True)
(home / ".convex" / "anon-state").write_text("ephemeral\n")
Path(CAPTURE_PATH).write_text(json.dumps({
    "argv": sys.argv[2:],
    "cache_is_symlink": cache_dir.is_symlink(),
    "cached_hit": cached_hit,
}))
'''


class RelayLocalTests(unittest.TestCase):
    def test_preserves_convex_cache_and_disables_typecheck(self):
        with ExitStack() as stack:
            root = Path(stack.enter_context(tempfile.TemporaryDirectory(dir="/tmp"))).resolve()
            caller_home = root / "caller-home"
            existing = caller_home / ".cache" / "convex" / "binaries" / "v1" / "backend"
            existing.parent.mkdir(parents=True, exist_ok=True)
            existing.write_text("preexisting-binary\n")
            capture = root / "capture.json"
            node = root / "node"
            node.write_text(f"#!{sys.executable}\n" + CACHE_NODE.replace("CAPTURE_PATH", repr(str(capture))))
            node.chmod(0o700)
            result = subprocess.run(
                [sys.executable, CHECK],
                env={"PATH": f"{root}:{os.defpath}", "HOME": str(caller_home), "TMPDIR": str(root)},
                text=True, capture_output=True, timeout=TIMEOUT)
            self.assertEqual(result.returncode, 0, result.stderr)
            recorded = json.loads(capture.read_text())
            self.assertEqual(recorded["argv"], ["dev", "--once", "--typecheck", "disable", "--tail-logs", "disable"])
            self.assertTrue(recorded["cache_is_symlink"])
            self.assertEqual(recorded["cached_hit"], "preexisting-binary\n")
            self.assertEqual((caller_home / ".cache" / "convex" / "binaries" / "v1" / "downloaded").read_text(),
                             "cached-binary\n")
            self.assertFalse((caller_home / ".convex").exists())

    def test_reaps_local_deployment(self):
        for outcome in (0, 7, signal.SIGTERM, signal.SIGINT):
            with self.subTest(outcome=outcome), ExitStack() as stack:
                # Keep Unix socket names below the macOS limit.
                root = Path(stack.enter_context(tempfile.TemporaryDirectory(dir="/tmp"))).resolve()
                address = str(root / "control")
                server = stack.enter_context(socket.socket(socket.AF_UNIX))
                server.bind(address)
                server.listen()
                server.settimeout(TIMEOUT)
                node = root / "node"
                node.write_text(f"#!{sys.executable}\n" + NODE.replace("CONTROL", repr(address))
                                .replace("TIMEOUT", str(TIMEOUT)))
                node.chmod(0o700)
                check = stack.enter_context(subprocess.Popen(
                    [sys.executable, CHECK], start_new_session=True,
                    env={"PATH": f"{root}:{os.defpath}", "TMPDIR": str(root)},
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
                stack.callback(check.kill)
                workers = {}
                for _ in range(5):
                    conn, _ = server.accept()
                    stack.enter_context(conn)
                    conn.settimeout(TIMEOUT)
                    with conn.makefile("r") as ready:
                        message = ready.readline().strip()
                    if message.startswith("["):
                        cli = conn
                        trial, tmp, isolated = json.loads(message)
                    else:
                        workers[message] = conn
                self.assertEqual(set(workers), {"backend", "executor", "cwd", "env"})
                self.assertTrue((Path(tmp) / ".executor.sock").is_socket())
                if isinstance(outcome, signal.Signals):
                    check.send_signal(outcome)
                else:
                    cli.sendall(str(outcome).encode())
                status = check.wait(timeout=TIMEOUT)
                self.assertEqual([role for role, conn in workers.items() if not closed(conn)], [])
                self.assertFalse(Path(trial).exists())
                self.assertEqual(Path(tmp), Path(trial) / "tmp")
                self.assertTrue(isolated)
                if isinstance(outcome, signal.Signals):
                    self.assertEqual(status, 128 + outcome)
                else:
                    self.assertEqual(status, outcome)


def closed(conn):
    try:
        conn.setblocking(False)
        return conn.recv(1) == b""
    except BlockingIOError:
        return False


if __name__ == "__main__":
    unittest.main()
