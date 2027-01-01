#!/usr/bin/env python3
"""Exercise check-docker.py's Agent upgrade layout selection and CLI validation over a fake docker binary."""

import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts/check-docker.py"

FAKE_DOCKER = """\
import json
from pathlib import Path
import subprocess
import sys

state = json.loads(Path(__file__).with_name("state.json").read_text())
log = Path(state["log"])
fixtures = Path(state["fixtures"])
images = state["images"]


def record(entry):
    with log.open("a") as stream:
        stream.write(json.dumps(entry) + "\\n")


args = sys.argv[1:]
if args[:1] == ["compose"]:
    file_path = args[args.index("-f") + 1]
    if "config" in args:
        record({"op": "config", "file": Path(file_path).name})
        print(json.dumps({"services": {"hermes-agent": {
            "image": "stub",
            "entrypoint": ["/bin/sh"],
            "volumes": [{"type": "volume", "source": "hermes-agent-src", "target": "/opt/hermes-src"}],
        }}}))
        sys.exit(0)
    project = args[args.index("-p") + 1]
    if "run" in args:
        config = json.loads(Path(file_path).read_text())
        agent = config["services"]["hermes-agent"]
        image = agent["image"]
        legacy = "entrypoint" not in agent
        record({"op": "run", "project": project, "image": image, "legacy": legacy})
        version, revision = images[image]
        fixture = fixtures / project
        fixture.mkdir(parents=True, exist_ok=True)
        if not legacy:
            marker = fixture / ".talaria-source-revision"
            if not marker.exists() or marker.read_text().strip() != revision:
                for stale in (".obsolete-source", ".restart-sentinel"):
                    (fixture / stale).unlink(missing_ok=True)
                marker.write_text(revision + "\\n")
                (fixture / "install-stamp.json").write_text(json.dumps({"commit": revision}))
        print(f"Hermes Agent v{version}")
        sys.exit(0)
    if "down" in args:
        record({"op": "down", "project": project})
        sys.exit(0)
elif args[:1] == ["run"]:
    mount = args[args.index("-v") + 1]
    project = mount.split("_hermes-agent-src:", 1)[0]
    command = args[args.index("-c") + 1]
    fixture = fixtures / project
    fixture.mkdir(parents=True, exist_ok=True)
    result = subprocess.run(["/bin/sh", "-c", command.replace("/fixture", str(fixture))], check=False)
    sys.exit(result.returncode)

print(f"unexpected fake docker call: {args!r}", file=sys.stderr)
sys.exit(99)
"""


class AgentUpgradeCliTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="talaria-test-check-docker-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.log = self.root / "events.jsonl"
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        pin = json.loads((ROOT / "web/sidecar/agent_dependency.json").read_text())
        releases = json.loads((ROOT / "web/sidecar/agent_support.json").read_text())["releases"]
        self.current = pin["x-talaria"]
        self.current_image = pin["services"]["hermes-agent"]["image"]
        previous = [release for release in releases if release["sourceRevision"] != self.current["sourceRevision"]]
        self.oldest = previous[0]
        self.previous = previous[-1]
        images = {self.current_image: [self.current["version"], self.current["sourceRevision"]]}
        for release in releases:
            images[release["image"]] = [release["version"], release["sourceRevision"]]
        (bin_dir / "state.json").write_text(json.dumps({
            "log": str(self.log),
            "fixtures": str(self.root / "fixtures"),
            "images": images,
        }))
        fake_py = bin_dir / "fake_docker.py"
        fake_py.write_text(FAKE_DOCKER)
        wrapper = bin_dir / "docker"
        wrapper.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{fake_py}" "$@"\n')
        wrapper.chmod(wrapper.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        self.env = {
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
            "HOME": str(self.root / "home"),
            "TMPDIR": str(self.root / "tmp"),
        }
        (self.root / "home").mkdir()
        (self.root / "tmp").mkdir()

    def run_cli(self, *args, extra_env=None):
        self.log.unlink(missing_ok=True)
        env = {**self.env, **(extra_env or {})}
        result = subprocess.run([sys.executable, str(SCRIPT), *args],
                                cwd=ROOT, env=env, capture_output=True, text=True)
        events = [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []
        return result, events

    def upgraded_pairs(self, events):
        configs = [event["file"] for event in events if event["op"] == "config"]
        legacy_images = [event["image"] for event in events if event["op"] == "run" and event["legacy"]]
        self.assertEqual(len(configs), len(legacy_images), events)
        return list(zip(configs, legacy_images))

    def test_agent_upgrade_without_layout_runs_both_layouts_with_their_expected_releases(self):
        result, events = self.run_cli("agent-upgrade")
        self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
        self.assertEqual(self.upgraded_pairs(events), [
            ("docker-compose.two-container.yml", self.oldest["image"]),
            ("docker-compose.three-container.yml", self.previous["image"]),
        ])
        self.assertEqual(sum(1 for event in events if event["op"] == "down"), 2)

    def test_agent_upgrade_layout_flag_runs_only_the_requested_layout_and_its_release(self):
        for layout, compose_file, expected_old in (
            ("two-container", "docker-compose.two-container.yml", self.oldest["image"]),
            ("three-container", "docker-compose.three-container.yml", self.previous["image"]),
        ):
            with self.subTest(layout=layout):
                result, events = self.run_cli("agent-upgrade", "--layout", layout)
                self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
                self.assertEqual(self.upgraded_pairs(events), [(compose_file, expected_old)])
                self.assertEqual(sum(1 for event in events if event["op"] == "down"), 1)

    def test_unknown_or_misplaced_layout_fails_with_a_clear_message(self):
        unknown, events = self.run_cli("agent-upgrade", "--layout", "four-container")
        self.assertNotEqual(unknown.returncode, 0)
        self.assertEqual(events, [])
        self.assertIn("invalid choice: 'four-container'", unknown.stderr)
        error_line = unknown.stderr.strip().splitlines()[-1]
        self.assertIn("two-container", error_line)
        self.assertIn("three-container", error_line)

        misplaced, events = self.run_cli("single", "--layout", "two-container")
        self.assertNotEqual(misplaced.returncode, 0)
        self.assertEqual(events, [])
        self.assertIn("--layout applies only to agent-upgrade", misplaced.stderr)

    def test_hosted_runner_skips_only_the_final_compose_down(self):
        result, events = self.run_cli(
            "agent-upgrade", "--layout", "two-container",
            extra_env={"GITHUB_ACTIONS": "true"},
        )
        self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
        self.assertEqual(sum(1 for event in events if event["op"] == "down"), 0, events)

        result, events = self.run_cli(
            "agent-upgrade",
            extra_env={"GITHUB_ACTIONS": "true"},
        )
        self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
        self.assertEqual(sum(1 for event in events if event["op"] == "down"), 1, events)


if __name__ == "__main__":
    unittest.main()
