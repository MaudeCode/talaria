"""``python -m talaria_sidecar``: serve JSON-RPC over stdio until stdin closes."""

from __future__ import annotations

import logging
import os
import re
import sys
from pathlib import Path

from .home import _PROCESS_HOME
from .methods import build_methods
from .rpc import DEFAULT_MAX_CALLS, RpcServer
from .runtime import AgentRuntime


def _claim_stdout():
    """Reserve the real stdout for RPC frames; everything else goes to stderr.

    Agent code prints freely (profile deletion confirmations, pip output,
    warnings). A single stray line on stdout would corrupt the JSON-RPC
    channel, so the transport keeps a private duplicate of fd 1 and both
    ``sys.stdout`` and fd 1 itself are redirected to stderr.
    """
    rpc_fd = os.dup(sys.stdout.fileno())
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    sys.stdout = sys.stderr
    return os.fdopen(rpc_fd, "wb", buffering=0)


def _apply_resource_limits() -> None:
    """Cap glibc malloc arenas and raise the open-file soft limit, as the Agent's own servers do (Agent 0.22.6+).

    glibc never unmaps an arena, so this must run before the first worker thread exists. The helpers
    read the profile config themselves, are no-ops off Linux/glibc, and must never stop startup;
    older Agents have no ``hermes_cli.resource_limits`` at all. On glibc it then warns once about an
    operator arena setting glibc may not have applied (see ``_suspicious_arena_settings``).
    """
    try:
        from hermes_cli import resource_limits
    except Exception:
        return
    log = logging.getLogger("talaria_sidecar")
    for name in ("apply_malloc_arena_max", "apply_nofile_soft_limit"):
        try:
            getattr(resource_limits, name)()
        except Exception:
            log.debug("%s failed", name, exc_info=True)
    try:
        suspicious = _suspicious_arena_settings(os.environ) if resource_limits.glibc_malloc() is not None else []
    except Exception:  # older Agents have no glibc_malloc: keep their startup unchanged
        suspicious = []
    if suspicious:
        log.warning("malloc arena setting needs review: %s; glibc may have left this process without an arena cap", ", ".join(suspicious))


_ARENA_TUNABLE = "glibc.malloc.arena_max"
_PLAIN_POSITIVE = re.compile(r"[1-9][0-9]*")


def _suspicious_arena_settings(env) -> list[str]:
    """Names of arena settings in *env* that glibc may not have applied; never their values.

    The Agent's ``apply_malloc_arena_max`` decides and applies the cap. This only flags, without
    emulating glibc's version-specific parser, a non-blank value that is not a plain positive integer,
    an arena tunable in a malformed ``GLIBC_TUNABLES`` string (a bare name, an empty item, a second
    ``=``), and a ``MALLOC_ARENA_MAX`` item inside ``GLIBC_TUNABLES``, which glibc ignores.
    """
    names = []
    items = [item.partition("=") for item in (env.get("GLIBC_TUNABLES") or "").split(":")]
    arena = [value for name, sep, value in items if sep and name == _ARENA_TUNABLE and value.strip()]
    well_formed = all(name and sep and "=" not in value for name, sep, value in items)
    if arena and not (well_formed and all(_PLAIN_POSITIVE.fullmatch(value) for value in arena)):
        names.append(f"GLIBC_TUNABLES item {_ARENA_TUNABLE}")
    if any(sep and name == "MALLOC_ARENA_MAX" and value.strip() for name, sep, value in items):
        names.append("GLIBC_TUNABLES item MALLOC_ARENA_MAX")
    value = env.get("MALLOC_ARENA_MAX") or ""
    if value.strip() and not _PLAIN_POSITIVE.fullmatch(value):
        names.append("MALLOC_ARENA_MAX")
    return names


def main() -> int:
    rpc_out = _claim_stdout()
    logging.basicConfig(stream=sys.stderr, level=os.environ.get("TALARIA_SIDECAR_LOG_LEVEL", "INFO"), format="[sidecar] %(levelname)s %(name)s: %(message)s")
    # Every turn here has a human behind the Web UI: flagged actions must ask (approval cards), never auto-approve.
    os.environ.setdefault("HERMES_EXEC_ASK", "1")
    agent_dir = os.environ.get("TALARIA_SIDECAR_AGENT_DIR") or os.environ.get("TALARIA_WEB_AGENT_DIR")
    runtime = AgentRuntime(_PROCESS_HOME, Path(agent_dir) if agent_dir else None)
    if runtime.agent_dir is not None and str(runtime.agent_dir) not in sys.path:
        # Append, never prepend: the Agent venv's site-packages must win over
        # any same-named module in the checkout (api/config.py has the history).
        sys.path.append(str(runtime.agent_dir))
    _apply_resource_limits()
    server = RpcServer(build_methods(runtime), stdout=rpc_out, max_calls=int(os.environ.get("TALARIA_SIDECAR_MAX_CALLS") or DEFAULT_MAX_CALLS))
    try:
        return server.serve_forever()
    finally:
        # The server closes stdin to stop the sidecar: end every cached agent's memory session on the way out.
        from .methods.chat import drain_agents
        from .agent_mutation import close_all
        from .methods.dashboard_plugins import close_dashboard_sources

        try:
            close_all()
            drain_agents()
        finally:
            try:
                runtime.retire()
            finally:
                close_dashboard_sources()


if __name__ == "__main__":
    sys.exit(main())
