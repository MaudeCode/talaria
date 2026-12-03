"""Local Git and synthetic job receipts; no publication or cloud credentials."""

import os
import json
import shutil
import subprocess
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path

from plan import assemble, resolve
from release_set import COMPONENTS
from test_release_set import BRIDGE_IMAGE


class PlanTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="talaria-release-plan-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.git("init", "-b", "main")
        (self.root / "seed").write_text("synthetic upstream")
        self.git("add", ".")
        self.git("commit", "-m", "synthetic base")
        base = self.git("rev-parse", "HEAD")
        repository = Path(__file__).resolve().parents[1]
        for name in ("app/Talaria/Resources/Info.plist", "web/sidecar/agent_dependency.json", "web/sidecar/agent_support.json",
                     "web/contract_versions.json", "relay/convex/releaseInfo.json"):
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(repository / name, target)
        self.git("add", ".")
        self.git("commit", "-m", "synthetic release source")
        self.source = self.git("rev-parse", "HEAD")
        self.tags = {name: f"{name}-v{index}.0.0" for index, name in enumerate(COMPONENTS, 1)}
        for tag in self.tags.values():
            self.git("tag", "-a", tag, "-m", "synthetic tag")
        self.request = {"sourceRevision": self.source, "tags": self.tags, "relayDeploymentId": "synthetic-relay"}
        self.notes = {name: f"{name} notes" for name in COMPONENTS}

    def git(self, *args):
        return subprocess.check_output([
            "git", "-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid",
            "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", *args,
        ], cwd=self.root, env={**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"},
            text=True, stderr=subprocess.PIPE).strip()

    def receipts(self, plan, *, published=False):
        def receipt(gate, **values):
            return {"gate": gate, "sourceRevision": plan["releaseSet"], "result": "success",
                    "runUrl": "https://github.com/MaudeCode/talaria/actions/runs/1", **values}
        result = []
        for name in COMPONENTS:
            if plan["changed"][name]:
                values = {"tag": plan["components"][name]["tag"]}
                if name == "app":
                    values["buildNumber"] = 321
                    values["ipaSha256"] = "c" * 64
                elif name == "web":
                    values["image"] = "ghcr.io/maudecode/talaria-web@sha256:" + "f" * 64
                    values["npm"] = f"@maudecode/talaria-web@{plan['components'][name]['version']}"
                else:
                    values["deploymentId"] = "synthetic-relay"
                result.append(receipt("build" + name.title(), **values))
                if name == "relay":
                    bridge = {"tag": values["tag"], "bridgeImage": {"ref": f"{BRIDGE_IMAGE}:{plan['components']['relay']['version']}",
                                                                    "digest": "sha256:" + "b" * 64}}
                    result.append(receipt("buildBridge", **bridge))
                    if published:
                        result.append(receipt("publishBridge", **bridge))
                if published:
                    if name == "relay":
                        values["deployedRevision"] = plan["releaseSet"]
                    if name == "web":
                        values["npmIntegrity"] = "sha512-" + "a" * 86 + "=="
                    result.append(receipt({"app": "uploadApp", "web": "publishWeb", "relay": "deployRelay"}[name], **values))
        return result

    def test_assembly_requires_real_component_results_and_all_gates(self):
        plan = resolve(self.root, self.request)
        self.assertNotIn("image", plan["components"]["web"])
        receipts = self.receipts(plan)
        candidate = assemble(plan, receipts, self.notes)
        self.assertEqual(candidate["status"], "candidate")
        self.assertEqual(candidate["components"]["app"]["buildNumber"], 321)
        self.assertIsNone(candidate["components"]["relay"]["deployedRevision"])
        self.assertEqual(candidate["components"]["relay"]["bridgeImage"],
                         {"ref": f"{BRIDGE_IMAGE}:3.0.0", "digest": "sha256:" + "b" * 64})
        with self.assertRaises(ValueError):
            assemble(plan, receipts, self.notes, complete=True)
        broken = deepcopy(receipts)
        broken[0]["result"] = "failure"
        with self.assertRaises(ValueError):
            assemble(plan, broken, self.notes)
        complete = assemble(plan, self.receipts(plan, published=True), self.notes, complete=True)
        self.assertEqual(complete["status"], "complete")
        npm_integrity = next(entry["npmIntegrity"] for entry in self.receipts(plan, published=True) if entry["gate"] == "publishWeb")
        self.assertEqual(complete["components"]["web"]["npmIntegrity"], npm_integrity)
        self.assertEqual(assemble(plan, list(reversed(self.receipts(plan, published=True))), self.notes, complete=True)["components"], complete["components"])

    def test_unchanged_components_reuse_exact_artifacts(self):
        first = resolve(self.root, self.request)
        previous = assemble(first, self.receipts(first, published=True), self.notes, complete=True)
        (self.root / "seed").write_text("next synthetic App release")
        self.git("commit", "-am", "next source")
        source = self.git("rev-parse", "HEAD")
        self.git("tag", "-a", "app-v1.1.0", "-m", "synthetic App tag")
        request = {**self.request, "sourceRevision": source, "tags": {**self.tags, "app": "app-v1.1.0"}}
        plan = resolve(self.root, request, previous)
        self.assertEqual(plan["changed"], {"app": True, "web": False, "relay": False})
        result = assemble(plan, self.receipts(plan), self.notes, previous)
        for name in ("web", "relay"):
            self.assertEqual(result["components"][name], previous["components"][name])
        self.git("tag", "-f", "web-v2.0.0", source)
        with self.assertRaisesRegex(ValueError, "tag moved"):
            resolve(self.root, request, previous)

    def support_record(self):
        return json.loads((self.root / "web/sidecar/agent_support.json").read_text())

    def test_a_plan_publishes_the_agent_window_of_the_web_source_it_releases(self):
        """TAL-2834: release metadata names the Agent releases its Web verifies, read at that Web's own source."""
        window = [{key: entry[key] for key in ("releaseTag", "version", "sourceRevision")} for entry in self.support_record()["releases"]]
        first = resolve(self.root, self.request)
        self.assertEqual(first["agent"]["supported"], window)
        previous = assemble(first, self.receipts(first, published=True), self.notes, complete=True)
        record = self.support_record()
        record["releases"] = record["releases"][1:]
        (self.root / "web/sidecar/agent_support.json").write_text(json.dumps(record))
        self.git("commit", "-am", "narrower window on a later source")
        source = self.git("rev-parse", "HEAD")
        self.git("tag", "-a", "app-v1.1.0", "-m", "synthetic App tag")
        request = {**self.request, "sourceRevision": source, "tags": {**self.tags, "app": "app-v1.1.0"}}
        legacy = deepcopy(previous)
        del legacy["agent"]["supported"]
        stale = deepcopy(previous)
        stale["agent"]["supported"] = window[:1]
        for prior in (previous, legacy, stale):
            plan = resolve(self.root, request, prior)
            self.assertFalse(plan["changed"]["web"])
            self.assertEqual(plan["agent"]["supported"], window)
        # A set published before the window existed still admits the reused Web; one that disagrees does not.
        assemble(resolve(self.root, request, legacy), self.receipts(plan), self.notes, legacy)
        with self.assertRaisesRegex(ValueError, "compatible Agent identity"):
            assemble(resolve(self.root, request, stale), self.receipts(plan), self.notes, stale)

    def test_a_plan_refuses_a_web_source_without_a_valid_agent_window(self):
        for attempt, releases in enumerate(([], [{"releaseTag": "v0.23.4", "version": "0.23", "sourceRevision": "a" * 40}]), 1):
            record = self.support_record()
            record["releases"] = releases
            (self.root / "web/sidecar/agent_support.json").write_text(json.dumps(record))
            self.git("commit", "-qam", "broken window")
            with self.subTest(releases=releases), self.assertRaisesRegex(ValueError, "Agent window"):
                tags = {name: f"{name}-v9.{attempt}.0" for name in COMPONENTS}
                resolve(self.root, {**self.request, "sourceRevision": self.git("rev-parse", "HEAD"), "tags": tags})

    def test_publication_readback_cannot_substitute_other_artifacts(self):
        plan = resolve(self.root, self.request)
        for gate, field, value in (("publishWeb", "image", "wrong"), ("uploadApp", "buildNumber", 999),
                                   ("uploadApp", "ipaSha256", "d" * 64), ("buildApp", "ipaSha256", None),
                                   ("deployRelay", "deployedRevision", "a" * 40),
                                   ("publishBridge", "bridgeImage", {"ref": f"{BRIDGE_IMAGE}:3.0.0", "digest": "sha256:" + "e" * 64}),
                                   ("publishBridge", "tag", "relay-v9.0.0"), ("buildBridge", "tag", "relay-v9.0.0")):
            receipts = self.receipts(plan, published=True)
            next(item for item in receipts if item["gate"] == gate)[field] = value
            with self.assertRaises(ValueError):
                assemble(plan, receipts, self.notes, complete=True)

    def test_changed_components_are_planned_before_their_tags_exist(self):
        # Tags last (TAL-2342): the plan comes from the release source; the tags follow publication.
        self.git("tag", "-d", *self.tags.values())
        plan = resolve(self.root, self.request)
        self.assertEqual(plan["changed"], dict.fromkeys(COMPONENTS, True))
        self.assertEqual({name: (component["tag"], component["sourceRevision"]) for name, component in plan["components"].items()},
                         {name: (tag, self.source) for name, tag in self.tags.items()})
        # A version an earlier release tagged on another commit is refused before anything builds.
        (self.root / "seed").write_text("fixed source")
        self.git("commit", "-am", "fix")
        self.git("tag", "-a", self.tags["app"], self.source, "-m", "earlier attempt")
        with self.assertRaisesRegex(ValueError, "already names"):
            resolve(self.root, {**self.request, "sourceRevision": self.git("rev-parse", "HEAD")})

    def test_changed_components_cannot_regress_versions(self):
        first = resolve(self.root, self.request)
        previous = assemble(first, self.receipts(first, published=True), self.notes, complete=True)
        (self.root / "seed").write_text("next release source")
        self.git("commit", "-am", "next source")
        source = self.git("rev-parse", "HEAD")
        for name, tag in (("app", "app-v0.9.0"), ("web", "web-v1.9.0"), ("relay", "relay-v2.9.0")):
            self.git("tag", "-a", tag, "-m", "synthetic regressed version")
            request = {**self.request, "sourceRevision": source, "tags": {**self.tags, name: tag}}
            with self.subTest(component=name), self.assertRaisesRegex(ValueError, "must advance"):
                resolve(self.root, request, previous)

    def test_relay_upgrade_preserves_previous_web_capability(self):
        first = resolve(self.root, self.request)
        previous = assemble(first, self.receipts(first, published=True), self.notes, complete=True)
        web = self.root / "web/contract_versions.json"
        relay = self.root / "relay/convex/releaseInfo.json"
        versions, info = json.loads(web.read_text()), json.loads(relay.read_text())
        old = versions["webRelay"]["protocolVersion"]
        versions["webRelay"]["protocolVersion"] = old + 1
        web.write_text(json.dumps(versions))
        for supported in ([old + 1], [old, old + 1]):
            info["contracts"]["webRelay"] = supported
            relay.write_text(json.dumps(info))
            self.git("commit", "-am", "next Web and Relay capabilities")
            source = self.git("rev-parse", "HEAD")
            tags = {**self.tags, "web": f"web-v2.0.{len(supported)}", "relay": f"relay-v3.0.{len(supported)}"}
            for name in ("web", "relay"):
                self.git("tag", "-a", tags[name], "-m", "synthetic upgrade")
            request = {**self.request, "sourceRevision": source, "tags": tags}
            if old not in supported:
                with self.assertRaisesRegex(ValueError, "previous Web"):
                    resolve(self.root, request, previous)
            else:
                resolve(self.root, request, previous)

    def test_a_release_comes_after_the_last_release_set(self):
        # A release is any commit after the last one (TAL-2396). R itself, a commit before it, or one beside it is
        # refused, even when every changed component descends from its own released source: here the App's is older
        # than R.
        first = resolve(self.root, self.request)
        base = assemble(first, self.receipts(first, published=True), self.notes, complete=True)
        web = self.root / "web/contract_versions.json"
        web.write_text(web.read_text() + "\n")
        self.git("commit", "-am", "Web-only release R")
        r = self.git("rev-parse", "HEAD")
        self.git("tag", "-a", "web-v2.1.0", "-m", "synthetic tag")
        second = resolve(self.root, {**self.request, "sourceRevision": r, "tags": {**self.tags, "web": "web-v2.1.0"}}, base)
        previous = assemble(second, self.receipts(second, published=True), self.notes, base, complete=True)
        self.git("checkout", "-q", "-b", "beside", self.source)
        (self.root / "seed").write_text("App change beside R")
        self.git("commit", "-am", "beside R")
        beside = self.git("rev-parse", "HEAD")
        tags = {**self.tags, "app": "app-v1.1.0", "web": "web-v2.1.0"}
        for source, message in ((r, "different completed release set"), (beside, "does not come after"),
                                (self.source, "does not come after")):
            with self.subTest(source=source), self.assertRaisesRegex(ValueError, message):
                resolve(self.root, {**self.request, "sourceRevision": source, "tags": tags}, previous)
        self.git("checkout", "-q", "main")
        self.git("merge", "-q", "--no-edit", "beside")
        after = resolve(self.root, {**self.request, "sourceRevision": self.git("rev-parse", "HEAD"), "tags": tags}, previous)
        self.assertEqual(after["changed"], {"app": True, "web": False, "relay": False})


if __name__ == "__main__":
    unittest.main()
