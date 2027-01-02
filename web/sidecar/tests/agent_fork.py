"""Fork a test's Agent process from a helper that already loaded the Agent's libraries (TAL-3652). Linux only.

``conftest.start_agent`` is the one caller. Each pytest worker starts one helper, which runs this file on the
Agent's interpreter. The helper imports ``PRELOAD`` and forks once per request. The child takes the environment, working
directory, arguments and standard streams of the process it replaces, then runs that command as its own main program.

A preloaded module must hold no state of one test. The helper records every variable a module reads while it loads:
reading a home directory makes it refuse every fork, and ``ForkHelper.can_run`` leaves a command whose environment
differs in another recorded variable to an ordinary start. ``talaria_sidecar`` and the Agent modules that read the home
therefore load after the fork.

The two ends speak over SOCK_SEQPACKET pairs, one message per packet. The helper's first packet is its greeting. A
request passes the three streams and a channel; the command travels over the channel, which then carries
``["pid", N]`` or ``["refused", why]``, and ``["exit", status]`` at the end.
"""

import ctypes
import gc
import importlib
import io
import json
import os
import pathlib
import runpy
import selectors
import signal
import socket
import subprocess
import sys
import threading
import types

# Entry points that load most of what ``run_agent`` imports, and none of the modules above them that read a home.
PRELOAD = ("tools.connectors.mcp_oauth", "openai", "persistence_assembly", "agent.terminal_env_provider", "approval.detection.remote_vcs",
           "fastapi", "aiohttp", "agent.subagents.background", "speech.voice.grok_live_client", "tools.skill_manager_scan", "tools.mcp.transport",
           "hermes_cli.plugins_dispatch", "tools.gateway_skills", "gateway.platform_registry", "pm.install", "hermes_cli.profiles",
           "hermes_cli.goals", "hermes_cli.env_loader", "agent.transports.chat_completions", "agent.status_output",
           "websockets.asyncio.client", "uvicorn", "hermes_cli.gateway_client", "agent.redact")
HOMES = ("HOME", "HERMES_HOME")
PACKET = 65536
CEILING = 60  # seconds the helper may take to load or to answer a request
# In a process the helper forked, that helper: a test's peer starts its own sidecars from it too.
INHERITED = None


class ForkHelper:
    """A requester's end of a running helper."""

    def __init__(self, control: socket.socket, agent_dir: str, read: dict[str, str | None], modules: list[str], process=None):
        self._control, self.agent_dir, self.read, self.modules, self.process = control, agent_dir, read, frozenset(modules), process

    @classmethod
    def start(cls, python: str, agent_dir: pathlib.Path, env: dict[str, str], preload: tuple[str, ...] = PRELOAD) -> "ForkHelper":
        control, theirs = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with theirs:
            process = subprocess.Popen([python, __file__, str(theirs.fileno()), str(agent_dir), *preload], stdin=subprocess.DEVNULL,
                                       env={**env, **dict.fromkeys(HOMES, "/nonexistent")}, pass_fds=[theirs.fileno()])
        control.settimeout(CEILING)
        try:
            greeting = control.recv(PACKET * 2)
        except TimeoutError:
            process.kill()
            greeting = b""
        if not greeting:
            control.close()
            raise OSError(f"the Agent fork helper did not load: status {process.wait()}")
        return cls(control, str(agent_dir), *json.loads(greeting), process)

    def can_run(self, args: list[str], cwd: str, env: dict[str, str]) -> bool:
        """Whether the preloaded modules are the ones this command would load, in the state it would load them in."""
        if args[0] not in ("-c", "-m") and args[0].startswith("-"):
            return False  # an interpreter option
        if any(env.get(name) != value for name, value in self.read.items()):
            return False
        # The interpreter and the C library read these before any module loads.
        if any(name.startswith(("PYTHON", "MALLOC_", "GLIBC_", "LC_")) or name in ("LANG", "TZ") for name in env.keys() - {"PYTHONPATH", "PYTHONUNBUFFERED"}):
            return False
        # A directory that precedes the Agent's may hold a stand-in for a preloaded module.
        first = cwd if args[0] in ("-c", "-m") else os.path.dirname(args[0])
        for entry in {first, *filter(None, env.get("PYTHONPATH", "").split(os.pathsep))} - {self.agent_dir}:
            if os.path.isdir(entry) and not self.modules.isdisjoint(name.split(".")[0] for name in os.listdir(entry)):
                return False
        return True

    def fork(self, streams: list[int], command: dict) -> tuple[int, socket.socket]:
        """Returns the process and its channel. An ``OSError`` means no process, and an ordinary start may still work; a
        refusal is a ``RuntimeError``, because the fault is in ``PRELOAD``."""
        channel, theirs = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        channel.settimeout(CEILING)
        with theirs:
            socket.send_fds(self._control, [b"+"], [*streams, theirs.fileno()])
        data = json.dumps(command).encode()
        for start in range(0, len(data), PACKET):
            channel.sendall(data[start:start + PACKET])
        channel.shutdown(socket.SHUT_WR)
        kind, value = json.loads(channel.recv(PACKET) or '["exit", "the helper exited"]')
        if kind != "pid":
            channel.close()
            raise (RuntimeError if kind == "refused" else OSError)(f"the Agent fork helper did not start a process: {value}")
        channel.settimeout(None)
        return value, channel

    def close(self) -> None:
        """End the helper, and with it every process it forked. A worker's exit does the same."""
        self._control.close()
        self.process.wait()


class ForkedProcess(subprocess.Popen):
    """A ``Popen`` whose process comes from a ``ForkHelper``, which reaps it and reports its exit status."""

    def __init__(self, helper: ForkHelper, args: list[str], **options):
        self._helper, self._exit = helper, threading.Lock()
        super().__init__(args, **options)

    def _execute_child(self, args, executable, preexec_fn, close_fds, pass_fds, cwd, env, startupinfo, creationflags, shell,
                       p2cread, p2cwrite, c2pread, c2pwrite, errread, errwrite, *_):
        try:
            assert not (preexec_fn or pass_fds or shell), "a forked process takes none of these"
            # The same event an ordinary start raises, so the runner's launch policy and journal see this one.
            sys.audit("subprocess.Popen", args[0], args, cwd, env)
            streams = [fd if fd != -1 else standard for standard, fd in enumerate((p2cread, c2pwrite, errwrite))]
            self.pid, self._channel = self._helper.fork(streams, {"args": args, "cwd": cwd, "env": env})
            self._child_created = True
        finally:
            self._close_pipe_fds(p2cread, p2cwrite, c2pread, c2pwrite, errread, errwrite)

    def poll(self):
        return self._ended(0)

    def wait(self, timeout=None):
        if self._ended(timeout) is None:
            raise subprocess.TimeoutExpired(self.args, timeout)
        return self.returncode

    def _ended(self, timeout):
        with selectors.DefaultSelector() as selector:
            selector.register(self._channel, selectors.EVENT_READ)
            if self.returncode is None and selector.select(timeout):
                with self._exit:
                    if self.returncode is None:
                        report = self._channel.recv(PACKET)
                        # Without a report the helper died, and the kernel killed this process with it.
                        self.returncode = os.waitstatus_to_exitcode(json.loads(report)[1]) if report else -signal.SIGKILL
        return self.returncode


def prctl(option, *values):
    if ctypes.CDLL(None, use_errno=True).prctl(option, *map(ctypes.c_ulong, values), *[ctypes.c_ulong(0)] * (4 - len(values))):
        raise OSError(ctypes.get_errno(), f"prctl {option} failed")


def supported() -> bool:
    """Whether this is Linux with a kernel that lets ``rename`` work. Some containers deny it."""
    if sys.platform != "linux":
        return False
    size = ctypes.c_uint()
    try:
        prctl(35, 15, ctypes.addressof(size))  # PR_SET_MM, PR_SET_MM_MAP_SIZE: changes nothing, and is denied with PR_SET_MM_MAP
    except OSError:
        return False
    return True


# The rest runs in the helper, on the Agent's interpreter.

class RecordedEnviron(os._Environ):
    """``os.environ`` while ``PRELOAD`` loads: notes each variable read, and the module that read a home directory."""

    read, homes = {}, {}

    def __getitem__(self, name):
        frame, reader, loading = sys._getframe(1), None, None
        while frame and not loading:
            module = frame.f_globals.get("__name__", "?")
            if module not in ("os", "posixpath", "pathlib", "_collections_abc", "collections.abc") and not module.startswith(("pathlib.", "importlib.")):
                reader = reader or module
                loading = frame.f_code.co_name == "<module>" and module
            frame = frame.f_back
        # sysconfig notes the per-user install directory, which a virtual environment does not use.
        if name in HOMES and reader != "sysconfig":
            self.homes.setdefault(loading or reader, name)
        elif name not in HOMES:
            self.read.setdefault(name, self._data[self.encodekey(name)].decode() if self.encodekey(name) in self._data else None)
        return super().__getitem__(name)


def refusal():
    if RecordedEnviron.homes:
        return "a preloaded module read a home directory: " + ", ".join(f"{module} read {name}" for module, name in RecordedEnviron.homes.items())
    threads = len(os.listdir("/proc/self/task"))
    return f"it has {threads} threads, and a fork copies only one" if threads > 1 else None


def serve(control, agent_dir, preload):
    """Fork one child per request until the worker closes its end or dies. Returns only in a child, with its command."""
    plain, sys.path[:] = type(os.environ), sys.path[1:]
    sys.path.append(agent_dir)  # after the site-packages, as the sidecar does
    os.environ.__class__ = RecordedEnviron
    for name in preload:
        importlib.import_module(name)
    os.environ.__class__ = plain
    sys.path.remove(agent_dir)
    gc.collect()
    gc.freeze()  # a child's collections then leave the shared pages alone
    greeting = RecordedEnviron.read, sorted({name.split(".")[0] for name in sys.modules} - {"__main__"})
    control.sendall(json.dumps(greeting).encode())
    helper, children, selector = os.getpid(), {}, selectors.DefaultSelector()
    nested, requests = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)  # every child sends its own requests here
    for requester in (control, nested):
        selector.register(requester, selectors.EVENT_READ)
    while True:
        for key, _ in selector.select():
            if key.fd in children:
                pid, channel = children.pop(key.fd)
                selector.unregister(key.fd)
                os.close(key.fd)
                report(channel, "exit", os.waitpid(pid, 0)[1])
                channel.close()
                continue
            _, fds, _, _ = socket.recv_fds(key.fileobj, 1, 4)
            if not fds:
                for pid, _ in children.values():
                    for kill in (os.kill, os.killpg):  # a child that has not yet begun its session has no group
                        try:
                            kill(pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                sys.exit()
            *streams, channel = fds[:3] + [socket.socket(fileno=fds[3])]
            if why := refusal():
                received(channel)  # closing a socket with an unread request would reset it and lose the answer
                report(channel, "refused", why)
                channel.close()
            elif pid := os.fork():
                pidfd = os.pidfd_open(pid)
                children[pidfd] = pid, channel
                selector.register(pidfd, selectors.EVENT_READ)
            else:
                global INHERITED
                INHERITED = ForkHelper(requests, agent_dir, *greeting)
                selector.close()
                control.close()
                nested.close()
                for pidfd, (_, other) in children.items():
                    os.close(pidfd)
                    other.close()
                return become(helper, streams, channel)
            for fd in streams:
                os.close(fd)


def report(channel, kind, value):
    try:
        channel.sendall(json.dumps([kind, value]).encode())
    except OSError:
        pass  # the worker dropped this process


def received(channel):
    return b"".join(iter(lambda: channel.recv(PACKET), b""))


def become(helper, streams, channel):
    """Turn this fork into the requested process: session, streams, directory, environment and name."""
    os.setsid()
    prctl(1, signal.SIGKILL)  # PR_SET_PDEATHSIG: a killed helper takes its children along
    if os.getppid() != helper:
        os._exit(1)
    for standard, fd in enumerate(streams):
        os.dup2(fd, standard)
        os.close(fd)
    command = json.loads(received(channel))
    if command["cwd"]:
        os.chdir(command["cwd"])
    coerced = {"LC_CTYPE": os.environ["LC_CTYPE"]} if "LC_CTYPE" in os.environ else {}  # the interpreter sets it in the C locale
    os.environ.clear()
    os.environ.update({**command["env"], **coerced})
    rename(command["args"], command["env"])
    unbuffered = bool(command["env"].get("PYTHONUNBUFFERED"))
    sys.stdin = sys.__stdin__ = open(0, errors="surrogateescape", closefd=False)
    sys.stdout, sys.stderr = (io.TextIOWrapper(open(fd, "wb", 0 if unbuffered else -1, closefd=False), errors=errors, line_buffering=fd == 2 or os.isatty(fd),
                                              write_through=unbuffered) for fd, errors in ((1, "surrogateescape"), (2, "backslashreplace")))
    sys.__stdout__, sys.__stderr__ = sys.stdout, sys.stderr
    report(channel, "pid", os.getpid())
    channel.close()
    return command


def rename(args, env):
    """Show the command and environment of the process this fork replaces in /proc, where ``ps``, the leak check and the
    Agent's own process inventory read them."""
    global _shown  # the kernel reads these bytes for as long as the process lives
    strings = [b"".join(os.fsencode(part) + b"\0" for part in parts) for parts in (args, [f"{name}={value}" for name, value in env.items()])]
    _shown = ctypes.create_string_buffer(b"".join(strings))
    start = ctypes.addressof(_shown)
    middle, end = start + len(strings[0]), start + len(strings[0]) + len(strings[1])
    with open("/proc/self/stat") as stat:
        stat = [0, 0, 0, *stat.read().rpartition(")")[2].split()]  # numbered from 1 in proc(5); field 3 follows the name
    brk = ctypes.CDLL(None).sbrk
    brk.restype = ctypes.c_void_p
    # struct prctl_mm_map: code, data, heap and stack stay; then the arguments, the environment, no new auxv, no new executable.
    layout = (ctypes.c_uint64 * 13)(*(int(stat[field]) for field in (26, 27, 45, 46, 47)), brk(0), int(stat[28]), start, middle, middle, end, 0, 0xFFFFFFFF << 32)
    prctl(35, 14, ctypes.addressof(layout), ctypes.sizeof(layout))  # PR_SET_MM, PR_SET_MM_MAP


def run(command):
    """Run the command as the interpreter would. An exit, an error or a return ends this process as it ends an ordinary one."""
    sys.modules["agent_fork"] = sys.modules["__main__"]  # holds INHERITED
    python, *args = command["args"]
    sys.orig_argv = [python, *args]
    path = [os.path.abspath(entry) for entry in command["env"].get("PYTHONPATH", "").split(os.pathsep) if entry]
    sys.path[:0] = path
    sys.modules.pop("sitecustomize", None)
    try:
        import sitecustomize  # noqa: F401 - a test's own, from its PYTHONPATH
    except ModuleNotFoundError as error:
        if error.name != "sitecustomize":
            raise
    if args[0] == "-m":
        sys.argv = args[1:]
        sys.path.insert(0, os.getcwd())
        return runpy.run_module(args[1], run_name="__main__", alter_sys=True)
    main = sys.modules["__main__"] = types.ModuleType("__main__")
    main.__builtins__ = __builtins__
    if args[0] == "-c":
        sys.argv = ["-c", *args[2:]]
        sys.path.insert(0, "")
        source, name = args[1], "<string>"
    else:
        sys.argv = args
        sys.path.insert(0, os.path.dirname(os.path.realpath(args[0])))
        source, name = pathlib.Path(args[0]).read_bytes(), args[0]
        main.__file__ = name
    exec(compile(source, name, "exec", dont_inherit=True), vars(main))


if __name__ == "__main__":
    run(serve(socket.socket(fileno=int(sys.argv[1])), sys.argv[2], sys.argv[3:]))
