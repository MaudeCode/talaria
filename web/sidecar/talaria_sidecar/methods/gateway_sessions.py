"""Authenticated observations, fenced controls and diagnostic creation through an existing native owner.

Never ensure/start a gateway, build an Agent, or write its transcript locally.
Each call owns its connection and subscription; cancellation only detaches it.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, suppress
from functools import lru_cache
import json
from pathlib import Path
import re
import sqlite3
import time

from ..errors import InvalidParams
from ..context_detail import prompt_cache_deadline
from ..home import open_state_db_readonly, profile_home_param, scoped_home
from .commands import RELOAD_USAGE, reload_request
from .connectors import snapshot_view

_ACTIONS = {"snapshot", "watch", "transcript", "context_detail", "submit", "receipt", "cancel", "steer", "steer_queued", "replace_queued", "interrupt", "approval", "clarify",
            "clarify_lock", "discard", "mutate", "export", "checkpoint_diff", "terminal_info", "shell_exec", "react",
            "connection_status", "connection_wake", "connection_respond", "connection_retry",
            "work_list", "work_tail", "work_transcript", "work_stop", "work_steer", "launch_background", "launch_btw",
            "command_dispatch", "command_catalog", "handoff_state", "handoff_request", "handoff_fail", "complete_path"}
_SIDE_EVENTS = {"background.complete", "btw.complete"}
# TAL-1338: a review's summary (a ``/refine`` or a turn's own review) belongs to the session, not to a turn.
_REVIEW_EVENT = "review.summary"
# Pre-execution refusals the owner returns before running any command, handoff, or side launch.
_PRE_EXEC_REFUSALS = {"permission_denied", "profile_mismatch", "not_found", "runtime_draining", "runtime_retired"}
# The owner's own refusals of a command it never ran; any other failure after the dispatch was sent leaves its outcome unknown.
_COMMAND_REFUSALS = _PRE_EXEC_REFUSALS | {"unsupported_command", "command_unavailable", "invalid_params",
                                          "cwd_unavailable", "gateway_restarting", "read_only", "mcp_servers_unavailable"}
_LAUNCH_REFUSALS = _PRE_EXEC_REFUSALS | {"invalid_params"}
_COMMAND_NAME = re.compile(r"[A-Za-z][\w-]{0,63}", re.ASCII)
_COMMAND_OUTPUT_MAX = 64000
_PENDING_STEER_MAX = _COMMAND_OUTPUT_MAX
_CONNECTION_ACTIONS = {action for action in _ACTIONS if action.startswith("connection_")}
_WORK_ACTIONS = {action for action in _ACTIONS if action.startswith("work_")}
_HANDOFF_ACTIONS = {action for action in _ACTIONS if action.startswith("handoff_")}
# TAL-2641: the owner's ``handoff.*`` states; anything else it sends is not one of them.
_HANDOFF_STATES = {"pending", "running", "completed", "failed"}
# The owner's refusal codes Web words itself; any other refusal is ``refused``.
_HANDOFF_REFUSALS = _PRE_EXEC_REFUSALS | {"session_busy", "unknown_execution"}
# What a user's cancel records as the failed handoff's reason, and how long a watcher's reason may be.
_HANDOFF_CANCELLED, _HANDOFF_ERROR_MAX = "cancelled from Talaria", 500
# The owner's own refusals for a row it no longer lists for this session (a cold session, an exited child or process).
_WORK_GONE = {"not_found", "process_not_found"}
_CONNECTION_EVENTS = {"connection.request", "connection.update"}
_OWNER_READ_MAX_BYTES = 4 * 1024 * 1024
_REACTION_EMOJIS = {"👍", "👎", "❤️", "😂", "😮", "🎉"}
# A restart's after-turn wait keeps the owner reachable only to finish its parked turn (the owner's
# RESTART_WAIT_WS_METHODS); new work waits for the next owner.
_RESTART_ACTIONS = {"snapshot", "watch", "receipt", "approval", "clarify", "clarify_lock", "interrupt"}
_CAPABILITIES = {"durable-admission-v1", "event-replay-v1"}
# TAL-2072: the owner serves ``session.transcript``, a stored read that neither resumes nor subscribes. A v0.23.0 owner
# does not, and refuses as ``owner_transcript_unsupported``.
# agent-shim: owner-session-transcript
_TRANSCRIPT = "session-transcript-v1"
# TAL-2817: the actions whose reply shows transcript rows. Every other attach resumes without them (``omit_messages``),
# since a chat's live rows can exceed one native frame. A snapshot read with ``rows: false`` reads fences only.
_ROW_ACTIONS = {"snapshot", "watch", "react"}
# A chat whose rows overflow its resume shows its newest stored rows, at most this many pages of the stored read.
_STORED_PAGES, _STORED_PAGE_ROWS = 8, 500
# A child's transcript as Background Work shows it: its newest rows, one page.
_WORK_TRANSCRIPT_ROWS = 200
_CONTROL_REFUSALS = {"owner_controls_unverified"}
# TAL-1342: the owner lists at most 30 paths plus its directive and profile hints; anything past this is not its listing.
_COMPLETION_MAX_ITEMS, _COMPLETION_MAX_TEXT = 100, 4096
# The owner held state.db past the read budget while committing; the caller may retry.
_STATE_BUSY, _STATE_BUSY_BUDGET = "owner_state_busy", 5.0
# A read refused while the owner commits (its transcript kept changing under the read, or state.db stayed locked).
_TRANSIENT_READS = {"storage_unavailable", _STATE_BUSY}
# Queued on a watch's event queue when its call is cancelled, so the watch ends without polling the flag (TAL-1746).
_WAKE = object()
# An idle watch reads the transcript for another viewer's reaction at most this often; a message or reaction event
# brings the read forward (TAL-1711). A streaming token changes no stored reaction. A watch's `reaction_poll_seconds`
# replaces the interval (TAL-2526).
_RESTART_CHECK_S, _REACTION_POLL_S = 2, 10
_SUPPORT_RECORD = Path(__file__).resolve().parents[2] / "agent_support.json"
# TAL-1344: the owner's ``image.attach_bytes`` stages these kinds, at most ``_IMAGE_LIMIT`` per input
# (``session_ingress_media._ATTACHMENT_LIMIT``). The server sniffs and verifies the bytes before they get here.
_IMAGE_MIMES = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}
_IMAGE_LIMIT = 10
_CREATE_FIELDS = {"request_id", "source", "cwd", "model", "provider", "base_url", "toolsets", "safe_mode", "ignore_user_config"}
# TAL-2729: the label each native connection announces (``client.capabilities``), which the owner stamps on every turn
# that connection submits (``surface_v1.client``). Attribution only: it grants nothing and changes no owner policy.
_CLIENT = {"name": "talaria"}


def _discover(home: Path):
    """The owner of ``home`` through its one transport: the Agent's local discovery, or the profile's opt-in private
    bridge (TAL-1977), whose endpoint then carries that transport to ``_connect``. A bridge that is configured but
    unusable is a refusal, never a fallback to local discovery."""
    from hermes_cli import gateway_runtime
    from .. import gateway_bridge
    try:
        bridge = gateway_bridge.configured(home)
    except gateway_bridge.BridgeRefused as refused:
        return gateway_runtime.GatewayDiscovery("inaccessible", reason_code=str(refused))
    if bridge is None:
        return gateway_runtime.discover_gateway_endpoint(home)
    return gateway_bridge.discover(home, bridge)


def _restart_wait(home: Path) -> bool:
    """Whether the owner has entered a restart's after-turn wait since a watch attached. The owner announces
    it on no socket, and the watch must not send on its own: a socket opened before the wait is cut when it does."""
    from hermes_cli import gateway_runtime
    try:
        found = _discover(home)
    except Exception:  # noqa: BLE001 - a failed probe leaves the watch as it was; every action rediscovers anyway
        return False
    return found.state != "ready" and gateway_runtime.attachable(found)


def _control_refusal(home: Path, sid: str) -> str | None:
    """An admission whose ``cli_turn_v1`` policy is malformed leaves the owner's controls unverified.

    Read the owner's committed admission in a read-only connection; opening SessionDB here
    would run its schema writer alongside the owner. Compression keeps the logical target.
    A lock held while the owner commits is transient: retry within a bounded budget, then
    report the owner busy (retryable) rather than an unverifiable owner (TAL-1671).
    """
    deadline = time.monotonic() + _STATE_BUSY_BUDGET
    while True:
        try:
            with open_state_db_readonly(home / "state.db", timeout=min(.5, _STATE_BUSY_BUDGET)) as db:
                payloads = [raw for (raw,) in db.execute("""SELECT payload_json FROM session_admissions
                    WHERE target_session_id=? AND status IN ('queued', 'started')""", (sid,))]
            break
        except sqlite3.OperationalError as exc:
            if exc.sqlite_errorcode & 0xFF not in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}:
                return "owner_controls_unverified"
            if time.monotonic() >= deadline:
                return _STATE_BUSY
            time.sleep(.05)
        except (sqlite3.Error, OSError):
            return "owner_controls_unverified"
    try:
        for raw in payloads:
            policy = json.loads(raw).get("cli_turn_v1", {})
            if not isinstance(policy, dict):
                return "owner_controls_unverified"
            if "clarify_batch" in policy and not isinstance(policy["clarify_batch"], bool):
                return "owner_controls_unverified"
    except (ValueError, TypeError, AttributeError):
        return "owner_controls_unverified"
    return None


def _todo_state(value: object) -> dict | None:
    if not isinstance(value, dict) or not isinstance(value.get("todos"), list):
        return None
    fields = {"id": (str, int, float), "text": (str,), "content": (str,), "title": (str,),
              "status": (str,), "done": (bool,), "completed": (bool,)}
    revision = value.get("revision", 0)
    if type(revision) is not int or revision < 0:
        return None
    return {"todos": [{k: v for k, v in item.items() if k in fields and type(v) in fields[k]}
                      for item in value["todos"] if isinstance(item, dict)], "revision": revision}


def _connection(value: object) -> dict | None:
    """A canonical owner's open operation, through the same allowlist as a direct one. A resume hands the raw request
    payload, so an env default or anything else outside it never reaches the server in a snapshot or an event."""
    if not isinstance(value, dict) or not isinstance(value.get("op_id"), str) or not isinstance(value.get("targets"), list):
        return None
    try:
        return snapshot_view(value, owner="session", tool_call_id=value.get("tool_call_id") if isinstance(value.get("tool_call_id"), str) else None)
    except (KeyError, TypeError, AttributeError):
        return None


_INFO_KEYS = frozenset({
    "title", "model", "cwd", "source", "provider", "config_warning",
    "reasoning_effort", "reasoning_effort_wire", "terminal_backend", "approval_mode",
})
_SESSION_INFO_STATE_KEYS = frozenset({
    "stored_session_id", "pending", "authority_epoch", "queue_held",
    "running", "execution_generation", "revision",
})


def _event(value: dict) -> dict:
    if value.get("type") == _REVIEW_EVENT:
        payload = value.get("payload")
        text = payload.get("text") if isinstance(payload, dict) else None
        return {**value, "payload": {"text": _utf16(text, _COMMAND_OUTPUT_MAX) if isinstance(text, str) else ""}}
    if value.get("type") in _SIDE_EVENTS:
        payload = value.get("payload")
        if not isinstance(payload, dict):
            return {**value, "payload": {}}
        return {**value, "payload": {"task_id": payload.get("task_id"),
                                    "text": payload["text"][:64000] if isinstance(payload.get("text"), str) else None}}
    if value.get("type") == "todo.updated":
        return {**value, "payload": _todo_state(value.get("payload")) or {}}
    if value.get("type") in _CONNECTION_EVENTS:
        return {**value, "payload": _connection(value.get("payload")) or {}}
    if value.get("type") == "session.info":
        payload = value.get("payload")
        if not isinstance(payload, dict):
            return {**value, "payload": {}}
        return {**value, "payload": {k: v for k, v in payload.items() if k in _INFO_KEYS or k in _SESSION_INFO_STATE_KEYS}}
    return value


def _rows(messages) -> list[dict]:
    """Display rows through a closed allowlist. Raw conversation rows contain private principal/admission metadata; the
    client needs display rows, not those bindings. A stored read's compaction handoff (``row_kind: 'compaction'``) keeps
    only its summary and identity."""
    # A stored read's rows are the owner's display projection: ``text``, and a tool row's ``context`` preview and ``args``.
    message_keys = {"role", "content", "tool_calls", "tool_call_id", "name", "timestamp", "message_id", "row_id",
                    "reasoning", "reasoning_content", "display_kind", "finish_reason", "row_kind", "text", "context", "args"}
    rows = []
    for row in messages if isinstance(messages, list) else []:
        if not isinstance(row, dict):
            continue
        if row.get("row_kind") == "compaction":
            rows.append({k: row[k] for k in ("row_kind", "text", "compacted_messages", "row_id", "timestamp") if k in row})
            continue
        metadata = row.get("display_metadata")
        # TAL-825: a micro-compaction's join of adjacent user turns is model context; the archived originals display.
        if isinstance(metadata, dict) and metadata.get("model_only") is True:
            continue
        # TAL-3596: the id its sender submitted it under, by which that client finds its message.
        submission = metadata.get("submission_id") if isinstance(metadata, dict) else None
        reactions = metadata.get("reactions", []) if isinstance(metadata, dict) else []
        rows.append({**{k: v for k, v in row.items() if k in message_keys}, **({"request_id": submission} if isinstance(submission, str) and submission else {}), "reactions": [
            {"author": reaction["author"], "emoji": reaction["emoji"]} for reaction in reactions
            if isinstance(reaction, dict) and reaction.get("author") in ("user", "agent")
            and isinstance(reaction.get("emoji"), str) and reaction["emoji"] in _REACTION_EMOJIS] if isinstance(reactions, list) else []})
    return rows


def _transcript_page(value) -> dict | None:
    """One ``session.transcript`` page; None when the reply is not one."""
    if (not isinstance(value, dict) or not isinstance(value.get("rows"), list) or type(value.get("reset")) is not bool
            or not (value.get("next_cursor") is None or isinstance(value["next_cursor"], str))):
        return None
    return {"rows": _rows(value["rows"]), "next_cursor": value["next_cursor"], "reset": value["reset"]}


def _snapshot(value: dict) -> dict:
    # The client needs display rows, not the inventory's system prompt and credential hint.
    usage = value["info"].get("usage")
    deadline = prompt_cache_deadline(usage.get("cache_warm_until")) if isinstance(usage, dict) else None
    return {**value, "messages": _rows(value["messages"]), "info": {k: v for k, v in value["info"].items() if k in _INFO_KEYS},
            **({"prompt_cache_warm_until": deadline} if deadline is not None else {}),
            **({"todo_state": _todo_state(value["todo_state"])} if "todo_state" in value else {}),
            **({"pending_connection": _connection(value["pending_connection"])} if "pending_connection" in value else {})}


def _wake_on_cancel(ctx, events: asyncio.Queue) -> None:
    """Queue ``_WAKE`` on the running loop when ``ctx`` is cancelled. A full queue already wakes the watch, and a loop
    that closed with the call has nothing to wake."""
    loop = asyncio.get_running_loop()

    def nudge() -> None:
        with suppress(asyncio.QueueFull):
            events.put_nowait(_WAKE)

    def waker() -> None:
        with suppress(RuntimeError):
            loop.call_soon_threadsafe(nudge)

    add_waker = getattr(getattr(ctx, "cancel_event", None), "add_waker", None)
    if callable(add_waker):
        add_waker(waker)


def _utf16(text: str, limit: int) -> str:
    """``text`` cut to ``limit`` UTF-16 code units, the unit the contract bounds; a split surrogate pair is dropped."""
    return text if len(text) <= limit // 2 else text.encode("utf-16-le")[:limit * 2].decode("utf-16-le", "ignore")


def _quick_commands(catalog) -> list[dict]:
    """The owner catalog's registered quick commands (its ``User commands`` rows), closed to a name and description."""
    categories = catalog.get("categories") if isinstance(catalog, dict) else None
    rows = []
    for category in categories if isinstance(categories, list) else []:
        if not isinstance(category, dict) or category.get("name") != "User commands" or not isinstance(category.get("pairs"), list):
            continue
        for pair in category["pairs"]:
            if (isinstance(pair, list) and len(pair) == 2 and all(isinstance(v, str) for v in pair)
                    and pair[0].startswith("/") and _COMMAND_NAME.fullmatch(pair[0][1:])):
                rows.append({"name": pair[0][1:], "description": _utf16(pair[1], 200)})
    return rows[:200]


def _command_result(value) -> dict | None:
    """``command.dispatch``'s reply as Talaria shows it: an ``exec`` reply's text, or a turn the client would send,
    which Talaria never submits for a command. None for a reply outside the owner's contract."""
    if not isinstance(value, dict):
        return None
    if value.get("type") == "exec" and isinstance(value.get("output"), str):
        return {"kind": "output", "output": _utf16(value["output"], _COMMAND_OUTPUT_MAX)}
    if value.get("type") in {"send", "skill"}:
        return {"kind": "prompt"}
    return None


def _admission_receipt(value):
    """Project an owner's ``prompt.receipt`` reply without forwarding raw ``result`` or ``usage`` dicts.

    Hermes Agent v1.0.1+ returns an unabsorbed ``/steer`` on terminal receipts under ``result.pending_steer``
    when ``include_result=True``; project a redacted, bounded string onto the receipt and omit it cleanly on
    older owners or non-terminal receipts.
    """
    if not isinstance(value, dict):
        return value
    projected = {k: v for k, v in value.items() if k not in {"result", "usage", "pending_steer"}}
    if value.get("status") == "terminal":
        raw_result = value.get("result")
        raw_steer = raw_result.get("pending_steer") if isinstance(raw_result, dict) else None
        if isinstance(raw_steer, str) and raw_steer.strip():
            from ..redaction import redact_key_shapes
            steer = _utf16(redact_key_shapes(raw_steer), _PENDING_STEER_MAX)
            if steer.strip():
                projected["pending_steer"] = steer
    return projected


def _rpc_missing(exc) -> bool:
    """The owner has no such method: it ran nothing."""
    return getattr(exc, "code", None) == -32601 or str(exc) in {"unknown_method", "method_not_found"}


_NO_RPC = object()


async def _reload(client, sid: str, mode: str, now: bool):
    """TAL-2820: a chat's /reload mcp|skills on its owner's own reload RPC, which v0.23.6's ``command.dispatch`` no longer
    runs for a chat. An MCP reload asks first, as the owner does, until the user types ``now``. The reply as
    ``command.dispatch`` would give it."""
    if mode == "skills":
        value = await client.rpc("skills.reload", session_id=sid, _timeout=115)
        return {"type": "exec", "output": value.get("output")} if isinstance(value, dict) else value
    value = await client.rpc("reload.mcp", session_id=sid, **({"confirm": True} if now else {}), _timeout=115)
    if isinstance(value, dict) and value.get("status") == "confirm_required" and isinstance(value.get("message"), str):
        return {"type": "exec", "output": f"{value['message']}\nSend /reload mcp now to reload."}
    return {"type": "exec", "output": value.get("message")} if isinstance(value, dict) and value.get("status") == "reloaded" else value


def _reply_surface(client) -> dict:
    """TAL-3237: a CLI- or TUI-launched chat answers this turn in Talaria's format (Markdown, ``MEDIA:`` files).
    Only an owner whose ``gateway.ready`` advertised ``reply_surface`` (v1.0.5+) accepts the field; older ones reject it."""
    return {"surface": "desktop"} if getattr(client, "reply_surface_supported", False) is True else {}


def _refused(state: str, reason: str) -> dict:
    return {"state": state, "reason": reason, "snapshot": None, "receipt": None}


@asynccontextmanager
async def _native_client(home: Path, endpoint, subject: str | None):
    from hermes_constants import get_hermes_home
    from hermes_cli.gateway_client import GatewayClientError, connect_gateway

    # The supplied endpoint selects the native client's attach-only branch. The home
    # override is mandatory so its bootstrap ticket cannot fall back to the launch profile.
    if Path(get_hermes_home()).resolve() != home:
        raise GatewayClientError("profile_mismatch")
    if getattr(endpoint, "bridge", None) is not None:
        from .. import gateway_bridge
        # The helper mints its own socket identity's ticket; a principal named by this side would be taken on trust.
        if subject is not None:
            raise GatewayClientError("bridge_subject_unsupported")
        async with gateway_bridge.attach(home, endpoint) as client:
            yield client
        return
    async with connect_gateway(endpoint, **({"subject": subject} if subject is not None else {})) as client:
        yield client


@asynccontextmanager
async def _connect(home: Path, endpoint, *, subject: str | None = None):
    async with _native_client(home, endpoint, subject) as client:
        websocket = client.websocket
        # GatewayClient queues server requests as events. Drain continuously, including
        # during an RPC, so unsupported sudo/secure inputs never wait for a Web renderer.
        # Every other request but clarify is declined with -32601, as the CLI does: v1.0.3
        # settles a broadcast, or asks the next viewer, only once this viewer declines (TAL-3180).
        events = asyncio.Queue(maxsize=4096)

        async def drain():
            while True:
                frame = await client.events.get()
                if (isinstance(frame, dict) and "id" in frame and isinstance(frame.get("method"), str)
                        and frame["method"] != "clarify"):
                    reply = ({"result": {"value": ""}} if frame["method"] in {"sudo", "secret"}
                             else {"error": {"code": -32601, "message": "method not found"}})
                    await websocket.send(json.dumps({"jsonrpc": "2.0", "id": frame["id"], **reply}))
                else:
                    await events.put(frame)

        reader = asyncio.create_task(drain())
        try:
            # Once per connection, as the owner's own clients do. An owner older than the label refuses just this call.
            with suppress(Exception):
                await client.rpc("client.capabilities", client=_CLIENT)
            yield client, events
        finally:
            reader.cancel()
            with suppress(asyncio.CancelledError):
                await reader


def _served(home: Path, endpoint, *, allow_verified: bool = False) -> bool:
    if not endpoint.control_home or Path(endpoint.control_home).resolve() == home:
        return False
    if not allow_verified:
        return True
    return not _verified_contract(endpoint, "served-local-policy-v1")


@lru_cache(maxsize=1)
def _support_record(stamp: tuple) -> dict:
    """The support record, parsed once per file version: a watch checks it on every reaction read."""
    return json.loads(_SUPPORT_RECORD.read_text())


def _verified_contract(endpoint, name: str) -> bool:
    # The private control socket reports the owner's boot revision, not the sidecar's
    # checkout or a version label. The authenticated describe must still match below.
    try:
        stat = _SUPPORT_RECORD.stat()
        record = _support_record((stat.st_mtime_ns, stat.st_size))
        revisions = record["nativeContracts"][name]
        return (isinstance(revisions, list)
                and all(isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha) for sha in revisions)
                and getattr(endpoint, "code_sha", None) in revisions)
    except (OSError, ValueError, KeyError, TypeError):
        return False


def _owner_refusal(described: dict, endpoint) -> dict | None:
    if (not isinstance(described, dict)
            or described.get("instance_id") != endpoint.instance_id
            or described.get("profile_id") != endpoint.profile_id
            or type(described.get("authority_epoch")) is not int
            or described.get("authority_epoch") != endpoint.authority_epoch
            or not isinstance(described.get("capabilities"), list)
            or not all(isinstance(capability, str) for capability in described["capabilities"])
            or not _CAPABILITIES.issubset(described.get("capabilities", []))):
        return _refused("incompatible", "owner_capabilities")
    return None


def _checkpoint_read(value, *, no_baseline=False):
    comparison = {"provenance": "native_owner", "baseline": "earliest_retained_project_checkpoint",
                  "available": False, "reason": None, "truncated": False}
    result = {"diff": "", "stat": "", "comparison": comparison}
    reason = None
    if not isinstance(value, dict) or type(value.get("enabled")) is not bool:
        reason = "invalid_payload"
    elif not value["enabled"]:
        reason = "checkpoints_disabled"
    elif value.get("success") is not True:
        reason = "checkpoint_unavailable"
    elif (not isinstance(value.get("diff"), str) or not isinstance(value.get("stat"), str)
          or type(value.get("diff_lines")) is not int or value["diff_lines"] < 0
          or type(value.get("empty")) is not bool):
        reason = "invalid_payload"
    elif sum(len(json.dumps(value[key], ensure_ascii=False).encode("utf-8", "surrogatepass")) - 2
             for key in ("stat", "diff")) > _OWNER_READ_MAX_BYTES:
        reason = "payload_too_large"
    elif no_baseline:
        reason = "no_baseline"
    else:
        result.update(diff=value["diff"], stat=value["stat"])
        comparison.update(available=True, truncated=value["diff_lines"] > len(value["diff"].splitlines()))
    comparison["reason"] = reason
    return result


async def _connection_action(client, params: dict, described: dict) -> dict:
    """One closed verb on the exact owner's operation; ``owner`` and every other wire field are composed here, never taken
    from a caller. No resume or subscription: the owner looks the operation up by this session's route and starts nothing."""
    if described["authority_epoch"] != params["authority_epoch"]:
        return _refused("refused", "owner_changed")
    owner = {"type": "session", "session_id": params["session_id"]}
    action = params["action"]
    result = {"state": "attached", "reason": None, "snapshot": None, "receipt": None}
    if action == "connection_retry":
        # The owner's retry takes no operation id and acts on whichever operation is open now. Read the requested one on
        # this connection first, and refuse an answer for another: a replacement in that one round trip is the only gap left.
        await client.rpc("connectors.operation.status", owner=owner, op_id=params["op_id"])
        value = await client.rpc("connectors.connect", owner=owner, connectors=[params["connector"]], reconnect=True)
        if value.get("op_id") != params["op_id"]:
            return _refused("refused", "UNKNOWN_OPERATION")
    elif action == "connection_respond":
        answered = await client.rpc("connection.respond", owner=owner, op_id=params["op_id"], result=params["connection_answer"])
        return {**result, "connection_settled": answered.get("settled") is True}
    elif action == "connection_wake":
        await client.rpc("connectors.operation.wake", owner=owner, op_id=params["op_id"])
        return result
    else:
        value = await client.rpc("connectors.operation.status", owner=owner, op_id=params["op_id"])
    view = _connection(value)
    return {**result, "connection": view} if view else _refused("refused", "owner_connection_invalid")


def _number(value) -> float | None:
    return value if type(value) in (int, float) else None


def _work(described: dict, processes, subagents, tails) -> dict:
    """The owner's rosters through a closed allowlist. A subagent is resident when its owner serves its tail: control and
    tail stay pinned to the parent that dispatched it, while a rebuilt parent's children are listed read-only."""
    rows = []
    for row in processes if isinstance(processes, list) else []:
        if isinstance(row, dict) and isinstance(row.get("session_id"), str) and row["session_id"]:
            rows.append({"process_id": row["session_id"], "command": str(row.get("command") or ""), "running": row.get("status") == "running",
                         "exit_code": row["exit_code"] if type(row.get("exit_code")) is int else None,
                         "started_at": _number(row.get("started_epoch")), "exited_at": _number(row.get("exited_at")) or None,
                         "completion_reason": row["completion_reason"] if isinstance(row.get("completion_reason"), str) else None,
                         "output_tail": row["output_tail"] if isinstance(row.get("output_tail"), str) else ""})
    children = []
    for row, tail in zip(subagents, tails):
        children.append({"subagent_id": row["subagent_id"], "goal": str(row.get("goal") or ""), "status": str(row.get("status") or ""),
                         "started_at": _number(row.get("started_at")), "accepting_steer": row.get("accepting_steer") is True,
                         "resident": isinstance(tail, dict) and tail.get("available") is True})
    return {"authority_epoch": described["authority_epoch"], "processes": rows, "subagents": children}


async def _work_action(client, params: dict, described: dict) -> dict:
    """TAL-1336: one session's processes and subagents on its owner, through the owner's session-scoped verbs only. Never a
    resume (an ancillary read adopts nothing), the session-wide ``process.stop`` or the owner-wide ``delegation.pause``."""
    from hermes_cli.gateway_client import GatewayRPCError
    action, sid = params["action"], params["session_id"]
    result = {"state": "attached", "reason": None, "snapshot": None, "receipt": None}
    if action != "work_list" and described["authority_epoch"] != params["authority_epoch"]:
        return _refused("refused", "owner_changed")
    async def read(method, **fields):
        """One roster read. A row the owner no longer holds is absent from it, never proof the rest is gone."""
        try:
            return await client.rpc(method, session_id=sid, **fields) or {}
        except GatewayRPCError as exc:
            if str(exc) not in _WORK_GONE:
                raise
            return {}

    try:
        if action == "work_list":
            processes = (await read("process.list")).get("processes")
            listed = (await read("subagent.list")).get("subagents")
            subagents = [row for row in listed if isinstance(row, dict) and isinstance(row.get("subagent_id"), str) and row["subagent_id"]] \
                if isinstance(listed, list) else []
            tails = [await read("subagent.tail", subagent_id=row["subagent_id"]) for row in subagents]
            work = _work(described, processes, subagents, tails)
            return {**result, "work": {**work, "transcripts": True} if _TRANSCRIPT in described["capabilities"] else work}
        native = params["work_id"]
        if action == "work_transcript":
            # TAL-2072: the child's stored transcript, running or finished, read under its parent's authority.
            if _TRANSCRIPT not in described["capabilities"]:
                return _refused("incompatible", "owner_transcript_unsupported")
            value = await client.rpc("session.transcript", session_id=sid, subagent_id=native, order="latest", limit=_WORK_TRANSCRIPT_ROWS)
            page = _transcript_page(value)
            if page is None or type(value.get("available")) is not bool:
                return _refused("refused", "owner_work_invalid")
            return {**result, "work_transcript": {"available": value["available"], "running": value.get("running") is True,
                                                  "rows": page["rows"] if value["available"] else []}}
        if action == "work_tail":
            value = await client.rpc("subagent.tail", session_id=sid, subagent_id=native)
            if not isinstance(value, dict) or not isinstance(value.get("text"), str):
                return _refused("refused", "owner_work_invalid")
            return {**result, "work_tail": {"available": value.get("available") is True, "text": value["text"], "truncated": value.get("truncated") is True}}
        if action == "work_steer":
            value = await client.rpc("subagent.steer", session_id=sid, subagent_id=native, text=params["text"])
            return {**result, "work_outcome": "queued" if isinstance(value, dict) and value.get("status") == "queued" else "rejected"}
        if params["work_kind"] == "subagent":
            value = await client.rpc("subagent.interrupt", session_id=sid, subagent_id=native)
            return {**result, "work_outcome": "stopped" if isinstance(value, dict) and value.get("found") is True else "not_found"}
        # One row: the owner kills only a process ``process.list`` shows for this session.
        value = await client.rpc("process.kill", session_id=sid, process_id=native)
        status = value.get("status") if isinstance(value, dict) else None
        if status in {"killed", "already_exited", "not_found"}:
            return {**result, "work_outcome": {"killed": "stopped", "already_exited": "not_running"}.get(status, "not_found")}
        return _refused("refused", "owner_work_stop_failed")
    except GatewayRPCError as exc:
        if str(exc) not in _WORK_GONE:
            raise
        if action == "work_tail":
            return {**result, "work_tail": {"available": False, "text": "", "truncated": False}}
        if action == "work_transcript":
            return {**result, "work_transcript": {"available": False, "running": False, "rows": []}}
        return {**result, "work_outcome": "not_found"}


async def _complete_path(client, params: dict) -> dict:
    """TAL-1342: the owner's ``complete.path`` for one word, rooted in the session's frozen workspace. Only the session and
    the word go out: the owner ignores a client cwd, and none is sent. No resume: a cold session reads as not found."""
    from hermes_cli.gateway_client import GatewayRPCError
    try:
        value = await client.rpc("complete.path", session_id=params["session_id"], word=params["word"])
    except GatewayRPCError as exc:
        if str(exc) in _WORK_GONE:
            return _refused("refused", "not_found")
        raise
    items = value.get("items") if isinstance(value, dict) else None
    if (not isinstance(items, list) or len(items) > _COMPLETION_MAX_ITEMS
            or not all(isinstance(item, dict) and all(isinstance(item.get(key), str) and len(item[key]) <= _COMPLETION_MAX_TEXT
                                                       for key in ("text", "display", "meta")) for item in items)):
        return _refused("refused", "owner_completion_invalid")
    return {"state": "attached", "reason": None, "snapshot": None, "receipt": None,
            "completion": {"items": [{key: item[key] for key in ("text", "display", "meta")} for item in items]}}


def _handoff_destinations() -> list[dict]:
    """TAL-2641: the home channels the bound profile's owner would hand a session to, by the Agent's own rule
    (``resolve_handoff_home``), so the user sees where it goes before asking. Only the platform and the channel's display
    name leave; never a chat id or a credential. Runs under the caller's profile binding."""
    try:
        from gateway.config import load_gateway_config
        from gateway.handoff_target import resolve_handoff_home
        platforms = load_gateway_config().platforms
    except Exception:  # noqa: BLE001 - an unreadable gateway config offers no destination
        return []
    rows = []
    for platform, config in platforms.items():
        if not getattr(getattr(config, "home_channel", None), "chat_id", None):
            continue
        try:
            channel = resolve_handoff_home(platform.value)
        except Exception:  # noqa: BLE001 - the owner would refuse this platform too
            continue
        name = channel.name if isinstance(channel.name, str) and channel.name.strip() else platform.value
        rows.append({"platform": platform.value, "home_name": name.strip()[:120]})
    return sorted(rows, key=lambda row: row["platform"])


def _handoff_refusal(exc) -> str:
    """The owner's refusal as a closed code. Its wire message is human text and never leaves; ``data`` names the reason."""
    data = getattr(exc, "data", None)
    data = data if isinstance(data, dict) else {}
    reason = data.get("reason") or str(exc)
    if reason == "session_busy" and data.get("field") == "handoff":
        return "handoff_in_flight"
    if reason == "invalid_params" and data.get("field") == "platform":
        return "destination_unavailable"
    return reason if reason in _HANDOFF_REFUSALS else "refused"


async def _handoff_action(client, params: dict, sid: str) -> dict:
    """TAL-2641: one ``handoff.*`` verb on the session's owner, then its state read back. The owner authorizes each verb
    and fences durable work in its own transaction; the gateway's watcher claims and moves the route. A request or cancel
    whose reply is lost is ``unknown`` and is never sent again: the state read, here or on the caller's next read, says
    what happened. A cancel is the owner's compare-and-swap on ``pending``, so it never fails a claimed handoff."""
    from hermes_cli.gateway_client import GatewayRPCError
    from ..redaction import redact_key_shapes
    action, outcome, refusal, home_name = params["action"], None, None, None
    try:
        if action == "handoff_request":
            reply = await client.rpc("handoff.request", session_id=sid, platform=params["platform"])
            queued = isinstance(reply, dict) and reply.get("queued") is True
            outcome = "queued" if queued else "unknown"
            if queued and isinstance(reply.get("home_name"), str):
                home_name = reply["home_name"].strip()[:120] or None
        elif action == "handoff_fail":
            reply = await client.rpc("handoff.fail", session_id=sid, error=_HANDOFF_CANCELLED)
            outcome = "unknown" if not isinstance(reply, dict) else "cancelled" if reply.get("failed") is True else "not_pending"
    except GatewayRPCError as exc:
        outcome, refusal = "refused", _handoff_refusal(exc)
    except Exception:  # noqa: BLE001 - no native idempotency key: an uncertain reply must never be resent
        outcome = "unknown"
    try:
        record = await client.rpc("handoff.state", session_id=sid)
    except Exception:  # noqa: BLE001 - the state stays unread; the caller reads it again
        record = None
    record = record if isinstance(record, dict) else None
    state = record.get("state") if record else None
    error = record.get("error") if record else None
    platform = record.get("platform") if record else None
    return {"session_id": sid, "destinations": await asyncio.to_thread(_handoff_destinations),
            "state": None if record is None else state if state in _HANDOFF_STATES else "",
            "platform": platform.strip().lower()[:64] or None if isinstance(platform, str) else None,
            "error": redact_key_shapes(error.strip())[:_HANDOFF_ERROR_MAX] or None if isinstance(error, str) else None,
            "outcome": outcome, "refusal": refusal, "home_name": home_name}


class _Oversized(Exception):
    """A rows resume lost its connection before this call sent or showed anything, as a reply past the native frame does."""


async def _stored_rows(client, sid: str) -> list[dict]:
    """TAL-2817: the newest stored rows of a chat whose rows overflow one resume reply, in display order, until they hold
    ``_OWNER_READ_MAX_BYTES``. Each ``session.transcript`` page fits a frame; older rows stay in the paged read."""
    from hermes_cli.gateway_client import GatewayRPCError
    rows, cursor, size = [], None, 0
    for _ in range(_STORED_PAGES):
        page = _transcript_page(await client.rpc("session.transcript", session_id=sid, order="latest", limit=_STORED_PAGE_ROWS,
                                                 **({"cursor": cursor} if cursor else {})))
        if page is None:
            raise GatewayRPCError("owner_transcript_invalid")
        if page["reset"] and cursor is not None:
            rows, size = [], 0  # a compaction moved the cursor's rows: this page is the newest again
        rows, size = page["rows"] + rows, size + len(json.dumps(page["rows"]))
        cursor = page["next_cursor"]
        if not page["rows"] or cursor is None or size >= _OWNER_READ_MAX_BYTES:
            break
    return rows


async def _run(ctx, params: dict, home: Path, discovery) -> dict:
    """One call on the owner. A rows resume whose reply overflows the native frame reads that chat's rows from storage."""
    try:
        return await _attached(ctx, params, home, discovery, stored=False)
    except _Oversized:
        return await _attached(ctx, params, home, discovery, stored=True)


async def _attached(ctx, params: dict, home: Path, discovery, *, stored: bool) -> dict:
    from hermes_cli.gateway_client import GatewayClientError, GatewayRPCError

    endpoint = discovery.endpoint
    if _served(home, endpoint, allow_verified=True):
        return _refused("incompatible", "served_profile_sessions_unavailable")
    if params["action"] in {"terminal_info", "shell_exec"} and not _verified_contract(endpoint, "captured-command-v1"):
        return _refused("incompatible", "owner_shell_unsupported")
    if params["action"] in _HANDOFF_ACTIONS and not _verified_contract(endpoint, "session-handoff-v1"):
        return _refused("incompatible", "owner_handoff_unsupported")
    restarting = discovery.state != "ready"
    if restarting and params["action"] not in _RESTART_ACTIONS:
        return _refused("refused", "gateway_restarting")
    subscription = None
    async with _connect(home, endpoint) as (client, events):
        described = await client.rpc("runtime.describe")
        if refusal := _owner_refusal(described, endpoint):
            return refusal
        sid = params["session_id"]
        rows = params["action"] in _ROW_ACTIONS and params.get("rows", True)

        async def snapshot():
            nonlocal subscription, sid
            if subscription is None and params["action"] != "watch":
                # The owner fires on_session_open on a connection's first resume of a session, unless that connection
                # read the replay first (a reconnect). Only the watch is a viewer opening the chat (TAL-2054).
                # No epoch: the owner answers snapshot_required with no events and records a reconnect.
                with suppress(GatewayRPCError):
                    await client.rpc("session.events.since", session_id=sid)
            try:
                # TAL-2817: every supported owner answers ``omit_messages`` with its fences, plan and count, no rows.
                value = await client.rpc("session.resume", session_id=sid, **({} if rows and not stored else {"omit_messages": True}))
            except GatewayClientError:
                # Only this call's first resume, before any write or frame, is read again from storage.
                if rows and not stored and subscription is None and _TRANSCRIPT in described["capabilities"]:
                    raise _Oversized() from None
                raise
            if rows and stored:
                value = {**{k: v for k, v in value.items() if k != "messages_omitted"},
                         "messages": await _stored_rows(client, value["session_id"]), "stored_rows": True}
            sid = value["session_id"]
            # Native attach reuses this actor's subscription; overflow retires it before
            # a replacement is issued. A resume does not accumulate live subscriptions.
            subscription = value["subscription_id"]
            if reason := await asyncio.to_thread(_control_refusal, home, sid):
                raise GatewayRPCError(reason)
            gauge = None
            public = _snapshot(value)
            if params["action"] in {"snapshot", "watch"}:
                try:
                    stats = await client.rpc("session.stats", session_id=sid)
                    # A gauge read across a turn boundary belongs to neither snapshot.
                    if stats.get("execution_generation", value.get("execution_generation")) == value.get("execution_generation"):
                        gauge = stats.get("plan_gauge")
                        # Messaging owners have no local/TUI inventory on resume. Their authorized stats still own the clock.
                        if "usage" not in value["info"] and (deadline := prompt_cache_deadline(stats.get("prompt_cache_warm_until"))) is not None:
                            public["prompt_cache_warm_until"] = deadline
                except GatewayRPCError:
                    pass  # older owners have no stats capability
            return {**public, "plan_gauge": gauge,
                    "reactions_supported": _verified_contract(endpoint, "message-reactions-v1"),
                    "image_attachments": _verified_contract(endpoint, "image-attach-v1"),
                    **({"transcripts": True} if _TRANSCRIPT in described["capabilities"] else {})}

        receipt = lock = None
        dispatched = False
        try:
            if params["action"] in _CONNECTION_ACTIONS:
                return await _connection_action(client, params, described)
            if params["action"] in _WORK_ACTIONS:
                return await _work_action(client, params, described)
            if params["action"] == "complete_path":
                return await _complete_path(client, params)
            if params["action"] == "checkpoint_diff":
                # The owner resolves the physical target and frozen policy. Never resume or read host files.
                value = await asyncio.wait_for(client.rpc("rollback.session_diff", session_id=sid, _timeout=25), timeout=30)
                read = _checkpoint_read(value)
                if read["comparison"]["available"] and value["empty"] and not value["diff"] and not value["stat"]:
                    listed = await asyncio.wait_for(client.rpc("rollback.list", session_id=sid, _timeout=3), timeout=3)
                    if (not isinstance(listed, dict) or listed.get("enabled") is not True
                            or not isinstance(listed.get("checkpoints"), list)):
                        read = _checkpoint_read(None)
                    elif not listed["checkpoints"]:
                        read = _checkpoint_read(value, no_baseline=True)
                return {"state": "attached", "reason": None, "snapshot": None, "receipt": None, "checkpoint_diff": read}
            if params["action"] == "transcript":
                # TAL-2072: a stored read, never a resume, a replay read or a subscription, so it is never an open.
                if _TRANSCRIPT not in described["capabilities"]:
                    return _refused("incompatible", "owner_transcript_unsupported")
                value = await client.rpc("session.transcript", session_id=sid, order=params["order"], limit=params["limit"],
                                         **({"cursor": params["cursor"]} if params.get("cursor") is not None else {}))
                page = _transcript_page(value)
                return {"state": "attached", "reason": None, "snapshot": None, "receipt": None, "transcript": page} if page \
                    else _refused("refused", "owner_transcript_invalid")
            if params["action"] == "export":
                # No resume/subscription or mutation: the owner selects its current physical target.
                fmt = "md" if params["format"] == "markdown" else params["format"]
                value = await asyncio.wait_for(client.rpc("session.export", session_id=sid,
                    format=fmt, redact=params["redact"], _timeout=25), timeout=30)
                if (not isinstance(value, dict) or value.get("format") != fmt
                        or not isinstance(value.get("filename"), str) or not 0 < len(value["filename"]) <= 255
                        or not isinstance(value.get("content"), str)):
                    return _refused("refused", "owner_export_invalid")
                if len(value["content"]) > _OWNER_READ_MAX_BYTES or len(value["content"].encode("utf-8")) > _OWNER_READ_MAX_BYTES:
                    return _refused("refused", "export_too_large")
                return {"state": "attached", "reason": None, "snapshot": None, "receipt": None,
                        "export": {"format": params["format"], "filename": value["filename"], "content": value["content"]}}
            snap = await snapshot()
            action = params["action"]
            if action in _HANDOFF_ACTIONS:
                # The resume makes the session resident, as the owner's verbs require; the session may be a compression tip.
                return {"state": "attached", "reason": None, "snapshot": None, "receipt": None,
                        "handoff": await _handoff_action(client, params, sid)}
            common = {"session_id": sid}
            if action in {"launch_background", "launch_btw"}:
                launch = {"state": "failed", "task_id": None}
                result = {"state": "attached", "reason": None, "snapshot": snap, "receipt": None, "launch": launch}
                if (sid != params["session_id"] or snap.get("authority_epoch") != params["authority_epoch"]
                        or snap.get("replay_epoch") != params["replay_epoch"]):
                    return result
                try:
                    # No client identity or policy override: the subscribed native owner freezes the route and context.
                    reply = await client.rpc("prompt." + action.removeprefix("launch_"), **common, text=params["text"])
                    task_id = reply.get("task_id") if isinstance(reply, dict) else None
                    launch = {"state": "accepted", "task_id": task_id} if isinstance(task_id, str) and 0 < len(task_id) <= 128 else {"state": "unknown", "task_id": None}
                except GatewayRPCError as exc:
                    reason = str(exc)
                    state = "unsupported" if _rpc_missing(exc) or reason == "unsupported_projection" else (
                        "failed" if reason in _LAUNCH_REFUSALS else "unknown")
                    launch = {"state": state, "task_id": None}
                except Exception:  # noqa: BLE001 - no native idempotency key: an uncertain reply must never be resent
                    launch = {"state": "unknown", "task_id": None}
                return {**result, "launch": launch}
            if action == "command_catalog":
                # The owner lists the session profile's quick commands in that session's workspace scope.
                value = await client.rpc("commands.catalog", **common, _timeout=25)
                return {"state": "attached", "reason": None, "snapshot": None, "receipt": None, "quick_commands": _quick_commands(value)}
            if action == "command_dispatch":
                if (snap.get("session_id") != params["session_id"] or snap.get("authority_epoch") != params["authority_epoch"]
                        or snap.get("replay_epoch") != params["replay_epoch"]):
                    return _refused("refused", "owner_changed")
                # The owner alone resolves the registered command, its access policy, workspace and environment.
                # No policy override, retry identity or second dispatch: an unknown ACK is reported, never resent.
                reload = reload_request(params["name"], params["arg"])
                if reload is not None and not reload[0]:
                    return {"state": "attached", "reason": None, "snapshot": None, "receipt": None,
                            "command_result": {"kind": "output", "output": RELOAD_USAGE}}
                dispatched = True
                value = await _reload(client, sid, *reload) if reload else _NO_RPC
                if value is _NO_RPC:
                    value = await client.rpc("command.dispatch", **common, name=params["name"], arg=params["arg"], _timeout=115)
                result = _command_result(value)
                if result is None:
                    return _refused("unavailable", "command_outcome_unknown")
                return {"state": "attached", "reason": None, "snapshot": None, "receipt": None, "command_result": result}
            if action == "terminal_info":
                return {"state": "attached", "reason": None, "snapshot": snap, "receipt": None}
            if action == "shell_exec":
                if (snap.get("session_id") != params["session_id"] or snap.get("authority_epoch") != params["authority_epoch"]
                        or snap.get("replay_epoch") != params["replay_epoch"]):
                    return _refused("refused", "owner_changed")
                # The native owner alone authorizes the frozen backend/cwd and redacts before bounding.
                # No second observation may discard a received result; no retry after an unknown ACK.
                value = await client.rpc("shell.exec", **common, command=params["command"], _timeout=35)
                if (not isinstance(value, dict) or not isinstance(value.get("stdout"), str)
                        or not isinstance(value.get("stderr"), str) or type(value.get("code")) is not int
                        or len(value["stdout"]) > 4000 or len(value["stderr"]) > 2000):
                    return _refused("refused", "owner_shell_invalid")
                return {"state": "attached", "reason": None, "snapshot": None, "receipt": None, "shell": value}
            if action == "react":
                if not snap["reactions_supported"]:
                    return _refused("refused", "owner_reactions_unsupported")
                if not any(row.get("row_id") == params["row_id"] and row.get("role") in {"user", "assistant"} for row in snap["messages"]):
                    return _refused("refused", "reaction_row_unavailable")
                await client.rpc("message.react", **common, row_id=params["row_id"], emoji=params["emoji"], author="user")
            elif action == "context_detail":
                from ..context_detail import project, unavailable
                # The authorized native read owns lookup and prompt interpretation. No local Agent is built.
                try:
                    payload = await client.rpc("session.context_breakdown", **common)
                    usage = None
                    with suppress(Exception):
                        usage = await client.rpc("session.stats", **common)
                    after = await snapshot()
                    marks = ("session_id", "stored_session_id", "authority_epoch", "replay_epoch", "revision", "execution_generation", "running", "last_sequence")
                    stable = all(snap.get(k) == after.get(k) for k in marks) and snap.get("info") == after.get("info")
                    detail = project(payload, usage=usage, running=after.get("running") is True) if stable else unavailable("changed")
                except Exception:  # unsupported owners and failed reads never authorize a fallback Agent
                    detail = unavailable("unsupported")
                return {"state": "attached", "reason": None, "snapshot": snap, "receipt": None, "context_detail": detail}
            if action == "submit":
                staged, prior = [], None
                if "images" in params:
                    if not snap["image_attachments"]:
                        return _refused("incompatible", "owner_images_unsupported")
                    # The physical tip may differ from the logical id after compression; the owner identity may not.
                    if snap.get("authority_epoch") != params["authority_epoch"]:
                        return _refused("refused", "owner_changed")
                    try:
                        staged = [await _stage_image(client, common, image) for image in params["images"]]
                    except Exception:  # noqa: BLE001 - this attempt submitted nothing; an earlier one may have
                        # A retried identity whose first ACK was lost may already be admitted: answer with that
                        # admission. Only an identity the owner provably never admitted is refused.
                        try:
                            prior = await asyncio.to_thread(_admission_for, home, sid, params["request_id"])
                        except Exception:  # noqa: BLE001 - an unreadable ledger cannot exclude the earlier admission
                            return _refused("unavailable", "owner_connection_lost")
                        if prior is None:
                            return _refused("refused", "owner_image_refused")
                # The caller retains this identity across lost ACKs. An ambiguous error never
                # causes this adapter to generate a replacement or replay started work. A retry
                # stages again; the owner matches it to the admission by identity and image digest.
                receipt = await (client.rpc("prompt.receipt", **common, admission_id=prior) if prior else
                                 client.rpc("prompt.submit", **common, **_reply_surface(client), submission_id=params["request_id"],
                                            text=params["text"], **({"attachments": staged} if staged else {})))
            elif action == "receipt":
                receipt = _admission_receipt(await client.rpc("prompt.receipt", **common, admission_id=params["admission_id"], include_result=True))
            elif action in {"cancel", "discard"}:
                method = "prompt.cancel" if action == "cancel" else "prompt.resolve_unknown"
                receipt = await client.rpc(method, **common, admission_id=params["admission_id"],
                    **({"execution_generation": params["execution_generation"]} if action == "discard" else {}))
            elif action == "steer":
                # Only the running turn this generation names may take it; the owner answers with its verdict.
                receipt = await client.rpc("session.steer", **common, execution_generation=params["execution_generation"], text=params["text"])
            elif action in {"steer_queued", "replace_queued"}:
                receipt = await client.rpc("prompt." + action, **common, admission_id=params["admission_id"],
                    **({"submission_id": params["submission_id"], "text": params["text"], **_reply_surface(client)}
                       if action == "replace_queued" else {}))
            elif action == "interrupt":
                await client.rpc("session.interrupt", **common, execution_generation=params["execution_generation"])
            elif action == "clarify_lock":
                # The lock that answers the last question settles the batch with every locked answer.
                lock = await client.rpc("clarify.lock", request_id=params["request_id"],
                                        question_id=params["question_id"], answer=params["answer"])
            elif action in {"approval", "clarify"}:
                await client.rpc(action + ".respond", **common, prompt_id=params["prompt_id"],
                    execution_generation=params["execution_generation"],
                    **({"choice": params["choice"], **({"include": params["include"]} if params.get("include") else {})}
                       if action == "approval" else {"answer": params["text"]}))
            elif action == "mutate":
                receipt = await client.rpc("session.mutate", **common, request_id=params["request_id"],
                    expected_revision=params["expected_revision"], expected_generation=params["execution_generation"],
                    operation=params["operation"], payload=params["payload"], _timeout=660)
            if action not in {"snapshot", "watch"}:
                snap = await snapshot()
            result = {"state": "attached", "reason": None, "snapshot": snap, "receipt": receipt, "restarting": restarting,
                      **({"lock": lock} if action == "clarify_lock" else {})}
            if action != "watch":
                return result
            # Display negotiation is best effort on older owners. It changes no persisted config.
            if isinstance(params.get("show_reasoning"), bool):
                with suppress(GatewayRPCError, TimeoutError):
                    await client.rpc("config.set", **common, key="show_reasoning",
                                     value="1" if params["show_reasoning"] else "0", _timeout=10)
            ctx.emit("snapshot", {**result, "replaying": True})
            epoch, sequence = snap["replay_epoch"], snap["last_sequence"]
            # Rebuild the active turn's display from retained events, even when its initial
            # tokens predate this viewer. A gap replaces the subscription, never invents replay.
            replay = await client.rpc("session.events.since", **common, replay_epoch=epoch, last_sequence=0)
            if replay.get("snapshot_required"):
                snap = await snapshot()
                ctx.emit("snapshot", {**result, "snapshot": snap, "replay_gap": True, "replaying": True})
                epoch, sequence = snap["replay_epoch"], snap["last_sequence"]
            else:
                for event in replay["events"]:
                    if event.get("session_id") != sid or event.get("replay_epoch") != epoch:
                        continue
                    if (event.get("type") in {"session.updated", "notification.show", "notification.clear", _REVIEW_EVENT, *_CONNECTION_EVENTS, *_SIDE_EVENTS}
                            or event.get("execution_generation") == snap["execution_generation"]
                            or event.get("type") == "session.info" and event.get("payload", {}).get("execution_generation") == snap["execution_generation"]):
                        ctx.emit("event", _event(event))
                sequence = replay["last_sequence"]
            ctx.emit("replay_complete", {})
            _wake_on_cancel(ctx, events)
            checked = polled = asyncio.get_running_loop().time()
            poll = params.get("reaction_poll_seconds", _REACTION_POLL_S)
            stale = False  # a message or reaction event arrived since the last reaction read
            while not ctx.cancelled:
                now = asyncio.get_running_loop().time()
                read = snap.get("reactions_supported") and (stale or now - polled >= poll)
                # A read sends on this socket, so it always follows a fresh probe.
                if not restarting and (read or now - checked >= _RESTART_CHECK_S):
                    checked = now
                    if restarting := await asyncio.to_thread(_restart_wait, home):
                        result["restarting"] = True
                        ctx.emit("restarting", {"restarting": True})
                if not restarting and read:
                    # The owner emits no event for another viewer's reaction. Read through this viewer's existing
                    # subscription, including while tokens keep the event queue busy.
                    polled, stale = now, False
                    try:
                        current = await snapshot()
                    except GatewayRPCError as exc:
                        # A read overlapping the owner's own commit (a turn settling, a deferred pick landing) is
                        # refused for now, not for good: the next message event or poll reads again, and the frames
                        # that follow still reach the viewer (TAL-2398). Any other refusal ends the watch.
                        if str(exc) not in _TRANSIENT_READS:
                            raise
                        continue
                    except GatewayClientError:
                        # The socket closed under this read (an owner restarting when idle exits as its turn ends).
                        # The frames received before the close are still queued, the reader's disconnect behind them:
                        # deliver them and end on that, never drop a turn's completion (TAL-2344).
                        continue
                    if [(r.get("row_id"), r.get("reactions")) for r in current["messages"] if r.get("reactions")] != [(r.get("row_id"), r.get("reactions")) for r in snap["messages"] if r.get("reactions")]:
                        ctx.emit("snapshot", {**result, "snapshot": current, "reaction_only": True})
                    snap = current
                try:
                    frame = await asyncio.wait_for(events.get(), min(1.0, poll))
                except TimeoutError:
                    continue
                if frame is _WAKE:
                    continue
                if isinstance(frame, Exception):
                    raise frame
                if frame.get("method") == "clarify" and "id" in frame:
                    # The owner asks attached viewers only, once; its later request.cancel event settles it.
                    request = frame.get("params", {})
                    if request.get("session_id") == sid:
                        ctx.emit("clarify_batch", {"request_id": frame["id"], "questions": request.get("questions", [])})
                    continue
                if frame.get("method") != "event":
                    continue
                event = frame.get("params", {})
                if event.get("session_id") != sid:
                    continue
                if event.get("type") == "session.info":
                    if reason := await asyncio.to_thread(_control_refusal, home, sid):
                        raise GatewayRPCError(reason)
                if (event.get("type") == "session.replay_gap" or event.get("replay_epoch") != epoch
                        or event.get("seq", sequence + 1) > sequence + 1):
                    current = await snapshot()
                    # A queued frame from an obsolete epoch is not a gap in the current subscription.
                    if (event.get("type") != "session.replay_gap" and event.get("replay_epoch") != epoch
                            and current["replay_epoch"] == epoch):
                        continue
                    snap = current
                    ctx.emit("snapshot", {**result, "snapshot": snap, "replay_gap": True})
                    epoch, sequence = snap["replay_epoch"], snap["last_sequence"]
                    continue
                if event.get("seq", 0) <= sequence:
                    continue
                sequence = event["seq"]
                kind = event.get("type")
                if isinstance(kind, str) and kind.startswith(("message.", "reaction.")) and kind != "message.delta":
                    stale = True
                ctx.emit("event", _event(event))
            return result
        except GatewayRPCError as exc:
            if dispatched and str(exc) not in _COMMAND_REFUSALS:
                return _refused("unavailable", "command_outcome_unknown")
            if params["action"] == "react" and str(exc) not in {"invalid_params", "not_found", "permission_denied", "profile_mismatch"}:
                return _refused("unavailable", "reaction_outcome_unknown")
            if str(exc) == _STATE_BUSY:
                return {**_refused("unavailable", _STATE_BUSY), "receipt": receipt}
            if params["action"] == "export":
                return _refused("refused", "export_too_large" if str(exc) == "export_too_large" else "owner_export_unsupported")
            return {**_refused("incompatible" if str(exc) in _CONTROL_REFUSALS else "refused", str(exc)), "receipt": receipt}
        except _Oversized:
            raise
        except Exception:  # noqa: BLE001 - native transport/contract failures never authorize another writer
            if dispatched:
                return _refused("unavailable", "command_outcome_unknown")
            # A received receipt remains admission proof even if the following observation
            # disconnects. Losing that ACK would invite a new request identity for admitted work.
            return {**_refused("unavailable", "owner_connection_lost"), "receipt": receipt}
        finally:
            if subscription:
                with suppress(Exception):
                    await client.rpc("session.detach", session_id=sid, subscription_id=subscription)


def _admission_for(home: Path, sid: str, request_id: str) -> str | None:
    """The owner's admission already holding this submission identity in its session, read-only. Raises when unreadable."""
    with open_state_db_readonly(home / "state.db", timeout=_STATE_BUSY_BUDGET) as db:
        row = db.execute("SELECT admission_id FROM session_admissions WHERE target_session_id=? AND request_id=?",
                         (sid, request_id)).fetchone()
    return row[0] if row else None


async def _stage_image(client, common: dict, image: dict) -> dict:
    """One verified image staged by the subscribed owner. Its private path goes only into this owner's submit."""
    reply = await client.rpc("image.attach_bytes", **common, content_base64=image["data_base64"], ext=image["ext"])
    if (not isinstance(reply, dict) or not isinstance(reply.get("path"), str) or not reply["path"]
            or reply.get("mime") != _IMAGE_MIMES[image["ext"]]):
        raise ValueError("owner_image_invalid")
    return {"path": reply["path"], "mime": reply["mime"]}


def _valid_images(params: dict) -> bool:
    images = params["images"]
    return (params.get("action") == "submit" and type(params.get("authority_epoch")) is int and params["authority_epoch"] >= 0
            and isinstance(images, list) and 0 < len(images) <= _IMAGE_LIMIT
            and all(isinstance(image, dict) and set(image) == {"data_base64", "ext"} and image["ext"] in _IMAGE_MIMES
                    and isinstance(image["data_base64"], str) and image["data_base64"] for image in images))


def _validate_connection(action: str, params: dict) -> None:
    if (not isinstance(params.get("op_id"), str) or not params["op_id"]
            or type(params.get("authority_epoch")) is not int or params["authority_epoch"] < 0):
        raise InvalidParams("a connection action requires its operation and owner identity")
    if action == "connection_retry" and (not isinstance(params.get("connector"), str) or not params["connector"]):
        raise InvalidParams("connection_retry requires a connector")
    if action == "connection_respond":
        answer = params.get("connection_answer")
        row = answer.get("targets") if isinstance(answer, dict) else None
        # One row's move or Continue, never both. The owner re-validates, and a credential never appears in this message.
        if answer != {"settled_by": "continue"} and not (
                isinstance(row, list) and len(row) == 1 and set(answer) == {"targets"} and isinstance(row[0], dict)
                and set(row[0]) <= {"name", "status", "env"} and isinstance(row[0].get("name"), str) and row[0].get("status") in {"approved", "skipped"}
                and (lambda env: isinstance(env, dict) and all(isinstance(k, str) and isinstance(v, str) for k, v in env.items()))(row[0].get("env", {}))):
            raise InvalidParams("connection_respond requires one row's move or continue")


def session(ctx, params: dict) -> dict:
    home = profile_home_param(params).resolve()
    action = params.get("action", "snapshot")
    sid = params.get("session_id")
    if action not in _ACTIONS or not isinstance(sid, str) or not sid.strip() or sid != sid.strip():
        raise InvalidParams("session_id and supported action are required")
    params = {**params, "action": action}
    if action in {"launch_background", "launch_btw"} and (
            set(params) - {"profile_home", "session_id", "action", "text", "authority_epoch", "replay_epoch"}
            or not isinstance(params.get("text"), str) or not params["text"].strip()
            or type(params.get("authority_epoch")) is not int or params["authority_epoch"] < 0
            or not isinstance(params.get("replay_epoch"), str) or not params["replay_epoch"]):
        raise InvalidParams("side launch requires text and its owner identity, without policy overrides")
    if action == "react" and (set(params) - {"profile_home", "session_id", "action", "row_id", "emoji"}
                              or type(params.get("row_id")) is not int or params["row_id"] <= 0
                              or "emoji" not in params or (params["emoji"] is not None and (not isinstance(params["emoji"], str) or params["emoji"] not in _REACTION_EMOJIS))):
        raise InvalidParams("react requires a visible row and an allowed emoji")
    if "rows" in params and (action != "snapshot" or type(params["rows"]) is not bool):
        raise InvalidParams("rows is a snapshot's choice to read its transcript rows")
    if "reaction_poll_seconds" in params and (action != "watch" or type(params["reaction_poll_seconds"]) not in (int, float)
                                              or not 0 < params["reaction_poll_seconds"] < float("inf")):
        raise InvalidParams("reaction_poll_seconds is a watch's positive poll interval")
    if action == "export" and (params.get("format") not in ("json", "markdown", "html")
                               or not isinstance(params.get("redact"), bool)):
        raise InvalidParams("export requires an allowed format and redaction policy")
    if action == "shell_exec" and (not isinstance(params.get("command"), str)
            or not params["command"].strip() or len(params["command"]) > 8192
            or type(params.get("authority_epoch")) is not int or params["authority_epoch"] < 0
            or not isinstance(params.get("replay_epoch"), str) or not params["replay_epoch"]):
        raise InvalidParams("captured command requires command and owner identity")
    if action == "command_dispatch" and (
            set(params) - {"profile_home", "session_id", "action", "name", "arg", "authority_epoch", "replay_epoch"}
            or not isinstance(params.get("name"), str) or not _COMMAND_NAME.fullmatch(params["name"])
            or not isinstance(params.get("arg"), str) or len(params["arg"]) > 8192
            or type(params.get("authority_epoch")) is not int or params["authority_epoch"] < 0
            or not isinstance(params.get("replay_epoch"), str) or not params["replay_epoch"]):
        raise InvalidParams("a command dispatch requires one registered name, its argument and owner identity, without overrides")
    if action == "command_catalog" and set(params) - {"profile_home", "session_id", "action"}:
        raise InvalidParams("a command catalog read takes no other fields")
    if action == "transcript" and (params.get("order") not in ("oldest", "latest")
                                   or type(params.get("limit")) is not int or not 1 <= params["limit"] <= 500
                                   or not (params.get("cursor") is None or isinstance(params["cursor"], str) and 0 < len(params["cursor"]) <= 1024)):
        raise InvalidParams("transcript requires an order, a limit of 1 to 500 and at most a cursor")
    if "images" in params and not _valid_images(params):
        raise InvalidParams("images go with a submit, its owner identity and at most ten staged image kinds")
    if action in _CONNECTION_ACTIONS:
        _validate_connection(action, params)
    if action == "complete_path" and (set(params) - {"profile_home", "session_id", "action", "word"}
                                      or not isinstance(params.get("word"), str) or not 0 < len(params["word"]) <= 512):
        raise InvalidParams("complete_path takes one word and no root of its own")
    if action in _HANDOFF_ACTIONS and (set(params) - {"profile_home", "session_id", "action", "platform"}
            or (action == "handoff_request") != ("platform" in params)
            or action == "handoff_request" and not (isinstance(params["platform"], str) and re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", params["platform"]))):
        raise InvalidParams("a handoff takes its session and, to request one, a platform name")
    if action in _WORK_ACTIONS - {"work_list"} and (
            params.get("work_kind") not in ({"process", "subagent"} if action == "work_stop" else {"subagent"})
            or not isinstance(params.get("work_id"), str) or not params["work_id"]
            or type(params.get("authority_epoch")) is not int or params["authority_epoch"] < 0
            or action == "work_steer" and (not isinstance(params.get("text"), str) or not params["text"].strip())):
        raise InvalidParams("a work control requires its row, owner identity and, to steer, a message")
    required = {
        "submit": ("request_id", "text"), "receipt": ("admission_id",), "cancel": ("admission_id",),
        "steer": ("execution_generation", "text"), "steer_queued": ("admission_id",), "replace_queued": ("admission_id", "submission_id", "text"),
        "interrupt": ("execution_generation",), "approval": ("execution_generation", "prompt_id", "choice"),
        "clarify": ("execution_generation", "prompt_id", "text"), "clarify_lock": ("request_id", "question_id", "answer"), "discard": ("execution_generation", "admission_id"),
        "mutate": ("request_id", "expected_revision", "execution_generation", "operation", "payload"),
    }.get(action, ())
    if any(key not in params for key in required):
        raise InvalidParams("missing gateway session action fields")
    return _with_owner(home, lambda discovery: _run(ctx, params, home, discovery))


def _with_owner(home: Path, run) -> dict:
    from hermes_cli import gateway_runtime

    with scoped_home(home):
        discovery = _discover(home)
        # A restart's after-turn wait is attachable too, so a parked approval or clarify can still be answered.
        if discovery.endpoint is None or not gateway_runtime.attachable(discovery):
            return _refused("stopped" if discovery.state in {"stopped", "absent"} else "unavailable", discovery.reason_code or discovery.state)
        try:
            return asyncio.run(run(discovery))
        except Exception:  # noqa: BLE001 - native transport/contract failures never authorize another writer
            # Do not expose peer diagnostics, endpoint paths or bootstrap credentials.
            return _refused("unavailable", "owner_connection_lost")


async def _create(params: dict, home: Path, discovery) -> dict:
    """Mint one diagnostic session through the owner, which freezes the bypass in its creation
    policy and runs every turn in a fresh private worker. Talaria never imports the Agent with
    that policy, flips a process global or passes it through the environment."""
    from hermes_cli.gateway_client import GatewayRPCError

    endpoint = discovery.endpoint
    if _served(home, endpoint):
        return _refused("incompatible", "served_profile_sessions_unavailable")
    if discovery.state != "ready":
        return _refused("unavailable", "gateway_restarting")
    async with _connect(home, endpoint) as (client, _):
        described = await client.rpc("runtime.describe")
        if refusal := _owner_refusal(described, endpoint):
            return refusal
        accepted = set((described.get("session_create") or {}).get("parameters", []))
        if "local-cli-create-v1" not in described.get("capabilities", []) or not _CREATE_FIELDS.issubset(accepted):
            return _refused("incompatible", "execution_mode_unavailable")
        if params.get("probe") is True:
            return {"state": "attached", "reason": None, "snapshot": None, "receipt": None}
        fields = {key: params[key] for key in ("cwd", "model", "provider", "base_url", "toolsets") if params.get(key) is not None}
        try:
            # Safe implies config-only; the owner normalizes it too. No credential is sent or receipted.
            created = await client.rpc("session.create", request_id=params["request_id"], source="cli", **fields,
                                       safe_mode=params["execution_mode"] == "safe", ignore_user_config=True)
        except GatewayRPCError as exc:
            return _refused("refused", str(exc))
        with suppress(Exception):
            await client.rpc("session.detach", session_id=created["session_id"], subscription_id=created["subscription_id"])
        return {"state": "attached", "reason": None, "snapshot": _snapshot(created), "receipt": None}


def _text(params: dict, key: str, required: bool = True) -> bool:
    value = params.get(key)
    if value is None:
        return not required
    return isinstance(value, str) and bool(value) and value == value.strip()


def create(params: dict) -> dict:
    """``probe`` answers whether this owner can create diagnostic sessions, without creating one."""
    home = profile_home_param(params).resolve()
    toolsets = params.get("toolsets")
    if params.get("probe") is not True and (
            params.get("execution_mode") not in {"ignore_config", "safe"}
            or not _text(params, "request_id") or len(params["request_id"]) > 128
            or not _text(params, "model") or not _text(params, "cwd") or not Path(params["cwd"]).is_absolute()
            or not _text(params, "provider", False) or not _text(params, "base_url", False)
            or toolsets is not None and (not isinstance(toolsets, list) or not all(isinstance(t, str) and t for t in toolsets))):
        raise InvalidParams("execution_mode, request_id, model and an absolute cwd are required")
    return _with_owner(home, lambda discovery: _create(params, home, discovery))
