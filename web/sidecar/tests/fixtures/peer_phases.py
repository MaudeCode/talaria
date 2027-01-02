"""What a real-owner peer did and where its time went: ``MODES {...}`` on stdout, ``PHASES {...}`` on stderr (TAL-1780)."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
import json
from pathlib import Path
import subprocess
import sys
import time

from conftest import STEP_CEILING, start_agent

# Each poll is a full reconnect through a sidecar and the owner. Tighter polling only takes CPU from the turn being
# waited for, most of all with parallel peers on a small CI runner.
POLL_SECONDS = .25
PEER_DAEMON = str(Path(__file__).with_name("gateway_peer_daemon.py"))
# The one-shot note an owner since v1.0.5 appends to a CLI-launched chat's first turn Talaria submits (TAL-3237).
SURFACE_NOTE = "\n\n[System: This conversation is now being answered on a different interface: "


def setup_owner_env(env):
    """An owner that never runs inference itself needs no first-turn tool and SDK warmup.

    Platform recovery and plugin catalog loading still run on every boot.
    """
    return dict(env, HERMES_STARTUP_WARMUP_TIMEOUT="0")


def warm_sidecar(sidecar, empty):
    """Import the Agent in ``sidecar`` while its owner boots. Returns the wait for the import to finish.

    The first gateway RPC imports the Agent lazily. It probes the ``empty`` home this creates, so the read can't
    race the owner's publication or attach.
    """
    empty.mkdir()
    probe = sidecar.request("gateway.create", {"profile_home": str(empty), "probe": True})

    def warmed():
        reply = sidecar.next_message()
        assert reply and reply["id"] == probe and reply["result"]["state"] == "stopped", reply
    return warmed


def held_request(handler):
    """A held provider's request body with the surface note cut from its newest user turn, so the provider matches that
    turn's text. The note goes to ``server.surface_notes``; the handler's stream replays the cut body."""
    import io
    body = json.loads(handler.rfile.read(int(handler.headers["Content-Length"])))
    user = next((m for m in reversed(body.get("messages", [])) if m["role"] == "user"), None)
    if user and isinstance(user.get("content"), str) and SURFACE_NOTE in user["content"]:
        user["content"], note = user["content"].split(SURFACE_NOTE, 1)
        handler.server.__dict__.setdefault("surface_notes", []).append(SURFACE_NOTE.lstrip() + note)
    raw = json.dumps(body).encode()
    handler.headers.replace_header("Content-Length", str(len(raw)))
    handler.rfile = io.BytesIO(raw)
    return body


def ready_owner(home, proc, log):
    """The gateway ``proc`` runs in ``home``, as it describes itself once ready."""
    from local_recovery_probe import control

    if proc.poll() is not None:
        raise AssertionError(log.read_text())
    try:
        desc = control(home, "identify")
    except (OSError, ValueError):
        return None
    return desc if desc.get("pid") == proc.pid and desc.get("state") == "ready" else None


def stop_owner(proc):
    if proc.poll() is None:
        proc.kill()
    proc.wait(timeout=STEP_CEILING)


@contextmanager
def owner_daemon(agent, home, env, *, barrier, fixture="local_recovery_daemon.py", command=None):
    """The Agent's ``local_recovery_probe.daemon``, with the gateway started by ``start_agent``."""
    from local_recovery_probe import seed_offline_models_dev
    from tests.waiting import wait_until

    seed_offline_models_dev(env.get("HERMES_HOME", home))
    command = list(command) if command is not None else ([agent / "tests/gateway/fixtures" / fixture] if barrier else ["-m", "gateway.run"])
    path = home / ("first.log" if barrier else "restart.log")
    with path.open("w") as log:
        proc = start_agent(command, cwd=agent, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
        try:
            yield proc, wait_until(lambda: ready_owner(home, proc, path), timeout=STEP_CEILING, interval=.05, what="gateway ready")
        finally:
            stop_owner(proc)


class Phases:
    def __init__(self, started):
        self.started = started
        self.imports = time.monotonic() - started
        self.startup = self.teardown = 0.0
        self.probes = {}

    @contextmanager
    def daemon(self, agent, home, env, *, warm_sidecars=(), **kwargs):
        """``owner_daemon`` with its boot and stop charged to startup and teardown."""
        with self.daemons(owner_daemon(agent, home, env, **kwargs), home=home, warm_sidecars=warm_sidecars) as [owner]:
            yield owner

    @contextmanager
    def successor(self, agent, home, env):
        """Import a fresh gateway while the first boots. Only the handoff starts it."""
        from tests.waiting import wait_until

        path = home / "successor.log"
        with path.open("w") as log, start_agent(
            [PEER_DAEMON, "--successor"], cwd=agent, env=env, stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT,
        ) as proc:
            @contextmanager
            def activate(previous):
                assert previous.poll() is not None, "previous gateway is still running"
                proc.stdin.write(b"1")
                proc.stdin.close()
                wait_until(lambda: ready_owner(home, proc, path), timeout=STEP_CEILING, interval=.05, what="replacement gateway ready")
                try:
                    yield proc
                finally:
                    stop_owner(proc)

            try:
                yield lambda previous: self.daemons(activate(previous))
            finally:
                stop_owner(proc)  # Also covers a failed first boot or handoff.

    def siblings(self, agent, home, env, alpha, *, warm_sidecars=()):
        """Two standalone profiles sharing the same disposable host."""
        alpha_env = dict(env, HERMES_HOME=str(alpha), OPENAI_API_KEY="alpha-only")
        return self.daemons(owner_daemon(agent, home, env, barrier=True, fixture=PEER_DAEMON),
                            owner_daemon(agent, alpha, alpha_env, barrier=True, fixture=PEER_DAEMON),
                            home=home, warm_sidecars=warm_sidecars)

    @contextmanager
    def daemons(self, *contexts, home=None, warm_sidecars=()):
        """Boot independent owners together, with each sidecar's Agent import, and charge the group once, in wall time."""
        entered = time.monotonic()
        imports = [warm_sidecar(sidecar, home.parent / f"unserved-{index}") for index, sidecar in enumerate(warm_sidecars)]
        with ExitStack() as stack:
            if len(contexts) == 1:
                owners = [stack.enter_context(contexts[0])]
            else:
                # Give each boot its own registered cleanup. Join even a late success
                # before unwinding the stacks if a sibling fails to enter.
                slots = [stack.enter_context(ExitStack()) for _ in contexts]
                with ThreadPoolExecutor(max_workers=len(contexts)) as pool:
                    boots = [pool.submit(slot.enter_context, context) for slot, context in zip(slots, contexts)]
                owners = [boot.result() for boot in boots]
            for warmed in imports:
                warmed()
            self.startup += time.monotonic() - entered
            try:
                yield owners
            finally:
                stopping = time.monotonic()
        self.teardown += time.monotonic() - stopping

    @contextmanager
    def probe(self, mode):
        begun, owner = time.monotonic(), self.startup + self.teardown
        try:
            yield
        finally:
            self.probes[mode] = round(time.monotonic() - begun - (self.startup + self.teardown - owner), 2)

    def report(self):
        print("PHASES " + json.dumps({"imports": round(self.imports, 2), "startup": round(self.startup, 2), "probes": self.probes,
                                      "teardown": round(self.teardown, 2), "total": round(time.monotonic() - self.started, 2)}),
              file=sys.stderr, flush=True)


def report_modes(ran, skipped, failed=None):
    """The test proves from this line that no requested mode was silently dropped."""
    print("MODES " + json.dumps({"ran": ran, "skipped": skipped, "failed": failed}), flush=True)
