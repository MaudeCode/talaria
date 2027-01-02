"""Sidecar test harness: spawn ``python -m talaria_sidecar`` on the Agent venv.

Every test owns a disposable HERMES_HOME. The Agent checkout is
``TALARIA_WEB_AGENT_DIR`` (``scripts/test.sh`` supplies the cached pinned release
when unset); the interpreter is ``TALARIA_WEB_PYTHON``, else the checkout's venv.
Tests never touch ``~/.hermes``, nor test against its Agent.
"""

from __future__ import annotations

import functools
import importlib.machinery
import json
import os
import pathlib
import queue
import socket
import sqlite3
import subprocess
import sys
import textwrap
import threading
import time
import types
import warnings
from collections import OrderedDict
from contextlib import contextmanager, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

SIDECAR_ROOT = pathlib.Path(__file__).resolve().parent.parent
FIXTURES = pathlib.Path(__file__).resolve().parent / "fixtures"
# Holds the network guard, loaded as sitecustomize by every process of a case that shares the PM store.
OFFLINE = pathlib.Path(__file__).resolve().parent / "offline"
sys.path.insert(0, str(SIDECAR_ROOT / "scripts"))
pytest.register_assert_rewrite('suite_runner')
import agent_fork
from agent_fork import ForkedProcess, ForkHelper
from suite_runner import EVENT_CEILING, PM_STORE, case_layer, harness_process_scan, kill_tree, link_pm_store, needs_agent, process_snapshot, running_case

pytest_plugins = ['suite_runner']


def configured_agent_dir() -> pathlib.Path | None:
    raw = os.environ.get("TALARIA_WEB_AGENT_DIR", "")
    if raw and (pathlib.Path(raw).expanduser() / "run_agent.py").exists():
        return pathlib.Path(raw).expanduser().resolve()
    return None


def discover_python(agent_dir: pathlib.Path | None) -> str | None:
    if os.environ.get('TALARIA_TEST_LAYER') == 'process':
        return sys.executable
    if os.environ.get("TALARIA_WEB_PYTHON"):
        return os.environ["TALARIA_WEB_PYTHON"]
    if agent_dir:
        for venv in ("venv", ".venv"):
            candidate = agent_dir / venv / "bin" / "python"
            if candidate.exists():
                return str(candidate)
    return None


AGENT_DIR = configured_agent_dir()
AGENT_PYTHON = discover_python(AGENT_DIR)
requires_agent = pytest.mark.requires_agent


def pytest_runtest_setup(item):
    if needs_agent(item) and (AGENT_DIR is None or AGENT_PYTHON is None):
        pytest.skip("pinned Hermes Agent checkout with venv not found")


# For a wait inside a command that ``EVENT_CEILING`` ends from outside: it fails first and names what never happened.
STEP_CEILING = EVENT_CEILING / 2


def wait_for(predicate, describe=lambda: ""):
    """``predicate()`` once it holds, under the suite's one ceiling."""
    deadline = time.monotonic() + EVENT_CEILING
    while not (value := predicate()):
        assert time.monotonic() < deadline, describe() or f"still not true after {EVENT_CEILING:g} s"
        time.sleep(.02)
    return value


# ``ledger_db()``: a committing connection to ``$HERMES_HOME/state.db``, where every supported Agent keeps its
# ``async_delegations`` ledger; Agent v0.23.3 dropped ``tools.async_delegation._transaction``.
LEDGER_PRELUDE = f"""
import contextlib, os, sqlite3

@contextlib.contextmanager
def ledger_db():
    conn = sqlite3.connect(os.path.join(os.environ["HERMES_HOME"], "state.db"), timeout={EVENT_CEILING})
    try:
        with conn:
            yield conn
    finally:
        conn.close()
"""

# A seeding script's opening on the Agent's interpreter: ``db`` is the Agent's ``SessionDB`` stand-in for
# ``$HERMES_HOME/state.db``, which carries the session and message verbs, and ``store`` its storage interface handle.
STORE_PRELUDE = """
import os
from pathlib import Path
from hermes_state import SessionDB
from persistence_assembly import open_persistence, profile_scope
HOME = Path(os.environ["HERMES_HOME"])
db = SessionDB(db_path=HOME / "state.db")
store = open_persistence(profile_scope(home=HOME), eager=True)

def lease(sid, holder):
    return store.coordination.try_acquire_turn_lease(session_id=sid, holder=holder)

def lock(sid, holder):
    return store.coordination.try_acquire_compression_lock(session_id=sid, holder=holder)

def unlock(sid, holder):
    return store.coordination.release_compression_lock(session_id=sid, holder=holder)

def hide(sid):
    return store.sessions.set_hidden(sid, True)

def archive(sid):
    return store.sessions.set_archived(sid, True)

def deliver(sid, text, metadata):
    from persistence.conversation.messages import DelegationDelivery
    return store.messages.append_delegation_delivery(sid, DelegationDelivery(text, metadata))

# The api_server surface gateway.wake.persist_delegation_delivery reads.
class DeliveryAdapter:
    def _ensure_session_db(self):
        return db
    def _ensure_store(self):
        return store
    def _store_beside(self, handle):
        return store
""" + LEDGER_PRELUDE


def run_store_script(hermes_home: pathlib.Path, body: str, *, sidecar: bool = False, **extra: str) -> None:
    """Run ``body`` after ``STORE_PRELUDE`` on the Agent's interpreter against ``hermes_home``, closing both handles."""
    script = STORE_PRELUDE + textwrap.dedent(body) + "\ndb.close()\nstore.close()\n"
    path = f"{SIDECAR_ROOT}:{AGENT_DIR}" if sidecar else str(AGENT_DIR)
    run_agent(["-c", script], env=isolated_env(hermes_home, PYTHONPATH=path, **extra), check=True)


_fork_lock = threading.Lock()


@functools.cache
def fork_helper() -> ForkHelper | None:
    """This worker's helper for forked Agent starts; None when it cannot start, and every start is then an ordinary one."""
    env = isolated_env(pathlib.Path("/nonexistent"))
    del env["PYTHONPATH"]
    try:
        with harness_process_scan():
            return ForkHelper.start(AGENT_PYTHON, AGENT_DIR, env)
    except OSError as error:
        warnings.warn(f"Agent processes start the ordinary way: {error}", stacklevel=1)
        return None


@pytest.hookimpl(trylast=True)  # after suite_runner names the case, which its launch check needs
def pytest_runtest_logstart(nodeid):
    """Load the fork helper before the worker's first Agent case starts its clock. The load is the worker's (TAL-3651)."""
    if case_layer(nodeid) == "compatibility" and AGENT_DIR and agent_fork.supported():
        fork_helper()


def start_agent(args: list[str], *, real: str = "", **options) -> subprocess.Popen:
    """Start the Agent's interpreter on ``args``; every test starts an Agent process here. ``options`` are ``Popen``'s.

    Where ``agent_fork.supported``, the process is forked from a helper that already loaded the Agent's libraries. A test
    that checks starting itself names what it checks in ``real`` and gets an ordinary start. So does a command whose
    environment or directories would change what the helper loaded (``ForkHelper.can_run``), and every command once the
    helper failed. TESTING.md says when to use ``real``.
    """
    command = [str(AGENT_PYTHON), *map(str, args)]
    # A fixture process is no worker: it uses the helper it was forked from, or none.
    if not real and agent_fork.supported() and AGENT_DIR and (agent_fork.INHERITED or running_case()):
        env = dict(options.get("env") or os.environ)
        cwd = str(options.get("cwd") or os.getcwd())
        with _fork_lock:
            helper = agent_fork.INHERITED or fork_helper()
        if helper and env.get("TALARIA_SIDECAR_AGENT_DIR", str(AGENT_DIR)) == str(AGENT_DIR) and helper.can_run(command[1:], cwd, env):
            try:
                return ForkedProcess(helper, command, **{**options, "env": env, "cwd": cwd})
            except OSError as error:
                warnings.warn(f"This Agent process starts the ordinary way: {error}", stacklevel=1)
    return subprocess.Popen(command, **options)


def run_agent(args: list[str], *, real: str = "", capture_output: bool = False, check: bool = False, input: str | None = None,
              **options) -> subprocess.CompletedProcess:
    """``subprocess.run`` over ``start_agent``. It takes no deadline: a command that hangs until the ceiling is killed with
    every process it started and fails with its output, so the command's own waits need none either."""
    if capture_output:
        options.update(stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if input is not None:
        options["stdin"] = subprocess.PIPE
    with start_agent(args, real=real, **options) as process:
        try:
            out, err = process.communicate(input, timeout=EVENT_CEILING)
        except BaseException as stopped:
            kill_tree(process.pid)
            if not isinstance(stopped, subprocess.TimeoutExpired):
                raise
            out, err = process.communicate(timeout=STEP_CEILING)  # what it printed before the kill
            raise AssertionError(f"the command did not end within {stopped.timeout:g} s: {(out or '')[-4000:]}{(err or '')[-4000:]}") from None
    done = subprocess.CompletedProcess(process.args, process.returncode, out, err)
    if check:
        done.check_returncode()
    return done


def isolated_env(hermes_home: pathlib.Path, *, home: pathlib.Path | None = None, **extra: str) -> dict[str, str]:
    """Environment for a process on the Agent's interpreter: a disposable home and only PATH from the caller."""
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(home or hermes_home.parent),
        "HERMES_HOME": str(hermes_home),
        "PYTHONPATH": str(SIDECAR_ROOT),
        # The Agent's hermes_state refuses paths that look like a test tree
        # unless told the state is disposable; every home here is.
        "HERMES_STATE_DB_GUARD_BYPASS": "1",
        # A tirith scan downloads tirith into the home and leaves a detached
        # threat-DB updater writing there after the test ends.
        "TIRITH_ENABLED": "0",
        # Direct Agent helpers use the sidecar's existing no-install policy too;
        # otherwise native Git selection boots PM inside every disposable home.
        "HERMES_DISABLE_LAZY_INSTALLS": "1",
    }
    # GitHub's relocated Linux Python (actions/setup-python) only loads libpython with this set.
    if os.environ.get("LD_LIBRARY_PATH"):
        env["LD_LIBRARY_PATH"] = os.environ["LD_LIBRARY_PATH"]
    env.update(extra)
    return env


def owner_plugins(*enabled: str) -> dict[str, list[str]]:
    """The ``plugins`` config of a disposable real owner. No test connects a messaging adapter, yet an owner imports every
    bundled one its config does not disable, about 15% of each boot (TAL-3591)."""
    adapters = sorted(f"platforms/{manifest.parent.name}" for manifest in AGENT_DIR.glob("plugins/platforms/*/plugin.yaml"))
    return {"disabled": adapters, **({"enabled": list(enabled)} if enabled else {})}


def peer_env(tmp_path: pathlib.Path) -> dict[str, str]:
    """Environment of a fixture peer that imports this module on the Agent's interpreter. The peer puts ``TEST_PACKAGES``,
    where pytest lives, last on its path: the Agent's own libraries win, and its process can be forked."""
    return isolated_env(tmp_path / "hermes", TALARIA_WEB_AGENT_DIR=str(AGENT_DIR), TALARIA_WEB_PYTHON=str(AGENT_PYTHON),
                        PYTHONPATH=str(SIDECAR_ROOT), TEST_PACKAGES=str(pathlib.Path(pytest.__file__).parent.parent))


def share_pm_store(root: pathlib.Path) -> dict[str, str]:
    """Link a disposable Hermes root's machine-scoped PM toolchain and uv cache into the store the runner seeded with the
    provisioned PM tools, and return the environment that runs the case offline: the network guard and an offline uv.
    A case that would still download (a direct pytest run has no store) fails fast with the guard's error (TAL-1985)."""
    if store := os.environ.get(PM_STORE):
        link_pm_store(root, pathlib.Path(store))
    return {"PYTHONPATH": os.pathsep.join([str(OFFLINE), str(SIDECAR_ROOT)]), "UV_OFFLINE": "1"}


def agent_script(home: pathlib.Path, code: str) -> None:
    """Run ``code`` on the Agent's interpreter in ``home``'s isolated environment, with the Agent checkout on its path."""
    result = run_agent(["-c", "import sys; sys.path.insert(0, sys.argv[1]);\n" + code, AGENT_DIR], env=isolated_env(home), capture_output=True, text=True)
    assert result.returncode == 0, result.stdout + result.stderr


def ledger_row(home: pathlib.Path, job_id: str) -> dict:
    """The job's newest attempt in the Agent's executions ledger."""
    with sqlite3.connect(f"file:{home / 'cron/executions.db'}?mode=ro", uri=True) as db:
        db.row_factory = sqlite3.Row
        return dict(db.execute("select * from executions where job_id=? order by rowid desc limit 1", (job_id,)).fetchone())


def listed_running(sidecar: SidecarProcess, home: pathlib.Path, job_id: str) -> dict:
    """The only job's listed row while its run is live. Read once: a listing that leaves out a live run hides Stop, so it
    fails here, with what the ledger and the sidecar's log say about the run."""
    listing = sidecar.result("cron.list", {"profile_home": str(home)})
    [listed] = listing["jobs"]
    if listed["live_execution"] is None:
        try:
            row = ledger_row(home, job_id)
        except (TypeError, sqlite3.Error) as error:  # no row, or an unreadable ledger
            row = repr(error)
        pytest.fail("\n".join(["cron.list shows no live_execution for a running job", f"listing: {listing}", f"ledger row: {row}",
                               "sidecar stderr:", *sidecar.stderr_lines[-40:]]))
    return listed


class SidecarProcess:
    """Drive one sidecar over stdio from a test."""

    def __init__(self, hermes_home: pathlib.Path, *, env: dict | None = None, python: str | None = None, agent_dir: pathlib.Path | None = None, args: list[str] | None = None, real: str = ""):
        environ = isolated_env(hermes_home, **{
            "TALARIA_SIDECAR_AGENT_DIR": str(agent_dir or AGENT_DIR or ""),
            "PYTHONUNBUFFERED": "1",
            "TALARIA_SIDECAR_LOG_LEVEL": "DEBUG",
            **(env or {}),
        })
        args = args or ["-m", "talaria_sidecar"]
        options = {"cwd": str(SIDECAR_ROOT), "env": environ, "stdin": subprocess.PIPE, "stdout": subprocess.PIPE, "stderr": subprocess.PIPE, "text": True, "bufsize": 1}
        if python or AGENT_PYTHON is None:  # a chosen interpreter
            self.proc = subprocess.Popen([python or sys.executable, *args], **options)
        else:
            self.proc = start_agent(args, real=real, **options)
        self._next_id = 0
        self._lines: queue.Queue = queue.Queue()
        self.stderr_lines: list[str] = []
        threading.Thread(target=self._pump, daemon=True).start()
        threading.Thread(target=self._pump_stderr, daemon=True).start()

    def _pump(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            self._lines.put(json.loads(line))
        self._lines.put(None)

    def _pump_stderr(self) -> None:
        assert self.proc.stderr is not None
        for line in self.proc.stderr:
            self.stderr_lines.append(line.rstrip("\n"))

    def send(self, message: dict) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(json.dumps(message) + "\n")
        self.proc.stdin.flush()

    def request(self, method: str, params: dict | None = None) -> int:
        self._next_id += 1
        self.send({"jsonrpc": "2.0", "id": self._next_id, "method": method, "params": params or {}})
        return self._next_id

    def next_message(self, timeout: float | None = None) -> dict | None:
        """The next message, or None once the sidecar exited. Only a read that expects silence passes ``timeout``, and
        ends with ``queue.Empty``."""
        if timeout is not None:
            return self._lines.get(timeout=timeout)
        return self._awaited("send a message")

    def _awaited(self, step: str) -> dict | None:
        """The next message. A sidecar that hangs until the ceiling is killed with every process it started."""
        try:
            return self._lines.get(timeout=EVENT_CEILING)
        except queue.Empty:
            kill_tree(self.proc.pid)
        raise AssertionError(f"the sidecar did not {step} within {EVENT_CEILING:g} s: {self.stderr_lines[-10:]}")

    def call(self, method: str, params: dict | None = None) -> tuple[dict, list[dict]]:
        """Send a request and collect its stream frames until the response."""
        request_id = self.request(method, params)
        frames: list[dict] = []
        while True:
            message = self._awaited(f"answer {method}")
            if message is None:
                raise RuntimeError(f"sidecar exited before answering {method}: {self.stderr_lines[-10:]}")
            if message.get("method") == "stream" and message["params"]["id"] == request_id:
                frames.append(message["params"])
                continue
            if message.get("id") == request_id:
                return message, frames

    def result(self, method: str, params: dict | None = None) -> dict:
        message, _ = self.call(method, params)
        assert "error" not in message, message["error"]
        return message["result"]

    def close(self) -> int:
        if self.proc.stdin:
            try:
                self.proc.stdin.close()
            except OSError:
                pass
        try:
            return self.proc.wait(timeout=EVENT_CEILING)
        except subprocess.TimeoutExpired:
            kill_tree(self.proc.pid)
        raise AssertionError(f"the sidecar did not exit within {EVENT_CEILING:g} s of its input closing: {self.stderr_lines[-10:]}")


def answer_completion(handler: BaseHTTPRequestHandler, deltas: list[dict], finish: str, *, stream: bool = True,
                      usage: dict | None = None, model: str = "stub") -> None:
    """Answer an OpenAI-compatible chat request with ``deltas``: one SSE chunk each, a ``finish`` chunk and ``[DONE]``
    when ``stream``, else one JSON message merging them. A client that hung up gets nothing more."""
    extra = {"usage": usage} if usage else {}
    if stream:
        chunks = [{"index": 0, "delta": delta, "finish_reason": None} for delta in deltas] + [{"index": 0, "delta": {}, "finish_reason": finish}]
        parts = [f"data: {json.dumps({'id': model, 'object': 'chat.completion.chunk', 'created': 0, 'model': model, 'choices': [choice], **(extra if choice['finish_reason'] else {})})}\n\n"
                 for choice in chunks] + ["data: [DONE]\n\n"]
    else:
        message = {"role": "assistant", "content": None}
        for delta in deltas:
            message.update(delta)
        if "tool_calls" in message:
            message["tool_calls"] = [{k: v for k, v in call.items() if k != "index"} for call in message["tool_calls"]]
        parts = [json.dumps({"id": model, "object": "chat.completion", "created": 0, "model": model,
                             "choices": [{"index": 0, "message": message, "finish_reason": finish}], **extra})]
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream" if stream else "application/json")
    handler.end_headers()
    with suppress(BrokenPipeError, ConnectionResetError):
        for part in parts:  # one write per chunk, so a streaming client sees each delta before the next
            handler.wfile.write(part.encode())
            handler.wfile.flush()


class FakeModel(BaseHTTPRequestHandler):
    """An OpenAI-compatible model for ``serve_model``: quiet, no metadata, and each request answered by ``answer(body)``."""

    def answer(self, body: dict) -> None:
        raise NotImplementedError

    def log_message(self, *args):  # noqa: D102 - quiet
        pass

    def do_GET(self):  # noqa: N802 - model probes: no metadata
        self.send_response(404)
        self.end_headers()

    def do_POST(self):  # noqa: N802
        self.answer(json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}"))


class OneToolCallModel(FakeModel):
    """An OpenAI-compatible model that answers the first request with ``first_call(body)``, then with text."""

    def first_call(self, body: dict) -> dict:
        raise NotImplementedError

    def answer(self, body: dict) -> None:
        answered = any(m.get("role") == "tool" for m in body.get("messages", []))
        delta, finish = ({"role": "assistant", "content": "done"}, "stop") if answered else (
            {"role": "assistant", "content": None, "tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": self.first_call(body)}]}, "tool_calls")
        answer_completion(self, [delta], finish, stream=bool(body.get("stream")),
                          usage={"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2})


@contextmanager
def serve_model(handler: type[FakeModel]):
    """Serve ``handler`` on a free local port; yields its OpenAI-compatible base URL."""
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}/v1"
    finally:
        server.shutdown()


@pytest.fixture(autouse=True)
def isolated_chat_agent_cache():
    # Do not import chat into synthetic runner projects or bootstrap probes.
    chat = sys.modules.get('talaria_sidecar.methods.chat')
    # A dependency on pytest's monkeypatch fixture promotes it to autouse,
    # retaining every test's subprocess mocks through process-leak teardown.
    # Keep this cache patch independent so test mocks unwind before that scan.
    with pytest.MonkeyPatch.context() as patch:
        if chat is not None:
            patch.setattr(chat, '_AGENT_CACHE', OrderedDict())
        yield


@pytest.fixture(autouse=True)
def no_surviving_processes(tmp_path_factory: pytest.TempPathFactory, request):
    """Fail a test that leaves a process naming the session's temp tree running, so cleanup never races a writer."""
    yield
    # Fast cases cannot launch children; the audit guard fails even swallowed attempts.
    if case_layer(request.node.nodeid) == 'fast':
        return
    base = str(tmp_path_factory.getbasetemp())
    # Agent v0.22.6+ runs its hourly scratch prune in a child detached from the command that
    # started it (hermes_constants_scratch_detach). It exits on its own; let it finish before cleanup.
    deadline = time.monotonic() + EVENT_CEILING
    while True:
        rows = process_snapshot()
        # The runner and its parents may name the temp tree themselves (--basetemp).
        parents, runner, pid = {pid: ppid for pid, ppid, _, _ in rows}, set(), os.getpid()
        while pid > 1 and pid not in runner:
            runner.add(pid)
            pid = parents.get(pid, 0)
        left = [(pid, args) for pid, _, _, args in rows if base in args and pid not in runner]
        if time.monotonic() > deadline or not any("hermes_constants_scratch_detach" in args for _, args in left):
            break
        time.sleep(.1)
    for pid, _ in left:
        try:
            os.kill(pid, 9)
        except ProcessLookupError:
            pass
    assert not left, f"processes outlived the test: {left}"


@pytest.fixture
def hermes_home(tmp_path: pathlib.Path) -> pathlib.Path:
    home = tmp_path / "home" / ".hermes"
    home.mkdir(parents=True)
    return home


def fake_module(monkeypatch: pytest.MonkeyPatch, name: str, /, **attrs) -> types.ModuleType:
    """Install a stand-in module ``name`` holding ``attrs`` for one test. A missing parent package is registered, and each
    parent gets its child as an attribute, as an import would; ``monkeypatch`` undoes all of it after the test."""
    module = child = types.ModuleType(name)
    vars(module).update(attrs)
    monkeypatch.setitem(sys.modules, name, module)
    while "." in name:
        name, _, leaf = name.rpartition(".")
        parent = sys.modules.get(name)
        if parent is None:
            parent = types.ModuleType(name)
            parent.__path__ = []
            parent.__spec__ = importlib.machinery.ModuleSpec(name, None, is_package=True)
            monkeypatch.setitem(sys.modules, name, parent)
        monkeypatch.setattr(parent, leaf, child, raising=False)
        child = parent
    return module


class _SubprocessProxy:
    """Module-scoped view of ``subprocess`` with only ``run`` replaced."""

    def __init__(self, wrapped, run):
        self._wrapped = wrapped
        self.run = run

    def __getattr__(self, name: str):
        return getattr(self._wrapped, name)


def patch_subprocess_run(monkeypatch: pytest.MonkeyPatch, module: types.ModuleType, run) -> None:
    """Replace ``module.subprocess.run`` without mutating the process-wide ``subprocess`` module.

    Other modules (such as ``talaria_sidecar.git``) keep the real ``subprocess.run``, so an unrelated
    launch cannot leak into this module's fake and is caught by the fast-layer process guard.
    """
    monkeypatch.setattr(module, "subprocess", _SubprocessProxy(module.subprocess, run))


def stub_agent_cli(monkeypatch: pytest.MonkeyPatch) -> None:
    """Stand in for the ``hermes_cli`` package and the native model catalog ``AgentRuntime.load`` imports before run_agent."""
    fake_module(monkeypatch, "hermes_cli.models")


def stub_live_turn_keys(monkeypatch: pytest.MonkeyPatch) -> None:
    """Stand in for the Agent's ``without_live_turn_keys`` (test_chat_state_db runs the real one) and ``turn_row_index``."""
    fake_module(monkeypatch, "session_rules.results", without_live_turn_keys=lambda rows: [
        {key: value for key, value in row.items() if key not in ("_turn_token", "_merged_turn_spans")} for row in rows])
    fake_module(monkeypatch, "session_rules.turns", turn_row_index=lambda rows, uid: next(
        (index for index, row in enumerate(rows) if uid and row.get("message_uid") == uid), -1))


@pytest.fixture
def sidecar(hermes_home: pathlib.Path):
    proc = SidecarProcess(hermes_home)
    yield proc
    proc.close()


@pytest.fixture
def handshaken(sidecar: SidecarProcess):
    """A sidecar that completed a compatible handshake."""
    from talaria_sidecar import SIDECAR_RPC_VERSION

    result = sidecar.result("runtime.handshake", {"rpc_version": SIDECAR_RPC_VERSION})
    assert result["compatible"], result
    return sidecar


# Loaded as the sidecar's sitecustomize: a flock that has to wait for another holder connects to the test first.
_FLOCK_WATCH = """
import fcntl, os, socket
_flock, _port = fcntl.flock, int(os.environ["TALARIA_TEST_FLOCK_WATCH_PORT"])
def flock(fd, operation):
    if operation & (fcntl.LOCK_NB | fcntl.LOCK_UN):
        return _flock(fd, operation)
    try:
        return _flock(fd, operation | fcntl.LOCK_NB)
    except BlockingIOError:
        socket.create_connection(("127.0.0.1", _port)).close()
        return _flock(fd, operation)
fcntl.flock = flock
"""


@pytest.fixture
def lock_watched(tmp_path: pathlib.Path, hermes_home: pathlib.Path):
    """A handshaken sidecar whose ``lock_waited()`` returns once one of its flocks is queued behind another holder."""
    from talaria_sidecar import SIDECAR_RPC_VERSION

    watch = tmp_path / "flock-watch"
    watch.mkdir()
    (watch / "sitecustomize.py").write_text(_FLOCK_WATCH, encoding="utf-8")
    with socket.create_server(("127.0.0.1", 0)) as server:
        server.settimeout(EVENT_CEILING)
        proc = SidecarProcess(hermes_home, env={"PYTHONPATH": os.pathsep.join([str(watch), str(SIDECAR_ROOT)]),
                                                "TALARIA_TEST_FLOCK_WATCH_PORT": str(server.getsockname()[1])})
        proc.lock_waited = lambda: server.accept()[0].close()
        try:
            assert proc.result("runtime.handshake", {"rpc_version": SIDECAR_RPC_VERSION})["compatible"]
            yield proc
        finally:
            proc.close()


def load_schema(method: str) -> dict:
    """Load the JSON Schema exported from the contracts package for a method result."""
    schemas = json.loads((FIXTURES / "schemas.json").read_text())
    return schemas[method]


def _type_ok(value, expected: str) -> bool:
    return {
        "object": isinstance(value, dict),
        "array": isinstance(value, list),
        "string": isinstance(value, str),
        "integer": isinstance(value, int) and not isinstance(value, bool),
        "number": isinstance(value, (int, float)) and not isinstance(value, bool),
        "boolean": isinstance(value, bool),
        "null": value is None,
    }[expected]


def validate(value, schema: dict | bool, path: str = "$") -> list[str]:
    """Minimal JSON Schema (draft 2020-12 subset) validator: enough for Zod's output."""
    if isinstance(schema, bool):
        return [] if schema else [f"{path}: value is disallowed"]
    errors: list[str] = []
    if "anyOf" in schema:
        if not any(not validate(value, option, path) for option in schema["anyOf"]):
            errors.append(f"{path}: matches none of anyOf")
        return errors
    if "const" in schema and value != schema["const"]:
        return [f"{path}: expected const {schema['const']!r}"]
    if "enum" in schema and value not in schema["enum"]:
        return [f"{path}: {value!r} not in enum"]
    expected = schema.get("type")
    if isinstance(expected, list):
        if not any(_type_ok(value, option) for option in expected):
            return [f"{path}: {type(value).__name__} not one of {expected}"]
        expected = next(option for option in expected if _type_ok(value, option))
    elif isinstance(expected, str) and not _type_ok(value, expected):
        return [f"{path}: expected {expected}, got {type(value).__name__}"]
    if expected == "object":
        for key in schema.get("required", []):
            if key not in value:
                errors.append(f"{path}.{key}: required")
        props = schema.get("properties", {})
        for key, sub in props.items():
            if key in value:
                errors.extend(validate(value[key], sub, f"{path}.{key}"))
        additional = schema.get("additionalProperties", True)
        if additional is False:
            for key in value:
                if key not in props:
                    errors.append(f"{path}.{key}: unexpected property")
        elif isinstance(additional, dict):
            for key in value:
                if key not in props:
                    errors.extend(validate(value[key], additional, f"{path}.{key}"))
    if expected in ("number", "integer") and "minimum" in schema and value < schema["minimum"]:
        errors.append(f"{path}: below minimum {schema['minimum']}")
    if expected == "array":
        if "minItems" in schema and len(value) < schema["minItems"]:
            errors.append(f"{path}: too few items")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            errors.append(f"{path}: too many items")
        prefix = schema.get("prefixItems", [])
        for index, item in enumerate(value):
            sub = prefix[index] if index < len(prefix) else schema.get("items", True)
            errors.extend(validate(item, sub, f"{path}[{index}]"))
    return errors


def assert_matches(method: str, value) -> None:
    errors = validate(value, load_schema(method))
    assert not errors, f"{method} result does not match the contract schema: {errors}"
