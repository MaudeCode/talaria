"""Connector page reads own no auth state, even when native refresh could replace a guest, and the operation cache keeps
every operation still open."""
from __future__ import annotations

import contextlib
from collections import OrderedDict
from enum import Enum
import json
import types
from pathlib import Path

import pytest

from conftest import fake_module
from talaria_sidecar.errors import RpcError
from talaria_sidecar.methods import connectors


class AuthError(Exception):
    def __init__(self, code):
        self.code = code


@pytest.fixture
def page(monkeypatch, tmp_path):
    home = tmp_path / "profile"
    home.mkdir()
    state = types.SimpleNamespace(home=home, tokens={}, calls=[], failure=None, refreshes=0, writes=[], available=True)

    @contextlib.contextmanager
    def scoped(path):
        previous, state.home = state.home, Path(path)
        try:
            yield path
        finally:
            state.home = previous

    def create():
        state.calls.append("create")
        (state.home / "auth.json").write_text("synthetic-created-identity")

    def refreshing_token():
        state.refreshes += 1
        create()
        if isinstance(state.failure, AuthError):
            state.failure = None
        return "substitute-token"

    def peek():
        return state.tokens.get(state.home)

    entry = {"slug": "gmail", "name": "Gmail", "description": "Mail", "category": "communication", "logo_url": None}

    class Client:
        def __init__(self, *, header_provider=None):
            self.headers = header_provider or (lambda _: {"Authorization": refreshing_token()})

        def require_authentication(self):
            if not self.headers("https://portal.example.test").get("Authorization"):
                raise AuthError("NO_TOKEN")

        def request(self, name):
            self.require_authentication()
            state.calls.append(name)
            if state.failure:
                raise state.failure

        def catalog(self):
            self.request("catalog")
            return types.SimpleNamespace(connectors=[types.SimpleNamespace(model_dump=lambda **_: entry)])

        def public_catalog(self):
            state.calls.append("public_catalog")
            if state.failure:
                raise state.failure
            return types.SimpleNamespace(connectors=[types.SimpleNamespace(model_dump=lambda **_: entry)])

        def list_accounts(self):
            self.request("accounts")
            return []

        def delete_account(self, connection_id):
            self.request("remove")
            return {"connectionId": connection_id, "connector": "gmail", "status": "removed"}

        def set_policy(self, body):
            self.request("set_policy")
            state.writes.append(body)
            return types.SimpleNamespace(revision="rev-2")

        def policy(self):
            self.request("policy")
            return types.SimpleNamespace(layers=[], effective=types.SimpleNamespace(model_dump=lambda **_: {"revision": "native"}))

    for name, attrs in {
        "tools": {}, "tools.connectors": {"connectors_available": lambda: state.available, "ensure_guest_identity": create},
        "tools.connectors.portal": {}, "tools.connectors.portal.client": {"PortalConnectorClient": Client, "validate_slug": lambda _: None},
        "tools.connectors.portal.errors": {"InvalidConnectorSlug": ValueError},
        "tools.connectors.gateway": {}, "tools.connectors.gateway.errors": {"GatewayAuthError": AuthError},
        "tools.managed_tool_gateway": {"peek_nous_access_token": peek},
        "tools.connectors.portal.policy": {
            "InvalidMemberPolicy": ValueError,
            "compose_connector_write": lambda member, action: {"mode": "deny", "disabledConnectors": [] if action.enabled else [action.connector]},
            "compose_tools_write": lambda member, action: {"tools": {action.connector: {"disable": action.disabled_tools}}},
        },
    }.items():
        fake_module(monkeypatch, name, **attrs)
    monkeypatch.setattr(connectors, "scoped_home", scoped)
    methods = {}
    def register(name, **_):
        def add(fn):
            methods[name] = fn
            return fn
        return add
    connectors.register(types.SimpleNamespace(method=register))
    state.call = lambda method, **params: methods[method](None, {"profile_home": str(state.home), **params})
    state.client = Client
    return state


@pytest.mark.parametrize("identity", ["absent", "opted_out", "expired", "signed_in", "portal_failure"])
def test_page_reads_never_provision_or_write_auth(page, identity, caplog):
    if identity in {"expired", "signed_in", "portal_failure"}:
        page.tokens[page.home] = "synthetic-held-token"
    if identity == "expired":
        page.failure = AuthError("TOKEN_EXPIRED")
    elif identity == "portal_failure":
        page.failure = RuntimeError("portal offline synthetic-secret")
    before = list(page.home.iterdir())
    for _ in range(3):  # mount, refresh, reopen
        for method in ("connectors.catalog", "connectors.accounts", "connectors.policy.get"):
            try:
                answer = page.call(method)
            except RpcError as exc:
                assert identity != "signed_in"
                assert "synthetic-secret" not in str(exc)
            else:
                if method == "connectors.accounts":
                    assert answer == {"accounts": []}
                elif method == "connectors.catalog":
                    assert answer["connectors"][0]["slug"] == "gmail"
    assert "create" not in page.calls
    assert "synthetic-secret" not in caplog.text
    assert list(page.home.iterdir()) == before
    if identity in {"absent", "opted_out"}:
        assert page.calls == ["public_catalog"] * 3


def test_refresh_adopts_external_identity_and_does_not_borrow_another_profile(page, tmp_path):
    assert page.call("connectors.accounts") == {"accounts": []}
    page.tokens[page.home] = "externally-signed-in"
    assert page.call("connectors.policy.get")["effective"]["revision"] == "native"
    other = tmp_path / "other"
    other.mkdir()
    page.home = other
    assert page.call("connectors.accounts") == {"accounts": []}
    with pytest.raises(RpcError) as failure:
        page.call("connectors.policy.get")
    assert failure.value.data["condition"] == "connectors_sign_in"
    assert "create" not in page.calls
    assert list(other.iterdir()) == []


def test_only_explicit_connect_enters_the_guest_creation_gate(page, monkeypatch):
    def connect(home, slug, *, account_id=None):
        assert home == page.home
        assert account_id is None
        return {"started": slug}

    monkeypatch.setattr(connectors, "connect", connect)
    assert page.call("connectors.connect", connector="gmail") == {"started": "gmail"}
    assert page.calls == ["create"]
    assert (page.home / "auth.json").exists()


@pytest.mark.parametrize("method,params,expected", [
    ("connectors.remove", {"connection_id": "conn-gmail"}, {"connection_id": "conn-gmail", "connector": "gmail", "status": "removed"}),
    ("connectors.policy.set", {"connector": "gmail", "expected_revision": "rev-1", "enabled": False}, {"revision": "rev-2"}),
    ("connectors.policy.set", {"connector": "gmail", "expected_revision": "rev-1", "tool": "gmail_send", "tool_enabled": False}, {"revision": "rev-2"}),
], ids=["disconnect", "connector-rule", "tool-rule"])
def test_explicit_writes_refresh_expired_credentials(page, method, params, expected):
    page.tokens[page.home] = "expired-held-token"
    page.failure = AuthError("TOKEN_EXPIRED")
    try:
        answer = page.call(method, **params)
    except RpcError as error:
        answer = error.data
    assert answer == expected
    assert page.refreshes > 0
    if method == "connectors.policy.set":
        assert page.writes[0]["expectedRevision"] == "rev-1"


def test_the_operation_cache_never_drops_an_operation_still_open(monkeypatch, tmp_path):
    """A chat card's operation stays readable however many settled ones follow it: only settled ones age out."""
    monkeypatch.setattr(connectors, "_OPS", OrderedDict())
    waiting = types.SimpleNamespace(op_id="op-waiting", settled=False)
    connectors._remember(tmp_path, waiting)
    for n in range(connectors._OPS_CAP + 5):
        connectors._remember(tmp_path, types.SimpleNamespace(op_id=f"op-{n}", settled=True))
    assert connectors._operation(tmp_path, "op-waiting") is waiting
    assert len(connectors._OPS) == connectors._OPS_CAP


@pytest.fixture
def operations(page, monkeypatch):
    """In-process ConnectionOperation + run fakes matching the Agent's contract for connectors.operation/respond."""
    monkeypatch.setattr(connectors, "_OPS", OrderedDict())

    class SettleReason(str, Enum):
        all_resolved = "all_resolved"
        continue_ = "continue"
        interrupt = "interrupt"

    class IllegalTransition(ValueError):
        pass

    class Target:
        def __init__(self, name, kind, action, *, state="pending", required_env=()):
            self.name, self.kind, self.action, self.state = name, kind, action, state
            self.detail = ""
            self.connect_url = None
            self.required_env = list(required_env)

        def snapshot(self):
            return {
                "name": self.name, "kind": self.kind, "action": self.action,
                "state": self.state, "detail": self.detail,
                "connect_url": self.connect_url, "required_env": self.required_env,
            }

    class Operation:
        def __init__(self, targets, *, op_id, session_key="session:direct", tool_call_id="call-1"):
            self.targets = list(targets)
            self.op_id = op_id
            self.session_key = session_key
            self.tool_call_id = tool_call_id
            self.settled = False
            self.seq = 1
            self.answers = []
            self.reissues = []

        def target(self, name):
            return next((row for row in self.targets if row.name == name), None)

        def snapshot(self):
            return {"op_id": self.op_id, "seq": self.seq, "settled": self.settled, "targets": [row.snapshot() for row in self.targets]}

        def settle_if_all_resolved(self):
            if self.targets and all(row.state in {"connected", "skipped"} for row in self.targets):
                self.settled = True
                return True
            return False

    def apply_answer(operation, raw):
        answer = json.loads(raw)
        operation.answers.append(answer)
        for entry in answer.get("targets") or ():
            row = operation.target(entry["name"])
            if row is None:
                continue
            status = entry["status"]
            if status == "skipped":
                if row.state in {"connected", "skipped"}:
                    raise IllegalTransition("already resolved")
                row.state = "skipped"
            elif status == "approved":
                if row.state not in {"pending", "failed", "expired"}:
                    raise IllegalTransition("cannot approve")
                row.state = "connected"
        if answer.get("settled_by") == SettleReason.continue_.value:
            for row in operation.targets:
                if row.state not in {"connected", "skipped"}:
                    row.state = "not_connected"
            operation.settled = True
        operation.seq += 1

    def reissue(operation, names):
        operation.reissues.append(list(names))
        for name in names:
            row = operation.target(name)
            if row is None or row.state not in {"failed", "expired"}:
                return "refused"
            row.state = "initiated"
        operation.seq += 1
        return None

    for name, attrs in {
        "tools.connectors.contract": {"SettleReason": SettleReason},
        "tools.connectors.operation": {"IllegalTransition": IllegalTransition},
        "tools.connectors.run": {"apply_answer": apply_answer, "reissue": reissue},
    }.items():
        fake_module(monkeypatch, name, **attrs)

    def remember(op_id, targets, *, session_key="session:direct", tool_call_id="call-1"):
        op = Operation(targets, op_id=op_id, session_key=session_key, tool_call_id=tool_call_id)
        connectors._remember(page.home, op)
        return op

    return types.SimpleNamespace(page=page, Target=Target, remember=remember)


@pytest.mark.parametrize("mcp_action", ["install", "enable", "disable", "remove"], ids=["install", "enable", "disable", "remove"])
@pytest.mark.parametrize("move", ["approve", "skip", "retry", "continue"], ids=["approve", "skip", "retry", "continue"])
def test_non_hosted_mcp_operations_succeed_when_connectors_unavailable(operations, mcp_action, move):
    """TAL-3102: direct-chat plain MCP operations stay readable and answerable when connectors_available() is False."""
    page = operations.page
    page.available = False
    required_env = [{"name": "API_KEY", "prompt": "API key", "required": True, "secret": True}] if mcp_action == "install" else []
    op = operations.remember(
        f"op-{mcp_action}-{move}",
        [operations.Target("demo", "mcp", mcp_action, state="failed" if move == "retry" else "pending", required_env=required_env)],
    )

    view = page.call("connectors.operation", op_id=op.op_id)
    assert view["op_id"] == op.op_id and view["owner"] == "session" and view["settled"] is False
    assert [(row["name"], row["kind"]) for row in view["targets"]] == [("demo", "mcp")]

    params = {"op_id": op.op_id, "action": move}
    if move != "continue":
        params["target"] = "demo"
    if mcp_action == "install" and move in {"approve", "retry"}:
        params["env"] = {"API_KEY": "synthetic-key"}
    answered = page.call("connectors.respond", **params)
    assert answered["settled"] is True
    expected_state = {"approve": "connected", "retry": "connected", "skip": "skipped", "continue": "not_connected"}[move]
    assert answered["targets"][0]["state"] == expected_state
    if move in {"approve", "retry"}:
        assert op.answers == [{"targets": [{"name": "demo", "status": "approved", "env": params.get("env", {})}]}]
    elif move == "skip":
        assert op.answers == [{"targets": [{"name": "demo", "status": "skipped", "env": {}}]}]
    else:
        assert op.answers == [{"settled_by": "continue"}]


def test_hosted_mixed_empty_and_unknown_operations_enforce_gates(operations):
    """TAL-3102: hosted, mixed, and empty operations stay gated on connectors_available(); unknown ids report operation_not_found."""
    page = operations.page
    hosted = operations.remember("op-hosted", [operations.Target("gmail", "connector", "connect", state="failed")])
    mixed = operations.remember("op-mixed", [operations.Target("demo", "mcp", "install"), operations.Target("gmail", "connector", "connect")])
    empty = operations.remember("op-empty", [])

    page.available = False
    for op, respond_calls in (
        (hosted, [{"action": "skip", "target": "gmail"}, {"action": "retry", "target": "gmail"}, {"action": "continue"}]),
        (mixed, [{"action": "approve", "target": "demo"}, {"action": "skip", "target": "demo"}, {"action": "continue"}]),
        (empty, [{"action": "continue"}]),
    ):
        with pytest.raises(RpcError) as read_err:
            page.call("connectors.operation", op_id=op.op_id)
        assert read_err.value.data["condition"] == "connectors_unavailable"
        for move in respond_calls:
            with pytest.raises(RpcError) as move_err:
                page.call("connectors.respond", op_id=op.op_id, **move)
            assert move_err.value.data["condition"] == "connectors_unavailable"
        assert op.settled is False and op.answers == [] and op.reissues == []

    # Unknown operation IDs report operation_not_found regardless of connectors_available().
    for available_flag in (False, True):
        page.available = available_flag
        with pytest.raises(RpcError) as missing_read:
            page.call("connectors.operation", op_id="unknown-op")
        assert missing_read.value.data["condition"] == "operation_not_found"
        with pytest.raises(RpcError) as missing_move:
            page.call("connectors.respond", op_id="unknown-op", action="continue")
        assert missing_move.value.data["condition"] == "operation_not_found"

    # With connectors enabled, the same hosted operation succeeds (proves the availability guard, not a vacuous failure).
    page.available = True
    assert page.call("connectors.operation", op_id=hosted.op_id)["targets"][0]["name"] == "gmail"
    retried = page.call("connectors.respond", op_id=hosted.op_id, action="retry", target="gmail")
    assert retried["targets"][0]["state"] == "initiated" and hosted.reissues == [["gmail"]]
    skipped = page.call("connectors.respond", op_id=hosted.op_id, action="skip", target="gmail")
    assert skipped["settled"] is True and skipped["targets"][0]["state"] == "skipped"


def test_snapshot_view_passes_mcp_v101_fields_and_omits_them_for_older_agents(monkeypatch):
    """TAL-3116: allowlist passes launch.previous_target, MCP action, update, disabled/removed, and tool_count."""
    fake_module(monkeypatch, "agent.redact", redact_sensitive_text=lambda text, force=False: text.replace("sk-secret-key-1234567890", "sk-sec...7890"))
    raw = {
        "op_id": "op-mcp-v101",
        "seq": 2,
        "settled": False,
        "targets": [
            {
                "name": "fs",
                "kind": "mcp",
                "action": "install",
                "state": "pending",
                "detail": "Updates existing server 'fs'",
                "update": True,
                "launch": {
                    "kind": "stdio",
                    "target": "npx -y @mcp/fs /new sk-secret-key-1234567890",
                    "previous_target": "npx -y @mcp/fs /old sk-secret-key-1234567890",
                    "env": ["FS_ROOT"],
                    "cwd": "/work",
                },
                "required_env": [],
            },
            {
                "name": "search",
                "kind": "mcp",
                "action": "enable",
                "state": "connected",
                "tools": ["search_docs", "search_code"],
                "required_env": [],
            },
            {
                "name": "legacy-count",
                "kind": "mcp",
                "action": "install",
                "state": "connected",
                "tool_count": 4,
                "required_env": [],
            },
            {
                "name": "muted",
                "kind": "mcp",
                "action": "disable",
                "state": "connected",
                "disabled": True,
                "tools": [],
                "required_env": [],
            },
            {
                "name": "gone",
                "kind": "mcp",
                "action": "remove",
                "state": "connected",
                "removed": True,
                "tools": [],
                "required_env": [],
            },
            {
                "name": "older",
                "kind": "mcp",
                "state": "pending",
                "required_env": [],
            },
        ],
    }

    view = connectors.snapshot_view(raw, owner="session", tool_call_id="call-mcp")
    by_name = {row["name"]: row for row in view["targets"]}

    assert by_name["fs"]["action"] == "install"
    assert by_name["fs"]["update"] is True
    assert by_name["fs"]["launch"] == {
        "kind": "stdio",
        "target": "npx -y @mcp/fs /new sk-sec...7890",
        "previous_target": "npx -y @mcp/fs /old sk-sec...7890",
        "env": ["FS_ROOT"],
        "cwd": "/work",
    }
    assert by_name["search"]["action"] == "enable"
    assert by_name["search"]["tool_count"] == 2
    assert by_name["legacy-count"]["tool_count"] == 4
    assert by_name["muted"]["action"] == "disable"
    assert by_name["muted"]["disabled"] is True
    assert "tool_count" not in by_name["muted"]
    assert by_name["gone"]["action"] == "remove"
    assert by_name["gone"]["removed"] is True
    assert "tool_count" not in by_name["gone"]
    assert set(by_name["older"]) == {"name", "kind", "state", "detail", "connect_url", "required_env"}
