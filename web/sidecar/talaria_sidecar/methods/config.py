"""``config.*``, ``models.reasoning_efforts`` and ``personalities.list``: a profile's ``config.yaml`` and ``.env``,
the Agent's per-model reasoning capability, and the personalities the Agent offers for a config.

The TypeScript server owns every config.yaml *policy* (which keys mean what);
the sidecar only parses and serialises YAML with the Agent's own parser so the
Node side needs no YAML dependency. Writes are atomic and keep the file's mode, hold the Agent's ``config.yaml.lock``
and refuse a document that changed since the caller's ``config.get`` (its ``version`` token).
``.env`` edits use the Agent's own line helpers under the ``<.env>.lock`` the
gateway, CLI and plugins also take, so concurrent writers never drop a key.
"""

from __future__ import annotations

import copy
import dataclasses
import hashlib
import importlib
import io
import json
import logging
import os
import re
import tempfile
from contextlib import ExitStack, contextmanager
from pathlib import Path

from ..errors import InvalidParams, RpcError
from ..home import profile_home_param, scoped_home
from ..rpc import CallContext

log = logging.getLogger("talaria_sidecar.config")


def yaml_parser():
    """The Agent's YAML module: ``hermes_yaml`` on Agents that ship it, PyYAML on released Agents."""
    failures = []
    for name in ("hermes_yaml", "yaml"):
        try:
            return importlib.import_module(name)
        except Exception as exc:  # noqa: BLE001
            failures.append(f"{name}: {exc}")
    raise RpcError(f"No YAML parser available ({'; '.join(failures)})", condition="yaml_unavailable")


def config_path_param(params: dict) -> Path:
    """The server-resolved config file (``HERMES_CONFIG_PATH`` aware); defaults to ``<profile_home>/config.yaml``."""
    raw = params.get("config_path")
    if raw is None:
        return profile_home_param(params) / "config.yaml"
    if not isinstance(raw, str) or not raw.strip():
        raise InvalidParams("config_path must be a non-empty string")
    path = Path(raw).expanduser()
    if not path.is_absolute():
        raise InvalidParams("config_path must be absolute")
    return path


@contextmanager
def _config_yaml_errors():
    """Keep YAML diagnostics from quoting credential-bearing source lines."""
    try:
        yield
    except RpcError:
        raise
    except Exception:  # noqa: BLE001
        raise RpcError("config.yaml is not valid YAML", condition="config_invalid") from None


def read_config(path: Path) -> dict:
    if not path.exists():
        return {"path": str(path), "exists": False, "config": {}}
    with _config_yaml_errors():
        data = yaml_parser().safe_load(path.read_text(encoding="utf-8"))
    if data is not None and not isinstance(data, dict):
        raise RpcError("config.yaml must contain a mapping", condition="config_invalid")
    return {"path": str(path), "exists": True, "config": data if data is not None else {}}


def config_version(path: Path) -> str:
    """TAL-3209: the token ``config.set`` compares under the lock: the Agent's ``cas_version`` (the same stat signature
    its ``patch_keys(expected_version=...)`` checks), else a digest of the file's bytes. Take it before reading the
    document, so a write landing between the two makes the token stale, never the document."""
    try:
        return "cas:" + json.dumps(importlib.import_module("hermes_cli.config_store").ConfigStore.for_path(path).cas_version(), default=str)
    except Exception:  # noqa: BLE001 - v1.0.3 and older (no cas_version), or a broken Agent  # agent-shim: config-write-lock
        pass
    try:
        return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()
    except FileNotFoundError:
        return "missing"


@contextmanager
def _agent_config_lock(target: Path):
    """The Agent's own ``config.yaml`` write locks, in its order (``CONFIG_MUTATION_LOCK`` → ``_CONFIG_LOCK`` →
    ``_path_write_lock``), so a plugin toggle, gateway ``/model`` save, ``hermes config set`` or ``migrate_config``
    never interleaves with this write. Agents before v1.0.4 have no file lock and keep today's unlocked write."""
    try:
        agent = importlib.import_module("hermes_cli.config")
        file_lock = agent._path_write_lock
        locks = (importlib.import_module("hermes_cli.config_backend").CONFIG_MUTATION_LOCK, agent._CONFIG_LOCK)
    except Exception:  # noqa: BLE001 - operator config stays writable on an older or broken Agent  # agent-shim: config-write-lock
        yield
        return
    with ExitStack() as stack:
        for lock in locks:
            stack.enter_context(lock)
        try:
            stack.enter_context(file_lock(target, "config"))
        except TimeoutError as exc:
            raise RpcError(str(exc), condition="config_locked") from exc
        yield


def resolved_config(home: Path, config: dict) -> dict | None:
    """``config`` with the Agent's own ``${VAR}`` expansion under ``home``'s secret scope; ``None`` when the Agent cannot provide it.

    Not ``read_only``: that binding skips the secret scope, so a named profile would read the launch process environment.
    Unresolved references stay verbatim, as the Agent leaves them. The source document stays raw for writes.
    ponytail: secret-source plugins stay unloaded, so a config read runs no third-party code or network. A reference only a vault
    supplies stays unresolved here until a turn hydrates that home and the server re-reads after a config, ``.env`` or sidecar change.
    Add hydration here if such references need to resolve sooner.
    """
    try:
        expand = importlib.import_module("hermes_cli.config")._expand_env_vars
        with scoped_home(home, load_plugins=False, recover_processes=False):
            return expand(config)
    except Exception:  # noqa: BLE001 - config.get must survive a broken Agent; readers then treat every reference as unset
        log.debug("Config reference resolution unavailable for %s", home, exc_info=True)
        return None


def _write_target(path: Path) -> Path:
    """Where the bytes land: a symlinked config.yaml (operator-managed file) is updated through its referent."""
    if not path.is_symlink():
        return path
    target = path.resolve()
    if target.is_dir():
        raise RpcError(f"{path} links to a directory", condition="config_invalid")
    return target


def _same_config_value(left, right) -> bool:
    """Compare decoded JSON values without treating booleans as numbers."""
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(_same_config_value(left[key], right[key]) for key in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(_same_config_value(a, b) for a, b in zip(left, right))
    return left == right


def _split_config_aliases(text: str, desired: dict) -> str:
    """Keep the Agent's round-trip document, separating aliases with different requested values."""
    roundtrip = getattr(yaml_parser(), "roundtrip_yaml", None)
    if roundtrip is None:
        return text
    parser = roundtrip()
    with _config_yaml_errors():
        document = parser.load(text)
    seen = {}
    changed = False

    def split(node, value):
        nonlocal changed
        if not (isinstance(node, dict) and isinstance(value, dict) or isinstance(node, list) and isinstance(value, list)):
            return node
        previous = seen.get(id(node))
        if previous is not None:
            if _same_config_value(previous[1], value):
                return node
            node = copy.deepcopy(node)
            # Copied explicit anchor names must not collide with the original subtree.
            pending, cleared = [node], set()
            while pending:
                child = pending.pop()
                if id(child) in cleared:
                    continue
                cleared.add(id(child))
                if hasattr(child, "yaml_set_anchor"):
                    child.yaml_set_anchor(None)
                if isinstance(child, dict):
                    pending.extend(child.values())
                elif isinstance(child, list):
                    pending.extend(child)
            changed = True
        seen[id(node)] = (node, value)
        for key in value if isinstance(value, dict) else range(min(len(node), len(value))):
            if not isinstance(node, dict) or key in node:
                node[key] = split(node[key], value[key])
        return node

    split(document, desired)
    if not changed:
        return text
    output = io.StringIO()
    parser.dump(document, output)
    return output.getvalue()


def assert_config_writable(profile_home: Path | None = None) -> None:
    """Verify the owning profile policy before any config publication; uncertainty refuses."""
    try:
        managed = importlib.import_module("hermes_constants").get_managed_system(profile_home)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("Cannot verify config.yaml management policy; repair the Agent installation before saving.",
                       condition="config_policy_unavailable") from exc
    if managed is not None:
        raise RpcError("config.yaml is package-managed. Update the declarative configuration instead.",
                       condition="config_write_refused")


def _drop_other_access(path: str) -> None:
    """Apply the Agent writers' ``drop_other_access`` policy after the target's mode is carried onto the staged file.
    The parser fallback repairs config.yaml when the Agent's ``hermes_cli`` cannot import, so this uses only the
    lightweight ``hermes_constants``. Other-access bits go, group bits stay for shared-group homes, and containers keep
    their deliberate modes. Managed homes never get here (``assert_config_writable``)."""
    if importlib.import_module("hermes_constants")._container_or_chmod_skipped():
        return
    mode = os.stat(path).st_mode & 0o7777
    if mode & 0o007:
        os.chmod(path, mode & ~0o007)


def managed_config() -> dict:
    """The Agent's normalized, effective administrator overlay, separate from the user document."""
    try:
        scope = importlib.import_module("hermes_cli.managed_scope")
    except ImportError:
        # A broken Agent can still be repaired through config.set when there is
        # no administrator file. Check the bootstrap scope without importing it.
        override = os.environ.get("HERMES_MANAGED_DIR", "").strip()
        if not override and "PYTEST_CURRENT_TEST" in os.environ:
            return {}
        try:
            (Path(override or "/etc/hermes") / "config.yaml").stat()
        except FileNotFoundError:
            return {}
        raise
    backend = importlib.import_module("hermes_cli.config_backend").get_config_backend()
    if not backend.honors_managed_config():
        return {}
    directory = scope.get_managed_dir()
    if directory is None:
        return {}
    try:
        source = (directory / "config.yaml").read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        return {}
    # The Agent's overlay helper deliberately hides policy errors. Approval authorization
    # needs the same normalization, with errors still visible on all supported releases.
    parsed = yaml_parser().safe_load(source)
    if parsed is None:
        return {}
    if not isinstance(parsed, dict):
        raise ValueError("Administrator config must contain a mapping")
    agent = importlib.import_module("hermes_cli.config")
    effective = agent._normalize_root_model_keys(agent._expand_env_vars(parsed))
    if isinstance(effective.get("model"), str):
        effective["model"] = {"default": effective["model"]}
    return effective


_MISSING = object()


def _preserve_managed_leaves(desired: dict, current: dict, managed: dict, prefix: str = "") -> None:
    for key, effective in managed.items():
        dotted = f"{prefix}{key}"
        proposed = desired.get(key, _MISSING)
        previous = current.get(key, _MISSING)
        if isinstance(effective, dict) and effective:
            if _same_config_value(proposed, previous):
                continue
            if not isinstance(proposed, dict):
                raise RpcError(f"{dotted} contains administrator-managed keys", condition="config_key_managed")
            _preserve_managed_leaves(proposed, previous if isinstance(previous, dict) else {}, effective, f"{dotted}.")
        elif not _same_config_value(proposed, previous):
            if not _same_config_value(proposed, effective):
                raise RpcError(f"{dotted} is administrator-managed", condition="config_key_managed")
            if previous is _MISSING:
                del desired[key]
            else:
                desired[key] = previous


def _credential_routes(config: dict, current: dict):
    """``(block, saved key, aux task or None)`` for each model route block a save can enter a key into."""
    def section(document: dict, key: str) -> dict:
        value = document.get(key)
        return value if isinstance(value, dict) else {}

    saved_aux = section(current, "auxiliary")
    routes = [(config.get("model"), section(current, "model"), None), (config.get("delegation"), section(current, "delegation"), "delegation")]
    routes += [(block, section(saved_aux, task), task) for task, block in section(config, "auxiliary").items()]
    return [(block, saved.get("api_key"), task) for block, saved, task in routes if isinstance(block, dict)]


def _reads_elsewhere(refs, owner: dict, identity: str) -> bool:
    """Whether ``owner`` may send its credential to another endpoint than ``identity``; without a URL on both sides
    (delegation re-pointed at a named provider) that cannot be ruled out."""
    url = str(owner.get("base_url") or owner.get("url") or owner.get("api") or "").strip()
    return not (identity and refs.endpoint_identity(url) == identity)


def _route_entered_credentials(config: dict, target: Path, home: Path) -> tuple[dict[str, str], list[dict]]:
    """TAL-2304: the Agent's dashboard save, at this one boundary. A literal ``api_key`` this save enters or changes in
    ``model``, ``delegation`` or ``auxiliary.<task>`` is replaced in ``config`` by ``${NAME}`` under the Agent's own
    name (``config_secret_refs``) and returned for ``.env``; inline keys the save leaves alone and references stay.
    Refuses, before anything is written, a name another endpoint reads with a different key. Also returns the blocks
    whose name ``config.yaml`` on disk still routes to another endpoint (a fixed ``AUXILIARY_<TASK>_API_KEY`` or
    ``HERMES_DELEGATION_API_KEY`` re-pointed by this save): ``write_config`` publishes them keyless before ``.env``
    changes, so no reader ever pairs the new key with the old endpoint. Never touches ``os.environ``: names come from
    the Agent's helpers, the value goes through ``env_write``.
    """
    if not any(isinstance(block.get("api_key"), str) and block["api_key"].strip() for block, _, _ in _credential_routes(config, {})):
        return {}, []
    try:
        refs = importlib.import_module("hermes_cli.config_secret_refs")
    except ImportError as exc:  # a broken Agent: never leave an entered key inline in config.yaml
        raise RpcError("Cannot store the entered key without the Agent's credential references; repair the Agent "
                       "installation before saving a key.", condition="config_policy_unavailable") from exc
    current = read_config(target)["config"]
    updates: dict[str, str] = {}
    repointed: list[dict] = []
    with scoped_home(home, read_only=True):
        if not refs.refs_supported():  # Remote Config serves config.yaml to hosts that do not share this .env
            return {}, []
        env = importlib.import_module("hermes_cli.config").load_env()
        for block, saved, task in _credential_routes(config, current):
            value = block.get("api_key")
            if not isinstance(value, str) or not value.strip() or refs.is_env_reference(value) or value == saved:
                continue
            key, url = value.strip(), str(block.get("base_url") or "").strip()
            name = (refs.aux_api_key_env(task) if task else
                    refs.known_endpoint_key_env(config, url) or refs.endpoint_api_key_env(url))
            identity, changes = refs.endpoint_identity(url), env.get(name) not in (None, "", key)
            shared = any(owner is not block and _reads_elsewhere(refs, owner, identity) for owner in refs.env_reference_owners(config, name))
            if updates.get(name, key) != key or shared and changes:
                raise RpcError(f"Refusing to overwrite {name}: another endpoint in config.yaml reads it and it holds a different key.",
                               condition="config_write_refused")
            if changes and any(_reads_elsewhere(refs, owner, identity) for owner in refs.env_reference_owners(current, name)):
                repointed.append(block)
            updates[name] = key
            block["api_key"] = f"${{{name}}}"
    return updates, repointed


def _write_credentials(home: Path, updates: dict[str, str], *, dry_run: bool = False) -> None:
    """``env_write`` for a config save: its refusals (administrator-managed name, redacted mask, bad bytes) refuse the save."""
    try:
        env_write(home, updates, dry_run=dry_run)
    except InvalidParams as exc:
        raise RpcError(str(exc), condition="config_write_refused") from exc
    except RpcError as exc:
        if exc.data.get("condition") == "env_write_refused":
            raise RpcError(str(exc), condition="config_write_refused") from exc
        raise


def _publish_config(path: Path, target: Path, config: dict, before_replace=None) -> None:
    """Stage ``config`` beside ``target``, verify it, run ``before_replace``, then replace ``target`` atomically."""
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        replace = getattr(importlib.import_module("hermes_cli.config"), "atomic_config_replace", None)
    except Exception:  # noqa: BLE001
        # Operator config must remain writable even when Agent imports are broken.
        replace = None
    mode = None
    try:
        mode = target.stat().st_mode & 0o777
    except FileNotFoundError:
        pass
    fd, tmp = tempfile.mkstemp(dir=str(target.parent), prefix=".config_", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            if replace is not None:
                # Stage the original document so the Agent retains comments; check the real link before committing.
                try:
                    handle.write(_split_config_aliases(target.read_text(encoding="utf-8"), config))
                except FileNotFoundError:
                    pass
            else:
                parser = yaml_parser()
                handle.write(parser.safe_dump(config, sort_keys=False, allow_unicode=True,
                                              width=getattr(parser, "ROUNDTRIP_YAML_WIDTH", 2**31 - 1)))
            handle.flush()
            os.fsync(handle.fileno())
        if replace is not None:
            replace(Path(tmp), config)
        if mode is not None:
            os.chmod(tmp, mode)
        if not _same_config_value(read_config(Path(tmp))["config"], config):
            raise RpcError("Staged config.yaml does not match the requested values", condition="config_invalid")
        # A link retargeted while the temp file was being written would otherwise send the write to the wrong file.
        if _write_target(path) != target:
            raise RpcError(f"{path} was retargeted while config.yaml was being written; retry", condition="config_changed")
        if before_replace is not None:
            before_replace()
        _drop_other_access(tmp)
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def write_config(path: Path, config: dict, *, profile_home: Path | None = None, expected_version: str | None = None) -> dict:
    if not isinstance(config, dict):
        raise InvalidParams("config must be an object")
    if expected_version is not None and not isinstance(expected_version, str):
        raise InvalidParams("expected_version must be a string")
    assert_config_writable(profile_home)
    target = _write_target(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with _agent_config_lock(target):
        if expected_version is not None and config_version(path) != expected_version:
            raise RpcError("config.yaml changed since it was read; reload and retry", condition="config_changed")
        return _write_config_locked(path, target, config, profile_home)


def _write_config_locked(path: Path, target: Path, config: dict, profile_home: Path | None) -> dict:
    try:
        managed = managed_config()
    except Exception:  # noqa: BLE001
        raise RpcError("Cannot verify administrator config policy", condition="config_policy_unavailable") from None
    config = copy.deepcopy(config)
    if managed:
        _preserve_managed_leaves(config, read_config(target)["config"], managed)
    credentials, repointed = _route_entered_credentials(config, target, profile_home) if profile_home is not None else ({}, [])
    if credentials:
        # Every refusal before the first write; then a re-pointed route goes out keyless, the key lands in .env last
        # before the reference is published, so no state a reader can see pairs the new key with the old endpoint.
        _write_credentials(profile_home, credentials, dry_run=True)
        if repointed:
            references = [block.pop("api_key") for block in repointed]
            keyless = copy.deepcopy(config)
            for block, reference in zip(repointed, references):
                block["api_key"] = reference
            _publish_config(path, target, keyless)
    _publish_config(path, target, config, (lambda: _write_credentials(profile_home, credentials)) if credentials else None)
    return {"ok": True, "path": str(path)}


_ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_DISPLAY_MASK_MARKERS = frozenset({"***", "••••", "[redacted]", "<redacted>", "(redacted)", "redacted"})
_LEGACY_MASK_RE = re.compile(r"^.{4}(?:\.\.\.|…).{4}$")
_PASSWORD_NAME_RE = re.compile(r"(?:^|_)(?:password|passwd|passphrase)$")
_AUTH_TYPE_ENV_VARS = {
    "aws_sdk": (
        ("AWS_REGION", lambda d, var: f"{d.label} ({var})"),
        ("AWS_PROFILE", lambda d, var: f"{d.label} ({var})"),
    ),
    "vertex": (("VERTEX_CREDENTIALS_PATH", lambda d, var: f"{d.label} — service account JSON path (or use ADC)"),),
}


def _is_display_mask_sentinel(key: str, value: str) -> bool:
    """True when ``value`` is a display-only sentinel or bare redaction mask that must never overwrite a secret."""
    stripped = value.strip()
    lowered = stripped.lower()
    if lowered.startswith(("«redacted", "[redacted")) or lowered in _DISPLAY_MASK_MARKERS:
        return True
    if not _PASSWORD_NAME_RE.search(key.lower()) and _LEGACY_MASK_RE.fullmatch(stripped):
        return True
    return False


def _provider_catalog_env_metadata(optional_env_vars: dict) -> dict[str, dict]:
    """Derive provider env-var metadata from ``hermes_cli.provider_catalog`` without importing FastAPI routers."""
    try:
        from hermes_cli.provider_catalog import provider_catalog
    except Exception:  # noqa: BLE001
        return {}

    non_provider_keys = {
        k for k, v in optional_env_vars.items()
        if isinstance(v, dict) and v.get("category") and v.get("category") != "provider"
    }
    meta: dict[str, dict] = {}
    for d in provider_catalog():
        if d.tab != "keys":
            continue
        for index, env_var in enumerate(d.api_key_env_vars):
            if env_var in non_provider_keys or env_var in meta:
                continue
            meta[env_var] = {
                "provider": d.slug,
                "provider_label": d.label,
                "description": d.description,
                "url": d.signup_url or None,
                "is_password": True,
                "advanced": False,
                "category": "provider",
                "provider_primary": index == 0,
                "provider_order": d.order,
            }
        if d.base_url_env_var:
            meta.setdefault(
                d.base_url_env_var,
                {
                    "provider": d.slug,
                    "provider_label": d.label,
                    "description": f"{d.label} base URL override",
                    "url": None,
                    "is_password": False,
                    "advanced": True,
                    "category": "provider",
                    "provider_primary": False,
                    "provider_order": d.order,
                },
            )
        for var, describe in _AUTH_TYPE_ENV_VARS.get(d.auth_type, ()):
            existing = meta.get(var, {})
            meta[var] = {
                "provider": d.slug,
                "provider_label": d.label,
                "description": existing.get("description") or describe(d, var),
                "url": existing.get("url"),
                "is_password": False,
                "advanced": existing.get("advanced", True),
                "category": "provider",
                "provider_primary": False,
                "provider_order": d.order,
            }
    return meta


def env_catalog(home: Path) -> dict:
    """Return Agent environment-key catalog metadata, channel boundaries, managed locks and writer denylist.

    Never reads or returns plaintext secret values; the server merges masked profile state and owns grouping,
    ordering, and capabilities.
    """
    from hermes_cli import config as agent_config
    from hermes_cli.auth_external_process import env_writer_launch_denylist
    from hermes_cli.managed_scope import load_managed_env
    from hermes_cli.profile_channels import ChannelKeyIndex

    with scoped_home(home, load_plugins=False, recover_processes=False):
        optional_vars = agent_config.OPTIONAL_ENV_VARS
        catalog_meta = _provider_catalog_env_metadata(optional_vars)
        channel_index = ChannelKeyIndex(home)

        def row(var_name: str, info: dict) -> dict:
            cat_meta = catalog_meta.get(var_name) or {}
            url = info.get("url") if info.get("url") is not None else cat_meta.get("url")
            return {
                "key": var_name,
                "description": str(info.get("description") or cat_meta.get("description") or ""),
                "url": str(url) if isinstance(url, str) and url else None,
                "category": str(info.get("category") or cat_meta.get("category") or ""),
                "is_password": bool(info.get("password", cat_meta.get("is_password", False))),
                "advanced": bool(info.get("advanced", cat_meta.get("advanced", False))),
                "tools": [str(t) for t in (info.get("tools") or []) if isinstance(t, str)],
                "provider": cat_meta.get("provider") or None,
                "provider_label": cat_meta.get("provider_label") or None,
                "provider_primary": bool(cat_meta.get("provider_primary", False)),
                "provider_order": cat_meta.get("provider_order") if isinstance(cat_meta.get("provider_order"), int) else None,
                "channel_managed": channel_index.platform_for(var_name) is not None,
            }

        entries: list[dict] = []
        seen: set[str] = set()
        for var_name, info in optional_vars.items():
            if not isinstance(var_name, str) or not _ENV_NAME.match(var_name):
                continue
            seen.add(var_name)
            entries.append(row(var_name, info if isinstance(info, dict) else {}))
        for var_name in catalog_meta:
            if var_name in seen or not _ENV_NAME.match(var_name):
                continue
            seen.add(var_name)
            entries.append(row(var_name, {}))

        channel_managed_keys = sorted(k for k in channel_index.declared if channel_index.platform_for(k) is not None)
        channel_managed_prefixes = sorted({
            prefix
            for prefix, pid in channel_index._prefixes
            if not (pid in channel_index.shared and prefix in channel_index.shared[pid] and pid not in channel_index.shared_active)
        })
        managed_install = bool(agent_config.is_managed())
        managed_message = (
            " ".join(agent_config.format_managed_message("manage environment keys").split())
            if managed_install
            else None
        )
        managed_keys = sorted(str(k) for k in load_managed_env().keys())
        denylisted_keys = sorted(set(agent_config._ENV_VAR_NAME_DENYLIST) | set(env_writer_launch_denylist()))
        denylisted_prefixes = sorted(agent_config._ENV_VAR_NAME_DENY_PREFIXES)
        return {
            "entries": entries,
            "channel_managed_keys": channel_managed_keys,
            "channel_managed_prefixes": channel_managed_prefixes,
            "managed_install": managed_install,
            "managed_message": managed_message,
            "managed_keys": managed_keys,
            "denylisted_keys": denylisted_keys,
            "denylisted_prefixes": denylisted_prefixes,
        }


def _edit_env_assignments(path: Path, raw: bytes, changes: dict[str, str | None], defines) -> tuple[str, set[str]]:
    """``raw`` with every whole assignment of each key in ``changes`` removed as python-dotenv reads it (a quoted
    name, a quoted value over several lines; names matched by the Agent's ``defines``), and a set key written once
    where its first assignment stood, else at the end. Every other byte stays. Returns the text and the removed keys
    that had an assignment. Refuses a file that is not UTF-8, an assignment to a key that dotenv cannot read, and a
    result that still parses another value for a key."""
    from hermes_cli.dotenv_parser import parse_dotenv_bindings_text, parse_dotenv_text

    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise RpcError(f"{path} is not UTF-8 text, so it cannot be edited safely: change it by hand",
                       condition="env_write_refused") from None
    bom = "\ufeff" if text.startswith("\ufeff") else ""
    kept, found = [bom], set()
    for binding in parse_dotenv_bindings_text(text[len(bom):]):
        source = binding.original.string
        key = None if binding.key is None else next((k for k in changes if defines(f"{binding.key}=", k)), None)
        if binding.error:
            line = source.strip().split("\n", 1)[0]
            if malformed := next((k for k in changes if defines(line, k)), None):
                raise RpcError(f"{path} assigns {malformed} in a form dotenv cannot read: change it by hand",
                               condition="env_write_refused")
        if key is not None and not binding.error:
            lead = source[:len(source) - len(source.lstrip())]
            kept.append(lead[:lead.rfind("\n") + 1])  # the blank lines before it stay
            if changes[key] is not None and key not in found:
                kept.append(f"{key}={changes[key]}\n")
            found.add(key)
        else:
            kept.append(source)
    edited = "".join(kept)
    added = "".join(f"{key}={value}\n" for key, value in changes.items() if value is not None and key not in found)
    if added and edited.strip("\ufeff") and not edited.endswith(("\n", "\r")):
        edited += "\n"
    edited += added
    assigned = parse_dotenv_text(edited[len(bom):])
    for key, value in changes.items():
        if [v for name, v in assigned if defines(f"{name}=", key)] != ([] if value is None else [value]):
            raise RpcError(f"{path} could not be edited reliably for {key}: change it by hand",
                           condition="env_write_refused")
    return edited, found & {key for key, value in changes.items() if value is None}


def env_write(home: Path, updates, *, dry_run: bool = False, lifecycle: bool = False) -> dict:
    """Upsert ``updates`` into ``home``'s ``.env`` (``None`` removes a key) as whole dotenv assignments
    (``_edit_env_assignments``), under the lock the Agent's ``save_env_value`` / ``remove_env_value`` take, in one
    atomic replace.

    Unlike those two, nothing is published into ``os.environ``: other threads (a gateway spawn snapshotting the
    environment) must never see another profile's key, and ``runtime.env`` alone owns this process's environment.
    Values are trimmed and an empty one is skipped; a value the Agent would strip or quote is refused. Every key is
    checked against the Agent's refusals before the write, and the file ends 0600. When ``lifecycle`` is True, also
    reconciles Agent credential stores (config.yaml mirrors, credential_pool, and provider_models_cache) under a
    fresh scoped home without touching ``os.environ``.
    """
    if not isinstance(updates, dict) or not all(isinstance(k, str) and _ENV_NAME.match(k) and (v is None or isinstance(v, str)) for k, v in updates.items()):
        raise InvalidParams("updates must map variable names to strings or null")
    changes: dict[str, str | None] = {}
    for key, value in updates.items():
        if value is not None:
            value = value.strip()
            if not value:
                continue
            if _is_display_mask_sentinel(key, value):
                raise RpcError(
                    f"Refusing to save {key}: the value is a redacted display mask, not the credential. "
                    "Enter the real secret (or leave it unchanged).",
                    condition="env_write_refused",
                )
            if "\n" in value or "\r" in value:
                raise InvalidParams("API key must not contain newline characters.")
            # The Agent would strip non-ASCII and quote the rest; refused instead, so the running process and the
            # server's reader see exactly the bytes the file holds.
            if any(not "!" <= c <= "~" or c in "#\"'" for c in value):
                raise InvalidParams("API key must not contain spaces, quotes, '#' or non-ASCII characters.")
        changes[key] = value
    from hermes_cli import config as agent_config

    from hermes_cli.config_credential_values import refuse_redacted_env_value
    old_values: dict[str, str] = {}
    removed_from_env: set[str] = set()
    file_changed = False
    with scoped_home(home):
        for key, value in changes.items():
            # The Agent's .env write lock: a package-managed install or an administrator-managed key.
            refusal = agent_config.env_write_refusal(key, "remove" if value is None else "set")
            if refusal:
                raise RpcError(refusal, condition="env_write_refused")
            try:
                agent_config.validate_env_var_name_for_write(key)
            except ValueError as exc:
                raise RpcError(str(exc), condition="env_write_refused") from exc
            if value is not None:
                try:
                    refuse_redacted_env_value(key, value)
                except ValueError as exc:
                    raise RpcError(str(exc), condition="env_write_refused") from exc
        if dry_run:  # a caller that must refuse before its own first write
            return {"ok": True, "path": str(agent_config.get_env_path()), "changed": False, "removed_keys": []}
        try:
            agent_config.ensure_hermes_home()
            path = agent_config.get_env_path()
            with agent_config._env_write_lock(path):
                existed = path.exists()
                agent_config.invalidate_env_cache()
                if existed:
                    current_env = agent_config.load_env()
                    for key in changes:
                        if key in current_env:
                            old_values[key] = current_env[key]
                raw = path.read_bytes() if existed else b""
                text, removed_from_env = _edit_env_assignments(path, raw, changes, agent_config._env_line_defines_key)
                file_changed = text.encode("utf-8") != raw
                if file_changed:
                    agent_config._write_env_lines(path, [text], preserve_mode=existed, newline="")
        except TimeoutError as exc:
            raise RpcError(str(exc), condition="env_locked") from exc
        except ValueError as exc:
            raise RpcError(str(exc), condition="env_write_refused") from exc
        agent_config.invalidate_env_cache()
        if path.exists():
            os.chmod(path, 0o600)

    removed_keys: set[str] = set(removed_from_env)
    lifecycle_changed = False
    if lifecycle and changes:
        # Re-enter scoped_home so the Agent's secret scope sees the newly written .env without touching os.environ.
        with scoped_home(home):
            from hermes_cli import credential_lifecycle

            for key, value in changes.items():
                old_value = old_values.get(key)
                if value is None:
                    refs = credential_lifecycle.purge_env_credential_references(key)
                    scrubbed = credential_lifecycle._scrub_config_yaml_mirrors(old_value, None) if old_value else []
                    if refs.get("pool_pruned") or scrubbed:
                        removed_keys.add(key)
                        lifecycle_changed = True
                else:
                    if old_value and old_value != value:
                        scrubbed = credential_lifecycle._scrub_config_yaml_mirrors(old_value, value)
                        if scrubbed:
                            lifecycle_changed = True
                    providers = list(credential_lifecycle._providers_for_env_var(key))
                    if key == "OPENROUTER_API_KEY" and "openrouter" not in providers:
                        providers.append("openrouter")
                    if providers:
                        credential_lifecycle._for_each_provider(
                            providers, "hermes_cli.auth.unsuppress_credential_source", f"env:{key}"
                        )
                        credential_lifecycle._for_each_provider(providers, "agent.credential_pool.load_pool")
                        if old_value and old_value != value:
                            credential_lifecycle._for_each_provider(
                                providers, "hermes_cli.models.clear_provider_models_cache"
                            )
    return {
        "ok": True,
        "path": str(path),
        "changed": bool(file_changed or lifecycle_changed),
        "removed_keys": sorted(removed_keys),
    }


def reasoning_efforts(model: str, provider: str, base_url: str = "") -> dict:
    """Levels the Agent would offer for ``model`` on ``provider`` (``hermes_cli.main_provider_setup``), trimmed,
    lowercased, non-empty and unique in the Agent's order (TAL-2506): every caller ships this list as is.
    TAL-3247: when the Agent ships ``hermes_cli.reasoning_persistent``, narrows with ``filter_persistent`` using
    ``base_url`` and reports ``persistent_rejection`` when the route cannot take ``persistent``."""
    efforts: list[str] | None = None
    supports_reasoning: bool | None = None
    try:
        from hermes_cli.main_provider_setup import _main_model_reasoning_efforts

        efforts = _main_model_reasoning_efforts(model, provider)
    except Exception:  # noqa: BLE001
        log.debug("_main_model_reasoning_efforts(%r, %r) failed", model, provider, exc_info=True)
    try:
        from agent.models_dev import get_model_capabilities

        meta = get_model_capabilities(provider, model)
        if meta is not None:
            supports_reasoning = bool(getattr(meta, "supports_reasoning", False))
    except Exception:  # noqa: BLE001
        pass
    levels = list(dict.fromkeys(level for level in (str(e).strip().lower() for e in (efforts or [])) if level))
    rejection: str | None = None
    try:
        from hermes_cli.reasoning_persistent import filter_persistent, persistent_rejection
    except ImportError:
        pass
    else:
        url = base_url.strip() or None
        try:
            if levels:
                levels = list(filter_persistent(levels, provider, model, base_url=url))
            if "persistent" not in levels:
                rejection = persistent_rejection("persistent", provider, model, base_url=url)
        except Exception:  # noqa: BLE001
            log.debug("reasoning_persistent check(%r, %r, %r) failed", provider, model, url, exc_info=True)
            levels = [level for level in levels if level != "persistent"]
    return {"efforts": levels, "supports_reasoning": supports_reasoning, "persistent_rejection": rejection}


def personalities(config) -> list[dict]:
    """TAL-901: ``config``'s personalities as the Agent offers them (``hermes_cli.personality``), with its list preview
    and rendered prompt."""
    from hermes_cli.personality import available_personalities, describe_personality, render_personality_prompt

    if not isinstance(config, dict):
        raise InvalidParams("config must be a mapping")
    return [{"name": name, "description": describe_personality(value), "prompt": render_personality_prompt(value)} for name, value in available_personalities(config).items()]


def _reads_discussion_limit(key: str) -> bool:
    """TAL-1828: the Agent reads ``hosted_rooms.discussion.*`` by ``DiscussionLimits``'s fields, with no ``DEFAULT_CONFIG`` entry."""
    section, _, field = key.rpartition(".")
    if section != "hosted_rooms.discussion":
        return False
    try:
        from gateway.hosted_room_discussion import DiscussionLimits
    except ImportError:
        return False
    return field in {limit.name for limit in dataclasses.fields(DiscussionLimits)}


def _reads_phone_policy(key: str) -> bool:
    """TAL-2651: the Agent reads ``security.redact_phone_numbers`` in ``agent.redact_phone_policy``, with no ``DEFAULT_CONFIG`` entry."""
    if key != "security.redact_phone_numbers":
        return False
    try:
        from agent.redact_phone_policy import chat_keeps_phone_numbers  # noqa: F401
    except ImportError:
        return False
    return True


_UNDECLARED = object()


def _agent_default(key: str):
    """The dotted key's value in the installed Agent's ``DEFAULT_CONFIG``, or ``_UNDECLARED`` when it holds none."""
    from hermes_cli.config import DEFAULT_CONFIG

    node = DEFAULT_CONFIG
    for part in key.split("."):
        if not isinstance(node, dict) or part not in node:
            return _UNDECLARED
        node = node[part]
    return node


def declares_key(key: str) -> bool:
    """TAL-1825: whether the installed Agent reads a dotted key: its ``DEFAULT_CONFIG`` holds it, or a code default does (TAL-1828)."""
    return _agent_default(key) is not _UNDECLARED or _reads_discussion_limit(key) or _reads_phone_policy(key)


def agent_default(key: str):
    """TAL-3178: the key's JSON-safe ``DEFAULT_CONFIG`` value, ``None`` when undeclared there (v1.0.3 turned ``compression.prepare_ahead`` on)."""
    value = _agent_default(key)
    return None if value is _UNDECLARED else json.loads(json.dumps(value, default=str))


def register(registry) -> None:
    @registry.method("config.declares_key")
    def declares_key_(ctx: CallContext, params: dict) -> dict:
        key = str(params.get("key") or "")
        return {"declared": declares_key(key), "default": agent_default(key)}

    @registry.method("config.get", requires_agent=False)
    def get(ctx: CallContext, params: dict) -> dict:
        path = config_path_param(params)
        version = config_version(path)
        result = read_config(path)
        try:
            managed = managed_config()
        except Exception:  # noqa: BLE001 - raw config remains readable even on a broken Agent
            log.debug("Managed config unavailable")
            managed = None
        return {**result, "version": version, "resolved": resolved_config(profile_home_param(params), result["config"]), "managed": managed}

    @registry.method("config.set", requires_agent=False)
    def set_(ctx: CallContext, params: dict) -> dict:
        from .profiles import invalidate_skill_stats

        home = profile_home_param(params)
        try:
            return write_config(config_path_param(params), params.get("config"), profile_home=home,
                                expected_version=params.get("expected_version"))
        finally:
            invalidate_skill_stats(home)  # the disabled-skill set lives in config.yaml

    @registry.method("config.env_catalog")
    def env_catalog_(ctx: CallContext, params: dict) -> dict:
        return env_catalog(profile_home_param(params))

    @registry.method("config.env_write")
    def env_write_(ctx: CallContext, params: dict) -> dict:
        return env_write(profile_home_param(params), params.get("updates"), lifecycle=params.get("lifecycle") is True)

    @registry.method("models.reasoning_efforts", scoped=True)
    def efforts(ctx: CallContext, params: dict) -> dict:
        return reasoning_efforts(
            str(params.get("model") or ""),
            str(params.get("provider") or ""),
            str(params.get("base_url") or ""),
        )

    @registry.method("personalities.list")
    def personalities_(ctx: CallContext, params: dict) -> dict:
        return {"personalities": personalities(params.get("config"))}
