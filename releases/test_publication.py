"""Publication guards using synthetic jobs and local artifacts only."""

from copy import deepcopy
import hashlib
import io
from itertools import combinations, product
import json
import re
import os
from pathlib import Path
import plistlib
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from types import SimpleNamespace
import zipfile

from check_results import check
from collect import collect
from publish import authorize, finalize, relay, verify_ipa
import publish
from test_release_set import ROOT, candidate, complete, workflow

# The release's gate and build jobs, which build-gate joins.
RELEASE_GATES = ("contracts", "component-contracts", "agent-release", "agent", "app-hosted-tests", "web-tests", "relay-tests")
RELEASE_BUILDS = ("relay-build", "bridge-build", "web-build", "app-dry-build", "app-signed-build")
from cli import require_latest_predecessor


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch("publish.require_latest_predecessor", return_value=[]))

    def test_native_release_lookup_resolves_drafts_and_rejects_errors(self):
        draft = {"id": 123, "tag_name": "app-v1.0.0", "draft": True}
        def lookup(command, **kwargs):
            # The REST tag endpoint cannot see an unpublished draft.
            if command[1] == "api":
                return SimpleNamespace(returncode=1, stdout="", stderr="HTTP 404")
            self.assertEqual(command, ["gh", "release", "view", "app-v1.0.0", "--repo", "MaudeCode/talaria", "--json", "databaseId"])
            return SimpleNamespace(returncode=0, stdout='{"databaseId":123}', stderr="")
        with patch("publish.subprocess.run", side_effect=lookup), patch("publish.unused_release"), \
                patch("publish.subprocess.check_output", return_value=json.dumps(draft)) as read:
            self.assertEqual(publish._release_info("app-v1.0.0"), draft)
            self.assertEqual(read.call_args.args[0], ["gh", "api", "repos/MaudeCode/talaria/releases/123"])
        for error in ("release not found", "HTTP 403", "connection failed"):
            with self.subTest(error=error), patch("publish.subprocess.run", return_value=SimpleNamespace(returncode=1, stdout="", stderr=error)), \
                    patch("publish.unused_release") as unused:
                if error == "release not found":
                    self.assertIsNone(publish._release_info("app-v1.0.0"))
                    unused.assert_called_once()
                else:
                    with self.assertRaises(ValueError):
                        publish._release_info("app-v1.0.0")
                    unused.assert_not_called()

    def test_finalization_rejects_superseded_set_but_allows_exact_set_retry(self):
        manifest = complete(candidate())
        plan = {**deepcopy(manifest), "changed": dict.fromkeys(("app", "web", "relay"), True)}
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("maudecode-talaria-web-contracts-1.0.0.tgz", "maudecode-talaria-web-1.0.0.tgz"):
                tarball = root / "web-build/npm" / name
                tarball.parent.mkdir(parents=True, exist_ok=True)
                tarball.write_bytes(b"synthetic")
            for latest in (None, manifest["releaseSet"], "f" * 40):
                releases = [] if latest is None else [{"tag_name": "release-set-" + latest,
                                                       "draft": False, "published_at": "2026-01-01"}]
                with self.subTest(latest=latest), patch("publish._publish_release") as publish_release, patch("publish.ensure_tag"), \
                        patch("publish.require_latest_predecessor", wraps=require_latest_predecessor), \
                        patch("cli.subprocess.check_output", return_value=json.dumps([releases])):
                    if latest == "f" * 40:
                        with self.assertRaisesRegex(ValueError, "latest published"):
                            finalize(plan, manifest, None, root)
                        publish_release.assert_not_called()
                    else:
                        finalize(plan, manifest, None, root)
                        self.assertEqual(publish_release.call_count, 1)

    def test_app_publication_verifies_before_the_upload_and_records_its_readback(self):
        # verify-app gates the shared ios-publish upload: only the receipt's IPA, under the plan's identity, with the
        # App's notes, reaches Apple. app then records the build ios-publish read back VALID.
        plan = {"releaseSet": "a" * 40, "changed": {"app": True}, "contracts": {"appWeb": {"app": [1]}},
                "components": {"app": {"tag": "app-v1.9.0", "version": "1.9.0", "sourceRevision": "a" * 40}}}
        build = {"gate": "buildApp", "result": "success", "sourceRevision": plan["releaseSet"],
                 "tag": "app-v1.9.0", "buildNumber": 7, "ipaSha256": "b" * 64}
        env = {"GITHUB_REPOSITORY": "MaudeCode/talaria", "GITHUB_RUN_ID": "1", "GITHUB_RUN_ATTEMPT": "2"}

        def notes(command, **kwargs):
            self.assertEqual(command[2:], ["testflight", "--target", "a" * 40, "--version", "1.9.0", "--output", command[-1]])
            Path(command[-1]).write_text("Changes since app-v1.8.0\n")

        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "plan.json").write_text(json.dumps(plan))
            (root / "build.json").write_text(json.dumps(build))
            ipa = root / "synthetic.ipa"
            ipa.write_bytes(b"IPA verification covered separately")
            outputs = root / "github-output"
            output = root / "publication/receipt.json"
            common = ["--plan", str(root / "plan.json"), "--build", str(root / "build.json"), "--directory", str(root)]

            def run(operation, *extra, digest=build["ipaSha256"]):
                with patch("sys.argv", ["publish.py", operation, *common, *extra]), \
                        patch.dict(os.environ, {**env, "GITHUB_OUTPUT": str(outputs)}), patch("publish.authorize"), \
                        patch("publish.verify_ipa", return_value=digest), patch("publish.subprocess.run", side_effect=notes):
                    publish.main()

            with self.assertRaisesRegex(ValueError, "differs from the verified build"):
                run("verify-app", "--notes", str(root / "notes.txt"), digest="c" * 64)
            self.assertFalse(outputs.exists())
            run("verify-app", "--notes", str(root / "notes.txt"))
            self.assertEqual((root / "notes.txt").read_text(), "Changes since app-v1.8.0\n")
            self.assertEqual(outputs.read_text().splitlines(),
                             [f"ipa={ipa}", "version=1.9.0", "build_number=7", f"commit={'a' * 40}"])

            with self.assertRaisesRegex(ValueError, "needs --build-id"):
                run("app", "--output", str(output), "--build-id", "")
            self.assertFalse(output.exists())
            run("app", "--output", str(output), "--build-id", "synthetic-build")
            self.assertEqual(json.loads(output.read_text())["gate"], "uploadApp")
            self.assertEqual(json.loads(output.with_name("apple-build.json").read_text()), {
                "buildId": "synthetic-build", "version": "1.9.0", "buildNumber": 7, "ipaSha256": "b" * 64,
                "processingState": "VALID", "whatsNewSet": True})

    def test_partial_release_publication_resumes_without_recreating_releases(self):
        # publish-set publishes the completed set (finalize); the tag job then tags and releases each component (tags).
        # A failure anywhere resumes on re-run without recreating a release, and no component tag or release exists
        # before the set has published (TAL-2342).
        for failure in ("web-create", "root-upload", "root-edit", "root-upload-after", "root-edit-after"):
            with self.subTest(failure=failure), TemporaryDirectory() as temporary:
                root = Path(temporary)
                manifest = complete(candidate())
                if failure == "root-edit":
                    manifest["components"]["web"]["tag"] = "web-exp-v2.0.0"
                plan = {**deepcopy(manifest), "changed": dict.fromkeys(("app", "web", "relay"), True), "releaseTag": "v1.0.0"}
                wheel = root / "web-build/npm/maudecode-talaria-web-1.0.0.tgz"
                wheel.parent.mkdir(parents=True)
                wheel.write_bytes(b"synthetic tarball")
                (root / "web-build/npm/maudecode-talaria-web-contracts-1.0.0.tgz").write_bytes(b"synthetic contracts tarball")
                releases, assets, commands, remote_tags = {}, {}, [], {}
                failed = False

                def unused(tag):
                    if tag in releases:
                        raise ValueError("release already exists")

                def command(args, **kwargs):
                    nonlocal failed
                    commands.append(args)
                    operation, tag = args[2:4]
                    key = ("root" if tag.startswith("release-set-") else "web") + "-" + operation
                    fail_here = not failed and key == failure.removesuffix("-after") and (tag.startswith("release-set-") or tag.startswith("web-"))
                    if fail_here and not failure.endswith("-after"):
                        failed = True
                        raise subprocess.CalledProcessError(1, args)
                    if operation == "create":
                        self.assertNotIn(tag, releases)
                        self.assertIn("--verify-tag", args)
                        self.assertNotIn("--target", args)
                        if not tag.startswith("release-set-"):
                            self.assertIn(tag, remote_tags, "a component release needs its tag")
                        releases[tag] = {"tag_name": tag, "name": tag, "draft": True, "prerelease": "--prerelease" in args,
                                         "body": Path(args[args.index("--notes-file") + 1]).read_text(), "assets": []}
                    elif operation == "upload":
                        path = Path(args[4])
                        identifier = len(assets) + 1
                        assets[identifier] = path.read_bytes()
                        releases[tag]["assets"].append({"id": identifier, "name": path.name})
                    elif operation == "edit":
                        releases[tag]["draft"] = False
                    else:
                        self.fail("unexpected mutation " + operation)
                    if fail_here and failure.endswith("-after"):
                        failed = True
                        raise subprocess.CalledProcessError(1, args)

                def git(_root, *args):
                    if args[-2:-1] == ("push",) or args[-3:-1] == ("push", "origin"):
                        tag = args[-1].split(":")[-1].removeprefix("refs/tags/")
                        remote_tags[tag] = plan["releaseSet"]
                    return ""

                root_tag = "release-set-" + plan["releaseSet"]

                def publish_set_then_tags(first=False):
                    finalize(plan, manifest, None, root)
                    if first:
                        self.assertEqual(set(remote_tags), {root_tag}, "no component tag before the completed set publishes")
                        self.assertEqual(set(releases), {root_tag})
                    self.assertEqual(publish.tag_components(plan, root), "v1.0.0")

                with patch.object(publish, "_release_info", side_effect=lambda tag: deepcopy(releases.get(tag))), \
                        patch.object(publish, "unused_release", side_effect=unused), \
                        patch.object(publish, "published_set", return_value=manifest), \
                        patch.object(publish, "tagged_commit", side_effect=remote_tags.get), \
                        patch.object(publish, "git", side_effect=git), \
                        patch.object(publish.subprocess, "run", side_effect=command), \
                        patch.object(publish.subprocess, "check_output", side_effect=lambda args: assets[int(args[2].rsplit("/", 1)[1])]):
                    with self.assertRaises(subprocess.CalledProcessError):
                        publish_set_then_tags(first=True)
                    if failure.startswith("root"):
                        self.assertEqual(set(remote_tags), {root_tag})
                        self.assertEqual(set(releases), {root_tag})
                    publish_set_then_tags()
                    self.assertEqual(len(releases), 4)
                    self.assertEqual(set(remote_tags), {root_tag, *(component["tag"] for component in plan["components"].values())})
                    self.assertTrue(all(not value["draft"] for value in releases.values()))
                    published = [args[3] for args in commands if args[2] == "edit"]
                    self.assertEqual(published.count(plan["components"]["app"]["tag"]), 1)
                    self.assertEqual(published[0], "release-set-" + plan["releaseSet"])
                    before = len(commands)
                    publish_set_then_tags()
                    self.assertEqual(len(commands), before)
                    another_run = deepcopy(manifest)
                    for receipt in another_run["evidence"]:
                        receipt["runUrl"] = "https://github.com/MaudeCode/talaria/actions/runs/2/attempts/1"
                    with self.assertRaises(ValueError):
                        finalize(plan, another_run, None, root)
                    wheel_id = releases[plan["components"]["web"]["tag"]]["assets"][0]["id"]
                    assets[wheel_id] = b"changed after publication"
                    with self.assertRaisesRegex(ValueError, "asset differs"):
                        publish.tag_components(plan, root)
                    assets[wheel_id] = wheel.read_bytes()
                    releases[plan["components"]["app"]["tag"]]["body"] = "unrelated release"
                    with self.assertRaises(ValueError):
                        publish.tag_components(plan, root)

    def test_completed_manifest_publishes_before_any_component_is_tagged(self):
        manifest = complete(candidate())
        plan = {**deepcopy(manifest), "changed": {"app": True, "web": True, "relay": False}, "releaseTag": "v1.0.0"}
        events = []
        with TemporaryDirectory() as temporary, \
                patch("publish._publish_release", side_effect=lambda tag, *args, **kwargs: events.append(("release", tag))) as run, \
                patch("publish.ensure_tag", side_effect=lambda *args: events.append(("ref", *args))):
            root = Path(temporary)
            with self.assertRaisesRegex(ValueError, "built npm tarballs"):
                finalize(plan, manifest, None, root)
            run.assert_not_called()
            self.assertEqual(events, [], "a release that fails before publication leaves no release-set ref (TAL-2396)")
            wheel = root / "web-build/npm/maudecode-talaria-web-1.0.0.tgz"
            wheel.parent.mkdir(parents=True)
            wheel.write_bytes(b"synthetic archive; no publication")
            contracts = root / "web-build/npm/maudecode-talaria-web-contracts-1.0.0.tgz"
            contracts.write_bytes(b"synthetic contracts archive")
            # publish-set publishes only the completed set; the component releases wait for their tags.
            finalize(plan, manifest, None, root)
            # The release-set ref is written at the release source right before the release that attaches to it.
            self.assertEqual(events, [("ref", "release-set-" + plan["releaseSet"], plan["releaseSet"]),
                                      ("release", "release-set-" + plan["releaseSet"])])
            self.assertTrue(run.call_args.kwargs["latest"])
            run.reset_mock()
            events.clear()
            broken = deepcopy(manifest)
            broken["agent"]["sourceRevision"] = "f" * 40
            with self.assertRaisesRegex(ValueError, "compatibility metadata"):
                finalize(plan, broken, None, root)
            run.assert_not_called()

    def test_a_refused_ref_write_fails_with_the_command_that_pushes_it_by_hand(self):
        # Every ref the release writes goes through ensure_tag with the job's own token. When GitHub refuses one (a
        # workflow file changed on main mid-release), the step fails once with the exact command that pushes that ref
        # at the frozen source; the operator's command then writes it (TAL-2396). A disposable remote refuses pushes
        # as GitHub would.
        identity = {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "Synthetic",
                    "GIT_AUTHOR_EMAIL": "synthetic@example.invalid", "GIT_COMMITTER_NAME": "Synthetic",
                    "GIT_COMMITTER_EMAIL": "synthetic@example.invalid"}
        with TemporaryDirectory() as temporary, patch.dict(os.environ, identity):
            root = Path(temporary)
            subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(root / "origin.git")], check=True)
            hook = root / "origin.git/hooks/pre-receive"
            hook.write_text("#!/bin/sh\necho 'refusing to allow a GitHub App to create or update workflow' >&2\nexit 1\n")
            hook.chmod(0o755)
            subprocess.run(["git", "clone", "-q", str(root / "origin.git"), str(root / "runner")], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(root / "runner"), "commit", "-q", "--allow-empty", "-m", "A"], check=True)
            source = subprocess.check_output(["git", "-C", str(root / "runner"), "rev-parse", "HEAD"], text=True).strip()
            hook.write_text("#!/bin/sh\nexit 0\n")
            subprocess.run(["git", "-C", str(root / "runner"), "push", "-q", "origin", "HEAD:main"], check=True)
            hook.write_text("#!/bin/sh\necho 'refusing to allow a GitHub App to create or update workflow' >&2\nexit 1\n")
            for tag, message in (("release-set-" + source, None), ("app-v1.0.0", "Talaria App 1.0.0; release v1.0.0")):
                with self.subTest(tag=tag), patch.object(publish, "ROOT", root / "runner"):
                    with self.assertRaises(ValueError) as refused:
                        publish.ensure_tag(tag, source, message)
                    self.assertIsNone(publish.tagged_commit(tag))
                    manual = str(refused.exception).split("re-run the failed jobs: ", 1)[1]
                    self.assertIn(source, manual)
                    hook.write_text("#!/bin/sh\nexit 0\n")
                    operator = root / ("operator-" + tag)
                    subprocess.run(["git", "clone", "-q", str(root / "origin.git"), str(operator)], check=True, capture_output=True)
                    subprocess.run(manual, shell=True, cwd=operator, check=True, capture_output=True)
                    self.assertEqual(publish.tagged_commit(tag), source)
                    # A rerun keeps the ref now there; one at another commit is refused, never moved.
                    publish.ensure_tag(tag, source, message)
                    with patch.object(publish, "tagged_commit", return_value="f" * 40), self.assertRaisesRegex(ValueError, "already names"):
                        publish.ensure_tag(tag, source, message)
                    hook.write_text("#!/bin/sh\necho 'refusing to allow a GitHub App to create or update workflow' >&2\nexit 1\n")

    def test_tag_job_tags_each_shipped_component_at_the_source_before_its_release(self):
        manifest = complete(candidate())
        source = manifest["releaseSet"]
        plan = {**deepcopy(manifest), "changed": {"app": True, "web": True, "relay": False}, "releaseTag": "v1.0.0"}
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("maudecode-talaria-web-1.0.0.tgz", "maudecode-talaria-web-contracts-1.0.0.tgz"):
                (root / "web-build/npm").mkdir(parents=True, exist_ok=True)
                (root / "web-build/npm" / name).write_bytes(b"synthetic")
            remote, events = {}, []

            def git(_root, *args):
                if "push" in args:
                    tag = args[-1].removeprefix("refs/tags/")
                    remote[tag] = source
                    events.append(("tag", tag))
                elif "tag" in args:
                    self.assertEqual(args[-1], source, "component tags name the release source")
                return ""

            def run(*scenario):
                remote.clear()
                remote.update(scenario[0] if scenario else {})
                events.clear()
                with patch.object(publish, "published_set", return_value=manifest), \
                        patch.object(publish, "tagged_commit", side_effect=remote.get), patch.object(publish, "git", side_effect=git), \
                        patch.object(publish, "_publish_release", side_effect=lambda tag, *args, **kwargs: events.append(("release", tag))) as release:
                    return publish.tag_components(plan, root), release

            tag, release = run()
            self.assertEqual(tag, "v1.0.0")
            # Each shipped component is tagged, then released; the unchanged Relay keeps its earlier tag and release.
            self.assertEqual(events, [("tag", "app-v1.0.0"), ("release", "app-v1.0.0"), ("tag", "web-v2.0.0"), ("release", "web-v2.0.0")])
            self.assertIs(release.call_args_list[0].kwargs.get("latest", False), False)
            # A tag of this version on another commit is refused before anything else is tagged or released.
            with self.assertRaisesRegex(ValueError, "already names"):
                run({"app-v1.0.0": "f" * 40})
            self.assertEqual(events, [])
            for broken in ({"releaseTag": None}, {"releaseTag": "v1.0"}, {"releaseTag": "app-v1.0.0"}):
                with self.subTest(plan=broken), self.assertRaisesRegex(ValueError, "root vX.Y.Z"):
                    run_plan = {**plan, **broken}
                    with patch.object(publish, "published_set", return_value=manifest):
                        publish.tag_components(run_plan, root)
            # Only the set publish-set published under this source is tagged.
            different = deepcopy(manifest)
            different["components"]["app"]["version"] = "9.9.9"
            with patch.object(publish, "published_set", return_value=different), patch.object(publish, "git") as tagging, \
                    patch.object(publish, "_publish_release") as releasing, self.assertRaisesRegex(ValueError, "differs from the plan"):
                publish.tag_components(plan, root)
            tagging.assert_not_called()
            releasing.assert_not_called()

    def test_web_packages_publish_publicly_from_this_repository(self):
        for package in ("contracts", "server"):
            metadata = json.loads((ROOT / "web/packages" / package / "package.json").read_text())
            self.assertEqual(metadata["repository"]["url"], "git+https://github.com/MaudeCode/talaria.git")
            self.assertEqual(metadata["publishConfig"], {"access": "public"})

    def test_ios_release_build_holds_testflight_only_for_a_release_channel(self):
        # Both release channels build in the testflight environment; only a signing check of a branch, which never
        # uploads, runs without it.
        ios = workflow("ios-release-build.yml")
        self.assertEqual(ios["jobs"]["build"]["environment"], "${{ inputs.channel && 'testflight' || '' }}")
        self.assertIn("!inputs.channel && startsWith(github.workflow_ref, 'MaudeCode/talaria/.github/workflows/ios-release-build.yml@')",
                      ios["jobs"]["build"]["if"])
        self.assertEqual(ios["permissions"], {"contents": "read", "actions": "read"})

    def test_handoffs_are_this_runs_artifacts_fetched_with_the_job_token(self):
        for release_workflow in (workflow("release-set.yml"), workflow("ios-release-build.yml"), workflow("recover-cutover.yml")):
            for name, job in release_workflow["jobs"].items():
                steps = job.get("steps", [])
                # Handoffs are this run's Actions artifacts: each put is uploaded by the very next step under the
                # name it chose, and each get downloads with the job token (actions: read), never a stored secret.
                for index, step in enumerate(steps):
                    run = step.get("run", "")
                    if "artifacts.py get" in run or "releases/recover.py" in run:
                        self.assertEqual(step.get("env", {}).get("GH_TOKEN"), "${{ github.token }}", (name, step.get("name")))
                    if "artifacts.py put" in run:
                        upload = steps[index + 1]
                        self.assertTrue(upload.get("uses", "").startswith("actions/upload-artifact@"), (name, step.get("name")))
                        self.assertEqual(upload["with"], {
                            "name": "${{ steps.%s.outputs.handoff_name }}" % step["id"],
                            "path": "${{ steps.%s.outputs.handoff_path }}" % step["id"],
                            "retention-days": 30, "if-no-files-found": "error"}, (name, step.get("name")))
                    self.assertNotIn("download-artifact", step.get("uses", ""), "downloads go through the digest check")
                # No release job restores anything from an Actions cache, which other runs can write.
                self.assertFalse([step for step in steps if "actions/cache/" in step.get("uses", "")], name)
                puts = [step["id"] for step in steps if "artifacts.py put" in step.get("run", "")]
                if puts:
                    # A job's last put reports every handoff it staged.
                    self.assertEqual(job["outputs"]["artifacts"], "${{ steps.%s.outputs.artifacts }}" % puts[-1], name)

    def test_each_release_job_holds_only_its_own_environment_secrets_and_permissions(self):
        document = workflow("release-set.yml")
        self.assertEqual(document["permissions"], {"contents": "read", "actions": "read"})
        # One Web publication job: npm through its OIDC token first, then the GHCR push with the job token.
        environments = {"relay-publish": "relay-production", "web-publish": "web-release",
                        "app-publish": "testflight", "publish-set": "release-set-publication", "tag": "release-set-publication"}
        secrets = {"relay-publish": {"CONVEX_DEPLOY_KEY"}, "app-publish": {
            "APP_STORE_CONNECT_ISSUER_ID", "APP_STORE_CONNECT_KEY_ID", "APP_STORE_CONNECT_PRIVATE_KEY"}}
        for name, job in document["jobs"].items():
            with self.subTest(job=name):
                self.assertEqual(job.get("environment"), environments.get(name))
                self.assertEqual(job.get("secrets"), "inherit" if name == "app-signed-build" else None)
                self.assertEqual(set(re.findall(r"secrets\.([A-Z0-9_]+)", json.dumps(job))), secrets.get(name, set()))
                permissions = job.get("permissions", document["permissions"])
                self.assertEqual(permissions.get("contents"), "write" if name in ("publish-set", "tag") else "read")
                self.assertEqual(permissions.get("packages"), "write" if name in ("web-publish", "bridge-publish") else None)
                self.assertEqual(permissions.get("id-token"), "write" if name == "web-publish" else None)

    def test_publishers_run_the_workflow_revisions_publish_script(self):
        jobs = workflow("release-set.yml")["jobs"]
        relay_step = next(step for step in jobs["relay-publish"]["steps"]
                          if step.get("name") == "Deploy the existing Relay and verify readiness/provenance")
        self.assertIn("${GITHUB_WORKFLOW_SHA}:releases/publish.py", relay_step["run"])
        self.assertIn('PYTHONPATH="$PWD/releases"', relay_step["run"])
        bridge = next(step["run"] for step in jobs["bridge-publish"]["steps"] if "publish.py\" bridge" in step.get("run", ""))
        self.assertIn("${GITHUB_WORKFLOW_SHA}:releases/publish.py", bridge)

    def test_web_reads_npm_back_before_tagging_the_image_from_the_restored_build(self):
        # npm's readback precedes the GHCR tag; both read the digest-checked web-build handoff.
        jobs = workflow("release-set.yml")["jobs"]
        web = [step.get("run", "") for step in jobs["web-publish"]["steps"]]
        npm = next(index for index, run in enumerate(web) if "publish.py\" web-npm" in run)
        image = next(index for index, run in enumerate(web) if "publish.py\" web " in run)
        restore = next(index for index, run in enumerate(web) if "artifacts.py get" in run)
        self.assertLess(restore, npm)
        self.assertLess(npm, image)

    def test_contents_write_jobs_run_the_workflow_revisions_tooling_and_push_nothing(self):
        # finalize writes the release-set ref itself, at publication (TAL-2396); no workflow step pushes one. The jobs
        # holding a contents: write token run the workflow revision's tooling from its full-history checkout, never an
        # older selected or recovered commit's (TAL-2396).
        jobs, recovery = workflow("release-set.yml")["jobs"], workflow("recover-cutover.yml")["jobs"]
        for job in (jobs["publish-set"], recovery["publish-set"]):
            script = next(step["run"] for step in job["steps"] if "finalize" in step.get("run", ""))
            self.assertNotIn("git push", script)
        for name, job in (("publish-set", jobs["publish-set"]), ("tag", jobs["tag"]),
                          ("recovery publish-set", recovery["publish-set"]), ("recovery tag", recovery["tag"])):
            with self.subTest(job=name):
                self.assertEqual(job["permissions"]["contents"], "write")
                checkout = next(step for step in job["steps"] if step.get("uses", "").startswith("actions/checkout@"))
                self.assertEqual(checkout["with"], {"fetch-depth": 0})
                commands = "\n".join(step.get("run", "") for step in job["steps"])
                self.assertNotIn("$RUNNER_TEMP/publish.py", commands)

    def test_production_cutover_calls_the_release_with_its_credentials(self):
        release = workflow("production-cutover.yml")["jobs"]["release"]
        self.assertEqual(release["secrets"], "inherit")
        self.assertEqual(release["permissions"]["id-token"], "write")
        self.assertEqual(release["permissions"]["statuses"], "write")

    def test_recovery_publishes_the_app_then_the_set_from_main_only(self):
        document, recovery = workflow("release-set.yml"), workflow("recover-cutover.yml")
        self.assertEqual(recovery["concurrency"]["group"], document["concurrency"]["group"])
        self.assertEqual(recovery["permissions"], {"contents": "read", "actions": "read"})
        jobs = recovery["jobs"]
        self.assertIn("inputs.confirm_publication", jobs["app"]["if"])
        self.assertIn("refs/heads/main", jobs["app"]["if"])
        self.assertEqual(jobs["app"]["environment"], "testflight")
        self.assertEqual(jobs["publish-set"]["environment"], "release-set-publication")
        self.assertEqual(jobs["publish-set"]["needs"], "app")
        self.assertEqual(set(re.findall(r"secrets\.([A-Z0-9_]+)", json.dumps(jobs["publish-set"]))), set())
        app_steps = jobs["app"]["steps"]
        upload_index = next(index for index, step in enumerate(app_steps) if "require Apple VALID" in step.get("name", ""))
        self.assertTrue(any("releases/recover.py" in step.get("run", "") for step in app_steps[:upload_index]))
        self.assertFalse(any("cli.py assemble" in step.get("run", "") for step in app_steps[:upload_index]),
                         "Partial publication receipts must not be assembled as a dry-run candidate")

    def test_the_tag_job_alone_creates_the_root_tag_after_the_set(self):
        # Tags last (TAL-2342): the tag job follows the completed set in a release and in its recovery, in the same
        # main-only environment, and is the only job that creates the root tag.
        document, recovery = workflow("release-set.yml"), workflow("recover-cutover.yml")
        jobs = document["jobs"]
        self.assertEqual(set(jobs["tag"]["needs"]), {"prepare", "build-gate", "publish-set"})
        for clause in ("!cancelled()", "!inputs.dry_run", "needs.publish-set.result == 'success'"):
            self.assertIn(clause, jobs["tag"]["if"])
        self.assertEqual(set(recovery["jobs"]["tag"]["needs"]), {"app", "publish-set"})
        self.assertEqual(recovery["jobs"]["tag"]["environment"], "release-set-publication")
        self.assertEqual(recovery["jobs"]["tag"]["permissions"]["contents"], "write")
        self.assertEqual(set(re.findall(r"secrets\.([A-Z0-9_]+)", json.dumps(recovery["jobs"]["tag"]))), set())
        for release_workflow in (document, recovery, workflow("production-cutover.yml")):
            for name, job in release_workflow["jobs"].items():
                for index, step in enumerate(job.get("steps", [])):
                    if "release-tag@" not in step.get("uses", ""):
                        continue
                    with self.subTest(job=name):
                        self.assertEqual(name, "tag")
                        components = job["steps"][index - 1]
                        self.assertIn("tag-components", components["run"].split())
                        self.assertEqual(step["with"]["tag"], "${{ steps.%s.outputs.release_tag }}" % components["id"])

    def test_recovery_runs_the_reviewed_testflight_helpers_from_its_snapshot(self):
        """A recovery checks out an older source, so publish.py must find its upload helpers in the reviewed snapshot."""
        root = Path(__file__).resolve().parents[1]
        recovery = workflow("recover-cutover.yml")
        script = next(step["run"] for step in recovery["jobs"]["app"]["steps"] if "reviewed-publisher" in step.get("run", "")
                      and "git archive" in step["run"])
        archived = re.search(r'git archive "\$GITHUB_WORKFLOW_SHA" (.*?) \|', script, re.S)[1].replace("\\\n", " ").split()
        source = (root / "releases/publish.py").read_text()
        self.assertFalse('ROOT / "app/ci' in source, "publish.py must reach app/ci helpers through TOOLS")
        helpers = re.findall(r'TOOLS / "([^"]+)"', source)
        self.assertTrue(helpers)
        with TemporaryDirectory() as temporary:
            snapshot = Path(temporary)
            archive = subprocess.run(["git", "-C", str(root), "archive", "HEAD", *archived], check=True, capture_output=True).stdout
            subprocess.run(["tar", "-x", "-C", str(snapshot)], input=archive, check=True)
            for helper in helpers:
                self.assertTrue((snapshot / helper).is_file(), f"{helper} is missing from the reviewed snapshot")
            # The snapshot's notes generator validates the checkout's fragments, announcements included.
            checkout = snapshot / "checkout"
            (checkout / "changelog.d").mkdir(parents=True)
            (checkout / "changelog.d/TAL-1.json").write_text(json.dumps({"entries": [{
                "category": "Added", "summary": "Pinned chats", "highlight": False,
                "announcement": {"title": "Pinned chats", "description": "Keep favorites on top.", "icon": "chat"}}]}))
            git = ["git", "-C", str(checkout), "-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid",
                   "-c", "commit.gpgsign=false"]
            for command in (["init", "-q"], ["add", "."], ["commit", "-q", "-m", "fixture"]):
                subprocess.run([*git, *command], check=True)
            notes = snapshot / "notes.txt"
            subprocess.run([sys.executable, str(snapshot / "app/ci/release_notes.py"), "testflight", "--previous", "HEAD",
                            "--target", "HEAD", "--version", "1.0.0", "--output", str(notes)], cwd=checkout, check=True)
            self.assertEqual(notes.read_text(), "No App changes since HEAD.\n")

    def test_signing_numbering_export_and_upload_go_through_the_pinned_shared_actions(self):
        build = workflow("ios-release-build.yml")["jobs"]["build"]
        text = json.dumps(build)
        # Signing certificates and the App Store Connect key reach the build only inside the pinned shared actions:
        # no step of its own imports a certificate into a keychain or writes the API key file.
        for credential in ("security ", "login.keychain", "apple-actions/", "AuthKey"):
            self.assertNotIn(credential, text)
        # A signing check is dispatched with its own inputs, so none is interpolated into a script.
        for step in build["steps"]:
            self.assertNotIn("${{ inputs.", step.get("run", ""), step.get("name"))
        shared = [step["uses"] for step in build["steps"] if step.get("uses", "").startswith("MaudeCode/.github/actions/")]
        self.assertEqual({uses.split("@")[0].rsplit("/", 1)[1] for uses in shared}, {"ios-build-number", "ios-signing", "ios-publish"})
        self.assertTrue(all(re.fullmatch(r"[^@]+@[0-9a-f]{40}", uses) for uses in shared), shared)
        signing = next(step for step in build["steps"] if "/ios-signing@" in step.get("uses", ""))
        self.assertEqual(signing["with"]["bundle-ids"],
                         "dev.kil.talaria, dev.kil.talaria.shareextension, dev.kil.talaria.liveactivitywidget")
        # Nightly and production stamp different identities into one commit's app, so Nightly numbers and uploads
        # as a variant of its own; only Nightly uploads from the build job.
        number = next(step for step in build["steps"] if "/ios-build-number@" in step.get("uses", ""))
        self.assertEqual(number["with"]["variant"], "${{ inputs.channel == 'nightly' && 'nightly' || '' }}")
        uploads = [step for step in build["steps"] if step.get("with", {}).get("upload") is True]
        self.assertEqual([(step["if"], step["with"]["variant"]) for step in uploads], [("inputs.channel == 'nightly'", "nightly")])
        names = [step.get("name") for step in build["steps"]]
        self.assertLess(names.index("Verify the Nightly identity and write its TestFlight notes"),
                        names.index("Upload the Nightly build to TestFlight"))
        # Production and its recovery upload only after publish.py verify-app has authorized the receipt's IPA.
        for job in (workflow("release-set.yml")["jobs"]["app-publish"], workflow("recover-cutover.yml")["jobs"]["app"]):
            steps = job["steps"]
            verified = next(index for index, step in enumerate(steps) if " verify-app " in step.get("run", ""))
            upload = next(index for index, step in enumerate(steps) if "/ios-publish@" in step.get("uses", ""))
            recorded = next(index for index, step in enumerate(steps) if "--build-id" in step.get("run", ""))
            self.assertLess(verified, upload)
            self.assertLess(upload, recorded)
            self.assertIs(steps[upload]["with"]["upload"], True)
            self.assertEqual(steps[upload]["with"]["ipa"], "${{ steps.%s.outputs.ipa }}" % steps[verified]["id"])
            self.assertEqual(job["runs-on"], "xcode-27")

    def test_assembly_restores_only_receipt_handoffs(self):
        # Candidate and publication assembly must not pull the Web image or iOS payloads off the NAS.
        document = workflow("release-set.yml")
        recovery = workflow("recover-cutover.yml")
        for release_workflow, name in ((document, "candidate"), (document, "publish-set"), (recovery, "publish-set")):
            runs = [step.get("run", "") for step in release_workflow["jobs"][name]["steps"]]
            restores = [run for run in runs if "artifacts.py get" in run]
            with self.subTest(job=name):
                self.assertTrue(restores)
                self.assertTrue(all("--receipts" in run for run in restores), restores)
        # Recovery consumes the IPA itself; finalization cannot use it, so it is never restaged.
        restage = "\n".join(step.get("run", "") for step in recovery["jobs"]["app"]["steps"] if "artifacts.py put" in step.get("run", ""))
        self.assertNotIn("ios-ipa", restage)
        self.assertNotIn("ios-dsyms", restage)

    def test_pr_ci_full_history_checkouts_are_blobless(self):
        # Classification and tooling need history and trees, not every historical blob; release jobs keep
        # full clones because they make local --shared clones that cannot resolve a partial clone's objects.
        root = Path(__file__).resolve().parents[1]
        def checkout(name, job):
            document = workflow(name)
            return next(step.get("with", {}) for step in document["jobs"][job]["steps"] if "actions/checkout" in step.get("uses", ""))
        changes = checkout("ci.yml", "changes")
        self.assertEqual((changes.get("fetch-depth"), changes.get("filter"), changes.get("sparse-checkout")), (0, "blob:none", "scripts"))
        self.assertEqual(checkout("repository-tooling.yml", "tooling").get("filter"), "blob:none")
        for name in ("release-set.yml", "recover-cutover.yml", "ios-release-build.yml", "production-cutover.yml"):
            self.assertNotIn("blob:none", (root / ".github/workflows" / name).read_text(), name)

    def test_first_party_actions_run_on_node_24(self):
        # Older majors of these actions target Node 20, which GitHub deprecates (forced onto Node 24 with warnings).
        root = Path(__file__).resolve().parents[1]
        paths = [*(root / ".github/workflows").glob("*.yml"), *(root / ".github/actions").glob("*/action.yml")]
        for path in sorted(paths):
            for action, version in re.findall(r"uses: (actions/(?:checkout|setup-node|setup-python))@v(\d+)", path.read_text()):
                with self.subTest(path=path.name, action=action):
                    self.assertGreaterEqual(int(version), 7)

    def test_gates_and_builds_start_after_prepare_and_join_at_build_gate(self):
        # Builds consume only the release plan, so they start after prepare; build-gate joins every gate and build.
        # Both App contract gates share the contracts runner (TAL-414). The Agent join waits for its release jobs, and
        # the hosted tests for the other macOS jobs (TAL-2396).
        jobs = workflow("release-set.yml")["jobs"]
        joins = {"agent": ["prepare", "agent-release"],
                 "app-hosted-tests": ["prepare", "contracts", "app-dry-build", "app-signed-build"]}
        for name in (*RELEASE_GATES, *RELEASE_BUILDS):
            with self.subTest(job=name):
                self.assertEqual(jobs[name]["needs"], joins.get(name, "prepare"))
        self.assertEqual(set(jobs["build-gate"]["needs"]), {"prepare", *RELEASE_GATES, *RELEASE_BUILDS})

    def test_agent_gate_runs_one_job_per_supported_release_shard_and_joins_their_receipts(self):
        # One job per supported Agent release and shard, listed by prepare from the selected source (TAL-1599); each
        # writes its own receipts through cli.py gate and uploads them, and agent downloads them all and writes the
        # manifest's receipt once every shard passed and each release's shards ran its suite exactly once.
        jobs = workflow("release-set.yml")["jobs"]
        agent_steps = jobs["agent-release"]["steps"]
        node = [(index, step) for index, step in enumerate(agent_steps) if step.get("uses", "").startswith("actions/setup-node@")]
        self.assertEqual(len(node), 1, "the Agent gate must provision Node for its selected server build")
        self.assertEqual(node[0][1]["with"]["node-version-file"], "web/.nvmrc")
        self.assertLess(node[0][0], next(index for index, step in enumerate(agent_steps) if "check-release-agent.py" in step.get("run", "")))
        self.assertEqual(jobs["agent-release"]["strategy"], {"fail-fast": False,
                                                             "matrix": {"include": "${{ fromJSON(needs.prepare.outputs.agent_jobs) }}"}})
        self.assertEqual(jobs["prepare"]["outputs"]["agent_jobs"], "${{ steps.agents.outputs.jobs }}")
        listing = next(step["run"] for step in jobs["prepare"]["steps"] if step.get("id") == "agents")
        self.assertIn('scripts/check-release-agent.py --plan "$RUNNER_TEMP/release-plan/plan.json" --list', listing)
        leg = next(step for step in agent_steps if "check-release-agent.py" in step.get("run", ""))
        self.assertIn('releases/cli.py gate --plan "$RUNNER_TEMP/release-plan/plan.json" --name agentCompatibility '
                      '--output "$RUNNER_TEMP/agent-compatibility/${RELEASE}.shard-${SHARD}.gate.json"', leg["run"])
        self.assertIn('--release "$RELEASE" --shard "${SHARD}/${SHARDS}" --receipts "$RUNNER_TEMP/agent-compatibility"', leg["run"])
        self.assertEqual({key: leg["env"][key] for key in ("RELEASE", "SHARD", "SHARDS")},
                         {"RELEASE": "${{ matrix.release }}", "SHARD": "${{ matrix.shard }}", "SHARDS": "${{ matrix.shards }}"})
        upload = next(step for step in agent_steps if step.get("name") == "Retain Agent compatibility receipts")
        self.assertEqual((upload["if"], upload["with"]["path"], upload["with"]["name"]),
                         ("always()", "${{ runner.temp }}/agent-compatibility",
                          "agent-compatibility-${{ matrix.release }}-shard-${{ matrix.shard }}-${{ github.run_attempt }}"))
        join_steps = jobs["agent"]["steps"]
        download = next(index for index, step in enumerate(join_steps) if "artifacts.py gather" in step.get("run", ""))
        self.assertEqual(join_steps[download]["run"], '"$RELEASE_PYTHON" releases/artifacts.py gather agent-compatibility "$RUNNER_TEMP/agent-shards"')
        self.assertEqual(join_steps[download]["env"], {"GH_TOKEN": "${{ github.token }}"})
        join = next(index for index, step in enumerate(join_steps) if "check-release-agent.py" in step.get("run", ""))
        self.assertLess(download, join)
        self.assertIn('--output "$RUNNER_TEMP/agent-receipts/agentCompatibility.json"', join_steps[join]["run"])
        self.assertIn('--expect "$JOBS" --receipts "$RUNNER_TEMP/agent-shards"', join_steps[join]["run"])
        self.assertEqual(join_steps[join]["env"]["JOBS"], "${{ needs.prepare.outputs.agent_jobs }}")
        self.assertNotIn("if", jobs["agent"])

    def test_each_suite_main_ci_passed_is_reused_and_any_other_runs_on_the_release_source(self):
        # prepare turns release-preflight's report of main CI's passed jobs into one answer per suite, which selects
        # whether the release runs that suite (TAL-2396).
        document = workflow("release-set.yml")
        jobs = document["jobs"]
        lookup = next(step for step in jobs["prepare"]["steps"] if step.get("id") == "reuse")
        self.assertEqual((lookup["run"], lookup["env"]), ('python3 releases/check_results.py reused >> "$GITHUB_OUTPUT"',
                                                         {"CHECKS": "${{ inputs.checks }}", "RUNS": "${{ inputs.runs }}",
                                                          "RELEASE_PLAN": "${{ runner.temp }}/release-plan/plan.json"}))
        self.assertEqual(document["on"]["workflow_call"]["inputs"]["checks"]["default"], "{}")
        self.assertEqual(document["on"]["workflow_call"]["inputs"]["runs"]["default"], "{}")
        for job, component, output in (("app-hosted-tests", "app", "hosted_tests"), ("web-tests", "web", "web_tests"),
                                        ("relay-tests", "relay", "relay_tests")):
            with self.subTest(suite=job):
                self.assertEqual(jobs["prepare"]["outputs"][output], "${{ steps.reuse.outputs.%s }}" % output)
                self.assertIn(f"needs.prepare.outputs.{output} != 'true'", jobs[job]["if"])
                self.assertIn(f"needs.prepare.outputs.{component}_changed == 'true'", jobs[job]["if"])
                self.assertEqual(jobs[job]["with"]["ref"], "${{ needs.prepare.outputs.source }}")
        # The release's Web suite leaves the sidecar matrix to the Agent gate, which covers every supported Agent release.
        self.assertEqual(jobs["web-tests"]["uses"], "./.github/workflows/web-verify.yml")
        self.assertEqual(jobs["web-tests"]["with"], {"ref": "${{ needs.prepare.outputs.source }}", "server": True,
                                                     "frontend": True, "sidecar": False})
        self.assertEqual(jobs["relay-tests"]["uses"], "./.github/workflows/relay-verify.yml")
        # Called workflows check out the requested commit, and the triggering one when none is given, as CI calls them.
        for name in ("web-verify.yml", "relay-verify.yml"):
            for job_name, job in workflow(name)["jobs"].items():
                for step in job.get("steps", []):
                    if step.get("uses", "").startswith("actions/checkout@"):
                        with self.subTest(workflow=name, job=job_name):
                            self.assertEqual(step["with"]["ref"], "${{ inputs.ref || github.sha }}")

    def test_app_contracts_and_hosted_tests_run_on_the_release_source(self):
        # The App's hosted unit tests run on the release source whenever the App ships, dry runs included, through
        # app-tests.yml's hosted mode: the App build and the TalariaTests shards. The contracts job runs the
        # package tests (--package-suite, owned by test_contract_runner).
        jobs = workflow("release-set.yml")["jobs"]
        gate = next(step["run"] for step in jobs["contracts"]["steps"] if "cli.py gate" in step.get("run", ""))
        for name in ("currentContracts", "previousAppContracts"):
            self.assertIn(f"--name {name}", gate)
        hosted = jobs["app-hosted-tests"]
        self.assertEqual(hosted["uses"], "./.github/workflows/app-tests.yml")
        self.assertEqual(hosted["with"], {"mode": "hosted", "ref": "${{ needs.prepare.outputs.source }}",
                                          "package_tests": False, "shards_at_once": 2})
        condition = " ".join(hosted["if"].split())
        for clause in ("needs.prepare.outputs.app_changed == 'true'", "needs.prepare.outputs.hosted_tests != 'true'",
                       "needs.contracts.result == 'success'",
                       "(needs.app-dry-build.result == 'success' || needs.app-signed-build.result == 'success')"):
            self.assertIn(clause, condition)
        # The test job posts failing tests as commit statuses while it runs (TAL-673).
        self.assertEqual(hosted["permissions"], {"contents": "read", "actions": "read", "statuses": "write"})
        app_tests = workflow("app-tests.yml")
        self.assertEqual(app_tests["jobs"]["app-test"]["if"], "inputs.mode == 'hosted'")
        # The release's hosted call leaves out the package tests hosted mode runs in the build job (TAL-1891).
        self.assertEqual(app_tests["jobs"]["app-build"]["steps"][-1]["uses"], "./.github/actions/app-package-tests")
        self.assertEqual(app_tests["jobs"]["app-build"]["steps"][-1]["if"],
                         "${{ !cancelled() && inputs.mode == 'hosted' && inputs.hosted_lane == 'full' && inputs.package_tests }}")

    def test_publication_waits_for_build_gate_and_deploys_relay_first(self):
        # Nothing publishes before build-gate joined every gate and build, and the alternate dry/signed App build is
        # deliberately skipped, so publication follows the explicit gate rather than implicit success(). Relay deploys
        # first, Web and the App then publish at once, and the manifest publishes after every publication read back
        # (TAL-414).
        jobs = workflow("release-set.yml")["jobs"]
        self.assertEqual(set(jobs["relay-publish"]["needs"]), {"prepare", "build-gate"})
        self.assertEqual(set(jobs["web-publish"]["needs"]), {"prepare", "build-gate", "relay-publish"})
        self.assertEqual(set(jobs["app-publish"]["needs"]), {"prepare", "build-gate", "relay-publish"})
        self.assertEqual(set(jobs["publish-set"]["needs"]),
                         {"prepare", "build-gate", "relay-publish", "bridge-publish", "web-publish", "app-publish"})
        self.assertTrue(any("check_results.py publication" in step.get("run", "") for step in jobs["publish-set"]["steps"]))
        relay_done = ("(needs.relay-publish.result == 'success' || (needs.prepare.outputs.relay_changed == 'false' "
                      "&& needs.relay-publish.result == 'skipped'))")
        for name in ("relay-publish", "web-publish", "app-publish", "publish-set"):
            condition = " ".join(jobs[name]["if"].split())
            with self.subTest(job=name):
                self.assertIn("!cancelled()", condition)
                self.assertIn("needs.build-gate.result == 'success'", condition)
                self.assertIn("!inputs.dry_run", condition)
                if name in ("web-publish", "app-publish"):
                    self.assertIn(relay_done, condition)

    def test_the_bridge_image_builds_and_publishes_only_with_a_changed_relay(self):
        # The bridge image builds in its own job beside relay-build and publishes after the Relay deployment, beside
        # Web and the App, only for a changed Relay (TAL-1638).
        jobs = workflow("release-set.yml")["jobs"]
        self.assertEqual(jobs["bridge-build"]["if"], "needs.prepare.outputs.relay_changed == 'true'")
        self.assertFalse([step for step in jobs["relay-build"]["steps"] if "bridge" in json.dumps(step)])
        self.assertEqual(set(jobs["bridge-publish"]["needs"]), {"prepare", "build-gate", "relay-publish", "bridge-build"})
        bridge_condition = " ".join(jobs["bridge-publish"]["if"].split())
        for required in ("!cancelled()", "!inputs.dry_run", "needs.prepare.outputs.relay_changed == 'true'",
                         "needs.build-gate.result == 'success'", "needs.relay-publish.result == 'success'"):
            self.assertIn(required, bridge_condition)

    def test_the_timeline_reads_the_run_last_without_credentials(self):
        # Measurement only: the timeline job reads the run after everything else and holds no credentials.
        timeline = workflow("release-set.yml")["jobs"]["timeline"]
        self.assertEqual((set(timeline["needs"]), timeline["if"], timeline["permissions"]),
                         ({"candidate", "tag"}, "always()", {"contents": "read", "actions": "read"}))
        self.assertTrue(all(step.get("continue-on-error") for step in timeline["steps"] if "run" in step))

    def test_a_release_runs_at_most_three_macos_jobs_at_once(self):
        # The organization has five hosted macOS slots, shared with other work: a release holds at most three at any
        # moment, on every route (TAL-2396). Only the jobs' needs and the shards' matrix width enforce it, so two macOS
        # jobs may overlap exactly when neither needs the other, directly or not.


        def macos(job):
            return str(job.get("runs-on", "")).startswith(("xcode-", "macos-"))

        # The called workflows' macOS jobs. app-tests.yml in hosted mode without package tests runs its build beside the
        # shards it lets run at once; its package-test job needs another mode, a selective hosted lane or the package
        # tests, and its package-repeat job a pull request's plan (TAL-2402), which a release never passes.
        app_tests, ios_build = workflow("app-tests.yml")["jobs"], workflow("ios-release-build.yml")["jobs"]
        self.assertEqual({name for name, job in app_tests.items() if macos(job)},
                         {"app-build", "package-test", "package-repeat", "app-test"})
        self.assertEqual(app_tests["package-test"]["if"],
                         "(inputs.mode != 'hosted' || inputs.hosted_lane != 'full') && inputs.package_tests")
        self.assertEqual(app_tests["package-repeat"]["if"], "fromJSON(inputs.plan || '{}').lanes.TalariaKitTests.repeat[0] != null")
        self.assertEqual(app_tests["app-test"]["strategy"]["max-parallel"], "${{ inputs.shards_at_once }}")
        self.assertEqual({name for name, job in ios_build.items() if macos(job)}, {"build"})

        jobs = workflow("release-set.yml")["jobs"]
        hosted = jobs["app-hosted-tests"]["with"]
        self.assertEqual((hosted["mode"], hosted["package_tests"]), ("hosted", False))
        width = {"app-hosted-tests": 1 + hosted["shards_at_once"], "app-signed-build": 1}
        width.update({name: 1 for name, job in jobs.items() if macos(job)})
        for name, job in jobs.items():
            if macos(job):
                self.assertNotIn("strategy", job, name)
        self.assertEqual(set(width), {"contracts", "app-dry-build", "app-signed-build", "app-hosted-tests", "app-publish"})

        def needs(name):
            direct = jobs[name].get("needs", [])
            direct = [direct] if isinstance(direct, str) else direct
            return set(direct).union(*(needs(parent) for parent in direct))

        for dry, app, reused in product((False, True), repeat=3):
            active = {"contracts"} | ({"app-dry-build" if dry else "app-signed-build"} if app else set())
            active |= ({"app-hosted-tests"} if app and not reused else set()) | ({"app-publish"} if app and not dry else set())
            peak = 0
            for size in range(1, len(active) + 1):
                for group in combinations(sorted(active), size):
                    if all(a not in needs(b) and b not in needs(a) for a, b in combinations(group, 2)):
                        peak = max(peak, sum(width[name] for name in group))
            with self.subTest(dry=dry, app=app, reused=reused):
                self.assertLessEqual(peak, 3)

    def test_timeline_orders_jobs_by_start_from_the_attempt_start(self):
        from timeline import table
        # A second attempt, re-run 40 minutes after the dispatch: its jobs count from its own start, and the release's
        # end points from the dispatch, the manifest's readbacks apart from the final tag (TAL-2396).
        run = {"created_at": "2025-12-31T23:20:00Z", "run_started_at": "2026-01-01T00:00:00Z", "run_attempt": 2}
        jobs = [{"name": "release / publish-set", "created_at": "2026-01-01T00:17:00Z", "started_at": "2026-01-01T00:17:05Z",
                 "completed_at": "2026-01-01T00:17:40Z", "conclusion": "success"},
                {"name": "release / contracts", "created_at": "2026-01-01T00:00:50Z", "started_at": "2026-01-01T00:01:00Z",
                 "completed_at": "2026-01-01T00:06:00Z", "conclusion": "success"},
                {"name": "release / candidate", "created_at": "2026-01-01T00:10:00Z", "started_at": "2026-01-01T00:10:00Z",
                 "completed_at": "2026-01-01T00:10:00Z", "conclusion": "skipped"},
                {"name": "release / tag", "created_at": "2026-01-01T00:17:41Z", "started_at": "2026-01-01T00:17:45Z",
                 "completed_at": "2026-01-01T00:19:00Z", "conclusion": "success",
                 "steps": [{"name": "Tag and release the components that shipped", "conclusion": "success",
                            "completed_at": "2026-01-01T00:18:30Z"},
                           {"name": "Tag the release", "conclusion": "success", "completed_at": "2026-01-01T00:18:50Z"}]}]
        lines = table(run, jobs).splitlines()
        self.assertEqual(lines[2], "Attempt 2, dispatched 2025-12-31T23:20:00Z: manifest published with its readbacks at 57:40, "
                                   "final version tag at 58:50 from the dispatch.")
        self.assertIn("the last job finished at 19:00", lines[4])
        self.assertEqual(lines[8:11], ["| release / contracts | 0:50 | 0:10 | 1:00 | 5:00 | 6:00 | success |",
                                       "| release / publish-set | 17:00 | 0:05 | 17:05 | 0:35 | 17:40 | success |",
                                       "| release / tag | 17:41 | 0:04 | 17:45 | 1:15 | 19:00 | success |"])
        # A run that never tagged, such as a dry run or a failed attempt, says so.
        failed = [job for job in jobs if job["name"] != "release / tag"]
        failed[0] = {**failed[0], "conclusion": "failure"}
        self.assertIn("published with its readbacks at never, final version tag at never", table(run, failed))

    def test_linux_jobs_running_ruby_tooling_set_up_ruby(self):
        # The TestFlight inspection runs Ruby, so every Linux job that runs it pins it first instead of relying on
        # whatever the runner image ships.
        root = Path(__file__).resolve().parents[1]
        needs_ruby = (".rb",)
        for path in sorted((root / ".github/workflows").glob("*.yml")):
            document = workflow(path.name)
            for name, job in document["jobs"].items():
                # Linux jobs only; scripts/check-hosted-runners.py keeps every runner GitHub-hosted.
                if "steps" not in job or not str(job.get("runs-on")).startswith("ubuntu"):
                    continue
                runs = "\n".join(step.get("run", "") for step in job["steps"])
                if any(marker in runs for marker in needs_ruby):
                    with self.subTest(workflow=path.name, job=name):
                        uses = {step.get("uses", "").split("@")[0] for step in job["steps"]}
                        self.assertTrue(uses & {"./.github/actions/release-ruby", "ruby/setup-ruby"}, uses)

    def test_selected_jobs_must_succeed(self):
        for dry, app, web, relay_changed in product((False, True), repeat=4):
            for stage in ("build", "publication"):
                needs = {name: {"result": "success"} for name in ("prepare", "contracts", "component-contracts", "agent-release", "agent",
                                                                  "build-gate")}
                needs["prepare"]["outputs"] = {
                    name + "_changed": str(changed).lower()
                    for name, changed in zip(("app", "web", "relay"), (app, web, relay_changed))
                } | {"hosted_tests": "false", "web_tests": "false", "relay_tests": "false"}
                jobs = []
                # The bridge image builds and publishes exactly when Relay does.
                for name, changed in zip(("app", "web", "relay", "bridge"), (app, web, relay_changed, relay_changed)):
                    job = name + "-publish" if stage == "publication" else (
                        ("app-dry-build" if dry else "app-signed-build") if name == "app" else name + "-build")
                    jobs.append(job)
                    needs[job] = {"result": "success" if changed else "skipped"}
                if stage == "build":
                    needs["app-signed-build" if dry else "app-dry-build"] = {"result": "skipped"}
                    for job, changed in (("app-hosted-tests", app), ("web-tests", web), ("relay-tests", relay_changed)):
                        needs[job] = {"result": "success" if changed else "skipped"}
                        jobs.append(job)
                if stage == "publication" and dry:
                    with self.assertRaises(ValueError):
                        check(needs, stage, dry)
                    continue
                check(needs, stage, dry)
                for job in jobs + (["prepare", "contracts", "component-contracts", "agent-release", "agent"] if stage == "build"
                                   else ["prepare", "build-gate"]):
                    for result in ("failure", "cancelled", "skipped", "success"):
                        if result == needs[job]["result"]:
                            continue
                        broken = deepcopy(needs)
                        broken[job]["result"] = result
                        with self.subTest(stage=stage, dry=dry, job=job, result=result):
                            with self.assertRaisesRegex(ValueError, re.escape(job)):
                                check(broken, stage, dry)

    def test_each_changed_components_suite_is_reused_or_run(self):
        # Each component that ships needs its suite passed on the exact source, dry runs included: main CI's, which
        # release-preflight reported passed (this run's skipped), or this run's (TAL-1550, TAL-2396). Unchanged ones run
        # none.
        from check_results import reused
        for component, job, output in (("app", "app-hosted-tests", "hosted_tests"), ("web", "web-tests", "web_tests"),
                                       ("relay", "relay-tests", "relay_tests")):
            builds = {"app": "app-dry-build", "web": "web-build", "relay": "relay-build"}
            base = {name: {"result": "success"} for name in ("prepare", "contracts", "component-contracts", "agent-release", "agent")}
            base["prepare"]["outputs"] = {name + "_changed": str(name == component).lower() for name in ("app", "web", "relay")}
            base.update({name: {"result": "skipped"} for name in ("relay-build", "bridge-build", "web-build", "app-dry-build",
                                                                   "app-signed-build", "app-hosted-tests", "web-tests", "relay-tests")})
            base[builds[component]] = {"result": "success"}
            if component == "relay":
                base["bridge-build"] = {"result": "success"}

            def needs(reuse, suite):
                result = deepcopy(base)
                result["prepare"]["outputs"][output] = reuse
                result[job] = {"result": suite}
                return result

            with self.subTest(component=component):
                check(needs("true", "skipped"), "build", True)
                check(needs("false", "success"), "build", True)
            # Reused evidence never runs the suite, a run suite must have passed, and an answer is required.
            for reuse, suite in [*(("true", result) for result in ("success", "failure", "cancelled")),
                                 *(("false", result) for result in ("failure", "cancelled", "skipped")),
                                 (None, "skipped"), (None, "success"), ("", "skipped")]:
                with self.subTest(component=component, reuse=reuse, suite=suite), self.assertRaisesRegex(ValueError, job):
                    check(needs(reuse, suite), "build", True)
            # An unchanged component runs no suite, whatever main CI passed.
            if component != "app":
                unchanged = needs("true", "skipped")
                unchanged["prepare"]["outputs"].update({component + "_changed": "false", "app_changed": "true", "hosted_tests": "false"})
                unchanged.update({"app-dry-build": {"result": "success"}, "app-hosted-tests": {"result": "success"},
                                  builds[component]: {"result": "skipped"}, "bridge-build": {"result": "skipped"}})
                check(unchanged, "build", True)
                with self.subTest(component=component, unchanged="run"), self.assertRaisesRegex(ValueError, job):
                    check({**unchanged, job: {"result": "success"}}, "build", True)
        # A suite is reused only when release-preflight reported every one of its named jobs passed; a dry run names none.
        hosted, web, relay = "ci.yml: App / App hosted tests", "ci.yml: web / frontend / checks", "ci.yml: relay / check"
        server = "ci.yml: web / server (*"
        self.assertEqual(reused({hosted: True, web: True, server: False, relay: True, "ci.yml: Unrelated": False}),
                         {"hosted_tests": True, "web_tests": False, "relay_tests": True})
        self.assertEqual(reused({}), {"hosted_tests": False, "web_tests": False, "relay_tests": False})

    def test_preflight_suite_prefixes_select_only_the_full_web_matrices(self):
        check = workflow("production-cutover.yml")["jobs"]["preflight"]["steps"][0]
        named = check["with"]["checks"].splitlines()
        verify = workflow("web-verify.yml")["jobs"]
        matrix = verify["server"]["strategy"]["matrix"]
        server = {(storage, shard) for storage in matrix["storage"] for shard in matrix["shard"]} - {
            (item["storage"], item["shard"]) for item in matrix["exclude"]}
        shards = verify["frontend-e2e"]["strategy"]["matrix"]["shard"]
        server_names = {f"server ({storage} storage, {shard})" for storage, shard in server}
        browser_names = {f"frontend / e2e ({shard}/6)" for shard in shards}
        server_template = verify["server"]["name"]
        browser_template = verify["frontend-e2e"]["name"]
        # Other jobs' names retain their literal prefixes, including the dynamic sidecar matrix.
        web_jobs = [job.get("name", key) for key, job in verify.items() if key not in ("server", "frontend-e2e")]
        web_jobs.extend(server_template.replace("${{ matrix.storage }}", storage).replace("${{ matrix.shard }}", shard)
                        for storage, shard in server)
        web_jobs.extend(browser_template.replace("${{ matrix.shard }}", str(shard)) for shard in shards)
        suites = {"server (*": server_names, "frontend / e2e (*": browser_names}
        for prefix, expected in suites.items():
            with self.subTest(prefix=prefix):
                self.assertCountEqual([job for job in web_jobs if job.startswith(prefix[:-1])], expected)

        self.assertCountEqual(named, ["ci.yml: App / App hosted tests", "ci.yml: relay / check",
                                      f"ci.yml: web / {verify['frontend-checks']['name']}",
                                      *(f"ci.yml: web / {prefix}" for prefix in suites)])
        self.assertEqual(set(workflow("relay-verify.yml")["jobs"]), {"check"})
        ci = workflow("ci.yml")["jobs"]
        self.assertEqual({name: ci[name]["uses"] for name in ("web", "relay")},
                         {"web": "./.github/workflows/web-verify.yml", "relay": "./.github/workflows/relay-verify.yml"})
        self.assertEqual(ci["app"]["name"], "App")
        self.assertEqual(workflow("app-tests.yml")["jobs"]["app-test-gate"]["name"], "App hosted tests")

    def test_reuse_summary_links_each_changed_suites_ci_runs(self):
        app = "ci.yml: App / App hosted tests"
        server = "ci.yml: web / server (*"
        browser = "ci.yml: web / frontend / e2e (*"
        frontend = "ci.yml: web / frontend / checks"
        relay = "ci.yml: relay / check"
        push = "https://github.com/MaudeCode/talaria/actions/runs/1"
        daily = "https://github.com/MaudeCode/talaria/actions/runs/2"
        with TemporaryDirectory() as directory:
            plan = Path(directory) / "plan.json"
            plan.write_text(json.dumps({"changed": {"app": True, "web": True, "relay": False}}))
            summary = Path(directory) / "summary.md"
            env = {**os.environ, "CHECKS": json.dumps(dict.fromkeys((app, server, browser, frontend, relay), True)),
                   "RUNS": json.dumps({app: daily, server: daily, browser: daily, frontend: push, relay: push}),
                   "GITHUB_STEP_SUMMARY": str(summary), "RELEASE_PLAN": str(plan)}
            result = subprocess.run([sys.executable, "releases/check_results.py", "reused"],
                                    cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            actual = summary.read_text() if summary.exists() else ""
            self.assertIn(f"- App: [CI run]({daily})", actual)
            self.assertIn(f"- Web: [CI run 1]({daily}), [CI run 2]({push})", actual)
            self.assertNotIn("Relay:", actual)
            self.assertEqual(result.stdout.splitlines(), ["hosted_tests=true", "web_tests=true", "relay_tests=true"])

    def test_production_requires_trusted_main_dispatch_and_exact_source(self):
        plan = {"dryRun": False, "releaseSet": "a" * 40}
        env = {
            "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": "workflow_dispatch",
            "GITHUB_WORKFLOW_REF": "MaudeCode/talaria/.github/workflows/production-cutover.yml@refs/heads/main",
            "GITHUB_REPOSITORY": "MaudeCode/talaria", "GITHUB_RUN_ID": "1", "GITHUB_RUN_ATTEMPT": "1",
        }
        with patch.dict(os.environ, env, clear=True), patch("publish.git", return_value=plan["releaseSet"]):
            authorize(plan)
            with patch.dict(os.environ, {"GITHUB_WORKFLOW_REF": "MaudeCode/talaria/.github/workflows/recover-cutover.yml@refs/heads/main"}):
                authorize(plan)
            with self.assertRaises(ValueError):
                authorize({**plan, "dryRun": True})
            for key in env:
                with patch.dict(os.environ, {key: "untrusted"}):
                    with self.assertRaises(ValueError):
                        authorize(plan)
            with patch("publish.git", return_value="b" * 40):
                with self.assertRaises(ValueError):
                    authorize(plan)
            # The manifest and tag jobs run the workflow revision's tooling: its checkout must contain the source, which
            # need not be its HEAD (TAL-2396).
            with patch("publish.git", return_value="b" * 40) as git:
                authorize(plan, source_checkout=False)
                git.assert_called_once_with(publish.ROOT, "merge-base", "--is-ancestor", plan["releaseSet"], "HEAD")
            with patch("publish.git", side_effect=subprocess.CalledProcessError(1, "git")), \
                    self.assertRaisesRegex(ValueError, "does not contain the approved source"):
                authorize(plan, source_checkout=False)

    def test_ipa_identity_and_hash(self):
        component = {"version": "1.0.0", "buildNumber": 4, "sourceRevision": "a" * 40,
                     "releaseSet": "a" * 40, "contracts": {"appWeb": [1]}}
        info = {"CFBundleIdentifier": "dev.kil.talaria", "CFBundleShortVersionString": "1.0.0",
                "CFBundleVersion": "4", "TalariaRelease": component}
        with TemporaryDirectory() as temporary:
            path = Path(temporary) / "synthetic.ipa"
            def save(value, widget_release=None):
                with zipfile.ZipFile(path, "w") as archive:
                    archive.writestr("Payload/Talaria.app/Info.plist", plistlib.dumps(value))
                    for name, identifier in (("TalariaShareExtension", "dev.kil.talaria.shareextension"),
                                             ("TalariaLiveActivityWidget", "dev.kil.talaria.liveactivitywidget")):
                        extension = {**info, "CFBundleIdentifier": identifier}
                        if name == "TalariaLiveActivityWidget" and widget_release is not None:
                            extension["TalariaRelease"] = widget_release
                        archive.writestr(f"Payload/Talaria.app/PlugIns/{name}.appex/Info.plist",
                                         plistlib.dumps(extension))
            save(info)
            self.assertEqual(verify_ipa(path, component), hashlib.sha256(path.read_bytes()).hexdigest())
            for key in info:
                broken = deepcopy(info)
                broken[key] = {} if key == "TalariaRelease" else "wrong"
                save(broken)
                with self.assertRaises(ValueError):
                    verify_ipa(path, component)
            save(info, widget_release={})
            with self.assertRaises(ValueError):
                verify_ipa(path, component)
            for key in component:
                broken = deepcopy(info)
                broken["TalariaRelease"][key] = "wrong"
                save(broken)
                with self.assertRaises(ValueError):
                    verify_ipa(path, component)

    def test_relay_uses_private_scoped_env_file_and_removes_it(self):
        key = "prod:synthetic-relay|synthetic-key"
        component = {"deploymentId": "synthetic-relay", "version": "1.0.0",
                     "sourceRevision": "a" * 40, "releaseSet": "a" * 40}
        plan = {"releaseSet": "a" * 40, "components": {"relay": component}}
        for fail in (False, True):
            with self.subTest(fail=fail), TemporaryDirectory() as temporary:
                paths = []
                def run(command, **kwargs):
                    if command[:4] == ["pnpm", "exec", "convex", "deploy"]:
                        path = Path(command[command.index("--env-file") + 1])
                        paths.append(path)
                        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                        self.assertEqual(path.read_text(), "CONVEX_DEPLOY_KEY=" + json.dumps(key) + "\n")
                        self.assertTrue(path.is_relative_to(Path(temporary)))
                        if fail:
                            raise subprocess.CalledProcessError(1, command)
                env = {"CONVEX_DEPLOY_KEY": key, "RUNNER_TEMP": temporary,
                       "GITHUB_REPOSITORY": "MaudeCode/talaria", "GITHUB_RUN_ID": "1", "GITHUB_RUN_ATTEMPT": "1"}
                health = io.BytesIO(json.dumps({"ok": True, "release": component}).encode())
                with patch.dict(os.environ, env), patch("publish.subprocess.run", side_effect=run), \
                        patch("publish.urllib.request.urlopen", return_value=health):
                    if fail:
                        with self.assertRaises(subprocess.CalledProcessError):
                            relay(plan, Path(temporary) / "receipt.json")
                    else:
                        relay(plan, Path(temporary) / "receipt.json")
                self.assertEqual(len(paths), 1)
                self.assertFalse(paths[0].exists())

    def test_wrong_relay_key_cannot_execute(self):
        plan = {"components": {"relay": {"deploymentId": "synthetic-relay"}}}
        with patch("publish.subprocess.run") as run:
            for key in ("", "prod:other|secret", "dev:synthetic-relay|secret", "prod:synthetic-relay|"):
                with patch.dict(os.environ, {"CONVEX_DEPLOY_KEY": key}):
                    with self.assertRaises(ValueError):
                        relay(plan, None)
            run.assert_not_called()

    def test_receipt_collection_rejects_unknown_and_duplicate_gates(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "artifacts/contract-receipts"
            source.mkdir(parents=True)
            first = source / "first.json"
            first.write_text(json.dumps({"gate": "currentContracts"}))
            collect(root / "artifacts", root / "receipts")
            self.assertEqual(json.loads((root / "receipts/currentContracts.json").read_text()), {"gate": "currentContracts"})
            with self.assertRaises(FileExistsError):
                collect(root / "artifacts", root / "receipts")
            for bucket, gate in (("bridge-build", "buildBridge"), ("bridge-publish", "publishBridge")):
                (root / "artifacts" / bucket).mkdir()
                (root / "artifacts" / bucket / "receipt.json").write_text(json.dumps({"gate": gate}))
            collect(root / "artifacts", root / "bridge")
            self.assertEqual({path.name for path in (root / "bridge").iterdir()},
                             {"currentContracts.json", "buildBridge.json", "publishBridge.json"})
            first.write_text(json.dumps({"gate": "not-a-gate"}))
            with self.assertRaises(ValueError):
                collect(root / "artifacts", root / "other")

    def test_web_publication_confirms_npm_before_the_image_tag_is_pushed(self):
        """GHCR follows npm (published on the GitHub-hosted runner): a registry that does not serve the built
        tarballs must stop the self-hosted job before `skopeo copy` publishes the GHCR tag."""
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "npm").mkdir()
            (root / "npm/maudecode-talaria-web-1.0.0.tgz").write_bytes(b"server tarball")
            (root / "npm/maudecode-talaria-web-contracts-1.0.0.tgz").write_bytes(b"contracts tarball")
            plan = {"releaseSet": "a" * 40, "components": {"web": {"version": "1.0.0", "tag": "web-v1.0.0"}}}
            build = {"result": "success", "gate": "buildWeb", "sourceRevision": "a" * 40, "tag": "web-v1.0.0",
                     "image": "ghcr.io/maudecode/talaria-web@sha256:" + "b" * 64, "npm": "@maudecode/talaria-web@1.0.0"}
            commands = []

            def run(args, **kwargs):
                commands.append(args)
                if args[:2] == ["npm", "view"]:
                    # The registry serves other bytes under this version: the npm publication did not land as built.
                    return SimpleNamespace(returncode=0, stdout=json.dumps("sha512-other"), stderr="")
                self.fail("unexpected command " + " ".join(args))

            with patch.dict(os.environ, {"GITHUB_ACTOR": "bot", "GH_TOKEN": "t"}), \
                    patch("publish.subprocess.run", side_effect=run), patch("publish.write") as write:
                with self.assertRaisesRegex(ValueError, "readback differs"):
                    publish.web(plan, build, root, root / "out.json")
            self.assertFalse([args for args in commands if args[0] == "skopeo"])
            write.assert_not_called()

    def fake_skopeo(self, registry, pushed):
        """skopeo against an in-memory registry of tag -> manifest bytes; `copy` stores ``pushed`` under its tag."""
        commands = []

        def run(args, **kwargs):
            commands.append(args)
            self.assertEqual(args[0], "skopeo")
            if args[1] == "login":
                self.assertEqual((kwargs["input"], args[args.index("--username") + 1]), ("t", "bot"))
                return SimpleNamespace(returncode=0, stdout="", stderr="")
            tag = args[-1].removeprefix("docker://")
            if args[1] == "copy":
                self.assertEqual(args[2:4], ["--all", "--preserve-digests"])
                registry[tag] = pushed
                return SimpleNamespace(returncode=0)
            if args[1:3] == ["inspect", "--raw"]:
                if tag in registry:
                    return SimpleNamespace(returncode=0, stdout=registry[tag], stderr=b"")
                return SimpleNamespace(returncode=1, stdout=b"", stderr=b"reading manifest: manifest unknown")
            self.fail("unexpected command " + " ".join(args))
        return commands, run

    def test_bridge_publication_pushes_the_built_digest_to_an_immutable_version_tag(self):
        """The release is the only publisher of the bridge image: X.Y.Z from relay-vX.Y.Z, read back at the built digest.
        A re-run over the same digest copies nothing; a tag serving another manifest is never overwritten."""
        manifest = b'{"synthetic": "bridge manifest"}'
        digest = "sha256:" + hashlib.sha256(manifest).hexdigest()
        ref = "ghcr.io/maudecode/talaria-feedback-bridge:3.0.0"
        plan = {"releaseSet": "a" * 40, "changed": {"relay": True},
                "components": {"relay": {"version": "3.0.0", "tag": "relay-v3.0.0"}}}
        build = {"result": "success", "gate": "buildBridge", "sourceRevision": "a" * 40, "tag": "relay-v3.0.0",
                 "bridgeImage": {"ref": ref, "digest": digest}}
        cases = (("new tag", {}, manifest, True, None),
                 ("re-run", {ref: manifest}, manifest, False, None),
                 ("other digest", {ref: b'{"other": "build"}'}, manifest, False, "already serves"),
                 ("readback differs", {}, b'{"lost": "write"}', True, "differs from the build"))
        for label, registry, pushed, copies, error in cases:
            with self.subTest(label), TemporaryDirectory() as temporary, \
                    patch.dict(os.environ, {"GITHUB_ACTOR": "bot", "GH_TOKEN": "t"}), patch("publish.write") as write:
                root = Path(temporary)
                commands, run = self.fake_skopeo(dict(registry), pushed)
                with patch("publish.subprocess.run", side_effect=run), patch("publish.receipt", side_effect=lambda gate, source, **values: {"gate": gate, **values}):
                    if error:
                        with self.assertRaisesRegex(ValueError, error):
                            publish.bridge(plan, build, root, root / "out.json")
                        write.assert_not_called()
                    else:
                        publish.bridge(plan, build, root, root / "out.json")
                        write.assert_called_once_with(root / "out.json", {"gate": "publishBridge", "tag": "relay-v3.0.0",
                                                                          "bridgeImage": {"ref": ref, "digest": digest}})
                self.assertEqual([args[-2:] for args in commands if args[1] == "copy"],
                                 [["oci-archive:" + str(root / "bridge.oci.tar"), "docker://" + ref]] if copies else [])
        # The build receipt must name the plan's Relay version; registry errors are never read as a missing tag.
        for change in ({"bridgeImage": {"ref": "ghcr.io/maudecode/talaria-feedback-bridge:2.0.0", "digest": digest}},
                       {"gate": "buildRelay"}, {"tag": "relay-v2.0.0"}, {"sourceRevision": "b" * 40}):
            with self.subTest(change=change), patch("publish.subprocess.run") as run, self.assertRaisesRegex(ValueError, "does not match"):
                publish.bridge(plan, {**build, **change}, Path("/nonexistent"), Path("/nonexistent/out.json"))
            run.assert_not_called()
        with patch.dict(os.environ, {"GITHUB_ACTOR": "bot", "GH_TOKEN": "t"}), patch("publish.subprocess.run",
                side_effect=lambda args, **kwargs: SimpleNamespace(returncode=1, stdout=b"", stderr=b"unauthorized") if args[1] == "inspect"
                else SimpleNamespace(returncode=0)), self.assertRaisesRegex(ValueError, "registry lookup failed"):
            publish.publish_image(Path("/nonexistent/bridge.oci.tar"), ref, digest)

    def test_web_image_publication_shares_the_immutable_tag_helper(self):
        """Web's GHCR tag goes through the same helper: an existing web-vX.Y.Z tag serving another build is refused."""
        manifest = b'{"synthetic": "web index"}'
        digest = "sha256:" + hashlib.sha256(manifest).hexdigest()
        tag = "ghcr.io/maudecode/talaria-web:web-v1.0.0"
        plan = {"releaseSet": "a" * 40, "components": {"web": {"version": "1.0.0", "tag": "web-v1.0.0"}}}
        build = {"result": "success", "gate": "buildWeb", "sourceRevision": "a" * 40, "tag": "web-v1.0.0",
                 "image": "ghcr.io/maudecode/talaria-web@" + digest, "npm": "@maudecode/talaria-web@1.0.0"}
        for label, registry, error in (("new tag", {}, None), ("other build", {tag: b'{"other": "index"}'}, "already serves")):
            with self.subTest(label), TemporaryDirectory() as temporary, \
                    patch.dict(os.environ, {"GITHUB_ACTOR": "bot", "GH_TOKEN": "t"}), patch("publish.write") as write, \
                    patch("publish.verify_npm", return_value=build["npm"]):
                root = Path(temporary)
                (root / "npm").mkdir()
                tarball = root / "npm/maudecode-talaria-web-1.0.0.tgz"
                tarball.write_bytes(b"synthetic server tarball")
                commands, run = self.fake_skopeo(dict(registry), manifest)
                with patch("publish.subprocess.run", side_effect=run), patch("publish.receipt", return_value={}) as receipt:
                    if error:
                        with self.assertRaisesRegex(ValueError, error):
                            publish.web(plan, build, root, root / "out.json")
                        write.assert_not_called()
                    else:
                        publish.web(plan, build, root, root / "out.json")
                        write.assert_called_once()
                        self.assertEqual(receipt.call_args.kwargs["npmIntegrity"], publish.npm_integrity(tarball))
                self.assertEqual([args[-2:] for args in commands if args[1] == "copy"],
                                 [] if error else [["oci-archive:" + str(root / "web.oci.tar"), "docker://" + tag]])

    def test_npm_publication_verifies_existing_versions_and_applies_the_channel_tag(self):
        """An already-published version is accepted only with identical bytes, and the channel dist-tag is always applied."""
        for channel, tag in (("stable", "web-v1.0.0"), ("experimental", "web-exp-v1.0.0")):
            with self.subTest(channel=channel), TemporaryDirectory() as temporary:
                root = Path(temporary)
                (root / "npm").mkdir()
                server = root / "npm/maudecode-talaria-web-1.0.0.tgz"
                contracts = root / "npm/maudecode-talaria-web-contracts-1.0.0.tgz"
                server.write_bytes(b"server tarball " + channel.encode())
                contracts.write_bytes(b"contracts tarball " + channel.encode())
                component = {"version": "1.0.0", "tag": tag}
                build = {"npm": "@maudecode/talaria-web@1.0.0"}
                dist_tag = "experimental" if channel == "experimental" else "latest"
                registry, tags, commands, tampered = {}, {}, [], []

                def run(args, **kwargs):
                    commands.append(args)
                    if args[:2] == ["npm", "view"]:
                        entry = registry.get(args[2])
                        if entry is None:
                            return SimpleNamespace(returncode=1, stdout="", stderr="npm ERR! code E404")
                        return SimpleNamespace(returncode=0, stdout=json.dumps(entry["integrity"]), stderr="")
                    if args[:2] == ["npm", "publish"]:
                        path = Path(args[2])
                        package = "@maudecode/talaria-web-contracts" if "contracts" in path.name else "@maudecode/talaria-web"
                        self.assertNotIn(f"{package}@1.0.0", registry)
                        registry[f"{package}@1.0.0"] = {"integrity": "sha512-tampered" if tampered else publish.npm_integrity(path)}
                        tags.setdefault(package, {})[args[args.index("--tag") + 1]] = "1.0.0"
                        return SimpleNamespace(returncode=0, stdout="", stderr="")
                    self.fail("unexpected command " + " ".join(args))

                def check_output(args, **kwargs):
                    self.assertEqual(args[:2], ["npm", "view"])
                    return json.dumps(tags.get(args[2], {}))

                with patch.dict(os.environ, {"ACTIONS_ID_TOKEN_REQUEST_URL": "https://oidc.invalid",
                                              "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "synthetic"}), patch("publish.subprocess.run", side_effect=run), \
                        patch("publish.subprocess.check_output", side_effect=check_output), \
                        patch("publish.time.sleep"), patch("publish.NPM_READBACK_ATTEMPTS", 2):
                    self.assertEqual(publish.publish_npm(component, build, root), "@maudecode/talaria-web@1.0.0")
                    self.assertEqual([args[2] for args in commands if args[1] == "publish"], [str(contracts), str(server)])
                    self.assertEqual(tags["@maudecode/talaria-web"], {dist_tag: "1.0.0"})
                    # A retry accepts the same immutable bytes and existing channel tag.
                    before = len([args for args in commands if args[1] == "publish"])
                    publish.publish_npm(component, build, root)
                    self.assertEqual(len([args for args in commands if args[1] == "publish"]), before)
                    # Trusted publishing authorizes npm publish, not dist-tag mutation. A damaged tag fails closed.
                    tags["@maudecode/talaria-web"].pop(dist_tag)
                    with self.assertRaisesRegex(ValueError, "dist-tag"):
                        publish.publish_npm(component, build, root)
                    tags["@maudecode/talaria-web"][dist_tag] = "1.0.0"
                    # The other channel's bytes under the same version are refused before any publish.
                    server.write_bytes(b"server tarball other channel")
                    mutations = len([args for args in commands if args[1] == "publish"])
                    with self.assertRaisesRegex(ValueError, "different contents"):
                        publish.publish_npm(component, build, root)
                    self.assertEqual(len([args for args in commands if args[1] == "publish"]), mutations)
                    server.write_bytes(b"server tarball " + channel.encode())
                    # A registry that serves different bytes right after publication fails the readback.
                    registry.clear()
                    tampered.append(True)
                    with self.assertRaisesRegex(ValueError, "readback differs"):
                        publish.publish_npm(component, build, root)

    def test_npm_readback_waits_for_the_registry_to_serve_a_new_version(self):
        """npm answers 404 for a few minutes after publishing; the readback waits instead of failing."""
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "npm").mkdir()
            server = root / "npm/maudecode-talaria-web-1.0.0.tgz"
            contracts = root / "npm/maudecode-talaria-web-contracts-1.0.0.tgz"
            server.write_bytes(b"server tarball")
            contracts.write_bytes(b"contracts tarball")
            component, build = {"version": "1.0.0", "tag": "web-v1.0.0"}, {"npm": "@maudecode/talaria-web@1.0.0"}
            lookups = {}

            def run(args, **kwargs):
                spec = args[2]
                lookups[spec] = lookups.get(spec, 0) + 1
                if lookups[spec] <= 2:
                    return SimpleNamespace(returncode=1, stdout="", stderr="npm ERR! code E404")
                path = contracts if "contracts" in spec else server
                return SimpleNamespace(returncode=0, stdout=json.dumps(publish.npm_integrity(path)), stderr="")

            with patch("publish.subprocess.run", side_effect=run), \
                    patch("publish.subprocess.check_output", return_value=json.dumps({"latest": "1.0.0"})), \
                    patch("publish.time.sleep") as sleep:
                self.assertEqual(publish.verify_npm(component, build, root), "@maudecode/talaria-web@1.0.0")
            self.assertEqual(sleep.call_count, 4)
            # A version that never appears still fails, once the wait runs out.
            with patch("publish.subprocess.run", return_value=SimpleNamespace(returncode=1, stdout="", stderr="npm ERR! code E404")), \
                    patch("publish.subprocess.check_output", return_value=json.dumps({})), \
                    patch("publish.time.sleep"), patch("publish.NPM_READBACK_ATTEMPTS", 3):
                with self.assertRaisesRegex(ValueError, "never became available"):
                    publish.verify_npm(component, build, root)

    def test_npm_publication_resumes_over_a_version_the_preflight_read_as_missing(self):
        """A stale 404 lets a resumed run publish again; npm's "cannot publish over" is accepted, then bytes verified."""
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "npm").mkdir()
            server = root / "npm/maudecode-talaria-web-1.0.0.tgz"
            contracts = root / "npm/maudecode-talaria-web-contracts-1.0.0.tgz"
            server.write_bytes(b"server tarball")
            contracts.write_bytes(b"contracts tarball")
            component, build = {"version": "1.0.0", "tag": "web-v1.0.0"}, {"npm": "@maudecode/talaria-web@1.0.0"}
            views = {}

            def run(args, **kwargs):
                if args[:2] == ["npm", "view"]:
                    views[args[2]] = views.get(args[2], 0) + 1
                    if views[args[2]] == 1:  # the preflight's stale read
                        return SimpleNamespace(returncode=1, stdout="", stderr="npm ERR! code E404")
                    path = contracts if "contracts" in args[2] else server
                    return SimpleNamespace(returncode=0, stdout=json.dumps(publish.npm_integrity(path)), stderr="")
                self.assertEqual(args[:2], ["npm", "publish"])
                return SimpleNamespace(returncode=1, args=args, stdout="", stderr=(
                    "npm error 403 403 Forbidden - PUT https://registry.npmjs.org/x - "
                    "You cannot publish over the previously published versions: 1.0.0."))

            with patch.dict(os.environ, {"ACTIONS_ID_TOKEN_REQUEST_URL": "https://oidc.invalid",
                                          "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "synthetic"}), \
                    patch("publish.subprocess.run", side_effect=run), \
                    patch("publish.subprocess.check_output", return_value=json.dumps({"latest": "1.0.0"})), \
                    patch("publish.time.sleep"):
                self.assertEqual(publish.publish_npm(component, build, root), "@maudecode/talaria-web@1.0.0")
                # Any other publish failure still fails.
                views.clear()
                with patch("publish.subprocess.run", side_effect=lambda args, **kwargs: run(args) if args[1] == "view"
                           else SimpleNamespace(returncode=1, args=args, stdout="", stderr="npm error code E401")):
                    with self.assertRaises(subprocess.CalledProcessError):
                        publish.publish_npm(component, build, root)

    def test_npm_12_array_wrapped_views_are_read_as_their_value(self):
        """npm 12 prints `npm view <spec> <field> --json` as a one-element array; identical bytes must still match."""
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "npm").mkdir()
            server = root / "npm/maudecode-talaria-web-1.0.0.tgz"
            contracts = root / "npm/maudecode-talaria-web-contracts-1.0.0.tgz"
            server.write_bytes(b"server tarball")
            contracts.write_bytes(b"contracts tarball")
            component, build = {"version": "1.0.0", "tag": "web-v1.0.0"}, {"npm": "@maudecode/talaria-web@1.0.0"}

            def run(args, **kwargs):
                path = contracts if "contracts" in args[2] else server
                return SimpleNamespace(returncode=0, stdout=json.dumps([publish.npm_integrity(path)]), stderr="")

            with patch.dict(os.environ, {"ACTIONS_ID_TOKEN_REQUEST_URL": "https://oidc.invalid", "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "synthetic"}), \
                    patch("publish.subprocess.run", side_effect=run), \
                    patch("publish.subprocess.check_output", return_value=json.dumps([{"latest": "1.0.0"}])):
                # Already published with these bytes: preflight accepts it and the readback confirms it.
                self.assertTrue(all(publish.preflight_npm(component, build, root)["published"].values()))
                self.assertEqual(publish.verify_npm(component, build, root), "@maudecode/talaria-web@1.0.0")


if __name__ == "__main__":
    unittest.main()
