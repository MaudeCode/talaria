#!/usr/bin/env python3
"""Route PR and push diffs to affected suites; uncertainty runs every suite."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys



SUITES = {"app", "app_checks", "app_macos_tooling", "web_server", "web_frontend", "web_e2e", "web_sidecar", "web_agent_image", "docker",
          "relay", "contracts", "contract_decode", "tooling"}
# web_frontend is the frontend's own checks: lint, typecheck, Vitest and build. web_e2e is Playwright, which also drives
# the built server, so server and Sidecar changes select it alone; server-checks typechecks its specs (TAL-3623).
FRONTEND = {"web_frontend", "web_e2e"}
# The two halves of the App/Web contract check (TAL-3626): `contracts` probes Web on Linux and holds its responses to
# contracts/fixtures/live-responses.json; `contract_decode` decodes that fixture in TalariaKit on a Mac. A Web change
# needs only the probe: one that alters a response must also change the fixture, which selects both.
CONTRACT_SUITES = {"contracts", "contract_decode"}
CONSUMERS = {"app", "web_server", *FRONTEND, "web_sidecar", "relay"} | CONTRACT_SUITES
# The sidecar job builds the server too, so the workspace build inputs select it (TAL-1161).
IMAGE_WORKSPACE_BUILD_INPUTS = tuple(f"packages/{name}/{file}" for name in ("contracts", "server")
                                     for file in ("package.json", "tsconfig.json", "tsconfig.build.json"))
WEB_BUILD = {"web_server", *FRONTEND, "web_sidecar", "docker", "contracts"}
# web_sidecar is the Agent-release pytest matrix. It loads the built server only through the recovery proof's entry
# points and reads one server fixture; every other server file skips it on a pull request. A main push with any server
# change still runs it (ci.yml), which catches a transitive break in those entry points right after merge.
SIDECAR_SERVER_INPUTS = ("packages/server/src/sidecar/", "packages/server/src/runtime.ts", "packages/server/src/app.ts",
                         "packages/server/src/tools/updates.ts", "packages/server/src/test/fixtures/local-reset.json",
                         "packages/server/package.json", "packages/server/tsconfig.json",
                         "packages/server/tsconfig.build.json")
# The server's unit tests read every server test fixture; the Playwright suite reads only these (TAL-2523).
# test_server_fixture_readers_are_routed rescans the E2E specs so the list cannot fall behind them.
E2E_SERVER_FIXTURES = {"canonical-ownership.json", "compaction-carrier.json"}
# Web and TalariaKit's package tests read every root fixture; Sidecar, the App's hosted tests and Relay read only these
# (TAL-1674). test_fixture_readers_are_routed rescans the readers so the lists cannot fall behind them; Repository
# Tooling runs it on every change, since the readers' own paths do not select the tooling suite (TAL-2804). The
# release-note generator and stamp tests share the What's New fixture (TAL-1616).
FIXTURE_READERS = {
    "web_sidecar": {"bot-deliveries.json", "connectors.json", "kanban-task-age.json", "mcp-cost-policy.json", "mcp-events.json", "mcp-package-servers.json", "mcp-parallel-calls.json", "media-models.json", "native-cron-refusal.json", "plan-allowance.json",
                    "talaria-tool-names.json", "tool-presentations.json", "web-native-notices.json", "web-native-todos.json", "web-native-work.json", "web-reactions.json"},
    "tooling": {"whats-new.json"},
    "app": {"agent-backup.json", "agent-restore.json", "agent-update-refresh.json", "answered-question.json",
            "connectors.json", "cron-completion-notifications.json", "decision-review.json", "delegation-status.json",
            "delivered-html-media.json", "execution-modes.json", "fallback-check.json", "gateway-owner.json", "model-confirmation.json", "profile-create.json", "proposal.json",
            "provider-quotas.json", "relay-server-notice-push.json", "relay-session-started-push.json", "running-subagent.json",
            "settings-model-picker.json", "settings-overview.json", "show.json", "terminal-view.json", "tool-approval-and-agents.json",
            "unread-from-message.json", "update-notifications.json", "update-progress.json", "updates-check.json", "vault-prompts.json",
            "web-native-work.json", "web-reactions.json", "web-session.json",
            "web-update-agent-boundary.json", "web-update-interrupt.json"},
    "relay": {"app-registration.json", "feedback-attachment-limits.json", "feedback-report.json",
              "feedback-report-agent.json", "notification-alerts.json", "publisher-server-notice.json", "publisher-session-started.json",
              "publisher-snapshot.json", "relay-approval-alert.json", "relay-pairing.json", "relay-server-notice-push.json",
              "relay-session-started-push.json", "relay-snapshot.json", "relay-waiting-badge-push.json",
              "relay-waiting-badge-snapshot.json"},
}
JOBS = {"app": {"app", "contract_decode"}, "app-checks": {"app_checks"}, "app-macos-tooling": {"app_macos_tooling"},
        "web": {"web_server", *FRONTEND, "web_sidecar"},
        "web-agent-image": {"web_agent_image"},
        "web-docker": {"docker"}, "relay": {"relay"}, "contracts": {"contracts"}}
APP_SUITES = JOBS["app"]
# Classification scopes: ci.yml main pushes leave App build/package/hosted suites to app-main-ci.yml (TAL-3640).
SCOPES = {"all": SUITES, "app": APP_SUITES, "non-app": SUITES - APP_SUITES}
# The jobs the Experimental Web artifact depends on: CI publishes it once these pass, without waiting on the App or Relay.
WEB_ARTIFACT_JOBS = ("web", "web-agent-image", "web-docker", "contracts")
# --check-results: the jobs, owned suites, tooling requirement and pass message for each gate mode.
RESULT_CHECKS = {
    "all": (tuple(JOBS), SUITES, True, "CI Gate passed."),
    "web": (WEB_ARTIFACT_JOBS, SUITES, True, "Web checks passed."),
    "app": (("app",), APP_SUITES, False, "App CI Gate passed."),
}
# The exit status of a check whose jobs did not pass; any other failure is this script's own error.
CHECKS_FAILED = 3
# Linux caps one environment variable at 128 KiB, and the gate's CI_NEEDS also carries this list. A longer one is left
# out, which holds every test to the run-time budget of a changed one (TAL-2611).
CHANGED_FILES_LIMIT = 48 * 1024
WORKFLOWS = {
    # CI owns the App jobs and the Web contract probe; workflow_overrides narrows a change to the jobs it touches.
    "ci.yml": {"app", "app_checks", "app_macos_tooling", "web_sidecar", "tooling"} | CONTRACT_SUITES,
    "app-main-ci.yml": {"app", "contract_decode", "tooling"},
    "app-tests.yml": {"app", "contract_decode", "tooling"},
    "app-test-diagnostics.yml": {"tooling"},
    "web-verify.yml": {"web_server", *FRONTEND, "web_sidecar", "tooling"},
    "web-docker-smoke.yml": {"docker", "tooling"},
    "relay-verify.yml": {"relay", "tooling"},
    "repository-tooling.yml": {"tooling"},
    "web-docs.yml": {"tooling"},
    "release-set.yml": {"tooling"},
    "nightly.yml": {"tooling"},
    "agent-main-canary.yml": {"tooling"},
    "web-experimental.yml": {"tooling"},
    "production-cutover.yml": {"tooling"},
    "release-freeze.yml": {"tooling"},
    "ios-release-build.yml": {"tooling"},
    "inspect-testflight.yml": {"tooling"},
    "recover-cutover.yml": {"tooling"},
}
SCRIPTS = {
    "changed-components.py": {"tooling"},
    "ci_passes.py": {"tooling"},
    "app_test_plan.py": {"tooling"},
    "xcode_project.py": {"tooling"},
    # The browser plan also selects check-web-browser's filters and receipts (TAL-2391).
    "web_browser_plan.py": {"web_e2e", "tooling"},
    "check-ui-rules.mjs": {"app_checks", "web_frontend", "tooling"},
    "test-changed-components.py": {"tooling"},
    "check-web-server": {"web_server", "tooling"},
    "check-web-browser": {"web_e2e", "tooling"},
    "check-docker.py": {"docker", "tooling"},
    "test-check-docker.py": {"tooling"},
    "check-relay-local.py": {"relay", "tooling"},
    "test-check-relay-local.py": {"tooling"},
    "stamp-release.py": {"tooling"},
    "test-stamp-release.py": {"tooling"},
    # Only the sidecar shards and Agent image job invoke the checker. Compose smoke builds Web independently.
    "check-agent-compatibility.py": {"web_sidecar", "web_agent_image", "tooling"},
    "test-check-agent-compatibility.py": {"tooling"},
    "critical-markdown-check.py": {"tooling"},
    "test-critical-markdown-check.py": {"tooling"},
    "check-committed-images.py": {"tooling"},
    # Test defect rules and the per-test run-time budget (TAL-2403).
    # The checker's frontend unit tests scan their fixtures with these rules (TAL-3491).
    "test-rules.json": {"web_frontend", "tooling"},
    "test-rules-baseline.json": {"tooling"},
    "check-test-durations.py": {"tooling"},
    "test-check-test-durations.py": {"tooling"},
    "test-durations.json": {"tooling"},
    "test-check-committed-images.py": {"tooling"},
    "check": {"tooling"},
    "generate-brand-icons.py": {*FRONTEND, "tooling"},
    # CI's sidecar matrix and join (TAL-1776).
    "check-release-agent.py": {"web_sidecar", "tooling"},
    "test-check-release-agent.py": {"tooling"},
    # The daily Agent main canary (TAL-211).
    "agent-main-canary.py": {"tooling"},
    "test-agent-main-canary.py": {"tooling"},
    "check-releases": {"tooling"},
    "check-hosted-runners.py": {"tooling"},
    "test-check-hosted-runners.py": {"tooling"},
    # TalariaKit tests open UserDefaults suites only through UserDefaults.ephemeral (TAL-2711).
    "check-ephemeral-defaults.py": {"tooling"},
    "test-check-ephemeral-defaults.py": {"tooling"},
    "main-ci-failure.py": {"tooling"},
    "test-main-ci-failure.py": {"tooling"},
    "test-ci-concurrency.py": {"tooling"},
    "install-git-hooks": {"tooling"},
    "test-pre-push-hook.py": {"tooling"},
    # The disposable phone test server (TAL-2621).
    "phone-test-server": {"tooling"},
    "test-phone-test-server.py": {"tooling"},
}


# scripts/check-hosted-runners.py holds these Web image inputs to digest pins and no piped installs.
IMAGE_PIN_INPUTS = ("Dockerfile", "docker_init.bash")


def path_suites(path):
    if not isinstance(path, str) or any(part in ("", ".", "..") for part in path.split("/")) or "\0" in path:
        return SUITES
    if path.startswith(("changelog.d/", "app/changelog.d/")):
        return set()  # Release metadata validation owns this entire directory.
    component, _, local = path.partition("/")
    # Runtime resources and test fixtures can be Markdown too; never classify
    # them as documentation just because of their extension.
    if (component == "app" and local.startswith(("Talaria", "Packages/", "Config/"))):
        if local.startswith("Talaria/Resources/") and local.endswith(".xcstrings"):
            return {"app", "app_checks"}  # Compile the catalogs and enforce their canonical ordering.
        # The Web server's provider icon test holds its table and web/static/brand/providers to the App's (TAL-1858).
        icons = {"web_server"} if (local == "Talaria/Models/ProviderIconRegistry.swift"
                                     or local.startswith("Talaria/Resources/ProviderIcons.xcassets/")) else set()
        # TalariaKit (TAL-399) holds the networking and models the contract fixtures decode into, and its package job
        # runs those tests.
        ui_rules = {"app_checks"} if local.startswith("Talaria/Features/") and local.endswith(".swift") else set()
        return ui_rules | icons | ({"app"} | CONTRACT_SUITES if local.startswith(("Talaria/Networking/", "Talaria/Models/", "Talaria/LiveActivities/",
                                                          "TalariaTests/APIClientSessionListTests.swift", "TalariaKit/Package.",
                                                          "TalariaKit/Sources/TalariaKit/Networking/",
                                                          "TalariaKit/Sources/TalariaKit/Models/",
                                                          "TalariaKit/Sources/TalariaKit/LiveActivities/",
                                                          "TalariaKit/Tests/TalariaKitTests/APIClientSessionListTests.swift",
                                                          "TalariaKit/Tests/TalariaKitTests/Support/")) else {"app"})
    # Server tests read these fixtures, and the server job regenerates schemas.json from the contracts.
    # Only sidecar tests run the peer scripts beside them (TAL-2522).
    if path.startswith("web/sidecar/tests/fixtures/") and not path.endswith(".py"):
        return {"web_server", "web_sidecar"}
    if path.startswith("web/sidecar/tests/"):
        return {"web_sidecar"}
    if path.startswith("relay/tests/"):
        return {"relay"}
    docs_directory = path.startswith(("docs/", "app/docs/", "web/docs/", "relay/docs/"))
    documentation = path.count("/") <= 1 or docs_directory or path.startswith((".agents/skills/", ".github/ISSUE_TEMPLATE/"))
    if ((documentation and path.endswith((".md", ".markdown", ".rst")))
            or (docs_directory and path.endswith((".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif")))
            or path in ("LICENSE", "web/NOTICE")):
        return set()
    # The release-note generator and stamp read the What's New schema (TAL-1616); Relay never does (TAL-2174).
    if path == "contracts/whats-new.schema.json":
        return CONSUMERS - {"relay"} | {"tooling"}
    # Only Web's drift check reads the OpenAPI document (TAL-1674). The probe holds Web's responses to their fixture,
    # which starts the Mac decode when it changes (TAL-3646).
    if path == "contracts/web-api.openapi.json":
        return {"web_server", "contracts"}
    if path == "contracts/fixtures/live-responses.json":
        return set(CONTRACT_SUITES)  # The probe writes these responses and TalariaKit decodes them.
    if path == "contracts/fixtures/notification-alerts.json":
        return {"web_server", "relay"}  # The two server alert-policy suites share these vectors.
    if path == "contracts/fixtures/relay-waiting-badge-push.json":
        return {"relay"}
    if path == "contracts/fixtures/relay-approval-alert.json":
        return {"relay", "web_server"} | CONTRACT_SUITES  # Web produces the snapshot and TalariaKit reads the resulting push.
    if path in {"contracts/fixtures/relay-pairing.json", "contracts/fixtures/relay-waiting-badge-snapshot.json"}:
        return {"relay"} | CONTRACT_SUITES  # Relay produces this response and TalariaKit decodes it.
    if path.startswith("contracts/fixtures/"):
        name = path.removeprefix("contracts/fixtures/")
        return {"web_server", *FRONTEND} | CONTRACT_SUITES | {suite for suite, names in FIXTURE_READERS.items() if name in names}
    if path.startswith("contracts/") or path in ("web/contract_versions.json", "relay/convex/releaseInfo.json"):
        return CONSUMERS
    if path == "releases/agent_probe.py":
        return {"web_server", "web_sidecar", "docker", "tooling"}
    if path.startswith(".github/workflows/"):
        return WORKFLOWS.get(local.removeprefix("workflows/"), SUITES)
    if path == ".github/actions/docker-plugins/action.yml":
        return {"docker", "tooling"}  # Compose/Buildx setup for the Docker smoke.
    if path == ".github/actions/app-package-tests/action.yml":
        return WORKFLOWS["app-tests.yml"]  # The package tests' steps, called only from app-tests.yml.
    if path == ".github/actions/web-browser/action.yml":
        return {"web_e2e", "tooling"}  # The Playwright job's steps, called only from web-verify.yml.
    if path == ".github/actions/web-toolchain/action.yml":
        return WORKFLOWS["web-verify.yml"]  # Node and uv for web-verify.yml's jobs, the Playwright action and the canary.
    if path == ".github/actions/release-node/action.yml":
        return {"relay", "tooling"}  # Node and pnpm for Relay verification and the release builds.
    if path.startswith(".github/actions/setup-bash/"):
        return {"app", "app_macos_tooling", "tooling"}  # Both macOS workflows need bash 5.
    if path == ".github/actions/setup-xcode/action.yml":
        return {"app", "tooling"}  # Xcode selection for the App build and tests.
    if path.startswith((".github/actions/", ".githooks/", "releases/")) or path in (
            ".github/actionlint.yaml", ".github/dependabot.yml", ".github/CODEOWNERS",
            ".agy/config.json", ".codex/environments/environment.toml", ".xcodebuildmcp/config.yaml", ".gitleaksignore", ".coderabbit.yaml"):
        return {"tooling"}
    if component == "scripts":
        if local.startswith("phone-test-scenarios/"):
            return {"tooling"}  # Phone test server scenarios; its test seeds the example (TAL-2622).
        return SCRIPTS.get(local, SUITES)
    if component == "app":
        if ((local.startswith("ci/ui-rules") and local.endswith((".json", ".test.mjs")))
                or local.startswith(("ci/check-string-catalogs", "scripts/benchmark-display-phases"))
                or local in ("ci/check_string_catalogs_test.py", "ci/release_notes.py", "scripts/test-benchmark-display-phases")):
            return {"app_checks", "tooling"}
        if local in ("ci/build-for-testing", "ci/check-swift-warnings", "ci/wait-for-job", "ci/gh-api-poll",
                     "ci/package-coverage", "ci/delete-other-runtimes"):
            return {"app", "tooling"}  # They build, select and sequence the App CI jobs.
        if local.startswith("ci/"):
            return {"tooling"}
        if local in ("scripts/validate-upstream-contract", "scripts/upstream-contract-probe"):
            return {"contracts", "tooling"}
        if local in ("scripts/generate-project", "scripts/xcodegen"):
            return {"app", "tooling"}  # They write the Xcode project, which the App CI's drift job regenerates.
        if local in ("scripts/prepare-ui-simulator", "scripts/ready-simulator-documents",
                     "scripts/ready-simulator-notifications", "scripts/seed-simulator-photo"):
            return {"app", "tooling"}  # Hosted preparation needs proof on real CI simulators.
        if local in ("scripts/test-ios", "scripts/test-test-ios", "scripts/ios-simulator-pool",
                     "scripts/test-ios-simulator-pool", "scripts/ios-simulator-doctor", "scripts/test-ios-simulator-doctor",
                     "scripts/select-ios-simulator", "scripts/setup-ios-test-pool", "scripts/xctest-launch", "scripts/load-env"):
            return {"app_macos_tooling", "tooling"}
        if local.startswith("scripts/"):
            return {"tooling"}
        return {"app"}
    if component == "web":
        # The lockfile, Node version and the image's workspace builds feed both the workspace builds and the
        # container image, which compiles them for both release platforms (TAL-2345).
        if local in ("package.json", "package-lock.json", ".nvmrc", *IMAGE_WORKSPACE_BUILD_INPUTS):
            return WEB_BUILD - ({"web_frontend"} if local.startswith("packages/server/") else set())
        if local.startswith(("packages/frontend/", "static/dist/")):
            return FRONTEND
        # Contracts unit tests stay out of the package build (tsconfig.build.json); server-checks runs them.
        if local.startswith("packages/contracts/src/") and local.endswith(".test.ts"):
            return {"web_server"}
        # HTTP route contracts feed Web and the App probe. Sidecar schema export imports its own entry point.
        if local.startswith("packages/contracts/src/routes/"):
            return {"web_server", *FRONTEND, "contracts"}
        # The sidecar's result schemas are generated from the contracts.
        if local.startswith("packages/contracts/"):
            return {"web_server", *FRONTEND, "web_sidecar", "contracts"}
        # The Agent pin is baked into the container images and extended by the Compose files: it needs the smoke too.
        # The contracts probe replays recorded fixtures without an Agent, so neither Agent record selects it (TAL-3364).
        if local == "sidecar/agent_dependency.json":
            return {"web_server", "web_sidecar", "web_agent_image", "docker"}
        if local == "sidecar/agent_support.json":
            return {"web_server", "web_sidecar", "web_agent_image"}
        if local == "sidecar/agent_shims.json":
            return {"web_sidecar"}  # The Agent matrix validates the ledger against its source markers.
        # The sidecar's pytest harness runs only the sidecar suite (TAL-1599), and only the Agent compatibility check,
        # which runs that suite, provisions the importer files (TAL-3381).
        if local in ("sidecar/scripts/suite_runner.py", "sidecar/scripts/test.sh", "sidecar/scripts/agent_importer_contract.py"):
            return {"web_sidecar", "tooling"}
        # Native lifecycle, recovery, OAuth, and reviewed plugin catalog flows run on the Agent sidecar. Server,
        # browser, and contract jobs replay its RPC boundary from fixtures.
        if local in ("sidecar/talaria_sidecar/agent_services.py", "sidecar/talaria_sidecar/methods/oauth.py",
                     "sidecar/talaria_sidecar/methods/plugin_catalog.py"):
            return {"web_sidecar"}
        # Web server and sidecar tests can load these Agent modules. Playwright and the App contract probe
        # replay the sidecar boundary from fixtures.
        if local in ("sidecar/talaria_sidecar/runtime.py", "sidecar/talaria_sidecar/methods/commands.py",
                     "sidecar/talaria_sidecar/methods/config.py", "sidecar/talaria_sidecar/methods/providers.py"):
            return {"web_server", "web_sidecar"}
        # Server unit tests stay out of the build that Playwright and the contracts probe run (tsconfig.build.json).
        if local == "packages/server/vitest.config.ts" or (local.startswith("packages/server/src/") and local.endswith(".test.ts")):
            return {"web_server"}
        # The sidecar RPC surface and the server are one consumer of the shared contracts; the Playwright suite drives
        # the real Node server, so server changes run it too.
        if local.startswith(("sidecar/", *SIDECAR_SERVER_INPUTS)):
            return {"web_server", "web_e2e", "web_sidecar", "contracts"}
        if local.startswith("packages/server/src/test/fixtures/"):
            return {"web_server"} | ({"web_e2e"} if Path(local).name in E2E_SERVER_FIXTURES else set())
        # Test support: the server's tests and the Playwright suite (through dist/test/) read it, and neither binary the
        # contracts probe runs reaches it (test_server_binaries_skip_test_support).
        if local.startswith("packages/server/src/test/"):
            return {"web_server", "web_e2e"}
        if local.startswith("packages/server/"):
            return {"web_server", "web_e2e", "contracts"}
        # Only the contracts/server and frontend lint steps read the shared lint config.
        if local == ".oxlintrc.json":
            return {"web_server", *FRONTEND}
        if local.startswith("static/"):
            return {"web_server", *FRONTEND}
        if local.startswith("docker-compose.") and local.endswith((".yml", ".yaml")):
            return {"docker"}
        # The image build and the Agent compatibility check share its download retry (TAL-3381).
        if local == "scripts/lib/agent_python.py":
            return {"docker", "web_server", "web_sidecar", "tooling"}
        if local.startswith(("Dockerfile", "docker", ".docker", ".env.docker", "scripts/lib/")):
            # The tooling job's image pin check reads the Dockerfile and entrypoint (TAL-2215).
            return {"docker", "web_server"} | ({"tooling"} if local in IMAGE_PIN_INPUTS else set())
        # Both Vitest configurations split their projects with it (TAL-3648).
        if local == "scripts/vitest-projects.ts":
            return {"web_server", "web_frontend"}
        if local == ".env.example" or local.startswith("scripts/"):
            return {"web_server"}
        return WEB_BUILD
    if component == "relay":
        # No App, Web or contracts test runs Relay code. Consumers meet Relay only through contracts/ fixtures, which
        # relay/tests/sharedContracts.test.ts holds Relay to and whose changes select every consumer above (TAL-1644).
        return {"relay"}
    return SUITES


def affected(paths, classify=path_suites):
    paths = list(paths)
    return set().union(*map(classify, paths)) if paths else set(SUITES)


def diff_classifier(base, head, paths, deleted, tested_worktree=False):
    """Selection and both test plans must see the same workflow changes, including deletions, and the same package test
    routes. Those read the Xcode project the jobs test: the working tree's with `tested_worktree`, otherwise head's."""
    overrides = workflow_overrides(base, head, paths)
    overrides.update({path: {"tooling"} for path in deleted})
    classify = lambda path: overrides[path] if path in overrides else path_suites(path)
    overrides.update(package_test_overrides(paths, classify, None if tested_worktree else head))
    return classify


PACKAGE_TESTS = "app/TalariaKit/Tests/"
PROJECT = "app/Talaria.xcodeproj/project.pbxproj"


def package_test_overrides(paths, classify, revision):
    """Package tests the Xcode project does not compile need no App build, so they select the package tests through
    contract_decode instead of app (TAL-3644). Any other App change, a project target that builds one of the files or a
    folder around it, and a project that cannot be read keep the build. A revision of None reads the working tree."""
    tests = [path for path in paths if path.startswith(PACKAGE_TESTS)]
    if not tests or any("app" in classify(path) for path in paths if not path.startswith(PACKAGE_TESTS)):
        return {}
    import xcode_project  # Only here, so that the router still runs on its own.
    try:
        project = git("show", f"{revision}:{PROJECT}").decode() if revision else Path(PROJECT).read_text()
        _, targets = xcode_project.load(project)
    except (OSError, ValueError, subprocess.CalledProcessError):
        return {}
    built = set().union(*(target.members(tests) for target in targets.values()))
    if not built or any(path == item or path.startswith(item + "/") for path in tests for item in built):
        return {}
    return {path: classify(path) - {"app"} | {"contract_decode"} for path in tests}


# The Web artifact stamps What's New from release fragments through these (TAL-1616), yet none selects a web_* suite, so
# changelog-only PRs skip the Web tests. Experimental still publishes when they change (TAL-1986).
WEB_ARTIFACT_INPUTS = ("scripts/stamp-release.py", "app/ci/release_notes.py", "contracts/whats-new.schema.json")


def web_artifact(paths, names_web):
    """Whether a diff changes the packed Web artifact; `names_web(path)` reads a changed release fragment.
    An empty diff (a rerun at the published revision) changes nothing."""
    paths = list(paths)
    return bool(paths) and (bool(affected(paths) & JOBS["web"]) or any(path in WEB_ARTIFACT_INPUTS for path in paths)
            or any(names_web(path) for path in paths if path.startswith(("changelog.d/", "app/changelog.d/"))))


def fragment_names_web(path, *revisions):
    """Whether any revision's copy of a release fragment has a web entry; an unreadable copy counts as one."""
    for ref in revisions:
        try:
            data = git("show", f"{ref}:{path}")
        except subprocess.CalledProcessError:
            continue  # Added or deleted: only the other side has it.
        try:
            if any("web" in entry.get("components", ["app"]) for entry in json.loads(data).get("entries", [])):
                return True
        except (ValueError, AttributeError, TypeError):
            return True
    return False


def git(*args):
    return subprocess.check_output(["git", *args], stderr=subprocess.PIPE)


def revision(ref):
    result = git("rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}").decode().strip()
    if not re.fullmatch(r"[a-f0-9]{40}", result):
        raise ValueError("invalid commit")
    return result


def diff_refs(base, head, merge_base=False):
    base, head = revision(base), revision(head)
    if merge_base:
        base = git("merge-base", base, head).decode().strip()
    return base, head


def git_diff(base, head, merge_base=False):
    base, head = diff_refs(base, head, merge_base)
    return changed_paths(base, head)


def changed_paths(base, head):
    """The paths a diff changes; head None compares with the working tree, untracked files included."""
    data = git("diff", "--no-renames", "--name-only", "-z", base, *([head] if head else []), "--")
    if head is None:
        data += git("ls-files", "-z", "--others", "--exclude-standard")
    if data and not data.endswith(b"\0"):
        raise ValueError("invalid NUL-delimited diff")
    return sorted({os.fsdecode(path) for path in data.split(b"\0") if path})


def git_deleted_workflows(base, head):
    data = git("diff", "--no-renames", "--name-only", "--diff-filter=D", "-z", base, *([head] if head else []), "--",
               ".github/workflows/")
    return {os.fsdecode(path) for path in data.split(b"\0") if path}


# What each part of ci.yml can break, so a change runs only those suites (TAL-2461). Path detection and the gate
# run in full on every pull request, which the tooling checks join; concurrency only schedules runs
# (scripts/test-ci-concurrency.py), and a removed job only stops running. Unmapped parts keep the whole ci.yml route.
CI_PARTS = {
    ("key", "concurrency"): {"tooling"},
    ("job", "changes"): {"tooling"},
    ("job", "gate"): {"tooling"},
    ("output", "changes", "required"): {"tooling"},
    ("output", "changes", "reused"): {"tooling"},
    ("output", "changes", "passed_run"): {"tooling"},
    ("job", "tooling"): {"tooling"},
    ("job", "app-checks"): JOBS["app-checks"],
    ("job", "app-macos-tooling"): JOBS["app-macos-tooling"],
    ("output", "changes", "app_checks"): JOBS["app-checks"],
    ("output", "changes", "app_macos_tooling"): JOBS["app-macos-tooling"],
    ("output", "changes", "app_tooling"): {"tooling"},  # Removal of the old combined output.
    ("job", "app"): WORKFLOWS["app-tests.yml"],
    # These inputs choose App lanes. The tooling tests exercise that plan.
    ("job-input", "app", "mode"): {"tooling"},
    ("job-input", "app", "hosted_lane"): {"tooling"},
    ("job", "contracts"): {"contracts", "tooling"},
    ("output", "changes", "contract_decode"): {"contract_decode"},
    ("job", "web"): WORKFLOWS["web-verify.yml"],
    ("output", "changes", "web_e2e"): {"web_e2e"},
    ("output", "changes", "web_browser_spec_batches"): {"web_e2e"},
    ("job-input", "web", "browser_spec_batches"): {"web_e2e"},
    ("job", "web-agent-image"): JOBS["web-agent-image"],
    ("output", "changes", "web_agent_image"): JOBS["web-agent-image"],
    ("output", "changes", "web_agent_image_base"): JOBS["web-agent-image"],
    ("job", "web-docker"): WORKFLOWS["web-docker-smoke.yml"],
    ("job", "relay"): WORKFLOWS["relay-verify.yml"],
    # Runs only on main; the tooling tests check its results rule and web-experimental.yml (TAL-2848).
    ("job", "experimental"): {"tooling"},
}


def workflow_parts(text):
    """A workflow's keys, reusable inputs and outputs, jobs, outputs and call arguments as text.

    Omit workflow and job descriptions. Comments inside step scripts remain in their job's text.
    """
    parts, part, job = {}, None, None
    workflow_call, call_part = False, None
    for line in text.splitlines():
        if line.startswith("#") or (job and line.startswith(("  #", "    #"))):
            continue
        if part and part[0] in ("input", "call-output", "outputs", "output", "with", "job-input") and line.startswith("      #"):
            continue
        if line[:1].strip():
            part, job = ("key", line.split(":")[0]), None
            workflow_call, call_part = False, None
        elif part and part[0] in ("input", "call-output") and re.match(r"  [^\s#]|    [^\s#]", line):
            part = ("key", "on")
        if part == ("key", "on") and re.match(r"  [^\s#]", line):
            workflow_call, call_part = line.strip() == "workflow_call:", None
        elif part == ("key", "on") and workflow_call and re.match(r"    [^\s#]", line):
            call_part = {"inputs:": "input", "outputs:": "call-output"}.get(line.strip())
            if call_part:
                continue  # The bare header says nothing its entries do not.
        elif call_part and re.match(r"      [^\s#]", line):
            part = (call_part, line.split(":")[0].strip())
        if (part in (("key", "jobs"), ("job", job), ("outputs", job), ("with", job))
                or (part and part[0] in ("output", "job-input"))) and re.match(r"  [^\s#]", line):
            job = line.split(":")[0].strip()
            part = ("job", job)
        elif job and re.match(r"    [^\s#]", line):
            key = line.split(":")[0].strip()
            part = (key if key in ("outputs", "with") else "job", job)
        elif job and part[0] in ("outputs", "output", "with", "job-input") and re.match(r"      [^\s#]", line):
            kind = "output" if part[0] in ("outputs", "output") else "job-input"
            part = (kind, job, line.split(":")[0].strip())
        if part:
            parts.setdefault(part, []).append(line)
    return {part: "\n".join(lines).rstrip() for part, lines in parts.items()}


WORKFLOW_PARTS = {
    ".github/workflows/ci.yml": CI_PARTS,
    ".github/workflows/app-main-ci.yml": {
        ("key", "concurrency"): {"tooling"},
        ("job", "changes"): {"tooling"},
        ("job", "gate"): {"tooling"},
        ("output", "changes", "required"): {"tooling"},
        ("output", "changes", "reused"): {"tooling"},
        ("output", "changes", "contract_decode"): {"contract_decode"},
        ("job", "app"): WORKFLOWS["app-tests.yml"],
        ("job-input", "app", "mode"): {"tooling"},
        ("job-input", "app", "hosted_lane"): {"tooling"},
    },
    ".github/workflows/app-tests.yml": {
        ("job", "app-build"): {"app"},
        ("job", "project-drift"): {"app"},
        # Contracts mode exercises the standalone package job without building the hosted App.
        ("job", "package-test"): {"contract_decode"},
        ("job", "app-test"): {"app", "tooling"},
        # Planner and receipt tests validate orchestration without compiling the product.
        ("job", "build-started"): {"tooling"},
        ("job", "app-test-gate"): {"tooling"},
        # Read only by the receipt CI Gate writes.
        ("outputs", "app-test-gate"): {"tooling"},
        ("output", "app-test-gate", "unrun"): {"tooling"},
        ("call-output", "unrun"): {"tooling"},
    },
    ".github/workflows/web-verify.yml": {
        ("job", "web-build"): {"web_server", *FRONTEND},
        ("job", "server"): {"web_server"},
        ("job", "server-checks"): {"web_server"},
        ("job", "frontend-static"): {"web_frontend"},
        ("job", "frontend-unit"): {"web_frontend"},
        ("job", "sidecar-shards"): {"web_sidecar"},
        ("input", "browser_spec_batches"): {"web_e2e"},
        ("job", "frontend-e2e"): {"web_e2e"},
        ("job", "frontend-e2e-specs"): {"web_e2e"},
        ("job", "sidecar"): {"web_sidecar"},
        ("job", "agent-image"): JOBS["web-agent-image"],
        ("input", "agent_image_base"): JOBS["web-agent-image"],
    },
}


def workflow_overrides(base, head, paths):
    overrides = {}
    for path, routes in WORKFLOW_PARTS.items():
        if path not in paths:
            continue
        try:
            before = workflow_parts(git("show", f"{base}:{path}").decode())
            after = workflow_parts(git("show", f"{head}:{path}").decode() if head else Path(path).read_text())
        except (OSError, subprocess.CalledProcessError):
            continue
        # A removed job stops running. A job that needed it changes its own part.
        removed = {part for part in before.keys() - after.keys()
                   if part[0] in ("job", "outputs")
                   or (part[0] in ("output", "with", "job-input") and ("job", part[1]) not in after)}
        changed = {part for part in before.keys() | after.keys() if before.get(part) != after.get(part)} - removed
        # Call arguments with no narrower rule use their caller's route.
        keys = {("job", part[1]) if part[0] in ("with", "job-input") and part not in routes else part
                for part in changed}
        # An unmapped part adds the workflow default without dropping other parts' required suites.
        fallback = path_suites(path)
        overrides[path] = {"tooling"}.union(*(routes.get(part, fallback) for part in keys))
    return overrides


def check_diff(base, head, merge_base=False):
    if base:
        base, head = diff_refs(base, head, merge_base)
        command = ["git", "diff", "--check", base, head, "--"]
    else:
        command = ["git", "show", "--format=", "--check", "--diff-merges=first-parent", revision(head)]
    subprocess.run(command, check=True)


WEB_CHECKS = {"web_server", "web_frontend"}
WEB_BUILD_PACKAGES = ("contracts", "server")
# Ignored outputs that Web lint and typecheck either regenerate in their pre-scripts or do not read (TAL-2393, TAL-3521).
WEB_CHECK_OUTPUTS = (
    "web/packages/frontend/src/paraglide/",
    "web/packages/frontend/src/routeTree.gen.ts",
    "web/packages/frontend/.tanstack/",
    "web/packages/frontend/playwright-report/",
    "web/packages/frontend/test-results/",
    "web/packages/frontend/src/theme/fonts/generated/",
    "web/static/dist/",
)
# npm ci records the installed dependency tree here; without it the dependencies cannot be identified.
WEB_DEPENDENCIES = "web/node_modules/.package-lock.json"


def _hash_web_paths(paths):
    digest = hashlib.sha256()
    for tool in ("node", "npm"):
        digest.update(f"{tool}\0{shutil.which(tool)}\0".encode() + subprocess.check_output([tool, "--version"], cwd="web"))
    digest.update(f"NODE_OPTIONS\0{os.environ.get('NODE_OPTIONS', '')}\0".encode())
    digest.update(Path(WEB_DEPENDENCIES).read_bytes())
    for path in sorted(paths | {".githooks/pre-push", "scripts/changed-components.py"}):
        file = Path(path)
        # A deleted tracked file is a state of its own; a symlink is its target, not what it points to.
        content = (b"link\0" + os.fsencode(os.readlink(file)) if file.is_symlink()
                   else file.read_bytes() if file.exists() else b"missing")
        digest.update(f"\0{path}\0{len(content)}\0".encode() + content)
    return digest.hexdigest()


def _tree_files(root):
    base = Path(root)
    if not base.is_dir():
        return set()
    files = set()
    for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
        dirnames.sort()
        for name in filenames:
            files.add(Path(dirpath, name).as_posix())
        for name in list(dirnames):
            entry = Path(dirpath, name)
            if entry.is_symlink():
                files.add(entry.as_posix())
                dirnames.remove(name)
    return files


def web_check_fingerprint():
    """Hash everything the pre-push hook's Web lint and typecheck read (TAL-2393): the working-tree contents of every
    tracked or untracked path routed to a Web suite, the ignored build outputs and generated files beside them, the
    installed dependencies, the Node toolchain, and the hook and this router. Raises when an input cannot be read."""
    os.chdir(git("rev-parse", "--show-toplevel").decode().strip())
    listed = git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
    ignored = git("ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", "web/packages", "web/static",
                  ":!:**/node_modules/**")
    paths = {path for path in map(os.fsdecode, listed.split(b"\0")) if path and path_suites(path) & WEB_CHECKS}
    paths |= {path for path in map(os.fsdecode, ignored.split(b"\0")) if path and not path.startswith(WEB_CHECK_OUTPUTS)}
    return _hash_web_paths(paths)


def web_build_fingerprint(package):
    """Hash the inputs and dist/ output of a workspace package build (`contracts` or `server`) for pre-push receipt
    reuse (TAL-3521). Returns `(input_hash, output_hash)`, where `output_hash` is empty when `dist/` is missing or
    has no files. Raises when an input cannot be read."""
    if package not in WEB_BUILD_PACKAGES:
        raise ValueError(f"unknown web build package: {package}")
    os.chdir(git("rev-parse", "--show-toplevel").decode().strip())
    dist_prefix = f"web/packages/{package}/dist/"
    listed = git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
                 f"web/packages/{package}", "web/package.json",
                 *(("web/packages/contracts/package.json",) if package == "server" else ()))
    input_paths = {path for path in map(os.fsdecode, listed.split(b"\0"))
                   if path and not path.startswith(dist_prefix) and "/node_modules/" not in path}
    if package == "server":
        input_paths |= _tree_files("web/packages/contracts/dist")
    dist_files = _tree_files(f"web/packages/{package}/dist")
    input_hash = _hash_web_paths(input_paths)
    if not dist_files:
        return input_hash, ""
    digest = hashlib.sha256()
    for path in sorted(dist_files):
        file = Path(path)
        content = b"link\0" + os.fsencode(os.readlink(file)) if file.is_symlink() else file.read_bytes()
        digest.update(f"\0{path}\0{len(content)}\0".encode() + content)
    return input_hash, digest.hexdigest()


def reached(base, head):
    """The suites the diff between two commits or trees reaches; none when it is empty."""
    paths = changed_paths(base, head)
    return affected(paths, diff_classifier(base, head, paths, git_deleted_workflows(base, head))) if paths else set()


def unpublished_suites(base, head):
    """The suites the unpublished range base..head reaches (TAL-3161): none when it is empty, every one when it cannot
    be read, such as an unknown base."""
    try:
        return reached(*diff_refs(base, head))
    except (OSError, ValueError, subprocess.CalledProcessError):
        return set(SUITES)


def covers(older, newer):
    """Whether `older` is `newer` or one of its ancestors; False when either cannot be read."""
    try:
        older, newer = revision(older), revision(newer)
    except (ValueError, subprocess.CalledProcessError):
        return False
    return subprocess.run(["git", "merge-base", "--is-ancestor", older, newer], capture_output=True).returncode == 0


def selected_checks(selected, package, hosted):
    checks = set(selected)
    if package != "empty" and checks & JOBS["app"]:
        checks.add("app_package")
    if hosted != "empty" and "app" in checks:
        checks.add("app_hosted")
    return checks


def check_results(needs, jobs=tuple(JOBS), unpublished=frozenset(), base=None, *,
                  suites=SUITES, require_tooling=True):
    """Each job passed when its run selected one of its suites. A main run tests only the changes since the last run
    that completed, so Experimental Web also names the suites its unpublished range since `base` reaches: the run must
    have selected each, or a docs-only push after a failed Web change would publish that change untested (TAL-3161).
    The Agent image job verifies only the releases since its own base, so the changes from `base` to that one must
    reach no Agent image (TAL-3594)."""
    if needs["changes"]["result"] != "success" or (require_tooling and needs["tooling"]["result"] != "success"):
        raise ValueError("Path detection and release metadata validation must succeed" if require_tooling
                         else "Path detection must succeed")
    outputs = needs["changes"].get("outputs", {})
    reused = set(json.loads(outputs.get("reused") or "[]"))
    if reused or outputs.get("required"):
        required = set(json.loads(outputs.get("required") or "[]"))
        running = {suite for suite in suites if outputs.get(suite) != "false"}
        running = selected_checks(running, outputs.get("app_package"), outputs.get("app_hosted"))
        allowed_required = suites | ({"app_package", "app_hosted"} if suites & APP_SUITES else set())
        if (not required <= allowed_required or required != running | reused or running & reused):
            raise ValueError("Selected suites must run or be explicitly reused")
    for job in jobs:
        job_suites = JOBS[job]
        selected = {suite for suite in job_suites if outputs.get(suite) != "false"}
        allowed = {"success"} if selected else {"success", "skipped"}
        if needs[job]["result"] not in allowed:
            raise ValueError(f"Required check {job} did not pass")
        if unchecked := sorted(job_suites & set(unpublished) - selected - reused):
            raise ValueError(f"Check {job} did not run {', '.join(unchecked)}, which the unpublished changes reach")
        image_base = outputs.get("web_agent_image_base", "all")
        if ("web_agent_image" in job_suites & set(unpublished) and image_base != "all" and not covers(image_base, base or "")
                and "web_agent_image" in unpublished_suites(base or "", image_base)):
            raise ValueError(f"Check {job} verified only the Agent images since {image_base}, not every unpublished one")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base")
    parser.add_argument("--head", default="HEAD")
    parser.add_argument("--merge-base", action="store_true")
    parser.add_argument("--scope", choices=tuple(SCOPES), default="all",
                        help="Limit suite selection to this workflow's owned suites (all, app, or non-app).")
    parser.add_argument("--check-results", nargs="?", const="all", choices=tuple(RESULT_CHECKS),
                        help="Check CI_NEEDS: every job (the CI Gate), App main CI's gate, or only Experimental Web's. "
                             "With --base, the run must also have selected every suite the diff from it reaches.")
    parser.add_argument("--check-diff", action="store_true")
    parser.add_argument("--web-artifact", action="store_true", help="Print whether the diff changes the packed Web artifact.")
    parser.add_argument("--web-check-fingerprint", action="store_true",
                        help="Print a hash of every input of the pre-push hook's Web lint and typecheck.")
    parser.add_argument("--web-build-fingerprint", choices=WEB_BUILD_PACKAGES,
                        help="Print the input and dist/ hashes of a Web workspace build (`contracts` or `server`).")
    parser.add_argument("--local", action="store_true",
                        help="Compare the working tree, untracked files included, with its merge-base with --base (default origin/main).")
    parser.add_argument("--app-plan", nargs="?", const="outputs", choices=("outputs", "json"),
                        help="Also plan the App tests (TAL-2390): Actions outputs (default) or the plan's JSON, with a readable plan on stderr.")
    parser.add_argument("--unlabelled-pr", action="store_true",
                        help="For a PR without hosted-tests, run edited hosted methods once when the full target was selected.")
    parser.add_argument("--browser-plan", action="store_true",
                        help="Also print the pull request's Playwright plan (TAL-2391): none, the changed specs or full.")
    parser.add_argument("--changed-files", action="store_true",
                        help="Also print the diff's paths as JSON for check-test-durations.py; empty when they cannot be listed.")
    parser.add_argument("--agent-image-plan", action="store_true",
                        help="Also print the base commit for Agent image comparison, or 'all' for a full run.")
    parser.add_argument("--no-suites", action="store_true",
                        help="Select nothing: an earlier manual run already passed this commit (TAL-3522).")
    parser.add_argument("--reuse", action="store_true", help="On main pushes, credit the merged PRs' passing checks whose inputs did not change since.")
    parser.add_argument("--tested-worktree", action="store_true",
                        help="Read test identifiers and the Xcode project from the checked-out working tree (CI's tested checkout) "
                             "rather than --head.")
    args = parser.parse_args()
    scope_suites = SCOPES[args.scope]
    if args.reuse:
        if (scope_suites & APP_SUITES) and args.app_plan != "outputs":
            parser.error("--reuse needs --app-plan when App suites are in scope")
        if "web_agent_image" in scope_suites and not args.agent_image_plan:
            parser.error("--reuse needs --agent-image-plan when web_agent_image is in scope")
    os.chdir(git("rev-parse", "--show-toplevel").decode().strip())
    if args.app_plan or args.browser_plan or args.reuse:
        # The App and browser test plans beside this router (TAL-2390, TAL-2391); loaded only when asked, so the router
        # runs on its own.
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        global app_test_plan, ci_passes, web_browser_plan
        import app_test_plan
        import ci_passes
        import web_browser_plan
    if args.check_diff:
        check_diff(args.base, args.head, args.merge_base)
        return
    if args.web_check_fingerprint:
        print(web_check_fingerprint())
        return
    if args.web_build_fingerprint:
        input_hash, output_hash = web_build_fingerprint(args.web_build_fingerprint)
        print(f"{input_hash} {output_hash}".rstrip())
        return
    if args.check_results:
        jobs, check_suites, require_tooling, passed = RESULT_CHECKS[args.check_results]
        # --base names the newest published build: the run's checks must cover every change since it.
        unpublished = set() if args.base is None else unpublished_suites(args.base, args.head)
        try:
            needs = json.loads(os.environ["CI_NEEDS"])
            check_results(needs, jobs, unpublished, args.base, suites=check_suites, require_tooling=require_tooling)
            if args.check_results == "all" and os.getenv("CI_PASS_FILE") and os.getenv("GITHUB_EVENT_NAME") == "pull_request":
                import ci_passes
                # The raw commit names its parents even in a shallow checkout.
                receipt = ci_passes.record(needs["changes"]["outputs"], SUITES, git("cat-file", "commit", "HEAD").decode(),
                                           needs["app"].get("outputs", {}).get("unrun", ""))
                Path(os.environ["CI_PASS_FILE"]).write_text(json.dumps(receipt))
                with open(os.environ["GITHUB_OUTPUT"], "a") as output:
                    print(f"head={receipt['head']}", file=output)
        except ValueError as error:
            print(error, file=sys.stderr)
            sys.exit(CHECKS_FAILED)
        print(passed)
        return
    if args.web_artifact:
        try:
            base, head = diff_refs(args.base, args.head)
            changed = web_artifact(git_diff(base, head), lambda path: fragment_names_web(path, base, head))
        except (OSError, ValueError, subprocess.CalledProcessError):
            print("Could not classify the complete diff; the Web artifact counts as changed.", file=sys.stderr)
            changed = True
        print(f"web_artifact={str(changed).lower()}")
        return
    if args.no_suites:
        print("\n".join(f"{suite}=false" for suite in sorted(SUITES)))
        return
    selected, app_plan, browser_plan = set(scope_suites), None, None
    image_base, changed = "all", ""
    try:
        if args.local:
            base = git("merge-base", revision(args.base or "origin/main"), "HEAD").decode().strip()
            head = None
        elif args.base:
            base, head = diff_refs(args.base, args.head, args.merge_base)
        if args.local or args.base:
            paths = changed_paths(base, head)
            changed = json.dumps(sorted(paths), separators=(",", ":"))
            deleted = git_deleted_workflows(base, head)
            classify = diff_classifier(base, head, paths, deleted, args.tested_worktree)
            selected = affected(paths, classify) & scope_suites
            if args.app_plan and paths:
                tree = app_test_plan.Tree(None if head is None or args.tested_worktree else head)
                app_plan = app_test_plan.plan(paths, base, head, tree, selected, classify, deleted, unlabelled_pr=args.unlabelled_pr)
            if args.browser_plan and paths:
                tree = app_test_plan.Tree(None if head is None or args.tested_worktree else head, web_browser_plan.FRONTEND)
                browser_plan = web_browser_plan.plan(paths, tree, classify)
            if paths:
                image_base = base
    except (OSError, ValueError, subprocess.CalledProcessError):
        print("Could not classify the complete diff; running all suites.", file=sys.stderr)
        selected, app_plan, browser_plan = set(scope_suites), None, None
    if args.app_plan and app_plan is None:
        app_plan = app_test_plan.full_plan("Every suite runs: no diff, or one that could not be classified.")
    if args.app_plan == "json":
        print(app_test_plan.describe(app_plan), file=sys.stderr)
        print(json.dumps(app_plan, indent=2))
        return
    if args.reuse and os.getenv("GITHUB_EVENT_NAME") == "push" and os.getenv("GITHUB_REF") == "refs/heads/main":
        lanes = app_plan["lanes"] if app_plan is not None else {}
        checks = (selected_checks(selected, lanes[app_test_plan.PACKAGE]["mode"], lanes[app_test_plan.HOSTED]["mode"])
                  if app_plan is not None else set(selected))
        print(f"required={json.dumps(sorted(checks))}")
        reused = ci_passes.reuse(checks, lanes, image_base, SUITES, os.environ["GITHUB_SHA"], reached)
        print(f"reused={json.dumps(sorted(reused))}")
        selected -= reused
    for suite in sorted(SUITES):
        print(f"{suite}={str(suite in selected).lower()}")
    if args.changed_files:
        print(f"changed_files={changed if len(changed) <= CHANGED_FILES_LIMIT else ''}")
    if args.agent_image_plan:
        print(f"web_agent_image_base={image_base}")
    if args.browser_plan:
        browser_plan = browser_plan or web_browser_plan.full("No diff, or one that could not be classified.")
        print(web_browser_plan.describe(browser_plan), file=sys.stderr)
        print(f"web_browser={browser_plan['mode']}")
        print(f"web_browser_specs={json.dumps(browser_plan['specs'], separators=(',', ':'))}")
        print(f"web_browser_spec_batches={json.dumps(web_browser_plan.batches(browser_plan['specs']), separators=(',', ':'))}")
    if args.app_plan:
        print(app_test_plan.describe(app_plan), file=sys.stderr)
        for target, name in ci_passes.LANES.items():
            print(f"{name}={app_plan['lanes'][target]['mode']}")
        print(f"app_plan={json.dumps(app_plan, separators=(',', ':'))}")


if __name__ == "__main__":
    main()
