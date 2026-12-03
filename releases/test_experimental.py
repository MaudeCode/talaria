"""Experimental Web artifact identity, bundling and GHCR tag decisions with local Git and synthetic data only."""

import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from build import CONTRACTS, bundled_peers, experimental_component, require_bundled_contracts
from experimental import AGENT_SUPPORT, MOVING, NIGHTLY, moves_forward, newest_published, pruned, publish_base, push
from plan import git

REPOSITORY = Path(__file__).resolve().parents[1]


class ExperimentalTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="talaria-experimental-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.git("init", "-b", "main")
        for name in ("scripts/stamp-release.py", "web/sidecar/agent_dependency.json", "web/contract_versions.json",
                     "app/ci/release_notes.py", "contracts/whats-new.schema.json"):
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(REPOSITORY / name, target)
        (self.root / "web/.gitignore").write_text("_release.json\n_whats_new.json\n")
        self.commit("synthetic Web source")

    def git(self, *args):
        return subprocess.check_output([
            "git", "-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid",
            "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", *args,
        ], cwd=self.root, env={**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"},
            text=True, stderr=subprocess.PIPE).strip()

    def commit(self, message):
        self.git("add", ".")
        self.git("commit", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")

    def stamp(self, component):
        return subprocess.run([sys.executable, "scripts/stamp-release.py", "web", "--version", component["version"],
                               "--source-revision", component["sourceRevision"], "--tag", component["tag"]],
                              cwd=self.root, capture_output=True, text=True, check=False)

    def test_version_follows_the_next_patch_after_the_latest_stable_tag_and_the_source(self):
        with self.assertRaisesRegex(ValueError, "Stable"):
            experimental_component(self.root)
        for tag in ("web-v1.9.9", "web-v1.10.0", "web-v1.2.0", "web-exp-v2.0.0", "app-v3.0.0"):
            self.git("tag", tag)
        source = self.git("rev-parse", "HEAD")
        with patch("build.git", side_effect=lambda root, *args: "012345678901" + "c" * 28 if args[0] == "rev-parse" else git(root, *args)), \
                self.assertRaisesRegex(ValueError, "SemVer"):
            experimental_component(self.root)
        self.assertEqual(experimental_component(self.root), {
            "version": f"1.10.1-exp.{source[:12]}", "sourceRevision": source, "tag": f"web-exp-v1.10.1-exp.{source[:12]}",
        })

    def test_release_json_carries_the_experimental_runtime_identity(self):
        self.git("tag", "web-v1.4.0")
        component = experimental_component(self.root)
        stamped = self.stamp(component)
        self.assertEqual(stamped.returncode, 0, stamped.stderr)
        release = json.loads((self.root / "web/_release.json").read_text())
        pin = json.loads((REPOSITORY / "web/sidecar/agent_dependency.json").read_text())
        versions = json.loads((REPOSITORY / "web/contract_versions.json").read_text())
        self.assertEqual(release, {
            "version": component["version"], "tag": component["tag"],
            "sourceRevision": component["sourceRevision"], "releaseSet": component["sourceRevision"],
            "contracts": {"appWeb": [versions["appWeb"]["fixtureVersion"]], "webRelay": [versions["webRelay"]["protocolVersion"]]},
            "compatibleAgent": {**pin["x-talaria"], "image": pin["services"]["hermes-agent"]["image"]},
        })

    def test_stable_and_experimental_stamps_package_the_generated_web_announcement(self):
        self.git("tag", "web-v1.4.0")
        self.assertEqual(self.stamp(experimental_component(self.root)).returncode, 0)
        self.assertFalse((self.root / "web/_whats_new.json").exists(), "a release that announces nothing stays quiet")
        (self.root / "web/_release.json").unlink()
        fragment = self.root / "changelog.d/TAL-2.json"
        fragment.parent.mkdir()
        fragment.write_text(json.dumps({"entries": [
            {"category": "Added", "summary": "App only", "highlight": False,
             "announcement": {"title": "App row", "description": "Only the App shows this.", "icon": "chat"}},
            {"category": "Added", "summary": "Search", "highlight": False, "components": ["web"],
             "announcement": {"title": "Search everywhere", "description": "Find any message.", "icon": "search"}}]}))
        source = self.commit("TAL-2: announce a Web change")
        for component in (experimental_component(self.root), {"version": "1.5.0", "sourceRevision": source, "tag": "web-v1.5.0"}):
            with self.subTest(tag=component["tag"]):
                output = self.root.parent / f"{self.root.name}-whats-new.json"
                self.addCleanup(output.unlink, missing_ok=True)
                subprocess.run([sys.executable, "app/ci/release_notes.py", "announcement", "--component", "web",
                                "--target", "HEAD", "--version", component["version"], "--output", str(output)],
                               cwd=self.root, check=True, capture_output=True)
                stamped = self.stamp(component)
                self.assertEqual(stamped.returncode, 0, stamped.stderr)
                packaged = (self.root / "web/_whats_new.json").read_text()
                self.assertEqual(packaged, output.read_text())
                self.assertEqual([row["id"] for row in json.loads(packaged)["rows"]], ["TAL-2-2"])
                self.assertEqual(json.loads(packaged)["version"], component["version"])
                refused = self.stamp(component)
                self.assertNotEqual(refused.returncode, 0)
                for name in ("_release.json", "_whats_new.json"):
                    (self.root / "web" / name).unlink()

    def test_stamp_rejects_an_experimental_version_for_another_source_or_channel(self):
        source = self.git("rev-parse", "HEAD")
        other = "b" * 12 if source[:12] != "b" * 12 else "c" * 12
        for version, tag in ((f"1.4.0-exp.{other}", f"web-exp-v1.4.0-exp.{other}"),
                             (f"1.4.0-exp.{source[:12]}", f"web-v1.4.0-exp.{source[:12]}")):
            with self.subTest(version=version, tag=tag):
                stamped = self.stamp({"version": version, "sourceRevision": source, "tag": tag})
                self.assertNotEqual(stamped.returncode, 0)
                self.assertFalse((self.root / "web/_release.json").exists())

    def tarball(self, manifest, bundled=None):
        path = self.root / "package.tgz"
        with tarfile.open(path, "w:gz") as archive:
            entries = {"package/package.json": manifest}
            if bundled is not None:
                entries[f"package/node_modules/{CONTRACTS}/package.json"] = bundled
            for name, document in entries.items():
                data = json.dumps(document).encode()
                info = tarfile.TarInfo(name)
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
        return path

    def test_packed_tarball_must_bundle_its_exact_contracts(self):
        version = "1.4.0-exp.aaaaaaaaaaaa"
        manifest = {"name": "@maudecode/talaria-web", "version": version, "bundleDependencies": [CONTRACTS]}
        contracts = {"name": CONTRACTS, "version": version}
        require_bundled_contracts(self.tarball(manifest, contracts), version)
        for label, candidate in (
            ("no bundleDependencies", self.tarball({**manifest, "bundleDependencies": []}, contracts)),
            ("contracts not packed", self.tarball(manifest)),
            ("other contracts version", self.tarball(manifest, {**contracts, "version": "1.4.0"})),
        ):
            with self.subTest(label), self.assertRaisesRegex(ValueError, "bundle"):
                require_bundled_contracts(candidate, version)

    def test_bundle_carries_direct_dependencies_the_contracts_closure_peers_on(self):
        package = self.root / "package"
        manifests = {
            ".": {"dependencies": {CONTRACTS: "1", "ws": "8", "zod": "4", "seek-bzip": "2"}},
            f"node_modules/{CONTRACTS}": {"dependencies": {"@orpc/server": "1"}},
            "node_modules/@orpc/server": {"peerDependencies": {"ws": ">=8", "crossws": ">=0.3"}},
            "node_modules/zod": {"peerDependencies": {"seek-bzip": ">=2"}},
        }
        for path, manifest in manifests.items():
            (package / path).mkdir(parents=True, exist_ok=True)
            (package / path / "package.json").write_text(json.dumps(manifest))
        self.assertEqual(bundled_peers(package), ["ws"])

    def test_experimental_tag_moves_only_forward(self):
        base = self.git("rev-parse", "HEAD")
        ahead = self.commit("newer main")
        self.git("checkout", "-q", "-b", "side", base)
        side = self.commit("diverged")
        self.assertTrue(moves_forward(self.root, None, base))
        self.assertTrue(moves_forward(self.root, base, ahead))
        self.assertTrue(moves_forward(self.root, ahead, ahead))
        self.assertFalse(moves_forward(self.root, ahead, base))
        self.assertFalse(moves_forward(self.root, ahead, side))
        with self.assertRaisesRegex(ValueError, "cannot order"):
            moves_forward(self.root, "d" * 40, ahead)

    def test_advance_reconciles_the_newest_published_commit_on_main(self):
        first = self.git("rev-parse", "HEAD")
        second = self.commit("second main commit")
        third = self.commit("third main commit")
        self.git("checkout", "-q", "-b", "side", first)
        side = self.commit("unmerged")
        # Publish completion order is arbitrary; commit order decides.
        published = [second, side, "e" * 40, third, first]
        self.assertEqual(newest_published(self.root, first, published, third), third)
        self.assertEqual(newest_published(self.root, None, published, third), third)
        self.assertEqual(newest_published(self.root, third, published, third), third)
        self.assertEqual(newest_published(self.root, first, published, second), second)
        self.assertEqual(newest_published(self.root, side, [first, second], third), side)

    def test_publish_decision_diffs_from_the_revision_experimental_names(self):
        """TAL-1986: a Web change whose own CI failed ships with the next green commit, so the base is the published
        revision rather than the push's; only a missing tag falls back to the push base."""
        published, before = "a" * 40, "b" * 40

        def fetched(returncode=0, stdout="", stderr=""):
            return patch("experimental.subprocess.run", return_value=subprocess.CompletedProcess([], returncode, stdout, stderr))

        manifest = json.dumps({"annotations": {"org.opencontainers.image.revision": published}})
        with fetched(stdout=manifest) as run:
            self.assertEqual(publish_base(before), published)
        self.assertEqual(run.call_args.args[0], ["oras", "manifest", "fetch", f"ghcr.io/maudecode/talaria-web-experimental:{MOVING}"])
        with fetched(1, stderr="Error: ghcr.io/maudecode/talaria-web-experimental:experimental: not found"):
            self.assertEqual(publish_base(before), before)
            self.assertEqual(publish_base(""), "")
        # A registry outage or an unannotated tag stops the run rather than guessing a base.
        with fetched(1, stderr="unauthorized"), self.assertRaisesRegex(ValueError, "could not read"):
            publish_base(before)
        with fetched(stdout="{}"), self.assertRaisesRegex(ValueError, "annotation"):
            publish_base(before)

    def test_push_annotates_the_agent_window_the_build_verified(self):
        """TAL-2834: a server reads a candidate's Agent window from the artifact before installing it."""
        build = self.root / "build"
        (build / "npm").mkdir(parents=True)
        window = [{"releaseTag": "v0.23.4", "version": "0.23.4", "sourceRevision": "a" * 40}]
        result = {"sourceRevision": "b" * 40, "version": "1.2.3-exp.bbbbbbbbbbbb", "tarball": "web.tgz"}
        for extra, pushed in (({"agentSupport": window}, True), ({}, False), ({"agentSupport": []}, False)):
            (build / "build-result.json").write_text(json.dumps({**result, **extra}))
            calls = []
            def run(args, **kwargs):
                calls.append(args)
                return subprocess.CompletedProcess(args, 1)
            with self.subTest(pushed=pushed), patch("experimental.subprocess.run", side_effect=run):
                if not pushed:
                    with self.assertRaisesRegex(ValueError, "Agent window"):
                        push(build)
                    self.assertEqual(calls, [])
                    continue
                push(build)
                oras = calls[-1]
                self.assertEqual(oras[:2], ["oras", "push"])
                self.assertIn(f"{AGENT_SUPPORT}={json.dumps(window, separators=(',', ':'))}", oras)
                self.assertIn(f"org.opencontainers.image.revision={'b' * 40}", oras)
                self.assertIn("org.opencontainers.image.version=1.2.3-exp.bbbbbbbbbbbb", oras)

    def test_retention_keeps_the_newest_fifty_and_the_experimental_target(self):
        def versions(moving, nightly=None):
            return [{"id": index, "created_at": f"2026-09-{1 + index // 24:02d}T{index % 24:02d}:00:00Z",
                     "metadata": {"container": {"tags": [f"sha-{index:040x}"] + ([MOVING] if index == moving else [])
                                                + ([NIGHTLY] if index == nightly else [])}}}
                    for index in range(60)]
        # Index 0 is the oldest; the newest fifty are 10..59.
        self.assertEqual(pruned(versions(moving=59)), list(range(9, -1, -1)))
        self.assertEqual(pruned(versions(moving=3)), [9, 8, 7, 6, 5, 4, 2, 1, 0])
        self.assertEqual(pruned(versions(moving=3)[:50]), [])
        self.assertEqual(pruned(versions(moving=59), protected=(MOVING, f"sha-{5:040x}")), [9, 8, 7, 6, 4, 3, 2, 1, 0])
        # TAL-1569: the build Nightly names survives too, even when it is older than the newest fifty.
        self.assertEqual(pruned(versions(moving=59, nightly=2)), [9, 8, 7, 6, 5, 4, 3, 1, 0])


if __name__ == "__main__":
    unittest.main()
