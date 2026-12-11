"""``connectors.*``: Nous tool-gateway apps over the Agent's portal client (TAL-818).

The page's reads and writes (catalog, accounts, remove, tools, policy) call ``PortalConnectorClient``; a connect
runs the Agent's account-owned operation (``tools.connectors.account``), and a chat's ``manage_connections`` card
registers its session operation here through ``remember_chat_operation``. Every call runs under the profile's
``scoped_home``; the server composes what the page and card show.
"""

from __future__ import annotations

import contextvars
import hashlib
import json
import logging
import threading
import uuid
from collections import OrderedDict
from pathlib import Path
from types import SimpleNamespace

from ..errors import InvalidParams, RpcError
from ..home import profile_home_param, scoped_home
from ..rpc import CallContext

log = logging.getLogger("talaria_sidecar.connectors")

# Operations the page or a chat card may still read, by (profile home, op_id). The Agent's ``live`` registry drops an
# operation once it settles, so its final state is kept here for the next poll. Only settled operations age out (oldest
# first, past 64): an open one is someone's card, and the Agent bounds those (one per session, settled by its deadline).
_OPS: OrderedDict[tuple[str, str], object] = OrderedDict()
_OPS_CAP = 64
_OPS_LOCK = threading.Lock()


def available() -> bool:
    try:
        from tools.connectors import connectors_available
    except Exception:  # noqa: BLE001 - an Agent without connectors
        return False
    return bool(connectors_available())


def _open(*, creates_guest: bool = False) -> None:
    """Only explicit Connect may provision; every other page action is noncreating."""
    if not available():
        raise RpcError("Connectors are not available.", condition="connectors_unavailable")
    if not creates_guest:
        return
    try:
        from tools.connectors import ensure_guest_identity
    except Exception:  # noqa: BLE001 - an Agent before guest identities
        return
    if failure := ensure_guest_identity():
        raise RpcError(failure, condition="connectors_failed")


def _portal(*, refresh_auth: bool = False):
    from tools.connectors.portal.client import PortalConnectorClient

    # Explicit writes retain native refresh; reads never acquire that authority.
    if refresh_auth:
        return PortalConnectorClient()
    from tools.managed_tool_gateway import peek_nous_access_token

    # The normal token reader may refresh and replace a dead guest. Page reads must never own auth writes.
    def headers(_url):
        token = peek_nous_access_token()
        return {"Authorization": f"Bearer {token}"} if token else {}

    return PortalConnectorClient(header_provider=headers)


def _authenticated(client) -> bool:
    from tools.connectors.gateway.errors import GatewayAuthError

    try:
        client.require_authentication()
    except GatewayAuthError as exc:
        if getattr(exc, "code", None) == "NO_TOKEN":
            return False
        raise
    return True


def _failure(exc: Exception) -> RpcError:
    """The Agent's connector errors as RPC conditions (its desktop RPC's reasons)."""
    from tools.connectors.gateway.errors import GatewayAuthError

    code = getattr(exc, "code", None)
    if isinstance(exc, GatewayAuthError):
        if code in {"no_access", "ORG_ACCESS_DENIED", "forbidden"}:
            return RpcError("This account cannot manage connectors.", condition="connectors_forbidden")
        return RpcError("Sign in to Nous Portal to use connectors.", condition="connectors_sign_in")
    if code == "policy_changed":
        return RpcError("Connector rules changed. Refresh and try again.", condition="policy_conflict")
    if code == "org_required":
        return RpcError("Select an organization to manage connector rules.", condition="connectors_org_required")
    if code in {"forbidden", "no_access"}:
        return RpcError("Connector rules cannot be changed for this account.", condition="connectors_forbidden")
    if code == "invalid_connector_policy" or (code == "HTTP_400" and getattr(exc, "status", None) == 400):
        return RpcError("Connector rule change is invalid.", condition="policy_invalid")
    if code == "connection_not_found":
        return RpcError("Connector account not found.", condition="connection_not_found")
    log.warning("connector request failed: %s", type(exc).__name__)
    return RpcError("Connector request failed.", condition="connectors_failed")


def _slug(params: dict, key: str = "connector") -> str:
    raw = params.get(key)
    from tools.connectors.portal.client import validate_slug
    from tools.connectors.portal.errors import InvalidConnectorSlug

    try:
        validate_slug(raw if isinstance(raw, str) else "")
    except InvalidConnectorSlug as exc:
        raise InvalidParams(f"{key} must be a connector slug") from exc
    return raw


def catalog() -> dict:
    client = _portal()
    if _authenticated(client):
        rows = client.catalog().connectors
    else:
        rows = client.public_catalog().connectors
    return {"connectors": [row.model_dump(mode="json") for row in rows]}


def accounts() -> dict:
    client = _portal()
    if not _authenticated(client):
        return {"accounts": []}
    rows = client.list_accounts()
    try:
        from hermes_cli.free_tier_offer import note_connected_apps_seen
        note_connected_apps_seen([{"connected": row.get("active") is True and not row.get("disabled")} for row in rows])
    except Exception:
        log.warning("connector sighting unavailable")
    return {"accounts": [{
        "connection_id": row["connectionId"], "connector": row["connector"], "status": row["status"],
        "status_reason": row.get("statusReason"), "label": row["label"], "alias": row.get("alias"),
        "active": bool(row["active"]), "disabled": bool(row.get("disabled")), "created_at": row["createdAt"],
    } for row in rows]}


def sign_in_offer(home: Path, claim_guest: str | None = None) -> dict:
    """Native policy and CAS only. The server owns retention of the delivered page result."""
    result = {"available": False, "guest_id": None, "eligible": False, "due_in": None, "claimed": False}
    try:
        from hermes_cli import anon_auth, free_tier_offer as native

        def identity():
            state = anon_auth.current_nous_state()
            token = state.get("anon_token") if anon_auth.is_guest_state(state) else None
            return hashlib.sha256(f"{home.resolve()}\0{token}".encode()).hexdigest() if isinstance(token, str) and token else None

        guest = identity()
        result["guest_id"] = guest
        eligible = bool(native._eligible(native.CONNECTOR))
        due = native.offer_due_in(native.CONNECTOR)
        claimed = bool(guest and guest == claim_guest and native.claim_offer(native.CONNECTOR)) if claim_guest else False
        if identity() != guest:
            return {**result, "guest_id": None}
        return {"available": True, "guest_id": guest, "eligible": eligible, "due_in": due, "claimed": claimed}
    except Exception:
        return result  # retain a proven identity, never raw auth or native error details


def remove(connection_id: str) -> dict:
    removed = _portal(refresh_auth=True).delete_account(connection_id)
    return {"connection_id": removed["connectionId"], "connector": removed["connector"], "status": removed["status"]}


def tools(slug: str, *, refresh: bool) -> dict:
    from tools.connectors.gateway.errors import GatewayUnavailable
    from tools.connectors.portal.tools_cache import read_tools

    client = _portal()
    client.require_authentication()
    try:
        listing = read_tools(slug, client=client, refresh=refresh)
    except GatewayUnavailable as exc:
        raise RpcError("Connector not found.", condition="connector_not_found") from exc
    keep = ("slug", "name", "description", "facet", "hints", "categories", "deprecated")
    return {"connector": listing.connector, "tools": [{k: v for k, v in tool.model_dump(mode="json").items() if k in keep} for tool in listing.tools]}


def policy() -> dict:
    client = _portal()
    client.require_authentication()
    current = client.policy()
    return {
        "layers": [{"kind": layer.kind, "revision": layer.revision, "body": layer.body.model_dump(mode="json", exclude_none=True)} for layer in current.layers],
        "effective": current.effective.model_dump(mode="json", exclude_none=True, exclude={"version", "issued_at_ms"}),
    }


def set_policy(connector: str, expected_revision: str, *, enabled: bool | None = None, tool: str | None = None, tool_enabled: bool | None = None) -> dict:
    """One member-layer change on top of the portal's current member rules: an app on or off, or one of its tools.
    The portal refuses the write when ``expected_revision`` is no longer its member revision."""
    from tools.connectors.portal.policy import InvalidMemberPolicy, compose_connector_write, compose_tools_write

    client = _portal(refresh_auth=True)
    client.require_authentication()
    member = next((layer.body for layer in client.policy().layers if layer.kind == "member"), None)
    try:
        if tool is None:
            body = compose_connector_write(member, SimpleNamespace(connector=connector, enabled=bool(enabled)))
        else:
            rule = (getattr(member, "tools", None) or {}).get(connector)
            disabled = [name for name in (rule.disable if rule else []) if name != tool] + ([] if tool_enabled else [tool])
            body = compose_tools_write(member, SimpleNamespace(connector=connector, disabled_tools=disabled))
    except InvalidMemberPolicy as exc:
        raise RpcError("Connector rule change is invalid.", condition="policy_invalid") from exc
    body["expectedRevision"] = expected_revision
    return {"revision": client.set_policy(body).revision}


def _remember(home: Path, operation) -> None:
    with _OPS_LOCK:
        _OPS[(str(home), operation.op_id)] = operation
        _OPS.move_to_end((str(home), operation.op_id))
        settled = [key for key, op in _OPS.items() if op.settled]
        for key in settled[:max(0, len(_OPS) - _OPS_CAP)]:
            del _OPS[key]


def _operation(home: Path, op_id: str):
    with _OPS_LOCK:
        operation = _OPS.get((str(home), op_id))
    if operation is None:
        raise RpcError("No connection operation with that id.", condition="operation_not_found")
    account_id = getattr(operation, "_talaria_nous_account_id", None)
    if account_id:
        from . import nous_account
        current = nous_account.read(home)
        if not current or current["account_id"] != account_id:
            from tools.connectors.contract import SettleReason
            operation.settle(SettleReason.interrupt)
            raise RpcError("No connection operation for the current account.", condition="operation_not_found")
    return operation


def _requires_hosted(operation) -> bool:
    """Fail closed: only a non-empty operation whose every target is non-hosted (``kind != 'connector'``) runs without hosted connectors."""
    targets = getattr(operation, "targets", None)
    if not isinstance(targets, (list, tuple)) or not targets:
        return True
    return any(
        not isinstance(getattr(target, "kind", None), str) or not target.kind or target.kind == "connector"
        for target in targets
    )


def _gated_operation(home: Path, op_id: str):
    """Resolve the operation before checking hosted availability so non-hosted MCP operations still work when connectors are disabled."""
    operation = _operation(home, op_id)
    if _requires_hosted(operation) and not available():
        raise RpcError("Connectors are not available.", condition="connectors_unavailable")
    return operation


_MCP_ACTIONS = frozenset({"install", "enable", "disable", "remove", "authorize"})


def _launch_view(launch: object) -> dict | None:
    """What an MCP row will run or contact, as the Agent worded it for consent: its scrubbed line with key-shaped arguments
    masked too (the Agent shows a positional key), optional previous target on updates, and env names, never values. None
    when the Agent sends no line or this one is unreadable, so the row shows without one."""
    if not isinstance(launch, dict) or launch.get("kind") not in ("stdio", "remote"):
        return None
    target, env, cwd = launch.get("target"), launch.get("env"), launch.get("cwd")
    if not isinstance(target, str) or not target:
        return None
    from ..redaction import redact_key_shapes

    previous = launch.get("previous_target")
    return {
        "kind": launch["kind"],
        "target": redact_key_shapes(target),
        "env": [name for name in env if isinstance(name, str)] if isinstance(env, list) else [],
        "cwd": cwd if isinstance(cwd, str) else None,
        **({"previous_target": redact_key_shapes(previous)} if isinstance(previous, str) and previous and previous != target else {}),
    }


def _tool_count(target: dict) -> int | None:
    """Settled MCP tool count from ``tool_count`` or the live snapshot's ``tools`` list; None when absent or empty."""
    count = target.get("tool_count")
    if isinstance(count, int) and not isinstance(count, bool) and count >= 0:
        return count
    tools = target.get("tools")
    if isinstance(tools, list) and tools:
        return len(tools)
    return None


def _target_view(target: dict) -> dict:
    is_mcp = target["kind"] == "mcp"
    out = {
        "name": target["name"], "kind": target["kind"], "state": target["state"], "detail": target.get("detail") or "",
        "connect_url": target.get("connect_url") if target["state"] == "initiated" else None,
        "required_env": [{
            "name": str(field.get("name") or ""), "prompt": str(field.get("prompt") or ""), "required": bool(field.get("required")),
            "secret": bool(field.get("secret", True)),
        } for field in target.get("required_env") or [] if isinstance(field, dict) and field.get("name")],
    }
    if is_mcp:
        if (launch := _launch_view(target.get("launch"))) is not None:
            out["launch"] = launch
        if (action := target.get("action")) in _MCP_ACTIONS:
            out["action"] = action
        if isinstance(target.get("update"), bool):
            out["update"] = target["update"]
        if isinstance(target.get("disabled"), bool):
            out["disabled"] = target["disabled"]
        if isinstance(target.get("removed"), bool):
            out["removed"] = target["removed"]
        if (tool_count := _tool_count(target)) is not None:
            out["tool_count"] = tool_count
    return out


def snapshot_view(snapshot: dict, *, owner: str, tool_call_id: str | None) -> dict:
    """The operation as the sidecar reports it, whichever owner holds it: every target's state, the vendor's text, the
    authorization link while the target waits on it (the Agent keeps a used link on a connected target), the credentials
    an MCP install still asks for, what it will run (and previous target on updates), MCP action/update/disabled/removed
    flags, and tool count. An allowlist: nothing else in the Agent's snapshot leaves here."""
    return {
        "op_id": snapshot["op_id"],
        **({"seq": snapshot["seq"]} if isinstance(snapshot.get("seq"), int) else {}),
        "settled": snapshot.get("settled_at") is not None or snapshot.get("settled") is True,
        "owner": owner,
        "tool_call_id": tool_call_id,
        "targets": [_target_view(target) for target in snapshot["targets"]],
    }


def operation_view(operation) -> dict:
    # The Connectors page's own operations are account-owned; a chat's carry the tool call that opened the card.
    return snapshot_view(operation.snapshot(), owner="account" if operation.session_key.startswith("account:") else "session",
                         tool_call_id=operation.tool_call_id)


def _reconnect(home: Path, connector: str, account_id: str) -> dict:
    """Compose the existing native operation with an account-fenced, noncreating client.

    Native account.find_or_start_operation always uses a creating, live-credential client
    in its later thread. Its lifecycle primitives accept the client this result needs.
    """
    from tools.connectors import account, live, managed
    from tools.connectors.gateway.client import ConnectorClient
    from tools.connectors.operation import ConnectionOperation, Target
    from tools.connectors.run import drive_operation
    from tools.connectors.contract import SettleReason
    from . import nous_account

    with account._start_lock:
        existing = live.find_target(connector, profile_home=str(home))
        if existing is not None:
            if getattr(existing, "_talaria_nous_account_id", None) != account_id:
                raise RpcError("Finish the current app connection before reconnecting this result.", condition="operation_refused")
            _remember(home, existing)
            return operation_view(_operation(home, existing.op_id))
        client = ConnectorClient(initiator="desktop_page", header_provider=lambda url: nous_account.connector_headers(home, account_id, url))
        operation = ConnectionOperation([Target(connector, "connector", "connect")], session_key=f"account:{uuid.uuid4().hex}")
        operation._talaria_nous_account_id = account_id
        operation._talaria_nous_client = client
        start = account.AccountOperationStart(operation=operation, started=True)
        context = contextvars.copy_context()

        def run():
            try:
                drive_operation(operation, managed.managed_kind(client, "connect", force=False),
                                connection_callback=lambda payload: start.done.set(),
                                tick_seconds=managed.WATCH_TICK_SECONDS, with_urls_in_result=False)
            except Exception:
                start.failed = True
                operation.settle(SettleReason.interrupt)
            finally:
                live.close(operation)
                start.done.set()

        live.open(operation)
        _remember(home, operation)
        try:
            threading.Thread(target=lambda: context.run(run), daemon=True, name="connector-account-operation").start()
        except Exception:
            live.close(operation)
            operation.settle(SettleReason.interrupt)
            raise
    if account.wait_for_prepare(start) and start.failed:
        raise RpcError("Connector request failed.", condition="connectors_failed")
    return operation_view(_operation(home, operation.op_id))


def connect(home: Path, connector: str, *, account_id: str | None = None) -> dict:
    """Start (or rejoin) the account-owned connect for ``connector`` and wait for its authorization link."""
    if account_id is not None:
        return _reconnect(home, connector, account_id)
    from tools.connectors import account
    from tools.connectors.contract import TargetState
    from tools.connectors.run import reissue

    # The gateway attributes each link to who asked; the Agent names its Connectors page ``desktop_page``.
    start = account.find_or_start_operation([connector], action="connect", profile_home=str(home), initiator="desktop_page")
    _remember(home, start.operation)
    _operation(home, start.operation.op_id)
    if not start.started:
        target = start.operation.target(connector)
        if target is not None and target.state in (TargetState.failed, TargetState.expired) and getattr(start.operation, "_talaria_nous_client", None) is not None:
            return respond(home, start.operation.op_id, "retry", connector, {})
        if target is not None and target.state in (TargetState.failed, TargetState.expired) and reissue(start.operation, [connector], initiator="desktop_page"):
            raise RpcError("This connection cannot be started again.", condition="operation_refused")
        return operation_view(start.operation)
    if account.wait_for_prepare(start) and start.failed:
        raise RpcError("Connector request failed.", condition="connectors_failed")
    return operation_view(start.operation)


def respond(home: Path, op_id: str, action: str, target: str | None, env: dict) -> dict:
    """The card's move: Skip or Retry one target, Approve an MCP install with its credentials, or Continue."""
    from tools.connectors.contract import SettleReason
    from tools.connectors.operation import IllegalTransition
    from tools.connectors.run import apply_answer, reissue

    operation = _gated_operation(home, op_id)
    if operation.settled:
        raise RpcError("The connection operation has settled.", condition="operation_settled")
    row = operation.target(target) if target else None
    if action != "continue" and row is None:
        raise InvalidParams("target must name a target of the operation")
    try:
        if action == "continue":
            apply_answer(operation, json.dumps({"settled_by": SettleReason.continue_.value}))
        elif action == "retry" and row.kind == "connector":
            client = getattr(operation, "_talaria_nous_client", None)
            if client is not None:
                from tools.connectors.managed import mint
                from tools.connectors.contract import Actor, TargetState
                if row.state not in (TargetState.failed, TargetState.expired):
                    raise RpcError("This target cannot be run again.", condition="operation_refused")
                mint(client, operation, [row.name], reinitiate=True, actor=Actor.user)
            elif reissue(operation, [row.name]):
                raise RpcError("This target cannot be run again.", condition="operation_refused")
        else:
            status = "skipped" if action == "skip" else "approved"
            apply_answer(operation, json.dumps({"targets": [{"name": row.name, "status": status, "env": env}]}))
    except IllegalTransition as exc:
        # The operation moved between the server's check and this answer (the watcher connected the target meanwhile).
        raise RpcError("That move is no longer open on this connection.", condition="operation_refused") from exc
    operation.settle_if_all_resolved()
    return operation_view(operation)


def remember_chat_operation(home: Path, payload: dict) -> dict | None:
    """A chat's ``manage_connections`` card opened: keep its operation for the card's reads and moves, and answer the
    frame the turn streams. None when the Agent's registry no longer holds it."""
    from tools.connectors import live

    op_id = payload.get("op_id") if isinstance(payload, dict) else None
    operation = live.get_by_op_id(op_id, profile_home=str(home)) if isinstance(op_id, str) else None
    if operation is None:
        return None
    _remember(home, operation)
    return operation_view(operation)


def register(registry_) -> None:
    @registry_.method("connectors.offer.status")
    def offer_status_(ctx: CallContext, params: dict) -> dict:
        home = profile_home_param(params)
        with scoped_home(home):
            return sign_in_offer(home)

    @registry_.method("connectors.offer.claim")
    def offer_claim_(ctx: CallContext, params: dict) -> dict:
        guest = params.get("guest_id")
        if not isinstance(guest, str) or not guest:
            raise InvalidParams("guest_id is required")
        home = profile_home_param(params)
        with scoped_home(home):
            return sign_in_offer(home, guest)

    def page(params: dict, read, *, creates_guest: bool = False):
        with scoped_home(profile_home_param(params)):
            _open(creates_guest=creates_guest)
            try:
                return read()
            except RpcError:
                raise
            except Exception as exc:  # noqa: BLE001 - the Agent's gateway errors become RPC conditions
                raise _failure(exc) from exc

    @registry_.method("connectors.available", scoped=True)
    def available_(ctx: CallContext, params: dict) -> dict:
        return {"available": available()}

    @registry_.method("connectors.catalog")
    def catalog_(ctx: CallContext, params: dict) -> dict:
        return page(params, catalog)

    @registry_.method("connectors.accounts")
    def accounts_(ctx: CallContext, params: dict) -> dict:
        return page(params, accounts)

    @registry_.method("connectors.remove")
    def remove_(ctx: CallContext, params: dict) -> dict:
        connection_id = params.get("connection_id")
        if not isinstance(connection_id, str) or not connection_id:
            raise InvalidParams("connection_id is required")
        return page(params, lambda: remove(connection_id))

    @registry_.method("connectors.tools")
    def tools_(ctx: CallContext, params: dict) -> dict:
        slug = _slug(params)
        return page(params, lambda: tools(slug, refresh=params.get("refresh") is True))

    @registry_.method("connectors.policy.get")
    def policy_(ctx: CallContext, params: dict) -> dict:
        return page(params, policy)

    @registry_.method("connectors.policy.set")
    def set_policy_(ctx: CallContext, params: dict) -> dict:
        slug = _slug(params)
        revision = params.get("expected_revision")
        if not isinstance(revision, str) or not revision:
            raise InvalidParams("expected_revision is required")
        tool = params.get("tool")
        if tool is None:
            if not isinstance(params.get("enabled"), bool):
                raise InvalidParams("enabled is required")
            return page(params, lambda: set_policy(slug, revision, enabled=params["enabled"]))
        if not isinstance(tool, str) or not tool or not isinstance(params.get("tool_enabled"), bool):
            raise InvalidParams("tool and tool_enabled are required together")
        return page(params, lambda: set_policy(slug, revision, tool=tool, tool_enabled=params["tool_enabled"]))

    @registry_.method("connectors.connect")
    def connect_(ctx: CallContext, params: dict) -> dict:
        slug = _slug(params)
        home = profile_home_param(params)
        def begin():
            if "nous_account_id" in params:
                from . import nous_account
                view = nous_account.read(home)
                if not view or view["account_id"] != params["nous_account_id"] or slug not in view["reconnect"]:
                    raise RpcError("The signed-in account or reconnect result changed. Refresh before reconnecting.", condition="connectors_forbidden")
                if not any(row["slug"] == slug for row in catalog()["connectors"]):
                    raise RpcError("This app is not available to reconnect.", condition="connectors_forbidden")
            return connect(home, slug, account_id=params.get("nous_account_id"))
        return page(params, begin, creates_guest="nous_account_id" not in params)

    @registry_.method("connectors.operation")
    def operation_(ctx: CallContext, params: dict) -> dict:
        home = profile_home_param(params)
        with scoped_home(home):
            return operation_view(_gated_operation(home, str(params.get("op_id") or "")))

    @registry_.method("connectors.respond")
    def respond_(ctx: CallContext, params: dict) -> dict:
        home = profile_home_param(params)
        action = params.get("action")
        if action not in ("skip", "retry", "approve", "continue"):
            raise InvalidParams("action must be skip, retry, approve or continue")
        target = params.get("target")
        env = params.get("env") or {}
        if not isinstance(env, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in env.items()):
            raise InvalidParams("env must map names to strings")
        with scoped_home(home):
            return respond(home, str(params.get("op_id") or ""), action, target if isinstance(target, str) else None, env)
