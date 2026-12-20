"""``report_export.*`` (TAL-3242): the Agent's bundled ``report_export.py`` helper, run as its dashboard runs it.

The helper (Agent v1.0.5+, ``skills/productivity/microsoft-office/scripts``) writes a Markdown report as Markdown, Word
and PDF. It runs under the profile's ``documents`` interpreter, which this never builds: without one, Markdown still
exports through the Agent's own interpreter and Word and PDF read ``documents_env_missing``. The server owns every
path rule; this only runs the helper and returns its JSON.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from ..errors import InvalidParams, RpcError
from ..rpc import CallContext

FORMATS = ("md", "docx", "pdf")
_HELPER = ("productivity", "microsoft-office", "scripts", "report_export.py")
_TIMEOUT_SECONDS = 300
_DOCUMENTS_MISSING = "documents_env_missing"


def _helper_script() -> Path | None:
    """The bundled helper, or None on an Agent that ships none (v1.0.4 and older)."""
    try:
        from hermes_cli._startup_fast import project_root_str
        from hermes_constants import get_bundled_skills_dir
    except ImportError:
        return None
    script = get_bundled_skills_dir(Path(project_root_str()) / "skills").joinpath(*_HELPER)
    return script if script.is_file() else None


def _documents_python() -> Path | None:
    """The profile's documents interpreter if it is already built; never builds it."""
    from pm import environment_python

    return environment_python("documents")


def _formats(params: dict) -> list[str]:
    formats = params.get("formats")
    if not isinstance(formats, list) or not formats or any(f not in FORMATS for f in formats):
        raise InvalidParams(f"formats must be chosen from {list(FORMATS)}")
    return list(dict.fromkeys(formats))


def _path(params: dict, key: str) -> str:
    value = params.get(key)
    if not isinstance(value, str) or not Path(value).is_absolute():
        raise InvalidParams(f"{key} must be an absolute path")
    return value


def _run(script: Path, args: list[str]) -> dict:
    from terminal_backends.local import build_subprocess_env

    python = _documents_python()
    if python is None:
        python, args = Path(sys.executable), [*args, "--without-documents"]
    proc = subprocess.run(
        [str(python), str(script), *args],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=_TIMEOUT_SECONDS,
        env=build_subprocess_env(strip_launch_profile=True, extra={"PYTHONIOENCODING": "utf-8"}),
        stdin=subprocess.DEVNULL, check=False,
    )
    try:
        result = json.loads(proc.stdout)
    except ValueError:
        detail = ((proc.stderr or proc.stdout).strip().splitlines() or ["no output"])[-1]
        raise RpcError(f"report export helper failed: {detail}", condition="report_export_failed") from None
    if not isinstance(result, dict):
        raise RpcError("report export helper failed: unexpected output", condition="report_export_failed")
    return result


def _script() -> Path:
    script = _helper_script()
    if script is None:
        raise RpcError("This Hermes Agent cannot export reports.", condition="report_export_unsupported")
    return script


def preflight(_ctx: CallContext, _params: dict) -> dict:
    """Which formats this profile can write, without building anything; ``supported: false`` runs nothing."""
    script = _helper_script()
    if script is None:
        return {"supported": False, "unavailable_codes": {}}
    if _documents_python() is None:
        return {"supported": True, "unavailable_codes": {f: _DOCUMENTS_MISSING for f in FORMATS if f != "md"}}
    result = _run(script, ["--preflight", "--formats", ",".join(FORMATS)])
    return {"supported": True, "unavailable_codes": dict(result.get("unavailable_codes") or {})}


def _job(params: dict) -> list[str]:
    return [_path(params, "report"), "--base-dir", _path(params, "base_dir"), "--formats", ",".join(_formats(params)), "--fresh"]


def plan(_ctx: CallContext, params: dict) -> dict:
    """Every file an export would write and every image it would read, or why it refuses; writes nothing."""
    return _run(_script(), [*_job(params), "--plan"])


def export(_ctx: CallContext, params: dict) -> dict:
    """Write the report's available formats into the fresh ``out_dir``, which must not exist yet."""
    return _run(_script(), [*_job(params), "--out-dir", _path(params, "out_dir")])


def register(registry) -> None:
    registry.method("report_export.preflight", scoped=True)(preflight)
    registry.method("report_export.plan", scoped=True)(plan)
    registry.method("report_export.export", scoped=True)(export)
