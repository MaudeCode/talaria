"""``providers.*`` and ``models.*``: the Agent's provider registry, credentials,
runtime resolution, model catalogs, and model metadata.

The WebUI's provider catalog logic (static tables, picker labels, caches)
moves to the TypeScript server; this namespace exposes the Agent primitives it
composes: ``hermes_cli.auth``, ``hermes_cli.models``, ``hermes_cli.runtime_provider``,
``agent.credential_pool``, ``agent.model_metadata``, ``agent.models_dev``.
"""

from __future__ import annotations

import contextvars
import importlib
import inspect
import json
import logging
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from .. import antigravity_usage
from ..errors import InvalidParams, RpcError
from ..home import open_state_db_readonly, profile_home_param, required_text, scoped_home
from ..rpc import CallContext, plain

log = logging.getLogger("talaria_sidecar.providers")


def auth_status(provider_id: str | None) -> dict:
    try:
        from hermes_cli.auth import get_auth_status
    except Exception as exc:  # noqa: BLE001
        raise RpcError(f"auth status unavailable: {exc}", condition="providers_unavailable") from exc
    try:
        status = get_auth_status(provider_id or None)
    except Exception as exc:  # noqa: BLE001
        log.debug("get_auth_status(%r) failed", provider_id, exc_info=True)
        return {"logged_in": False, "error": f"{type(exc).__name__}: {exc}"}
    return plain(status) if isinstance(status, dict) else {"logged_in": bool(status)}


def _user_module_name(label: str, home_key: str) -> str:
    """The Agent's module name for the provider package it discovers under *label*: its directory name, or
    ``<plugin>/<dir>`` for a package shipped inside a plugin."""
    import providers

    # Agent v1.0.8 and older take the plugin's directory and read only its name.  # agent-shim: provider-module-label
    takes_label = "label" in inspect.signature(providers._user_module_name).parameters
    return providers._user_module_name(label if takes_label else Path(label), home_key)


def _companion_plugin_dirs() -> dict[Path, str]:
    """``{directory: label}`` for the provider packages that enabled plugins of another kind ship inside themselves
    (``provides_model_providers``), leaving out the ones the profile disables on their own."""
    import providers

    packages = getattr(providers, "_companion_packages", None)  # Agent v1.0.8 and older load none.  # agent-shim: provider-module-label
    installed = providers._installed_plugins_dir()
    if packages is None or installed is None:
        return {}
    # The Agent records the plugin lists it read on the layer it is given, to rescan once they change: a throwaway
    # layer keeps this read off the live one.
    return {package.resolve(): f"{child.name}/{package.name}"
            for child in installed.iterdir()
            if child.is_dir() and not child.name.startswith(("_", ".")) and child.name != "model-providers"
            and not providers._declares_model_provider_kind(child)
            for package in packages(SimpleNamespace(), child) if not providers._plugin_disabled(package)}


def _discoverable_plugin_dirs(roots: dict[Path, str]) -> dict[Path, str]:
    """``{directory: label}`` for every provider plugin the Agent's per-home discovery may import, the enabled *roots*
    among them. A label is the directory's name as installed, which names the plugin's module.

    Discovery also loads disabled and manifest-less category plugins, so name and module collisions check them all.
    """
    import providers

    directories = {root: root.name for root in roots}
    for parent, flat in ((providers._user_plugins_dir(), False), (providers._installed_plugins_dir(), True)):
        if parent is not None:
            directories.update((child.resolve(), child.name) for child in parent.iterdir()
                               if child.is_dir() and not child.name.startswith(("_", "."))
                               and (not flat or (child.name != "model-providers" and providers._declares_model_provider_kind(child))))
    return directories | _companion_plugin_dirs()


def _hosted_plugin_profiles(roots: dict[Path, str]) -> dict[Path, list] | None:
    """Resolve enabled directories through the Agent's host metadata and scoped provider registry."""
    import providers
    from hermes_cli.plugin_isolation import ISOLATION_HOST, isolation_mode

    if isolation_mode() != ISOLATION_HOST:
        return None
    from hermes_cli.plugin_host_profiles import load_hosted_profiles
    from hermes_constants import get_hermes_home, hermes_home_key

    registered = {p.name: p for p in providers.list_providers() if providers.provider_source(p.name) == "user"}
    home_key = hermes_home_key(get_hermes_home())
    owners: dict[str, set[Path]] = {}
    for root, label in _discoverable_plugin_dirs(roots).items():
        try:
            # Reuse the Agent's cached extraction; provider ids need not match manifest or directory names.
            # Hosted proxies; a profile that cannot cross the host boundary is refused and owns nothing.
            hosted, _refused = load_hosted_profiles(root, _user_module_name(label, home_key))
            for name in (profile.name for profile in hosted):
                owners.setdefault(name, set()).add(root)
        except Exception:  # noqa: BLE001 - failed extraction keeps the manifest's not_loaded row
            log.debug("reading hosted provider plugin %s failed", root, exc_info=True)
    found: dict[Path, list] = {root: [] for root in roots}
    for name, profile in registered.items():
        origins = owners.get(name, set())
        if len(origins) == 1:
            root = next(iter(origins))
            if root in found:
                found[root].append(profile)
    return found


def _native_plugin_profiles(roots: dict[Path, str]) -> dict[Path, list]:
    """Resolve enabled directories through the Agent's own per-home registration ownership.

    That Agent imports each plugin from a frozen per-process copy, so module paths no longer lead back to the
    installed directory. Its home layer records which plugin base module owns each live registration and which
    generation of that plugin is current; a root owns exactly the current registrations its base module owns.
    """
    import providers

    layer = providers._home_layer()
    from hermes_constants import get_hermes_home, hermes_home_key

    home_key = hermes_home_key(get_hermes_home())
    with providers._HOME_LAYERS_LOCK:  # a plugin reload publishes owner, trees and registry together under it
        owner, trees, registry = dict(layer.owner), dict(layer.trees), dict(layer.registry)
    # The Agent names a plugin's module after its label alone: two discoverable directories sharing a label share
    # one owner, so neither owns it, even when only one of them is an enabled manifest.
    modules = {directory: _user_module_name(label, home_key) for directory, label in _discoverable_plugin_dirs(roots).items()}
    names = list(modules.values())
    shared = {base for base in names if names.count(base) > 1}
    bases = {root: modules[root] for root in roots}
    return {
        root: [registry[name] for name, owned_by in owner.items() if owned_by == base and base in trees and base not in shared and name in registry]
        for root, base in bases.items()
    }


def installed_plugin_profiles() -> list[tuple[str, Any]]:
    """``(manifest name, profile | None)`` for each enabled model-provider plugin installed in the scoped home, the ones
    shipped inside another plugin included.

    Bundled providers are built-ins, not plugins. Hosted profiles come from the Agent's scoped user registry and
    directory metadata; in-process profiles from the Agent's per-home registration ownership.
    ``None`` means the plugin could not be loaded or attributed: it failed to import, or its provider id or module
    name is ambiguous.
    """
    try:
        from hermes_cli.plugins_discovery import _get_disabled_plugins, _get_enabled_plugins, collect_directory_manifests, gate_manifest
    except Exception as exc:  # noqa: BLE001
        raise RpcError(f"plugin providers unavailable: {exc}", condition="plugins_unavailable") from exc
    disabled, enabled = _get_disabled_plugins(), _get_enabled_plugins()
    roots = {
        Path(m.path).resolve(): str(m.name)
        for m in collect_directory_manifests()
        if m.kind == "model-provider" and m.source == "user" and m.path and gate_manifest(m, disabled, enabled).enabled
    }
    import providers

    roots.update((package, providers._manifest_field(package, "name") or package.name) for package in _companion_plugin_dirs())
    if not roots:
        return []

    known = _hosted_plugin_profiles(roots)
    if known is None:
        known = _native_plugin_profiles(roots)
    return [(name, p) for root, name in roots.items() for p in (known[root] or [None])]


def _unavailable_plugin(provider_id: str) -> bool:
    """Whether a registered plugin lacks an enabled, unambiguous owner in this home."""
    import providers

    profile = providers.get_provider_profile(provider_id)
    if profile is None:
        return False
    if providers.provider_source(profile.name) != "user":
        return False
    return not any(p is profile for _name, p in installed_plugin_profiles())


def require_unambiguous_provider(requested: str | None) -> None:
    """Refuse a name whose Agent credential pool could combine different config records."""
    from hermes_cli import auth
    from hermes_cli.config import is_provider_enabled, load_config
    from hermes_cli.providers import normalize_provider

    config = load_config()
    model = config.get("model")
    selected = str(requested or "").strip().lower() or str((model.get("provider") if isinstance(model, dict) else "") or "").strip().lower()
    custom = selected.startswith("custom:")
    name = selected.removeprefix("custom:")
    canonical = normalize_provider(name)
    builtin = canonical in getattr(auth, "BUILTIN_PROVIDER_IDS", auth.PROVIDER_REGISTRY) or canonical == "openrouter"
    if not name or not builtin:
        return

    def normalized(value) -> str:
        return str(value or "").strip().lower().removeprefix("custom:")

    own = None
    claimants = []
    records = config.get("providers")
    for key, record in (records.items() if isinstance(records, dict) else []):
        if not isinstance(record, dict) or not is_provider_enabled(record):
            continue
        label = f"providers.{key}" if str(key).isidentifier() else f"providers[{key!r}]"
        if str(key).strip().lower() == name:
            own = label
        elif name in (normalized(key), normalized(record.get("name"))):
            claimants.append(label)
    legacy = config.get("custom_providers")
    for index, record in enumerate(legacy if isinstance(legacy, list) else []):
        if isinstance(record, dict) and normalized(record.get("name")) == name:
            claimants.append(f"custom_providers[{index}]")
    if (custom and own) or (not custom and claimants):
        records = [own or f"providers.{name}", *claimants]
        if custom and not claimants:
            records.append(f"providers[{selected!r}]")
        raise RpcError(f'Provider name conflict: {" and ".join(records)} both claim "{name}". Rename or remove one.', condition="provider_name_ambiguous")


def require_runtime_ownership(requested: str | None) -> None:
    """A process-wide Agent registry must not lend another home's plugin to this runtime."""
    require_unambiguous_provider(requested)
    if not requested:
        return
    try:
        if not _unavailable_plugin(requested.strip().lower()):
            return
    except Exception:  # noqa: BLE001 - an unverified plugin owner cannot authorize execution
        log.debug("runtime plugin ownership check failed", exc_info=True)
    raise RpcError("Requested provider is unavailable in this profile", condition="credential_missing")


def _setup_state(profile: Any) -> str:
    """The Agent's own setup verdict for a plugin provider, without spawning its CLI or reading its credentials."""
    try:
        status = auth_status(profile.name)
    except RpcError:
        return "unavailable"
    if status.get("error"):
        return "unavailable"
    if profile.auth_type == "external_process":
        if not status.get("configured"):
            return "missing_cli"
        # TAL-3211: a CLI that resolves but reports no verified sign-in needs its own login; an ``acp+tcp://`` endpoint
        # has no local CLI login to verify.
        endpoint = str(status.get("base_url") or "").startswith("acp+tcp://")
        return "needs_setup" if status.get("auth_verified") is False and not endpoint else "ready"
    if profile.auth_type in ("oauth_external", "oauth_device_code"):
        # The Agent's ``configured`` only means registered here; a pooled token, live or refreshable on use, means signed in.
        return "ready" if status.get("logged_in") or status.get("needs_refresh") else "needs_setup"
    return "ready" if status.get("logged_in") or status.get("configured") else "needs_setup"


def supports_device_login(profile: Any) -> bool:
    return all(callable(getattr(profile, hook, None)) for hook in ("start_device_login", "poll_device_login", "save_device_login"))


def _overrides_account_usage(profile: Any) -> bool:
    """Whether the provider overrides the Agent's no-op ``fetch_account_usage``, checked as the Agent's own dispatch does,
    without calling it. A hosted proxy's class carries only the hooks its plugin overrides."""
    from providers.base import ProviderProfile

    base = getattr(ProviderProfile, "fetch_account_usage", None)
    return base is not None and getattr(type(profile), "fetch_account_usage", base) is not base


def reads_antigravity_usage(profile: Any) -> bool:
    """TAL-3047: the third-party ``antigravity-acp`` plugin has no usage hook, so the sidecar reads agy's quota for it.
    A plugin release that adds the hook answers through it instead."""
    return str(getattr(profile, "name", "")).strip().lower() == antigravity_usage.PROVIDER and not _overrides_account_usage(profile)


def supports_account_usage(profile: Any) -> bool:
    return _overrides_account_usage(profile) or reads_antigravity_usage(profile)


def plugin_providers() -> list[dict]:
    """Sanitized rows for this profile's enabled model-provider plugins: identity and setup state, no paths or secrets."""
    rows = []
    for manifest_name, profile in installed_plugin_profiles():
        if profile is None:
            rows.append({"name": manifest_name, "display_name": manifest_name, "auth_type": "", "setup": "not_loaded"})
            continue
        name = str(profile.name).strip().lower()
        aliases = [alias for alias in (str(a).strip().lower() for a in profile.aliases) if alias]
        rows.append({"name": name, "display_name": str(profile.display_name or name).strip(), "auth_type": str(profile.auth_type), "setup": _setup_state(profile), "aliases": aliases})
        if supports_device_login(profile):
            rows[-1]["device_login"] = True
        if supports_account_usage(profile):
            rows[-1]["account_usage"] = True
    return rows + _left_core_rows()


def _left_core_rows() -> list[dict]:
    """Rows for providers this profile routes through that moved into a catalog plugin and that nothing registers now.

    The Agent's own table and selection predicate decide, so a custom endpoint under an old alias is not one of them. An
    installed plugin that registers nothing (disabled, or broken) cannot be installed again, so it offers no install.
    """
    try:
        from hermes_cli import left_core_migration as left
        from hermes_constants import get_hermes_home

        home = Path(get_hermes_home())
        rows = []
        for feature in left.LEFT_CORE:
            if not feature.providers:
                continue
            present = left.plugin_present(feature.plugin, home)
            for name in sorted(left.providers_selected(home, feature.providers)):
                if left.provider_left_core(name) or _unavailable_plugin(name):
                    offer = {"setup": "not_loaded"} if present else {"setup": "not_installed", "install_hint": feature.plugin}
                    rows.append({"name": name, "display_name": str(feature.label), "auth_type": "", **offer})
        return rows
    except Exception:  # noqa: BLE001 - the offer is advice; every other provider stays listed
        log.debug("left-core provider rows unavailable", exc_info=True)
        return []


def _plugin_catalog(provider_id: str) -> tuple[list[str], bool]:
    """Discovery for an installed plugin the Agent's catalog has no fetcher for: the profile's own listing, then its fallback.

    API-key plugins already get both from ``provider_model_ids`` with their key, so only keyless auth types list here.
    Like the Agent, the fallback list is a placeholder only when a listing was tried and declined.
    """
    for _name, profile in installed_plugin_profiles():
        if profile is None or str(profile.name).strip().lower() != provider_id.strip().lower():
            continue
        lists = bool(profile.supports_model_listing) and profile.auth_type != "api_key"
        try:
            live = profile.fetch_models(timeout=8.0) if lists else None
        except Exception:  # noqa: BLE001 - a broken plugin answers with its fallback catalog
            log.debug("fetch_models(%r) failed", provider_id, exc_info=True)
            live = None
        return [str(m) for m in (live or profile.fallback_models or ()) if m], lists and not live
    return [], False


def model_ids(provider_id: str, *, force_refresh: bool) -> tuple[list[str], bool]:
    """The Agent's catalog for a provider, and whether it is the curated placeholder for an unreachable one (TAL-799)."""
    try:
        from hermes_cli import models
    except Exception as exc:  # noqa: BLE001
        raise RpcError(f"model catalog unavailable: {exc}", condition="providers_unavailable") from exc
    try:
        if _unavailable_plugin(provider_id):
            return [], False
    except Exception:  # noqa: BLE001 - an unverified owner must not expose another plugin's models
        log.debug("plugin ownership check for %r failed", provider_id, exc_info=True)
        return [], False
    if force_refresh:
        # Since v1.0.4 the Agent revalidates its catalog manifest only on an explicit refresh, as its own surfaces do here.
        try:
            from hermes_cli.model_catalog import refresh_catalogs
            refresh_catalogs()
        except Exception:  # noqa: BLE001 - best-effort, as upstream; the listing still answers
            log.debug("refresh_catalogs failed", exc_info=True)
    try:
        ids = models.provider_model_ids(provider_id, force_refresh=force_refresh)
    except Exception:  # noqa: BLE001
        log.debug("provider_model_ids(%r) failed", provider_id, exc_info=True)
        ids = []
    fallback = isinstance(ids, models.CuratedFallbackModels)
    ids = [str(m) for m in (ids or []) if m]
    if ids:
        return ids, fallback
    try:
        return _plugin_catalog(provider_id)
    except RpcError:
        return [], False


def _window_usage_comparison(row: dict, model_ids: list[str]) -> dict | None:
    basis_id = row.get("usage_basis")
    basis_name = row.get("usage_basis_name")
    # Match the RPC schema's UTF-16 length limits without letting optional metadata break the catalog.
    for value, limit in ((basis_id, 128), (basis_name, 256)):
        if not isinstance(value, str) or not value.strip() or len(value.encode("utf-16-le", errors="surrogatepass")) > 2 * limit:
            return None
    native = row.get("usage_multipliers")
    if not isinstance(native, dict):
        return None
    # Hermes bounds the pre-rounded gateway ratio at 100,000. The range also excludes NaN and infinity.
    multipliers = {mid: value for mid in model_ids if type(value := native.get(mid)) in (int, float) and 0 < value <= 100_000}
    if not multipliers:
        return None
    return {"basis": {"model_id": basis_id, "name": basis_name}, "multipliers": multipliers}


def model_allowance_snapshot(provider_id: str, *, force_refresh: bool) -> dict:
    """Native picker metadata in this call's scoped home; no billing write or second usage poll."""
    if provider_id != "nous":
        return {}
    try:
        from hermes_cli.inventory import build_model_options_payload, load_picker_context
        from hermes_cli.model_picker_usage import nous_picker_usage
    except ImportError:
        return {"metadata_status": "unsupported"}
    try:
        payload = build_model_options_payload(load_picker_context(), refresh=force_refresh)
        row = next((r for r in payload.get("providers", []) if r.get("slug") == provider_id), {})
        pending = row.get("pricing_pending") is True or row.get("free_tier_pending") is True
        plan = row.get("plan_usage")
        fresh = nous_picker_usage() if isinstance(plan, dict) else None
        levels = row.get("usage_levels") or {}
        window = {}
        if isinstance(plan, dict) and "top_tier_model_ids" not in plan:
            plan = {**plan, "top_tier_model_ids": []}
            free = row.get("usage_free_models")
            models = row.get("models")
            # Completed window metadata covers the native catalog, including rows without a price multiplier.
            eligible = [mid for mid in models if isinstance(mid, str)] if isinstance(free, list) and isinstance(models, list) else []
            window["usage_window_model_ids"] = eligible
            known = set(eligible)
            levels = {mid: "free" for mid in free if isinstance(mid, str) and mid in known} if eligible else {}
            if not pending and fresh is not None and plan.get("kind") == "usage_window":
                comparison = _window_usage_comparison(row, eligible)
                if comparison is not None:
                    window["usage_comparison"] = comparison
        return {
            "metadata_status": "pending" if pending else "stale" if plan and fresh is None else "current",
            "plan_usage": plan if isinstance(plan, dict) else None,
            "usage_levels": {mid: level for mid, level in levels.items()
                             if isinstance(mid, str) and level in ("free", "low", "medium", "top_tier")},
            **window,
            "unavailable_model_ids": [mid for mid in row.get("unavailable_models", []) if isinstance(mid, str)] if not pending else [],
            "allowance_pending": pending,
            "free_tier": row.get("free_tier") if isinstance(row.get("free_tier"), bool) else None,
        }
    except Exception:  # noqa: BLE001 - unknown entitlement is not unavailability
        log.debug("native picker allowance unavailable", exc_info=True)
        return {"metadata_status": "error"}


def _requests_local_runtime(requested: str | None) -> bool:
    """Whether a resolution asks for the Agent's managed llama.cpp provider, picked the way the Agent picks it: the
    named provider, else the profile's, else ``HERMES_INFERENCE_PROVIDER``."""
    try:
        from hermes_cli.providers import LLAMACPP_ALIASES
        from hermes_cli.runtime_provider import resolve_requested_provider

        return resolve_requested_provider(requested) in LLAMACPP_ALIASES
    except Exception:  # noqa: BLE001 - an Agent without the local runtime
        return False


def _cli_login_refusal(exc: Exception) -> bool:
    """TAL-3211: the Agent's refusal of a CLI provider whose CLI is missing or whose pooled logins are all signed out;
    its message names the CLI's own install or sign-in step, so it is no missing API key."""
    try:
        from hermes_cli.auth_constants import CLI_LOGIN_REFUSAL_CODES, AuthError
    except Exception:  # noqa: BLE001 - the failure being classified must surface, not this lookup's
        return False
    return isinstance(exc, AuthError) and exc.code in CLI_LOGIN_REFUSAL_CODES


def runtime_failure(exc: Exception, requested: str | None, message: str | None = None) -> RpcError:
    """The typed error for a runtime that did not resolve. The local llama.cpp provider has no credential to add: it
    fails because its server is off or still starting, and the Agent's message says which (TAL-798). A CLI provider's
    sign-in refusal is ``cli_login_required``."""
    condition = ("local_runtime_unavailable" if _requests_local_runtime(requested)
                 else "cli_login_required" if _cli_login_refusal(exc) else "credential_missing")
    return RpcError(message or str(exc), condition=condition, data={"error_type": type(exc).__name__})


def local_models() -> dict:
    """The Agent's managed llama.cpp runtime (TAL-798): the downloaded GGUFs, selectable before its server runs (a turn
    on one boots it), and the endpoint the running server recorded. An Agent without the local runtime lists none."""
    try:
        from hermes_cli.local_runtime.bootstrap import staged_model_ids
        from hermes_cli.providers import LLAMACPP_PROVIDER_ID
    except Exception:  # noqa: BLE001 - predates the local runtime
        return {"provider_id": "", "models": [], "current_endpoint": None}
    try:
        models = [str(m) for m in staged_model_ids() if m]
    except Exception:  # noqa: BLE001 - an unreadable models directory lists none
        log.debug("staged_model_ids failed", exc_info=True)
        models = []
    endpoint = None
    try:
        from hermes_cli.local_runtime.endpoint import _state_endpoint

        state = _state_endpoint()
        endpoint = str(state["base_url"]) if state else None
    except Exception:  # noqa: BLE001 - no recorded server
        log.debug("local runtime endpoint failed", exc_info=True)
    return {"provider_id": str(LLAMACPP_PROVIDER_ID), "models": models, "current_endpoint": endpoint}


def context_window_source(marker: str, *args: Any, **kwargs: Any) -> str | None:
    """TAL-1908: the Agent's own ``pinned`` or ``fallback`` label for a window from ``agent.context_pin``; None for a
    detected limit, or an Agent without the marker."""
    try:
        value = getattr(importlib.import_module("agent.context_pin"), marker)(*args, **kwargs)
    except Exception:  # noqa: BLE001 - an Agent without the marker shows no label
        log.debug("%s unavailable", marker, exc_info=True)
        return None
    return value if value in ("pinned", "fallback") else None


def context_probe_key(provider: str, base_url: str) -> str:
    """The key a context-window probe of ``base_url`` sends: the Agent's metadata-only selection for the profile's
    configured main endpoint (``main_endpoint_key_for``), else "" (keyless).

    Never ``resolve_runtime_provider``: that selects for inference, so a metadata read would count or rotate a pool
    row, build a ``key_cmd`` source and deliver a left-core plugin. The selector picks the row a pool would use
    without recording it and yields "" for a credential source or any URL other than ``model.base_url``. A route
    other than the main one or a failed read stays keyless rather than guessing ownership.
    """
    from hermes_cli.config import load_config
    from hermes_cli.runtime_provider_custom import main_endpoint_key_for

    try:
        model_cfg = load_config().get("model")
        if not isinstance(model_cfg, dict) or provider.strip().lower() not in ("", str(model_cfg.get("provider") or "").strip().lower()):
            return ""
        key = main_endpoint_key_for(model_cfg, base_url)
    except (Exception, SystemExit):  # noqa: BLE001 - the config backend's outage is a SystemExit; a probe goes keyless
        log.debug("context-window probe key unavailable", exc_info=True)
        return ""
    return key if isinstance(key, str) else ""


def context_length(model: str, *, base_url: str, api_key: str, provider: str, config_context_length: int | None) -> int | None:
    try:
        from agent.model_metadata import get_model_context_length
    except Exception as exc:  # noqa: BLE001
        raise RpcError(f"model metadata unavailable: {exc}", condition="providers_unavailable") from exc
    try:
        value = get_model_context_length(model, base_url=base_url or "", api_key=api_key or "", config_context_length=config_context_length, provider=provider or "")
    except Exception:  # noqa: BLE001
        log.debug("get_model_context_length(%r) failed", model, exc_info=True)
        return None
    try:
        return int(value) if value else None
    except (TypeError, ValueError):
        return None


def estimate_tokens(messages: list) -> int:
    try:
        from agent.model_metadata import estimate_messages_tokens_rough
    except Exception as exc:  # noqa: BLE001
        raise RpcError(f"model metadata unavailable: {exc}", condition="providers_unavailable") from exc
    try:
        return int(estimate_messages_tokens_rough(list(messages or [])) or 0)
    except Exception:  # noqa: BLE001
        log.debug("estimate_messages_tokens_rough failed", exc_info=True)
        return 0


def selection_warnings(home: Path, params: dict) -> dict:
    """Read-only guard decision; never builds or evicts an Agent and never selects inference credentials.

    The route is the server's (``base_url`` from the same inputs ``models.context_length`` reads) and the key is the
    metadata-only ``context_probe_key``: ``resolve_runtime_provider`` would count or rotate a pool row, build a
    ``key_cmd`` source and deliver a left-core plugin on every check (TAL-2616). The switch itself selects for real.
    """
    from . import chat
    try:
        from hermes_cli.config import load_config
        from hermes_cli.model_selection_guards import SelectionContext, selection_context_for_agent, selection_warnings as warnings
    except ImportError as exc:
        raise RpcError("Model selection warnings are unavailable in this Agent", condition="unsupported") from exc

    model = str(params["model"])
    require_runtime_ownership(params.get("provider"))
    configured = load_config().get("model")
    provider = str(params.get("provider") or (configured.get("provider") if isinstance(configured, dict) else "") or "")
    base_url = str(params.get("base_url") or "")
    tokens = params.get("context_tokens")
    if not tokens:
        with chat._AGENT_CACHE_LOCK:
            entry = chat._AGENT_CACHE.get(params["session_id"])
            if entry and Path(entry[2]).resolve() == home.resolve():
                context = selection_context_for_agent(entry[0])
                tokens = context.context_tokens if context else None
    if not tokens and (home / "state.db").exists():
        from agent.usage_anchor import persisted_anchor_tokens

        # SessionDB opens and migrates its database. The guard needs only this read-only accessor.
        with open_state_db_readonly(home / "state.db") as db:
            row = db.execute("SELECT model_config FROM sessions WHERE id=?", (params["session_id"],)).fetchone()
            config = json.loads(row[0] or "{}") if row else {}
            reader = SimpleNamespace(get_session_model_config_value=lambda sid, key, default=None: config.get(key, default))
            tokens = persisted_anchor_tokens(reader, params["session_id"], params.get("messages", []))
    # A same-model pick on another provider still abandons the previous route's prompt cache.
    current = params.get("current_model") if params.get("current_provider") == params.get("provider") else None
    context = SelectionContext(context_tokens=tokens, current_model=current)
    result = warnings(model, provider=provider, base_url=base_url, api_key=context_probe_key(provider, base_url), selection_context=context)
    return {"warnings": [plain(w) for w in result], "context_tokens": tokens or None, "provider": provider, "base_url": base_url}


_POOL_READ_ONLY = contextvars.ContextVar("talaria_pool_read_only", default=False)
_POOL_GUARD_LOCK = threading.Lock()


def _read_only_pool_picks() -> None:
    """TAL-2655: inside ``_POOL_READ_ONLY``, ``CredentialPool.select`` answers the Agent's own ``choose``: the same pick,
    never counted, rotated, refreshed or saved. Every other caller, in this context or another, keeps ``select``.
    The static check resolves through ``select``, which rotates a ``round_robin`` pool and bumps its counts in
    auth.json. Installed once; every supported Agent has ``choose``."""
    from agent.credential_pool import CredentialPool

    with _POOL_GUARD_LOCK:
        if getattr(CredentialPool.select, "talaria_read_only", False):
            return
        select = CredentialPool.select

        def guarded(self, *args, **kwargs):
            return self.choose(*args, **kwargs) if _POOL_READ_ONLY.get() else select(self, *args, **kwargs)

        guarded.talaria_read_only = True
        CredentialPool.select = guarded


def fallback_check() -> dict:
    """TAL-2655: the profile's effective fallback chain (``fallback_providers``, then legacy ``fallback_model``) through
    the Agent's static ``hermes fallback check``, in chain order. ``run_checks`` holds plugin installs and sends no
    request; ``_read_only_pool_picks`` keeps it off the pool's counters. Runs under the call's ``scoped_home``."""
    from hermes_cli.config import load_config_readonly
    from hermes_cli.fallback_check import run_checks
    from hermes_cli.fallback_config import get_fallback_chain

    _read_only_pool_picks()
    token = _POOL_READ_ONLY.set(True)
    try:
        results = run_checks(get_fallback_chain(load_config_readonly() or {}), live=False)
    finally:
        _POOL_READ_ONLY.reset(token)
    return {"entries": [
        {"provider": r.provider, "model": r.model, "configured": bool(r.configured), "auth_ready": bool(r.auth_ready), "ready": bool(r.ready),
         "error_class": str(r.error_class or ""), "error": str(r.error or "")} for r in results]}


def parse_switch_args(args: str) -> dict:
    """The Agent's one `/model` parser (TAL-1814)."""
    from hermes_cli.model_switch import parse_model_switch_args

    request = parse_model_switch_args(args)
    flags = (("--global", request.is_global), ("--once", request.is_once))
    return {
        "target": request.target, "provider": request.explicit_provider or None, "reset": request.is_reset,
        "reasoning": request.reasoning_effort or None,
        "errors": request.error_messages(), "unsupported_flags": [flag for flag, used in flags if used],
    }


def register(reg) -> None:
    @reg.method("models.parse_switch_args")
    def parse_switch(ctx: CallContext, params: dict) -> dict:
        if not isinstance(params.get("args"), str):
            raise InvalidParams("args is required")
        return parse_switch_args(params["args"])

    @reg.method("models.selection_warnings")
    def selection(ctx: CallContext, params: dict) -> dict:
        if not params.get("model") or not params.get("session_id"):
            raise InvalidParams("model and session_id are required")
        home = profile_home_param(params)
        with scoped_home(home):
            return selection_warnings(home, params)

    @reg.method("models.speed_tiers")
    def speed_tiers(ctx: CallContext, params: dict) -> dict:
        from ..speed import supported_speed_tiers

        routes = params.get("routes")
        if not isinstance(routes, list) or any(not isinstance(route, dict) or not route.get("model") for route in routes):
            raise InvalidParams("routes must contain model routes")
        with scoped_home(profile_home_param(params)):
            return {"tiers": [supported_speed_tiers(str(route["model"]), str(route.get("provider") or ""), str(route.get("base_url") or "")) for route in routes]}

    @reg.method("providers.nous_account")
    def nous_account_(ctx: CallContext, params: dict) -> dict:
        from . import nous_account
        home = profile_home_param(params)
        with scoped_home(home):
            return {"nous_account": nous_account.read(home)}

    @reg.method("providers.auth_status", scoped=True)
    def auth(ctx: CallContext, params: dict) -> dict:
        return {"status": auth_status(params.get("provider"))}

    @reg.method("providers.model_ids")
    def ids(ctx: CallContext, params: dict) -> dict:
        provider = required_text(params, "provider")
        with scoped_home(profile_home_param(params)):
            ids, fallback = model_ids(provider, force_refresh=bool(params.get("force_refresh", False)))
            return {"provider": provider, "model_ids": ids, "fallback": fallback,
                    **model_allowance_snapshot(provider, force_refresh=bool(params.get("force_refresh", False)))}

    @reg.method("providers.local_models", scoped=True)
    def local(ctx: CallContext, params: dict) -> dict:
        return local_models()

    @reg.method("providers.fallback_check")
    def fallback_check_(ctx: CallContext, params: dict) -> dict:
        with scoped_home(profile_home_param(params), recover_processes=False):
            return fallback_check()

    @reg.method("models.context_length")
    def ctx_len(ctx: CallContext, params: dict) -> dict:
        model = required_text(params, "model")
        base_url, provider, pin = str(params.get("base_url") or ""), str(params.get("provider") or ""), params.get("config_context_length")
        with scoped_home(profile_home_param(params)):
            api_key = context_probe_key(provider, base_url)
            value = context_length(model, base_url=base_url, api_key=api_key, provider=provider, config_context_length=pin)
            source = context_window_source("context_window_marker", value, pin, model=model, provider=provider, base_url=base_url) if value else None
        return {"model": model, "context_length": value, "context_window_source": source}

    @reg.method("models.estimate_tokens", requires_agent=True)
    def estimate(ctx: CallContext, params: dict) -> dict:
        messages = params.get("messages")
        if not isinstance(messages, list):
            raise InvalidParams("messages must be a list")
        return {"tokens": estimate_tokens(messages)}
