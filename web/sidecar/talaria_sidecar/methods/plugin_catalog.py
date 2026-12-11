"""Reviewed Agent catalog and disabled installs. Agent owns cache, scan and publication."""
from __future__ import annotations

from contextlib import nullcontext
import hashlib
import inspect
import json
import os
from pathlib import Path
import re
import secrets
import threading
import time

from ..errors import InvalidParams, RpcError

_DEFAULT_CATALOG_CACHE_LIMIT = 16 * 1024 * 1024

_receipts: dict[str, dict] = {}
_lock = threading.Lock()


def _agent():
    try:
        from hermes_cli import plugin_catalog as source, plugins_cmd as pc, plugins_cmd_catalog as native
        return source, pc, native
    except (ImportError, AttributeError):
        return None


def _refusal(entry, pc, native, *, removed_entries=None):
    try:
        if removed_entries is None:
            native.raise_if_removed(entry.name, entry.repo)
        else:
            from hermes_cli.plugin_catalog import match_removed
            if any(match_removed(value, removed_entries) for value in (entry.name, entry.repo)):
                return 'This plugin was removed from the catalog.'
        native._refuse_unsupported_catalog_platform(entry)
        from hermes_cli.plugins_manifest import requires_hermes_error
        reason = requires_hermes_error({'requires_hermes': entry.requires_hermes})
        if reason:
            return reason
        if not re.fullmatch(r'[a-f0-9]{40}', entry.sha):
            return 'The catalog has no immutable reviewed pin.'
    except pc.PluginOperationError as exc:
        return str(exc)
    return None


def _requirements(entry):
    caps = entry.capabilities
    values = []
    for label, items in [('Hermes', [entry.requires_hermes] if entry.requires_hermes else []),
                         ('Platforms', entry.platforms), ('Environment', caps.requires_env),
                         ('Tools', caps.provides_tools), ('Hooks', caps.provides_hooks),
                         ('Middleware', caps.provides_middleware)]:
        if items:
            values.append(f'{label}: {", ".join(items)}')
    return values + list(entry.known_issues)


def _held(record):
    """An install the user put on a commit with ``--ref``: only naming it in a terminal moves it."""
    from hermes_cli.plugins_auto_update import held_with_ref

    return held_with_ref(record)


def _can_update(entry, record, pc, native):
    block = record.get('catalog')
    return (isinstance(block, dict) and not _held(record) and not native.at_catalog_pin(block, entry.sha)
            and _refusal(entry, pc, native) is None)


def catalog_updates(records):
    """``{install dir: catalog pin}`` for catalog installs that can move to their catalog's pin."""
    agent = _agent()
    names = {key: record['catalog'].get('name') for key, record in records.items()
             if isinstance(record, dict) and isinstance(record.get('catalog'), dict)}
    if agent is None or not names:
        return {}
    source, pc, native = agent
    try:
        entries = {entry.name: entry for entry in source.load_catalog_live()}
        return {key: entries[name].sha for key, name in names.items()
                if name in entries and _can_update(entries[name], records[key], pc, native)}
    except Exception:  # noqa: BLE001  # A catalog failure offers no update; it must not hide the installed list.
        return {}


def catalog(query='', offset=0, limit=20):
    if not isinstance(query, str) or len(query) > 200 or type(offset) is not int or not 0 <= offset <= 10000 or type(limit) is not int or not 1 <= limit <= 50:
        raise InvalidParams('Invalid catalog search or page')
    agent = _agent()
    if agent is None:
        return {'supported': False, 'entries': [], 'total': 0, 'next_offset': None}
    source, pc, native = agent
    # Read authoritative installer metadata only. Native discovery may load plugins or adopt old records.
    metadata = pc._read_install_metadata()
    rows = []
    for entry in sorted(source.load_catalog_live(), key=lambda e: e.name)[:10000]:
        if query.casefold() not in ' '.join([entry.name, entry.description, entry.tier, entry.category]).casefold():
            continue
        matches = [(key, record) for key, record in metadata.items() if isinstance(record, dict)
                   and isinstance(record.get('catalog'), dict) and record['catalog'].get('name') == entry.name
                   and (pc._plugins_dir() / key).is_dir()]
        key, record = matches[0] if len(matches) == 1 else (None, {})
        refusal = _refusal(entry, pc, native)
        rows.append({'name': entry.name, 'title': entry.title or entry.name, 'description': entry.description,
                     'repo': entry.repo, 'sha': entry.sha, 'tier': entry.tier, 'category': entry.category,
                     'requirements': _requirements(entry), 'installed_key': key,
                     'installed_sha': str(record.get('revision') or '') or None,
                     'can_install': not matches and refusal is None, 'refusal': refusal,
                     'can_update': key is not None and refusal is None and _can_update(entry, record, pc, native)})
    end = offset + limit
    return {'supported': True, 'entries': rows[offset:end], 'total': len(rows), 'next_offset': end if end < len(rows) else None}


def _tree_digest(tree):
    # Git's mutable clone metadata is not part of the code being reviewed.
    digest = hashlib.sha256()
    count = total = 0
    for root, dirs, files in os.walk(tree, followlinks=False):
        base = Path(root)
        links = [name for name in dirs if (base / name).is_symlink()]
        dirs[:] = sorted(name for name in dirs if name not in {'.git', '__pycache__'} and name not in links)
        for name in sorted(files + links):
            path = base / name
            info = path.lstat()
            count += 1
            total += info.st_size
            if count > 10000 or total > 64 * 1024 * 1024:
                raise RpcError('The plugin tree exceeds the bounded review size.', condition='plugin_install_refused')
            digest.update(json.dumps([str(path.relative_to(tree)), info.st_mode, info.st_size]).encode() + b'\0')
            if path.is_symlink():
                digest.update(os.readlink(path).encode())
            else:
                with path.open('rb') as stream:
                    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                        digest.update(chunk)
    return digest.hexdigest()


def _staged_plugin_active(workspace, tree, target):
    staged_active = getattr(workspace, 'staged_plugin_active', None)
    if callable(staged_active):
        return bool(staged_active(tree, target))
    # agent-shim: staged-plugin-active
    enabled_dirs = workspace.enabled_plugin_dirs
    try:
        params = inspect.signature(enabled_dirs).parameters
    except (ValueError, TypeError):
        params = {}
    accepts_staged = 'staged' in params or any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values())
    dirs = enabled_dirs(installing=target, staged=tree) if accepts_staged else enabled_dirs(installing=target)
    return target.resolve() in {Path(p).resolve() for p in dirs}


def _accepts_capability_consent(native):
    # agent-shim: plugin-capability-consent
    try:
        params = inspect.signature(native.install_catalog_entry).parameters
    except (ValueError, TypeError):
        return False
    return 'capability_consent' in params or any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values())


def _capability_disclosure(manifest, raw_declared, cap_mod, pc):
    raw = cap_mod.capability_disclosure(manifest)
    if not isinstance(raw, dict):
        raise pc.PluginOperationError('The Agent did not return a valid capability disclosure.')
    disc_declared = [c for c in (raw.get('declared') or []) if isinstance(c, str)]
    raw_supported = raw.get('supported')
    disc_supported = [c for c in (raw_supported if isinstance(raw_supported, list) else disc_declared) if isinstance(c, str)]
    disc_unsupported = [c for c in (raw.get('unsupported') or []) if isinstance(c, str)]
    for cap in raw_declared:
        if cap not in disc_supported and cap not in disc_unsupported:
            disc_unsupported.append(cap)
    declared = list(dict.fromkeys([*disc_declared, *disc_supported, *disc_unsupported]))
    supported = list(dict.fromkeys(disc_supported))
    unsupported = list(dict.fromkeys(disc_unsupported))
    cap_hash = raw.get('hash')
    if not isinstance(cap_hash, str) or not cap_hash:
        raise pc.PluginOperationError('The Agent did not return a capability disclosure hash.')
    raw_descriptions = raw.get('descriptions') or {}
    descriptions = {c: str(raw_descriptions[c]) for c in supported if isinstance(raw_descriptions.get(c), str)}
    if unsupported:
        raise pc.PluginOperationError('The plugin declares capabilities this Agent cannot verify.')
    return {
        'declared': declared,
        'supported': supported,
        'unsupported': unsupported,
        'hash': cap_hash,
        'descriptions': descriptions,
        'can_grant': bool(supported and not unsupported),
    }


def _record_capability_consent(target, installed_manifest, key, entry_sha, capability_consent, pc, cap_mod, source_moved_types, refuse_changed):
    try:
        from hermes_cli.plugins_auto_update import plugin_update_lock
        lock_cm = plugin_update_lock(target)
    except (ImportError, AttributeError):
        lock_cm = nullcontext()
    with lock_cm:
        read_manifest = getattr(pc, '_read_manifest', None)
        published_manifest = read_manifest(target) if callable(read_manifest) else installed_manifest
        published_sha = entry_sha
        try:
            from hermes_cli.plugins_cmd_install import _installed_revision_for_consent
            resolved_sha = _installed_revision_for_consent(target, key)
            if isinstance(resolved_sha, str) and resolved_sha:
                published_sha = resolved_sha
        except (ImportError, AttributeError):
            pass
        validate_consent = getattr(cap_mod, 'validate_install_consent', None)
        if callable(validate_consent):
            try:
                validate_consent(published_manifest, published_sha, capability_consent)
            except source_moved_types:
                refuse_changed()
        approved = list(capability_consent['approved'])
        cap_mod.record_consent(key, approved, approved)


def install(name, consent_token=None, grant_capabilities=False):
    if (not isinstance(name, str) or not re.fullmatch(r'[a-z0-9_-]{1,64}', name)
            or (consent_token is not None and not isinstance(consent_token, str))
            or type(grant_capabilities) is not bool):
        raise InvalidParams('Choose a catalog name, without a URL or ref override')
    if grant_capabilities and not consent_token:
        raise InvalidParams('Granting capabilities requires a preview confirmation token')
    agent = _agent()
    if agent is None:
        raise RpcError('This Agent cannot install reviewed catalog plugins', condition='plugin_catalog_unsupported')
    source, pc, native = agent
    from hermes_constants import get_hermes_home
    from pm import workspace
    from pm.plugin_declarations import read_python_declaration
    from hermes_cli import plugin_capabilities as cap_mod
    VALID_CAPABILITY_IDS = cap_mod.VALID_CAPABILITY_IDS
    # agent-shim: plugin-capability-consent
    supports_cap_consent = (
        callable(getattr(cap_mod, 'capability_disclosure', None))
        and callable(getattr(cap_mod, 'record_consent', None))
        and _accepts_capability_consent(native)
    )
    source_moved_cls = getattr(pc, 'PluginSourceMoved', None)
    source_moved_types = (source_moved_cls,) if isinstance(source_moved_cls, type) and issubclass(source_moved_cls, BaseException) else ()

    with _lock:
        now = time.monotonic()
        for token in list(_receipts):
            if _receipts[token]['expires'] <= now:
                del _receipts[token]
        receipt = _receipts.pop(consent_token, None) if consent_token else None
    changed = 'Plugin confirmation expired or changed; review the plugin again.'
    def refuse_changed():
        raise RpcError(changed, condition='plugin_install_consent_changed')
    if consent_token and receipt is None:
        refuse_changed()
    if grant_capabilities and not supports_cap_consent:
        raise RpcError('This Agent does not support install-time host capability consent.', condition='plugin_install_refused')
    entry = next((e for e in source.load_catalog_live() if e.name == name), None)
    if entry is None:
        raise RpcError('This plugin is no longer in the catalog', condition='plugin_install_refused')
    identity = [str(get_hermes_home().resolve()), entry.to_dict()]
    if receipt and receipt['identity'] != identity:
        refuse_changed()
    refusal = _refusal(entry, pc, native)
    if refusal:
        return {'name': name, 'status': 'blocked', 'findings': refusal}
    capability_consent = None
    if receipt and grant_capabilities:
        receipt_caps = receipt.get('capabilities')
        if not isinstance(receipt_caps, dict) or not isinstance(receipt_caps.get('hash'), str) or not receipt_caps['hash']:
            refuse_changed()
        if receipt_caps.get('unsupported'):
            raise RpcError('The plugin declares capabilities this Agent cannot verify.', condition='plugin_install_refused')
        approved = [c for c in (receipt_caps.get('supported') or []) if isinstance(c, str)]
        if approved:
            capability_consent = {'sha': entry.sha, 'hash': receipt_caps['hash'], 'approved': approved}
    preview = {}
    findings = ''
    capabilities_info = None

    class ReviewNeeded(Exception):
        pass

    def check_tree(manifest, tree):
        nonlocal preview, findings, capabilities_info
        key = manifest.get('name')
        if not isinstance(key, str) or not key:
            raise pc.PluginOperationError('The plugin needs an explicit manifest name for reviewed installation.')
        target = pc._sanitize_plugin_name(key, pc._plugins_dir())
        if target.exists() or target.is_symlink():
            raise pc.PluginOperationError('This plugin is already installed; use its existing controls.')
        if _staged_plugin_active(workspace, tree, target):
            raise pc.PluginOperationError(
                'This plugin would activate immediately in the profile (already selected or enabled by default). '
                'Review or disable it in the profile before installing.'
            )
        from hermes_cli.plugins_manifest import requires_hermes_error
        reason = requires_hermes_error(manifest)
        if reason:
            raise pc.PluginOperationError(reason)
        raw_caps = manifest.get('capabilities')
        if raw_caps is None:
            raw_caps = []
        if not isinstance(raw_caps, list) or any(not isinstance(c, str) for c in raw_caps):
            raise pc.PluginOperationError('The plugin declares capabilities this Agent cannot verify.')
        raw_declared = list(dict.fromkeys(c.strip() for c in raw_caps))
        if any(c not in VALID_CAPABILITY_IDS for c in raw_declared):
            raise pc.PluginOperationError('The plugin declares capabilities this Agent cannot verify.')
        if supports_cap_consent:
            capabilities_info = _capability_disclosure(manifest, raw_declared, cap_mod, pc)
        else:
            # agent-shim: plugin-capability-consent
            capabilities_info = None
        deps = list(read_python_declaration(tree).install_requirements)
        preview = {
            'tree': _tree_digest(tree),
            'key': key,
            'dependencies': deps,
            'capabilities': raw_declared,
            **({'capability_hash': capabilities_info['hash'], 'supported_capabilities': capabilities_info['supported'],
                'unsupported_capabilities': capabilities_info['unsupported']} if capabilities_info is not None else {}),
        }
        if capabilities_info is not None and capabilities_info['supported']:
            capability_notice = 'Installs disabled. No dependency or sidecar permission is granted. Declared host capabilities are granted only if approved.'
            raw_cap_lines = []
        else:
            capability_notice = 'Installs disabled. No dependency, host capability or sidecar permission is granted.'
            raw_cap_lines = [f'Host capabilities, not granted: {", ".join(raw_declared)}'] if raw_declared else []
        findings = '\n'.join([f'{entry.name} · {entry.tier} · {entry.sha}', entry.repo, *_requirements(entry),
                              *([f'Python dependencies, not approved: {", ".join(deps)}'] if deps else []),
                              *raw_cap_lines,
                              capability_notice,
                              'Native Desktop contributions are unverified and do not run in Talaria.'])
        if not receipt:
            raise ReviewNeeded()
        if receipt['preview'] != preview:
            refuse_changed()
        if capability_consent is not None and (
            capabilities_info is None
            or capabilities_info['unsupported']
            or capabilities_info['hash'] != capability_consent['hash']
            or capabilities_info['supported'] != capability_consent['approved']
        ):
            refuse_changed()
        # Revalidate removal/repin immediately before the native scan/publication path.
        current = next((e for e in source.load_catalog_live() if e.name == name), None)
        if current is None or current.to_dict() != entry.to_dict():
            refuse_changed()
        native.raise_if_removed(entry.name, entry.repo)
        return []

    try:
        # Same native core as dashboard_install_plugin(enable=False), with its staging hook binding review.
        install_kwargs = {'capability_consent': capability_consent} if capability_consent is not None else {}
        target, installed_manifest, key = native.install_catalog_entry(entry, force=False, ref=entry.sha,
            allow_removed=False, assume_deps_consent=False, before_swap=check_tree, **install_kwargs)
        if capability_consent is not None:
            _record_capability_consent(
                target, installed_manifest, key, entry.sha, capability_consent,
                pc, cap_mod, source_moved_types, refuse_changed,
            )
        return {
            'name': name,
            'key': key,
            'status': 'installed',
            'enabled': False,
            **({'granted_capabilities': list(capability_consent['approved'])} if capability_consent is not None else {}),
        }
    except ReviewNeeded:
        pass
    except source_moved_types:
        refuse_changed()
    except pc.PluginScanBlocked as exc:
        return {'name': name, 'status': 'blocked', 'findings': str(exc)}
    except pc.PluginOperationError as exc:
        return {'name': name, 'status': 'blocked', 'findings': str(exc)}
    token = secrets.token_urlsafe(32)
    with _lock:
        if len(_receipts) >= 64:
            del _receipts[next(iter(_receipts))]
        _receipts[token] = {'identity': identity, 'preview': preview, 'capabilities': capabilities_info, 'expires': time.monotonic() + 300}
    return {
        'name': name,
        'status': 'needs_consent',
        'findings': findings,
        'consent_token': token,
        **({'capabilities': capabilities_info} if capabilities_info is not None else {}),
    }


def reviewed_importer(home):
    """Load only attested native structured APIs, sharing catalog identity and enablement policy."""
    import sys
    import types
    from . import dashboard_plugins
    reviewed = json.loads((Path(__file__).parents[2] / 'agent_importer.json').read_text())['revisions']
    # Older Agent config imports initialize files. Check the pure in-tree catalog before importing their command owner.
    try:
        from hermes_cli import plugin_catalog as source
        entry = next((e for e in source.load_catalog() if e.name == 'agent-importers'), None)
        if entry is None or entry.sha not in reviewed:
            return None
        # Each supported Agent release ships its own pin; admit only the one this Agent's catalog names.
        pin, hashes = entry.sha, reviewed[entry.sha]
    except (ImportError, AttributeError, OSError, ValueError):
        return None
    agent = _agent()
    if agent is None or not dashboard_plugins._supported():
        return None
    source, pc, native = agent
    try:
        from pm.workspace import enabled_plugin_dirs
        from hermes_cli.web_server_dashboard import _plugin_enable_sets_here
        enabled, disabled = _plugin_enable_sets_here()
        if not (Path(home) / 'plugins').is_dir():
            return None
        metadata = pc._read_install_metadata()
        matches = [(key, record) for key, record in metadata.items() if isinstance(record, dict)
                   and isinstance(record.get('catalog'), dict) and record['catalog'].get('name') == 'agent-importers']
        if len(matches) != 1:
            return None
        key, record = matches[0]
        root = pc._sanitize_plugin_name(key, Path(home) / 'plugins')
        # Admission must not fetch or populate the profile's live catalog cache on a preview.
        cache_limit = getattr(source, '_MAX_LIVE_BYTES', _DEFAULT_CATALOG_CACHE_LIMIT)
        cached = dashboard_plugins._read(Path(home), 'cache/plugin-catalog.json', cache_limit, anchor=Path(home))
        if cached is None and ((Path(home) / 'cache/plugin-catalog.json').exists() or (Path(home) / 'cache/plugin-catalog.json').is_symlink()):
            return None
        cached = json.loads(cached) if cached is not None else {}
        if not isinstance(cached, dict) or not isinstance(cached.get('entries', []), list):
            return None
        if any(e.get('name') == 'agent-importers' and e.get('sha') != pin for e in cached.get('entries', []) if isinstance(e, dict)):
            return None
        removed = source.load_removed_list() + source._removed_from_list(cached.get('removed'))
        if (entry is None or entry.sha != pin or _refusal(entry, pc, native, removed_entries=removed)
                or record.get('revision') != pin or record['catalog'].get('sha') != pin
                or record['catalog'].get('repo') != entry.repo
                or key not in enabled or key in disabled or root.resolve() not in {p.resolve() for p in enabled_plugin_dirs()}):
            return None
        bodies = {name: dashboard_plugins._read(root, name, anchor=Path(home)) for name in hashes}
        if any(body is None or hashlib.sha256(body).hexdigest() != hashes[name] for name, body in bodies.items()):
            return None
        # Compile verified bytes, never re-open a mutable plugin path or execute its entry point.
        package = '_talaria_reviewed_agent_importers'
        if package not in sys.modules:
            module = types.ModuleType(package)
            module.__path__ = []
            sys.modules[package] = module
            # Reviewed manifest order: a module's relative imports precede it.
            for name in (file.removesuffix('.py') for file in hashes if file.endswith('.py')):
                module = types.ModuleType(f'{package}.{name}')
                module.__package__ = package
                sys.modules[module.__name__] = module
                exec(compile(bodies[name + '.py'], f'<reviewed-agent-importers/{name}.py>', 'exec'), module.__dict__)
        bots = {agent: sys.modules[f'{package}.{name}'] for agent, name in (('grok-bot', 'grok_bot'), ('openbot', 'openbot'))}
        return sys.modules[package + '.importer'].AgentImporter, sys.modules[package + '.sync'], [pin, str(root), _tree_digest(root)], bots
    except (ImportError, AttributeError, OSError, ValueError, TypeError, RpcError):
        return None
