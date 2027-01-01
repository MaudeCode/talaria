#!/usr/bin/env python3
"""Exercise routing with synthetic paths and disposable Git history."""

from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
import importlib.util
from copy import deepcopy
import io
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
import zipfile
from unittest import mock

SCRIPT = Path(__file__).with_name("changed-components.py")
spec = importlib.util.spec_from_file_location("routing", SCRIPT)
routing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(routing)
spec = importlib.util.spec_from_file_location("web_browser_plan", SCRIPT.with_name("web_browser_plan.py"))
browser = importlib.util.module_from_spec(spec)
spec.loader.exec_module(browser)
# By name, as routing imports it: a module loaded from a spec outside sys.modules breaks its dataclasses on Python 3.14.
sys.path.insert(0, str(SCRIPT.parent))
import app_test_plan as app_plan  # noqa: E402
import ci_passes  # noqa: E402
MAX_SPECS = browser.MAX_SPECS
ALL = {"app", "app_checks", "app_macos_tooling", "web_server", "web_frontend", "web_e2e", "web_sidecar", "web_agent_image", "docker",
       "relay", "contracts", "contract_decode", "tooling"}
# The Linux probe of Web's responses and the Mac decode of their fixture. A Web path selects only the probe (TAL-3626).
CONTRACT_SUITES = {"contracts", "contract_decode"}
CONSUMERS = {"app", "web_server", "web_frontend", "web_e2e", "web_sidecar", "relay"} | CONTRACT_SUITES
FIXTURE_SUITES = {"web_server", "web_frontend", "web_e2e"} | CONTRACT_SUITES


class RoutingTests(unittest.TestCase):
    def test_path_classes(self):
        cases = [
            (["changelog.d/TAL-123.json"], set()),
            # A documentation image selects nothing; a shipped icon reaches every Web build.
            (["web/docs/pr-media/tal-346/after-desktop.png"], set()),
            (["web/icon.png"], {"web_server", "web_frontend", "web_e2e", "web_sidecar", "docker", "contracts"}),
            # The test that decodes Web's recorded responses always runs when it changes.
            (["app/TalariaTests/APIClientSessionListTests.swift"], {"app"} | CONTRACT_SUITES),
            (["app/TalariaKit/Tests/TalariaKitTests/APIClientSessionListTests.swift"], {"app"} | CONTRACT_SUITES),
            # TalariaKit's networking, models and resolved dependencies decode those responses (TAL-399).
            (["app/TalariaKit/Sources/TalariaKit/Networking/SSEClient.swift"], {"app"} | CONTRACT_SUITES),
            (["app/TalariaKit/Package.swift", "app/TalariaKit/Package.resolved"], {"app"} | CONTRACT_SUITES),
            (["app/TalariaKit/Sources/TalariaKit/Persistence/CacheStore.swift"], {"app"}),
            (["app/TalariaKit/Tests/TalariaKitTests/ChatDraftStoreTests.swift"], {"app"}),
            # The Docker plugin action sets up Compose/Buildx for the smoke, so it runs the smoke too.
            ([".github/actions/docker-plugins/action.yml"], {"docker", "tooling"}),
            # Every script is mapped; an unmapped one would select the full suite.
            (["scripts/check"], {"tooling"}),
            (["scripts/test-check-relay-local.py"], {"tooling"}),
            (["scripts/check-ui-rules.mjs"], {"app_checks", "web_frontend", "tooling"}),
            (["scripts/test-rules.json"], {"web_frontend", "tooling"}),
            (["app/ci/ui-rules.json"], {"app_checks", "tooling"}),
            (["app/ci/ui-rules.test.mjs"], {"app_checks", "tooling"}),
            (["app/ci/ui-rules-baseline.json"], {"app_checks", "tooling"}),
            (["web/packages/frontend/scripts/ui-rules.json"], {"web_frontend", "web_e2e"}),
            ([".githooks/pre-push", "scripts/install-git-hooks", "scripts/test-pre-push-hook.py"], {"tooling"}),
            # The phone test server and its test run in the tooling job (TAL-2621).
            (["scripts/phone-test-server", "scripts/test-phone-test-server.py"], {"tooling"}),
            # Its scenarios too (TAL-2622).
            (["scripts/phone-test-scenarios/example.json"], {"tooling"}),
            (["scripts/generate-brand-icons.py"], {"web_frontend", "web_e2e", "tooling"}),
            (["app/changelog.d/TAL-123.json"], set()),
            (["README.md", "docs/guide.md", "app/DEVELOPMENT.md", "web/docs/guide.md", "relay/README.md"], set()),
            (["web/packages/frontend/src/main.tsx", "web/static/dist/app.js", "changelog.d/TAL-123.json"], {"web_frontend", "web_e2e"}),
            (["web/packages/contracts/src/routes/settings.ts"], {"web_server", "web_frontend", "web_e2e", "contracts"}),
            (["web/packages/contracts/src/router.ts"], {"web_server", "web_frontend", "web_e2e", "web_sidecar", "contracts"}),
            (["web/packages/contracts/src/x.ts"], {"web_server", "web_frontend", "web_e2e", "web_sidecar", "contracts"}),
            (["web/packages/contracts/src/openapi.test.ts"], {"web_server"}),
            (["web/packages/contracts/src/sidecar/fixtures.test.ts"], {"web_server"}),
            (["web/packages/server/src/index.ts", "web/sidecar/talaria_sidecar/__main__.py"],
             {"web_server", "web_e2e", "web_sidecar", "contracts"}),
            # Server-only changes skip the sidecar matrix (TAL-1161); only the server files the suite loads select it.
            (["web/packages/server/src/sessions/service.ts"], {"web_server", "web_e2e", "contracts"}),
            (["web/packages/server/src/sidecar/client.ts"], {"web_server", "web_e2e", "web_sidecar", "contracts"}),
            (["web/packages/server/src/runtime.ts"], {"web_server", "web_e2e", "web_sidecar", "contracts"}),
            (["web/packages/server/src/app.ts"], {"web_server", "web_e2e", "web_sidecar", "contracts"}),
            (["web/packages/server/src/tools/updates.ts"], {"web_server", "web_e2e", "web_sidecar", "contracts"}),
            (["web/packages/server/src/test/fixtures/local-reset.json"],
             {"web_server", "web_e2e", "web_sidecar", "contracts"}),
            # Only the server's unit tests read most server fixtures; the Playwright suite reads the ones it names.
            (["web/packages/server/src/test/fixtures/gateway-owner-events.json"], {"web_server"}),
            (["web/packages/server/src/test/fixtures/compaction-carrier.json"], {"web_server", "web_e2e"}),
            # The test harness is test support: the contracts probe runs a binary that never imports it (TAL-2601).
            (["web/packages/server/src/test/harness.ts"], {"web_server", "web_e2e"}),
            (["web/packages/server/package.json"], {"web_server", "web_e2e", "web_sidecar", "docker", "contracts"}),
            (["web/packages/server/tsconfig.build.json"], {"web_server", "web_e2e", "web_sidecar", "docker", "contracts"}),
            (["web/sidecar/talaria_sidecar/x.py"], {"web_server", "web_e2e", "web_sidecar", "contracts"}),
            (["web/sidecar/talaria_sidecar/agent_services.py"], {"web_sidecar"}),
            (["web/sidecar/talaria_sidecar/methods/oauth.py"], {"web_sidecar"}),
            (["web/sidecar/talaria_sidecar/methods/plugin_catalog.py"], {"web_sidecar"}),
            (["web/sidecar/talaria_sidecar/methods/config.py"], {"web_server", "web_sidecar"}),
            (["web/sidecar/talaria_sidecar/methods/providers.py"], {"web_server", "web_sidecar"}),
            (["web/sidecar/talaria_sidecar/runtime.py"], {"web_server", "web_sidecar"}),
            (["web/sidecar/talaria_sidecar/methods/commands.py"], {"web_server", "web_sidecar"}),
            (["web/sidecar/tests/test_x.py"], {"web_sidecar"}),
            # Server tests read the sidecar fixtures, and the server job checks schemas.json against the contracts.
            (["web/sidecar/tests/fixtures/schemas.json"], {"web_server", "web_sidecar"}),
            (["web/sidecar/tests/fixtures/usage_account_available.json"], {"web_server", "web_sidecar"}),
            # Only sidecar tests run the peer scripts beside those fixtures.
            (["web/sidecar/tests/fixtures/gateway_session_peer.py"], {"web_sidecar"}),
            (["web/packages/frontend/package.json"], {"web_frontend", "web_e2e"}),
            (["web/.oxlintrc.json"], {"web_server", "web_frontend", "web_e2e"}),
            (["web/static/brand/favicon.ico"], {"web_frontend", "web_e2e", "web_server"}),
            (["web/sidecar/scripts/suite_runner.py", "web/sidecar/scripts/test.sh",
              "web/sidecar/scripts/agent_importer_contract.py"], {"web_sidecar", "tooling"}),
            (["web/scripts/lib/agent_python.py"], {"docker", "web_server", "web_sidecar", "tooling"}),
            (["web/sidecar/tests/test_runtime.py", "web/sidecar/scripts/replay_sidecar.py"],
             {"web_server", "web_e2e", "web_sidecar", "contracts"}),
            (["web/sidecar/agent_dependency.json"], {"web_server", "web_sidecar", "docker", "web_agent_image"}),
            (["web/sidecar/talaria_sidecar/rpc.py"], {"web_server", "web_e2e", "web_sidecar", "contracts"}),
            (["web/packages/server/src/api/auth.ts"], {"web_server", "web_e2e", "contracts"}),
            # Server unit tests are excluded from the built server the Playwright and contracts jobs drive.
            (["web/packages/server/vitest.config.ts"], {"web_server"}),
            (["web/scripts/vitest-projects.ts"], {"web_server", "web_frontend"}),
            (["web/packages/server/src/port/auth.port.test.ts"], {"web_server"}),
            (["web/packages/server/src/sessions/workers.test.ts", "changelog.d/TAL-975.json"], {"web_server"}),
            # A server unit test under src/sidecar/ is still only a server test (TAL-2453).
            (["web/packages/server/src/sidecar/client.test.ts"], {"web_server"}),
            (["web/package-lock.json"], {"web_server", "web_frontend", "web_e2e", "web_sidecar", "docker", "contracts"}),
            # The image compiles the contracts and server workspaces for both release platforms (TAL-2345).
            (["web/packages/contracts/package.json"], {"web_server", "web_frontend", "web_e2e", "web_sidecar", "docker", "contracts"}),
            (["web/packages/contracts/tsconfig.build.json"], {"web_server", "web_frontend", "web_e2e", "web_sidecar", "docker", "contracts"}),
            (["web/skills/runtime/SKILL.md"], {"web_server", "web_frontend", "web_e2e", "web_sidecar", "docker", "contracts"}),
            (["web/packages/frontend/src/guide.md"], {"web_frontend", "web_e2e"}),
            (["web/docker-compose.yml"], {"docker"}),
            (["web/docker-compose.agent-home.yml"], {"docker"}),
            (["web/scripts/lib/health_probe.sh"], {"docker", "web_server"}),
            # The tooling job checks the release images' digest pins (TAL-2215).
            (["web/Dockerfile"], {"docker", "web_server", "tooling"}),
            (["web/docker_init.bash"], {"docker", "web_server", "tooling"}),
            (["web/.env.example"], {"web_server"}),
            (["app/Talaria/Features/Chat/ChatView.swift"], {"app", "app_checks"}),
            (["app/Talaria/Resources/Guide.md"], {"app"}),
            (["app/Talaria/Resources/Localizable.xcstrings"], {"app", "app_checks"}),
            (["app/Talaria/Resources/Nested/InfoPlist.xcstrings"], {"app", "app_checks"}),
            (["app/Talaria/Networking/APIClient.swift"], {"app"} | CONTRACT_SUITES),
            # The Web server's provider icon test reads the App's icon registry and SVGs (TAL-1858).
            (["app/Talaria/Models/ProviderIconRegistry.swift"], {"app", "web_server"} | CONTRACT_SUITES),
            (["app/Talaria/Resources/ProviderIcons.xcassets/ProviderIconOpenAI.imageset/icon.svg"], {"app", "web_server"}),
            (["app/ci/release_notes.py"], {"app_checks", "tooling"}),
            (["app/ci/check-string-catalogs"], {"app_checks", "tooling"}),
            (["app/ci/check_string_catalogs_test.py"], {"app_checks", "tooling"}),
            (["app/scripts/benchmark-display-phases"], {"app_checks", "tooling"}),
            (["app/scripts/test-benchmark-display-phases"], {"app_checks", "tooling"}),
            *[([f"app/scripts/{script}"], {"app_macos_tooling", "tooling"}) for script in (
                "test-ios", "test-test-ios", "ios-simulator-pool", "test-ios-simulator-pool", "ios-simulator-doctor",
                "test-ios-simulator-doctor", "select-ios-simulator", "setup-ios-test-pool", "xctest-launch", "load-env")],
            (["app/scripts/prepare-ui-simulator", "app/scripts/ready-simulator-documents",
              "app/scripts/ready-simulator-notifications", "app/scripts/seed-simulator-photo"], {"app", "tooling"}),
            (["app/scripts/test-prepare-ui-simulator"], {"tooling"}),
            (["app/scripts/validate-upstream-contract"], {"contracts", "tooling"}),
            (["relay/convex/cleanup.ts", "relay/tests/crypto.test.ts"], {"relay"}),
            (["relay/convex/http.ts"], {"relay"}),
            (["relay/convex/completions.ts"], {"relay"}),
            (["relay/convex/subscriptions.ts"], {"relay"}),
            (["relay/convex/new-response.ts"], {"relay"}),
            (["relay/package.json", "relay/pnpm-lock.yaml"], {"relay"}),
            (["relay/convex/releaseInfo.json"], CONSUMERS),
            (["contracts/versions.json"], CONSUMERS),
            # Every route change regenerates the OpenAPI document, and no App file reads it, so neither starts a Mac. A
            # route that alters a recorded response also changes the fixture, which does (TAL-3646).
            (["contracts/web-api.openapi.json"], {"web_server", "contracts"}),
            (["contracts/web-api.openapi.json", "web/packages/contracts/src/routes/settings.ts"],
             {"web_server", "web_frontend", "web_e2e", "contracts"}),
            (["contracts/web-api.openapi.json", "contracts/fixtures/live-responses.json"], {"web_server"} | CONTRACT_SUITES),
            # The probe writes Web's recorded responses and only TalariaKit decodes them (TAL-3626).
            (["contracts/fixtures/live-responses.json"], CONTRACT_SUITES),
            (["contracts/fixtures/web-session.json"], FIXTURE_SUITES | {"app"}),
            (["contracts/fixtures/delegation-status.json"], FIXTURE_SUITES | {"app"}),
            (["contracts/fixtures/delivered-html-media.json"], FIXTURE_SUITES | {"app"}),
            (["contracts/fixtures/mcp-events.json"], FIXTURE_SUITES | {"web_sidecar"}),
            (["contracts/fixtures/plan-allowance.json"], FIXTURE_SUITES | {"web_sidecar"}),
            (["contracts/fixtures/vault-prompts.json"], FIXTURE_SUITES | {"app"}),
            (["contracts/fixtures/feedback-report.json"], FIXTURE_SUITES | {"relay"}),
            (["contracts/fixtures/feedback-report-agent.json"], FIXTURE_SUITES | {"relay"}),
            (["contracts/fixtures/notification-alerts.json"], {"web_server", "relay"}),
            (["contracts/fixtures/relay-pairing.json"], {"relay"} | CONTRACT_SUITES),
            (["contracts/fixtures/relay-waiting-badge-push.json"], {"relay"}),
            (["contracts/fixtures/relay-waiting-badge-snapshot.json"], {"relay"} | CONTRACT_SUITES),
            (["contracts/fixtures/relay-approval-alert.json"], {"relay", "web_server"} | CONTRACT_SUITES),
            # Relay never reads the What's New schema (TAL-2174).
            (["contracts/whats-new.schema.json"], CONSUMERS - {"relay"} | {"tooling"}),
            # Relay and the App's hosted tests never read the What's New fixture (TAL-1981).
            (["contracts/fixtures/whats-new.json"], FIXTURE_SUITES | {"tooling"}),
            (["web/contract_versions.json"], CONSUMERS),
            (["web/packages/frontend/src/main.tsx", "relay/tests/crypto.test.ts"], {"web_frontend", "web_e2e", "relay"}),
            (["scripts/check-web-server"], {"web_server", "tooling"}),
            (["scripts/check-web-browser"], {"web_e2e", "tooling"}),
            # The browser plan and the Playwright job's steps change what the e2e jobs run (TAL-2391).
            (["scripts/web_browser_plan.py"], {"web_e2e", "tooling"}),
            ([".github/actions/web-browser/action.yml"], {"web_e2e", "tooling"}),
            ([".github/actions/web-toolchain/action.yml"], {"web_server", "web_frontend", "web_e2e", "web_sidecar", "tooling"}),
            ([".github/actions/release-node/action.yml"], {"relay", "tooling"}),
            (["scripts/check-docker.py"], {"docker", "tooling"}),
            (["scripts/stamp-release.py", "scripts/test-stamp-release.py"], {"tooling"}),
            (["scripts/check-agent-compatibility.py"], {"web_sidecar", "tooling", "web_agent_image"}),
            (["releases/agent_probe.py"], {"web_server", "web_sidecar", "docker", "tooling"}),
            (["scripts/check-release-agent.py"], {"web_sidecar", "tooling"}),
            (["scripts/test-check-agent-compatibility.py"], {"tooling"}),
            # Hosted browser tests replay the sidecar. Only the real Agent gates read the shim ledger.
            (["web/sidecar/agent_support.json"], {"web_server", "web_sidecar", "web_agent_image"}),
            (["web/sidecar/agent_shims.json"], {"web_sidecar"}),
            (["releases/publish.py"], {"tooling"}),
            ([".github/workflows/release-set.yml"], {"tooling"}),
            ([".github/workflows/nightly.yml", "releases/README.md", "changelog.d/TAL-1615.json"], {"tooling"}),
            ([".github/workflows/unknown.yml"], ALL),
            ([".github/workflows/web-experimental.yml"], {"tooling"}),
            ([".agy/config.json", ".codex/environments/environment.toml",
              ".xcodebuildmcp/config.yaml", ".gitleaksignore"], {"tooling"}),
            ([".github/workflows/web-verify.yml"], {"web_server", "web_frontend", "web_e2e", "web_sidecar", "tooling"}),
            ([".github/workflows/relay-verify.yml"], {"relay", "tooling"}),
            ([".github/workflows/ci.yml"], {"app", "app_checks", "app_macos_tooling", "web_sidecar", "tooling"} | CONTRACT_SUITES),
            ([".github/workflows/app-main-ci.yml"], {"app", "contract_decode", "tooling"}),
            ([".github/workflows/app-tests.yml"], {"app", "contract_decode", "tooling"}),
            ([".github/actions/setup-xcode/action.yml"], {"app", "tooling"}),
            ([".github/actions/setup-bash/install"], {"app", "app_macos_tooling", "tooling"}),
            ([".github/actions/setup-bash/action.yml"], {"app", "app_macos_tooling", "tooling"}),
            ([".github/actions/app-package-tests/action.yml"], {"app", "contract_decode", "tooling"}),
            (["app/ci/build-for-testing", "app/ci/check-swift-warnings", "app/ci/wait-for-job", "app/ci/gh-api-poll"], {"app", "tooling"}),
            (["app/ci/delete-other-runtimes"], {"app", "tooling"}),
            (["app/ci/package-coverage"], {"app", "tooling"}),
            (["app/ci/wait_for_job_test.sh"], {"tooling"}),
            (["scripts/check-hosted-runners.py", "scripts/test-check-hosted-runners.py"], {"tooling"}),
            (["scripts/check-ephemeral-defaults.py", "scripts/test-check-ephemeral-defaults.py"], {"tooling"}),
            (["scripts/changed-components.py"], {"tooling"}),
            (["app/project.yml"], {"app"}),
            (["app/scripts/generate-project"], {"app", "tooling"}),
            (["scripts/new-unknown-tool.py"], ALL),
            (["new-component/runtime.rs"], ALL),
            (["changelog.d/README.md", "changelog.d/malformed.json"], set()),
            ([], ALL),
            (["../web/packages/frontend/main.tsx"], ALL),
            ([None], ALL),
            (["web/packages/frontend/file\napp=false\n.tsx"], {"web_frontend", "web_e2e"}),
        ]
        for paths, expected in cases:
            with self.subTest(paths=paths):
                self.assertEqual(routing.affected(paths), expected)

    def test_fixture_readers_are_routed(self):
        root = SCRIPT.resolve().parent.parent
        tracked = subprocess.check_output(["git", "ls-files", "-z"], cwd=root).decode().split("\0")
        # The App's hosted tests compile every App-project Swift file outside the package, plus the TalariaKit test
        # files the Xcode project adds to them; the package's own tests run in the contract_decode job.
        hosted = app_plan.hosted_sources((root / app_plan.PROJECT).read_text(), tracked)
        readers = {
            "web_sidecar": [path for path in tracked if path.startswith("web/sidecar/") and path.endswith(".py")],
            "app": [path for path in tracked if path.startswith("app/") and not path.startswith("app/TalariaKit/")
                    and path.endswith(".swift")]
                   + sorted(path for path in hosted if path.startswith("app/TalariaKit/")),
            "relay": [path for path in tracked if path.startswith("relay/") and path.endswith(".ts")],
        }
        for suite, paths in readers.items():
            read = set()
            for path in paths:
                text = (root / path).read_text()
                read.update(name for name, _ in app_plan.fixture_references(text))
            with self.subTest(suite=suite):
                self.assertEqual(read, routing.FIXTURE_READERS[suite])

    def test_server_fixture_readers_are_routed(self):
        root = SCRIPT.resolve().parent.parent
        e2e = subprocess.check_output(["git", "ls-files", "-z", "web/packages/frontend/e2e"], cwd=root).decode().split("\0")
        read = {name for path in e2e if path for name in re.findall(r"server/src/test/fixtures/([\w.-]+\.json)", (root / path).read_text())}
        self.assertEqual(read, routing.E2E_SERVER_FIXTURES)

    def test_server_binaries_skip_test_support(self):
        src = SCRIPT.resolve().parent.parent / "web/packages/server/src"
        seen, queue = set(), sorted((src / "bin").glob("talaria-web*.ts"))
        queue = [path for path in queue if not path.name.endswith(".test.ts")]
        while queue:
            path = queue.pop()
            if path in seen:
                continue
            seen.add(path)
            for spec in re.findall(r"""\b(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]""", path.read_text()):
                target = (path.parent / spec).resolve()
                queue += [c for c in (target.with_suffix(".ts"), target.with_suffix(".tsx"), target / "index.ts") if c.is_file()][:1]
        self.assertIn(src / "runtime.ts", seen)
        self.assertEqual({str(path.relative_to(src)) for path in seen if path.is_relative_to(src / "test")}, set())

    def test_tracked_paths_have_explicit_routes(self):
        root = SCRIPT.resolve().parent.parent
        paths = subprocess.check_output(["git", "ls-files", "-z"], cwd=root).decode().split("\0")
        full_suite = set()
        for path in filter(None, paths):
            selected = routing.path_suites(path)
            self.assertLessEqual(selected, ALL, path)
            if selected == ALL:
                full_suite.add(path)
        # These checkout controls affect every component. New unknown paths must be reviewed and classified.
        self.assertEqual(full_suite, {".gitattributes", ".gitignore"})

    def test_experimental_publishes_every_web_artifact_input(self):
        """TAL-1986: release fragments and the What's New stamp change the packed artifact without selecting a web_*
        suite, so Experimental publishes for them while a changelog-only PR still skips the Web tests."""
        with tempfile.TemporaryDirectory(prefix="talaria-web-artifact-") as temporary:
            root = Path(temporary)
            env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}

            def git(*args):
                return subprocess.check_output(["git", "-c", "user.name=Synthetic", "-c", "user.email=test@example.invalid",
                    "-c", "commit.gpgsign=false", *args], cwd=root, env=env, text=True, stderr=subprocess.PIPE).strip()

            def commit(files):
                for name, text in files.items():
                    (root / name).parent.mkdir(parents=True, exist_ok=True)
                    if text is None:
                        git("rm", "-q", name)
                    else:
                        (root / name).write_text(text)
                git("add", ".")
                git("commit", "--allow-empty", "-m", "synthetic")
                return git("rev-parse", "HEAD")

            def publishes(base, head):
                result = subprocess.run([os.sys.executable, str(SCRIPT), "--web-artifact", f"--base={base}", f"--head={head}"],
                                        cwd=root, env=env, text=True, capture_output=True)
                self.assertIn(result.stdout, ("web_artifact=true\n", "web_artifact=false\n"), result.stderr)
                return result.stdout == "web_artifact=true\n"

            def fragment(*components):
                return '{"entries": [{"category": "Added", "summary": "x", "highlight": false%s}]}' % (
                    f', "components": {list(components)!r}'.replace("'", '"') if components else "")

            git("init", "-q", "-b", "main")
            base = commit({"README.md": "base\n"})
            cases = [
                ({"changelog.d/TAL-1.json": fragment("web")}, True),
                ({"app/changelog.d/TAL-2.json": fragment("app", "web")}, True),
                ({"changelog.d/TAL-3.json": fragment("app", "relay")}, False),
                ({"changelog.d/TAL-4.json": fragment()}, False),  # Entries default to the App.
                ({"changelog.d/TAL-5.json": '{"skip": "CI only"}'}, False),
                ({"changelog.d/TAL-6.json": "not json"}, True),
                ({"changelog.d/TAL-1.json": None}, True),  # Removing web rows changes the artifact too.
                ({"changelog.d/TAL-2.json": fragment("web"), "app/changelog.d/TAL-2.json": None}, True),
                ({"scripts/stamp-release.py": "stamp\n"}, True),
                ({"app/ci/release_notes.py": "notes\n"}, True),
                ({"contracts/whats-new.schema.json": "{}\n"}, True),
                ({"web/packages/frontend/main.tsx": "ui\n"}, True),
                ({"relay/convex/x.ts": "relay\n", "docs/guide.md": "docs\n"}, False),
            ]
            for files, expected in cases:
                before = git("rev-parse", "HEAD")
                after = commit(files)
                with self.subTest(files=files):
                    self.assertEqual(publishes(before, after), expected)
                    paths = list(files)
                    if not any(path.startswith(("web/", "contracts/")) for path in paths):
                        self.assertFalse(routing.affected(paths) & {"web_server", "web_frontend", "web_e2e", "web_sidecar"})
            # The range since the published revision carries an earlier Web change that a red CI run never shipped.
            self.assertTrue(publishes(base, after))
            self.assertFalse(publishes(after, after))
            self.assertTrue(publishes("", after))
            self.assertTrue(publishes("0" * 40, after))

    def test_gate_rejects_missing_or_skipped_required_checks(self):
        job_suites = {"app": {"app", "contract_decode"}, "app-checks": {"app_checks"},
                      "app-macos-tooling": {"app_macos_tooling"},
                      "web": {"web_server", "web_frontend", "web_e2e", "web_sidecar"}, "web-docker": {"docker"},
                      "web-agent-image": {"web_agent_image"},
                      "relay": {"relay"}, "contracts": {"contracts"}}
        for mask in range(1 << len(ALL)):
            selected = {suite for index, suite in enumerate(sorted(ALL)) if mask & (1 << index)}
            needs = {"changes": {"result": "success", "outputs": {key: str(key in selected).lower() for key in ALL}},
                     "tooling": {"result": "success"}}
            needs.update({job: {"result": "success" if suites & selected else "skipped"} for job, suites in job_suites.items()})
            routing.check_results(needs)
            web = ("changes", "tooling", *routing.WEB_ARTIFACT_JOBS)
            # Experimental Web waits on its own jobs only: App jobs and Relay may fail or be absent.
            routing.check_results({job: needs[job] for job in web}, routing.WEB_ARTIFACT_JOBS)
            for job in needs:
                for result in ("failure", "cancelled"):
                    broken = deepcopy(needs)
                    broken[job]["result"] = result
                    with self.subTest(selected=selected, failed_job=job, result=result), self.assertRaises(ValueError):
                        routing.check_results(broken)
                    with self.subTest(selected=selected, failed_job=job, result=result, jobs="web"):
                        if job in web:
                            with self.assertRaises(ValueError):
                                routing.check_results(broken, routing.WEB_ARTIFACT_JOBS)
                        else:
                            routing.check_results(broken, routing.WEB_ARTIFACT_JOBS)
            for job, suites in job_suites.items():
                if suites & selected:
                    broken = deepcopy(needs)
                    broken[job]["result"] = "skipped"
                    with self.assertRaises(ValueError):
                        routing.check_results(broken)
                    if job in routing.WEB_ARTIFACT_JOBS:
                        with self.assertRaises(ValueError):
                            routing.check_results(broken, routing.WEB_ARTIFACT_JOBS)
        # CI's Experimental Web job hands the called workflow exactly the results this set checks; a job missing from its
        # needs would make every check an error, never a pass.
        ci = (SCRIPT.parents[1] / ".github/workflows/ci.yml").read_text()
        parts = routing.workflow_parts(ci)
        gate_needs = re.search(r"needs: \[(.*)\]", parts[("job", "gate")])
        self.assertEqual(set(gate_needs[1].split(", ")), {"changes", "tooling", *job_suites})
        needs_line = re.search(r"needs: \[(.*)\]", parts[("job", "experimental")])
        self.assertEqual(set(needs_line[1].split(", ")), {"changes", "tooling", *routing.WEB_ARTIFACT_JOBS})
        # The called workflow checks them against the range since the published revision, once it knows that revision
        # (TAL-3161): without --base the run's own range would decide.
        publish = (SCRIPT.parents[1] / ".github/workflows/web-experimental.yml").read_text()
        resolved = publish.index('base=$("$RELEASE_PYTHON" releases/experimental.py base')
        resolved = publish.index('verified=$("$RELEASE_PYTHON" releases/experimental.py base', resolved)
        checked = publish.index('changed-components.py --check-results=web --base="$verified" --head="$HEAD_SHA"')
        self.assertLess(resolved, checked)
        # The publish step skips on status 3, the checks' verdict, and fails on any other status, the checker's own error.
        failed = deepcopy(needs)
        failed["web"]["result"] = "failure"
        for ci_needs, status in ((needs, 0), (failed, routing.CHECKS_FAILED), ({"changes": needs["changes"]}, 1)):
            with self.subTest(status=status):
                run = subprocess.run([sys.executable, SCRIPT, "--check-results=web"], capture_output=True,
                                     env={**os.environ, "CI_NEEDS": json.dumps(ci_needs)})
                self.assertEqual(run.returncode, status, run.stderr)
        # Missing classifier outputs must require the full set, never silently skip.
        needs["changes"]["outputs"] = {}
        needs["app"]["result"] = "skipped"
        with self.assertRaises(ValueError):
            routing.check_results(needs)
        del needs["app"]
        with self.assertRaises(KeyError):
            routing.check_results(needs)



# The hosted tests' folder, built whole as Xcode's buildable folders are, and the files outside it the target adds.
PROJECT = """// !$*UTF8*$!
{
	objects = {
		FOLDER /* TalariaTests */ = {isa = PBXFileSystemSynchronizedRootGroup; path = TalariaTests; sourceTree = "<group>"; };
%(objects)s
		PHASE /* Sources */ = {
			isa = PBXSourcesBuildPhase;
			files = (
%(files)s
			);
		};
		TARGET /* TalariaTests */ = {
			isa = PBXNativeTarget;
			buildPhases = (
				PHASE /* Sources */,
			);
			fileSystemSynchronizedGroups = (
				FOLDER /* TalariaTests */,
			);
			name = TalariaTests;
		};
	};
}
"""
SHARED_FIXTURE = "TalariaKit/Tests/TalariaKitTests/Support/SharedFixture.swift"
SOURCES = {
    "app/TalariaKit/Tests/TalariaKitTests/LeafTests.swift": """import XCTest

final class LeafTests: XCTestCase {
    private var value = 1

    override func setUp() {
        value = 2
    }

    func testOne() {
        XCTAssertEqual(value, 2)
    }

    func testTwo() {
        XCTAssertEqual(value + 1, 3)
    }
}
""",
    "app/TalariaKit/Tests/TalariaKitTests/BaseCase.swift": """import XCTest

class BaseCase: XCTestCase {
    override func setUp() {
        super.setUp()
    }
}

final class DerivedTests: BaseCase {
    func testDerived() {}
}
""",
    "app/TalariaKit/Tests/TalariaKitTests/Support/SharedFixture.swift": """enum SharedFixture {
    static func make() -> Int {
        1
    }

    static func unused() -> Int {
        2
    }
}
""",
    "app/TalariaKit/Tests/TalariaKitTests/UsesFixtureTests.swift": """import XCTest

final class UsesFixtureTests: XCTestCase {
    func testMakes() {
        XCTAssertEqual(SharedFixture.make(), 1)
    }

    func testIndependent() {
        let table = \"\"\"
            | a |
            \"\"\"
        XCTAssertFalse(table.isEmpty)
    }
}
""",
    "app/TalariaKit/Tests/TalariaKitTests/MathTests.swift": """import XCTest

final class MathTests: XCTestCase {
    func testFormats() {
        XCTAssertEqual(Formatter().format(), "x")
    }
}
""",
    "app/TalariaTests/Hosted.swift": """enum Hosted {
    static func titleMenu() -> Int {
        1
    }

    static func other() -> Int {
        2
    }
}

extension Hosted {
    static func viaMenu() -> Int {
        titleMenu() + 1
    }
}
""",
    "app/TalariaTests/AlphaHostedTests.swift": """import XCTest

final class AlphaHostedTests: XCTestCase {
    func testUsesMenu() {
        XCTAssertEqual(Hosted.titleMenu(), 1)
    }

    func testPlain() {
        XCTAssertEqual(Hosted.other(), 2)
    }

    func testFixture() {
        XCTAssertEqual(SharedFixture.make(), 1)
    }
}
""",
    "app/TalariaTests/BetaHostedTests.swift": """import XCTest

final class BetaHostedTests: XCTestCase {
    func testThroughHelper() {
        XCTAssertEqual(Hosted.viaMenu(), 2)
    }
}
""",
    # XCTest calls it through the bundle's principal class; no test names it.
    "app/TalariaTests/Observer.swift": """import XCTest

final class Observer: NSObject, XCTestObservation {
    func testBundleWillStart(_ testBundle: Bundle) {
        _ = 1
    }
}
""",
    "app/TalariaTests/MathTests.swift": """import XCTest

final class MathTests: XCTestCase {
    func testRenders() {
        XCTAssertEqual(Formatter().format(), "x")
    }
}
""",
    "app/TalariaKit/Sources/TalariaKit/Formatter.swift": """public struct Formatter {
    public init() {}

    public func format() -> String {
        "x"
    }
}
""",
    "app/TalariaKit/Sources/TalariaKit/Consumer.swift": """struct Consumer {
    let text = Formatter().format()
}
""",
    "app/TalariaKit/Sources/TalariaKit/Unmapped.swift": "struct Unmapped {}\n",
    "app/TalariaKit/Sources/TalariaKit/Internal.swift": "struct Internal {\n    let value = 1\n}\n",
    "app/Talaria/View.swift": "struct View {}\nlet shown = Unmapped.self\n",
    "app/ci/test-ownership.json": json.dumps({"version": 1, "readers": {}, "rules": [{
        "name": "formatter", "paths": ["app/TalariaKit/Sources/TalariaKit/Formatter.swift"],
        "consumers": ["app/TalariaKit/Sources/TalariaKit/Consumer.swift"],
        "tests": ["TalariaKitTests/MathTests", "TalariaTests/MathTests"], "review": "synthetic"}]}),
    "README.md": "Synthetic.\n",
}


CONTRACT_PROOF = ["TalariaKitTests/APIClientSessionListTests/testLiveUpstreamContractResponsesDecodeWhenSupplied",
                  "TalariaKitTests/ContractFixtureDecodeTests", "TalariaKitTests/SharedContractTests"]


# What `git cat-file commit` prints for the merge commit a pull request's run tests.
RAW_MERGE = f"tree {'a' * 40}\nparent {'b' * 40}\nparent {'c' * 40}\n\nmerge"


def passed_archive(receipt):
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        archive.writestr("passed.json", receipt if isinstance(receipt, str) else json.dumps(receipt))
    return data.getvalue()


def pass_routes(head, run=42):
    """GitHub's answers for a pull request head whose CI run passed and left a receipt."""
    return {
        f"artifacts?name=ci-passed-{head}": {"artifacts": [{"id": run, "name": f"ci-passed-{head}", "expired": False,
            "workflow_run": {"id": run, "repository_id": 9, "head_repository_id": 9}}]},
        f"runs/{run}": {"id": run, "run_attempt": 1, "event": "pull_request", "path": ".github/workflows/ci.yml",
                        "status": "completed", "conclusion": "success", "head_branch": "topic", "head_sha": head,
                        "repository": {"id": 9}, "head_repository": {"id": 9}}}


class GitRepository(unittest.TestCase):
    """A disposable repository with real history."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="talaria-ci-routing-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        self.git("init", "-b", "main")

    def git(self, *args):
        return subprocess.check_output(["git", "-c", "user.name=Synthetic", "-c", "user.email=test@example.invalid",
            "-c", "commit.gpgsign=false", *args], cwd=self.root, env=self.env, text=True, stderr=subprocess.PIPE).strip()

    def write(self, path, text):
        (self.root / path).parent.mkdir(parents=True, exist_ok=True)
        (self.root / path).write_text(text)

    def commit(self, name):
        self.git("add", ".")
        self.git("commit", "-m", name)
        return self.git("rev-parse", "HEAD")

    def open_pull(self, number, files):
        """A pull request from main's tip: its head and the merge commit its CI run tested, as `git cat-file` prints it."""
        base = self.git("rev-parse", "main")
        self.git("checkout", "-q", "--detach", base)
        for path, text in files.items():
            self.write(path, text)
        head = self.commit(f"pull {number}")
        self.git("update-ref", f"refs/pull/{number}/head", head)
        self.git("checkout", "-q", "main")
        merged = self.git("commit-tree", "-p", base, "-p", head, "-m", "merge", self.git("merge-tree", "--write-tree", base, head))
        return head, self.git("cat-file", "commit", merged)

    def squash(self, number):
        head = f"refs/pull/{number}/head"
        self.git("merge", "--squash", head)
        return self.commit(f"fix: pull {number} (#{number})")


class PassTests(GitRepository):
    """A main push's reuse over real merges. GitHub's Actions API is the only fake."""

    SERVER, OTHER_SERVER = "web/packages/server/src/a.ts", "web/packages/server/src/b.ts"
    FRONTEND, RELAY = "web/packages/frontend/src/a.ts", "relay/src/a.ts"

    def setUp(self):
        super().setUp()
        self.git("remote", "add", "origin", str(self.root))
        self.write("README.md", "start")
        self.base = self.commit("last tested main")
        self.routes, self.archives = {}, {}
        for patch in (mock.patch.dict(os.environ, {**self.env, "GITHUB_REPOSITORY_ID": "9",
                                                   "GITHUB_REPOSITORY": "MaudeCode/talaria"}),
                      mock.patch.object(ci_passes, "api", self.api)):
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.root)

    def api(self, path):
        if path in self.archives:
            return self.archives[path]
        if path.startswith("artifacts?") and path not in self.routes:
            return b'{"artifacts": []}'
        if path not in self.routes:
            raise subprocess.CalledProcessError(1, "gh api")
        return json.dumps(self.routes[path]).encode()

    def passes(self, number, files, suites=None, lanes=None, unrun="[]", **changes):
        """Open a pull request whose CI passed the suites its diff reaches, and return its receipt."""
        head, commit = self.open_pull(number, files)
        suites = suites or routing.reached(self.git("rev-parse", "main"), head)
        outputs = {suite: str(suite in suites).lower() for suite in ALL}
        outputs["web_agent_image_base"] = self.base
        plan = app_plan.full_plan("passed")
        plan["lanes"].update(lanes or {})
        outputs.update(app_plan=json.dumps(plan), app_package=plan["lanes"][app_plan.PACKAGE]["mode"],
                       app_hosted=plan["lanes"][app_plan.HOSTED]["mode"])
        with mock.patch.dict(os.environ, GITHUB_RUN_ID=str(number), GITHUB_RUN_ATTEMPT="1"):
            receipt = {**ci_passes.record(outputs, ALL, commit, unrun), **changes}
        self.routes.update(pass_routes(head, number))
        self.archives[f"artifacts/{number}/zip"] = passed_archive(receipt)
        return receipt

    def push(self, selected=None, lanes=None, image_base=None):
        """What a push of main reuses, the lanes it still runs and its summary rows."""
        head = self.git("rev-parse", "main")
        plan = app_plan.full_plan("main")["lanes"]
        plan.update(deepcopy(lanes or {}))
        selected = selected or routing.reached(self.base, head)
        checks = routing.selected_checks(selected, *(plan[target]["mode"] for target in app_plan.TARGETS))
        summary = io.StringIO()
        with redirect_stderr(summary):
            reused = ci_passes.reuse(checks, plan, image_base or self.base, ALL, head, routing.reached)
        rows = {cells[1]: tuple(cells[2:4]) for line in summary.getvalue().splitlines()
                if len(cells := re.split(r" ?\| ?", line)) == 5 and cells[2] in ("run", "reused")}
        self.assertEqual({check for check, row in rows.items() if row[0] == "reused"}, reused)
        self.assertEqual({check for check, row in rows.items() if row[0] == "run"}, checks - reused)
        return reused, plan, rows

    def test_a_merge_in_between_reruns_only_the_suites_it_reaches(self):
        toolchain, router = ".github/actions/web-toolchain/action.yml", "scripts/changed-components.py"
        workflow = ".github/workflows/web-verify.yml"
        job = "jobs:\n  server:\n    runs-on: old\n  frontend-unit:\n    runs-on: old\n"
        self.write(workflow, job)
        self.base = self.commit("last tested main")
        mine = {self.SERVER: "mine", self.FRONTEND: "mine", "scripts/check": "mine"}
        selected = {"web_server", "web_frontend", "web_e2e", "contracts", "tooling"}
        for number, (label, between, rerun) in enumerate((
            ("nothing", {}, set()),
            ("docs", {"docs/guide.md": "text"}, set()),
            ("Relay", {self.RELAY: "other"}, set()),
            ("Web server", {self.OTHER_SERVER: "other"}, {"web_server", "web_e2e", "contracts"}),
            ("the router", {router: "other"}, {"tooling"}),
            ("one job of a workflow", {workflow: job.replace("old", "new", 1)}, {"web_server", "tooling"}),
            ("a shared action", {toolchain: "other"}, {"web_server", "web_frontend", "web_e2e", "tooling"}),
        ), start=1):
            with self.subTest(label):
                self.git("reset", "-q", "--hard", self.base)
                self.passes(number * 10, mine)
                if between:
                    self.open_pull(number * 10 + 1, between)
                    self.squash(number * 10 + 1)
                self.squash(number * 10)
                reused, _, rows = self.push(selected)
                self.assertEqual(reused, selected - rerun)
                for check in rerun:
                    self.assertIn(f"#{number * 10} inputs changed", rows[check][1])
                self.assertIn(f"actions/runs/{number * 10})", rows["web_frontend" if label != "a shared action" else "contracts"][1])

    def test_each_suite_takes_the_newest_receipt_that_proves_it(self):
        self.passes(1, {self.SERVER: "one"})
        self.passes(2, {self.RELAY: "two"})
        for number in (1, 2):
            self.squash(number)
        reused, _, rows = self.push()
        self.assertEqual(reused, {"web_server", "web_e2e", "contracts", "relay"})
        self.assertIn("of #1", rows["web_server"][1])
        self.assertIn("of #2", rows["relay"][1])
        self.assertEqual(self.push({"docker"})[2]["docker"], ("run", "no receipt: no merged pull request ran it"))

    def test_an_unproven_receipt_runs_every_check_and_says_why(self):
        good = self.passes(1, {self.SERVER: "mine", "app/Talaria/View.swift": "mine"})
        self.passes(2, {self.RELAY: "other"}, suites={"relay"})
        for number in (2, 1):
            self.squash(number)
        selected = {"app", "web_server"}
        self.assertEqual(self.push(selected)[0], {"app", "app_package", "app_hosted", "web_server"})
        artifacts, run = (next(route for route in self.routes if route.startswith(prefix) and self.routes[route] in
                               pass_routes(good["head"], 1).values()) for prefix in ("artifacts?", "runs/"))
        fork = {"workflow_run": {"id": 1, "repository_id": 9, "head_repository_id": 8}}
        for label, reason, changes in (
            ("no artifact", "no receipt", {artifacts: {"artifacts": []}}),
            ("fork", "no receipt", {run: {**self.routes[run], "head_repository": {"id": 10}}}),
            ("fork artifact", "no receipt", {artifacts: {"artifacts": [{**self.routes[artifacts]["artifacts"][0], **fork}]}}),
            ("other repository", "no receipt", {run: {**self.routes[run], "repository": {"id": 8}}}),
            ("failed", "no receipt", {run: {**self.routes[run], "conclusion": "failure"}}),
            ("cancelled", "no receipt", {run: {**self.routes[run], "conclusion": "cancelled"}}),
            ("other event", "no receipt", {run: {**self.routes[run], "event": "push"}}),
            ("other head", "no receipt", {run: {**self.routes[run], "head_sha": "b" * 40}}),
            ("other workflow", "no receipt", {run: {**self.routes[run], "path": ".github/workflows/other.yml"}}),
            ("expired", "no receipt", {artifacts: {"artifacts": [{**self.routes[artifacts]["artifacts"][0], "expired": True}]}}),
            ("unanswered", "API error (CalledProcessError)", {run: None}),
            ("malformed", "unreadable receipt (JSONDecodeError)", "{"),
            ("no base", "unreadable receipt (KeyError)", {key: value for key, value in good.items() if key != "base"}),
            ("another head's", "unreadable receipt (ValueError)", {**good, "head": "b" * 40}),
            ("another run's", "unreadable receipt (ValueError)", {**good, "run_id": 43}),
            ("previous attempt", "unreadable receipt (ValueError)", {**good, "attempt": 2}),
            ("missing lane", "unreadable receipt (ValueError)", {**good, "lanes": {}}),
            ("invalid depth", "unreadable receipt (ValueError)", {**good, "suites": {"app": "partial", "web_server": "lean"}}),
            ("another tree", "tree not rebuilt", {**good, "tree": "b" * 40}),
            ("another base", "tree not rebuilt", {**good, "base": self.git("rev-parse", "main")}),
            ("unknown base", "tree not rebuilt (CalledProcessError)", {**good, "base": "b" * 40}),
        ):
            with self.subTest(label):
                routes, archives = dict(self.routes), dict(self.archives)
                if isinstance(changes, dict) and changes.keys() <= routes.keys():
                    self.routes.update(changes)
                    self.routes = {path: answer for path, answer in self.routes.items() if answer is not None}
                else:
                    self.archives["artifacts/1/zip"] = passed_archive(changes)
                reused, lanes, rows = self.push(selected)
                self.routes, self.archives = routes, archives
                self.assertEqual(reused, set())
                self.assertEqual(lanes, app_plan.full_plan("main")["lanes"])
                self.assertEqual({why for _, why in rows.values()}, {f"#1 {reason}"})

    def test_main_keeps_hosted_tests_unless_the_pr_covered_every_identifier(self):
        first, second = "TalariaTests/A/testOne", "TalariaTests/B/testTwo"
        hosted = {"mode": "explicit", "identifiers": [first, second]}
        full = {"mode": "full", "identifiers": [app_plan.HOSTED]}
        for number, (passed, unrun, planned, covered) in enumerate((
            ([], [], hosted, False), ([first], [], hosted, False), ([first, second], [], hosted, True),
            (["TalariaTests/A", second], [], hosted, True),
            # Native Duo tests the PR's runner could not run are not claimed (TAL-3639).
            ([first, second], [second], hosted, False), (["TalariaTests/A", second], ["TalariaTests/A"], hosted, False),
            (None, ["TalariaTests/B/testDuo"], hosted, True), (None, ["TalariaTests/B/testDuo"], full, False),
            (None, [], full, True), (None, None, hosted, False),
        ), start=1):
            with self.subTest(passed=passed, unrun=unrun, planned=planned["mode"]):
                lane = full if passed is None else {"mode": "explicit" if passed else "empty", "identifiers": passed}
                self.git("reset", "-q", "--hard", self.base)
                self.passes(number, {"app/Talaria/View.swift": "mine"}, lanes={app_plan.HOSTED: lane},
                            unrun="" if unrun is None else json.dumps(unrun))
                self.squash(number)
                reused, lanes, rows = self.push({"app"}, {app_plan.HOSTED: planned})
                self.assertEqual(reused, {"app", "app_package", "app_hosted"} if covered else {"app_package"})
                self.assertEqual(lanes[app_plan.HOSTED]["identifiers"], [] if covered else planned["identifiers"])
                self.assertEqual(lanes[app_plan.PACKAGE]["mode"], "empty")
                if not covered:
                    self.assertEqual(rows["app_hosted"][1], f"#{number} lane not covered")

    def test_the_contract_decode_is_reused_exactly_when_its_package_tests_are(self):
        proof, other = (f"{app_plan.PACKAGE}/{name}" for name in ("ContractFixtureDecodeTests", "OtherTests"))
        package = lambda *names: {app_plan.PACKAGE: {"mode": "explicit", "identifiers": list(names)}}
        empty = {app_plan.HOSTED: {"mode": "empty", "identifiers": []}}
        for number, (label, suites, passed, planned, covered) in enumerate((
            ("a full App pass holds the proof", {"app"}, {}, [proof], True),
            ("a decode pass", {"contract_decode"}, package(proof), [proof], True),
            ("more package tests planned than passed", {"contract_decode"}, package(proof), [proof, other], False),
        ), start=1):
            with self.subTest(label):
                self.git("reset", "-q", "--hard", self.base)
                self.passes(number, {"contracts/fixtures/live-responses.json": "{}"}, suites, passed)
                self.squash(number)
                reused, lanes, _ = self.push({"contract_decode", "contracts"}, {**package(*planned), **empty})
                self.assertEqual(reused, {"app_package", "contract_decode"} if covered else set())
                self.assertEqual(lanes[app_plan.PACKAGE]["mode"], "empty" if covered else "explicit")

    def test_image_selection_preserves_the_unverified_range(self):
        record = "web/sidecar/agent_support.json"
        self.passes(1, {record: "one"})
        self.squash(1)
        first = self.git("rev-parse", "main")
        self.write(self.RELAY, "no image input")
        second = self.commit("Relay only")
        self.write(record, "two")
        other = self.commit("another release")
        self.write(record, "one")
        self.commit("back to the tested tree's record")
        # The receipt checked the releases changed since self.base.
        for base, covered in ((self.base, True), ("all", False), (first, False), (other, False)):
            with self.subTest(base=base):
                receipt = {"suites": {"web_agent_image": "lean"}, "image_base": self.base, "lanes": {}}
                outcome = self.prove_image(receipt, base)
                self.assertEqual(outcome, covered)
        self.assertTrue(self.prove_image({"suites": {"web_agent_image": "lean"}, "image_base": "all", "lanes": {}}, other))
        self.assertTrue(self.prove_image({"suites": {"web_agent_image": "lean"}, "image_base": first, "lanes": {}}, second))

    @staticmethod
    def prove_image(receipt, image_base):
        try:
            ci_passes.prove("web_agent_image", receipt, set(), {}, image_base, routing.reached)
        except ci_passes.Miss:
            return False
        return True


class RealDiffTests(GitRepository):
    """Routing over real Git history in a disposable repository."""

    def outputs(self, base, head, *options):
        result = subprocess.run([os.sys.executable, str(SCRIPT), f"--base={base}", f"--head={head}", *options],
                                cwd=self.root, env=self.env, text=True, capture_output=True, check=True)
        return dict(line.split("=", 1) for line in result.stdout.splitlines())

    def classify(self, base, head, *options):
        flags = self.outputs(base, head, *options)
        self.assertEqual(set(flags), ALL)
        self.assertLessEqual(set(flags.values()), {"true", "false"})
        return {key for key, value in flags.items() if value == "true"}

    def check_diff(self, *options):
        return subprocess.run([os.sys.executable, str(SCRIPT), "--check-diff", *options],
                              cwd=self.root, env=self.env, text=True, capture_output=True)

    def test_diffs_include_renames_and_the_full_push_range(self):
        self.write("web/sidecar/tests/test_synthetic.py", "print('synthetic')\n")
        base = self.commit("base")
        (self.root / "web/packages/frontend").mkdir(parents=True)
        self.git("mv", "web/sidecar/tests/test_synthetic.py", "web/packages/frontend/moved.py")
        moved = self.commit("move backend file into frontend")
        self.assertEqual(self.classify(base, moved), {"web_sidecar", "web_frontend", "web_e2e"})
        self.write("web/packages/frontend/name\napp=false\n.tsx", "synthetic")
        head = self.commit("frontend change")
        self.assertEqual(self.classify(moved, head), {"web_frontend", "web_e2e"})
        self.assertEqual(self.classify(base, head), {"web_sidecar", "web_frontend", "web_e2e"})
        self.git("update-ref", "refs/remotes/origin/main", moved)
        # A parent change merged since the event's base SHA must not make
        # the child PR rerun the parent's component checks.
        self.assertEqual(self.classify("refs/remotes/origin/main", head, "--merge-base"), {"web_frontend", "web_e2e"})
        self.git("checkout", "-b", "diverged", base)
        self.write("app/README.md", "docs")
        other = self.commit("base branch advanced")
        self.assertEqual(self.classify(other, head, "--merge-base"), {"web_sidecar", "web_frontend", "web_e2e"})
        self.assertEqual(self.classify(head, head), ALL)
        self.assertEqual(self.classify("0" * 40, head), ALL)
        # A base the checkout lacks selects every suite, so CI's classifier checks out the full history.
        ci = (SCRIPT.parents[1] / ".github/workflows/ci.yml").read_text()
        self.assertRegex(routing.workflow_parts(ci)[("job", "changes")], r"\n +fetch-depth: 0\n")
        self.assertEqual(self.classify("--output=should-not-exist", head), ALL)
        self.assertFalse((self.root / "should-not-exist").exists())
        self.write("scripts/new-unknown-tool.py", "unknown shared tooling\n")
        unknown = self.commit("unknown shared tool")
        self.assertEqual(self.classify(other, unknown), ALL)

    def classify_step(self, name="Classify changed files", workflow=".github/workflows/ci.yml", **env):
        """The outputs of a step of a workflow's path detection, run as written."""
        ci = (SCRIPT.parents[1] / workflow).read_text()
        step = re.search(rf"- name: {name}\n.*?        run: \|\n((?: {{10}}[^\n]*\n)+)", ci, re.S)[1]
        output = self.root / "output"
        output.write_text("")
        subprocess.run(["bash", "-c", step], cwd=self.root, check=True, capture_output=True, env={
            **self.env, "GITHUB_OUTPUT": str(output), "DEFAULT_BRANCH": "main", **env})
        return dict(line.split("=", 1) for line in output.read_text().splitlines())

    def test_only_the_successful_pr_gate_records_what_it_tested(self):
        self.write("README.md", "base")
        base = self.commit("base")
        head, merged = self.open_pull(1, {"docs/guide.md": "text"})
        commit = subprocess.run(["git", "hash-object", "-t", "commit", "-w", "--stdin"], cwd=self.root, env=self.env,
                                input=merged + "\n", text=True, capture_output=True, check=True).stdout.strip()
        self.git("checkout", "-q", commit)
        # A gate's checkout is shallow: Git hides the merge's parents.
        self.write(".git/shallow", commit + "\n")
        tree = self.git("rev-parse", "HEAD^{tree}")
        plan = app_plan.full_plan("PR")
        plan["lanes"][app_plan.HOSTED].update(mode="empty", identifiers=[])
        flags = {key: str(key == "app").lower() for key in ALL}
        flags.update(app_plan=json.dumps(plan), app_package="full", app_hosted="empty")
        needs = {job: {"result": "skipped"} for job in routing.JOBS}
        needs.update(changes={"result": "success", "outputs": flags}, tooling={"result": "success"})
        for result in ("failure", "cancelled", "success"):
            with self.subTest(result=result):
                needs["app"]["result"] = result
                path = self.root / "passed.json"
                output = self.root / "gate"
                run = subprocess.run([sys.executable, SCRIPT, "--check-results"], cwd=self.root, capture_output=True,
                    env={**self.env, "CI_NEEDS": json.dumps(needs), "GITHUB_EVENT_NAME": "pull_request",
                         "GITHUB_OUTPUT": str(output), "CI_PASS_FILE": str(path), "GITHUB_RUN_ID": "42", "GITHUB_RUN_ATTEMPT": "2"})
                if result != "success":
                    self.assertEqual(run.returncode, routing.CHECKS_FAILED, run.stderr)
                    self.assertFalse(path.exists())
                    continue
                self.assertEqual(run.returncode, 0, run.stderr)
                self.assertEqual(output.read_text().strip(), f"head={head}")
                self.assertEqual(json.loads(path.read_text()), {
                    "tree": tree, "base": base, "head": head, "run_id": 42, "attempt": 2, "suites": {"app": "lean"},
                    "lanes": {"TalariaKitTests": {"mode": "full", "identifiers": ["TalariaKitTests"]},
                              "TalariaTests": {"mode": "empty", "identifiers": []}}})

    def test_push_reuses_only_passed_web_suites_through_both_gates(self):
        self.write("README.md", "start")
        base = self.commit("previous main")
        pull, merged = self.open_pull(1, {"web/sidecar/tests/test_example.py": "pass"})
        self.git("remote", "add", "origin", str(self.root))
        # Another pull request merged after the run: its Relay change does not reach the suite.
        self.write("relay/src/a.ts", "other")
        self.commit("fix: Relay")
        head = self.squash(1)
        (self.root / "scripts").symlink_to(SCRIPT.parent)
        summary = self.root / "summary"
        with mock.patch.dict(os.environ, GITHUB_RUN_ID="42", GITHUB_RUN_ATTEMPT="1"):
            record = ci_passes.record({suite: str(suite == "web_sidecar").lower() for suite in ALL}, ALL, merged)
        (self.root / "pass.zip").write_bytes(passed_archive(record))
        routes = pass_routes(pull)
        routes["workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=100"] = {
            "workflow_runs": [{"head_sha": base, "run_number": 1, "conclusion": "success"}]}
        self.write("gh", f"""#!{sys.executable}
import json, sys
path = sys.argv[-1].removeprefix("repos/MaudeCode/talaria/actions/")
if path == "artifacts/42/zip":
    sys.stdout.buffer.write(open("pass.zip", "rb").read())
else:
    print(json.dumps({routes!r}[path]))
""")
        (self.root / "gh").chmod(0o755)
        flags = self.classify_step(GITHUB_EVENT_NAME="push", GITHUB_REF="refs/heads/main", GITHUB_SHA=head,
                                   GITHUB_REPOSITORY="MaudeCode/talaria", GITHUB_REPOSITORY_ID="9", GITHUB_RUN_NUMBER="2",
                                   GITHUB_STEP_SUMMARY=str(summary), PATH=f"{self.root}{os.pathsep}{os.environ['PATH']}",
                                   BASH_ENV="", ENV="", GH_TOKEN="")
        self.assertEqual((flags["web_sidecar"], flags["relay"]), ("false", "true"), summary.read_text())
        self.assertIn("actions/runs/42", summary.read_text())
        needs = {job: {"result": "success" if job == "relay" else "skipped"} for job in routing.JOBS}
        needs.update(changes={"result": "success", "outputs": flags}, tooling={"result": "success"})
        routing.check_results(needs)
        routing.check_results(needs, routing.WEB_ARTIFACT_JOBS, {"web_sidecar"})
        del flags["reused"]
        for jobs in (routing.JOBS, routing.WEB_ARTIFACT_JOBS):
            with self.subTest(jobs=jobs), self.assertRaises(ValueError):
                routing.check_results(needs, jobs)

    def test_ci_push_excludes_app_suites_while_pr_and_manual_keep_them(self):
        self.write("README.md", "start\n")
        base = self.commit("previous main")
        self.git("update-ref", "refs/remotes/origin/main", base)
        self.write("app/Talaria/Features/Chat/ChatView.swift", "struct ChatView {}\n")
        self.write("web/packages/server/src/index.ts", "export const ok = true;\n")
        head = self.commit("app and web change")
        (self.root / "scripts").symlink_to(SCRIPT.parent)
        routes = {
            "workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=100": {
                "workflow_runs": [{"head_sha": base, "run_number": 1, "conclusion": "success"}]
            }
        }
        self.write("gh", f"""#!{sys.executable}
import json, sys
path = sys.argv[-1].removeprefix("repos/MaudeCode/talaria/actions/")
if path in {routes!r}:
    print(json.dumps({routes!r}[path]))
else:
    sys.exit(1)
""")
        (self.root / "gh").chmod(0o755)
        summary = self.root / "summary"
        push_flags = self.classify_step(
            GITHUB_EVENT_NAME="push", GITHUB_REF="refs/heads/main", GITHUB_SHA=head,
            GITHUB_REPOSITORY="MaudeCode/talaria", GITHUB_REPOSITORY_ID="9", GITHUB_RUN_NUMBER="2",
            GITHUB_STEP_SUMMARY=str(summary), PATH=f"{self.root}{os.pathsep}{os.environ['PATH']}",
            BASH_ENV="", ENV="", GH_TOKEN="",
        )
        self.assertEqual((push_flags["app"], push_flags["contract_decode"]), ("false", "false"))
        self.assertEqual((push_flags["app_checks"], push_flags["web_server"]), ("true", "true"))
        needs = {job: {"result": "skipped"} for job in routing.JOBS}
        needs.update(
            changes={"result": "success", "outputs": push_flags},
            tooling={"result": "success"},
            **{"app-checks": {"result": "success"}, "web": {"result": "success"}, "contracts": {"result": "success"}},
        )
        routing.check_results(needs)
        broken = deepcopy(needs)
        broken["web"]["result"] = "skipped"
        with self.assertRaises(ValueError):
            routing.check_results(broken)
        pr_flags = self.classify_step(
            GITHUB_EVENT_NAME="pull_request", PR_BASE_REF="main", PR_HEAD=head,
            FULL_HOSTED="false", FULL_CI="false", GITHUB_STEP_SUMMARY=str(summary),
        )
        self.assertEqual(pr_flags["app"], "true")
        manual_flags = self.classify_step(GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_REF="refs/heads/main", GITHUB_SHA=head)
        self.assertEqual(manual_flags["app"], "true")

    def test_app_main_ci_diffs_from_last_completed_run_and_reuses_pr_passes(self):
        for path, text in SOURCES.items():
            self.write(path, text)
        self.write(app_plan.PROJECT, AppPlanTests.project())
        first = self.commit("initial")
        pull, merged = self.open_pull(1, {"app/TalariaKit/Sources/TalariaKit/Unmapped.swift": "struct Unmapped { let a = 1 }\n"})
        self.git("remote", "add", "origin", str(self.root))
        app_commit = self.squash(1)
        self.write("docs/guide.md", "docs only\n")
        docs_commit = self.commit("docs after app")
        (self.root / "scripts").symlink_to(SCRIPT.parent)
        summary = self.root / "summary"
        workflow = ".github/workflows/app-main-ci.yml"
        runs_path = "workflows/app-main-ci.yml/runs?branch=main&event=push&status=completed&per_page=100"

        def run_classify(sha, run_number, runs, receipt=None):
            routes = {runs_path: {"workflow_runs": runs}}
            if receipt is not None:
                (self.root / "pass.zip").write_bytes(passed_archive(receipt))
                routes |= pass_routes(pull)
            self.write("gh", f"""#!{sys.executable}
import json, sys
path = sys.argv[-1].removeprefix("repos/MaudeCode/talaria/actions/")
if path == "artifacts/42/zip":
    sys.stdout.buffer.write(open("pass.zip", "rb").read())
elif path in {routes!r}:
    print(json.dumps({routes!r}[path]))
else:
    sys.exit(1)
""")
            (self.root / "gh").chmod(0o755)
            summary.write_text("")
            return self.classify_step(
                workflow=workflow, GITHUB_EVENT_NAME="push", GITHUB_REF="refs/heads/main", GITHUB_SHA=sha,
                GITHUB_REPOSITORY="MaudeCode/talaria", GITHUB_REPOSITORY_ID="9", GITHUB_RUN_NUMBER=str(run_number),
                GITHUB_STEP_SUMMARY=str(summary), PATH=f"{self.root}{os.pathsep}{os.environ['PATH']}",
                BASH_ENV="", ENV="", GH_TOKEN="",
            )

        # First run with no earlier completed result selects both App targets in full.
        initial = run_classify(docs_commit, 1, [])
        self.assertEqual((initial["app"], initial["contract_decode"], initial["app_package"], initial["app_hosted"]),
                         ("true", "true", "full", "full"))

        # Replaced pending run (cancelled) falls back to the earlier completed run so its App change is tested.
        replaced = run_classify(docs_commit, 3, [
            {"head_sha": app_commit, "run_number": 2, "conclusion": "cancelled"},
            {"head_sha": first, "run_number": 1, "conclusion": "success"},
        ])
        self.assertEqual((replaced["app"], replaced["app_package"], replaced["app_hosted"]), ("true", "full", "full"))

        # A failed run completed, so a subsequent docs-only push selects no App suite and passes App CI Gate.
        after_failure = run_classify(docs_commit, 3, [
            {"head_sha": app_commit, "run_number": 2, "conclusion": "failure"},
            {"head_sha": first, "run_number": 1, "conclusion": "success"},
        ])
        self.assertEqual((after_failure["app"], after_failure["contract_decode"], after_failure["app_package"], after_failure["app_hosted"]),
                         ("false", "false", "empty", "empty"))
        gate_outputs = {key: after_failure[key] for key in ("required", "reused", "app", "contract_decode", "app_package", "app_hosted")}
        routing.check_results({"changes": {"result": "success", "outputs": gate_outputs}, "app": {"result": "skipped"}},
                              ("app",), suites=routing.APP_SUITES, require_tooling=False)

        # PR check reuse (TAL-3624, TAL-3639): a PR that passed only package tests reuses package and still runs hosted tests.
        partial_plan = app_plan.full_plan("pr")
        partial_plan["lanes"][app_plan.HOSTED].update(mode="empty", identifiers=[])
        with mock.patch.dict(os.environ, GITHUB_RUN_ID="42", GITHUB_RUN_ATTEMPT="1"):
            partial_receipt = ci_passes.record(
                {suite: str(suite == "app").lower() for suite in ALL}
                | {"app_plan": json.dumps(partial_plan), "app_package": "full", "app_hosted": "empty"},
                ALL, merged,
            )
            full_receipt = ci_passes.record(
                {suite: str(suite == "app").lower() for suite in ALL}
                | {"app_plan": json.dumps(app_plan.full_plan("pr")), "app_package": "full", "app_hosted": "full"},
                ALL, merged, unrun="[]",
            )
        partial = run_classify(app_commit, 2, [{"head_sha": first, "run_number": 1, "conclusion": "success"}],
                               receipt=partial_receipt)
        self.assertEqual((partial["app"], partial["app_package"], partial["app_hosted"]), ("true", "empty", "full"))
        self.assertEqual(json.loads(partial["reused"]), ["app_package"])
        self.assertIn("actions/runs/42", summary.read_text())
        partial_outputs = {key: partial[key] for key in ("required", "reused", "app", "contract_decode", "app_package", "app_hosted")}
        routing.check_results({"changes": {"result": "success", "outputs": partial_outputs}, "app": {"result": "success"}},
                              ("app",), suites=routing.APP_SUITES, require_tooling=False)
        with self.assertRaises(ValueError):
            routing.check_results({"changes": {"result": "success", "outputs": partial_outputs}, "app": {"result": "skipped"}},
                                  ("app",), suites=routing.APP_SUITES, require_tooling=False)

        # A PR that passed both package and hosted lanes skips App completely and passes App CI Gate via explicit reuse.
        full_reused = run_classify(app_commit, 2, [{"head_sha": first, "run_number": 1, "conclusion": "success"}],
                                   receipt=full_receipt)
        self.assertEqual((full_reused["app"], full_reused["app_package"], full_reused["app_hosted"]), ("false", "empty", "empty"))
        self.assertEqual(json.loads(full_reused["reused"]), ["app", "app_hosted", "app_package"])
        reused_outputs = {key: full_reused[key] for key in ("required", "reused", "app", "contract_decode", "app_package", "app_hosted")}
        routing.check_results({"changes": {"result": "success", "outputs": reused_outputs}, "app": {"result": "skipped"}},
                              ("app",), suites=routing.APP_SUITES, require_tooling=False)
        del reused_outputs["reused"]
        with self.assertRaises(ValueError):
            routing.check_results({"changes": {"result": "success", "outputs": reused_outputs}, "app": {"result": "skipped"}},
                                  ("app",), suites=routing.APP_SUITES, require_tooling=False)

    def test_a_manual_run_covers_main_in_full_and_a_branch_by_its_diff(self):
        # Runs ci.yml's own classification step. A manual run on a branch keeps to its diff's suites, so an Agent pin's
        # full matrix starts no App job (TAL-3364). It names no image base, so every supported Agent image is checked.
        self.write("web/sidecar/agent_support.json", "{}\n")
        base = self.commit("base")
        self.git("update-ref", "refs/remotes/origin/main", base)
        self.write("web/sidecar/agent_support.json", "{\"releases\": []}\n")
        head = self.commit("agent window")
        (self.root / "scripts").symlink_to(SCRIPT.parent)
        agent = {"web_server", "web_sidecar", "web_agent_image"}
        for ref, sha, expected, image_base in (("refs/heads/main", head, ALL, "all"), ("refs/heads/pin", head, agent, None),
                                               ("refs/heads/even-with-main", base, ALL, None)):
            with self.subTest(ref):
                flags = self.classify_step(GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_REF=ref, GITHUB_SHA=sha)
                self.assertEqual({key for key in ALL if flags[key] == "true"}, expected)
                self.assertEqual(flags.get("web_agent_image_base"), image_base)

    def test_a_manual_run_selects_nothing_only_after_one_passed_the_same_commit_and_ref(self):
        # Runs ci.yml's own steps over a fake gh: each run's conclusion, commit, branch and whether it tested anything.
        self.write("README.md", "start")
        head = self.commit("tested")
        (self.root / "scripts").symlink_to(SCRIPT.parent)
        passed = {"id": 41, "head_branch": "topic/a", "head_sha": head, "conclusion": "success"}
        path = (f"workflows/ci.yml/runs?branch=topic%2Fa&event=workflow_dispatch&head_sha={head}"
                "&status=success&per_page=100")
        repeat = [{"name": "Detect changed paths", "steps": [{"name": "Name the earlier manual run", "conclusion": "success"}]}]
        tested = [{"name": "Detect changed paths", "steps": [{"name": "Name the earlier manual run", "conclusion": "skipped"}]}]
        for label, runs, jobs, earlier in (
            ("passed", [passed], {41: tested}, "41"),
            ("a repeat is newer than the run that passed", [{**passed, "id": 42}, passed], {41: tested, 42: repeat}, "41"),
            ("only a repeat still counts as passed", [{**passed, "id": 42}], {42: repeat}, ""),
            ("failed", [{**passed, "conclusion": "failure"}], {41: tested}, ""),
            ("cancelled", [{**passed, "conclusion": "cancelled"}], {41: tested}, ""),
            ("another commit", [{**passed, "head_sha": "b" * 40}], {41: tested}, ""),
            ("another branch", [{**passed, "head_branch": "topic"}], {41: tested}, ""),
            ("none", [], {}, ""),
            ("API error", None, {}, ""),
        ):
            with self.subTest(label):
                routes = {} if runs is None else {path: {"workflow_runs": runs}}
                routes |= {f"runs/{run}/jobs?filter=latest&per_page=100&page=1": {"total_count": 1, "jobs": found}
                           for run, found in jobs.items()}
                self.write("gh", f"""#!{sys.executable}
import json, sys
print(json.dumps({routes!r}[sys.argv[-1].removeprefix("repos/MaudeCode/talaria/actions/")]))
""")
                (self.root / "gh").chmod(0o755)
                found = self.classify_step("Look for a manual run that passed this commit", GITHUB_REF_NAME="topic/a",
                                           GITHUB_SHA=head, PATH=f"{self.root}{os.pathsep}{os.environ['PATH']}",
                                           BASH_ENV="", ENV="", GH_TOKEN="")
                self.assertEqual(found, {"run": earlier})
                for ref in ("refs/heads/topic/a", "refs/heads/main"):
                    flags = self.classify_step(GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_REF=ref, GITHUB_SHA=head,
                                               PASSED_RUN=earlier)
                    self.assertEqual({key for key in ALL if flags[key] == "true"}, set() if earlier else ALL)
        # The repeat's gate passes with every suite skipped.
        needs = {job: {"result": "skipped"} for job in routing.JOBS}
        flags = self.classify_step(GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_REF="refs/heads/main", PASSED_RUN="41")
        needs.update(changes={"result": "success", "outputs": flags}, tooling={"result": "success"})
        routing.check_results(needs)

    def test_the_full_ci_label_runs_the_diff_s_suites_in_full_and_records_that(self):
        self.write("README.md", "start")
        self.git("update-ref", "refs/remotes/origin/main", self.commit("base"))
        self.write("web/sidecar/agent_support.json", "{}\n")
        self.write("app/Talaria/View.swift", "struct View {}\n")
        head = self.commit("agent window")
        (self.root / "scripts").symlink_to(SCRIPT.parent)
        event = {"GITHUB_EVENT_NAME": "pull_request", "PR_BASE_REF": "main", "PR_HEAD": head, "FULL_HOSTED": "false",
                 "GITHUB_STEP_SUMMARY": str(self.root / "summary")}
        lean = self.classify_step(**event, FULL_CI="false")
        full = self.classify_step(**event, FULL_CI="true")
        self.assertEqual({key: full[key] for key in ALL}, {key: lean[key] for key in ALL})
        self.assertEqual(full["web_sidecar"], "true")
        self.assertEqual((lean["web_agent_image_base"] == "all", "app_plan" in lean), (False, True))
        # Without a plan or an image base, ci.yml runs both App targets in full and checks every Agent image.
        self.assertEqual(set(full), ALL | {"changed_files"})
        environment = {"GITHUB_RUN_ID": "42", "GITHUB_RUN_ATTEMPT": "1"}
        with mock.patch.dict(os.environ, environment):
            receipt = ci_passes.record(full, ALL, RAW_MERGE, "[]")
        self.assertEqual(receipt["image_base"], "all")
        self.assertEqual({target: lane["mode"] for target, lane in receipt["lanes"].items()},
                         {app_plan.PACKAGE: "full", app_plan.HOSTED: "full"})

    def test_a_pull_request_lists_its_changed_files_or_nothing(self):
        # check-test-durations.py holds the tests in these files to the lower limit, and every test without them (TAL-2611).
        self.write("README.md", "start")
        self.git("update-ref", "refs/remotes/origin/main", self.commit("base"))
        self.write("relay/tests/a.test.ts", "")
        head = self.commit("a test")
        (self.root / "scripts").symlink_to(SCRIPT.parent)
        event = {"GITHUB_EVENT_NAME": "pull_request", "FULL_HOSTED": "false", "GITHUB_STEP_SUMMARY": str(self.root / "summary")}
        for base, full, listed in (("main", "false", '["relay/tests/a.test.ts"]'), ("main", "true", '["relay/tests/a.test.ts"]'),
                                   ("missing", "false", "")):
            with self.subTest(base=base, full=full):
                found = self.classify_step(**event, PR_HEAD=head, PR_BASE_REF=base, FULL_CI=full)
                self.assertEqual(found["changed_files"], listed)
        # Too long for one environment variable.
        for index in range(300):
            self.write(f"docs/{index}-{'x' * 200}.md", "")
        self.assertEqual(self.outputs(head, self.commit("many files"), "--changed-files")["changed_files"], "")

    def test_only_a_run_of_main_calls_the_experimental_publication(self):
        # The daily full run on main publishes what no single push's checks cover (TAL-3594), unless it tested nothing
        # because an earlier one had passed its commit (TAL-3522). Evaluates ci.yml's own
        # condition, whose operators are the only GitHub syntax Python does not read.
        ci = (SCRIPT.parents[1] / ".github/workflows/ci.yml").read_text()
        condition = re.search(r"if: \$\{\{ (.*) \}\}", routing.workflow_parts(ci)[("job", "experimental")])[1]
        for github, python in (("!cancelled()", "True"), ("&&", "and"), ("||", "or")):
            condition = condition.replace(github, python)
        for event, ref, passed, publishes in (
                ("push", "refs/heads/main", "", True), ("workflow_dispatch", "refs/heads/main", "", True),
                ("workflow_dispatch", "refs/heads/main", "41", False), ("workflow_dispatch", "refs/heads/pin", "", False),
                ("pull_request", "refs/pull/1/merge", "", False)):
            with self.subTest(event=event, ref=ref, passed=passed):
                run = types.SimpleNamespace(event_name=event, ref=ref)
                outputs = types.SimpleNamespace(passed_run=passed)
                needs = types.SimpleNamespace(changes=types.SimpleNamespace(outputs=outputs))
                self.assertEqual(eval(condition, {"__builtins__": {}, "github": run, "needs": needs}), publishes)

    def test_a_new_workflow_runs_everything_and_a_deleted_one_only_tooling(self):
        # A new unknown workflow can run anything, but a deleted one can no longer run.
        self.write("README.md", "base\n")
        before_workflow = self.commit("base")
        self.write(".github/workflows/retired.yml", "on: workflow_dispatch\n")
        with_workflow = self.commit("add a workflow")
        self.assertEqual(self.classify(before_workflow, with_workflow), ALL)
        self.git("rm", ".github/workflows/retired.yml")
        without_workflow = self.commit("delete the workflow")
        self.assertEqual(self.classify(with_workflow, without_workflow), {"tooling"})

    def test_plans_follow_workflow_overrides(self):
        ci = ".github/workflows/ci.yml"
        web = ".github/workflows/web-verify.yml"
        self.write(ci, "jobs:\n  gate:\n    name: Gate\n")
        self.write(web, "jobs:\n  sidecar:\n    name: Sidecar\n")
        base = self.commit("fixture workflows")
        self.write(ci, "jobs:\n  gate:\n    name: New gate\n")
        self.write(web, "jobs:\n  sidecar:\n    name: New sidecar\n")
        self.write("docs/ci.md", "Updated job names\n")
        flags = self.outputs(base, self.commit("rename jobs"), "--app-plan", "--browser-plan")
        self.assertEqual((flags["app"], flags["web_frontend"], flags["web_sidecar"]), ("false", "false", "true"))
        self.assertEqual((flags["app_package"], flags["app_hosted"], flags["web_browser"]), ("empty", "empty", "none"))

    def test_a_ci_workflow_change_selects_the_suites_of_the_jobs_it_changes(self):
        # A ci.yml change runs the suites of the jobs and keys it changes (TAL-2461). Column-0 comments, concurrency and
        # the jobs every pull request run executes in full (path detection and the gate)
        # need only the tooling checks, as does a removed job, which only stops running. Path detection's outputs feed
        # every job, so unmapped outputs keep the whole ci.yml route, as do triggers, permissions and unknown jobs.
        original = ("# Header.\nname: CI\non: push\nconcurrency:\n  group: ci\njobs:\n  changes:\n    runs-on: ubuntu-latest\n"
                    "    outputs:\n      app: x\n    steps:\n      - run: classify\n"
                    "  app-checks:\n    runs-on: ubuntu-latest\n    steps:\n      - run: old-static\n"
                    "  app-macos-tooling:\n    runs-on: macos-latest\n    steps:\n      - run: old-check\n"
                    "  app:\n    uses: ./.github/workflows/app-tests.yml\n    with:\n      mode: hosted\n"
                    "  web:\n    uses: ./.github/workflows/web-verify.yml\n    with:\n      browser_specs: '[]'\n"
                    "  gate:\n    if: always()\n    steps:\n      - run: judge\n")
        ci = routing.WORKFLOWS["ci.yml"]
        cases = [
            ("a header comment", ("# Header.", "# Another header."), {"tooling"}),
            ("concurrency", ("group: ci", "group: ci-main"), {"tooling"}),
            ("path detection's steps", ("run: classify", "run: classify --since"), {"tooling"}),
            ("the gate", ("if: always()", "if: '!cancelled()'"), {"tooling"}),
            ("App static checks", ("old-static", "catalog-check"), {"app_checks", "tooling"}),
            ("App simulator tooling", ("old-check", "pool-check"), {"app_macos_tooling", "tooling"}),
            ("the App job", ("uses: ./.github/workflows/app-tests.yml", "uses: ./.github/workflows/other.yml"), {"app", "contract_decode", "tooling"}),
            ("App lane selection", ("mode: hosted", "mode: build"), {"tooling"}),
            ("path detection's outputs", ("app: x", "app: y"), ci),
            ("the Agent image outputs", ("      app: x", "      app: x\n      web_agent_image: y\n"
                                          "      web_agent_image_base: z"), {"web_agent_image", "tooling"}),
            ("the contract decode output", ("      app: x", "      app: x\n      contract_decode: y"), {"contract_decode", "tooling"}),
            ("the Playwright suite's output", ("      app: x", "      app: x\n      web_e2e: y"),
             {"web_e2e", "tooling"}),
            ("the browser spec batch output", ("      app: x", "      app: x\n      web_browser_spec_batches: y"),
             {"web_e2e", "tooling"}),
            ("the browser spec batch input", ("browser_specs: '[]'", "browser_specs: '[]'\n      browser_spec_batches: '[]'"),
             {"web_e2e", "tooling"}),
            ("the Agent image call", ("  gate:", "  web-agent-image:\n    uses: ./.github/workflows/web-verify.yml\n"
                                      "  gate:"), {"web_agent_image", "tooling"}),
            ("the Experimental Web call", ("  gate:", "  experimental:\n    uses: ./.github/workflows/web-experimental.yml\n"
                                          "    with:\n      needs: x\n  gate:"), {"tooling"}),
            ("the trigger", ("on: push", "on: pull_request"), ci),
            ("a job's name", ("  app-macos-tooling:", "  renamed-tooling:"), ci),
            ("an added job", ("  gate:", "  extra:\n    runs-on: ubuntu-latest\n  gate:"), ci),
            ("a removed job", ("  gate:\n    if: always()\n    steps:\n      - run: judge\n", ""), {"tooling"}),
            ("permissions", ("jobs:", "permissions:\n  contents: write\njobs:"), ci),
        ]
        workflow = ".github/workflows/ci.yml"
        self.write(workflow, original)
        base = self.commit("fixture CI workflow")
        for name, (old, new), expected in cases:
            with self.subTest(name):
                self.write(workflow, original.replace(old, new, 1))
                self.assertEqual(self.classify(base, self.commit(name)), expected)

    def test_app_workflow_selects_the_runner_it_changes(self):
        path = ".github/workflows/app-tests.yml"
        original = ("on:\n  workflow_call:\n    inputs:\n      mode:\n        type: string\n"
                    "jobs:\n  app-build:\n    steps:\n      - run: build\n"
                    "  project-drift:\n    steps:\n      - run: drift\n"
                    "  package-test:\n    # Old description.\n    steps:\n      - run: package\n"
                    "  build-started:\n    steps:\n      - run: plan\n"
                    "  app-test:\n    steps:\n      - run: test\n"
                    "  app-test-gate:\n    steps:\n      - run: receipts\n")
        self.write(path, original)
        base = self.commit("fixture App workflow")
        self.write(path, original.replace("Old description.", "New description.")
                                 .replace("run: plan", "run: plan-new")
                                 .replace("run: receipts", "run: verify-receipts")
                                 .replace("  app-test-gate:\n", "  app-test-gate:\n    outputs:\n      unrun: x\n")
                                 .replace("jobs:", "    outputs:\n      unrun:\n        value: x\njobs:"))
        self.assertEqual(self.classify(base, self.commit("hosted test orchestration")), {"tooling"})
        self.write(path, original.replace("run: test", "run: test-new"))
        flags = self.outputs(base, self.commit("hosted test runner"), "--app-plan")
        self.assertEqual({key for key in ALL if flags[key] == "true"}, {"app", "tooling"})
        self.assertEqual(flags["app_hosted"], "full")
        self.write(path, original.replace("run: build", "run: build-new"))
        self.assertEqual(self.classify(base, self.commit("App build command")), {"app", "tooling"})
        self.write(path, original.replace("run: drift", "run: drift-new"))
        self.assertEqual(self.classify(base, self.commit("project drift check")), {"app", "tooling"})
        self.write(path, original.replace("run: package", "run: package-new"))
        self.assertEqual(self.classify(base, self.commit("package runner")), {"contract_decode", "tooling"})

    def test_app_main_workflow_change_selects_only_its_affected_suites(self):
        path = ".github/workflows/app-main-ci.yml"
        original = ("concurrency:\n  group: app-main-ci\njobs:\n  changes:\n    runs-on: ubuntu-latest\n"
                    "    steps:\n      - run: classify\n"
                    "  app:\n    uses: ./.github/workflows/app-tests.yml\n    with:\n      mode: hosted\n"
                    "  gate:\n    if: always()\n    steps:\n      - run: judge\n")
        self.write(path, original)
        base = self.commit("fixture App main workflow")
        for label, old, new, expected in (
            ("concurrency", "group: app-main-ci", "group: app-main-ci-v2", {"tooling"}),
            ("changes", "run: classify", "run: classify --scope=app", {"tooling"}),
            ("gate", "run: judge", "run: judge --strict", {"tooling"}),
            ("app mode", "mode: hosted", "mode: build", {"tooling"}),
            ("app call", "uses: ./.github/workflows/app-tests.yml", "uses: ./.github/workflows/other.yml",
             {"app", "contract_decode", "tooling"}),
        ):
            with self.subTest(label):
                self.write(path, original.replace(old, new, 1))
                self.assertEqual(self.classify(base, self.commit(label)), expected)

    def test_a_web_workflow_part_change_selects_only_its_suites_and_tooling(self):
        workflow = ".github/workflows/web-verify.yml"
        original = ("on:\n  workflow_call:\n    inputs:\n      server:\n        type: boolean\n"
                    "jobs:\n  server:\n    runs-on: ubuntu-latest\n"
                    "  sidecar:\n    runs-on: ubuntu-latest\n    env:\n      TALARIA_SIDECAR_WORKERS: '4'\n"
                    "  frontend-e2e-specs:\n    name: Changed specs\n    runs-on: ubuntu-latest\n")
        self.write(workflow, original)
        base = self.commit("fixture Web workflow")
        cases = [
            ("server runner", original.replace("ubuntu-latest", "ubuntu-24.04", 1), {"web_server"}),
            ("shared web build", original + "  web-build:\n    runs-on: ubuntu-latest\n", {"web_server", "web_frontend", "web_e2e"}),
            ("server checks", original + "  server-checks:\n    runs-on: ubuntu-latest\n", {"web_server"}),
            ("frontend static checks", original + "  frontend-static:\n    runs-on: ubuntu-latest\n", {"web_frontend"}),
            ("frontend unit tests", original + "  frontend-unit:\n    runs-on: ubuntu-latest\n", {"web_frontend"}),
            ("sidecar join", original + "  sidecar-shards:\n    runs-on: ubuntu-latest\n", {"web_sidecar"}),
            ("cap sidecar workers", original.replace("'4'", "'2'"), {"web_sidecar"}),
            ("rename the selected browser job", original.replace("name: Changed specs", "name: Selected e2e"),
             {"web_e2e"}),
            ("add browser spec batching", original.replace("jobs:", "      browser_spec_batches:\n        type: string\njobs:"),
             {"web_e2e"}),
            ("add image check", original.replace("jobs:", "      agent_image_base:\n        type: string\njobs:") +
             "  agent-image:\n    runs-on: ubuntu-latest\n", {"web_agent_image"}),
        ]
        for name, contents, suites in cases:
            with self.subTest(name=name):
                self.write(workflow, contents)
                self.assertEqual(self.classify(base, self.commit(name)), suites | {"tooling"})

    def test_web_workflow_fallback_keeps_agent_image_verification(self):
        workflow = ".github/workflows/web-verify.yml"
        original = ("jobs:\n  agent-image:\n    runs-on: ubuntu-latest\n"
                    "  frontend-static:\n    runs-on: ubuntu-latest\n    outputs:\n      report: old\n")
        self.write(workflow, original)
        base = self.commit("fixture Web workflow")
        # The frontend job has a route, but its report output has no narrower rule.
        mixed = original.replace("ubuntu-latest", "ubuntu-24.04", 1).replace("report: old", "report: new")
        self.write(workflow, mixed)
        self.assertEqual(self.classify(base, self.commit("change image runner and frontend output")),
                         {"tooling", "web_agent_image", "web_server", "web_frontend", "web_e2e", "web_sidecar"})

    def test_check_diff_rejects_whitespace_errors_in_the_checked_range(self):
        self.write("README.md", "base\n")
        base = self.commit("base")
        self.write("app/README.md", "docs")
        other = self.commit("clean change")
        self.assertEqual(self.check_diff("--base", base, "--head", other).returncode, 0)
        self.assertEqual(self.check_diff().returncode, 0)
        self.write("app/README.md", "docs with trailing spaces  \n")
        bad = self.commit("committed whitespace error")
        self.assertNotEqual(self.check_diff().returncode, 0)
        self.write("README.md", "unrelated clean change\n")
        final = self.commit("later clean commit")
        self.assertEqual(self.git("status", "--porcelain"), "")
        self.assertEqual(self.check_diff("--base", bad, "--head", final).returncode, 0)
        result = self.check_diff("--base", other, "--head", final)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("trailing whitespace", result.stdout)
        self.assertNotEqual(self.check_diff("--base", "missing-ref").returncode, 0)


class AppPlanTests(unittest.TestCase):
    """The App test plan on a synthetic App with both test targets, a shared helper compiled into both, a base test
    class, a hosted support enum and a reviewed production rule (TAL-2390)."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="talaria-app-plan-")
        self.root = Path(self.directory.name)
        self.env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        files = {app_plan.PROJECT: self.project(), **SOURCES}
        for path, text in files.items():
            self.write(path, text)
        self.git("init", "-b", "main")
        self.base = self.commit("base")

    def tearDown(self):
        self.directory.cleanup()

    @staticmethod
    def project(*shared):
        objects, files = [], []
        for index, source in enumerate([SHARED_FIXTURE, *shared]):
            files.append(f"\t\t\t\tBUILD{index} /* {source} in Sources */,")
            objects.append(f'\t\tFILE{index} = {{isa = PBXFileReference; path = "{source}"; sourceTree = "<group>"; }};')
            objects.append(f"\t\tBUILD{index} = {{isa = PBXBuildFile; fileRef = FILE{index}; }};")
        return PROJECT % {"objects": "\n".join(objects), "files": "\n".join(files)}

    def write(self, path, text):
        (self.root / path).parent.mkdir(parents=True, exist_ok=True)
        (self.root / path).write_text(text)

    def edit(self, path, old, new):
        text = (self.root / path).read_text()
        self.assertIn(old, text)
        self.write(path, text.replace(old, new, 1))

    def git(self, *args):
        return subprocess.check_output(["git", "-c", "user.name=Synthetic", "-c", "user.email=test@example.invalid",
                                        "-c", "commit.gpgsign=false", *args], cwd=self.root, env=self.env, text=True).strip()

    def commit(self, name):
        self.git("add", "-A")
        self.git("commit", "-q", "-m", name)
        return self.git("rev-parse", "HEAD")

    def plan(self, *options):
        result = subprocess.run([os.sys.executable, str(SCRIPT), *options, "--app-plan", "json"], cwd=self.root,
                                env=self.env, text=True, capture_output=True, check=True)
        self.assertIn("App test plan for ", result.stderr)  # The readable plan `test-ios --changed` prints.
        return json.loads(result.stdout)

    def committed(self):
        return self.plan(f"--base={self.base}", f"--head={self.commit('change')}", "--merge-base")

    def lanes(self, plan):
        return {target: (lane["mode"], lane["identifiers"]) for target, lane in plan["lanes"].items()}

    def test_changes_select_the_tests_that_reach_them(self):
        empty = ("empty", [])
        cases = [
            ("a leaf test method runs alone",
             [("app/TalariaKit/Tests/TalariaKitTests/LeafTests.swift", "XCTAssertEqual(value, 2)", "XCTAssertEqual(value, 2, \"two\")")],
             {"TalariaKitTests": ("explicit", ["TalariaKitTests/LeafTests/testOne"]), "TalariaTests": empty}),
            ("a test class's setup runs the whole class",
             [("app/TalariaKit/Tests/TalariaKitTests/LeafTests.swift", "value = 2", "value = 1 + 1")],
             {"TalariaKitTests": ("explicit", ["TalariaKitTests/LeafTests"]), "TalariaTests": empty}),
            ("a base class's setup runs its subclasses, not the testless base",
             [("app/TalariaKit/Tests/TalariaKitTests/BaseCase.swift", "super.setUp()", "super.setUp(); _ = 1")],
             {"TalariaKitTests": ("explicit", ["TalariaKitTests/DerivedTests"]), "TalariaTests": empty}),
            # The router counts the package's Support files as contract inputs, so the live contract proof runs too.
            ("a package helper compiled into the hosted target reaches both targets' callers",
             [("app/TalariaKit/Tests/TalariaKitTests/Support/SharedFixture.swift", "        1\n", "        0 + 1\n")],
             {"TalariaKitTests": ("explicit", [*CONTRACT_PROOF, "TalariaKitTests/UsesFixtureTests/testMakes"]),
              "TalariaTests": ("explicit", ["TalariaTests/AlphaHostedTests/testFixture"])}),
            ("a hosted helper reaches direct and transitive callers only",
             [("app/TalariaTests/Hosted.swift", "        1\n", "        0 + 1\n")],
             {"TalariaKitTests": empty, "TalariaTests": ("explicit", ["TalariaTests/AlphaHostedTests/testUsesMenu",
                                                                      "TalariaTests/BetaHostedTests/testThroughHelper"])}),
            ("a reviewed production rule runs its tests in both targets, qualified by target",
             [("app/TalariaKit/Sources/TalariaKit/Formatter.swift", '"x"', '"x" + ""')],
             {"TalariaKitTests": ("explicit", ["TalariaKitTests/MathTests"]), "TalariaTests": ("explicit", ["TalariaTests/MathTests"])}),
            ("an unmapped TalariaKit source the App names runs both targets",
             [("app/TalariaKit/Sources/TalariaKit/Unmapped.swift", "{}", "{ let x = 1 }")],
             {"TalariaKitTests": ("full", ["TalariaKitTests"]), "TalariaTests": ("full", ["TalariaTests"])}),
            ("a TalariaKit source nothing outside the package names runs no hosted test",
             [("app/TalariaKit/Sources/TalariaKit/Internal.swift", "value = 1", "value = 2")],
             {"TalariaKitTests": ("full", ["TalariaKitTests"]), "TalariaTests": empty}),
            ("the same source runs both targets once a hosted test names it",
             [("app/TalariaKit/Sources/TalariaKit/Internal.swift", "value = 1", "value = 2"),
              ("app/TalariaTests/AlphaHostedTests.swift", "Hosted.other(), 2", "Hosted.other(), Internal().value")],
             {"TalariaKitTests": ("full", ["TalariaKitTests"]), "TalariaTests": ("full", ["TalariaTests"])}),
            ("a member the App names without its type runs both targets",
             [("app/TalariaKit/Sources/TalariaKit/Internal.swift", "let value = 1", "let value = 1\n    let shown = 2")],
             {"TalariaKitTests": ("full", ["TalariaKitTests"]), "TalariaTests": ("full", ["TalariaTests"])}),
            ("an enum case the App names without its type runs both targets",
             [("app/TalariaKit/Sources/TalariaKit/Internal.swift", "let value = 1", "enum State {\n        case hidden, shown\n    }")],
             {"TalariaKitTests": ("full", ["TalariaKitTests"]), "TalariaTests": ("full", ["TalariaTests"])}),
            ("a member another TalariaKit file declares too runs no hosted test",
             [("app/TalariaKit/Sources/TalariaKit/Internal.swift", "let value = 1", "let shown = 2"),
              ("app/TalariaKit/Sources/TalariaKit/Consumer.swift", "struct Consumer {", "struct Consumer {\n    let shown = 3")],
             {"TalariaKitTests": ("full", ["TalariaKitTests"]), "TalariaTests": empty}),
            ("a file-scope value the App names runs both targets",
             [("app/TalariaKit/Sources/TalariaKit/Internal.swift", "struct Internal", "public let shown = 1\nstruct Internal")],
             {"TalariaKitTests": ("full", ["TalariaKitTests"]), "TalariaTests": ("full", ["TalariaTests"])}),
            ("an extension of another file's type runs both targets",
             [("app/TalariaKit/Sources/TalariaKit/Internal.swift", "struct Internal", "extension Int {\n    var twice: Int { self * 2 }\n}\n\nstruct Internal")],
             {"TalariaKitTests": ("full", ["TalariaKitTests"]), "TalariaTests": ("full", ["TalariaTests"])}),
            ("a file-scope line the scanner cannot name runs both targets",
             [("app/TalariaKit/Sources/TalariaKit/Internal.swift", "struct Internal", "infix operator <+>\n\nstruct Internal")],
             {"TalariaKitTests": ("full", ["TalariaKitTests"]), "TalariaTests": ("full", ["TalariaTests"])}),
            ("an App source runs only the hosted target",
             [("app/Talaria/View.swift", "{}", "{ let x = 1 }")],
             {"TalariaKitTests": empty, "TalariaTests": ("full", ["TalariaTests"])}),
            ("whitespace inside a string literal is a change",
             [("app/TalariaKit/Tests/TalariaKitTests/UsesFixtureTests.swift", "            | a |\n", "                | a |\n")],
             {"TalariaKitTests": ("explicit", ["TalariaKitTests/UsesFixtureTests/testIndependent"]), "TalariaTests": empty}),
            ("support XCTest invokes for every test runs its target in full",
             [("app/TalariaTests/Observer.swift", "_ = 1", "_ = 2")],
             {"TalariaKitTests": empty, "TalariaTests": ("full", ["TalariaTests"])}),
            ("comments change nothing", [("app/TalariaTests/Hosted.swift", "        1\n", "        1 // one\n")],
             {"TalariaKitTests": empty, "TalariaTests": empty}),
            ("documentation selects no App test", [("README.md", "Synthetic.", "Synthetic docs.")],
             {"TalariaKitTests": empty, "TalariaTests": empty}),
            ("a mixed diff runs the union",
             [("app/TalariaKit/Tests/TalariaKitTests/LeafTests.swift", "XCTAssertEqual(value + 1, 3)", "XCTAssertEqual(value + 1, 3, \"three\")"),
              ("app/TalariaTests/Hosted.swift", "        2\n", "        0 + 2\n")],
             {"TalariaKitTests": ("explicit", ["TalariaKitTests/LeafTests/testTwo"]),
              "TalariaTests": ("explicit", ["TalariaTests/AlphaHostedTests/testPlain"])}),
        ]
        for name, edits, expected in cases:
            with self.subTest(name):
                self.git("reset", "-q", "--hard", self.base)
                for path, old, new in edits:
                    self.edit(path, old, new)
                self.assertEqual(self.lanes(self.committed()), expected)

    def test_a_test_class_member_reaches_the_tests_that_use_it(self):
        gamma, delta = "app/TalariaTests/GammaHostedTests.swift", "app/TalariaTests/DeltaHostedTests.swift"
        self.write(gamma, """import XCTest

class GammaHostedTests: XCTestCase {
    private let size = 3
    private(set) var title = "gamma"
    let first = 1, second = 2
    private var state = 0

    override func setUp() {
        state = reset()
    }

    func reset() -> Int {
        4
    }

    func render() -> Int {
        measure() + 5
    }

    private func measure() -> Int {
        size + 6
    }

    func orphan() -> Int {
        7
    }

    static func shared() -> Int {
        8
    }

    private let installed = GammaHostedTests.install()
    private lazy var opened = GammaHostedTests.open()
    private let closed: Int = {
        GammaHostedTests.close()
    }()

    private static func install() -> Int {
        9
    }

    private static func open() -> Int {
        10
    }

    private static func close() -> Int {
        11
    }

    func testDraws() {
        XCTAssertEqual(render(), 14)
    }

    func testMeasures() {
        XCTAssertEqual(measure(), 9)
    }

    func testTitle() {
        XCTAssertEqual(title, "gamma")
    }

    func testOpens() {
        XCTAssertEqual(opened + installed + closed, 30)
    }

    private func called() -> Int {
        12
    }

    func testCalled() {
        XCTAssertEqual(called(), 12)
    }

    func testCalls() {
        testCalled()
    }

    func testPlain() {}
}
""")
        self.write(delta, """import XCTest

final class DeltaHostedTests: GammaHostedTests {
    func testInheritedDraw() {
        XCTAssertEqual(render() + extra(), 27)
    }

    func testInheritedCall() {
        testCalled()
    }

    override func testPlain() {
        XCTAssertEqual(extra(), 13)
    }

    private func extra() -> Int {
        13
    }
}

final class EpsilonHostedTests: XCTestCase {
    func testShared() {
        XCTAssertEqual(GammaHostedTests.shared(), 8)
    }

    func testAlone() {
        func render() {}
    }
}
""")
        self.base = self.commit("helpers")
        both = lambda *names: [f"{cls}/{name}" for cls in ("DeltaHostedTests", "GammaHostedTests") for name in names]
        drawn = sorted([*both("testDraws", "testMeasures"), "DeltaHostedTests/testInheritedDraw"])
        # A test that names the class can reach any member other files can name.
        outside = "EpsilonHostedTests/testShared"
        whole = ["DeltaHostedTests", outside, "GammaHostedTests"]
        cases = [
            ("a helper", "measure() + 5", "measure() + 2 + 3",
             sorted([*both("testDraws"), "DeltaHostedTests/testInheritedDraw", outside])),
            ("a private helper behind another helper", "size + 6", "size + 2 + 4", sorted([*drawn, outside])),
            ("a stored property behind both", "size = 3", "size = 1 + 2", sorted([*drawn, outside])),
            ("a property with a private setter", '"gamma"', '"gam" + "ma"', sorted([*both("testTitle"), outside])),
            ("a helper setUp uses", "        4\n", "        2 + 2\n", whole),
            ("a helper that making any test's instance runs", "        9\n", "        4 + 5\n", whole),
            ("a helper behind a closure that making any test's instance runs", "        11\n", "        5 + 6\n", whole),
            ("a helper a lazy property runs", "        10\n", "        4 + 6\n", both("testOpens")),
            ("a stored property whose initial value runs code", "GammaHostedTests.install()", "GammaHostedTests.install() + 0", whole),
            ("a helper behind a test that other tests call", "        12\n", "        6 + 6\n",
             sorted([*both("testCalled", "testCalls"), "DeltaHostedTests/testInheritedCall"])),
            ("a helper an overridden test uses too", "        13\n", "        6 + 7\n",
             ["DeltaHostedTests/testInheritedDraw", "DeltaHostedTests/testPlain"]),
            ("setUp itself", "state = reset()", "state = reset() + 0", whole),
            ("a helper nothing uses", "        7\n", "        3 + 4\n", whole),
            ("a line that declares two properties", "second = 2", "second = 1 + 1", whole),
            ("a conformance that could call any member", "measure() + 5\n    }\n", "measure() + 6\n    }\n}\n\nextension GammaHostedTests: Drawing {\n", whole),
        ]
        for name, old, new, expected in cases:
            with self.subTest(name):
                self.git("reset", "-q", "--hard", self.base)
                self.edit(delta if "overridden" in name else gamma, old, new)
                self.assertEqual(self.lanes(self.committed()), {
                    "TalariaKitTests": ("empty", []), "TalariaTests": ("explicit", [f"TalariaTests/{test}" for test in expected])})

    def test_a_private_declaration_reaches_tests_only_through_its_own_file(self):
        # Swift lets only its own file name a private declaration: a member named like a shared helper's selects only
        # the tests that reach it in that file, or through a declaration the file exposes (TAL-2610).
        gamma, delta = "app/TalariaTests/GammaHostedTests.swift", "app/TalariaTests/DeltaHostedTests.swift"
        self.write(gamma, """import XCTest

final class GammaHostedTests: XCTestCase {
    func testProbe() {
        XCTAssertEqual(Probe().titleMenu(), 3)
    }

    func testPlain() {
        XCTAssertEqual(Shared.value(), 4)
    }
}

private struct Probe {
    func titleMenu() -> Int {
        3
    }
}

enum Shared {
    static func value() -> Int {
        inner()
    }

    private static func inner() -> Int {
        4
    }
}
""")
        self.write(delta, """import XCTest

final class DeltaHostedTests: XCTestCase {
    func testValue() {
        XCTAssertEqual(Shared.value(), 4)
    }
}
""")
        self.base = self.commit("private helpers")
        cases = [
            ("a private type's member reaches its file's callers only", "        3\n", "        1 + 2\n",
             ["TalariaTests/GammaHostedTests/testProbe"]),
            ("a private member reaches other files through what its file exposes", "        4\n", "        2 + 2\n",
             ["TalariaTests/DeltaHostedTests/testValue", "TalariaTests/GammaHostedTests/testPlain"]),
        ]
        for name, old, new, expected in cases:
            with self.subTest(name):
                self.git("reset", "-q", "--hard", self.base)
                self.edit(gamma, old, new)
                self.assertEqual(self.lanes(self.committed()),
                                 {"TalariaKitTests": ("empty", []), "TalariaTests": ("explicit", expected)})

    def test_a_many_line_change_scans_each_name_set_once(self):
        # Every changed line inside one helper seeds the same names, so the reach fixpoint runs once for them (TAL-2473).
        self.edit("app/TalariaTests/Hosted.swift", "        1\n", "        0 +\n            0 +\n            0 +\n            1\n")
        head = self.commit("change")
        options = [f"--base={self.base}", f"--head={head}", "--merge-base", "--app-plan", "json"]
        expected = self.plan(*options[:-2])
        sys.path.insert(0, str(SCRIPT.parent))
        self.addCleanup(sys.path.remove, str(SCRIPT.parent))
        import app_test_plan
        scans, reach = [], app_test_plan.Universe.reach

        def counted(universe, names):
            scans.append((universe.target, frozenset(names)))
            return reach(universe, names)

        output, directory = io.StringIO(), os.getcwd()
        os.chdir(self.root)
        self.addCleanup(os.chdir, directory)
        with mock.patch.object(app_test_plan.Universe, "reach", counted), mock.patch.object(sys, "argv", [str(SCRIPT), *options]), \
                mock.patch.dict(os.environ, self.env), redirect_stdout(output):
            routing.main()
        self.assertEqual(json.loads(output.getvalue()), expected)
        self.assertIn(("TalariaTests", frozenset({"titleMenu"})), scans)
        self.assertEqual([scan for scan, count in Counter(scans).items() if count > 1], [])

    def test_unlabelled_pr_limits_a_full_hosted_lane_to_changed_methods(self):
        self.edit("app/Talaria/View.swift", "{}", "{ let x = 1 }")
        self.edit("app/TalariaTests/AlphaHostedTests.swift", "XCTAssertEqual(Hosted.other(), 2)",
                  "XCTAssertEqual(Hosted.other(), 1 + 1)")
        head = self.commit("view and hosted test")
        options = (f"--base={self.base}", f"--head={head}", "--merge-base")
        full = self.plan(*options)["lanes"]["TalariaTests"]
        selected = self.plan(*options, "--unlabelled-pr")["lanes"]["TalariaTests"]
        self.assertEqual((full["mode"], full["identifiers"]), ("full", ["TalariaTests"]))
        self.assertEqual((selected["mode"], selected["identifiers"]),
                         ("explicit", ["TalariaTests/AlphaHostedTests/testPlain"]))

    def test_unlabelled_pr_keeps_an_explicit_hosted_lane(self):
        self.edit("app/TalariaTests/Hosted.swift", "        1\n", "        0 + 1\n")
        head = self.commit("hosted helper")
        options = (f"--base={self.base}", f"--head={head}", "--merge-base")
        pull = self.plan(*options, "--unlabelled-pr")
        ordinary = self.plan(*options)
        self.assertEqual(pull["lanes"]["TalariaTests"]["mode"], "explicit")
        self.assertEqual(pull["lanes"], ordinary["lanes"])

    def test_local_changes_plan_exactly_as_the_committed_diff(self):
        # Staged, unstaged and untracked changes together: the local dry run and CI's committed diff agree.
        self.edit("app/TalariaKit/Tests/TalariaKitTests/LeafTests.swift", "XCTAssertEqual(value, 2)", "XCTAssertEqual(value, 2, \"two\")")
        self.git("add", "app/TalariaKit/Tests/TalariaKitTests/LeafTests.swift")
        self.edit("app/TalariaTests/Hosted.swift", "        1\n", "        0 + 1\n")
        self.write("app/TalariaKit/Tests/TalariaKitTests/NewTests.swift",
                   "import XCTest\n\nfinal class NewTests: XCTestCase {\n    func testNew() {}\n}\n")
        local = self.plan("--local", f"--base={self.base}")
        committed = self.committed()
        self.assertEqual(local["lanes"], committed["lanes"])
        self.assertEqual(self.lanes(local)["TalariaKitTests"],
                         ("explicit", ["TalariaKitTests/LeafTests/testOne", "TalariaKitTests/NewTests"]))

    def test_renames_and_deletions_run_only_tests_present_at_the_tested_revision(self):
        self.edit("app/TalariaKit/Tests/TalariaKitTests/LeafTests.swift", "func testTwo()", "func testSecond()")
        (self.root / "app/TalariaKit/Tests/TalariaKitTests/UsesFixtureTests.swift").unlink()
        self.git("mv", "app/TalariaKit/Tests/TalariaKitTests/MathTests.swift", "app/TalariaKit/Tests/TalariaKitTests/FormatTests.swift")
        self.edit("app/TalariaKit/Tests/TalariaKitTests/FormatTests.swift", "class MathTests", "class FormatTests")
        self.assertEqual(self.lanes(self.committed())["TalariaKitTests"],
                         ("explicit", ["TalariaKitTests/FormatTests", "TalariaKitTests/LeafTests/testSecond"]))

    def test_uncertainty_runs_the_affected_targets_in_full_with_its_reason(self):
        cases = [
            # A new consumer the rule's review never saw makes the rule stale.
            ("app/TalariaKit/Sources/TalariaKit/Late.swift", "struct Late { let x = Formatter() }\n",
             "app/TalariaKit/Sources/TalariaKit/Formatter.swift", '"x"', '"y"', "rule formatter is stale"),
            # A test file the scanner cannot read.
            ("app/TalariaTests/Broken.swift", "final class Broken: XCTestCase { func testX() { \n",
             "app/TalariaTests/Hosted.swift", "        1\n", "        0 + 1\n", "unbalanced braces"),
        ]
        base = self.base
        for added, text, path, old, new, reason in cases:
            with self.subTest(reason):
                self.git("reset", "-q", "--hard", base)
                self.git("clean", "-qfd")
                self.base = base
                self.write(added, text)
                if added.startswith("app/TalariaTests/"):
                    self.base = self.commit("an unreadable test file")
                self.edit(path, old, new)
                plan = self.committed()
                full = [target for target, lane in plan["lanes"].items() if lane["mode"] == "full"]
                self.assertIn("TalariaTests", full)
                self.assertTrue(any(reason in why for lane in plan["lanes"].values() for why in lane["reasons"]), plan)
        # A base that cannot be read: every suite and both targets in full.
        unavailable = self.plan("--base=0123456789012345678901234567890123456789", "--head=HEAD")
        self.assertEqual({lane["mode"] for lane in unavailable["lanes"].values()}, {"full"})

    def test_a_rule_that_lists_a_method_is_stale_once_another_method_reaches_its_files(self):
        ownership = json.loads(SOURCES[app_plan.OWNERSHIP])
        ownership["rules"][0]["tests"] = ["TalariaKitTests/MathTests", "TalariaTests/MathTests/testRenders"]
        self.write(app_plan.OWNERSHIP, json.dumps(ownership))
        self.base = self.commit("a rule by method")
        self.edit("app/TalariaKit/Sources/TalariaKit/Formatter.swift", '"x"', '"y"')
        listed = self.committed()
        self.assertEqual(self.lanes(listed), {"TalariaKitTests": ("explicit", ["TalariaKitTests/MathTests"]),
                                              "TalariaTests": ("explicit", ["TalariaTests/MathTests/testRenders"])})
        self.edit("app/TalariaTests/MathTests.swift", "    func testRenders() {",
                  "    private func text() -> String { Formatter().format() }\n\n"
                  "    func testText() { XCTAssertEqual(text(), \"y\") }\n\n    func testRenders() {")
        late = self.committed()
        self.assertEqual(self.lanes(late)["TalariaTests"], ("full", ["TalariaTests"]))
        self.assertIn("TalariaTests/MathTests/testText reaches it but is not a listed test", " ".join(late["lanes"]["TalariaTests"]["reasons"]))

    def test_fixture_decode_references_select_the_package_decoder_only(self):
        root = SCRIPT.resolve().parent.parent
        for path in (app_plan.OWNERSHIP, "app/TalariaKit/Tests/TalariaKitTests/ContractFixtureDecodeTests.swift"):
            self.write(path, (root / path).read_text())
        self.base = self.commit("fixture decoder and ownership")
        self.write("app/TalariaKit/Tests/FixtureDecodeReferences/example.txt", "decoded\n")
        self.assertEqual(self.lanes(self.committed()), {
            "TalariaKitTests": ("explicit", ["TalariaKitTests/ContractFixtureDecodeTests"]),
            "TalariaTests": ("empty", [])})

    def test_changed_contract_fixture_selects_the_tests_that_read_it(self):
        reader, other = "app/TalariaTests/ReaderHostedTests.swift", "app/TalariaTests/OtherHostedTests.swift"
        self.write(other, """import XCTest

final class OtherHostedTests: XCTestCase {
    func testOther() { _ = Visible.shared }
}
""")
        read = 'sharedContractFixture("web-session")'
        plain = "    func testPlain() {}\n"
        cases = [
            ("a test method", f"    func testReads() throws {{ _ = try {read} }}\n{plain}", "", ["ReaderHostedTests/testReads"]),
            ("a private helper two tests use",
             f"    private func load() throws {{ _ = try {read} }}\n    func testOne() throws {{ try load() }}\n"
             f"    func testTwo() throws {{ try load() }}\n{plain}", "", ["ReaderHostedTests/testOne", "ReaderHostedTests/testTwo"]),
            ("a private stored property with a closure",
             f"    private lazy var session = {{ try? {read} }}()\n    func testUses() {{ _ = session }}\n{plain}", "", ["ReaderHostedTests/testUses"]),
            # A private type's init runs where the type is named, here behind another private type's init.
            ("a private type behind another", f"    func testServes() throws {{ _ = try Server() }}\n{plain}",
             f"private struct Server {{\n    init() throws {{ _ = try Recorded() }}\n}}\n\n"
             f"private struct Recorded {{\n    init() throws {{ _ = try {read} }}\n}}\n", ["ReaderHostedTests/testServes"]),
            # Making any test's instance runs the helper.
            ("a private helper behind a stored property",
             f"    private static func load() -> Data? {{ try? {read} }}\n    private let session = load()\n"
             f"    func testUses() {{ _ = session }}\n    func testLoads() {{ _ = Self.load() }}\n{plain}", "", ["ReaderHostedTests"]),
            ("a private helper behind a file-scope value",
             f"    func testUses() {{ _ = recorded }}\n    func testLoads() {{ _ = load() }}\n{plain}",
             f"private let recorded = load()\n\nprivate func load() -> Data? {{ try? {read} }}\n", ["ReaderHostedTests"]),
            ("a visible type's private init", plain,
             f"struct Visible {{\n    static let shared = try? Visible()\n    private init() throws {{ _ = try {read} }}\n}}\n",
             ["OtherHostedTests/testOther"]),
            ("setUp", f"    override func setUpWithError() throws {{ _ = try {read} }}\n{plain}", "", ["ReaderHostedTests"]),
            ("a helper other files can name",
             f"    func load() throws {{ _ = try {read} }}\n    func testUses() throws {{ try load() }}\n{plain}", "", ["ReaderHostedTests"]),
            ("a private helper nothing uses", f"    private func load() throws {{ _ = try {read} }}\n{plain}", "", ["ReaderHostedTests"]),
        ]
        base = self.commit("hosted reader")
        for name, members, helpers, tests in cases:
            with self.subTest(name):
                self.git("reset", "-q", "--hard", base)
                self.write(reader, f"import XCTest\n\nfinal class ReaderHostedTests: XCTestCase {{\n{members}}}\n\n{helpers}")
                self.base = self.commit(name)
                self.write("contracts/fixtures/web-session.json", "{}\n")
                self.assertEqual(self.lanes(self.committed())["TalariaTests"], ("explicit", [f"TalariaTests/{test}" for test in tests]))
        with self.subTest("a type other files can name, outside every test class"):
            self.git("reset", "-q", "--hard", base)
            self.write(reader, f"struct Visible {{\n    init() throws {{ _ = try {read} }}\n}}\n")
            self.base = self.commit("visible type")
            self.write("contracts/fixtures/web-session.json", "{}\n")
            self.assertEqual(self.lanes(self.committed())["TalariaTests"], ("full", ["TalariaTests"]))

    def test_changed_contract_fixture_selects_an_inherited_reader_in_every_subclass(self):
        self.edit("app/TalariaKit/Tests/TalariaKitTests/BaseCase.swift", "class BaseCase: XCTestCase {\n",
                  'class BaseCase: XCTestCase {\n    func testReads() throws { _ = try sharedContractFixture("web-session") }\n\n')
        self.base = self.commit("inherited reader")
        self.write("contracts/fixtures/web-session.json", "{}\n")
        self.assertEqual(self.lanes(self.committed())["TalariaKitTests"], (
            "explicit", sorted([*CONTRACT_PROOF, "TalariaKitTests/BaseCase/testReads", "TalariaKitTests/DerivedTests/testReads"])))

    def test_shared_fixture_selects_readers_in_both_targets(self):
        self.edit("app/TalariaKit/Tests/TalariaKitTests/UsesFixtureTests.swift",
                  "SharedFixture.make()", 'fixture("web-session")')
        self.edit("app/TalariaTests/AlphaHostedTests.swift",
                  "SharedFixture.make()", 'read("contracts/fixtures/web-session.json")')
        self.edit("app/TalariaTests/BetaHostedTests.swift", "Hosted.viaMenu()", 'fixture("web-session")')
        self.base = self.commit("package and hosted readers")
        self.write("contracts/fixtures/web-session.json", "{}\n")
        self.assertEqual(self.lanes(self.committed()), {
            "TalariaKitTests": ("explicit", [*CONTRACT_PROOF, "TalariaKitTests/UsesFixtureTests/testMakes"]),
            "TalariaTests": ("explicit", ["TalariaTests/AlphaHostedTests/testFixture",
                                          "TalariaTests/BetaHostedTests/testThroughHelper"])})

    def test_unresolved_contract_fixture_widens_the_package_lane(self):
        self.write("contracts/fixtures/unknown.json", "{}\n")
        self.assertEqual(self.lanes(self.committed()), {
            "TalariaKitTests": ("full", ["TalariaKitTests"]),
            "TalariaTests": ("empty", [])})

    def test_a_web_change_runs_the_contract_proof_only_with_its_fixture(self):
        self.write("app/TalariaKit/Tests/TalariaKitTests/APIClientSessionListTests.swift", """
final class APIClientSessionListTests: XCTestCase {
    func testLive() throws { _ = try supplied ?? sharedContractFixture("live-responses") }
}
""")
        self.base = self.commit("the reader of Web's recorded responses")
        self.write("web/packages/server/src/x.ts", "export const x = 1;\n")
        self.assertEqual(self.lanes(self.committed()), {"TalariaKitTests": ("empty", []), "TalariaTests": ("empty", [])})
        self.write("contracts/fixtures/live-responses.json", "{}\n")
        self.assertEqual(self.lanes(self.committed()), {
            "TalariaKitTests": ("explicit", ["TalariaKitTests/APIClientSessionListTests/testLive", *CONTRACT_PROOF]),
            "TalariaTests": ("empty", [])})

    def ci_outputs(self, head, *options, base=None):
        result = subprocess.run([sys.executable, str(SCRIPT), f"--base={base or self.base}", f"--head={head}", "--merge-base",
                                 "--app-plan", *options], cwd=self.root, env=self.env, text=True, capture_output=True, check=True)
        return dict(line.split("=", 1) for line in result.stdout.splitlines())

    def test_package_tests_alone_skip_the_app_build(self):
        tests, kit, project = "app/TalariaKit/Tests/TalariaKitTests/", "app/TalariaKit/", app_plan.PROJECT
        leaf, reached = tests + "LeafTests.swift", ["TalariaKitTests/LeafTests/testOne"]
        edited = {leaf: SOURCES[leaf].replace("XCTAssertEqual(value, 2)", "XCTAssertEqual(value, 1 + 1)")}
        package, full = {"contract_decode"}, ["TalariaKitTests"]
        listed = self.project()
        # The base's project, the changed files (None: deleted), the selected suites and the package tests that run.
        for name, base_project, changes, suites, lane in (
            ("one package test", listed, edited, package, reached),
            ("beside documentation", listed, {**edited, "README.md": "Changed.\n"}, package, reached),
            # No test reaches these; the contract proof keeps the job compiling the package.
            ("a deleted package test", listed, {tests + "UsesFixtureTests.swift": None}, package, CONTRACT_PROOF),
            ("a comment", listed, {leaf: SOURCES[leaf] + "// done\n"}, package, CONTRACT_PROOF),
            ("a file the project compiles", listed, {tests + "Support/SharedFixture.swift": "enum SharedFixture {}\n"},
             {"app"} | CONTRACT_SUITES, None),
            ("the package manifest", listed, {kit + "Package.swift": "let package = 1\n"}, {"app"} | CONTRACT_SUITES, full),
            ("a package source", listed, {kit + "Sources/TalariaKit/Unmapped.swift": "struct Unmapped { let x = 1 }\n"}, {"app"}, full),
            ("beside an App source", listed, {**edited, "app/Talaria/View.swift": "struct View { let x = 1 }\n"}, {"app"}, reached),
            ("beside the project", listed, {**edited, project: listed + "\n"}, {"app"}, reached),
            ("a folder the project builds", self.project(tests.removeprefix("app/")), edited, {"app"}, None),
            ("no project", None, edited, {"app"}, None),
            ("an unreadable project", "<<<<<<<\n", edited, {"app"}, None),
        ):
            with self.subTest(name):
                self.git("reset", "-q", "--hard", self.base)
                if base_project != listed:
                    self.apply({project: base_project})
                    self.commit("project")
                self.apply(changes)
                outputs = self.ci_outputs(self.commit("change"), base="HEAD~1")
                self.assertEqual({suite for suite in ALL if outputs[suite] == "true"}, suites)
                if lane:
                    self.assertEqual(json.loads(outputs["app_plan"])["lanes"][app_plan.PACKAGE]["identifiers"], lane)

    def apply(self, changes):
        for path, text in changes.items():
            if text is None:
                (self.root / path).unlink()
            else:
                self.write(path, text)

    def test_the_project_the_jobs_build_decides_whether_a_package_test_needs_the_app(self):
        # main started compiling the file after the pull request branched: its head's project does not name it, and the
        # merge its jobs test does.
        leaf = "app/TalariaKit/Tests/TalariaKitTests/LeafTests.swift"
        self.write(leaf, SOURCES[leaf] + "// done\n")
        head = self.commit("change")
        self.write(app_plan.PROJECT, self.project(leaf.removeprefix("app/")))
        self.commit("merge")
        self.assertEqual(self.ci_outputs(head)["app"], "false")
        self.assertEqual(self.ci_outputs(head, "--tested-worktree")["app"], "true")

    def test_a_pass_without_the_app_build_never_covers_one(self):
        leaf = "app/TalariaKit/Tests/TalariaKitTests/LeafTests.swift"
        self.write(leaf, SOURCES[leaf].replace("XCTAssertEqual(value, 2)", "XCTAssertEqual(value, 1 + 1)"))
        outputs = self.ci_outputs(self.commit("change"))
        needs = {job: {"result": "skipped"} for job in routing.JOBS}
        needs.update(changes={"result": "success", "outputs": outputs}, tooling={"result": "success"})
        with self.assertRaises(ValueError):
            routing.check_results(needs)
        needs["app"]["result"] = "success"
        routing.check_results(needs)
        with mock.patch.dict(os.environ, GITHUB_RUN_ID="42", GITHUB_RUN_ATTEMPT="1"):
            receipt = ci_passes.record(outputs, ALL, RAW_MERGE)
        self.assertEqual(receipt["suites"], {"contract_decode": "lean"})
        # The same tree on main, whose longer range also holds an App change.
        lanes = json.loads(outputs["app_plan"])["lanes"]
        with redirect_stderr(io.StringIO()), mock.patch.dict(os.environ, GITHUB_REPOSITORY="MaudeCode/talaria"), \
                mock.patch.multiple(ci_passes, lookup=lambda *_: receipt, pulls=lambda *_: [1], git=lambda *_: receipt["tree"]):
            reused = ci_passes.reuse({"app", "app_package"}, lanes, self.base, ALL, "HEAD", routing.reached)
        self.assertEqual(reused, {"app_package"})

    def test_ci_outputs_carry_each_lane_and_the_plan(self):
        self.edit("app/Talaria/View.swift", "{}", "{ let x = 1 }")
        head = self.commit("view")
        result = subprocess.run([os.sys.executable, str(SCRIPT), f"--base={self.base}", f"--head={head}", "--merge-base",
                                 "--app-plan"], cwd=self.root, env=self.env, text=True, capture_output=True, check=True)
        outputs = dict(line.split("=", 1) for line in result.stdout.splitlines())
        self.assertEqual((outputs["app"], outputs["app_package"], outputs["app_hosted"]),
                         ("true", "empty", "full"))
        self.assertEqual(json.loads(outputs["app_plan"])["lanes"]["TalariaTests"]["mode"], "full")
        self.assertIn("app/Talaria/View.swift: no reviewed rule bounds its consumers.", result.stderr)


FRONTEND = "web/packages/frontend/"
BROWSER_SOURCES = {
    "src/main.tsx": "export const x = 1\n",
    "src/test/fixtures.ts": "export const session = {}\n",
    "src/i18n/runtime.test.ts": "import { x } from '../main'\n",
    "src/lib/shared.test.ts": "export const shared = 1\n",
    "playwright.config.ts": "export default { testDir: './e2e', globalSetup: './e2e/global-setup.ts' }\n",
    "e2e/global-setup.ts": "export default async () => {}\n",
    "e2e/fixtures.ts": "export { session } from '../src/test/fixtures'\n",
    "e2e/approval-card.spec.ts": "import { session } from './fixtures'\n",
    "e2e/composer.spec.ts": "import { test } from '@playwright/test'\n",
    "e2e/shared.spec.ts": "export const s = 1\n",
    "e2e/uses-shared.spec.ts": "import { s } from './shared.spec'\n",
    "e2e/uses-unit.spec.ts": "import { shared } from '../src/lib/shared.test.js'\n",
}


class ReachCostTests(unittest.TestCase):
    def test_the_reach_fixpoint_builds_no_pattern(self):
        # Each pass classifies every declaration. A pattern built from each test method's name missed re's cache
        # millions of times on a hundred-file diff and ran the detect job past its time limit (TAL-3015).
        universe = app_plan.Universe("TalariaTests", {"app/TalariaTests/FooTests.swift": """import XCTest
enum Helper { static func value() -> Int { 1 } }
final class FooTests: XCTestCase {
    func testValue() { XCTAssertEqual(Helper.value(), 1) }
    func testOther() { XCTAssertTrue(true) }
}
"""})
        with mock.patch.object(app_plan, "re", spec=[]):
            self.assertEqual(universe.reach({"value"}), {"TalariaTests/FooTests/testValue"})


class NativeDuoTests(unittest.TestCase):
    """The hosted tests only a native iPhone Duo runs, and the Duo shard's share of a lane (TAL-1456)."""

    SOURCES = {"app/TalariaTests/BarTests.swift": """import XCTest
final class BarTests: XCTestCase {
    func testReadsTheBar() { XCTAssertEqual(window.traitCollection.verticalBarEdge, .leading) }
    func testKnown() { XCTAssertEqual(window.traitCollection.verticalBarEdge, .trailing) }
    func testPlain() { XCTAssertTrue(true) }
}
""", "app/TalariaTests/ArrangedTests.swift": """import XCTest
final class ArrangedTests: XCTestCase {
    private func arranged() throws {
        guard #available(iOS 27.1, *) else { throw XCTSkip("Needs iOS 27.1") }
    }
    func testArranged() throws { try arranged() }
    func testOlderRuntime() throws { guard #available(iOS 27.0, *) else { throw XCTSkip("Needs iOS 27") } }
    func testNoSkip() { guard #available(iOS 27.1, *) else { return } }
}
"""}

    def setUp(self):
        self.universe = app_plan.Universe("TalariaTests", self.SOURCES)
        known = {"TalariaTests/BarTests/testKnown": "TAL-1"}
        patcher = mock.patch.object(app_plan, "DUO_KNOWN_FAILURES", known)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_the_bar_requires_a_duo_but_runtime_guards_do_not(self):
        self.assertEqual(sorted(app_plan.native_duo(self.universe)), [
            "TalariaTests/BarTests/testKnown", "TalariaTests/BarTests/testReadsTheBar"])

    def test_the_duo_shard_takes_the_lanes_native_tests_and_leaves_out_known_failures(self):
        cases = [
            ("a full lane", ["TalariaTests"], ["TalariaTests/BarTests/testReadsTheBar"],
             {"TalariaTests/BarTests/testKnown": "TAL-1"}),
            ("a class", ["TalariaTests/ArrangedTests"], [], {}),
            ("a native method", ["TalariaTests/BarTests/testReadsTheBar"], ["TalariaTests/BarTests/testReadsTheBar"], {}),
            ("only a known failure", ["TalariaTests/BarTests/testKnown"], [], {"TalariaTests/BarTests/testKnown": "TAL-1"}),
            ("an unrelated test", ["TalariaTests/BarTests/testPlain", "TalariaTests/ArrangedTests/testNoSkip"], [], {}),
        ]
        for name, lane, planned, left_out in cases:
            with self.subTest(name):
                self.assertEqual(app_plan.duo_selection(self.universe, lane), (planned, left_out))

    def test_a_known_failure_the_tree_no_longer_has_is_stale(self):
        with mock.patch.object(app_plan, "DUO_KNOWN_FAILURES", {"TalariaTests/BarTests/testGone": "TAL-1"}), \
                self.assertRaisesRegex(app_plan.Uncertain, "testGone .TAL-1. is not in the tested tree"):
            app_plan.duo_selection(self.universe, ["TalariaTests/BarTests"])


class BrowserPlanTests(unittest.TestCase):
    """The pull request's Playwright plan on a synthetic frontend package (TAL-2391)."""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="talaria-browser-plan-")
        self.root = Path(self.directory.name)
        self.env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        for path, text in BROWSER_SOURCES.items():
            self.write(FRONTEND + path, text)
        self.write("web/packages/server/src/x.ts", "export const y = 1\n")
        self.git("init", "-b", "main")
        self.base = self.commit("base")

    def tearDown(self):
        self.directory.cleanup()

    write = AppPlanTests.write
    git = AppPlanTests.git
    commit = AppPlanTests.commit

    def plan_outputs(self, *options):
        if not options:
            options = (f"--base={self.base}", f"--head={self.commit('change')}", "--merge-base")
        result = subprocess.run([os.sys.executable, str(SCRIPT), *options, "--browser-plan"], cwd=self.root,
                                env=self.env, text=True, capture_output=True, check=True)
        return dict(line.split("=", 1) for line in result.stdout.splitlines()), result.stderr

    def plan(self, *options):
        outputs, stderr = self.plan_outputs(*options)
        return outputs["web_e2e"], outputs["web_browser"], json.loads(outputs["web_browser_specs"]), stderr

    def test_changes_choose_no_browser_job_their_specs_or_every_shard(self):
        imported = "is imported by " + FRONTEND
        cases = [
            ("a Vitest test alone starts no browser job", {"src/i18n/runtime.test.ts": "// edited\n"}, ("none", []), None),
            ("a spec alone runs that file", {"e2e/approval-card.spec.ts": "// edited\n"},
             ("specs", ["e2e/approval-card.spec.ts"]), None),
            ("a mixed diff runs the union", {"src/i18n/runtime.test.ts": "// edited\n", "e2e/composer.spec.ts": "// edited\n",
                                             "e2e/approval-card.spec.ts": "// edited\n", "../../../changelog.d/TAL-1.json": "{}\n"},
             ("specs", ["e2e/approval-card.spec.ts", "e2e/composer.spec.ts"]), None),
            ("a spec name with regular-expression characters", {"e2e/a+b (1)[x].spec.ts": "// new\n"},
             ("specs", ["e2e/a+b (1)[x].spec.ts"]), None),
            ("a spec another spec imports is shared, and still runs", {"e2e/shared.spec.ts": "// edited\n"},
             ("full", ["e2e/shared.spec.ts"]),
             imported + "e2e/uses-shared.spec.ts"),
            ("a Vitest file a spec imports is a browser input", {"src/lib/shared.test.ts": "// edited\n"}, ("full", []),
             imported + "e2e/uses-unit.spec.ts"),
            ("an e2e helper", {"e2e/fixtures.ts": "// edited\n"}, ("full", []), "e2e/fixtures.ts reaches the browser suite"),
            ("global setup", {"e2e/global-setup.ts": "// edited\n"}, ("full", []), "reaches the browser suite"),
            ("the Playwright config", {"playwright.config.ts": "// edited\n"}, ("full", []), "reaches the browser suite"),
            ("test support the specs load", {"src/test/fixtures.ts": "// edited\n"}, ("full", []), "reaches the browser suite"),
            ("application code", {"src/main.tsx": "// edited\n"}, ("full", []), "reaches the browser suite"),
            # Only a full run runs the shards (TAL-2828), so a pull request still runs the specs it changed.
            ("a spec beside application code still runs", {"src/main.tsx": "// edited\n", "e2e/composer.spec.ts": "// edited\n"},
             ("full", ["e2e/composer.spec.ts"]), "reaches the browser suite"),
            ("server code", {"../server/src/x.ts": "// edited\n"}, ("full", []), "reaches the browser suite"),
            (f"more than {MAX_SPECS} specs", {f"e2e/new-{index}.spec.ts": "// new\n" for index in range(MAX_SPECS + 1)},
             ("full", sorted(f"e2e/new-{index}.spec.ts" for index in range(MAX_SPECS + 1))), "changed specs"),
        ]
        for name, edits, expected, reason in cases:
            with self.subTest(name):
                self.git("reset", "-q", "--hard", self.base)
                self.git("clean", "-qfd")
                for path, text in edits.items():
                    self.write(FRONTEND + path, text)
                e2e, mode, specs, log = self.plan()
                self.assertEqual((e2e, mode, specs), ("true", *expected))
                if reason:
                    self.assertIn(reason, log)

    def test_browser_spec_batches_deal_the_changed_specs_to_a_few_jobs(self):
        def specs(count):
            return sorted(f"e2e/spec-{index:03}.spec.ts" for index in range(count))

        def edits(count):
            return {path: "// new\n" for path in specs(count)}

        cases = [
            ("no changed specs produces no batches", {"src/i18n/runtime.test.ts": "// edited\n"}, []),
            ("10 specs produce one batch", edits(10), [("1/1", 1, specs(10))]),
            ("more than 10 specs beside application code still keep every batch", {"src/main.tsx": "// edited\n", **edits(11)},
             [("1/2", 1, specs(11)[::2]), ("2/2", 2, specs(11)[1::2])]),
            # Four jobs take up to 96 specs; past that each job keeps to the 24 its timeout holds (TAL-3627).
            ("41 specs stay in four batches", edits(41), [(f"{n}/4", n, specs(41)[n - 1::4]) for n in range(1, 5)]),
            ("97 specs need a fifth batch", edits(97), [(f"{n}/5", n, specs(97)[n - 1::5]) for n in range(1, 6)]),
        ]
        for name, edits, expected_batches in cases:
            with self.subTest(name):
                self.git("reset", "-q", "--hard", self.base)
                self.git("clean", "-qfd")
                for path, text in edits.items():
                    self.write(FRONTEND + path, text)
                outputs, _ = self.plan_outputs()
                self.assertIn("web_browser_spec_batches", outputs)
                # web-verify.yml expands these matrix entries as they are, and its web-browser action reads specs as JSON text.
                entries = json.loads(outputs["web_browser_spec_batches"])
                self.assertEqual([(entry["batch"], entry["index"], json.loads(entry["specs"])) for entry in entries],
                                 expected_batches)
                self.assertEqual(json.loads(outputs["web_browser_specs"]), sorted(s for _, _, batch in expected_batches for s in batch))

    def test_renamed_and_deleted_specs_run_only_what_the_tested_revision_has(self):
        self.git("mv", FRONTEND + "e2e/approval-card.spec.ts", FRONTEND + "e2e/approval-panel.spec.ts")
        self.assertEqual(self.plan()[1:3], ("specs", ["e2e/approval-panel.spec.ts"]))
        self.git("rm", "-q", FRONTEND + "e2e/composer.spec.ts")
        self.base = self.git("rev-parse", "HEAD")
        self.assertEqual(self.plan()[1:3], ("none", []))

    def test_uncertainty_runs_every_shard(self):
        # A computed import in the browser suite could load any spec.
        self.write(FRONTEND + "e2e/fixtures.ts", "export const load = (name) => import(name)\n")
        self.base = self.commit("computed")
        self.write(FRONTEND + "e2e/approval-card.spec.ts", "// edited\n")
        _, mode, specs, log = self.plan()
        self.assertEqual((mode, specs), ("full", ["e2e/approval-card.spec.ts"]))
        self.assertIn("loads a module by a computed name", log)
        # A base that cannot be read, and a run with no diff, plan every shard too.
        self.assertEqual(self.plan("--base=0123456789012345678901234567890123456789", "--head=HEAD")[1], "full")
        self.assertEqual(self.plan("--base=HEAD", "--head=HEAD")[1], "full")

    def test_local_changes_plan_as_the_committed_diff(self):
        self.write(FRONTEND + "e2e/approval-card.spec.ts", "// staged\n")
        self.git("add", "-A")
        self.write(FRONTEND + "e2e/composer.spec.ts", "// unstaged\n")
        self.write(FRONTEND + "e2e/added.spec.ts", "// untracked\n")
        local = self.plan("--local", f"--base={self.base}")
        self.assertEqual(local[1:3], ("specs", ["e2e/added.spec.ts", "e2e/approval-card.spec.ts", "e2e/composer.spec.ts"]))
        self.assertEqual(self.plan()[1:3], local[1:3])

    def test_filters_match_exactly_the_selected_files(self):
        for path in ("e2e/a+b (1)[x].spec.ts", "e2e/xa+b (1)[x].spec.ts", "e2e/sub/e2e/a.spec.ts", "e2e/a.spec.ts",
                     "e2e/fixtures.ts"):
            self.write(path, "")
        root = os.path.realpath(self.root)
        selected = ["e2e/a+b (1)[x].spec.ts", "e2e/a.spec.ts"]
        filters = browser.filters(self.root, selected)
        files = [f"{root}/{path}" for path in ("e2e/a+b (1)[x].spec.ts", "e2e/xa+b (1)[x].spec.ts", "e2e/sub/e2e/a.spec.ts",
                                               "e2e/a.spec.ts")]
        # Playwright reads /pattern/ with no flags as one case-sensitive regular expression over the absolute path.
        matched = [[file for file in files if re.search(pattern[1:-1], file)] for pattern in filters]
        self.assertEqual(matched, [[files[0]], [files[3]]])
        for specs in ([], ["e2e/missing.spec.ts"], ["e2e/fixtures.ts"], ["e2e/../e2e/a.spec.ts"], ["e2e/a.spec.ts"] * 2):
            with self.subTest(specs=specs), self.assertRaises(ValueError):
                browser.filters(self.root, specs)

    def test_receipts_require_every_selected_spec_on_every_project_and_nothing_else(self):
        def report(*suites):
            path = self.root / "report.xml"
            path.write_text("<testsuites>" + "".join(
                f'<testsuite name="{name}" hostname="{project}" tests="{tests}" skipped="{skipped}"/>'
                for name, project, tests, skipped in suites) + "</testsuites>")
            return path
        specs = ["e2e/approval-card.spec.ts"]
        # A test the mobile project skips still reports its case.
        self.assertEqual(browser.receipts(report(("approval-card.spec.ts", "desktop", 2, 0),
                                                 ("approval-card.spec.ts", "mobile", 2, 2)), specs), 4)
        failures = [
            ("a missing project", [("approval-card.spec.ts", "desktop", 2, 0)], "ran no test on mobile"),
            ("no case on a project", [("approval-card.spec.ts", "desktop", 2, 0), ("approval-card.spec.ts", "mobile", 0, 0)],
             "ran no test on mobile"),
            ("an unselected file", [("approval-card.spec.ts", "desktop", 1, 0), ("approval-card.spec.ts", "mobile", 1, 0),
                                    ("composer.spec.ts", "desktop", 1, 0)], "composer.spec.ts on desktop was not selected"),
            ("no case at all", [], "ran no test on desktop"),
        ]
        for name, suites, message in failures:
            with self.subTest(name), self.assertRaisesRegex(ValueError, re.escape(message)):
                browser.receipts(report(*suites), specs)


if __name__ == "__main__":
    unittest.main()
