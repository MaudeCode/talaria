"""``runtime.*``: handshake, status, environment. The server stops the sidecar by closing its stdin."""

from __future__ import annotations

import importlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from .. import SIDECAR_RPC_VERSION
from ..errors import InvalidParams, RpcError
from ..home import edit_launch_env, _frozen_launch_env, scoped_home
from ..rpc import CallContext


_AGENT_UPDATE_CHANNELS = ("stable", "canary", "main")


def _is_agent_config_managed() -> bool:
    try:
        from hermes_cli.config import is_managed
        return bool(is_managed())
    except (ImportError, AttributeError):
        return os.environ.get("HERMES_MANAGED", "").strip().lower() in {"1", "true", "yes"}


def _is_update_channel_config_locked(root: Path, update_channel) -> bool:
    if _is_agent_config_managed():
        return True
    try:
        from hermes_cli import managed_scope
        install_id = getattr(update_channel, "install_id", None)
        if not callable(install_id):
            return False
        key = f"update.installs.{install_id(root)}"
        pins = managed_scope.managed_config_keys()
        return any(f"{key}.".startswith(f"{pin}.") or f"{pin}.".startswith(f"{key}.") for pin in pins)
    except (ImportError, AttributeError):
        return False


def _agent_channel_selectability(root: Path, update_channel) -> tuple[bool, str | None]:
    """Mirror Hermes Agent's ``_backend_channel_selectable`` for unsealed git source checkouts."""
    if not (root / ".git").exists():
        return False, "not_git"
    try:
        from hermes_cli.config import detect_install_method
        if detect_install_method(root) != "git":
            return False, "install_method"
    except (ImportError, AttributeError):
        pass
    try:
        from hermes_cli.update_contract import evaluate_update_admission, is_commit_build
        if is_commit_build(root):
            return False, "commit_build"
        refusal = evaluate_update_admission(root)
        if refusal is not None:
            return False, str(getattr(refusal, "code", None) or "refused")
    except (ImportError, AttributeError):
        pass
    if update_channel is not None:
        read_stamp = getattr(update_channel, "_read_stamp", None)
        package_channel = getattr(update_channel, "_package_channel", None)
        if callable(read_stamp):
            stamp = read_stamp(root)
            if isinstance(stamp, dict):
                if (callable(package_channel) and package_channel(stamp)) or stamp.get("updateMechanism") == "external":
                    return False, "packaged_or_external"
    if _is_update_channel_config_locked(root, update_channel):
        return False, "managed_config" if not _is_agent_config_managed() else "managed"
    return True, None


def _load_update_channel_module():
    try:
        module = importlib.import_module("hermes_cli.update_channel")
    except ImportError:
        return None, None
    setter = getattr(module, "set_install_channel", None)
    return (module, setter) if callable(setter) else (None, None)


def _read_current_install_channel(root: Path, home: Path, update_channel) -> str | None:
    try:
        channel_record = getattr(update_channel, "channel_record", None)
        read_cfg = getattr(update_channel, "read_channel_config", None)
        if callable(channel_record) and callable(read_cfg):
            raw = channel_record(read_cfg(home), root).get("channel")
            if isinstance(raw, str) and raw in _AGENT_UPDATE_CHANNELS:
                return raw
    except Exception:  # noqa: BLE001 - unreadable config must not break status
        return None
    return None


def _agent_update_channel(runtime, params: dict) -> dict:
    action = params.get("action")
    if action not in ("status", "set"):
        raise InvalidParams("action must be 'status' or 'set'")
    channel = params.get("channel")
    if action == "set":
        if not isinstance(channel, str) or channel not in _AGENT_UPDATE_CHANNELS:
            raise InvalidParams("channel must be 'stable', 'canary', or 'main'")
    root = runtime.agent_dir
    if root is None:
        return {
            "ok": action == "status",
            "supported": False,
            "selectable": False,
            **({"synced": False} if action == "set" else {}),
            "reason": "no_agent_dir",
        }
    if not runtime.loaded:
        return {
            "ok": action == "status",
            "supported": False,
            "selectable": False,
            **({"synced": False} if action == "set" else {}),
            "reason": "agent_unavailable",
        }
    if action == "set":
        runtime.ensure_current()
    update_channel, set_install_channel = _load_update_channel_module()
    if update_channel is None or set_install_channel is None:
        has_git = (root / ".git").exists()
        managed = _is_agent_config_managed()
        selectable = has_git and not managed
        reason = "managed" if managed else ("not_git" if not has_git else None)
        if action == "status":
            return {"ok": True, "supported": False, "selectable": selectable, **({"reason": reason} if reason else {})}
        if not selectable:
            return {"ok": False, "supported": False, "selectable": False, "synced": False, "reason": reason or "not_selectable"}
        return {"ok": True, "supported": False, "selectable": True, "synced": False, "reason": "unsupported"}

    with scoped_home(runtime.hermes_home, recover_processes=False):
        selectable, reason = _agent_channel_selectability(root, update_channel)
        if action == "status":
            current = _read_current_install_channel(root, runtime.hermes_home, update_channel)
            return {
                "ok": True,
                "supported": True,
                "selectable": selectable,
                **({"channel": current} if current is not None else {}),
                **({"reason": reason} if reason else {}),
            }
        if not selectable:
            return {"ok": False, "supported": True, "selectable": False, "synced": False, "reason": reason or "not_selectable"}
        try:
            from hermes_cli.update_lock import UpdateLock
        except ImportError:
            return {"ok": False, "supported": True, "selectable": True, "synced": False, "reason": "update_lock_unavailable"}
        lock = UpdateLock(install_root=root)
        if not lock.acquire():
            return {"ok": False, "supported": True, "selectable": True, "synced": False, "reason": "update_in_progress"}
        try:
            set_install_channel(channel, root)
        except ValueError as exc:
            return {"ok": False, "supported": True, "selectable": selectable, "synced": False, "reason": str(exc)}
        finally:
            lock.release()
        return {"ok": True, "supported": True, "selectable": True, "channel": channel, "synced": True}


def register(registry) -> None:
    runtime = registry.runtime

    @registry.method("runtime.agent_update_channel", requires_agent=False)
    def agent_update_channel(ctx: CallContext, params: dict) -> dict:
        return _agent_update_channel(runtime, params)

    @registry.method("runtime.agent_mutation", requires_agent=False)
    def agent_mutation(ctx: CallContext, params: dict) -> dict:
        from ..agent_mutation import call
        return call(runtime, ctx, params)

    @registry.method("runtime.agent_recovery", requires_agent=False)
    def agent_recovery(ctx: CallContext, params: dict) -> dict:
        from ..agent_mutation import recover_retained
        return recover_retained(runtime, ctx, probe=params.get('probe') is True, complete_revision=params.get('complete_revision'))

    @registry.method("runtime.sync_dependencies", requires_agent=False)
    def sync_dependencies(ctx: CallContext, params: dict) -> dict:
        # Source has already advanced; loading it or checking the old revision would prevent repair.
        expected = params.get("agent_dir")
        root = runtime.agent_dir
        if not isinstance(expected, str) or not expected or root is None or Path(expected).resolve() != root.resolve():
            raise InvalidParams("agent_dir must match the sidecar's configured Agent checkout")
        if not (root / "hermes_cli" / "venv_sync.py").is_file():
            return {"ok": True, "skipped": True, "detail": ""}
        runtime.retire()
        env = _frozen_launch_env()
        env.update(HERMES_HOME=str(runtime.hermes_home), HERMES_DISABLE_LAZY_INSTALLS="1",
                   PYTHONPATH=str(root) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""))
        # The supervisor's stdin is a lifetime lease: closing it also covers a killed sidecar.
        with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
            try:
                proc = subprocess.Popen(
                    [sys.executable, str(Path(__file__).parents[1] / "dependency_sync.py"), str(root)],
                    cwd=root, env=env, stdin=subprocess.PIPE, stdout=stdout, stderr=stderr,
                )
            except OSError as exc:
                return {"ok": False, "skipped": False, "detail": str(exc)}
            deadline = time.monotonic() + 300
            try:
                while proc.poll() is None:
                    ctx.check_cancelled()
                    if time.monotonic() >= deadline:
                        return {"ok": False, "skipped": False, "detail": "Agent dependency sync timed out."}
                    ctx.cancel_event.wait(0.05)
            finally:
                proc.stdin.close()
                proc.wait()  # The supervisor terminates and reaps its writer before releasing the lock.
            stdout.seek(0)
            output = stdout.read(4 * 1024 * 1024 + 1)
            stderr.seek(0, os.SEEK_END)
            stderr.seek(max(0, stderr.tell() - 4000))
            diagnostic = stderr.read().decode("utf-8", errors="replace")
            if proc.returncode != 0:
                return {"ok": False, "skipped": False, "detail": diagnostic or output[-4000:].decode("utf-8", errors="replace") or "Agent dependency sync failed."}
            try:
                if len(output) > 4 * 1024 * 1024:
                    raise ValueError("sync output exceeds limit")
                response = json.loads(output)
                if not isinstance(response, dict):
                    raise ValueError("not an object")
            except ValueError:
                return {"ok": False, "skipped": False, "detail": "Agent dependency sync returned an invalid result."}
            return {"ok": response.get("ok") is True, "skipped": False,
                    "detail": str(response.get("detail") or "")[-4000:]}

    @registry.method("runtime.handshake", requires_agent=False)
    def handshake(ctx: CallContext, params: dict) -> dict:
        requested = params.get("rpc_version")
        if requested != SIDECAR_RPC_VERSION:
            ctx.server.request_shutdown(exit_code=3)
            raise RpcError(
                f"sidecar RPC version mismatch: server speaks {requested!r}, sidecar speaks {SIDECAR_RPC_VERSION}",
                condition="sidecar_rpc_version_mismatch",
                data={"server_rpc_version": requested, "sidecar_rpc_version": SIDECAR_RPC_VERSION},
            )
        try:
            runtime.load()
        except RpcError:
            # Report the failed import in the handshake payload; the server
            # decides whether to keep the process for non-Agent methods.
            return runtime.describe()
        return runtime.describe()

    @registry.method("runtime.status", requires_agent=False)
    def status(ctx: CallContext, params: dict) -> dict:
        return runtime.describe()

    @registry.method("runtime.ensure_current", requires_agent=True)
    def ensure_current(ctx: CallContext, params: dict) -> dict:
        return {"current": True, "agent_revision": runtime.revision}

    @registry.method("runtime.env", requires_agent=False)
    def env(ctx: CallContext, params: dict) -> dict:
        """Apply Web-owned ``.env`` edits to this process so Agent calls stop (or start) seeing a credential without a restart."""
        names = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
        to_set = params.get("set") or {}
        to_unset = params.get("unset") or []
        if not isinstance(to_set, dict) or not all(isinstance(k, str) and names.match(k) and isinstance(v, str) for k, v in to_set.items()):
            raise InvalidParams("set must map variable names to strings")
        if not isinstance(to_unset, list) or not all(isinstance(k, str) and names.match(k) for k in to_unset):
            raise InvalidParams("unset must list variable names")
        to_set = {**to_set, "HERMES_DISABLE_LAZY_INSTALLS": "1"}
        for name in to_unset:
            os.environ.pop(name, None)
        for name, value in to_set.items():
            os.environ[name] = value
        edit_launch_env(to_set, to_unset)
        # Cached agents bound the credentials they were built with; none of them may outlive a credential change.
        from .chat import evict_all_agents

        evict_all_agents()
        return {"ok": True}
