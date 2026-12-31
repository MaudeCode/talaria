"""Start a real gateway beside another profile on the same disposable host."""
import asyncio
import os
from pathlib import Path

from gateway.run import start_gateway


if __name__ == "__main__":
    # Until a live owner publishes its served set the Agent refuses any sibling
    # boot. These homes are disjoint by construction. The native force option
    # permits concurrent startup while retaining each home's own runtime lock.
    home = Path(os.environ["HERMES_HOME"]).resolve()
    assert os.environ["PYTEST_CURRENT_TEST"].startswith("talaria ") and home.is_relative_to(Path.home().resolve())
    raise SystemExit(0 if asyncio.run(start_gateway(force=True)) else 1)
