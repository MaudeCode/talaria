"""Antigravity (agy) account limits for the third-party ``antigravity-acp`` provider plugin (TAL-3047).

The plugin drives Google's ``agy_acp_server`` but publishes no ``fetch_account_usage`` hook, so the sidecar reads the
quota itself the way T3 Code's ``antigravityUsageLimits.ts`` does: agy's own OAuth credential (its token file, else its
macOS keychain item), a refreshed access token, and Cloud Code's quota summary. No credential leaves this module.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import platform
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

log = logging.getLogger("talaria_sidecar.antigravity_usage")

PROVIDER = "antigravity-acp"
TITLE = "Antigravity limits"
NO_SIGN_IN = "Sign in to Antigravity on the server to see its limits."
KEYCHAIN_REFUSED = (
    "Talaria cannot read Antigravity's sign-in from the macOS keychain. Allow access once on the server, "
    "or set AGY_ACP_FORCE_FILE_STORAGE=1 for Antigravity."
)
READ_FAILED = "Could not read Antigravity limits."

_TOKEN_URL = "https://oauth2.googleapis.com/token"
_ENDPOINTS = ("https://daily-cloudcode-pa.googleapis.com", "https://cloudcode-pa.googleapis.com")
_SECURITY = "/usr/bin/security"
_KEYCHAIN_TIMEOUT_SECONDS = 5.0
_HTTP_TIMEOUT_SECONDS = 10.0
_MAX_BYTES = 4 * 1024 * 1024
# `security` exits 44 (errSecItemNotFound) when there is no item; any other failure is a refused or broken read.
_KEYCHAIN_NOT_FOUND = 44
_FIVE_HOURS, _WEEK = 5 * 3600, 7 * 24 * 3600
_ARCH = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64"}

Opener = Callable[..., Any]
Runner = Callable[..., subprocess.CompletedProcess]

# One cached access token, keyed by a fingerprint of the credential it came from, until a minute before it expires.
_cache_lock = threading.Lock()
_cached: tuple[str, str, float] | None = None


class _Unavailable(Exception):
    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def _credential(run: Runner) -> dict:
    """agy's ``HybridCredentialStore``: the token file, else the keychain item on macOS unless agy is forced to files."""
    root = os.environ.get("GEMINI_HOME") or str(Path.home() / ".gemini")
    try:
        text = (Path(root) / "antigravity-acp" / "acp_token.json").read_text()
    except FileNotFoundError:
        text = None
    except OSError as exc:
        raise _Unavailable(READ_FAILED) from exc
    if text is None:
        if sys.platform != "darwin" or os.environ.get("AGY_ACP_FORCE_FILE_STORAGE"):
            raise _Unavailable(NO_SIGN_IN)
        try:
            done = run([_SECURITY, "find-generic-password", "-s", "gemini", "-a", PROVIDER, "-w"],
                       capture_output=True, text=True, timeout=_KEYCHAIN_TIMEOUT_SECONDS, check=False)
        except (subprocess.TimeoutExpired, OSError) as exc:
            raise _Unavailable(KEYCHAIN_REFUSED) from exc
        if done.returncode == _KEYCHAIN_NOT_FOUND:
            raise _Unavailable(NO_SIGN_IN)
        if done.returncode != 0:
            raise _Unavailable(KEYCHAIN_REFUSED)
        text = done.stdout
    try:
        blob = json.loads(text)
    except ValueError as exc:
        raise _Unavailable(READ_FAILED) from exc
    if not isinstance(blob, dict) or not all(isinstance(blob.get(k), str) and blob[k] for k in ("client_id", "client_secret", "refresh_token")):
        raise _Unavailable(READ_FAILED)
    project = blob.get("project_id")
    return {**{k: blob[k] for k in ("client_id", "client_secret", "refresh_token")}, "project_id": project if isinstance(project, str) else ""}


def _json(open_: Opener, request: urllib.request.Request) -> Any:
    with open_(request, timeout=_HTTP_TIMEOUT_SECONDS) as response:
        body = response.read(_MAX_BYTES + 1)
    if len(body) > _MAX_BYTES:
        raise ValueError("response too large")
    return json.loads(body)


def _access_token(open_: Opener, token: dict) -> str:
    global _cached
    fingerprint = hashlib.sha256(f"{token['client_id']}\0{token['refresh_token']}\0{token['project_id']}".encode()).hexdigest()
    now = time.time()
    with _cache_lock:
        if _cached and _cached[0] == fingerprint and _cached[2] > now + 60:
            return _cached[1]
    form = urllib.parse.urlencode({"client_id": token["client_id"], "client_secret": token["client_secret"],
                                   "refresh_token": token["refresh_token"], "grant_type": "refresh_token"}).encode()
    reply = _json(open_, urllib.request.Request(_TOKEN_URL, data=form, method="POST",
                                                headers={"Content-Type": "application/x-www-form-urlencoded"}))
    access, expires = (reply.get("access_token"), reply.get("expires_in")) if isinstance(reply, dict) else (None, None)
    if not isinstance(access, str) or not access or isinstance(expires, bool) or not isinstance(expires, (int, float)) or expires <= 0:
        raise ValueError("token refresh answered without a usable token")
    with _cache_lock:
        _cached = (fingerprint, access, now + expires)
    return access


def _iso(value: Any) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _window(key: str, label: str, quota: Any, seconds: int | None) -> tuple[str, dict] | None:
    fraction = quota.get("remainingFraction") if isinstance(quota, dict) else None
    if isinstance(fraction, bool) or not isinstance(fraction, (int, float)) or not math.isfinite(fraction):
        return None
    window = {"label": label, "used_percent": (1 - max(0.0, min(1.0, float(fraction)))) * 100, "reset_at": _iso(quota.get("resetTime"))}
    if seconds is not None:
        window["limit_window_seconds"] = seconds
    return key, window


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _summary_windows(summary: Any) -> list[tuple[str, dict]]:
    if not isinstance(summary, dict):
        return []
    groups = [g for g in summary.get("groups") or [] if isinstance(g, dict)]
    if not any(g.get("buckets") for g in groups):
        groups = [{"buckets": summary.get("buckets")}]
    windows = []
    for group in groups:
        for bucket in group.get("buckets") or []:
            bucket_id = _text(bucket.get("bucketId")) if isinstance(bucket, dict) else ""
            if not bucket_id or bucket.get("disabled") is True:
                continue
            family = "Gemini" if bucket_id.startswith("gemini-") else "Claude & GPT (shared)" if bucket_id.startswith("3p-") else _text(group.get("displayName")) or bucket_id
            span = {"5h": ("5-hour", _FIVE_HOURS), "weekly": ("Weekly", _WEEK)}.get(bucket.get("window"))
            name, seconds = span or (_text(bucket.get("displayName")) or "Quota", None)
            window = _window(bucket_id, f"{family} · {name}", bucket, seconds)
            if window:
                windows.append(window)
    return windows


def _model_windows(payload: Any) -> list[tuple[str, dict]]:
    """Older accounts report per-model quotas without a window length; only the weekly one has a known cadence."""
    models = payload.get("models") if isinstance(payload, dict) else None
    windows = []
    for model_id, model in (models.items() if isinstance(models, dict) else ()):
        if not isinstance(model, dict):
            continue
        vendor = model.get("modelProvider")
        family = ("Gemini" if vendor == "MODEL_PROVIDER_GOOGLE" or model_id.startswith("gemini-")
                  else "Claude" if vendor == "MODEL_PROVIDER_ANTHROPIC" or model_id.startswith("claude-")
                  else "GPT" if vendor == "MODEL_PROVIDER_OPENAI" or model_id.startswith("gpt-") else None)
        if family is None:
            continue
        for suffix, quota in (("quota", model.get("quotaInfo")), ("weekly", model.get("weeklyQuotaInfo"))):
            weekly = suffix == "weekly"
            window = _window(f"{family.lower()}-{suffix}", f"{family} · {'Weekly' if weekly else 'Reported quota'}", quota, _WEEK if weekly else None)
            if window:
                windows.append(window)
    return windows


def _merged(open_: Opener, access: str, project: str, operation: str, parse: Callable[[Any], list[tuple[str, dict]]]) -> list[dict]:
    """Both endpoints answer different quota groups; each window keeps its most-used reading."""
    headers = {"Authorization": f"Bearer {access}", "Content-Type": "application/json",
               "User-Agent": f"antigravity/hub/1.0.0 (aidev_client; os_type={sys.platform}; arch={_ARCH.get(platform.machine().lower(), platform.machine().lower())}; cl=963137146)"}
    body = json.dumps({"project": project} if project else {}).encode()

    def read(endpoint: str) -> list[tuple[str, dict]]:
        try:
            return parse(_json(open_, urllib.request.Request(f"{endpoint}/v1internal:{operation}", data=body, method="POST", headers=headers)))
        except Exception as exc:  # noqa: BLE001 - one endpoint failing leaves the other's reading
            log.debug("antigravity %s failed: %s", operation, type(exc).__name__)
            return []

    windows: dict[str, dict] = {}
    with ThreadPoolExecutor(len(_ENDPOINTS)) as pool:
        for key, window in (w for found in pool.map(read, _ENDPOINTS) for w in found):
            if key not in windows or window["used_percent"] > windows[key]["used_percent"]:
                windows[key] = window
    return list(windows.values())


def account(*, open_: Opener, run: Runner = subprocess.run) -> dict:
    """The ``usage.account`` row for ``antigravity-acp``, available or with a reason. Never raises."""
    row = {"provider": PROVIDER, "title": TITLE, "available": False, "unavailable_reason": None, "windows": [], "details": [],
           "fetched_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}
    try:
        token = _credential(run)
        access = _access_token(open_, token)
        windows = (_merged(open_, access, token["project_id"], "retrieveUserQuotaSummary", _summary_windows)
                   or _merged(open_, access, token["project_id"], "fetchAvailableModels", _model_windows))
    except _Unavailable as exc:
        return {**row, "unavailable_reason": exc.reason}
    except Exception as exc:  # noqa: BLE001 - only the failure's type is logged: its message could echo a request
        log.debug("antigravity usage read failed: %s", type(exc).__name__)
        return {**row, "unavailable_reason": READ_FAILED}
    if not windows:
        return {**row, "unavailable_reason": READ_FAILED}
    return {**row, "available": True, "windows": windows}
