"""Real gateway entry points for concurrent sibling boots and a gated replacement."""
import asyncio
import os
from pathlib import Path
import sys

from gateway.run import main, start_gateway


if __name__ == "__main__":
    home = Path(os.environ["HERMES_HOME"]).resolve()
    assert os.environ["PYTEST_CURRENT_TEST"].startswith("talaria ") and home.is_relative_to(Path.home().resolve())
    # Managed workers inherit PYTHONPATH to load the witness sitecustomize hook; prepending it after fork keeps
    # sitecustomize out of the gateway's own launch env so agent_fork can fork the gateway and successor (TAL-3638).
    if hooks := os.environ.get("TALARIA_WITNESS_HOOKS"):
        os.environ["PYTHONPATH"] = f"{hooks}{os.pathsep}{os.environ.get('PYTHONPATH', '')}".rstrip(os.pathsep)
    if sys.argv[1:] == ["--successor"]:
        # Only imports overlap the previous owner. Run the ordinary entry point
        # after the parent has reaped that owner, never on a closed pipe.
        # The entry point loads the web server and session handlers lazily as it starts and accepts its first RPC.
        # Load them here instead, beside the previous owner.
        import gateway.session_authority  # noqa: F401
        import gateway.session_controls  # noqa: F401
        import gateway.session_local  # noqa: F401
        import gateway.session_managed_worker  # noqa: F401
        import hermes_cli.web_server  # noqa: F401
        sys.argv.pop()
        if sys.stdin.buffer.read(1) != b"1":
            raise SystemExit("missing gateway handoff")
        main()
    elif sys.argv[1:] == ["--run"]:
        sys.argv.pop()
        main()
    else:
        # Until a live owner publishes its served set the Agent refuses any sibling
        # boot. These homes are disjoint by construction. The native force option
        # permits concurrent startup while retaining each home's own runtime lock.
        raise SystemExit(0 if asyncio.run(start_gateway(force=True)) else 1)
