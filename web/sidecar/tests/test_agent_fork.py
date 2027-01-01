"""The helper that forks the suite's Agent processes, over a synthetic library and the test interpreter."""
import contextlib
import json
import os
import pathlib
import select
import signal
import subprocess
import sys

import pytest

import conftest
from agent_fork import ForkedProcess, ForkHelper, supported
from conftest import EVENT_CEILING, isolated_env


@pytest.fixture
def library(tmp_path):
    """A directory standing in for the Agent's, with the module every helper here preloads."""
    if not supported():
        pytest.skip("this system cannot fork Agent processes")
    directory = tmp_path / "library"
    directory.mkdir()
    (directory / "shared_library.py").write_text("import os\nREGION = os.environ.get('REGION')\nseen = []\n")
    return directory


@contextlib.contextmanager
def helper_for(library, *preload):
    helper = ForkHelper.start(sys.executable, library, isolated_env(library), preload)
    try:
        yield helper
    finally:
        helper.close()


@pytest.fixture
def helper(library):
    with helper_for(library, "shared_library") as helper:
        yield helper


def start(helper, tmp_path, code, *args, **extra):
    return ForkedProcess(helper, [sys.executable, "-c", code, *args], env=isolated_env(tmp_path / "home", PYTHONPATH=str(helper.agent_dir), **extra),
                         cwd=str(tmp_path), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


STATE = """
import json, os, sys
import shared_library
shared_library.seen.append(sys.argv[1])
os.environ["LEFT_BY"] = sys.argv[1]
print(json.dumps([os.getpid(), os.getsid(0), os.environ["HERMES_HOME"], os.environ.get("ONLY"), shared_library.seen]), flush=True)
sys.stdin.readline()
print(os.environ["LEFT_BY"])
"""


def test_children_of_one_helper_share_no_state(helper, tmp_path):
    for name in ("a", "b"):
        (tmp_path / name).mkdir()
    first = start(helper, tmp_path / "a", STATE, "first", ONLY="a")
    opened = json.loads(first.stdout.readline())
    second = start(helper, tmp_path / "b", STATE, "second")
    assert json.loads(second.stdout.readline()) == [second.pid, second.pid, str(tmp_path / "b/home"), None, ["second"]]
    assert opened == [first.pid, first.pid, str(tmp_path / "a/home"), "a", ["first"]]
    assert first.communicate("\n", timeout=EVENT_CEILING) == ("first\n", "") and second.communicate("\n", timeout=EVENT_CEILING) == ("second\n", "")
    assert first.returncode == second.returncode == 0


def test_a_child_shows_the_command_and_environment_it_runs(helper, tmp_path):
    code = "import json; print(json.dumps([open('/proc/self/' + name).read().split(chr(0)) for name in ('cmdline', 'environ')]))"
    command, environment = json.loads(start(helper, tmp_path, code, "an argument", ONLY="here").communicate(timeout=EVENT_CEILING)[0])
    assert command == [sys.executable, "-c", code, "an argument", ""]
    assert {"ONLY=here", f"HERMES_HOME={tmp_path / 'home'}"} <= set(environment)


def test_a_forked_process_forks_its_own_from_the_same_helper(helper, tmp_path):
    code = """
import os, sys
from agent_fork import INHERITED, ForkedProcess
child = ForkedProcess(INHERITED, [sys.executable, "-c", "import os; print(os.getppid(), flush=True); raise SystemExit(3)"], env=dict(os.environ))
print(child.wait())
"""
    assert start(helper, tmp_path, code).communicate(timeout=EVENT_CEILING) == (f"{helper.process.pid}\n3\n", "")


@pytest.mark.parametrize(("code", "status", "error"), [
    pytest.param("raise SystemExit(7)", 7, "", id="exit"),
    pytest.param("raise ValueError('uncaught')", 1, "ValueError: uncaught", id="error"),
    pytest.param("import os, signal; os.kill(os.getpid(), signal.SIGTERM)", -signal.SIGTERM, "", id="signal"),
])
def test_the_caller_sees_how_a_child_ended(helper, tmp_path, code, status, error):
    child = start(helper, tmp_path, code)
    assert error in child.communicate(timeout=EVENT_CEILING)[1]
    assert child.returncode == child.poll() == status


# A pytest worker in miniature: it forks one waiting child, names the processes, then ends as its parent says.
WORKER = """
import os, pathlib, sys
sys.path[:0] = sys.argv[2:]
from agent_fork import ForkedProcess, ForkHelper
helper = ForkHelper.start(sys.executable, pathlib.Path(sys.argv[1]), dict(os.environ), ("shared_library",))
child = ForkedProcess(helper, [sys.executable, "-c", "import signal; signal.pause()"], env=dict(os.environ))
print(helper.process.pid, child.pid, flush=True)
sys.stdin.readline()
"""


@pytest.mark.parametrize("killed", [None, "worker", "helper"])
def test_the_helper_and_its_children_end_with_the_worker(library, killed):
    worker = subprocess.Popen([sys.executable, "-c", WORKER, str(library), str(pathlib.Path(__file__).parent)], env=isolated_env(library),
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    watched = {}
    try:
        for name, pid in zip(("helper", "child"), map(int, worker.stdout.readline().split()), strict=True):
            watched[name] = pid, os.pidfd_open(pid)
        if killed:
            os.kill({"worker": worker.pid, "helper": watched["helper"][0]}[killed], signal.SIGKILL)
        if killed != "worker":
            worker.stdin.write("\n")
            worker.stdin.flush()
        for name, (_, pidfd) in watched.items():
            assert select.select([pidfd], [], [], EVENT_CEILING)[0], f"the {name} outlived its worker"
    finally:
        worker.kill()
        worker.communicate()
        for _, pidfd in watched.values():
            with contextlib.suppress(ProcessLookupError):
                signal.pidfd_send_signal(pidfd, signal.SIGKILL)
            os.close(pidfd)


@pytest.mark.parametrize(("source", "reason"), [
    pytest.param("import threading\nthreading.Thread(target=threading.Event().wait, daemon=True).start()", "it has 2 threads", id="thread"),
    pytest.param("import os\nHOME = os.path.expanduser('~/.hermes')", "a preloaded module read a home directory: unfit read HOME", id="home"),
    pytest.param("import os\nCOPY = dict(os.environ)", "a preloaded module read a home directory: unfit read ", id="environment-copy"),
])
def test_the_helper_refuses_to_fork_an_unfit_library(library, tmp_path, source, reason):
    (library / "unfit.py").write_text(source)
    with helper_for(library, "unfit") as helper, pytest.raises(RuntimeError, match=reason):
        start(helper, tmp_path, "pass")


def test_a_start_outlives_a_dead_helper(helper, tmp_path, monkeypatch):
    for name, value in {"AGENT_DIR": tmp_path, "AGENT_PYTHON": sys.executable, "fork_helper": lambda: helper}.items():
        monkeypatch.setattr(conftest, name, value)
    command = {"args": ["-c", "raise SystemExit(7)"], "cwd": tmp_path, "env": isolated_env(tmp_path / "home", TALARIA_SIDECAR_AGENT_DIR=str(tmp_path))}
    with conftest.start_agent(**command) as forked:
        assert isinstance(forked, ForkedProcess)
    helper.process.kill()
    helper.process.wait()
    with pytest.warns(UserWarning, match="starts the ordinary way"), conftest.start_agent(**command) as ordinary:
        assert not isinstance(ordinary, ForkedProcess)
    assert forked.returncode == ordinary.returncode == 7


def test_a_process_a_test_started_loads_no_helper_of_its_own(tmp_path):
    """It inherits the worker's environment, but only the worker starts enough Agents to be worth a helper."""
    if not supported():
        pytest.skip("this system cannot fork Agent processes")
    code = """
import sys, conftest
conftest.AGENT_DIR, conftest.AGENT_PYTHON = sys.argv[1], sys.executable
conftest.fork_helper = lambda: sys.exit("loaded a helper")
sys.exit(conftest.start_agent(["-c", ""]).wait())
"""
    started = subprocess.run([sys.executable, "-c", code, str(tmp_path)], cwd=pathlib.Path(__file__).parent, capture_output=True, text=True)
    assert started.returncode == 0, started.stderr


def test_the_helper_declines_a_command_that_would_load_something_else(helper, tmp_path):
    stand_in, unrelated = tmp_path / "stand-in", tmp_path / "unrelated"
    for directory, module in ((stand_in, "shared_library.py"), (unrelated, "another.py")):
        directory.mkdir()
        (directory / module).write_text("")
    def can_run(*args, cwd=tmp_path, **env):
        return helper.can_run([*args], str(cwd), {"PYTHONPATH": str(helper.agent_dir), **env})
    assert can_run("-c", "pass") and can_run("-m", "json", PYTHONPATH=f"{unrelated}:{helper.agent_dir}", OTHER="x")
    assert not can_run("-I", "-c", "pass"), "an interpreter option"
    assert not can_run("-c", "pass", PYTHONHASHSEED="1") and not can_run("-c", "pass", TZ="UTC"), "a variable read as the interpreter starts"
    assert not can_run("-c", "pass", REGION="north"), "a variable the preloaded module read"
    assert not can_run("-c", "pass", PYTHONPATH=f"{stand_in}:{helper.agent_dir}"), "a stand-in on the path"
    assert not can_run("-c", "pass", cwd=stand_in) and not can_run(str(stand_in / "script.py")), "a stand-in beside the program"
