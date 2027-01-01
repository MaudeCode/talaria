#!/usr/bin/env python3
"""Hosted-runner guard over synthetic workflows and the real repository."""

import importlib.util
from pathlib import Path
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("check-hosted-runners.py")
spec = importlib.util.spec_from_file_location("hosted", SCRIPT)
hosted = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hosted)


class HostedRunnerTests(unittest.TestCase):
    def check(self, workflows, scope=("ci.yml",)):
        with tempfile.TemporaryDirectory(prefix="talaria-hosted-") as temporary:
            root = Path(temporary)
            (root / ".github/workflows").mkdir(parents=True)
            for name, text in workflows.items():
                (root / ".github/workflows" / name).write_text(text)
            return hosted.violations(root, scope)

    def test_hosted_labels_pass(self):
        self.assertEqual(self.check({"ci.yml": """
on: [push, pull_request]
jobs:
  linux: {runs-on: ubuntu-latest, steps: [{run: "true"}]}
  mac: {runs-on: xcode-27, steps: [{run: "true"}]}
  listed: {runs-on: [macos-latest], steps: [{run: "true"}]}
  matrix:
    strategy: {matrix: {os: [ubuntu-24.04, macos-26]}}
    runs-on: ${{ matrix.os }}
    steps: [{run: "true"}]
"""}), [])

    def test_self_hosted_labels_fail_for_any_event(self):
        found = self.check({"ci.yml": """
on: [push, pull_request]
jobs:
  plain: {runs-on: maude-mac, steps: [{run: "true"}]}
  listed: {runs-on: [self-hosted, linux], steps: [{run: "true"}]}
  pool: {runs-on: ["ghar-set-maudecode"], steps: [{run: "true"}]}
  by-event:
    runs-on: ${{ github.event_name == 'push' && 'maude-mac' || 'ubuntu-latest' }}
    steps: [{run: "true"}]
  by-matrix:
    strategy: {matrix: {os: [ubuntu-latest], include: [{os: ghar-set-maudecode}]}}
    runs-on: ${{ matrix.os }}
    steps: [{run: "true"}]
  group: {runs-on: {group: private}, steps: [{run: "true"}]}
  unresolved: {runs-on: "${{ inputs.runner }}", steps: [{run: "true"}]}
"""})
        flagged = {line.split(" job ")[1].split(" ")[0] for line in found}
        self.assertEqual(flagged, {"plain", "listed", "pool", "by-event", "by-matrix", "group", "unresolved"}, found)
        self.assertFalse(any("'push'" in line or "'ubuntu-latest'" in line for line in found), found)

    def test_reusable_workflows_are_followed(self):
        found = self.check({
            "ci.yml": "on: pull_request\njobs:\n  web: {uses: ./.github/workflows/child.yml}\n"
                      "  remote: {uses: example/repo/.github/workflows/x.yml@v1}\n",
            "child.yml": "on: workflow_call\njobs:\n  test: {runs-on: maude-mac, steps: [{run: \"true\"}]}\n",
            "outside.yml": "on: push\njobs:\n  release: {runs-on: maude-mac, steps: [{run: \"true\"}]}\n",
        })
        self.assertEqual(len(found), 2, found)
        self.assertIn("child.yml: job test can run on 'maude-mac', which is not a GitHub-hosted runner", found)
        self.assertTrue(any("cannot follow" in line for line in found))
        self.assertFalse(any("outside.yml" in line for line in found))

    def test_nas_credentials_fail(self):
        found = self.check({"ci.yml": """
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps: [{run: "true", env: {KEY: "${{ secrets.TALARIA_CI_S3_ACCESS_KEY_ID }}", URL: "${{ vars.TALARIA_S3_ENDPOINT }}"}}]
"""})
        self.assertEqual(found, ["ci.yml: references TALARIA_*S3* NAS credentials"])
        release = self.check({"ci.yml": """
on: workflow_dispatch
jobs:
  test:
    runs-on: ubuntu-latest
    steps: [{run: "true", env: {KEY: "${{ secrets.TALARIA_RELEASE_S3_SECRET_ACCESS_KEY }}"}}]
"""})
        self.assertEqual(release, ["ci.yml: references TALARIA_*S3* NAS credentials"])

    def test_every_workflow_is_checked_by_default(self):
        with tempfile.TemporaryDirectory(prefix="talaria-hosted-") as temporary:
            root = Path(temporary)
            (root / ".github/workflows").mkdir(parents=True)
            (root / ".github/workflows/ci.yml").write_text("on: push\njobs:\n  a: {runs-on: ubuntu-latest, steps: [{run: x}]}\n")
            (root / ".github/workflows/nightly.yaml").write_text("on: {schedule: [{cron: '0 0 * * *'}]}\njobs:\n"
                                                                 "  b: {runs-on: maude-mac, steps: [{run: x}]}\n")
            (root / ".github/workflows/release.yml").write_text("on: {push: {tags: ['v*']}}\njobs:\n  c: {runs-on: ubuntu-latest, "
                                                                "steps: [{run: x, env: {K: '${{ vars.TALARIA_S3_ENDPOINT }}'}}]}\n")
            self.assertEqual(hosted.workflows(root), ["ci.yml", "nightly.yaml", "release.yml"])
            self.assertEqual(hosted.violations(root), [
                "nightly.yaml: job b can run on 'maude-mac', which is not a GitHub-hosted runner",
                "release.yml: references TALARIA_*S3* NAS credentials"])

    def test_third_party_actions_must_be_sha_pinned(self):
        with tempfile.TemporaryDirectory(prefix="talaria-hosted-") as temporary:
            root = Path(temporary)
            (root / ".github/workflows").mkdir(parents=True)
            (root / ".github/actions/wrap").mkdir(parents=True)
            (root / ".github/actions/wrap/action.yml").write_text(
                "runs:\n  using: composite\n  steps:\n    - uses: example/inner@v2\n"
                "    - uses: example/inner@0123456789abcdef0123456789abcdef01234567\n")
            (root / ".github/workflows/ci.yml").write_text("""
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/cache/restore@v6
      - uses: example/pinned@0123456789abcdef0123456789abcdef01234567
      - uses: example/tagged@v1
      - uses: example/short@0123456
      - uses: docker://alpine:3
      - uses: ./.github/actions/wrap
      - run: "true"
""")
            found = hosted.violations(root, ("ci.yml",))
        self.assertEqual(found, [
            "ci.yml: job test: example/tagged@v1 is not pinned to a full commit SHA",
            "ci.yml: job test: example/short@0123456 is not pinned to a full commit SHA",
            "ci.yml: job test: docker://alpine:3 is not pinned to a full commit SHA",
            "./.github/actions/wrap: example/inner@v2 is not pinned to a full commit SHA",
        ])

    def test_job_services_and_container_images_must_pin_digests(self):
        pinned = "@sha256:" + "a" * 64
        found = self.check({"ci.yml": f"""
on: push
jobs:
  pinned:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        shard: ["1/4", "latency"]
    container: node:24-slim{pinned}
    services:
      db:
        image: postgres:16{pinned}
      conditional:
        image: ${{{{ matrix.shard != 'latency' && 'bitnamilegacy/minio:2025{pinned}' || '' }}}}
    steps: [{{run: "true"}}]
  pinned-map:
    runs-on: ubuntu-latest
    container:
      image: node:24-slim{pinned}
    steps: [{{run: "true"}}]
  unpinned-service:
    runs-on: ubuntu-latest
    services:
      cache:
        image: redis:7
      conditional-bad:
        image: ${{{{ matrix.mode == 'a' && 'postgres:16' || '' }}}}
      unresolved:
        image: ${{{{ inputs.service_image }}}}
      unresolved-with-empty:
        image: ${{{{ inputs.service_image || '' }}}}
      unresolved-with-pinned:
        image: ${{{{ inputs.service_image || 'postgres:16{pinned}' }}}}
    steps: [{{run: "true"}}]
  unpinned-container-str:
    runs-on: ubuntu-latest
    container: node:24-slim
    steps: [{{run: "true"}}]
  unpinned-container-map:
    runs-on: ubuntu-latest
    container:
      image: ghcr.io/example/tool:1.0
    steps: [{{run: "true"}}]
  container-without-image:
    runs-on: ubuntu-latest
    container:
      env: {{FOO: bar}}
    steps: [{{run: "true"}}]
"""})
        self.assertEqual(found, [
            "ci.yml: job unpinned-service: service cache image 'redis:7' is not pinned to a sha256 digest",
            "ci.yml: job unpinned-service: service conditional-bad image 'postgres:16' is not pinned to a sha256 digest",
            "ci.yml: job unpinned-service: service unresolved image '${{ inputs.service_image }}' is not pinned to a sha256 digest",
            "ci.yml: job unpinned-service: service unresolved-with-empty image '${{ inputs.service_image }}' is not pinned to a sha256 digest",
            "ci.yml: job unpinned-service: service unresolved-with-pinned image '${{ inputs.service_image }}' is not pinned to a sha256 digest",
            "ci.yml: job unpinned-container-str: container image 'node:24-slim' is not pinned to a sha256 digest",
            "ci.yml: job unpinned-container-map: container image 'ghcr.io/example/tool:1.0' is not pinned to a sha256 digest",
            "ci.yml: job container-without-image: container image None is not pinned to a sha256 digest",
        ])

    def test_local_actions_support_yaml_and_are_scanned_directly(self):
        with tempfile.TemporaryDirectory(prefix="talaria-hosted-") as temporary:
            root = Path(temporary)
            (root / ".github/workflows").mkdir(parents=True)
            (root / ".github/actions/ref-yaml").mkdir(parents=True)
            (root / ".github/actions/ref-yaml/action.yaml").write_text(
                "runs:\n  using: composite\n  steps:\n    - uses: example/ref@v1\n")
            (root / ".github/actions/orphan-yml").mkdir(parents=True)
            (root / ".github/actions/orphan-yml/action.yml").write_text(
                "runs:\n  using: composite\n  steps:\n    - uses: example/orphan-yml@v2\n")
            (root / ".github/actions/orphan-yaml").mkdir(parents=True)
            (root / ".github/actions/orphan-yaml/action.yaml").write_text(
                "runs:\n  using: composite\n  steps:\n    - run: npm install -g foo@latest\n")
            (root / ".github/actions/both-manifests").mkdir(parents=True)
            (root / ".github/actions/both-manifests/action.yaml").write_text(
                "runs:\n  using: composite\n  steps:\n    - run: 'true'\n")
            (root / ".github/actions/both-manifests/action.yml").write_text(
                "runs:\n  using: composite\n  steps:\n    - uses: example/hidden@v3\n")
            (root / ".github/workflows/ci.yml").write_text("""
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/ref-yaml
""")
            found = hosted.violations(root)
        self.assertEqual(found, [
            "./.github/actions/ref-yaml: example/ref@v1 is not pinned to a full commit SHA",
            "./.github/actions/both-manifests: example/hidden@v3 is not pinned to a full commit SHA",
            "./.github/actions/orphan-yaml: pin npm install and npx packages instead of @latest",
            "./.github/actions/orphan-yml: example/orphan-yml@v2 is not pinned to a full commit SHA",
        ])

    def test_floating_npm_installs_and_npx_are_rejected(self):
        found = self.check({"release.yml": r"""
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - run: npm install --global npm@latest
      - run: |
          npm install --ignore-scripts \
            '@scope/cli@latest'
      - run: setup && npx --yes cli@latest --version
      - run: npm install -g npm@11.11.0 --ignore-scripts
      - run: npx cli@1.0.0
      - run: npm view npm@latest version
"""}, scope=None)
        self.assertEqual(len(found), 3, found)
        self.assertTrue(all("release.yml: job publish" in line and "@latest" in line for line in found))

    def test_missing_scoped_workflow_fails(self):
        self.assertEqual(self.check({}), ["ci.yml: workflow not found"])

    def test_release_images_need_digests_and_no_piped_installs(self):
        pinned = "@sha256:" + "a" * 64
        with tempfile.TemporaryDirectory(prefix="talaria-hosted-") as temporary:
            root = Path(temporary)
            (root / "web").mkdir()
            (root / "web/Dockerfile").write_text(f"""\
ARG NODE_IMAGE=node:24-slim{pinned}
FROM --platform=$BUILDPLATFORM ${{NODE_IMAGE}} AS build
FROM node:24-slim
COPY --from=build /a /a
COPY --from=ghcr.io/astral-sh/uv{pinned} /uv /usr/local/bin/
COPY --from=ghcr.io/astral-sh/uv:0.13 /uvx /usr/local/bin/
RUN apt-get update \\
    && curl -LsSf https://example.test/install.sh \\
    | env INSTALL_DIR=/usr/local/bin sh
""")
            (root / "web/docker_init.bash").write_text("curl -fsSL https://example.test/x | sh || exit 1\ncurl -o uv.tgz https://example.test/uv\n")
            found = hosted.image_violations(root)
        self.assertEqual(found, [
            "web/Dockerfile: pipes a download into a shell: curl -LsSf https://example.test/install.sh "
            "| env INSTALL_DIR=/usr/local/bin sh",
            "web/Dockerfile: node:24-slim is not pinned to a sha256 digest",
            "web/Dockerfile: ghcr.io/astral-sh/uv:0.13 is not pinned to a sha256 digest",
            "web/docker_init.bash: pipes a download into a shell: curl -fsSL https://example.test/x | sh"])

    def test_only_native_jobs_use_macos(self):
        # Hosted macOS allows five concurrent jobs, so each macOS job must still show the native work that
        # needs it; moving a portable job onto macOS fails here. Xcode image jobs select Xcode explicitly.
        native = {("ci.yml", "app-macos-tooling"): "test-ios-simulator-pool", ("app-tests.yml", "app-build"): "ci/build-for-testing",
                  # XcodeGen's pinned release is a Mac program (TAL-2244).
                  ("app-tests.yml", "project-drift"): "scripts/generate-project",
                  ("app-tests.yml", "app-test"): "source scripts/xctest-launch",
                  ("app-tests.yml", "package-test"): "./.github/actions/app-package-tests",
                  # A focused diagnostic repeats TalariaKit tests with swift test (TAL-2390).
                  ("app-test-diagnostics.yml", "package"): "scripts/test-package",
                  ("ios-release-build.yml", "build"): "xcodebuild archive",
                  ("release-set.yml", "app-dry-build"): "build.py app",
                  # The shared ios-publish action verifies the IPA with codesign, plutil and security cms before it
                  # uploads, in a release and in its recovery.
                  ("release-set.yml", "app-publish"): "MaudeCode/.github/actions/ios-publish@",
                  ("recover-cutover.yml", "app"): "MaudeCode/.github/actions/ios-publish@"}
        found = {}
        for name in hosted.workflows():
            for job_name, job in hosted.load(hosted.ROOT / ".github/workflows" / name)["jobs"].items():
                labels = hosted.runner_labels(job) if "steps" in job else []
                if any(label.startswith(("macos", "xcode")) for label in labels):
                    found[(name, job_name)] = str(job["steps"])
                if any(label.startswith("xcode") for label in labels):
                    self.assertIn("./.github/actions/setup-xcode", [step.get("uses") for step in job["steps"]], (name, job_name))
        self.assertEqual(set(found), set(native))
        for job, dependency in native.items():
            self.assertIn(dependency, found[job], job)
        # TalariaKit links Apple frameworks (SwiftData, WidgetKit) that Linux lacks (TAL-399).
        action = (hosted.ROOT / ".github/actions/app-package-tests/action.yml").read_text()
        self.assertIn("swift test --package-path TalariaKit", action)
        self.assertIn("./.github/actions/app-package-tests", found[("app-tests.yml", "app-build")])

    def test_artifacts_expire_within_thirty_days(self):
        # Actions storage is bounded by retention, never by a paid quota.
        for name in hosted.workflows():
            for job_name, job in hosted.load(hosted.ROOT / ".github/workflows" / name)["jobs"].items():
                for step in job.get("steps", []):
                    if step.get("uses", "").startswith("actions/upload-artifact@"):
                        self.assertLessEqual(int(step["with"]["retention-days"]), 30, (name, job_name, step.get("name")))


if __name__ == "__main__":
    unittest.main()
