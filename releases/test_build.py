"""Release build commands with synthetic plans and no external services."""

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import call, patch

import build
from test_release_set import candidate


class BuildTests(unittest.TestCase):
    def test_relay_only_installs_typechecks_and_stamps(self):
        plan = candidate()
        plan["changed"] = {"relay": True}
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            build.write(root / "plan.json", plan)
            with patch.dict(os.environ, {}, clear=True), patch.object(build, "ROOT", root), \
                    patch.object(build, "git", return_value=plan["releaseSet"]), \
                    patch.object(sys, "argv", ["build.py", "relay", "--plan", str(root / "plan.json"),
                                               "--output", str(root / "out")]), patch.object(build.subprocess, "run") as run:
                build.main()
            self.assertEqual(run.call_args_list, [
                call(["pnpm", "install", "--frozen-lockfile"], cwd=root / "relay", check=True),
                call(["pnpm", "typecheck"], cwd=root / "relay", check=True),
                call([sys.executable, str(Path(__file__).resolve().parents[1] / "scripts/stamp-release.py"), "relay", "--version", "3.0.0",
                      "--source-revision", plan["releaseSet"], "--deployment-id", "synthetic-relay"], cwd=root, check=True),
            ])
