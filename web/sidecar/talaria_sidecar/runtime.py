"""Agent import, pin verification, and the runtime drift guard.

Ported from api/agent_runtime.py. The sidecar owns the Agent pin
(``sidecar/agent_dependency.json``): it compares the loaded checkout revision
with the pin at handshake and refuses further chat calls once the checkout
changes underneath the running interpreter.
"""

from __future__ import annotations

import errno
import importlib
import json
import logging
import math
import os
import re
import stat
import subprocess
import sys
import sysconfig
import threading
import time
from pathlib import Path

from . import SIDECAR_RPC_VERSION
from .errors import RpcError

log = logging.getLogger("talaria_sidecar.runtime")

PIN_PATH = Path(__file__).resolve().parent.parent / "agent_dependency.json"
_RUNTIME_UNAVAILABLE_MESSAGE = (
    "Agent runtime is unavailable. Check the Agent update outcome before retrying this action."
)
_AGENT_UPDATE_MARKER = ".hermes-update-in-progress"
_AGENT_RECOVERY_MARKERS = (".update-incomplete", ".lazy-refresh-incomplete")
_AGENT_UPDATE_MAX_AGE_SECONDS = 20 * 60
_AGENT_UPDATE_MARKER_MAX_BYTES = 64 * 1024
_O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_O_NONBLOCK = getattr(os, "O_NONBLOCK", 0)
_MARKER_SAFE_OPEN_AVAILABLE = bool(_O_NOFOLLOW) and bool(_O_NONBLOCK)


# The native worker retries only the launch profile's free-tier handoffs. This tick retries the named profiles' due
# ones beside it. The native lease (``_reserve``) keeps the two from sending one record twice.
_PROFILE_HANDOFF_SECONDS = 60.0
_profile_handoff_stop = threading.Event()
_profile_handoff_thread: threading.Thread | None = None


def _start_profile_handoffs(handoff) -> None:
    global _profile_handoff_thread
    _profile_handoff_stop.clear()
    _profile_handoff_thread = threading.Thread(target=_profile_handoff_loop, args=(handoff,), daemon=True, name="talaria-profile-handoffs")
    _profile_handoff_thread.start()


def _stop_profile_handoffs() -> None:
    global _profile_handoff_thread
    _profile_handoff_stop.set()
    if _profile_handoff_thread is not None:
        _profile_handoff_thread.join()  # one bounded native attempt per profile at most
        _profile_handoff_thread = None


def _profile_handoff_loop(handoff) -> None:
    while not _profile_handoff_stop.wait(_PROFILE_HANDOFF_SECONDS):
        try:
            drain_profile_handoffs(handoff)
        except Exception:  # noqa: BLE001 - the records stay due for the next tick
            log.warning("Named-profile free-tier handoff tick failed", exc_info=True)


def drain_profile_handoffs(handoff) -> None:
    """One native ``drain`` in each named profile that owns an active record; the launch profile is the native worker's."""
    from hermes_constants import hermes_home_key

    from .home import _PROCESS_HOME, scoped_home
    from .methods.profiles import named_profile_homes

    records = handoff._load(handoff._records_path())["records"].values()
    owners = {home for record in records if record.get("state") in ("pending", "retrying") for home in record.get("profiles", ())}
    for _, home in named_profile_homes(_PROCESS_HOME):
        if hermes_home_key(home) not in owners:
            continue
        try:
            with scoped_home(home, recover_processes=False):
                handoff.drain()
        except Exception:  # noqa: BLE001 - one profile's failure never starves the others
            log.warning("Free-tier handoff retry failed for %s", home, exc_info=True)


class AgentRuntimeStale(RpcError):
    def __init__(self, update_state: str | None, message: str | None = None, *, source_changed: bool = False):
        data = {"retryable": True, "restart_scheduled": False, "agent_source_changed": source_changed}
        if update_state is not None:
            data["agent_update_state"] = update_state
        if message is None:
            message = {
                "active": "Agent update is in progress. Wait for it to finish before starting new work.",
                "incomplete": "Agent update recovery is incomplete. Finish the Agent update before starting new work.",
            }.get(update_state, _RUNTIME_UNAVAILABLE_MESSAGE)
        super().__init__(message, condition="agent_runtime_stale", data=data)


class AgentIncompatible(RpcError):
    def __init__(self, message: str, **data):
        super().__init__(message, condition="agent_incompatible", data=data)


def read_pin() -> dict:
    pin = json.loads(PIN_PATH.read_text(encoding="utf-8"))
    talaria = pin["x-talaria"]
    return {"version": talaria["version"], "source_revision": talaria["sourceRevision"], "image": pin["services"]["hermes-agent"]["image"]}


def _git(agent_dir: Path, *args: str) -> str | None:
    try:
        result = subprocess.run(["git", "-C", str(agent_dir), *args], check=False, capture_output=True, text=True, timeout=2)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    return result.stdout.strip() or None


def read_agent_revision(agent_dir: Path | None, module_path: Path | None) -> str | None:
    """Return the checkout HEAD that supplied ``run_agent``, or None if untracked."""
    if agent_dir is None or module_path is None:
        return None
    worktree = _git(agent_dir, "rev-parse", "--show-toplevel")
    if not worktree:
        return None
    try:
        relative = module_path.relative_to(Path(worktree).resolve()).as_posix()
    except ValueError:
        return None
    if _git(Path(worktree), "--literal-pathspecs", "ls-files", "--error-unmatch", "--", relative) is None:
        return None
    return _git(Path(worktree), "rev-parse", "--verify", "HEAD")


def _head_stamp(agent_dir: Path | None) -> tuple | None:
    """Identity of the checkout's HEAD without spawning git: stats of ``.git/HEAD`` and of the ref it names."""
    if agent_dir is None:
        return None
    git_dir = agent_dir / ".git"
    try:
        if git_dir.is_file():  # worktree: ``gitdir: <path>``
            target = git_dir.read_text(encoding="utf-8").strip()
            git_dir = Path(target[len("gitdir:"):].strip()) if target.startswith("gitdir:") else git_dir
        head = git_dir / "HEAD"
        st = head.stat()
        parts: list = [st.st_mtime_ns, st.st_size, st.st_ino]
        content = head.read_text(encoding="utf-8").strip()
        if content.startswith("ref:"):
            ref = git_dir / content[len("ref:"):].strip()
            try:
                rst = ref.stat()
                parts.extend([rst.st_mtime_ns, rst.st_size, rst.st_ino])
            except OSError:
                parts.append("packed")
                try:
                    pst = (git_dir / "packed-refs").stat()
                    parts.extend([pst.st_mtime_ns, pst.st_size])
                except OSError:
                    parts.append(None)
        return tuple(parts)
    except OSError:
        return None


def _pid_is_alive(pid: int) -> bool | None:
    if pid <= 0:
        return False
    if pid.bit_length() > 32:
        return None
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except (OverflowError, ValueError):
        return None
    except OSError as exc:
        if exc.errno == errno.ESRCH:
            return False
        if exc.errno == errno.EPERM:
            return True
        return None
    return True


def _read_live_agent_update(marker: Path) -> str:
    """Classify the Agent update marker: absent, active, stale, or unknown."""
    if not _MARKER_SAFE_OPEN_AVAILABLE:
        try:
            marker.lstat()
        except FileNotFoundError:
            return "absent"
        except (OSError, ValueError, TypeError):
            return "unknown"
        return "unknown"
    try:
        fd = os.open(marker, os.O_RDONLY | _O_NONBLOCK | _O_NOFOLLOW)
    except FileNotFoundError:
        try:
            marker.lstat()
        except FileNotFoundError:
            return "absent"
        except OSError:
            return "unknown"
        return "unknown"
    except (OSError, ValueError, TypeError):
        return "unknown"
    try:
        try:
            st = os.fstat(fd)
        except OSError:
            return "unknown"
        if not stat.S_ISREG(st.st_mode) or st.st_size > _AGENT_UPDATE_MARKER_MAX_BYTES:
            return "unknown"
        try:
            data = os.read(fd, _AGENT_UPDATE_MARKER_MAX_BYTES + 1)
        except (OSError, BlockingIOError):
            return "unknown"
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
    if len(data) > _AGENT_UPDATE_MARKER_MAX_BYTES:
        return "unknown"
    try:
        lines = data.decode("utf-8").splitlines()
        pid = int(lines[0].strip())
        started_at = float(lines[1].strip())
    except (IndexError, TypeError, ValueError, UnicodeError):
        return "unknown"
    if pid <= 0 or not math.isfinite(started_at):
        return "unknown"
    age = time.time() - started_at
    if age < 0:
        return "unknown"
    if age > _AGENT_UPDATE_MAX_AGE_SECONDS:
        return "stale"
    alive = _pid_is_alive(pid)
    if alive is None:
        return "unknown"
    return "active" if alive else "stale"


def _marker_presence(marker: Path) -> str:
    try:
        marker.lstat()
    except FileNotFoundError:
        return "absent"
    except OSError:
        return "unknown"
    return "present"


def installed_agent_version() -> str | None:
    """Agents since v0.21.6 resolve their identity from the install stamp, else the checkout's release tag; their
    ``__version__`` reads only the stamp, which a source checkout does not have."""
    try:
        from hermes_cli.version_info import get_version_info
    except ModuleNotFoundError as error:
        if error.name != "hermes_cli.version_info":
            raise
        return getattr(importlib.import_module("hermes_cli"), "__version__", None)
    return get_version_info().base_version


def moved_agent_module(*candidates: str, requires: tuple[str, ...] = ()) -> str:
    """Resolve moved Agent modules in preference order, leaving the last path as the legacy default.

    An absent module or missing moved symbols permit fallback. An import failure inside an existing candidate raises.
    """
    for candidate in candidates[:-1]:
        try:
            module = importlib.import_module(candidate)
        except ModuleNotFoundError as error:
            if not error.name or not (candidate == error.name or candidate.startswith(error.name + ".")):
                raise
            continue
        if all(hasattr(module, name) for name in requires):
            return candidate
    return candidates[-1]


def agent_module(canonical: str, legacy: str):
    """The Agent module that moved from ``legacy`` to ``canonical`` (see ``moved_agent_module``). Import a moved module
    only through here, never by its old name: Agent 0.23.6's compatibility finder serves an old name while holding the
    interpreter's import lock, so an old-name import that meets another thread importing the same package deadlocks
    both threads."""
    return importlib.import_module(moved_agent_module(canonical, legacy))


# agent-shim: pre-mcp-consolidation
# Agent main consolidated the split MCP package. Through 0.23.6, the middle paths or pre-package modules own these APIs.
_MCP_MOVES = {
    "client": ("tools.mcp.models", "tools.mcp.client", "tools.mcp_tool"),
    "common": ("tools.mcp.models", "tools.mcp.common", "tools.mcp_tool_common"),
    "config": ("tools.mcp.transport", "tools.mcp.config", "tools.mcp_tool_config"),
    "costs": ("tools.mcp.policy", "tools.mcp.costs", "tools.mcp_tool_costs"),
    "discovery": ("tools.mcp.manager", "tools.mcp.discovery", "tools.mcp_tool_discovery"),
    "lifecycle": ("tools.mcp.runtime", "tools.mcp.lifecycle", "tools.mcp_tool_lifecycle"),
    "loop": ("tools.mcp.runtime", "tools.mcp.loop", "tools.mcp_tool_loop"),
    "scope": ("tools.mcp.models", "tools.mcp.scope", "tools.mcp_tool_scope"),
    "tool_snapshot": ("agent.tool_snapshot", "tools.mcp_tool_agent"),
}


def agent_mcp_name(module: str) -> str:
    """The import name of the Agent's MCP ``module`` (``client``, ``discovery``, ``lifecycle``, ``tool_snapshot`` ...)."""
    candidates = _MCP_MOVES.get(module, (f"tools.mcp.{module}", f"tools.mcp_tool_{module}"))
    # The split package already has transport, but the config helpers still live in config there.
    requires = ("_interpolate_env_vars", "_load_mcp_config") if module == "config" else ()
    return moved_agent_module(*candidates, requires=requires)


def agent_mcp(module: str):
    """The Agent's MCP ``module``, from its canonical home or a retained Agent's old path (see ``agent_mcp_name``)."""
    return importlib.import_module(agent_mcp_name(module))


def agent_mcp_state(*fields: str) -> tuple:
    """Read the Agent's live MCP state from its store or the equivalent retained client globals."""
    client = agent_mcp("client")
    get_store = getattr(client, "get_runtime_store", None)
    if get_store is not None:
        store = get_store()
        return tuple(getattr(store, field) for field in fields)
    # agent-shim: pre-mcp-consolidation
    legacy = {"tool_server_names": "_mcp_tool_server_names", "cost_policies": "_server_cost_policies",
              "trust_levels": "_server_trust_levels"}
    return tuple(getattr(client, legacy.get(field, f"_{field}")) for field in fields)


def _python_abi(major: int | str, minor: int | str, free_threaded: bool) -> str:
    """``3.14`` or ``3.14t``: regular and free-threaded builds of one version load different native extensions."""
    return f"{major}.{minor}{'t' if free_threaded else ''}"


def _site_packages_python(entry: str) -> tuple[str, Path] | None:
    """The Python ABI a ``sys.path`` site-packages directory was built for, and that venv's interpreter."""
    path = Path(entry)
    if path.name != "site-packages" or not path.is_dir():
        return None
    match = re.fullmatch(r"python(\d+)\.(\d+)(t?)", path.parent.name)
    if match and path.parent.parent.name in {"lib", "lib64"}:
        return _python_abi(match[1], match[2], bool(match[3])), path.parent.parent.parent / "bin" / "python"
    if path.parent.name.lower() == "lib":
        venv = path.parent.parent
        try:
            config = (venv / "pyvenv.cfg").read_text(encoding="utf-8")
        except OSError:
            return None
        found = re.search(r"^\s*version(?:_info)?\s*=\s*(\d+)\.(\d+)", config, re.MULTILINE)
        if found:
            free_threaded = re.search(r"^\s*executable\s*=.*python\d+\.\d+t(?:\.exe)?\s*$", config, re.MULTILINE | re.IGNORECASE)
            return _python_abi(found[1], found[2], bool(free_threaded)), venv / "Scripts" / "python.exe"
    return None


def _check_site_packages_python() -> None:
    """Compiled Agent dependencies load lazily on the first chat; fail the handshake when ``sys.path`` holds
    site-packages built for another Python (a stale ``TALARIA_WEB_PYTHON`` after a PM environment update)."""
    running = _python_abi(sys.version_info[0], sys.version_info[1], bool(sysconfig.get_config_var("Py_GIL_DISABLED")))
    for entry in sys.path:
        built = _site_packages_python(entry)
        if built is not None and built[0] != running:
            raise ImportError(
                f"interpreter Python {running} cannot load Agent packages built for Python {built[0]} ({entry}); "
                f"unset TALARIA_WEB_PYTHON or point it at {built[1]}"
            )


class AgentRuntime:
    """Loads the Agent once and guards against a changed checkout."""

    def __init__(self, hermes_home: Path, agent_dir: Path | None = None):
        self.hermes_home = Path(hermes_home)
        self._stale_lock = threading.Lock()
        self._stale = False
        self._source_changed = False
        self._stale_stamp: tuple | None = None
        self._receipt_discovery: dict = {}
        self.agent_dir = Path(agent_dir).resolve() if agent_dir else None
        self.pin = read_pin()
        self.loaded = False
        self.module_path: Path | None = None
        self.revision: str | None = None
        self.import_error: str | None = None
        self._lock = threading.Lock()
        self._handoff = None
        self._held_handoff = None
        self._retired = False

    # ── loading ───────────────────────────────────────────────────────────
    def load(self) -> None:
        with self._lock:
            if self._retired:
                raise AgentRuntimeStale(None)
            if self.loaded:
                return
            try:
                # Direct Agent imports skip CLI startup's PM tool PATH activation.
                if self.agent_dir is not None and (self.agent_dir / "pm").is_dir():
                    compose_path = getattr(importlib.import_module("pm"), "store_first_path", None)
                    if compose_path is not None:
                        os.environ["PATH"] = compose_path(os.environ.get("PATH", ""))
                # Agent 0.23.6 loads the launch home's provider plugins while ``agent.model_metadata`` imports, which
                # run_agent's tool discovery reaches first. A plugin importing ``agent.account_usage`` then starts the
                # native model catalog, whose import-time build reads constants that half-imported module lacks, and the
                # failed registration is never retried. With the catalog already importing, the plugin binds to it
                # instead of building it again (TAL-2816).
                importlib.import_module("hermes_cli.models")
                module = importlib.import_module("run_agent")
                getattr(module, "AIAgent")
                _check_site_packages_python()
                try:
                    handoff = importlib.import_module("hermes_cli.guest_handoff")
                except ModuleNotFoundError as exc:
                    # An older Agent still loads with only a warning; it has no free-tier worker to own.
                    if exc.name != "hermes_cli.guest_handoff":
                        raise
                else:
                    # Retain custody even when startup raises after creating its thread.
                    if not callable(handoff.start_worker) or not callable(handoff.stop_worker):
                        raise RuntimeError("Native handoff lifecycle API is incomplete")
                    if self.web_repair_state() == "absent":
                        self._start_handoff(handoff)
                    else:
                        self._held_handoff = handoff  # No native writes until recovery is acknowledged.
            except Exception as exc:  # noqa: BLE001 - reported as a handshake condition
                self._stop_handoff()
                self.import_error = f"{type(exc).__name__}: {exc}"
                raise AgentIncompatible(f"Hermes Agent could not be imported: {self.import_error}", import_error=self.import_error)
            module_file = getattr(module, "__file__", None)
            self.module_path = Path(module_file).resolve() if module_file else None
            if self.agent_dir is None and self.module_path is not None:
                self.agent_dir = self.module_path.parent
            self.revision = read_agent_revision(self.agent_dir, self.module_path)
            self.loaded = True
            from . import harness_toolset, talaria_toolset

            for toolset in (talaria_toolset, harness_toolset):
                try:
                    toolset.register()
                except Exception:  # noqa: BLE001 - the Agent stays usable without Talaria's own tools
                    log.warning("%s toolset registration failed", toolset.TOOLSET, exc_info=True)

    def _start_handoff(self, handoff) -> None:
        self._handoff = handoff
        if not handoff.start_worker().is_alive():
            raise RuntimeError("Native handoff worker did not start")
        _start_profile_handoffs(handoff)

    def _release_held_handoff(self) -> None:
        """Start the worker a runtime loaded under a repair obligation held back, once nothing is owed."""
        if self._held_handoff is None:
            return
        with self._lock:
            if self._held_handoff is None or self.web_repair_state() != "absent":
                return
            handoff, self._held_handoff = self._held_handoff, None
            try:
                self._start_handoff(handoff)
            except Exception:
                # Like a failed load: only a fresh process may try again.
                self._stop_handoff()
                self._retired = True
                self.loaded = False
                raise

    def _stop_handoff(self) -> None:
        _stop_profile_handoffs()
        if self._handoff is not None:
            # Native requests are bounded. Join fully before code/dependencies may change.
            self._handoff.stop_worker(timeout=None)
            self._handoff = None

    def retire(self) -> None:
        """Release native background writes; only a fresh process may own them again."""
        with self._lock:
            if self._handoff is None and self._held_handoff is None:
                return
            self._retired = True
            self.loaded = False
            self._held_handoff = None
            self._stop_handoff()

    @property
    def agent_version(self) -> str | None:
        try:
            return installed_agent_version()
        except Exception:  # noqa: BLE001
            return None

    # ── guards ────────────────────────────────────────────────────────────
    def _install_roots(self) -> tuple[Path, ...]:
        roots: list[Path] = []
        if self.agent_dir is not None:
            roots.append(self.agent_dir)
        python = Path(sys.executable)
        if python.parent.name.lower() in {"bin", "scripts"} and python.parent.parent.name.lower() in {"venv", ".venv"}:
            candidate = python.parent.parent.parent
            if all(os.path.normcase(str(candidate)) != os.path.normcase(str(root)) for root in roots):
                roots.append(candidate)
        return tuple(roots)

    def update_transaction_state(self) -> str:
        live = _read_live_agent_update(self.hermes_home / _AGENT_UPDATE_MARKER)
        if live in {"unknown", "active"}:
            return live
        repair = self.web_repair_state()
        if repair == "unknown":
            return "unknown"
        recovery = repair == "present"
        for root in self._install_roots():
            for name in _AGENT_RECOVERY_MARKERS:
                presence = _marker_presence(root / name)
                if presence == "unknown":
                    return "unknown"
                recovery = recovery or presence == "present"
        if recovery:
            return "incomplete"
        return "unverified" if live == "absent" else live

    def web_repair_state(self) -> str:
        if self.agent_dir is None:
            return "absent"
        from .agent_mutation import recovery_receipts
        try:
            with self._stale_lock:
                receipts, _ = recovery_receipts(self, discovery_cache=self._receipt_discovery)
            return 'present' if receipts else 'absent'
        except (OSError, UnicodeError):
            return 'unknown'

    def is_stale(self) -> bool:
        """True when the checkout revision no longer matches the loaded module.

        The revision read spawns git, so it is memoised on the checkout's HEAD stamp (``.git/HEAD`` plus the ref it
        points at, both plain stat calls) across the worker pool, and a read that fails (timeout under load) is retried
        once before it counts as a change.
        """
        if not self.loaded or self.revision is None:
            return False
        with self._stale_lock:
            stamp = _head_stamp(self.agent_dir)
            if stamp is not None and stamp == self._stale_stamp:
                return self._stale
            fresh = None
            for _ in range(2):
                try:
                    fresh = read_agent_revision(self.agent_dir, self.module_path)
                except Exception:  # noqa: BLE001 - unreadable fails closed like a change
                    fresh = None
                if fresh is not None:
                    break
            self._source_changed = fresh is not None and fresh != self.revision
            self._stale = fresh != self.revision
            self._stale_stamp = stamp if fresh is not None else None
            stale = self._stale
        if stale:
            self.retire()
        return stale

    def ensure_current(self) -> None:
        """Refuse Agent work until source drift or a durable Web update obligation is reconciled."""
        repair = self.web_repair_state()
        if repair != "absent":
            # A runtime loaded under the obligation holds its worker and stays loaded for recovery to acknowledge;
            # one whose native work was already running when the obligation appeared is retired.
            if self._held_handoff is None:
                self.retire()
            raise AgentRuntimeStale("unknown" if repair == "unknown" else self.update_transaction_state())
        if self.is_stale():
            raise AgentRuntimeStale(self.update_transaction_state(), source_changed=self._source_changed)
        self._release_held_handoff()

    # ── handshake ─────────────────────────────────────────────────────────
    def describe(self) -> dict:
        # The pin records official test coverage, not runtime capability. Each operation still checks its imports,
        # profile isolation and loaded-revision guard at the point of use.
        stale = self.is_stale() or self._retired
        return {
            "rpc_version": SIDECAR_RPC_VERSION,
            "python": sys.executable,
            "python_version": ".".join(str(part) for part in sys.version_info[:3]),
            "agent_dir": str(self.agent_dir) if self.agent_dir else None,
            "agent_revision": self.revision,
            "agent_version": self.agent_version if self.loaded else None,
            "pinned_revision": self.pin["source_revision"],
            "pinned_version": self.pin["version"],
            "pinned_image": self.pin["image"],
            "compatible": self.loaded,
            "stale": stale,
            "agent_source_changed": self._source_changed,
            "update_state": self.update_transaction_state(),
            "import_error": self.import_error,
        }
