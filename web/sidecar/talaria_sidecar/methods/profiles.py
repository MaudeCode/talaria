"""``profiles.*``: Hermes profile inventory and lifecycle (ported from api/profiles.py).

The server owns the active-profile cookie, ``active_profile`` file reads,
isolated-profile mode, and profile-home resolution. The sidecar owns what
needs Agent code: the profile rows (model/provider/gateway/skill counts),
create/seed/delete through ``hermes_cli.profiles``, and the runtime env.
"""

from __future__ import annotations

import logging
import os
import re
import shutil
import threading
import time
from collections import OrderedDict
from pathlib import Path

from .. import agent_store
from ..errors import InvalidParams, RpcError
from ..home import profile_home_param, scoped_home
from ..rpc import CallContext
from .config import yaml_parser

log = logging.getLogger("talaria_sidecar.profiles")
_PROFILE_ID_RE = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_AVATAR_EXTS = ("png", "jpg", "webp")
# The Agent's ``INTERNAL_LISTING_SOURCES``: worker sessions are never a profile's conversation.
_INTERNAL_SOURCES = ("kanban", "tool", "oneshot")


def _yaml_load(path: Path):
    """A YAML mapping, or None when the file is absent or malformed; a missing parser raises ``yaml_unavailable``."""
    if not path.exists():
        return None
    parser = yaml_parser()
    try:
        data = parser.safe_load(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return None
    return data if isinstance(data, dict) else None


def skills_stats(profile_dir: Path) -> tuple[int, int]:
    """(enabled, compatible) counts parsed from every SKILL.md under the profile."""
    skills_dir = profile_dir / "skills"
    if not skills_dir.is_dir():
        return (0, 0)
    from agent.skill_utils import get_disabled_skill_names, iter_skill_index_files, parse_frontmatter, skill_matches_platform
    try:
        from tools.skill_revocation import revoked_skills
    except ImportError:  # Agent v1.0.8 and older revoke nothing  # agent-shim: skill-revocation
        revoked_skills = None

    # The Skills page's own rule (``skills.list``): global ∪ webui lists with managed pins, read from this profile.
    with scoped_home(profile_dir, read_only=True):
        disabled = get_disabled_skill_names("webui")
        files = list(iter_skill_index_files(skills_dir, "SKILL.md"))
        revoked = revoked_skills(files, profile_dir) if revoked_skills else {}

    seen: set[str] = set()
    enabled = compatible = 0
    for skill_md in files:
        if str(skill_md) in revoked:
            continue
        try:
            frontmatter, _ = parse_frontmatter(skill_md.read_text(encoding="utf-8")[:4000])
            if not skill_matches_platform(frontmatter):
                continue
            name = frontmatter.get("name", skill_md.parent.name)[:64]
            if name in seen:
                continue
            seen.add(name)
            compatible += 1
            if name not in disabled:
                enabled += 1
        except Exception:  # noqa: BLE001
            continue
    return enabled, compatible


# TAL-1578: ``skills_stats`` walks and parses the whole skill tree, and every profile row and isolated-mode inventory
# asks for it. One count per canonical home is reused for ``_STATS_TTL`` seconds (a monotonic clock), concurrent misses
# for one home share one walk, and Talaria's own skill/config/profile writes call ``invalidate_skill_stats``. A Hermes
# CLI or filesystem edit shows up on the first read after the window. A walk raced by an invalidation never publishes.
_STATS_TTL = 30.0
_STATS_MAX = 64
_stats_clock = time.monotonic
_stats_lock = threading.Lock()
_stats: OrderedDict[str, tuple[float, tuple[int, int]]] = OrderedDict()
_stats_flights: dict[str, threading.Event] = {}


def cached_skills_stats(profile_dir: Path) -> tuple[int, int]:
    key = os.path.realpath(profile_dir)
    while True:
        with _stats_lock:
            hit = _stats.get(key)
            if hit is not None and _stats_clock() - hit[0] < _STATS_TTL:
                _stats.move_to_end(key)
                return hit[1]
            flight = _stats_flights.get(key)
            if flight is None:
                flight = _stats_flights[key] = threading.Event()
                started = _stats_clock()
                break
        flight.wait()
    try:
        value = skills_stats(profile_dir)
        with _stats_lock:
            if _stats_flights.get(key) is flight:
                _stats[key] = (started, value)
                _stats.move_to_end(key)
                while len(_stats) > _STATS_MAX:
                    _stats.popitem(last=False)
        return value
    finally:
        with _stats_lock:
            if _stats_flights.get(key) is flight:
                del _stats_flights[key]
        flight.set()


def invalidate_skill_stats(profile_dir: Path) -> None:
    """Forget the home's count and fence off any walk in flight; its waiters start a fresh one."""
    key = os.path.realpath(profile_dir)
    with _stats_lock:
        _stats.pop(key, None)
        flight = _stats_flights.pop(key, None)
    if flight is not None:
        flight.set()


def _visible(profile_dir: Path) -> bool:
    data = _yaml_load(profile_dir / "profile.yaml")
    return not (isinstance(data, dict) and data.get("visible") is False)


def _bounded(value, limit: int) -> str:
    """One printable line of at most ``limit`` characters; anything but a string reads as empty."""
    if not isinstance(value, str):
        return ""
    text = " ".join("".join(c if c.isprintable() else " " for c in value).split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "\u2026"


def bot_identity(home: Path) -> dict:
    """The presentation-only Bot Mode identity from ``profile.yaml`` and ``assets/``; never the raw ``ui_meta``."""
    meta = _yaml_load(home / "profile.yaml") or {}
    ui_meta = meta.get("ui_meta") if isinstance(meta.get("ui_meta"), dict) else {}
    bots = ui_meta.get("hermes-bots") if isinstance(ui_meta.get("hermes-bots"), dict) else {}
    title = _bounded(bots.get("title"), 80)
    return {
        # Bot Mode's roster name (``ui_meta['hermes-bots'].title``) wins over the profile's own display name (TAL-2093).
        "display_name": title or _bounded(meta.get("display_name"), 80), "display_name_overridden": bool(title),
        "description": _bounded(meta.get("description"), 280), "has_avatar": any((home / "assets" / f"avatar.{ext}").is_file() for ext in _AVATAR_EXTS),
    }


def canonical_bot_chat(home: Path) -> dict | None:
    """The profile's canonical Bot Chat: its session titled exactly ``Bot Chat`` (Bot Mode's registry) and live
    compression tip, read through a read-only handle. Missing, unreadable, archived, worker-owned, or an Agent
    without Bot Mode answers None; the gateway's resurrection of accidental archives is a write and stays there."""
    db_path = home / "state.db"
    if not db_path.is_file():
        return None
    try:
        with agent_store.reader(home) as db:
            found = agent_store.canonical_bot_chat_row(db)
            if found is None:
                return None
            title, row = found
            if row.get("title") != title or row.get("archived") or str(row.get("source") or "").strip().lower() in _INTERNAL_SOURCES:
                return None
            session_id = str(row["id"])
            return {"session_id": session_id, "tip_session_id": str(agent_store.compression_tip(db, session_id) or session_id)}
    except Exception:  # noqa: BLE001
        log.debug("canonical Bot Chat lookup failed for %s", db_path, exc_info=True)
        return None


GATEWAY_RUNNING_MODES = ("own", "served")


def gateway_mode(home: Path, name: str, is_default: bool) -> str:
    """The profile's gateway under the host multiplexer (TAL-805): ``served`` by the live host gateway, ``own`` gateway
    process, ``parked`` (``hermes -p X gateway stop`` left its marker and nothing runs; the marker records intent, so a
    live ``--force`` gateway still counts, as in ``hermes -p X gateway status``), ``standalone`` (opted out of the host and
    not running), else ``stopped``. The default profile is the host itself.
    A helper that is missing or fails is unknown and answers no, except the parked check, which fails closed to
    ``stopped``."""
    from hermes_cli import profiles as agent

    def probe(helper: str, arg) -> bool | None:
        try:
            return bool(getattr(agent, helper)(arg))
        except Exception:  # noqa: BLE001
            log.debug("gateway mode probe %s failed for %s", helper, home, exc_info=True)
            return None

    def asks(helper: str, arg) -> bool:
        return probe(helper, arg) is True

    named = not is_default
    parked = probe("profile_is_parked", home) if named else False
    if parked is None:
        return "stopped"
    if named and asks("_served_by_running_multiplexer", name):
        return "served"
    if asks("_check_gateway_running", home):
        return "own"
    if parked:
        return "parked"
    if named and asks("profile_is_standalone", home):
        return "standalone"
    return "stopped"


def _row(home: Path, name: str, is_default: bool) -> dict:
    from hermes_cli.profiles import _read_config_model

    try:
        model, provider = _read_config_model(home)
    except Exception:  # noqa: BLE001
        model, provider = None, None
    mode = gateway_mode(home, name, is_default)
    enabled, total = cached_skills_stats(home)
    return {
        "name": name, "path": str(home), "is_default": is_default, "gateway_running": mode in GATEWAY_RUNNING_MODES, "gateway_mode": mode,
        "model": model, "provider": provider,
        "has_env": (home / ".env").exists(), "visible": _visible(home), "skill_count": enabled, "enabled_skills": enabled, "total_skills": total,
        **bot_identity(home), "canonical_session": canonical_bot_chat(home),
    }


def named_profile_homes(base_home: Path) -> list[tuple[str, Path]]:
    """(name, home) for the live ``profiles/*`` profiles, skipping any that resolve outside the resolved profiles root (a
    symlink leading elsewhere is never read as a profile; TAL-579). Live is the Agent's ``named_profile_is_live``, checked
    under the entry's own name: a markerless shell or a ``profiles/.deleted`` tombstone is no profile (TAL-2740). A
    contained symlink answers the target it was checked against, so retargeting the link afterwards cannot redirect the
    caller. An entry that cannot be read is skipped alone."""
    from hermes_cli.profiles import _PROFILE_ID_RE as UPSTREAM_ID_RE
    from hermes_constants import named_profile_is_live

    profiles_root = base_home / "profiles"
    if not profiles_root.is_dir():
        return []
    root = profiles_root.resolve()
    homes = []
    for entry in sorted(profiles_root.iterdir()):
        try:
            if not (UPSTREAM_ID_RE.match(entry.name) and named_profile_is_live(entry)):
                continue
            real = entry.resolve()
            if real.is_relative_to(root):
                homes.append((entry.name, real if entry.is_symlink() else entry))
        except (OSError, RuntimeError):
            log.debug("skipping unreadable profile entry %s", entry, exc_info=True)
    return homes


def dead_named_profile_home(home: Path) -> bool:
    """TAL-2740: ``home`` is a named profile home (the Agent's ``named_profile_home``) that is no live profile of its
    root, as a request that resolved its profile before a delete sees. The sidecar's launch home is never dead."""
    if home.parent.name != "profiles":  # never a named profile home, and the check stays free of Agent imports
        return False
    from hermes_constants import named_profile_home

    from ..home import _PROCESS_HOME

    try:
        real = home.resolve()
        if real == _PROCESS_HOME.resolve() or named_profile_home(home) != home:
            return False
        return all(real != live.resolve() for _, live in named_profile_homes(home.parent.parent))
    except (OSError, RuntimeError):
        return True


def list_profiles(base_home: Path) -> list[dict]:
    """Profile rows for the base Hermes home: the root profile plus ``profiles/*``."""
    rows = []
    if base_home.is_dir():
        rows.append(_row(base_home, "default", True))
    rows.extend(_row(home, name, False) for name, home in named_profile_homes(base_home))
    return rows


def validate_name(name: str) -> None:
    if name == "default":
        raise InvalidParams("Cannot create a profile named 'default' -- it is the built-in profile.")
    if not _PROFILE_ID_RE.fullmatch(name or ""):
        raise InvalidParams(f"Invalid profile name {name!r}. Must match [a-z0-9][a-z0-9_-]{{0,63}}")


#: TAL-2656: what a create's ``provisioning`` keeps of the Agent's warnings; the server bounds and redacts them again.
_PROVISION_WARNINGS_MAX = 20
_PROVISION_WARNING_CHARS = 500


def _redacted(text) -> str:
    from hermes_cli.profile_provision import redact_create_text

    return redact_create_text(text)


def _inherited(mirrored: dict) -> list[str]:
    """What an inheriting create carried over from the launch profile: ``auth`` is ``"shared"`` when the profile reads the root's logins."""
    named = (("env", "keys"), ("auth", "logins"), ("model_inherited", "model"), ("voice", "voice"))
    return [label for key, label in named if mirrored.get(key) in (True, "shared")]


def _provision(name: str, *, clone_from: str | None, clone_config: bool, inherit_credentials: bool) -> dict:
    """One create through the Agent's ``provision_profile``. Talaria never writes the ``~/.local/bin`` alias, and shares the
    launch profile's keys, logins and model only when asked (the Agent's default shares them). A post-create step that
    fails is a warning: the profile exists. Without inheritance a fresh profile still gets the launch model block, as the
    core create gave it before."""
    from hermes_cli.profile_provision import ProfileCreateRequest, provision_profile

    request = ProfileCreateRequest(name=name, clone_from=clone_from, clone_config=clone_config, alias=False, quiet=True,
                           mirror_credentials=inherit_credentials)
    try:
        result = provision_profile(request)
    except FileExistsError as exc:
        raise RpcError(_redacted(exc), condition="conflict") from exc
    except (ValueError, FileNotFoundError) as exc:
        raise InvalidParams(_redacted(exc)) from exc
    warnings = [str(w) for w in result.warnings]
    if not inherit_credentials and request.fresh:
        try:
            from hermes_cli.profiles import _seed_model_config

            _seed_model_config(result.path)
        except ImportError:
            log.debug("launch model seed unavailable")
        except Exception as exc:  # noqa: BLE001
            warnings.append(f"model: {exc}")
    return {
        "path": result.path,
        "warnings": [_redacted(w)[:_PROVISION_WARNING_CHARS] for w in warnings[:_PROVISION_WARNINGS_MAX]],
        "inherited": _inherited(result.mirrored) if inherit_credentials else [],
    }


def create_profile(base_home: Path, name: str, *, clone_from: str | None, clone_config: bool, inherit_credentials: bool = False) -> tuple[Path, dict]:
    """The new profile's home and its ``provisioning`` (warnings and what it inherited), through the Agent's
    ``provision_profile``."""
    validate_name(name)
    if clone_from is not None and clone_from != "default":
        validate_name(clone_from)
    from .. import home as _home

    with _home.scoped_home(base_home):
        provisioning = _provision(name, clone_from=clone_from, clone_config=clone_config, inherit_credentials=inherit_credentials)
    return Path(provisioning.pop("path")), provisioning


def delete_profile(base_home: Path, name: str) -> None:
    if name == "default":
        raise InvalidParams("Cannot delete the default profile.")
    validate_name(name)
    from .. import home as _home

    with _home.scoped_home(base_home):
        try:
            from hermes_cli.profiles import delete_profile as upstream_delete

            upstream_delete(name, yes=True)
        except ImportError:
            profile_dir = (base_home / "profiles" / name).resolve()
            profile_dir.relative_to((base_home / "profiles").resolve())
            if not profile_dir.is_dir():
                raise RpcError(f"Profile '{name}' does not exist.", condition="not_found")
            shutil.rmtree(str(profile_dir))
        except FileNotFoundError as exc:
            raise RpcError(str(exc), condition="not_found") from exc
        except ValueError as exc:
            raise InvalidParams(str(exc)) from exc


def set_profile_meta(base_home: Path, name: str, *, display_name: str | None, description: str | None) -> Path:
    """TAL-2093: write the profile's own ``display_name``/``description`` through the Agent's ``write_profile_meta``; only
    the passed fields change, an empty name clears it, and ``ui_meta`` is never touched. A typed description is the
    user's, so it is marked ``description_auto: false`` as ``hermes profile describe --set`` does."""
    if name == "default":
        home = base_home
    else:
        validate_name(name)
        home = dict(named_profile_homes(base_home)).get(name)
        if home is None:
            profiles_root = base_home / "profiles"
            if (profiles_root / name).exists() and not (profiles_root / name).resolve().is_relative_to(profiles_root.resolve()):
                raise InvalidParams(f"Profile '{name}' resolves outside the profiles directory.")
            raise RpcError(f"Profile '{name}' does not exist.", condition="not_found")
    if not home.is_dir():
        raise RpcError(f"Profile '{name}' does not exist.", condition="not_found")
    from hermes_cli.profiles import write_profile_meta

    write_profile_meta(home, display_name=display_name, description=description, description_auto=False if description is not None else None)
    return home


def register(registry) -> None:
    @registry.method("profiles.list")
    def list_(ctx: CallContext, params: dict) -> dict:
        return {"profiles": list_profiles(profile_home_param(params, "base_home"))}

    @registry.method("profiles.create")
    def create(ctx: CallContext, params: dict) -> dict:
        base = profile_home_param(params, "base_home")
        name = str(params.get("name") or "").strip()
        path, provisioning = create_profile(base, name, clone_from=params.get("clone_from"), clone_config=bool(params.get("clone_config", False)),
                                            inherit_credentials=params.get("inherit_credentials") is True)
        invalidate_skill_stats(path)
        rows = list_profiles(base)
        row = next((r for r in rows if r["name"] == name), None) or _row(path, name, False)
        return {"profile": row, "provisioning": provisioning}

    @registry.method("profiles.set_meta")
    def set_meta(ctx: CallContext, params: dict) -> dict:
        base, name = profile_home_param(params, "base_home"), str(params.get("name") or "").strip()
        fields = {key: params[key] if isinstance(params.get(key), str) else None for key in ("display_name", "description")}
        home = set_profile_meta(base, name, **fields)
        return {"profile": _row(home, name, name == "default")}

    @registry.method("profiles.delete")
    def delete(ctx: CallContext, params: dict) -> dict:
        base_home, name = profile_home_param(params, "base_home"), str(params.get("name") or "").strip()
        validate_name(name)
        # Idle cached agents end their memory sessions while the profile's home still exists.
        from .chat import forget_profile_hooks, release_profile_agents

        home = Path(os.path.realpath(base_home / "profiles" / name))
        try:
            with release_profile_agents(base_home / "profiles" / name):
                forget_profile_hooks(base_home / "profiles" / name)
                delete_profile(base_home, name)
        finally:
            invalidate_skill_stats(home)
        return {"ok": True}

    @registry.method("profiles.skills_stats")
    def stats(ctx: CallContext, params: dict) -> dict:
        enabled, total = cached_skills_stats(profile_home_param(params))
        return {"enabled": enabled, "total": total}

    @registry.method("profiles.skills_stats_invalidate", requires_agent=False)
    def stats_invalidate(ctx: CallContext, params: dict) -> dict:
        invalidate_skill_stats(profile_home_param(params))
        return {"ok": True}
