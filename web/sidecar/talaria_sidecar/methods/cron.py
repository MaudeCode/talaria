"""``cron.*``: Hermes scheduled jobs through ``cron.jobs`` and ``cron.scheduler``
(ported from api/routes.py's cron handlers).

Every store operation is pinned to an explicit profile home with
``cron.jobs.use_cron_store``. Manual runs execute in a spawned child process
pinned to the job's execution profile, exactly as the Python backend does, and
stream progress frames to the server.
"""

from __future__ import annotations

import contextlib
import heapq
import importlib
import json
import logging
import multiprocessing
import queue
import os
import re
import signal
import sqlite3
import threading
import time
from datetime import datetime
from functools import partial, wraps
from pathlib import Path

from ..errors import InvalidParams, RpcError
from ..home import profile_home_param, scoped_home
from ..rpc import CallContext

log = logging.getLogger("talaria_sidecar.cron")
_JOB_ID_RE = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}")
_OUTPUT_CONTENT_LIMIT = 8000
_OUTPUT_HEADER_CONTEXT = 200
_RUN_HEAD_BYTES = 4096
_PASSTHROUGH_FIELDS = ("script", "no_agent", "context_from", "reasoning_effort", "monitor_script", "monitor_url")
_SCHEDULE_POLICY_FIELDS = ("timezone", "catch_up", "grace_minutes", "wrap_response")
# TAL-2297: what a create or update may carry. Updates take the Agent dashboard's editable set (its
# ``_DASHBOARD_UPDATABLE_FIELDS``) without ``repeat``, which a task keeps from its create, plus Talaria's profile,
# notification, monitor and continuity fields; creates take the fields ``create`` stores. Anything else, the
# scheduler's own bookkeeping such as ``fire_claim`` and ``manual_run_prompt`` included, is refused rather than written
# or silently dropped.
_UPDATE_FIELDS = frozenset({
    "name", "prompt", "schedule", "deliver", "failure_deliver", "skills", "skill", "enabled", "model",
    "provider", "base_url", "reasoning_effort", "pinned", "script", "monitor_script", "monitor_url", "interpreter",
    "context_from", "enabled_toolsets", "attach_to_session", "workdir", "no_agent", "timezone", "grace_minutes",
    "catch_up", "wrap_response", "profile", "toast_notifications", "notify_on_success", "notify_on_failure", "monitor", "continuity",
})
_CREATE_FIELDS = frozenset({
    "prompt", "schedule", "name", "deliver", "skills", "model", "provider", "repeat", "profile", "toast_notifications",
    "notify_on_success", "notify_on_failure", "owner_profile", "monitor", "continuity", "paused", *_PASSTHROUGH_FIELDS, *_SCHEDULE_POLICY_FIELDS,
})
_RUNNING: dict[str, float] = {}
_RUNNING_LOCK = threading.Lock()
_SNAPSHOT_LOCK = threading.Lock()
# The Agent's fire claim lives FIRE_CLAIM_TTL_SECONDS (300); a run refreshes it well inside that, re-checks a missed
# refresh once before treating the claim as lost (as the Agent's own runs do), and gives up once no refresh has landed
# for most of the lease.
_CLAIM_HEARTBEAT_SECONDS = 60.0
_CLAIM_MISS_CONFIRM_SECONDS = 1.0
_CLAIM_HEARTBEAT_GRACE_SECONDS = 240.0
_CLAIM_LOST = "Another process took over this task's run claim, so this run stopped before saving or delivering anything"


class _ClaimLost(RuntimeError):
    def __init__(self) -> None:
        super().__init__(_CLAIM_LOST)


class _OperatorStop(Exception):
    """An operator stopped a run that has no owner to book it: this process books the cancel."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _main_model_pin() -> tuple[str | None, str | None]:
    """``(provider, model)`` the scoped profile's main agent runs on: the Agent's own ``cron.jobs._main_model_pin``."""
    from cron import jobs

    return jobs._main_model_pin()


class CronUnavailable(RpcError):
    def __init__(self, exc: Exception):
        super().__init__(f"cron unavailable: {exc}", condition="cron_unavailable")


def _jobs():
    try:
        from cron import jobs
    except ModuleNotFoundError as exc:
        if exc.name in ("cron", "cron.jobs"):
            raise CronUnavailable(exc) from exc
        raise
    return jobs


@contextlib.contextmanager
def _store(home: Path, *, owned: bool = False, transaction: bool = False):
    """``home``'s cron store. ``owned`` binds ``home``'s own Agent runtime (see ``_owned_store``). ``transaction`` also
    holds the Agent's reentrant jobs lock, the in-process RLock plus the store's ``.jobs.lock`` flock that every Agent
    store writer and the scheduler tick take: a multi-step read/derive/write commits as one store state, and a reader
    under it never sees one half-done. It is entered last, after the runtime binding, and is never held while
    resolving runtime or config or while a job executes."""
    jobs = _jobs()
    with contextlib.ExitStack() as scope:
        scope.enter_context(jobs.use_cron_store(home))
        if owned:
            scope.enter_context(scoped_home(home, recover_processes=False))
        if transaction:
            scope.enter_context(jobs._jobs_lock())
        yield


def _owned_store(home: Path, *, transaction: bool = False):
    """``home``'s store under ``home``'s own Agent runtime, for writes whose Agent helpers read profile config: the
    ``pinned`` main model, ``${VAR}`` expansion, provider resolution and schedule times. Reads keep the bare store."""
    return _store(home, owned=True, transaction=transaction)


def _job_id(params: dict, key: str = "job_id") -> str:
    """A job id that names files under ``cron/output/<id>``: strict shape."""
    job_id = str(params.get(key) or "").strip()
    if not job_id or not _JOB_ID_RE.fullmatch(job_id) or job_id in (".", ".."):
        raise InvalidParams("invalid job_id")
    return job_id


def _job_ref(params: dict, key: str = "job_id") -> str:
    """A job reference resolved by the Agent's store (``pause_job`` etc. also accept names): predecessor passed it verbatim."""
    ref = str(params.get(key) or "").strip()
    if not ref or any(ch in ref for ch in "\x00\r\n"):
        raise InvalidParams("invalid job_id")
    return ref


def _settled_mutation(method):
    """Fence schedule edits against manual execution, including its retained recovery obligation."""
    @wraps(method)
    def guarded(ctx, params):
        from .cron_execution import ManualExecution, Unverified
        home, jobs = profile_home_param(params), _jobs()
        with _store(home):
            job = jobs.resolve_job_ref(_job_ref(params))
        if job is None:
            return method(ctx, params)
        job_id = _job_id({"job_id": job["id"]})
        execution = ManualExecution(home, home, {"id": job_id}, None)
        with execution.acquire():
            if execution.file.exists():
                raise Unverified("Schedule edits and deletion are blocked until the manual execution is reconciled.")
            return method(ctx, dict(params, job_id=job_id))
    return guarded


# ── mutation admission (TAL-2297) ─────────────────────────────────────────

def _admit_fields(body: dict, allowed: frozenset, verb: str) -> None:
    refused = sorted(set(body) - allowed)
    if refused:
        raise InvalidParams(f"Cron job field(s) cannot be {verb}: {', '.join(refused)}")


def _inbox_module():
    """The Agent's ``cron.inbox`` (Hermes Inbox delivery), or None on an Agent without it."""
    try:
        return importlib.import_module("cron.inbox")
    except ImportError:
        return None


def _admit_job(effective: dict, touched=None) -> None:
    """Refuse what the Agent's ``cronjob`` tool refuses: a flagged prompt, a stored credential paired with an off-origin
    ``base_url``, a Bot Chat target that does not exist here, an Inbox target on a script-only job. Call it under the
    owning profile's runtime (``_owned_store``) so that profile's providers and secrets decide. ``touched`` None (create)
    checks every field; an update checks the prompt and delivery targets it edits, and always the effective
    provider/base_url pair and Inbox refusal."""
    job_args, prompt_scan = importlib.import_module("cron.job_args"), importlib.import_module("cron.prompt_scan")
    prompt = str(effective.get("prompt") or "").strip()
    error = (touched is None or "prompt" in touched) and prompt and prompt_scan._scan_cron_prompt(prompt)
    error = error or job_args._validate_cron_base_url(effective.get("provider"), effective.get("base_url"))
    for key in ("deliver", "failure_deliver"):
        if not error and (touched is None or key in touched):
            error = job_args._validate_bot_chat_deliver(job_args._normalize_deliver_param(effective.get(key)))
    # TAL-2822: the Agent's own Inbox refusal, on the effective job whichever field an update changes.
    inbox = _inbox_module()
    error = error or (inbox and inbox.script_job_error(bool(effective.get("no_agent")), *(
        job_args._normalize_deliver_param(effective.get(key)) for key in ("deliver", "failure_deliver"))))
    if error:
        raise InvalidParams(error)


# ── job payload shaping ───────────────────────────────────────────────────

def _monitor_storage(monitor) -> dict:
    value = str(monitor or "").strip()
    if not value:
        return {"monitor_script": "", "monitor_url": ""}
    if value.lower().startswith(("http://", "https://")):
        return {"monitor_script": "", "monitor_url": value}
    return {"monitor_script": value, "monitor_url": ""}


def _continuity_refs(context_from, continuity: bool) -> list:
    if context_from is None:
        refs = []
    elif isinstance(context_from, str):
        refs = [context_from.strip()] if context_from.strip() else []
    elif isinstance(context_from, (list, tuple)):
        refs = [str(ref).strip() for ref in context_from if str(ref).strip()]
    else:
        raise InvalidParams("context_from must be a job ID string or a list of job ID strings")
    has_self = any(ref.lower() == "self" for ref in refs)
    if continuity and not has_self:
        refs.append("self")
    elif not continuity and has_self:
        refs = [ref for ref in refs if ref.lower() != "self"]
    return refs


def _field_updates(body: dict, current_context_from=None) -> dict:
    updates = {key: body[key] for key in _PASSTHROUGH_FIELDS + _SCHEDULE_POLICY_FIELDS if key in body}
    if "monitor" in body:
        updates.update(_monitor_storage(body["monitor"]))
    if "continuity" in body:
        refs = updates["context_from"] if "context_from" in updates else current_context_from
        updates["context_from"] = _continuity_refs(refs, bool(body["continuity"]))
    return updates


def _validate_notification_fields(body: dict) -> None:
    for key in ("notify_on_success", "notify_on_failure"):
        if key in body and body[key] is not None and not isinstance(body[key], bool):
            raise InvalidParams(f"{key} must be a boolean")


def job_for_api(job: dict) -> dict:
    payload = dict(job or {})
    payload.setdefault("profile", None)
    payload["toast_notifications"] = payload.get("toast_notifications") is not False
    payload["notify_on_success"] = payload.get("notify_on_success") is not False
    payload["notify_on_failure"] = payload.get("notify_on_failure") is not False
    payload["monitor"] = payload.get("monitor_url") or payload.get("monitor_script") or ""
    payload["continuity"] = any(str(ref).strip().lower() == "self" for ref in (payload.get("context_from") or []))
    payload["wrap_response_supported"] = True
    # A retained manual execution's record reads paused, but Run now on it is the recovery retry, not a new fire.
    payload["run_now_refusal"] = None if payload.get("recovery_only") else _run_now_refusal(payload)
    return payload


_RUN_NOW_REFUSALS = {
    "paused": "This task is paused. Resume it to run it now.",
    "disabled": "This task is turned off. Resume it to run it now.",
    "terminal": "This task has finished and has no more runs.",
}


def _run_now_refusal(job: dict) -> str | None:
    """Why the Agent takes no run-now claim on this record, its native ``cronjob run`` rule (TAL-2642), else ``None``.

    Run now never resumes a schedule (the Agent's ``force`` claim would), so these jobs are refused, never run unclaimed."""
    jobs = _jobs()
    if jobs.is_terminal_job(job) and not jobs._is_recoverable_error_job(job):
        return "terminal"
    if not jobs.is_job_runnable(job):
        return "paused" if jobs._has_pause_marker(job) else "disabled"
    return None


# ── store health and foreign runs (TAL-810) ─────────────────────────────

def _live_executions(home: Path, job_ids: list[str], *, strict: bool = False) -> dict[str, dict]:
    """Jobs with an attempt claimed or running under a live owner: the gateway scheduler or another process.

    The executions ledger lives under ``get_hermes_home()``, not the cron store override, so it is read in the
    profile's scope. A store without a ledger never ran anything, and is not created by this read. An unreadable
    ledger reads idle for a listing; ``strict`` (run admission) refuses instead, since it cannot prove the job idle."""
    if not job_ids or not (Path(home).expanduser() / "cron" / "executions.db").is_file():
        return {}
    # Newest live attempt, not the latest row: a refused Run now's newer row must not hide the run it lost to.
    from cron.executions import live_executions
    try:
        with scoped_home(home):
            return live_executions([job_id for job_id in job_ids if job_id])
    except Exception as exc:  # noqa: BLE001 - an unreadable ledger cannot prove a run; the list still loads
        if strict:
            raise RpcError("Cannot tell whether this task is already running: its executions ledger is unreadable", condition="cron_ledger_unreadable") from exc
        log.warning("Cron executions ledger unreadable in %s", home, exc_info=True)
        return {}


def _stoppable(home: Path, live: dict[str, dict]) -> dict[str, dict]:
    """Each live attempt an operator can stop, and whether a stop is already on its way."""
    from cron.cancellation import cancel_requested
    with scoped_home(home, read_only=True):
        return {job_id: {"id": record["id"], "stopping": cancel_requested(record["id"])} for job_id, record in live.items()}


def _recent_completions(home: Path, listed: list[dict]) -> list[dict]:
    """Read the Agent ledger without creating or migrating it as a polling side effect."""
    path = home / "cron" / "executions.db"
    both, success_only, failure_only = [], [], []
    for job in listed:
        jid = job.get("id")
        if not jid or job.get("recovery_only"):
            continue
        on_success = job.get("notify_on_success") is not False
        on_failure = job.get("notify_on_failure") is not False
        if on_success and on_failure:
            both.append(jid)
        elif on_success:
            success_only.append(jid)
        elif on_failure:
            failure_only.append(jid)
    if not (both or success_only or failure_only) or not path.is_file():
        return []
    try:
        with contextlib.closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.2)) as db:
            db.row_factory = sqlite3.Row
            return [dict(row) for row in db.execute(
                """SELECT id AS execution_id, job_id, status, finished_at FROM executions
                   WHERE started_at IS NOT NULL AND finished_at IS NOT NULL
                     AND (
                       (job_id IN (SELECT value FROM json_each(?)) AND status IN ('completed', 'failed', 'cancelled'))
                       OR (job_id IN (SELECT value FROM json_each(?)) AND status = 'completed')
                       OR (job_id IN (SELECT value FROM json_each(?)) AND status IN ('failed', 'cancelled'))
                     )
                   ORDER BY julianday(finished_at) DESC, finished_at DESC, id DESC LIMIT 50""",
                (json.dumps(both), json.dumps(success_only), json.dumps(failure_only)),
            )]
    except sqlite3.Error:
        log.debug("Cron completion ledger unavailable in %s", home, exc_info=True)
        return []


def _claim_fire(store_home: Path, job: dict) -> dict | bool:
    """The Agent's own run-now lease (``claim_job_for_fire(manual=True)``), which a gateway tick must also win.

    The exact record the claim took (the one to run), or ``False`` when another process holds the job's claim. A job
    the Agent does not claim (paused, disabled, or terminal) is refused with its reason: nothing runs, resumes, or claims
    it. ``mark_job_run`` releases a claim when the run ends; the run heartbeats it meanwhile."""
    jobs = _jobs()
    with _owned_store(store_home):
        claimed = jobs.claim_job_for_fire(job["id"], manual=True, return_job=True)
        if not isinstance(claimed, dict):
            current = jobs.get_job(job["id"])
            if not current:
                raise RpcError("Job not found", condition="not_found")
            if reason := _run_now_refusal(current):
                raise RpcError(_RUN_NOW_REFUSALS[reason], condition="cron_not_runnable", data={"reason": reason})
            return False  # the Agent refuses a claimable job only for a live owner's claim
    return {key: value for key, value in claimed.items() if key != "_scheduled_instant"}


@contextlib.contextmanager
def _owner_fence(jobs, job_id: str, owner: str | None, *, protect_unclaimed=False):
    """Hold the Agent fire fence across side effects; canonical unclaimed runs also exclude a successor claim."""
    if owner is None and protect_unclaimed:
        with jobs._fire_job_lock(job_id) as locked:
            current = jobs.get_job(job_id) if locked else None
            yield bool(current) and not current.get("fire_claim")
    else:
        with jobs.fire_claim_fence(job_id, expected_owner=owner) if owner else contextlib.nullcontext(True) as owns:
            yield owns


def _mark_run(jobs, job_id: str, success: bool, error, owner: str | None, delivery_error=None) -> None:
    """``mark_job_run`` fenced by the run's fire claim: a run that lost its claim records nothing over the new owner's."""
    fence = {"expected_fire_owner": owner} if owner else {}
    jobs.mark_job_run(job_id, success, error, delivery_error=delivery_error, **fence)


def _elapsed(record: dict) -> float:
    try:
        return round(max(0.0, time.time() - datetime.fromisoformat(str(record.get("claimed_at"))).timestamp()), 1)
    except ValueError:
        return 0.0


# ── output files ──────────────────────────────────────────────────────────

def _response_marker_index(text: str) -> int:
    candidates = []
    for heading in ("## Response", "# Response"):
        if text.startswith(heading):
            candidates.append(0)
        idx = text.find(f"\n{heading}")
        if idx >= 0:
            candidates.append(idx + 1)
    return min(candidates) if candidates else -1


def _content_window(text: str, limit: int = _OUTPUT_CONTENT_LIMIT) -> str:
    if len(text) <= limit:
        return text
    idx = _response_marker_index(text)
    if idx >= 0:
        header = text[: min(_OUTPUT_HEADER_CONTEXT, idx)].rstrip()
        response = text[idx:].lstrip("\n")
        return (f"{header}\n...\n{response}" if header else response)[:limit]
    return text[-limit:]


def _newest_runs(out_dir: Path, count: int) -> tuple[int, list[tuple[str, os.stat_result]]]:
    """How many runs a job has, and the newest ``count`` as ``(filename, stat)``. A job that never ran has no directory."""
    runs = []
    try:
        with os.scandir(out_dir) as entries:
            for entry in entries:
                if entry.name.endswith(".md"):
                    with contextlib.suppress(OSError):  # removed by retention since the scan listed it
                        runs.append((entry.name, entry.stat()))
    except OSError:
        return 0, []
    return len(runs), heapq.nlargest(count, runs, key=lambda run: (run[1].st_mtime, run[0]))


def _run_head_usage(path: Path) -> dict:
    """``_usage_metadata`` from the run's opening, where the header lines sit: a run's answer can be many megabytes."""
    with path.open("rb") as handle:
        head = handle.read(_RUN_HEAD_BYTES)
    if len(head) == _RUN_HEAD_BYTES:
        head = head[: head.rfind(b"\n") + 1]  # a line the limit cuts would parse as a wrong value
    return _usage_metadata(head.decode("utf-8", errors="replace"))


def _usage_metadata(text: str) -> dict:
    head = text.split("## Response", 1)[0].split("# Response", 1)[0]
    usage: dict = {}

    def intish(value: str):
        cleaned = re.sub(r"[^0-9]", "", value or "")
        return int(cleaned) if cleaned else None

    def floatish(value: str):
        match = re.search(r"[-+]?\d+(?:\.\d+)?", (value or "").replace(",", ""))
        return float(match.group(0)) if match else None

    for raw in head.splitlines():
        line = raw.strip()
        m = re.match(r"\*\*(?:Model|Model Used):\*\*\s*(.+)$", line, re.I)
        if m:
            usage["model"] = m.group(1).strip()
            continue
        m = re.match(r"\*\*Provider:\*\*\s*(.+)$", line, re.I)
        if m:
            usage["provider"] = m.group(1).strip()
            continue
        m = re.match(r"\*\*(?:Estimated cost|Cost):\*\*\s*(.+)$", line, re.I)
        if m:
            cost = floatish(m.group(1))
            if cost is not None:
                usage["estimated_cost_usd"] = cost
            continue
        m = re.match(r"\*\*(?:Duration|Elapsed):\*\*\s*(.+)$", line, re.I)
        if m:
            seconds = floatish(m.group(1))
            if seconds is not None:
                usage["duration_seconds"] = seconds
            continue
        m = re.match(r"\*\*Tokens:\*\*\s*(.+)$", line, re.I)
        if m:
            value = m.group(1)
            for key, pattern in (("input_tokens", r"([0-9][0-9,]*)\s*(?:input|in)\b"), ("output_tokens", r"([0-9][0-9,]*)\s*(?:output|out)\b")):
                found = re.search(pattern, value, re.I)
                if found:
                    usage[key] = intish(found.group(1))
            total = re.search(r"([0-9][0-9,]*)\s*(?:total\s*)?tokens?\b", value, re.I)
            if total and "total_tokens" not in usage:
                usage["total_tokens"] = intish(total.group(1))
    if "total_tokens" not in usage:
        total = sum(int(usage.get(k) or 0) for k in ("input_tokens", "output_tokens"))
        if total:
            usage["total_tokens"] = total
    return usage


def _snippet(text: str, limit: int = 600) -> str:
    lines = text.split("\n")
    idx = next((i for i, line in enumerate(lines) if line.startswith("## Response") or line.startswith("# Response")), -1)
    body = ("\n".join(lines[idx + 1:]) if idx >= 0 else "\n".join(lines)).strip()
    return body[:limit] or "(empty)"


# ── manual runs ───────────────────────────────────────────────────────────

def _runs_elsewhere(*homes) -> str | None:
    """The Agent's own refusal (``run_elsewhere_for_home``) when a plugin runs any of ``homes``' profiles elsewhere, else
    ``None``. The Agent's tick and claim refuse such a store, and its agents and scripts refuse such an execution home."""
    from hermes_cli.profiles_run_elsewhere import run_elsewhere_for_home

    for home in dict.fromkeys(str(home) for home in homes if home):
        if (entry := run_elsewhere_for_home(home)) is not None:
            return entry.message()
    return None


def _child_main(job, execution_home, result_queue, cancel_event=None, execution_id=None, recovering=False):
    try:
        from cron.scheduler import run_job

        def execute():
            # Admission refused already; this catches a profile marked since, before anything runs locally.
            if refusal := _runs_elsewhere(execution_home or os.environ.get("HERMES_HOME")):
                if recovering:
                    from .cron_execution import Unverified
                    raise Unverified(refusal)  # the original admission's outcome stays unproven, its record kept
                return False, "", "", refusal
            if recovering:
                from .cron_execution import recover
                return recover(job, execution_id, cancel_event)
            return run_job(job, cancel_event=cancel_event, execution_id=execution_id)

        if execution_home is None:
            result = execute()
        else:
            from talaria_sidecar.home import scoped_home as _scoped

            os.environ["HERMES_HOME"] = str(execution_home)
            with _scoped(Path(execution_home)):
                result = execute()
        result_queue.put(("ok", result, {key: job[key] for key in ("_model_unreachable", "_quota_hold_seconds") if key in job}))
    except BaseException as exc:  # noqa: BLE001 - surfaced in the parent
        import traceback
        from .cron_execution import Unverified

        if isinstance(exc, Unverified):
            result_queue.put(("unverified", exc.detail))
        else:
            result_queue.put(("error", f"{type(exc).__name__}: {exc}", traceback.format_exc()))


def _result_timeout(job) -> float:
    for key in ("timeout_seconds", "max_runtime_seconds", "timeout"):
        raw = (job or {}).get(key)
        if raw in (None, ""):
            continue
        try:
            value = float(raw)
        except (TypeError, ValueError):
            continue
        if value > 0:
            return max(60.0, value + 30.0)
    return 6 * 60 * 60.0


def _worker(main, *args) -> None:
    """A run's worker leads its own process group, so stopping the run also reaches every process it started."""
    if hasattr(os, "setsid"):
        os.setsid()
    main(*args)


def _signal_group(process, sig) -> None:
    with contextlib.suppress(ProcessLookupError, PermissionError):
        os.killpg(process.pid, sig)


def _stop(process) -> None:
    """End a run's worker and everything it started, returning only once the worker has exited: SIGTERM to the
    worker's process group, then SIGKILL to whatever is left, so nothing keeps running after the run gives up its
    claim or its running guard. Without process groups (Windows) only the worker itself is stopped."""
    if not hasattr(os, "killpg"):
        process.terminate()
        process.join(timeout=5)
        if process.is_alive():
            process.kill()
            process.join()
        return
    _signal_group(process, signal.SIGTERM)
    process.join(timeout=5)
    _signal_group(process, signal.SIGKILL)
    process.join()


def _run_in_child(job, execution_home, ctx: CallContext, heartbeat=None, execution=None, stop=None):
    from .cron_execution import SETTLEMENT_SECONDS, Unverified

    stop = execution.stop_reason if execution is not None else stop
    ctx_mp = multiprocessing.get_context("spawn")
    result_queue = ctx_mp.Queue(maxsize=1)
    cancel_event = ctx_mp.Event()

    def start(recovering=False):
        args = (job, str(execution_home) if execution_home else None, result_queue, cancel_event)
        if execution is not None:
            args += (execution.execution_id, recovering)
        child = ctx_mp.Process(target=_worker, args=(_child_main, *args))
        child.start()
        return child

    process = start(execution.recovering if execution else False)
    deadline = time.monotonic() + _result_timeout(job)
    next_beat = time.monotonic() + _CLAIM_HEARTBEAT_SECONDS
    status, payload = "error", ["cron run subprocess failed before producing a result", ""]
    settling = None
    recovery_started = bool(execution and execution.recovering)

    def cancel(reason):
        nonlocal settling
        if execution is not None:
            execution.cancel(reason)
        cancel_event.set()
        if settling is None:
            settling = time.monotonic() + SETTLEMENT_SECONDS

    def recover_child(detail):
        nonlocal process, recovery_started, result_queue
        process.join(timeout=5)
        if process.is_alive():
            _stop(process)
        if recovery_started:
            raise Unverified(detail)
        recovery_started = True
        cancel("submitter interrupted")
        # A killed queue writer can leave a partial frame. Recovery gets a fresh pipe.
        result_queue.close()
        result_queue.join_thread()
        result_queue = ctx_mp.Queue(maxsize=1)
        process = start(True)

    if execution and execution.record["cancel_reason"]:
        cancel(execution.record["cancel_reason"])
    try:
        while True:
            try:
                status, *payload = result_queue.get(timeout=1.0)
                if execution is not None and status == "unverified":
                    raise Unverified(payload[0])
                if execution is None or status == "ok":
                    break
                # A transport failure is not a failed task. Recover the original identity once.
                recover_child(payload[0])
            except queue.Empty:
                if heartbeat is not None and time.monotonic() >= next_beat:
                    next_beat = time.monotonic() + _CLAIM_HEARTBEAT_SECONDS
                    if not heartbeat():
                        if execution is None:
                            _stop(process)
                            raise _ClaimLost()
                        cancel("claim_lost")
                        heartbeat = None
                if ctx.cancelled:
                    if execution is None:
                        _stop(process)
                        status, payload = "cancelled", ["cancelled", ""]
                        break
                    cancel("cancelled")
                if settling is None and (reason := stop()):
                    cancel(reason)
                if not process.is_alive():
                    # The child may have put its result just before exiting; otherwise it died (OOM, signal) without one.
                    try:
                        status, *payload = result_queue.get_nowait()
                    except queue.Empty:
                        payload = [f"cron run subprocess exited with code {process.exitcode} without producing a result", ""]
                    if execution is not None and status != "ok":
                        recover_child(payload[0])
                        continue
                    break
                if time.monotonic() >= deadline:
                    if execution is None:
                        _stop(process)
                        payload = [f"cron run subprocess produced no result within {_result_timeout(job):g}s and was terminated", ""]
                        break
                    cancel("Manual task timed out")
                if settling is not None and time.monotonic() >= settling:
                    if execution is None:
                        _stop(process)
                        raise _OperatorStop(stop())
                    raise Unverified("The owner has not provided a terminal receipt.")
        process.join(timeout=5)
        if process.is_alive():
            _stop(process)
    finally:
        if process.is_alive():
            _stop(process)
        result_queue.close()
        result_queue.join_thread()
    if status == "ok":
        if execution is not None and len(payload) > 1:
            execution.job.update(payload[1])
        return payload[0]
    if status == "cancelled":
        raise RpcError("cancelled", condition="cancelled")
    if len(payload) > 1 and payload[1]:
        log.error("Manual cron subprocess failed:\n%s", payload[1])
    raise RuntimeError(payload[0])


_SCHEDULER_HOME_LOCK = threading.Lock()


@contextlib.contextmanager
def _delivery_home(scheduler, home: Path):
    """Predecessor ``cron_profile_context_for_home``: delivery and run metadata resolve config from the job's owning
    store home (``cron.scheduler._hermes_home`` and ``get_hermes_home()``), not the sidecar's process home."""
    with _SCHEDULER_HOME_LOCK, scoped_home(home):
        previous = getattr(scheduler, "_hermes_home", None)
        try:
            scheduler._hermes_home = Path(home)
        except Exception:  # noqa: BLE001 - read-only stand-ins in tests
            pass
        try:
            yield
        finally:
            try:
                scheduler._hermes_home = previous
            except Exception:  # noqa: BLE001
                pass


def _platform_labels(names) -> dict[str, str]:
    """Display names (``PlatformEntry.label``) from the bound profile's platform registry."""
    registry = importlib.import_module("gateway.platform_registry").platform_registry
    labels = {}
    for name in names:
        with contextlib.suppress(Exception):
            label = str(getattr(registry.get(name), "label", "") or "").strip()
            if label:
                labels[name] = label
    return labels


def _heartbeat(store_home, job_id, claim_owner):
    jobs = _jobs()
    last_beat = time.monotonic()

    def heartbeat() -> bool:
        """Refresh only this fire's claim, giving transient store errors less than a lease to recover."""
        nonlocal last_beat
        try:
            with _store(store_home):
                owned = jobs.heartbeat_fire_claim(job_id, expected_owner=claim_owner) is not False
                if not owned:
                    time.sleep(_CLAIM_MISS_CONFIRM_SECONDS)
                    owned = jobs.heartbeat_fire_claim(job_id, expected_owner=claim_owner) is not False
        except Exception:  # noqa: BLE001
            log.warning("Fire claim heartbeat failed for job %s", job_id, exc_info=True)
            return time.monotonic() - last_beat < _CLAIM_HEARTBEAT_GRACE_SECONDS
        if owned:
            last_beat = time.monotonic()
        return owned
    return heartbeat


def run_tracked(job: dict, store_home: Path, execution_home: Path | None, ctx: CallContext, claim_owner: str | None = None, *, recovery_only=False) -> dict:
    from . import cron_execution
    if recovery_only or cron_execution.path(store_home, job["id"]).exists() or cron_execution.supported(job):
        return cron_execution.run(job, store_home, execution_home, ctx, claim_owner, recovery_only=recovery_only)
    jobs = _jobs()
    scheduler = importlib.import_module("cron.scheduler")
    job_id = job.get("id", "")
    execution_home = execution_home or store_home
    outcome: dict = {"job_id": job_id, "status": "completed"}
    attempt = None
    try:
        attempt = cron_execution.open_attempt(execution_home, job_id)
        stop = partial(cron_execution.operator_cancel, execution_home, attempt)
        heartbeat = _heartbeat(store_home, job_id, claim_owner)
        success, output, final_response, error = _run_in_child(job, execution_home, ctx, heartbeat if claim_owner else None, stop=stop)
        if reason := stop():
            raise _OperatorStop(reason)
        with _store(store_home), _owner_fence(jobs, job_id, claim_owner) as owns, contextlib.ExitStack() as delivery:
            if not owns:
                raise _ClaimLost()
            delivery.enter_context(_delivery_home(scheduler, store_home))
            jobs.save_job_output(job_id, output)
            content = final_response if success else f"⚠️ Cron job '{job.get('name', job_id)}' failed:\n{error}"
            should_deliver = bool(content) and not (success and scheduler.SILENT_MARKER in content.strip().upper())
            delivery_error = None
            if should_deliver:
                try:
                    delivery_error = scheduler._deliver_result(job, content)
                except Exception as exc:  # noqa: BLE001
                    delivery_error = str(exc)
            if success and not final_response:
                success, error = False, "Agent completed but produced empty response (model error, timeout, or misconfiguration)"
            _mark_run(jobs, job_id, success, error, claim_owner, delivery_error)
        outcome.update(success=bool(success), error=error, delivery_error=delivery_error)
    except _OperatorStop as stopped:
        from cron.cancellation import finish_cancelled_run
        with _store(store_home), scoped_home(execution_home, read_only=True):
            finish_cancelled_run(job, attempt, claim_owner)
        cron_execution.clear_operator_cancel(execution_home, attempt)
        outcome.update(status="cancelled", success=False, error=stopped.reason)
    except RpcError:
        outcome["error"] = "cancelled"
        with _store(store_home):
            try:
                _mark_run(jobs, job_id, False, "cancelled", claim_owner)
            except Exception:  # noqa: BLE001
                pass
        raise
    except Exception as exc:  # noqa: BLE001
        log.exception("Manual cron run failed for job %s", job_id)
        with _store(store_home):
            try:
                _mark_run(jobs, job_id, False, str(exc), claim_owner)
            except Exception:  # noqa: BLE001
                pass
        outcome.update(status="failed", success=False, error=str(exc))
    finally:
        with _RUNNING_LOCK:
            _RUNNING.pop(job_id, None)
        if attempt:
            cron_execution.close_attempt(execution_home, attempt, bool(outcome.get("success")), outcome.get("error"))
    return outcome


# ── methods ───────────────────────────────────────────────────────────────

def register(registry) -> None:
    @registry.method("cron.blueprints")
    def blueprints(ctx: CallContext, params: dict) -> dict:
        catalog = importlib.import_module("cron.blueprint_catalog")
        with scoped_home(profile_home_param(params)):
            rows = []
            for blueprint in catalog.list_blueprints():
                entry = catalog.blueprint_catalog_entry(blueprint)
                schema = catalog.blueprint_form_schema(blueprint)
                slots = [{**slot, "default": str(slot["default"]) if slot.get("default") is not None else None,
                          "options": [str(value) for value in slot.get("options", [])]} for slot in schema["fields"]]
                rows.append({key: entry[key] for key in ("key", "title", "description", "category", "source", "plugin")})
                rows[-1].update(schedule_label=entry["scheduleHuman"], slots=slots)
            return {"blueprints": rows}

    @registry.method("cron.blueprint_fill")
    def blueprint_fill(ctx: CallContext, params: dict) -> dict:
        key, values = params.get("key"), params.get("values")
        if not isinstance(key, str) or not key.strip() or not isinstance(values, dict) or not all(isinstance(v, str) for v in values.values()):
            raise InvalidParams("key and string slot values are required")
        catalog = importlib.import_module("cron.blueprint_catalog")
        with scoped_home(profile_home_param(params)):
            blueprint = catalog.get_blueprint(key)
            if blueprint is None:
                raise InvalidParams("Unknown automation blueprint")
            try:
                draft = catalog.fill_blueprint(blueprint, values)
            except catalog.BlueprintFillError as exc:
                raise InvalidParams(str(exc)) from exc
            draft.setdefault("skills", [])
            return {"draft": draft}

    @registry.method("cron.list")
    def list_(ctx: CallContext, params: dict) -> dict:
        """Jobs of one store, shaped for the API; the server merges profiles. ``probe_store`` adds the store's write health."""
        home = profile_home_param(params)
        from .profiles import dead_named_profile_home
        if dead_named_profile_home(home):
            # TAL-2740: a profile deleted after the caller resolved it has no jobs, and reading its store would recreate it.
            return {"jobs": [], "wrap_response_supported": True, "completions": []}
        jobs = _jobs()
        from .cron_execution import pending_jobs
        with _store(home, transaction=True):
            pending = {job["id"]: job for job in pending_jobs(home)}
            stored = jobs.list_jobs(include_disabled=True)
        ids = {job["id"] for job in stored}
        stored.extend(job for jid, job in pending.items() if jid not in ids)
        listed = [job_for_api(job) for job in stored]
        result: dict = {"jobs": listed, "wrap_response_supported": True}
        if params.get("probe_store"):
            with _store(home):
                from cron.store_health import probe_report
                result["store_health"] = probe_report(jobs.get_cron_output_dir().parent)
        live = _live_executions(home, [str(job.get("id") or "") for job in listed])
        with _RUNNING_LOCK:
            active = set(_RUNNING)
        stoppable = _stoppable(home, live)
        for index, job in enumerate(listed):
            jid = str(job.get("id") or "")
            if jid in pending and jid not in live and jid not in active:
                # Web preflight must use the accepted fire's profile, even after external job edits.
                job = listed[index] = job_for_api(pending[jid])
            job["running_elsewhere"] = jid in live
            # Replaces the Agent's own field, which it read under the sidecar's home rather than this store's.
            job["live_execution"] = stoppable.get(jid)
        result["completions"] = _recent_completions(home, listed)
        return result

    @registry.method("cron.get")
    def get(ctx: CallContext, params: dict) -> dict:
        from .cron_execution import pending_job
        home, job_id = profile_home_param(params), _job_id(params)
        with _store(home, transaction=True):
            job = pending_job(home, job_id) or _jobs().get_job(job_id)
        return {"job": job_for_api(job) if job else None}

    @registry.method("cron.create")
    def create(ctx: CallContext, params: dict) -> dict:
        body = params.get("job") or {}
        _admit_fields(body, _CREATE_FIELDS, "set")
        _validate_notification_fields(body)
        if not body.get("schedule"):
            raise InvalidParams("Missing required field(s): schedule")
        if not body.get("prompt") and not body.get("script") and not body.get("skills"):
            raise InvalidParams("Missing required field(s): prompt")
        jobs = _jobs()
        home = profile_home_param(params)
        kwargs = _field_updates(body)
        if body.get("repeat") is not None:
            kwargs["repeat"] = body["repeat"]
        # TAL-3241: Save paused. create_job stores the pause in its first write, so the scheduler never sees it active.
        if "paused" in body:
            if not isinstance(body["paused"], bool):
                raise InvalidParams("paused must be true or false")
            kwargs["paused"] = body["paused"]
        post: dict = {}
        if body.get("profile"):
            post["profile"] = str(body["profile"]).strip()
        if body.get("toast_notifications") is False:
            post["toast_notifications"] = False
        if body.get("notify_on_success") is False:
            post["notify_on_success"] = False
        if body.get("notify_on_failure") is False:
            post["notify_on_failure"] = False
        if body.get("owner_profile"):
            post["owner_profile"] = str(body["owner_profile"]).strip()
        execution_home = params.get("execution_home")
        if post.get("profile"):
            if not execution_home:
                raise InvalidParams("execution_home is required for a profile job")
            home = Path(execution_home)
        model, provider = (value.strip() or None if isinstance(value, str) else None for value in (body.get("model"), body.get("provider")))
        # The scheduler ignores Talaria's profile field. Pin the execution profile's main model
        # before creating it in that profile's own store. Scheduled workers bind credentials/config
        # to the store home; owner_profile only preserves management from the creating Web profile.
        if post.get("profile") and execution_home and not (model and provider) and not body.get("no_agent"):
            try:
                with _SNAPSHOT_LOCK, scoped_home(Path(execution_home)):
                    profile_provider, profile_model = _main_model_pin()
                if not profile_model:
                    raise ValueError("Profile has no main model configured")
                provider = provider or profile_provider
                model = model or profile_model
            except Exception as exc:  # noqa: BLE001
                raise RpcError(f"Cannot safely resolve cron model for profile {post['profile']!r}", condition="cron_snapshot_failed") from exc
        with _owned_store(home):
            _admit_job({"prompt": body.get("prompt"), "provider": provider, "deliver": body.get("deliver") or "local", "no_agent": body.get("no_agent")})
        # create_job takes no profile or notification fields, so they land in a second write. One store transaction
        # spans both: readers and the scheduler see no job or the complete one, and a refused second write removes
        # the job before any of them can see or run it.
        with _owned_store(home, transaction=True):
            try:
                job = jobs.create_job(prompt=body.get("prompt") or "", schedule=body["schedule"], name=body.get("name") or None, deliver=body.get("deliver") or "local",
                                      skills=body.get("skills") or [], model=model, provider=provider, **kwargs)
            except Exception as exc:  # noqa: BLE001
                raise InvalidParams(str(exc)) from exc
            if post:
                try:
                    job = jobs.update_job(job["id"], post) or job
                except BaseException:
                    with contextlib.suppress(Exception):
                        jobs.remove_job(job["id"])
                    raise
        return {"job": job_for_api(job)}

    @registry.method("cron.update")
    @_settled_mutation
    def update(ctx: CallContext, params: dict) -> dict:
        jobs = _jobs()
        job_id = _job_ref(params)
        body = params.get("updates") or {}
        _admit_fields(body, _UPDATE_FIELDS, "updated")
        _validate_notification_fields(body)
        with _owned_store(profile_home_param(params)):
            existing = jobs.get_job(job_id)
            if not existing:
                raise RpcError("Job not found", condition="not_found")
            updates = {}
            for key, value in body.items():
                if key in ("monitor", "continuity", *_SCHEDULE_POLICY_FIELDS):
                    continue
                if key in ("model", "provider"):
                    updates[key] = value if value else None
                elif key == "profile":
                    updates[key] = value  # ``None`` clears the profile back to the server default
                elif value is not None:
                    updates[key] = value
            current_refs = None
            if "continuity" in body and "context_from" not in body:
                current_refs = existing.get("context_from")
            updates.update(_field_updates(body, current_refs))
            # Resolve ``pinned`` here, in the owning profile's runtime, so the pair checked is the pair update_job stores.
            jobs._apply_pin_update(dict(existing), updates)
            _admit_job({**existing, **updates}, updates)
            # Admission reads profile config, so it runs before the store transaction; under it, a provider or endpoint
            # another writer changed since then would pair the edit with a route nobody checked.
            with jobs._jobs_lock():
                current = jobs.get_job(job_id)
                if not current:
                    raise RpcError("Job not found", condition="not_found")
                if any(current.get(key) != existing.get(key) for key in ("provider", "base_url") if key not in updates):
                    raise RpcError("This task's provider or endpoint changed while saving. Reload it and save again.", condition="cron_conflict")
                try:
                    job = jobs.update_job(job_id, updates)
                except ValueError as exc:
                    raise InvalidParams(str(exc)) from exc
        if not job:
            raise RpcError("Job not found", condition="not_found")
        return {"job": job_for_api(job)}

    @registry.method("cron.delete")
    @_settled_mutation
    def delete(ctx: CallContext, params: dict) -> dict:
        job_id = _job_ref(params)
        with _store(profile_home_param(params)):
            ok = _jobs().remove_job(job_id)
        if not ok:
            raise RpcError("Job not found", condition="not_found")
        return {"ok": True, "job_id": job_id}

    @registry.method("cron.pause")
    def pause(ctx: CallContext, params: dict) -> dict:
        with _owned_store(profile_home_param(params)):
            job = _jobs().pause_job(_job_ref(params), reason=params.get("reason"))
        if not job:
            raise RpcError("Job not found", condition="not_found")
        return {"job": {**job, "run_now_refusal": _run_now_refusal(job)}}

    @registry.method("cron.resume")
    @_settled_mutation
    def resume(ctx: CallContext, params: dict) -> dict:
        # resume_job derives next_run_at from the schedule it read before writing; the transaction keeps an Agent
        # store writer from changing the schedule in between.
        with _owned_store(profile_home_param(params), transaction=True):
            try:
                job = _jobs().resume_job(_job_ref(params))
            except ValueError as exc:
                raise RpcError(str(exc), condition="cron_resume_failed") from exc
        if not job:
            raise RpcError("Job not found", condition="not_found")
        return {"job": {**job, "run_now_refusal": _run_now_refusal(job)}}

    @registry.method("cron.cancel")
    def cancel(ctx: CallContext, params: dict) -> dict:
        """Ask the job's live run to stop; the run itself books ``cancelled``. Its schedule is untouched."""
        jobs, home, job_id = _jobs(), profile_home_param(params), _job_id(params)
        with _store(home), scoped_home(home, read_only=True):
            result = jobs.cancel_job_run(job_id, reason=params.get("reason"))
        return {"ok": True, "job_id": job_id, "status": "stopping" if result.get("cancelled") else "not_running"}

    @registry.method("cron.run")
    def run(ctx: CallContext, params: dict) -> dict:
        """Run one job now in a child process; streams ``started`` then returns the outcome."""
        store_home = profile_home_param(params)
        execution_home = Path(params["execution_home"]).expanduser() if params.get("execution_home") else None
        job_id = _job_id(params)
        from .cron_execution import path, retained_execution_home
        # Before the claim, the attempt row or a retained record's recovery: a recovery runs in the record's home.
        if refusal := _runs_elsewhere(execution_home or store_home, store_home, retained_execution_home(store_home, job_id)):
            raise RpcError(refusal, condition="cron_not_runnable")
        if path(store_home, job_id).exists():
            return run_tracked({"id": job_id}, store_home, execution_home, ctx, recovery_only=True)
        with _store(store_home, transaction=True):
            job = _jobs().get_job(job_id)
        if not job:
            raise RpcError("Job not found", condition="not_found")
        foreign = _live_executions(store_home, [job_id], strict=True).get(job_id)
        if foreign is not None:
            return {"job_id": job_id, "status": "already_running", "elapsed": _elapsed(foreign)}
        with _RUNNING_LOCK:
            started = _RUNNING.get(job_id)
            if started is not None:
                return {"job_id": job_id, "status": "already_running", "elapsed": round(time.time() - started, 1)}
            _RUNNING[job_id] = time.time()
        try:
            claimed = _claim_fire(store_home, job)
        except BaseException:
            with _RUNNING_LOCK:
                _RUNNING.pop(job_id, None)
            raise
        if claimed is False:
            with _RUNNING_LOCK:
                _RUNNING.pop(job_id, None)
            return {"job_id": job_id, "status": "already_running", "elapsed": 0.0}
        job = claimed
        owner = str((claimed.get("fire_claim") or {}).get("by") or "") or None
        ctx.emit("started", {"job_id": job_id})
        return run_tracked(job, store_home, execution_home, ctx, owner)

    @registry.method("cron.status", requires_agent=False)
    def status(ctx: CallContext, params: dict) -> dict:
        now = time.time()
        with _RUNNING_LOCK:
            running = {jid: round(now - t, 1) for jid, t in _RUNNING.items()}
        job_id = str(params.get("job_id") or "").strip()
        if job_id:
            return {"job_id": job_id, "running": job_id in running, "elapsed": running.get(job_id, 0.0)}
        return {"running": running}

    @registry.method("cron.history")
    def history(ctx: CallContext, params: dict) -> dict:
        job_id = _job_id(params)
        offset = max(0, int(params.get("offset") or 0))
        limit = max(1, min(500, int(params.get("limit") or 50)))
        with _store(profile_home_param(params)):
            out_dir = _jobs().get_cron_output_dir() / job_id
        total, newest = _newest_runs(out_dir, offset + limit)
        runs = []
        for name, st in newest[offset:]:
            try:
                runs.append({"filename": name, "size": st.st_size, "modified": st.st_mtime, "usage": _run_head_usage(out_dir / name)})
            except OSError:
                continue
        return {"job_id": job_id, "runs": runs, "total": total, "offset": offset}

    @registry.method("cron.run_detail")
    def run_detail(ctx: CallContext, params: dict) -> dict:
        job_id = _job_id(params)
        filename = str(params.get("filename") or "")
        if not filename:
            raise InvalidParams("filename required")
        with _store(profile_home_param(params)):
            cron_out = _jobs().get_cron_output_dir()
        path = (cron_out / job_id / filename).resolve()
        if not path.is_relative_to(cron_out.resolve()):
            raise InvalidParams("invalid filename")
        if not path.exists():
            raise RpcError("run not found", condition="not_found")
        content = path.read_text(encoding="utf-8", errors="replace")
        return {"job_id": job_id, "filename": filename, "content": content, "snippet": _snippet(content), "usage": _usage_metadata(content)}

    @registry.method("cron.output")
    def output(ctx: CallContext, params: dict) -> dict:
        job_id = _job_id(params)
        try:
            limit = max(1, min(500, int(params.get("limit") or 5)))
        except (TypeError, ValueError):
            limit = 5
        with _store(profile_home_param(params)):
            out_dir = _jobs().get_cron_output_dir() / job_id
        outputs = []
        for name, _ in _newest_runs(out_dir, limit)[1]:
            try:
                outputs.append({"filename": name, "content": _content_window((out_dir / name).read_text(encoding="utf-8", errors="replace"))})
            except OSError:
                continue
        return {"job_id": job_id, "outputs": outputs}

    @registry.method("cron.delivery_options", requires_agent=False)
    def delivery_options(ctx: CallContext, params: dict) -> dict:
        platforms = [{"value": "local", "label": "Local (save output only)"}, {"value": "origin", "label": "Origin (reply to creator)"}]
        try:
            module = importlib.import_module("cron.scheduler_delivery")
        except Exception:  # noqa: BLE001 - without an importable Agent only the local choices exist
            return {"platforms": platforms, "room_delivery_supported": False}
        with scoped_home(profile_home_param(params)):
            known = {*module._KNOWN_DELIVERY_PLATFORMS, *module._iter_home_target_platforms()}
            # Older Agents only expose the list above. Newer Agents can also resolve a bare plugin
            # destination from the owning profile's configured home, even without a cron env var.
            if resolve := getattr(module, "resolve_cron_destination", None):
                platform_registry = importlib.import_module("gateway.platform_registry").platform_registry
                for name in {entry.name for entry in platform_registry.plugin_entries()} - known:
                    target, error = resolve({}, name)  # Dry run without a job origin to fall back to.
                    if error is None and target and target.get("platform") == name and target.get("chat_id"):
                        known.add(name)
            labels = _platform_labels(known)
        if inbox := _inbox_module():
            platforms.append({"value": inbox.INBOX_PLATFORM, "label": "Hermes Inbox"})
        platforms.extend({"value": name, "label": labels.get(name) or name.capitalize()} for name in sorted(known))
        return {"platforms": platforms, "room_delivery_supported": True}
