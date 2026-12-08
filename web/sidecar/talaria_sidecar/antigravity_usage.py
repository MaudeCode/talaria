"""Antigravity (agy) account limits for the third-party ``antigravity-acp`` provider plugin (TAL-3047).

The plugin publishes no ``fetch_account_usage`` hook, so the sidecar asks Google's official, read-only
``agy usage --json`` (Antigravity CLI 1.5.22 or newer), as T3 Code does. Google warned that calling its internal quota
APIs directly can flag an account, so nothing here touches a token or an HTTP endpoint. The command reads the agy
CLI's own sign-in on the server, which the owner keeps on the same Google account as the plugin.
"""

from __future__ import annotations

import copy
import json
import logging
import math
import os
import shutil
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

log = logging.getLogger("talaria_sidecar.antigravity_usage")

PROVIDER = "antigravity-acp"
TITLE = "Antigravity limits"
NOT_INSTALLED = "Install the Antigravity CLI (agy) 1.5.22 or newer on the server and sign in to see its limits."
UPDATE = "Update the Antigravity CLI (agy) on the server to 1.5.22 or newer to see its limits."
SIGN_IN = "Sign in to the Antigravity CLI (agy) on the server to see its limits."
READ_FAILED = "Could not read Antigravity limits."

_TIMEOUT_SECONDS = 30.0
# Each agy launch unpacks about 1 GB, so one read answers every poll for five minutes.
_CACHE_SECONDS = 300.0
_WINDOWS = {"5h": ("5-hour", 5 * 3600), "weekly": ("Weekly", 7 * 24 * 3600)}
# The child sees only what it needs: no provider keys or tokens from the sidecar's environment.
_ENV_KEYS = ("HOME", "PATH", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "SSL_CERT_FILE", "SSL_CERT_DIR")

_lock = threading.Lock()
_cached: tuple[float, dict] | None = None


def _executable() -> str | None:
    """agy's installer puts it in ``~/.local/bin``, which a service's PATH often lacks."""
    installed = Path.home() / ".local" / "bin" / "agy"
    return str(installed) if os.access(installed, os.X_OK) else shutil.which("agy")


def _iso(value: Any) -> str | None:
    """ISO UTC, or None for a missing time or the Unix epoch an untouched bucket reports."""
    try:
        parsed = datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).isoformat().replace("+00:00", "Z") if parsed.timestamp() > 0 else None


def _windows(stdout: str) -> list[dict]:
    payload = json.loads(stdout)
    command = payload.get("command") if isinstance(payload, dict) and payload.get("status") == "SUCCESS" else None
    data = command.get("data") if isinstance(command, dict) and command.get("name") == "usage" else None
    windows = []
    for group in (data or {}).get("groups") or []:
        if not isinstance(group, dict):
            continue
        family = str(group.get("name") or "").strip() or "Antigravity"
        for bucket in group.get("buckets") or []:
            fraction = bucket.get("remaining_fraction") if isinstance(bucket, dict) else None
            if isinstance(fraction, bool) or not isinstance(fraction, (int, float)) or not math.isfinite(fraction):
                continue
            name, seconds = _WINDOWS.get(bucket.get("window"), (str(bucket.get("name") or "").strip() or "Quota", None))
            window = {"label": f"{family} · {name}", "used_percent": (1 - max(0.0, min(1.0, float(fraction)))) * 100,
                      "reset_at": _iso(bucket.get("reset_time"))}
            if seconds is not None:
                window["limit_window_seconds"] = seconds
            windows.append(window)
    return windows


def _read() -> tuple[list[dict], str | None]:
    agy = _executable()
    if agy is None:
        return [], NOT_INSTALLED
    env = {key: os.environ[key] for key in _ENV_KEYS if key in os.environ}
    try:
        done = subprocess.run([agy, "usage", "--json"], cwd=str(Path.home()), env={**env, "AGY_CLI_DISABLE_AUTO_UPDATE": "true"},
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=_TIMEOUT_SECONDS, check=False)
    except (subprocess.TimeoutExpired, OSError) as exc:
        log.warning("agy usage failed: %s", type(exc).__name__)
        return [], READ_FAILED
    if done.returncode != 0:
        if "please sign in" in done.stderr.lower():
            return [], SIGN_IN
        if 'unexpected argument "usage"' in done.stderr:
            return [], UPDATE
        # The output is the CLI's own and may name the account, so only the exit code is logged.
        log.warning("agy usage exited %s", done.returncode)
        return [], READ_FAILED
    try:
        windows = _windows(done.stdout)
    except (ValueError, AttributeError, TypeError):
        windows = []
    return windows, None if windows else READ_FAILED


def account() -> dict:
    """The ``usage.account`` row for ``antigravity-acp``: its windows, or why there are none. Never raises."""
    global _cached
    with _lock:  # one agy launch at a time; a waiting caller takes the reading it finished
        now = time.monotonic()
        if _cached is None or now - _cached[0] >= _CACHE_SECONDS:
            windows, reason = _read()
            _cached = (now, {"provider": PROVIDER, "title": TITLE, "available": bool(windows), "unavailable_reason": reason,
                             "windows": windows, "details": [], "fetched_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")})
        return copy.deepcopy(_cached[1])
