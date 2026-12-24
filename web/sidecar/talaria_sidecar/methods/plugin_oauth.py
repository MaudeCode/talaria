"""OAuth clients a plugin declares in ``plugin.yaml`` (Agent v0.22.3+, TAL-1276): status, sign-in and sign-out from Web.

``plugins.oauth_status`` and ``plugins.oauth_logout`` read and remove grants through the Agent's ``plugin_oauth``
helpers, mapped exactly as ``hermes auth status|logout <plugin>:<id>``. The sign-in is the ``oauth.*`` flow kind
``plugin:<key>:<id>``: the Agent's PKCE config, loopback listener, token request and grant store, with the waiting
that ``auth_oauth_pkce_plugin.login`` does in a terminal run here so a flow can be cancelled, can expire, and can also
finish from a pasted redirect address when the browser runs on another machine. The Agent's helpers are private; the
compatibility probe (tests/plugin_oauth_probe.py) proves each supported release still has them.
"""

from __future__ import annotations

import hmac
import logging
import secrets
import threading
import time
import types
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlparse

from ..errors import InvalidParams, RpcError
from ..home import scoped_home
from ..rpc import CallContext

log = logging.getLogger("talaria_sidecar.plugin_oauth")

PREFIX = "plugin:"
_MODULES = ("plugin_oauth", "auth_oauth_pkce_plugin", "auth_device_flow", "plugins_cmd", "plugin_provider_requests")


def _agent() -> types.SimpleNamespace:
    """The Agent modules this uses; every supported Agent release ships them."""
    import importlib

    return types.SimpleNamespace(**{name: importlib.import_module(f"hermes_cli.{name}") for name in _MODULES})


def _hosts(client) -> dict:
    """The two hosts ``hermes auth add`` names before it signs in: the code is approved at one and exchanged at the other."""
    return {"authorize_host": urlparse(client.authorize_url).hostname or "", "token_host": urlparse(client.token_url).hostname or ""}


def _slotted(oauth) -> bool:
    """Whether this Agent keeps each grant in a slot: ``plugin_oauth[<key>:<id>]``, or for a ``store: provider`` client the
    plugin's own ``providers[<id>]`` record. v1.0.8 and older have the first only, named by its key."""
    return hasattr(oauth, "_slot_for")  # agent-shim: plugin-oauth-grant-key


def _slot(oauth, plugin_dir: Path, client):
    """Where the client's grant lives (``.client``, ``.key``). ``PermissionError`` when the Agent refuses it a provider record."""
    if _slotted(oauth):
        return oauth._slot_for(plugin_dir, client)
    return types.SimpleNamespace(client=client, key=f"{oauth.plugin_key(plugin_dir)}:{client.id}")  # agent-shim: plugin-oauth-grant-key


def _state(agent: types.SimpleNamespace, slot) -> str:
    """``_cli_status``'s answer for one grant."""
    oauth = agent.plugin_oauth
    if _slotted(oauth):
        row, owner = oauth._read(slot), (slot,)
    else:  # agent-shim: plugin-oauth-grant-key
        row, owner = oauth._read_grant(slot.key), (slot.client, slot.key)
    try:
        oauth._usable_grant(row, *owner)
    except agent.plugin_provider_requests.ProviderNotSignedIn:
        return "logged_out" if row is None else "revoked" if row.get("dead") else "sign_in_needed"
    return "signed_in"


def oauth_status() -> dict:
    """Every discovered plugin that declares OAuth clients, with each client's sign-in state."""
    agent = _agent()
    rows = []
    for _name, _version, _desc, _source, plugin_dir, key in agent.plugins_cmd._discover_all_plugins():
        if not plugin_dir:
            continue
        directory = Path(str(plugin_dir))
        try:
            clients = agent.plugin_oauth._declared_clients(directory)
        except ValueError:  # a malformed oauth: block, which the Agent refuses to sign in to as well
            log.warning("plugin %s declares an invalid oauth: block", key)
            continue
        listed = []
        for client in clients:
            try:
                slot = _slot(agent.plugin_oauth, directory, client)
            except PermissionError as exc:  # a provider record that is not the plugin's own: the Agent refuses its sign-in too
                log.warning("plugin %s: %s", key, exc)
                continue
            listed.append({"id": client.id, "state": _state(agent, slot), **_hosts(client)})
        if listed:
            rows.append({"key": key, "clients": listed})
    return {"supported": True, "plugins": rows}


def oauth_logout(key: str, oauth_id: str) -> dict:
    """``hermes auth logout <plugin>:<id>``: removes the stored grant, which needs no valid manifest entry unless it is a
    provider record an earlier version of the plugin wrote."""
    if not key or not oauth_id:
        raise InvalidParams("plugins.oauth_logout requires 'key' and 'id'")
    oauth = _agent().plugin_oauth
    grant = oauth._logout_key(key, oauth_id)
    if grant is not None:
        oauth._write_grant(grant, None)
    # Both, where the Agent stops at the first: a client signed in before and after its Agent learned ``store:`` holds two.
    provider_removed = _logout_provider(oauth, key, oauth_id)
    return {"key": key, "id": oauth_id, "removed": grant is not None or provider_removed}


def _logout_provider(oauth, key: str, oauth_id: str) -> bool:
    """The provider-record steps of ``handle_auth_action("logout")``; a record that is not the plugin's own stays."""
    if not _slotted(oauth):  # agent-shim: plugin-oauth-grant-key
        return False
    if oauth._logout_owned_provider(key, oauth_id):
        return True
    try:
        found = oauth._installed_client(key, oauth_id)
        return found is not None and oauth._remove(oauth._slot_for(*found))
    except (ValueError, PermissionError):  # no valid entry, so nothing says an unmarked record is the plugin's
        return False


# ── the plugin:<key>:<id> flow kind for oauth.start ────────────────────


def steps(provider: str):
    """``(begin, wait, save)`` for ``plugin:<key>:<id>``; None for every other provider."""
    if not provider.startswith(PREFIX):
        return None
    plugin, _, oauth_id = provider[len(PREFIX):].rpartition(":")
    if not plugin or not oauth_id:
        raise InvalidParams("a plugin sign-in is 'plugin:<key>:<id>'")
    return (lambda: _begin(plugin, oauth_id), _wait, _save)


def _begin(plugin: str, oauth_id: str) -> tuple[dict, dict]:
    """Bind the loopback listener and build the authorize link as ``login`` does; runs under the flow's home."""
    agent = _agent()
    try:
        found = agent.plugin_oauth._installed_client(plugin, oauth_id)
        slot = _slot(agent.plugin_oauth, *found) if found else None
    except (ValueError, PermissionError) as exc:
        raise RpcError(str(exc), condition="oauth_failed") from exc
    if slot is None:
        raise RpcError(f"Plugin '{plugin}' declares no OAuth client '{oauth_id}'.", condition="plugin_not_found")
    client, key = slot.client, slot.key
    pkce, loopback = agent.auth_oauth_pkce_plugin, agent.auth_device_flow
    cfg = agent.plugin_oauth._pkce_config(client, key)
    pkce.validate_config(key, cfg)
    path = cfg.redirect_path if cfg.redirect_path.startswith("/") else f"/{cfg.redirect_path}"
    handler_cls, result = loopback._make_loopback_callback_handler(path, display_name=cfg.label or key)
    server = loopback._bind_loopback_callback_server("127.0.0.1", int(cfg.redirect_port), handler_cls,
                                                     err=lambda message, code: pkce._err(key, message, code), bind_failed_code="oauth_callback_bind_failed")
    port = server.server_address[1]
    redirect_uri = f"http://127.0.0.1:{port}{path}"
    verifier, state = loopback._pkce_code_verifier(), secrets.token_urlsafe(32)
    params = {**cfg.extra_authorize_params, "client_id": cfg.client_id, "response_type": "code", "redirect_uri": redirect_uri, "state": state,
              "code_challenge": loopback._pkce_code_challenge(verifier), "code_challenge_method": "S256"}
    if cfg.scopes:
        params["scope"] = " ".join(cfg.scopes)
    if cfg.audience:
        params["audience"] = cfg.audience
    authorize_url = f"{cfg.authorize_url}{'&' if urlparse(cfg.authorize_url).query else '?'}{urlencode(params)}"
    display = {"verification_url": authorize_url, "redirect_uri": redirect_uri, **_hosts(client), "expires_in": int(cfg.timeout_seconds), "interval": 2}
    flow_state = {"agent": agent, "key": key, "slot": slot, "cfg": cfg, "server": server, "result": result, "port": port, "path": path,
                  "redirect_uri": redirect_uri, "verifier": verifier, "state": state, "answer_lock": threading.Lock(), "closed": threading.Event()}
    flow_state["submit"] = lambda url: _submit(flow_state, url)
    return display, flow_state


def _submit(state: dict, url: str) -> None:
    """A pasted redirect address, delivered as the loopback listener would have received it."""
    parsed = urlparse(str(url or "").strip())
    try:
        port = parsed.port
    except ValueError:
        port = None
    if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or port != state["port"] or parsed.path != state["path"]:
        raise RpcError("That is not the address this sign-in redirects to.", condition="oauth_redirect_invalid")
    query = parse_qs(parsed.query)
    if not (query.get("code") or query.get("error")):
        raise RpcError("That address carries no sign-in answer.", condition="oauth_redirect_invalid")
    result = state["result"]
    with state["answer_lock"]:
        if result["code"] or result["error"]:
            return  # the browser's own redirect already answered
        # ``code`` and ``error`` go last: the waiting loop reads the answer once one of them is set.
        for name in ("state", "error_description", "error", "code"):
            result[name] = query.get(name, [None])[0]


def _wait(flow, state: dict) -> dict:
    from .oauth import _EXPIRED, _Stop

    agent, server, result, key = state["agent"], state["server"], state["result"], state["key"]
    pkce = agent.auth_oauth_pkce_plugin
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True, name=f"oauth-loopback-{flow.flow_id[:6]}")
    thread.start()
    try:
        # The Agent's ``_serve_loopback_callback`` cannot be stopped, so its loop runs here with the flow's cancel and deadline.
        while not (result["code"] or result["error"]):
            if flow.cancelled.wait(0.1):
                raise _Stop()
            if time.time() >= flow.expires_at:
                raise TimeoutError(_EXPIRED)
    finally:
        # Once ``shutdown`` returns, a callback request in progress has finished writing the answer.
        server.shutdown()
        server.server_close()
        thread.join(timeout=1.0)
        state["closed"].set()
    if flow.cancelled.is_set():
        raise _Stop()
    if result["error"]:
        code = "access_denied" if result["error"] == "access_denied" else "oauth_authorization_denied"
        raise pkce._err(key, f"authorization failed: {result.get('error_description') or result['error']}", code)
    if not hmac.compare_digest(str(result.get("state") or ""), state["state"]):
        raise pkce._err(key, "callback state mismatch — the redirect did not come from this login. Aborting.", "oauth_state_mismatch")
    code = str(result.get("code") or "").strip()
    if not code:
        raise pkce._err(key, "callback carried no authorization code.", "oauth_no_code")
    # The token request reads the client id (and secret) from the flow's profile at the moment it posts.
    with scoped_home(flow.home):
        return pkce._post_token(key, state["cfg"], {"grant_type": "authorization_code", "code": code, "redirect_uri": state["redirect_uri"],
                                                    "code_verifier": state["verifier"]}, code="oauth_token_exchange_failed")


def _save(flow, state: dict, fields: dict) -> None:
    oauth, slot = state["agent"].plugin_oauth, state["slot"]
    if _slotted(oauth):
        # As ``_sign_in`` does: replacing the grant also clears an earlier one's revoked marker.
        oauth._save(slot, {**fields, "granted_scopes": list(slot.client.scopes)}, replace=True)
    else:  # agent-shim: plugin-oauth-grant-key
        oauth._write_grant(slot.key, {**fields, "fingerprint": slot.client.fingerprint})


def discard(state: dict) -> None:
    """Close the listener of a begun sign-in that is never published."""
    server = state.get("server")
    if server is not None:
        server.server_close()
        state["closed"].set()


def register(reg) -> None:
    @reg.method("plugins.oauth_status", scoped=True)
    def status_(ctx: CallContext, params: dict) -> dict:
        return oauth_status()

    @reg.method("plugins.oauth_logout", scoped=True)
    def logout_(ctx: CallContext, params: dict) -> dict:
        return oauth_logout(str(params.get("key") or "").strip(), str(params.get("id") or "").strip())
