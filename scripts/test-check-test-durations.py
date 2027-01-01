#!/usr/bin/env python3
"""Tests for scripts/check-test-durations.py (TAL-2403).

Run: python3 scripts/test-check-test-durations.py
"""
import contextlib
import importlib.util
import io
import json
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

BUDGET = {"budgetSeconds": 30, "overBudget": {
    "src/a.test.ts::slow and listed": "TAL-2405",
    "tests.test_x::test_param": "TAL-2405",
    "ChatTests::testListed": "TAL-2405",
}}


class BudgetTests(unittest.TestCase):
    def run_check(self, name, text, *options):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp, name)
            path.write_text(text)
            return self.main([*options, str(path)])

    def main(self, paths):
        with tempfile.TemporaryDirectory() as tmp:
            budget = Path(tmp, "test-durations.json")
            budget.write_text(json.dumps(BUDGET))
            with patch.object(ctd, "BUDGET", budget):
                return ctd.main(paths)

    def test_an_unlisted_test_over_the_budget_fails_and_listed_ones_pass(self):
        for name, within, over in [
            ("junit.xml", JUNIT.format(extra=""), JUNIT.format(extra='<testcase classname="src/b.test.ts" name="new" time="31"/>')),
            ("tests.json", json.dumps(XCRESULT).replace('"{seconds}"', "29"), json.dumps(XCRESULT).replace('"{seconds}"', "31")),
            ("attempt-1.log", XCTEST_LOG.format(seconds="29.000"), XCTEST_LOG.format(seconds="31.000")),
        ]:
            with self.subTest(name):
                self.assertEqual(self.run_check(name, within), 0)
                self.assertEqual(self.run_check(name, over), 1)

    def test_a_skipped_xctest_case_is_a_measured_case(self):
        # A repeated contract test skips without its fixture; its log is still a report, not an empty one (TAL-2402).
        self.assertEqual(self.run_check("attempt-1.log", "Test Case '-[TalariaKitTests.C testS]' skipped (0.001 seconds).\n"), 0)

    def test_a_report_with_no_test_cases_fails(self):
        self.assertEqual(self.run_check("junit.xml", "<testsuites/>"), 1)
        self.assertEqual(self.main([]), 1)

    def test_slowest_lists_the_n_slowest_cases_without_judging_the_budget(self):
        # The App hosted shards print this report beside the budget check, from the same xcresult JSON.
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            status = self.run_check("tests.json", json.dumps(XCRESULT).replace('"{seconds}"', "31"), "--slowest", "2")
        self.assertEqual(status, 0)
        self.assertEqual(stdout.getvalue(), "Slowest test cases:\n  90.000s  ChatTests::testListed\n"
                                            "  31.000s  ChatTests::testNew\n")

    def test_the_committed_budget_lists_each_test_with_its_ticket(self):
        budget = json.loads(ctd.BUDGET.read_text())
        for key, reason in budget["overBudget"].items():
            self.assertIn("::", key)
            self.assertRegex(reason, r"^TAL-\d+")
        self.assertEqual(ctd.stale_entries(budget["overBudget"]), [])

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
