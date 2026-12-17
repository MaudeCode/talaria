"""What a real-owner peer did and where its time went: ``MODES {...}`` on stdout, ``PHASES {...}`` on stderr (TAL-1780)."""
from contextlib import contextmanager
import json
import sys
import time

# Each poll is a full reconnect through a sidecar and the owner. Tighter polling only takes CPU from the turn being
# waited for, most of all with parallel peers on a small CI runner.
POLL_SECONDS = .25
# The one-shot note an owner since v1.0.5 appends to a CLI-launched chat's first turn Talaria submits (TAL-3237).
SURFACE_NOTE = "\n\n[System: This conversation is now being answered on a different interface: "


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


class Phases:
    def __init__(self, started):
        self.started = started
        self.imports = time.monotonic() - started
        self.startup = self.teardown = 0.0
        self.probes = {}

    @contextmanager
    def daemon(self, factory, *args, **kwargs):
        """``local_recovery_probe.daemon`` with its boot and stop charged to startup and teardown."""
        entered = time.monotonic()
        with factory(*args, **kwargs) as owner:
            self.startup += time.monotonic() - entered
            try:
                yield owner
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
