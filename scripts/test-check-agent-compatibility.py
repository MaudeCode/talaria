#!/usr/bin/env python3
"""Synthetic support records and faked Git, uv, Docker and release API; no network, Agent or credentials."""

import copy
import fcntl
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

REPOSITORY = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("agent_compatibility", REPOSITORY / "scripts/check-agent-compatibility.py")
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)


def release(tag, version, digit):
    return {"releaseTag": tag, "version": version, "sourceRevision": digit * 40,
            "image": "docker.io/nousresearch/hermes-agent@sha256:" + digit * 64, "validatedBy": "TAL-349"}


RELEASES = [release("v2026.9.14", "0.21.3", "a"), release("v2026.9.21", "0.21.4", "b"), release("v2026.9.24", "0.21.5", "c")]
CANDIDATE = {key: value for key, value in release("v0.21.6", "0.21.6", "d").items() if key != "validatedBy"}


def approval_report(relative_gate=True):
    return {f"{tool}/{path}/{decision}": {
        "gateCalls": int(path == "absolute" or relative_gate),
        "mutated": decision == "allow" or (path == "relative" and not relative_gate),
        "expectedContent": decision == "allow" or (path == "relative" and not relative_gate),
    } for tool in ("write", "edit") for path in ("absolute", "relative") for decision in ("deny", "allow")}


def compression_report(growth=True):
    return {
        "structuralNoOp": {"unchanged": True, "reason": "structural_backoff:300", "ineffectiveCount": 0},
        "unchanged": {"compressionCalls": 0, "blockedReasons": ["structural_backoff:300"]},
        "grown": {"compressionCalls": int(growth), "blockedReasons": [] if growth else ["structural_backoff:300"]},
        "expired": {"compressionCalls": 1, "blockedReasons": []},
        "success": {"shouldCompress": True, "blockReason": None},
        "failureUnchanged": {"compressionCalls": 0, "blockedReasons": ["cooldown:120"]},
        "failureGrown": {"compressionCalls": 0, "blockedReasons": ["cooldown:120"]},
        "failureExpired": {"compressionCalls": 1, "blockedReasons": []},
    }


class FakeTools:
    """Answers the checker's subprocesses and records what it ran."""

    def __init__(self, test, root):
        self.root, self.commands = root, []
        self.probe_envs = []
        self.head = {}  # fetched ref -> commit it resolves to
        self.requires_python = ">=3.11, <3.14"
        self.sidecar_failures = 0
        self.coverage_shard = None  # a shard the suite runner reports running, when not the requested one
        self.approval_reports = {}
        self.compression_reports = {}
        self.probe_findings = {}
        self.probe_failures = set()
        self.published = {"draft": False, "prerelease": False}
        self.image_revision = None  # defaults to the tested source
        self.tag_digest = None  # defaults to the recorded image digest
        self.stamp = None  # an unlabelled image's build stamp
        self.attempt_digest = None  # the rc.N-<tag> Docker tag's digest
        self.remote_tags = {}  # Agent Git tag -> peeled commit
        self.history = {}
        self.missing_tags = set()  # Docker tags whose pull fails with pull_error
        self.pull_error = 'failed to resolve reference "{ref}": {ref}: not found'  # Docker's answer for a missing tag
        self.fetched = None
        for name, replacement in (("run", self.run), ("check_output", self.check_output)):
            patcher = patch.object(checker.subprocess, name, side_effect=replacement)
            patcher.start()
            test.addCleanup(patcher.stop)
        patcher = patch("urllib.request.urlopen", side_effect=self.urlopen)
        self.urlopen_mock = patcher.start()
        test.addCleanup(patcher.stop)

    def run(self, command, **kwargs):
        command = [str(part) for part in command]
        self.commands.append(command)
        report = kwargs.get("env", {}).get("TALARIA_AGENT_PROBE_REPORT")
        if report and str(self.root / "releases/agent_probe.py") in command:
            version = command[-1]
            findings = self.probe_findings.get(version, [])
            Path(report).write_text(json.dumps({"sshConfigApproval": self.approval_reports.get(version, approval_report()),
                                               "compressionBackoff": self.compression_reports.get(version, compression_report()),
                                               "checks": [], "findings": findings}))
            if version in self.probe_failures:
                raise subprocess.CalledProcessError(1, command)
        if any(part.endswith('/releases/agent_probe.py') for part in command):
            self.probe_envs.append(kwargs['env'])
        if command[:2] == ["git", "init"]:
            Path(command[-1]).mkdir(parents=True)
        if command[:2] == ["git", "-C"] and command[3] == "fetch":
            self.refspec = command[-1]
            self.fetched = command[-1].removeprefix("+").split(":", 1)[0]
        if command[:2] == ["git", "-C"] and command[3] == "checkout":
            (Path(command[2]) / "uv.lock").write_text(f'version = 1\nrequires-python = "{self.requires_python}"\n')
        if command[0] == "uv":
            self.uv_cache = kwargs["env"]["UV_CACHE_DIR"]
            venv = Path(kwargs["cwd"]) / ".venv/bin"
            venv.mkdir(parents=True)
            (venv / "python").touch()
        if command[1:4] == ["-m", "pm.cli", "install"]:  # the Agent's PM installs its pinned tools into HERMES_HOME
            tools = Path(kwargs["env"]["HERMES_HOME"]) / "tools"
            tools.mkdir(parents=True)
            (tools / "facts.json").write_text("{}")
        if command[0] == "hold-check":  # an extra --command: can another run take the release away meanwhile?
            with open(command[1]) as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self.release_free = True
                except BlockingIOError:
                    self.release_free = False
            return subprocess.CompletedProcess(command, int(command[2]))
        if command[0].endswith("test.sh"):
            self.suite_env = kwargs["env"]
            failures = self.sidecar_failures
            shard = next((part.split("=", 1)[1] for part in command if part.startswith("--shard=")), None)
            for part in command:
                if part.startswith("--junitxml="):
                    Path(part.split("=", 1)[1]).write_text(f'<testsuites><testsuite tests="40" failures="{failures}" errors="0" skipped="1"/></testsuites>')
                    if shard:
                        # The suite runner's coverage record: the whole suite and this shard's dealt cases.
                        Path(part.split("=", 1)[1] + ".coverage.json").write_text(json.dumps(
                            {"shard": self.coverage_shard or shard, "suite": ["t.py::b", "t.py::a", "u.py::c"], "started": ["u.py::c", "t.py::b"]}))
            if failures:
                raise subprocess.CalledProcessError(1, command)
        if command[:2] == ["docker", "pull"] and command[2].rsplit(":", 1)[-1] in self.missing_tags:
            stderr = f"Error response from daemon: {self.pull_error.format(ref=command[2])}\n"
            if kwargs.get("check"):
                raise subprocess.CalledProcessError(1, command, stderr=stderr)
            return subprocess.CompletedProcess(command, 1, stderr=stderr)
        if command[:2] == ["docker", "pull"]:
            return subprocess.CompletedProcess(command, 0, stderr="")
        if command[:3] == ["git", "-C", str(self.root)]:
            return subprocess.CompletedProcess(command, 0, stdout="e" * 40 + "\n")
        return subprocess.CompletedProcess(command, 0)

    def check_output(self, command, **kwargs):
        command = [str(part) for part in command]
        if command[-2:] == ["rev-parse", "HEAD"]:
            return self.head.get(self.fetched, self.fetched.rsplit("/", 1)[-1] if len(self.fetched) == 40 else self.recorded_sha())
        if command[1:4] == ["-C", str(self.root), "show"]:
            return self.history[command[-1]]
        if "platform.python_version()" in command[-1]:
            return "3.13.7\n"
        if command[:3] == ["docker", "image", "inspect"]:
            if "@" not in command[3]:
                attempt = ":rc." in command[3]
                digest = (self.attempt_digest if attempt else self.tag_digest) or self.recorded()["image"].rsplit("@", 1)[1]
                return json.dumps([{"RepoDigests": [f"nousresearch/hermes-agent@{digest}"]}])
            revision = self.image_revision or self.recorded()["sourceRevision"]
            return json.dumps([{"Config": {"Labels": None if self.stamp else {"org.opencontainers.image.revision": revision}}}])
        if command[:2] == ["docker", "run"] and command[-1] == "/opt/hermes/install-stamp.json":
            return json.dumps(self.stamp)
        if command[:2] == ["git", "ls-remote"]:
            tag = command[-2].removeprefix("refs/tags/")
            return f"{'1' * 40}\trefs/tags/{tag}\n{self.remote_tags[tag]}\trefs/tags/{tag}^{{}}\n" if tag in self.remote_tags else ""
        raise AssertionError(f"unexpected command {command}")

    def recorded(self):
        tag = self.fetched.removeprefix("refs/tags/")
        return next(entry for entry in [*RELEASES, CANDIDATE] if entry["releaseTag"] == tag)

    def recorded_sha(self):
        return self.recorded()["sourceRevision"]

    def urlopen(self, request, timeout):
        tag = request.full_url.rsplit("/", 1)[-1]
        return io.BytesIO(json.dumps({"tag_name": tag, **self.published}).encode())

    def ran(self, program):
        return [command for command in self.commands if Path(command[0]).name == program or command[0] == program]


class DownloadTests(unittest.TestCase):
    """GitHub answers a shared CI runner with a passing 503 (TAL-3381)."""

    def answer(self, body):
        unavailable = HTTPError("url", 503, "Backend.max_conn reached", {}, None)
        self.addCleanup(unavailable.close)
        self.enterContext(patch("time.sleep"))
        self.enterContext(patch("urllib.request.urlopen", side_effect=[unavailable, io.BytesIO(body)]))

    def importer(self, reviewed):
        """A disposable importer record whose one file has the reviewed bytes' hash; returns where to provision it."""
        root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="talaria-agent-importer-")))
        (root / "agent_importer.json").write_text(json.dumps(
            {"revisions": {"a" * 40: {"importer.py": hashlib.sha256(reviewed).hexdigest()}}}))
        self.enterContext(patch.object(checker.sidecar_script("agent_importer_contract"), "__file__", str(root / "scripts/contract.py")))
        return root / "importers"

    def test_importer_provisioning_waits_out_a_server_error(self):
        self.answer(b"reviewed")
        target = checker.provision_importer(self.importer(b"reviewed"))
        self.assertEqual((target / ("a" * 40) / "importer.py").read_bytes(), b"reviewed")

    def test_importer_provisioning_refuses_changed_and_oversized_bytes(self):
        oversized = bytes(256 * 1024 + 1)  # Read only up to the bound, so even its own hash cannot match.
        for name, reviewed, body in (("changed", b"reviewed", b"changed"), ("oversized", oversized, oversized)):
            with self.subTest(name):
                self.answer(body)
                with self.assertRaisesRegex(ValueError, "contract source changed"):
                    checker.provision_importer(self.importer(reviewed))

    def test_release_lookup_waits_out_a_server_error(self):
        published = {"tag_name": "v1.0.0", "draft": False, "prerelease": False}
        self.answer(json.dumps(published).encode())
        checker.require_published("v1.0.0")


class CheckerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="talaria-agent-checker-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / "web/sidecar").mkdir(parents=True)
        self.write(RELEASES, active=RELEASES[1])
        self.write_shims([])
        self.cache = self.root / "cache/talaria/agents"
        patcher = patch.dict(os.environ, {"XDG_CACHE_HOME": str(self.root / "cache"), "GITHUB_ACTIONS": "false"})
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch.object(checker, "ROOT", self.root)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.tools = FakeTools(self, self.root)
        patcher = patch.object(checker, 'provision_importer', side_effect=lambda target: (target.mkdir(), target)[1])
        self.provision_importer = patcher.start()
        self.addCleanup(patcher.stop)
        patcher = patch("sys.stdout", new_callable=io.StringIO)  # Each run prints its receipt.
        self.stdout = patcher.start()
        self.addCleanup(patcher.stop)

    def write(self, releases, active, update_from="0.21.0"):
        record = {"schemaVersion": 1, "releases": releases, **({"updateFrom": update_from} if update_from else {})}
        (self.root / "web/sidecar/agent_support.json").write_text(json.dumps(record))
        pin = {"x-talaria": {key: active[key] for key in ("releaseTag", "version", "sourceRevision")},
               "services": {"hermes-agent": {"image": active["image"]}}}
        (self.root / "web/sidecar/agent_dependency.json").write_text(json.dumps(pin))

    def write_shims(self, rows, markers=None):
        (self.root / checker.SHIM_LEDGER).write_text(json.dumps({"schemaVersion": 1, "shims": rows}))
        for relative, text in (markers or {}).items():
            path = self.root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)

    def main(self, *argv):
        with patch("sys.argv", ["check-agent-compatibility.py", *argv]):
            checker.main()

    def test_pr_image_plan_selects_new_or_changed_releases_and_pin_switches(self):
        base = "b" * 40
        for path in ("web/sidecar/agent_support.json", "web/sidecar/agent_dependency.json"):
            self.tools.history[f"{base}:{path}"] = (self.root / path).read_bytes()
        _, pinned, other = RELEASES
        changed = {**other, "image": "docker.io/nousresearch/hermes-agent@sha256:" + "e" * 64}
        added = {**CANDIDATE, "validatedBy": "TAL-350"}
        cases = [
            ("checker only", base, RELEASES, pinned, [pinned]),
            ("pin switched", base, RELEASES, other, [other]),
            ("image changed and release added", base, [pinned, changed, added], pinned, [changed, added]),
            ("no classified diff", "all", RELEASES, pinned, RELEASES),
        ]
        for name, since, releases, active, expected in cases:
            with self.subTest(name=name):
                self.write(releases, active)
                self.stdout.seek(0)
                self.stdout.truncate()
                self.main("--image-releases-since", since)
                self.assertEqual(json.loads(self.stdout.getvalue()), [entry["releaseTag"] for entry in expected])

    def shim_fixture(self):
        """Two shims: one the oldest supported release (0.21.3) needs, one the middle release (0.21.4) needs."""
        rows = [{"id": "old-probe", "lastRequired": "0.21.3", "summary": "0.21.3 lacks the probe.",
                 "tests": ["web/sidecar/tests/test_old_probe.py"]},
                {"id": "mid-probe", "lastRequired": "0.21.4", "summary": "0.21.4 lacks the probe.",
                 "tests": ["web/packages/server/src/mid.test.ts"]}]
        markers = {"web/sidecar/talaria_sidecar/probe.py": "x = 1  # agent-shim: old-probe\n",
                   "web/sidecar/tests/test_old_probe.py": "# agent-shim: old-probe\n",
                   "web/packages/server/src/mid.ts": "const y = 2 // agent-shim: mid-probe\n",
                   "web/packages/server/src/mid.test.ts": "// agent-shim: mid-probe\n"}
        self.write_shims(rows, markers)
        return rows, markers

    def test_shim_is_due_once_its_last_required_release_leaves_the_window(self):
        rows, _ = self.shim_fixture()
        self.main("--list")
        moved = [*RELEASES[1:], release("v0.21.6", "0.21.6", "d")]
        self.write(moved, active=moved[0])
        self.stdout.seek(0)
        self.stdout.truncate()
        with self.assertRaisesRegex(ValueError, "agent shim old-probe is due: Agent 0.21.3 left the supported window; "
                                                "remove its code, tests, markers and ledger row"):
            self.main("--list")
        self.write_shims(rows[1:])
        (self.root / "web/sidecar/talaria_sidecar/probe.py").write_text("x = 1\n")
        (self.root / "web/sidecar/tests/test_old_probe.py").write_text("")
        self.main("--list")
        self.assertEqual(json.loads(self.stdout.getvalue()), [entry["releaseTag"] for entry in moved])

    def test_list_accepts_a_shim_still_required_by_the_newest_release(self):
        rows, markers = self.shim_fixture()
        self.write_shims([rows[0], {**rows[1], "lastRequired": RELEASES[-1]["version"]}], markers)
        self.main("--list")
        self.assertEqual(json.loads(self.stdout.getvalue()), [entry["releaseTag"] for entry in RELEASES])

    def test_shim_ledger_and_markers_must_agree(self):
        rows, markers = self.shim_fixture()
        def row(**values):
            return [{**rows[0], **values}, rows[1]]
        cases = {
            "orphan marker": (rows, {"web/sidecar/talaria_sidecar/extra.py": "# agent-shim: gone-probe\n"},
                              "markers name shims missing from web/sidecar/agent_shims.json: gone-probe"),
            "row without a marker": (row(id="unmarked-probe"), {}, "agent shim unmarked-probe has no agent-shim marker"),
            "test without its marker": (rows, {"web/sidecar/tests/test_old_probe.py": "\n"},
                                        "lists web/sidecar/tests/test_old_probe.py, which is missing or lacks its marker"),
            "missing test": (row(tests=["web/sidecar/tests/test_gone.py"]), {},
                             "lists web/sidecar/tests/test_gone.py, which is missing or lacks its marker"),
            "no tests": (row(tests=[]), {}, "agent shim old-probe lists no tests"),
            "unknown lastRequired": (row(lastRequired="0.21.9"), {}, "names lastRequired 0.21.9, which is not a supported"),
            "duplicate id": ([rows[0], rows[0]], {}, "agent shim old-probe is listed twice"),
            "non-kebab id": (row(id="Old_Probe"), {}, "invalid agent shim row"),
        }
        for name, (ledger, edits, message) in cases.items():
            with self.subTest(name):
                self.write_shims(ledger, {**markers, **edits})
                with self.assertRaisesRegex(ValueError, message):
                    self.main("--list")
                for relative in edits:
                    (self.root / relative).unlink(missing_ok=True)

    def update_path_fixture(self):
        """The shim fixture plus an update-path shim that 0.21.2, already outside the window, needs."""
        rows, markers = self.shim_fixture()
        update = {"id": "update-probe", "lastRequired": "0.21.2", "path": "update", "summary": "0.21.2 lacks the probe.",
                  "tests": ["web/sidecar/tests/test_update_probe.py"]}
        self.write_shims([*rows, update], {"web/sidecar/talaria_sidecar/update.py": "z = 3  # agent-shim: update-probe\n",
                                           "web/sidecar/tests/test_update_probe.py": "# agent-shim: update-probe\n"})
        return update

    def test_update_path_shim_outlives_the_window_until_update_from_passes_it(self):
        self.update_path_fixture()
        self.main("--list")
        self.write(RELEASES, active=RELEASES[0], update_from="0.21.3")
        with self.assertRaisesRegex(ValueError, "update-path shim update-probe is below updateFrom 0.21.3; "
                                                "remove its code, tests, markers and ledger row"):
            self.main("--list")

    def test_update_from_must_be_a_version_no_newer_than_the_window(self):
        self.update_path_fixture()
        for invalid in (None, "", "0.21", 21, "0.21.4"):
            with self.subTest(invalid=invalid):
                path = self.root / "web/sidecar/agent_support.json"
                record = json.loads(path.read_text())
                record.pop("updateFrom", None)
                path.write_text(json.dumps({**record, **({"updateFrom": invalid} if invalid is not None else {})}))
                with self.assertRaisesRegex(ValueError, "updateFrom must be a version no newer than the oldest"):
                    self.main("--list")

    def test_update_path_shim_rows_are_checked(self):
        update = self.update_path_fixture()
        rows = json.loads((self.root / checker.SHIM_LEDGER).read_text())["shims"][:2]
        cases = {"unknown path": ({**update, "path": "feature"}, "invalid agent shim row"),
                 "newest lastRequired": ({**update, "lastRequired": "0.21.5"}, "not older than the newest supported")}
        for name, (row, message) in cases.items():
            with self.subTest(name):
                self.write_shims([*rows, row])
                with self.assertRaisesRegex(ValueError, message):
                    self.main("--list")

    def test_candidate_review_names_the_shims_promotion_would_retire(self):
        self.update_path_fixture()
        ledger = (self.root / checker.SHIM_LEDGER).read_bytes()
        with patch("sys.stderr", new_callable=io.StringIO) as stderr:
            self.assertEqual(self.receipt("--identity", json.dumps(CANDIDATE), "--skip-docker")["result"], "success")
        self.assertIn("Promoting Agent 0.21.6 makes these agent shims due in web/sidecar/agent_shims.json: old-probe\n",
                      stderr.getvalue())
        self.assertNotIn("mid-probe", stderr.getvalue())
        self.assertNotIn("update-probe", stderr.getvalue())
        self.assertEqual((self.root / checker.SHIM_LEDGER).read_bytes(), ledger)

    def test_native_contract_does_not_promote_a_supported_release(self):
        path = self.root / "web/sidecar/agent_support.json"
        record = json.loads(path.read_text())
        record["nativeContracts"] = {"served-local-policy-v1": ["f" * 40], "captured-command-v1": ["e" * 40],
                                     "message-reactions-v1": ["d" * 40], "image-attach-v1": ["c" * 40]}
        path.write_text(json.dumps(record))
        self.assertEqual(checker.supported_releases(self.root), [checker.stable_identity(r) for r in RELEASES])
        for invalid in (None, [], {"unknown": ["f" * 40]}, {"served-local-policy-v1": []},
                        {"served-local-policy-v1": ["0.22.4"]}, {"served-local-policy-v1": [None]},
                        {"served-local-policy-v1": ["f" * 40, "f" * 40]}):
            with self.subTest(invalid=invalid):
                record["nativeContracts"] = invalid
                path.write_text(json.dumps(record))
                with self.assertRaises(ValueError):
                    checker.supported_releases(self.root)

    def test_worker_policy_reaches_the_shared_test_entry_point(self):
        original = self.tools.run
        environments = []
        def run(command, **kwargs):
            if str(command[0]).endswith('/sidecar/scripts/test.sh'):
                environments.append(kwargs['env'])
            return original(command, **kwargs)
        with patch.dict(os.environ, {'TALARIA_SIDECAR_WORKERS': '8', 'TALARIA_SIDECAR_TOTAL_WORKERS': '12'}), \
                patch.object(checker.subprocess, 'run', side_effect=run):
            self.main('--skip-docker')
        self.assertEqual(len(environments), 1)
        self.assertEqual(environments[0]['TALARIA_SIDECAR_WORKERS'], '8')
        self.assertEqual(environments[0]['TALARIA_SIDECAR_TOTAL_WORKERS'], '12')

    def receipt(self, *argv):
        path = self.root / "receipts/result.json"
        try:
            self.main(*argv, "--receipt", str(path))
        finally:
            self.last = json.loads(path.read_text()) if path.exists() else None
        return self.last

    def test_record_that_cannot_claim_three_version_support_fails_before_provisioning(self):
        def changed(index, **values):
            releases = copy.deepcopy(RELEASES)
            releases[index].update(values)
            return releases

        cases = {
            "two releases": (RELEASES[:2], RELEASES[1]),
            "four releases": ([*RELEASES, release("v2026.9.11", "0.21.2", "f")], RELEASES[1]),
            "duplicate source": (changed(2, sourceRevision="a" * 40), RELEASES[1]),
            "duplicate tag": (changed(2, releaseTag="v2026.9.14"), RELEASES[1]),
            "duplicate version": (changed(2, version="0.21.3"), RELEASES[1]),
            "duplicate image": (changed(2, image=RELEASES[0]["image"]), RELEASES[1]),
            "prerelease version": (changed(2, version="0.21.5rc1"), RELEASES[1]),
            "mutable image": (changed(2, image="docker.io/nousresearch/hermes-agent:latest"), RELEASES[1]),
            "branch source": (changed(2, sourceRevision="main"), RELEASES[1]),
            "unvalidated entry": (changed(2, validatedBy=""), RELEASES[1]),
            "active pin outside": (RELEASES, release("v2026.9.11", "0.21.2", "f")),
            "active pin image differs": (RELEASES, {**RELEASES[1], "image": RELEASES[1]["image"][:-1] + "f"}),
        }
        for name, (releases, active) in cases.items():
            for argv in (["--list"], ["--skip-docker"], ["--release", "v2026.9.21", "--skip-docker"]):
                with self.subTest(name, argv=argv):
                    self.write(releases, active)
                    self.tools.commands.clear()
                    with self.assertRaises(ValueError):
                        self.main(*argv)
                    self.assertEqual(self.tools.commands, [])

    def test_unsupported_release_selection_is_refused(self):
        with self.assertRaisesRegex(ValueError, "not a supported release"):
            self.main("--release", "v0.21.6", "--skip-docker")

    def test_supported_release_passes_with_a_complete_receipt(self):
        receipt = self.receipt("--release", "v2026.9.14")
        self.assertEqual(receipt, {
            "kind": "supported", **{key: RELEASES[0][key] for key in checker.IDENTITY}, "webRevision": "e" * 40,
            "python": "3.13.7", "tests": {"passed": 39, "failed": 0, "skipped": 1}, "imageVerified": True,
            "result": "success", "diagnostics": "result.junit.xml",
            "sshConfigApproval": {"observations": approval_report()},
            "compressionBackoff": {"observations": compression_report()}, "agentProbe": {"checks": [], "findings": []}})
        # The release tag lands as a local tag so git-derived Agent versions can resolve it.
        self.assertEqual(self.tools.refspec, "+refs/tags/v2026.9.14:refs/tags/v2026.9.14")
        probe = next(command for command in self.tools.commands if command[-2:] == [str(self.root / "releases/agent_probe.py"), "0.21.3"])
        self.assertTrue(probe)
        self.assertIn(["uv", "sync", "--frozen", "--no-dev", "--extra", "mcp", "--python", "3.13"], self.tools.commands)
        self.assertEqual(len([command for command in self.tools.commands if command[:2] == ["docker", "run"]]), 1)

    def test_active_pin_is_the_default_selection(self):
        self.assertEqual(self.receipt("--skip-docker")["releaseTag"], "v2026.9.21")
        self.assertEqual(self.last["kind"], "active")

    def test_release_image_runs_the_same_retained_state_probe_as_source(self):
        promoted = [*RELEASES[:2], release("v0.22.2", "0.22.2", "c")]
        self.write(promoted, promoted[-1])
        with patch.dict(globals(), RELEASES=promoted):
            self.receipt("--release", "v0.22.2")
        image_probe = next(command for command in self.tools.commands if command[:2] == ["docker", "run"])
        self.assertIn("TALARIA_AGENT_UPGRADE_PROBE=1", image_probe)
        self.assertEqual(self.tools.probe_envs[-1]["TALARIA_AGENT_UPGRADE_PROBE"], "1")

    def test_moved_tag_fails_with_a_receipt(self):
        self.tools.head["refs/tags/v2026.9.24"] = "f" * 40
        with self.assertRaisesRegex(RuntimeError, "tag moved"):
            self.receipt("--release", "v2026.9.24", "--skip-docker")
        self.assertEqual(self.last["result"], "failure")
        self.assertIn("f" * 40, self.last["failure"])
        self.assertEqual(self.tools.ran("uv"), [])

    def test_unpublished_or_prerelease_tag_fails_before_provisioning(self):
        for published in ({"draft": True, "prerelease": False}, {"draft": False, "prerelease": True}, {}):
            with self.subTest(published):
                self.tools.published = published
                self.tools.commands.clear()
                with self.assertRaisesRegex(RuntimeError, "published stable"):
                    self.receipt("--release", "v2026.9.24", "--skip-docker")
                self.assertEqual(self.tools.ran("uv"), [])
                self.assertIsNone(self.tools.fetched)

    def test_unverified_release_image_fails(self):
        for attribute, value, message in (("tag_digest", "sha256:" + "f" * 64, "tag image"),
                                          ("image_revision", "f" * 40, "source label")):
            with self.subTest(attribute):
                setattr(self.tools, attribute, value)
                with self.assertRaisesRegex(RuntimeError, message):
                    self.receipt("--release", "v2026.9.24")
                self.assertFalse(self.last["imageVerified"])
                setattr(self.tools, attribute, None)

    def test_unlabelled_image_is_verified_by_its_build_stamp_and_release_attempt(self):
        sha = RELEASES[2]["sourceRevision"]
        self.tools.stamp = {"commit": sha, "branch": "rc.4-v2026.9.24", "dirty": False, "source": "ci"}
        self.tools.tag_digest = "sha256:" + "f" * 64  # the release tag kept an earlier attempt's image
        self.tools.remote_tags["rc.4-v2026.9.24"] = sha
        self.assertTrue(self.receipt("--release", "v2026.9.24")["imageVerified"])
        self.assertIn(["docker", "pull", "docker.io/nousresearch/hermes-agent:rc.4-v2026.9.24"], self.tools.commands)
        for change, message in (({"remote_tags": {"rc.4-v2026.9.24": "f" * 40}}, "tag image"),
                                ({"attempt_digest": "sha256:" + "e" * 64}, "tag image"),
                                ({"stamp": {**self.tools.stamp, "branch": "rc.4-v2026.9.21"}}, "tag image"),
                                ({"stamp": {**self.tools.stamp, "commit": "f" * 40}}, "source label"),
                                ({"stamp": {**self.tools.stamp, "dirty": True}}, "clean CI build"),
                                ({"stamp": {**self.tools.stamp, "source": "local"}}, "clean CI build")):
            with self.subTest(change), patch.multiple(self.tools, **change):
                with self.assertRaisesRegex(RuntimeError, message):
                    self.receipt("--release", "v2026.9.24")
                self.assertFalse(self.last["imageVerified"])

    def test_release_without_a_plain_docker_tag_is_verified_by_its_release_attempt(self):
        sha = RELEASES[2]["sourceRevision"]
        self.tools.stamp = {"commit": sha, "branch": "rc.15-v2026.9.24", "dirty": False, "source": "ci"}
        self.tools.remote_tags["rc.15-v2026.9.24"] = sha
        self.tools.missing_tags = {"v2026.9.24"}
        self.assertTrue(self.receipt("--release", "v2026.9.24")["imageVerified"])
        self.assertIn(["docker", "pull", "docker.io/nousresearch/hermes-agent:rc.15-v2026.9.24"], self.tools.commands)
        for change in ({"missing_tags": {"v2026.9.24", "rc.15-v2026.9.24"}},
                       {"attempt_digest": "sha256:" + "e" * 64},
                       {"remote_tags": {}}):
            with self.subTest(change), patch.multiple(self.tools, **change):
                with self.assertRaisesRegex(RuntimeError, "tag image does not match"):
                    self.receipt("--release", "v2026.9.24")
                self.assertFalse(self.last["imageVerified"])
        with patch.multiple(self.tools, pull_error="manifest for {ref} not found: manifest unknown: manifest unknown"):
            self.assertTrue(self.receipt("--release", "v2026.9.24")["imageVerified"])  # the classic image store
        for error in ("toomanyrequests: rate limit exceeded",
                      'error getting credentials - err: exec: "docker-credential-gone": executable file not found in $PATH'):
            with self.subTest(error), patch.multiple(self.tools, pull_error=error):
                with self.assertRaises(subprocess.CalledProcessError):  # only a missing tag is skipped
                    self.receipt("--release", "v2026.9.24")
                self.assertFalse(self.last["imageVerified"])

    def test_failed_candidate_reports_counts_and_leaves_the_record_intact(self):
        record = (self.root / "web/sidecar/agent_support.json").read_bytes()
        self.tools.sidecar_failures = 2
        self.tools.requires_python = ">=3.11,<3.15"
        with self.assertRaises(subprocess.CalledProcessError):
            self.receipt("--identity", json.dumps(CANDIDATE), "--skip-docker")
        self.assertEqual(self.last["kind"], "candidate")
        self.assertEqual((self.last["sourceRevision"], self.last["webRevision"]), ("d" * 40, "e" * 40))
        self.assertEqual(self.last["tests"], {"passed": 37, "failed": 2, "skipped": 1})
        self.assertEqual(self.last["result"], "failure")
        self.assertTrue((self.root / "receipts" / self.last["diagnostics"]).is_file())
        self.assertIn(["uv", "sync", "--frozen", "--no-dev", "--extra", "mcp", "--python", "3.14"], self.tools.commands)
        self.assertEqual((self.root / "web/sidecar/agent_support.json").read_bytes(), record)

    def test_candidate_identity_must_be_immutable(self):
        with self.assertRaises(ValueError):
            self.main("--identity", json.dumps({**CANDIDATE, "sourceRevision": "main"}), "--skip-docker")
        self.assertEqual(self.tools.commands, [])

    def test_upstream_observations_do_not_block_talaria_integration(self):
        self.tools.approval_reports[CANDIDATE["version"]] = approval_report(relative_gate=False)
        self.tools.compression_reports[CANDIDATE["version"]] = compression_report(growth=False)
        findings = [{"name": "mcp_execution_deadline", "case": "explicit/sequential",
                     "expected": "completed", "actual": "tool_timeout"}]
        self.tools.probe_findings[CANDIDATE["version"]] = findings
        receipt = self.receipt("--identity", json.dumps(CANDIDATE))
        self.assertEqual(receipt["result"], "success")
        self.assertEqual(receipt["tests"], {"passed": 39, "failed": 0, "skipped": 1})
        self.assertTrue(receipt["imageVerified"])
        self.assertEqual(receipt["sshConfigApproval"]["observations"], approval_report(relative_gate=False))
        self.assertEqual(receipt["compressionBackoff"]["observations"], compression_report(growth=False))
        self.assertEqual(receipt["agentProbe"]["findings"], findings)

    def test_upstream_observations_survive_a_real_probe_failure(self):
        self.tools.compression_reports[CANDIDATE["version"]] = compression_report(growth=False)
        self.tools.probe_failures.add(CANDIDATE["version"])
        self.tools.probe_findings[CANDIDATE["version"]] = [{"name": "mcp_execution_deadline"}]
        with self.assertRaises(subprocess.CalledProcessError):
            self.receipt("--identity", json.dumps(CANDIDATE))
        self.assertEqual(self.last["result"], "failure")
        self.assertEqual(self.last["compressionBackoff"]["observations"]["grown"]["compressionCalls"], 0)
        self.assertEqual(self.last["agentProbe"]["findings"], self.tools.probe_findings[CANDIDATE["version"]])
        self.assertEqual(self.tools.ran("docker"), [])
        self.assertFalse(any(command[0].endswith("test.sh") for command in self.tools.commands))

    def test_upstream_findings_cannot_mask_failed_sidecar_tests(self):
        self.tools.probe_findings[CANDIDATE["version"]] = [{"name": "mcp_execution_deadline"}]
        self.tools.sidecar_failures = 1
        with self.assertRaises(subprocess.CalledProcessError):
            self.receipt("--identity", json.dumps(CANDIDATE))
        self.assertEqual(self.last["result"], "failure")
        self.assertEqual(self.last["tests"]["failed"], 1)
        # The image check runs beside the suite (TAL-1599), but a failed suite never counts as a verified release.
        self.assertFalse(self.last["imageVerified"])

    def test_a_shard_records_its_cases_and_the_suite_beside_the_image_check(self):
        # A release checks each Agent in three shard jobs (TAL-1599); the join proves their cases cover the suite once.
        tag = RELEASES[-1]["releaseTag"]
        with patch("sys.stdout", new_callable=io.StringIO) as stdout:
            receipt = self.receipt("--release", tag, "--shard", "2/3")
        suite = ["t.py::a", "t.py::b", "u.py::c"]
        self.assertEqual(receipt["shard"], {"shard": "2/3", "suiteCases": 3, "cases": ["t.py::b", "u.py::c"],
                                            "suiteDigest": hashlib.sha256("\n".join(suite).encode()).hexdigest()})
        self.assertEqual((receipt["result"], receipt["imageVerified"]), ("success", True))
        self.assertIn("--shard=2/3", self.tools.ran("test.sh")[0])
        for name in ("Agent checkout", "Agent probe", "sidecar suite shard 2/3", "image verification finished"):
            self.assertRegex(stdout.getvalue(), rf"\[\d\d:\d\d:\d\dZ \+\d+s\] {name}")
        # A suite runner that ran another shard never passes as this one.
        self.tools.coverage_shard = "1/3"
        with self.assertRaisesRegex(RuntimeError, "ran shard 1/3, not 2/3"):
            self.receipt("--release", tag, "--shard", "2/3")
        self.assertEqual(self.last["result"], "failure")

    def test_first_sidecar_shard_joins_a_failed_probe_after_running_the_suite(self):
        self.tools.probe_failures.add(RELEASES[1]["version"])
        with self.assertRaises(subprocess.CalledProcessError):
            self.receipt("--skip-docker", "--shard", "1/3")
        self.assertEqual(self.last["result"], "failure")
        self.assertIn("agentProbe", self.last)
        self.assertEqual(self.last.get("shard", {}).get("shard"), "1/3")

    def test_other_sidecar_shards_do_not_repeat_the_probe(self):
        receipt = self.receipt("--skip-docker", "--shard", "2/3")
        self.assertEqual((receipt["result"], receipt["shard"]["shard"]), ("success", "2/3"))
        self.assertEqual(self.tools.probe_envs, [])
        self.assertNotIn("agentProbe", receipt)

    def test_first_sidecar_shard_runs_the_probe_beside_the_suite(self):
        overlap = threading.Barrier(2, timeout=10)

        def run(command, **kwargs):
            if kwargs.get("env", {}).get("TALARIA_AGENT_PROBE_REPORT") or str(command[0]).endswith("/test.sh"):
                overlap.wait()
            return self.tools.run(command, **kwargs)

        with patch.object(checker.subprocess, "run", side_effect=run):
            receipt = self.receipt("--skip-docker", "--shard", "1/3")
        self.assertIn("agentProbe", receipt)
        self.assertEqual(len(self.tools.probe_envs), 1)

    def test_hosted_checker_leaves_disposable_homes_to_the_runner(self):
        with patch.object(tempfile, "tempdir", str(self.root)), patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}):
            self.receipt("--skip-docker", "--shard", "1/3")
        self.assertTrue(Path(self.tools.suite_env["HOME"]).is_dir())
        self.assertTrue(Path(self.tools.probe_envs[0]["HOME"]).is_dir())
        self.assertEqual(self.tools.suite_env["GITHUB_ACTIONS"], "true")

    def test_a_shard_takes_no_selectors(self):
        for argv in (["--shard", "0/3"], ["--shard", "4/3"], ["--shard", "1/3", "tests/test_x.py"], ["--shard", "1", "--skip-sidecar-tests"]):
            with self.subTest(argv=argv), patch("sys.stderr", new_callable=io.StringIO), self.assertRaises(SystemExit):
                self.main("--release", RELEASES[-1]["releaseTag"], *argv)

    def test_release_image_must_reproduce_upstream_observations(self):
        self.receipt("--release", RELEASES[-1]["releaseTag"])
        run = next(command for command in self.tools.ran("docker") if command[:2] == ["docker", "run"])
        self.assertIn("TALARIA_AGENT_COMPRESSION_EXPECTED=" + json.dumps(compression_report()), run)
        self.assertIn("TALARIA_AGENT_SSH_EXPECTED=" + json.dumps(approval_report()), run)

    def test_candidate_and_canary_require_retained_state_probes_even_without_sidecar_tests(self):
        for selector in (["--identity", json.dumps(CANDIDATE)], ["--main", "9" * 40]):
            with self.subTest(selector=selector):
                self.main(*selector, "--skip-docker", "--skip-sidecar-tests")
                self.assertEqual(self.tools.probe_envs[-1].get("TALARIA_AGENT_UPGRADE_PROBE"), "1")
        self.main("--skip-docker", "--skip-sidecar-tests")
        self.assertEqual(self.tools.probe_envs[-1].get("TALARIA_AGENT_UPGRADE_PROBE"), "0")
        promoted = [*RELEASES[:2], release("v0.22.2", "0.22.2", "c")]
        self.write(promoted, promoted[-1])
        with patch.dict(globals(), RELEASES=promoted):
            self.main("--release", "v0.22.2", "--skip-docker", "--skip-sidecar-tests")
        self.assertEqual(self.tools.probe_envs[-1].get("TALARIA_AGENT_UPGRADE_PROBE"), "1")

    def test_main_canary_uses_an_exact_commit_and_its_own_python(self):
        self.write([], RELEASES[1])  # A canary never depends on, or enters, the stable record.
        receipt = self.receipt("--main", "9" * 40, "--python", "3.14")
        self.assertEqual((receipt["kind"], receipt["sourceRevision"], receipt["result"]), ("canary", "9" * 40, "success"))
        self.assertNotIn("releaseTag", receipt)
        self.assertEqual(self.tools.fetched, "9" * 40)
        self.assertIn(["uv", "sync", "--frozen", "--no-dev", "--extra", "mcp", "--python", "3.14"], self.tools.commands)
        self.assertEqual(next(command for command in self.tools.commands if command[-1].endswith("agent_probe.py"))[-1],
                         str(self.root / "releases/agent_probe.py"))
        self.assertEqual(self.tools.ran("docker"), [])
        self.tools.urlopen_mock.assert_not_called()
        with self.assertRaisesRegex(ValueError, "exact commit"):
            self.main("--main", "main")

    def provisioned(self):
        return [command[-1] for command in self.tools.commands if command[:2] == ["git", "init"]]

    def test_uv_uses_the_requested_cache_during_provisioning(self):
        cache = str(self.root / "shared-uv")
        with patch.dict(os.environ, {"UV_CACHE_DIR": cache}):
            self.main("--skip-docker")
        self.assertEqual(self.tools.uv_cache, cache)

    def test_image_only_checkout_skips_pm_until_a_suite_needs_it(self):
        self.main("--skip-sidecar-tests")
        self.assertTrue(self.tools.ran("docker"))
        tools = self.cache / "v2026.9.21.pm/tools/facts.json"
        self.assertFalse(tools.exists())
        self.main("--skip-docker")
        self.assertTrue(tools.is_file())

    def test_supported_release_is_cached_and_reused(self):
        self.receipt("--release", "v2026.9.14", "--skip-docker")
        self.assertEqual(self.provisioned(), [str(self.cache / "v2026.9.14")])
        self.tools.commands.clear()
        self.tools.urlopen_mock.reset_mock()
        receipt = self.receipt("--release", "v2026.9.14", "--skip-docker")
        self.assertEqual((receipt["result"], receipt["tests"]["passed"]), ("success", 39))
        self.assertEqual((self.provisioned(), self.tools.ran("uv")), ([], []))
        self.tools.urlopen_mock.assert_not_called()
        self.assertEqual(len(self.tools.ran("test.sh")), 1)
        self.assertTrue(any(command[-2:] == [str(self.root / "releases/agent_probe.py"), "0.21.3"] for command in self.tools.commands))
        # The suite seeds its plugin cases' PM store from the tools provisioned beside the release, never a download.
        self.assertEqual(self.tools.suite_env["TALARIA_WEB_PM_TOOLS"], str(self.cache / "v2026.9.14.pm/tools"))
        self.assertTrue((self.cache / "v2026.9.14.pm/tools/facts.json").is_file())

    def test_stale_or_broken_cache_entry_is_reprovisioned(self):
        self.receipt("--release", "v2026.9.14", "--skip-docker")
        marker = self.cache / "v2026.9.14.ready"
        for damage in (lambda: marker.write_text(json.dumps({**json.loads(marker.read_text()), "sourceRevision": "f" * 40})),
                       lambda: marker.write_text(json.dumps({**json.loads(marker.read_text()), "sync": ["uv", "sync"]})),
                       lambda: marker.write_text(json.dumps({key: value for key, value in json.loads(marker.read_text()).items() if key != "pm"})),
                       lambda: marker.write_text("{"),
                       lambda: (self.cache / "v2026.9.14/.venv/bin/python").unlink(),
                       lambda: (self.cache / "v2026.9.14.pm/tools/facts.json").unlink()):
            with self.subTest(damage):
                damage()
                self.tools.commands.clear()
                self.receipt("--release", "v2026.9.14", "--skip-docker")
                self.assertEqual(self.provisioned(), [str(self.cache / "v2026.9.14")])
                self.assertTrue((self.cache / "v2026.9.14.pm/tools/facts.json").is_file())
        self.tools.commands.clear()
        for _ in range(2):  # an explicit interpreter request may resolve differently each run, so it always provisions
            self.tools.commands.clear()
            self.receipt("--release", "v2026.9.14", "--skip-docker", "--python", "3.12")
            self.assertIn(["uv", "sync", "--frozen", "--no-dev", "--extra", "mcp", "--python", "3.12"], self.tools.commands)
        self.tools.commands.clear()
        self.receipt("--release", "v2026.9.14", "--skip-docker")  # back to the newest Python the lockfile allows
        self.assertIn(["uv", "sync", "--frozen", "--no-dev", "--extra", "mcp", "--python", "3.13"], self.tools.commands)

    def test_release_leaving_the_record_is_deleted_unless_another_run_holds_it(self):
        self.receipt("--release", "v2026.9.14", "--skip-docker")
        (self.cache / "v2026.9.14.python").mkdir()  # an interpreter uv downloaded for it
        self.receipt("--release", "v2026.9.24", "--skip-docker")
        newer = release("v0.21.6", "0.21.6", "d")
        self.write([*RELEASES[1:], newer], active=RELEASES[1])
        with open(self.cache / "v2026.9.24.lock") as held:
            fcntl.flock(held, fcntl.LOCK_SH)
            self.receipt("--release", "v2026.9.21", "--skip-docker")
            self.assertTrue((self.cache / "v2026.9.24").is_dir())  # still in the record
            self.write([RELEASES[1], newer, release("v0.21.7", "0.21.7", "8")], active=RELEASES[1])
            self.receipt("--release", "v2026.9.21", "--skip-docker")
            self.assertTrue((self.cache / "v2026.9.24.ready").is_file())  # in use elsewhere
        self.assertEqual({path.name for path in self.cache.iterdir() if path.name.startswith("v2026.9.14")}, {"v2026.9.14.lock"})
        self.receipt("--release", "v2026.9.21", "--skip-docker")
        # Lock files stay, so every run locks the same file for a tag.
        self.assertEqual(sorted(path.name for path in self.cache.iterdir()),
                         ["v2026.9.14.lock", "v2026.9.21", "v2026.9.21.lock", "v2026.9.21.pm", "v2026.9.21.ready", "v2026.9.24.lock"])

    def test_candidate_and_canary_checkouts_are_removed(self):
        self.receipt("--identity", json.dumps(CANDIDATE), "--skip-docker")
        self.write([], RELEASES[1])
        self.receipt("--main", "9" * 40)
        checkouts = [checkout for checkout in self.provisioned() if not Path(checkout).is_relative_to(self.cache)]
        self.assertEqual(len(checkouts), 2)
        for checkout in checkouts:
            self.assertFalse(Path(checkout).exists())
            self.assertNotEqual(Path(checkout).parent.parent, self.cache)

    def test_extra_command_holds_the_release_and_returns_its_status(self):
        lock, path = self.cache / "v2026.9.21.lock", self.root / "receipts/result.json"
        # --command takes the rest of the arguments, so the receipt goes first.
        self.main("--receipt", str(path), "--skip-docker", "--skip-sidecar-tests", "--command", "hold-check", str(lock), "0")
        self.assertEqual((json.loads(path.read_text())["result"], self.tools.release_free, self.tools.ran("test.sh")),
                         ("success", False, []))
        with self.assertRaises(SystemExit) as raised:
            self.main("--receipt", str(path), "--skip-docker", "--skip-sidecar-tests", "--command", "hold-check", str(lock), "3")
        self.assertEqual((raised.exception.code, json.loads(path.read_text())["result"]), (3, "failure"))

    def test_lockfile_selects_the_newest_allowed_python(self):
        for requires, expected in ((">=3.11, <3.14", "3.13"), (">=3.11,<3.15", "3.14"), (">=3.12,<=3.12", "3.12"),
                                   ("==3.11.*", "3.11"), (">=3.11,!=3.14.*", "3.13"), ("~=3.13", "3.14"),
                                   (">=3.11,<4", "3.14"), ("<=3.13", "3.13"), (">=3.11.4,<3.13", "3.12"), ("~=3.12.1", "3.12")):
            with self.subTest(requires), tempfile.TemporaryDirectory() as agent:
                (Path(agent) / "uv.lock").write_text(f'requires-python = "{requires}"\n')
                self.assertEqual(checker.lockfile_python(Path(agent)), expected)
        with tempfile.TemporaryDirectory() as agent:
            (Path(agent) / "uv.lock").write_text('requires-python = ">=3.15"\n')
            with self.assertRaisesRegex(RuntimeError, "no supported Python"):
                checker.lockfile_python(Path(agent))


class CommittedRecordTests(unittest.TestCase):
    def test_release_list_step_propagates_selector_failure(self):
        lines = (REPOSITORY / ".github/workflows/web-verify.yml").read_text().splitlines()
        step = lines.index("      - name: Validate the support record and list its releases")
        run = next(index for index in range(step + 1, len(lines)) if lines[index].startswith("        run:"))
        command = lines[run].split("run:", 1)[1].strip()
        if command == "|":
            body = []
            for line in lines[run + 1:]:
                if not line.startswith("          "):
                    break
                body.append(line[10:])
            command = "\n".join(body)
        with tempfile.TemporaryDirectory(prefix="talaria-agent-matrix-") as directory:
            root = Path(directory)
            selector = root / "python3"
            selector.write_text("#!/bin/sh\nexit 17\n")
            selector.chmod(0o755)
            output = root / "output"
            result = subprocess.run(["/bin/bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", command],
                                    env={"PATH": str(root), "GITHUB_OUTPUT": str(output)}, capture_output=True, text=True)
            self.assertEqual(result.returncode, 17, result.stderr)
            self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
