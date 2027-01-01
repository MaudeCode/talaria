#!/usr/bin/env python3
"""Tests for scripts/check-test-durations.py (TAL-2403).

Run: python3 scripts/test-check-test-durations.py
"""
import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

_spec = importlib.util.spec_from_file_location("check_test_durations", str(Path(__file__).with_name("check-test-durations.py")))
ctd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ctd)

JUNIT = """<testsuites><testsuite name="s">
<testcase classname="src/a.test.ts" name="outer &gt; slow and listed" time="45"/>
<testcase classname="tests.test_x" name="test_param[mode]" time="40"/>
<testcase classname="session.spec.ts" name="group › fast" time="2"/>
{extra}
</testsuite></testsuites>"""

XCRESULT = {"testNodes": [{"nodeType": "Test Plan", "name": "Plan", "children": [
    {"nodeType": "Unit test bundle", "name": "TalariaTests", "children": [
        {"nodeType": "Test Suite", "name": "ChatTests", "children": [
            {"nodeType": "Test Case", "name": "testListed()", "durationInSeconds": 90.0},
            {"nodeType": "Test Case", "name": "testFast()", "durationInSeconds": 1.0},
            {"nodeType": "Test Case", "name": "testNew()", "durationInSeconds": "{seconds}"},
        ]}]}]}]}

XCTEST_LOG = """Test Case '-[TalariaKitTests.ChatTests testListed]' passed (90.000 seconds).
Test Case '-[TalariaKitTests.ChatTests testNew]' started.
Test Case '-[TalariaKitTests.ChatTests testNew]' passed ({seconds} seconds).
"""

BUDGET = {"warnSeconds": 30, "failSeconds": 60, "overBudget": {
    "src/a.test.ts::slow and listed": "TAL-2405",
    "tests.test_x::test_param": "TAL-2405",
    "ChatTests::testListed": "TAL-2405",
}}


def junit(suite, title):
    return lambda seconds: f'<testsuites><testcase classname="{suite}" name="{title}" time="{seconds}"/></testsuites>'


def xcresult(suite, title):
    return lambda seconds: json.dumps({"testNodes": [{"nodeType": "Test Suite", "name": suite, "children": [
        {"nodeType": "Test Case", "name": f"{title}()", "durationInSeconds": seconds}]}]})


# Each kind of report: its file, one test's report at a time, the test's name there, its file and that file's source.
REPORTS = {
    "Vitest": ("junit.xml", junit("src/b.test.ts", "outer &gt; new"), "src/b.test.ts::outer > new",
               "web/packages/server/src/b.test.ts", "it('new', () => {})"),
    "Playwright": ("junit.xml", junit("session.spec.ts", "group › new"), "session.spec.ts::group › new",
                   "web/packages/frontend/e2e/session.spec.ts", "test('new', async () => {})"),
    "pytest": ("junit.xml", junit("tests.test_new", "test_new[mode]"), "tests.test_new::test_new[mode]",
               "web/sidecar/tests/test_new.py", "def test_new(mode): pass"),
    "App hosted": ("tests.json", xcresult("NewHostedTests", "testNew"), "NewHostedTests::testNew",
                   "app/TalariaTests/HostedTests.swift", "final class NewHostedTests: XCTestCase { func testNew() {} }"),
    "App package": ("package-tests.log", lambda seconds: f"Test Case '-[TalariaKitTests.NewTests testNew]' passed ({seconds:.3f} seconds).",
                    "NewTests::testNew", "app/TalariaKit/Tests/TalariaKitTests/PackageTests.swift",
                    "final class NewTests: XCTestCase { func testNew() {} }"),
}
PULL_REQUEST = {"GITHUB_EVENT_NAME": "pull_request"}


def changing(*paths):
    return {**PULL_REQUEST, "TALARIA_CHANGED_FILES": json.dumps(paths)}


class BudgetTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.summary = self.root / "summary"
        for *_, path, source in REPORTS.values():
            self.write(path, source)
        # The checkout's own sources and CI's own event stay out of the results.
        root = patch.object(ctd, "ROOT", self.root)
        root.start()
        self.addCleanup(root.stop)

    def write(self, path, text):
        (self.root / path).parent.mkdir(parents=True, exist_ok=True)
        (self.root / path).write_text(text)

    def run_check(self, name, text, *options, env=None):
        self.write(name, text)
        return self.main([*options, str(self.root / name)], env)

    def main(self, paths, env=None):
        self.write("test-durations.json", json.dumps(BUDGET))
        with patch.object(ctd, "BUDGET", self.root / "test-durations.json"):
            return self.judge(paths, env)

    def judge(self, paths, env=None):
        self.summary.write_text("")
        self.log = io.StringIO()
        with (patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": str(self.summary), **(env or {})}, clear=True),
              contextlib.redirect_stdout(self.log), contextlib.redirect_stderr(self.log)):
            return ctd.main(paths)

    def test_listed_tests_pass_at_any_time(self):
        for name, text in [("junit.xml", JUNIT.format(extra="")),
                           ("tests.json", json.dumps(XCRESULT).replace('"{seconds}"', "29")),
                           ("attempt-1.log", XCTEST_LOG.format(seconds="29.000"))]:
            with self.subTest(name):
                self.assertEqual(self.run_check(name, text), 0)
                self.assertEqual(self.summary.read_text(), "")

    def test_a_slow_test_warns_and_fails_only_above_the_second_limit(self):
        for suite, (name, report, test, path, _) in REPORTS.items():
            for run, env in [("main push", {"GITHUB_EVENT_NAME": "push"}), ("manual run", {"GITHUB_EVENT_NAME": "workflow_dispatch"}),
                             ("unchanged file", changing("README.md", path + ".md"))]:
                for seconds, status, warned in [(30, 0, False), (31, 0, True), (60, 0, True), (61, 1, False)]:
                    with self.subTest(suite, run=run, seconds=seconds):
                        self.assertEqual(self.run_check(name, report(seconds), env=env), status, self.log.getvalue())
                        warning = f"warning: {test} took {seconds}.0 s"
                        self.assertEqual((warning in self.log.getvalue(), warning in self.summary.read_text()), (warned, warned))

    def test_a_test_whose_file_the_pull_request_changes_fails_above_the_first_limit(self):
        for suite, (name, report, _, path, _) in REPORTS.items():
            for seconds, status in [(30, 0), (31, 1)]:
                with self.subTest(suite, seconds=seconds):
                    self.assertEqual(self.run_check(name, report(seconds), env=changing("README.md", path)), status, self.log.getvalue())

    def test_an_unreadable_list_holds_every_test_to_the_first_limit(self):
        name, report, *_ = REPORTS["Vitest"]
        for value in ({}, {"TALARIA_CHANGED_FILES": ""}, {"TALARIA_CHANGED_FILES": '["README.md"'}, {"TALARIA_CHANGED_FILES": '{"README.md": 1}'}):
            for seconds, status in [(30, 0), (31, 1)]:
                with self.subTest(value, seconds=seconds):
                    self.assertEqual(self.run_check(name, report(seconds), env={**PULL_REQUEST, **value}), status)
                    self.assertIn("could not be read", self.log.getvalue())

    def test_a_test_that_no_file_declares_counts_as_changed_with_its_suite(self):
        # it.each builds a title that the source never spells, and a suite without a file cannot be shown unchanged.
        generated, unknown = junit("src/b.test.ts", "case 1"), junit("src/gone.test.ts", "case 1")
        unchanged, changed = changing("README.md"), changing("web/packages/server/src/b.test.ts")
        for report, env, status in [(generated, unchanged, 0), (generated, changed, 1), (unknown, unchanged, 1)]:
            with self.subTest(report(31), env=env):
                self.assertEqual(self.run_check("junit.xml", report(31), env=env), status)

    def test_the_recorded_runner_stalls_pass_under_the_committed_limits(self):
        # Runs 44788550288, 44699331675 and 44904654456: every test passed on a stalled or slow runner (TAL-2611).
        for suite, seconds in [("pytest", 41.9), ("pytest", 43.7), ("App hosted", 46.6), ("App hosted", 33.4)]:
            name, report, *_ = REPORTS[suite]
            for env in ({"GITHUB_EVENT_NAME": "push"}, changing("README.md")):
                with self.subTest(suite, seconds=seconds, env=env):
                    self.write(name, report(seconds))
                    self.assertEqual(self.judge([str(self.root / name)], env), 0, self.log.getvalue())

    def test_a_skipped_xctest_case_is_a_measured_case(self):
        # A repeated contract test skips without its fixture; its log is still a report, not an empty one (TAL-2402).
        self.assertEqual(self.run_check("attempt-1.log", "Test Case '-[TalariaKitTests.C testS]' skipped (0.001 seconds).\n"), 0)

    def test_a_report_with_no_test_cases_fails(self):
        self.assertEqual(self.run_check("junit.xml", "<testsuites/>"), 1)
        self.assertEqual(self.main([]), 1)

    def test_slowest_lists_the_n_slowest_cases_without_judging_the_budget(self):
        # The App hosted shards print this report beside the budget check, from the same xcresult JSON.
        status = self.run_check("tests.json", json.dumps(XCRESULT).replace('"{seconds}"', "31"), "--slowest", "2")
        self.assertEqual(status, 0)
        self.assertEqual(self.log.getvalue(), "Slowest test cases:\n  90.000s  ChatTests::testListed\n"
                                              "  31.000s  ChatTests::testNew\n")

    def test_the_committed_budget_lists_each_test_with_its_ticket(self):
        budget = json.loads(ctd.BUDGET.read_text())
        for key, reason in budget["overBudget"].items():
            self.assertIn("::", key)
            self.assertRegex(reason, r"^TAL-\d+")
        self.assertEqual(ctd.stale_entries(budget["overBudget"], Path(__file__).resolve().parents[1]), [])

    def test_stale_over_budget_entries_are_flagged_across_all_suites(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "app/TalariaTests").mkdir(parents=True)
            (root / "app/TalariaTests/SessionListHostedTests.swift").write_text(
                "final class EmptyHostedTests: XCTestCase {}\n"
                "final class SessionListHostedTests: XCTestCase {\n"
                "    func testExistingHosted() async throws {}\n"
                "}\n"
            )
            (root / "app/TalariaKit/Tests/TalariaKitTests").mkdir(parents=True)
            (root / "app/TalariaKit/Tests/TalariaKitTests/PackageTests.swift").write_text(
                "extension PackageTests {\n"
                "    func testExistingPackage() {}\n"
                "}\n"
            )
            (root / "web/sidecar/tests").mkdir(parents=True)
            (root / "web/sidecar/tests/test_gateway.py").write_text(
                "async def test_owner_boot():\n    pass\n\n"
                "class TestOld:\n    pass\n\n"
                "class TestOther:\n    def test_work(self):\n        pass\n"
            )
            (root / "web/packages/frontend/e2e").mkdir(parents=True)
            (root / "web/packages/frontend/e2e/session.spec.ts").write_text(
                "// test('commented out case', async () => {});\n"
                "const fixture = 'fixture string only';\n"
                "test('renders stream cleanly after reconnect', async () => {});\n"
                "test('loads https://example.test/ok', async () => {});\n"
            )
            (root / "web/packages/server/src").mkdir(parents=True)
            (root / "web/packages/server/src/worker.test.ts").write_text(
                "it(\"answers /health while busy\", () => {});\n"
            )
            (root / "web/packages/contracts/src").mkdir(parents=True)
            (root / "web/packages/contracts/src/schema.test.ts").write_text(
                "it('validates payloads', () => {});\n"
            )
            (root / "relay/tests").mkdir(parents=True)
            (root / "relay/tests/aggregate.test.ts").write_text(
                "it('keeps terminal context', () => {});\n"
            )
            over_budget = {
                "SessionListHostedTests::testExistingHosted": "TAL-1",
                "PackageTests::testExistingPackage": "TAL-1",
                "tests.test_gateway::test_owner_boot[profiles]": "TAL-1",
                "tests.test_gateway.TestOther::test_work": "TAL-1",
                "session.spec.ts::renders stream cleanly after reconnect": "TAL-1",
                "session.spec.ts::group › loads https://example.test/ok": "TAL-1",
                "src/worker.test.ts::answers /health while busy": "TAL-1",
                "src/schema.test.ts::validates payloads": "TAL-1",
                "tests/aggregate.test.ts::keeps terminal context": "TAL-1",
                # Stale entries that must be caught:
                "EmptyHostedTests::testExistingHosted": "TAL-1",
                "SessionListHostedTests::testDeletedMethod": "TAL-1",
                "DeletedTests::testExistingHosted": "TAL-1",
                "tests.test_gateway::test_work": "TAL-1",
                "tests.test_gateway.TestOld::test_work": "TAL-1",
                "tests.test_gateway::test_deleted_func": "TAL-1",
                "tests.test_missing::test_owner_boot": "TAL-1",
                "session.spec.ts::renders stream cleanly": "TAL-1",
                "session.spec.ts::commented out case": "TAL-1",
                "session.spec.ts::fixture string only": "TAL-1",
                "src/worker.test.ts::deleted vitest case": "TAL-1",
                "src/missing.test.ts::anything": "TAL-1",
                "malformed_without_separator": "TAL-1",
            }
            self.assertEqual(ctd.stale_entries(over_budget, root), [
                "DeletedTests::testExistingHosted",
                "EmptyHostedTests::testExistingHosted",
                "SessionListHostedTests::testDeletedMethod",
                "malformed_without_separator",
                "session.spec.ts::commented out case",
                "session.spec.ts::fixture string only",
                "session.spec.ts::renders stream cleanly",
                "src/missing.test.ts::anything",
                "src/worker.test.ts::deleted vitest case",
                "tests.test_gateway.TestOld::test_work",
                "tests.test_gateway::test_deleted_func",
                "tests.test_gateway::test_work",
                "tests.test_missing::test_owner_boot",
            ])


if __name__ == "__main__":
    unittest.main()
