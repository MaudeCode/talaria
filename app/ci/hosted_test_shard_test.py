#!/usr/bin/env python3
"""ci/hosted-test-shard on deterministic timing and receipt fixtures; no simulator (TAL-1550, TAL-2390)."""

import importlib.machinery
import importlib.util
import json
import random
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "hosted-test-shard"
loader = importlib.machinery.SourceFileLoader("hosted_test_shard", str(SCRIPT))
spec = importlib.util.spec_from_loader(loader.name, loader)
shard = importlib.util.module_from_spec(spec)
loader.exec_module(shard)

# The measured timeline, so widths trade off as they do on hosted runners: about 640 s of build, download, launch and
# reports around every shard's tests.
TABLE = {"fallback": {"class": 10.0, "method": 1.0}, "timeline": shard.weights()["timeline"],
         "classes": {"Heavy1": 300.0, "Heavy2": 300.0, "Heavy3": 300.0, "Heavy4": 300.0, "Light": 100.0, "Notify": 5.0,
                     "Split": 20.0, **{f"Cheap{index}": 1.0 for index in range(20)}},
         "methods": {"Split/testA": 4.0, "Split/testB": 6.0, "Heavy1/testSlow": 290.0}}


def lane(*names):
    return {"mode": "explicit", "identifiers": [f"TalariaTests/{name}" for name in names]}


def planned(result):
    return [identifier for entry in result["shards"] for identifier in entry["planned"]]


class PlanTests(unittest.TestCase):
    def test_width_follows_the_predicted_finish(self):
        cases = [
            ("a single flaky method repeats on one runner", lane("Heavy1/testSlow"), {"repetitions": 5}, 1),
            ("many cheap classes stay on one shard", lane(*(f"Cheap{index}" for index in range(20))), {}, 1),
            ("two heavy classes take two shards", lane("Heavy1", "Heavy2"), {}, 2),
            ("three take three", lane("Heavy1", "Heavy2", "Heavy3"), {}, 3),
            ("four take four", lane("Heavy1", "Heavy2", "Heavy3", "Heavy4"), {}, 4),
            ("repetitions never spread", lane("Heavy1", "Heavy2", "Heavy3", "Heavy4"), {"repetitions": 2}, 1),
        ]
        for name, selection, options, width in cases:
            with self.subTest(name):
                result = shard.plan(selection, table=TABLE, **options)
                self.assertEqual(result["width"], width)
                # Every selected identifier runs once, in exactly one nonempty shard.
                self.assertEqual(sorted(planned(result)), sorted(selection["identifiers"]))
                self.assertTrue(all(entry["planned"] for entry in result["shards"]))

    def test_the_fewest_shards_within_ten_percent_of_the_fastest(self):
        # One shard finishes 1,000 + x s after the build starts and two finish 1,000 s after: x = 100 is exactly 10%.
        timeline = {"artifact": 600, "download": 0, "startup": 0, "launch": 0, "post": 0}
        table = {**TABLE, "timeline": timeline, "classes": {"Big": 400.0, "Edge": 100.0, "Over": 101.0}}
        self.assertEqual(shard.plan(lane("Big", "Edge"), table=table)["width"], 1)
        self.assertEqual(shard.plan(lane("Big", "Over"), table=table)["width"], 2)

    def test_heaviest_first_on_the_least_loaded_shard_whatever_the_input_order(self):
        names = ["Heavy1", "Heavy2", "Heavy3", "Split/testA", "Split/testB", "Notify", *(f"Cheap{index}" for index in range(6))]
        first = shard.plan(lane(*names), table=TABLE)
        for seed in range(5):
            shuffled = names[:]
            random.Random(seed).shuffle(shuffled)
            self.assertEqual(shard.plan(lane(*shuffled), table=TABLE)["shards"], first["shards"])
        # Methods of one class share its setup and stay together; the heaviest groups lead their shards.
        homes = {identifier.split("/")[1]: entry["shard"] for entry in first["shards"] for identifier in entry["planned"]}
        self.assertEqual(homes["Split"], [entry["shard"] for entry in first["shards"]
                                          if "TalariaTests/Split/testB" in entry["planned"]][0])
        self.assertEqual(len({homes["Heavy1"], homes["Heavy2"], homes["Heavy3"]}), 3)

    def test_missing_timings_use_the_documented_fallback_and_say_so(self):
        self.assertEqual(shard.plan(lane("Unmeasured", "Heavy1"), table=TABLE)["fallbacks"], ["Unmeasured"])
        self.assertEqual(shard.plan(lane("Unmeasured"), table=TABLE)["shards"][0]["estimate"], 10.0)
        # Split's own setup time (20 s of suite beyond its measured methods) plus the fallback method.
        self.assertEqual(shard.plan(lane("Split/testNew"), table=TABLE)["shards"][0]["estimate"], 11.0)

    def test_only_a_shard_running_notification_tests_waits_for_the_notification_server(self):
        # Shard 1 died waiting for a server none of its tests call (TAL-2352); a catch-all shard may run any class.
        # The screen gallery's Notifications page waits on the server's authorization status (TAL-2468).
        for waiting in ("NotificationAnswerTests", "ScreenGalleryHostedTests"):
            with self.subTest(waiting):
                table = {**TABLE, "classes": {**TABLE["classes"], waiting: 300.0}}
                result = shard.plan(lane("Heavy1", waiting), table=table)
                options = {tuple(entry["planned"]): shard.prepare_options(entry) for entry in result["shards"]}
                self.assertEqual(options, {("TalariaTests/Heavy1",): ["--without-notifications", "--without-photos", "--without-documents"],
                                           (f"TalariaTests/{waiting}",): ["--without-photos", "--without-documents"]})
        full = shard.plan({"mode": "full", "identifiers": ["TalariaTests"]}, table=TABLE, classes=["Heavy1", "Heavy2"])
        self.assertEqual([shard.prepare_options(entry) for entry in full["shards"]],
                         [["--without-notifications", "--without-photos", "--without-documents"], []])

    def test_composer_offer_prepares_notifications_in_a_focused_run(self):
        offer = "ChatHostedTests/testNormalComposerSendPresentsTheNotificationOffer"
        selected = shard.plan(lane(offer), table=TABLE)["shards"][0]
        self.assertEqual(shard.prepare_options(selected), ["--without-photos", "--without-documents"])

    def test_photo_and_document_preparation_follow_shard_selection_and_catch_all(self):
        # A shard with neither photos nor Files skips both; a shard holding a document or photo test keeps only what it
        # needs; a full lane's catch-all shard keeps all three (TAL-3517).
        doc_method = "AgentBackupHostedTests/testFileImporterStagesAnArchiveWithoutConfirmingIt"
        export_method = "ChatHostedTests/testServerMediaRendersInsideTheMarkdownAroundIt"
        for identifier in (doc_method, export_method, "AgentBackupHostedTests"):
            with self.subTest(documents=identifier):
                selected = shard.plan(lane(identifier), table=TABLE)["shards"][0]
                self.assertTrue(selected["documents"])
                self.assertFalse(selected["photos"])
                self.assertEqual(shard.prepare_options(selected), ["--without-notifications", "--without-photos"])
        other_chat = shard.plan(lane("ChatHostedTests/testChatLaysOutOnAPhoneStack"), table=TABLE)["shards"][0]
        self.assertFalse(other_chat["documents"])
        self.assertFalse(other_chat["photos"])
        self.assertEqual(shard.prepare_options(other_chat),
                         ["--without-notifications", "--without-photos", "--without-documents"])
        with mock.patch.object(shard, "PHOTO_CLASSES", ("PhotoFixtureTests",)):
            photo_shard = shard.plan(lane("PhotoFixtureTests"), table=TABLE)["shards"][0]
            self.assertTrue(photo_shard["photos"])
            self.assertFalse(photo_shard["documents"])
            self.assertEqual(shard.prepare_options(photo_shard), ["--without-notifications", "--without-documents"])
        full = shard.plan({"mode": "full", "identifiers": ["TalariaTests"]}, table=TABLE, classes=["Heavy1", "Heavy2"])
        self.assertEqual([(e["photos"], e["documents"]) for e in full["shards"]], [(False, False), (True, True)])

    def test_warmup_scopes_match_selected_classes_and_cover_every_hosted_class(self):
        # Every concrete hosted test class is explicitly classified for HostedTestBundle warm-up scopes (TAL-3517).
        self.assertEqual(set(shard.discover()) - shard.WARMUP_SCOPES.keys(), set())
        self.assertEqual(shard.format_warmup_scopes(shard.warmup_scopes(["TalariaTests/ChatCodeBlockCopyConfirmationTests"])),
                         "none")
        self.assertEqual(shard.format_warmup_scopes(shard.warmup_scopes(["TalariaTests/SettingsPlacementHostedTests"])),
                         "sidebar,aux-models,settings")
        self.assertEqual(shard.format_warmup_scopes(shard.warmup_scopes(["TalariaTests/RegularSplitHostedTests"])),
                         "chat,sidebar,companion,push")
        self.assertEqual(shard.format_warmup_scopes(shard.warmup_scopes(["TalariaTests/ChatHostedTests"])),
                         "chat,sidebar,push")
        # Whole-target, catch-all, and unmapped classes fail safe to all six warm-up flows.
        all_scopes = ",".join(shard.ALL_WARMUP_SCOPES)
        self.assertEqual(shard.format_warmup_scopes(shard.warmup_scopes(["TalariaTests"])), all_scopes)
        self.assertEqual(shard.format_warmup_scopes(shard.warmup_scopes(["TalariaTests/ChatCodeBlockCopyConfirmationTests"], catch_all=True)),
                         all_scopes)
        self.assertEqual(shard.format_warmup_scopes(shard.warmup_scopes(["TalariaTests/UnmappedFutureHostedTests"])),
                         all_scopes)
        # CLI subcommand supports both shard JSON and --identifiers (used by scripts/test-ios).
        result = subprocess.run([sys.executable, str(SCRIPT), "warmup-scopes", "--identifiers",
                                 "TalariaTests/ChatCodeBlockCopyConfirmationTests"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "none")

    def test_selection_arguments(self):
        selected = shard.plan(lane("Heavy1/testSlow"), table=TABLE, repetitions=3)["shards"][0]
        self.assertEqual(shard.selection(selected), ["-only-testing:TalariaTests/Heavy1/testSlow", "-test-iterations", "3",
                                                     "-run-tests-until-failure"])
        # A full run's last shard runs everything the others do not, so a class the scanner missed still runs.
        full = shard.plan({"mode": "full", "identifiers": ["TalariaTests"]}, table=TABLE, classes=["Heavy1", "Heavy2", "Notify"])
        self.assertEqual([shard.selection(entry) for entry in full["shards"]],
                         [["-only-testing:TalariaTests/Heavy1", "-only-testing:TalariaTests/Notify"],
                          ["-only-testing:TalariaTests", "-skip-testing:TalariaTests/Heavy1", "-skip-testing:TalariaTests/Notify"]])
        self.assertTrue(full["shards"][-1]["catch_all"] and not full["partial"])

    def test_an_empty_lane_has_no_shards(self):
        with self.assertRaisesRegex(ValueError, "empty lane"):
            shard.plan({"mode": "empty", "identifiers": []}, table=TABLE)

    def test_a_full_plan_runs_every_hosted_class_of_this_checkout(self):
        classes = shard.discover()
        result = shard.plan({"mode": "full", "identifiers": ["TalariaTests"]})
        lanes = [entry for entry in result["shards"] if not entry.get("duo")]
        (native,) = [entry for entry in result["shards"] if entry.get("duo")]
        self.assertEqual(sorted(name.split("/")[1] for entry in lanes for name in entry["planned"]), classes)
        # The native Duo shard takes the fifth slot beside the build; its known failures stay out, named by ticket.
        self.assertEqual(len(lanes), result["width"])
        self.assertLessEqual(result["width"], shard.MAX_SHARDS - 1)
        self.assertTrue(native["planned"])
        self.assertEqual(native["skip"], sorted(shard.app_test_plan.DUO_KNOWN_FAILURES))

    def test_every_hosted_class_has_a_measured_weight(self):
        self.assertEqual(set(shard.discover()) - shard.weights()["classes"].keys(), set())

    def test_package_test_methods_are_not_compiled_into_the_hosted_target(self):
        hosted = shard.universe()
        self.assertEqual([unit.name for unit in hosted.units
                          if unit.path.startswith(shard.app_test_plan.PACKAGE_DIR) and hosted.is_test(unit)], [])

    def test_full_run_assigns_each_native_method_only_to_the_duo(self):
        shards = shard.plan({"mode": "full", "identifiers": ["TalariaTests"]})["shards"]
        phones = [entry for entry in shards if not entry.get("duo")]
        (duo,) = [entry for entry in shards if entry.get("duo")]
        self.assertIn("TalariaTests/HostedWindowTests/testAHostedWindowReportsNoHinge", duo["only"])
        for entry in phones:
            args = shard.selection(entry)
            for method in duo["only"]:
                if entry["catch_all"] or method.rsplit("/", 1)[0] in entry["only"]:
                    self.assertIn(f"-skip-testing:{method}", args)

    def test_a_full_suite_at_reduced_width_keeps_every_class_and_proves_it(self):
        classes = ["Heavy1", "Heavy2", "Heavy3", "Light", "Notify"]
        # Another macOS job beside the build leaves the full suite three shards.
        result = shard.plan({"mode": "full", "identifiers": ["TalariaTests"]}, reserved=1, table=TABLE, classes=classes)
        self.assertEqual(result["width"], 3)
        ran = {entry["shard"]: [f"{name}/testA" for name in entry["planned"]] for entry in result["shards"]}
        ran[3].append("TalariaTests/Unlisted/testNew")  # A class the scanner missed runs in the catch-all shard.
        lines = shard.check(result, ran)
        self.assertIn("- The catch-all shard also ran unplanned TalariaTests/Unlisted", lines)
        self.assertIn("full suite", lines[-1])


class ReceiptTests(unittest.TestCase):
    PLAN = {"partial": True, "shards": [
        {"shard": 1, "target": "TalariaTests", "planned": ["TalariaTests/A", "TalariaTests/B/testOne"], "catch_all": False, "repetitions": 1},
        {"shard": 2, "target": "TalariaTests", "planned": ["TalariaTests/C"], "catch_all": False, "repetitions": 1}]}
    RAN = {1: ["TalariaTests/A/testX", "TalariaTests/A/testY", "TalariaTests/B/testOne"], 2: ["TalariaTests/C/testZ"]}

    def test_gate_and_report_read_the_workflow_receipts(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            plan = output / "plan.json"
            plan.write_text(json.dumps({**self.PLAN, "shards": [
                {**entry, "estimate": 10} for entry in self.PLAN["shards"]
            ]}))
            for number, identifiers in self.RAN.items():
                (output / f"shard-{number}.txt").write_text("\n".join(identifiers))
                (output / f"shard-{number}.time").write_text(str(number * 5))
            for command, expected in (("check", "partial"), ("report", "Slowest shard: 2, 10 s")):
                with self.subTest(command):
                    result = subprocess.run([sys.executable, str(SCRIPT), command, str(plan), directory],
                                            capture_output=True, text=True)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn(expected, result.stdout)

    def test_receipts_must_match_the_plan_exactly(self):
        lines = shard.check(self.PLAN, self.RAN)
        self.assertIn("partial", lines[-1])
        broken = {
            "ran nothing for planned TalariaTests/B/testOne": {**self.RAN, 1: ["TalariaTests/A/testX"]},
            "TalariaTests/A/testX ran 2 times in shard 1": {**self.RAN, 1: [*self.RAN[1], "TalariaTests/A/testX"]},
            "ran in shard 1 and shard 2": {**self.RAN, 2: ["TalariaTests/C/testZ", "TalariaTests/A/testX"]},
            "outside TalariaTests": {**self.RAN, 2: ["TalariaKitTests/C/testZ"]},
            "ran unplanned TalariaTests/B/testTwo": {**self.RAN, 1: [*self.RAN[1], "TalariaTests/B/testTwo"]},
            "shard 2 ran no tests": {**self.RAN, 2: []},
            "expected receipts for shards [1, 2]": {1: self.RAN[1]},
        }
        for message, ran in broken.items():
            with self.subTest(message), self.assertRaisesRegex(ValueError, message.replace("[", r"\[").replace("]", r"\]")):
                shard.check(self.PLAN, ran)

    def test_a_focused_run_may_repeat_up_to_its_attempts(self):
        plan = {"shards": [{**self.PLAN["shards"][0], "planned": ["TalariaTests/B/testOne"], "repetitions": 3}]}
        shard.check(plan, {1: ["TalariaTests/B/testOne"] * 3})
        with self.assertRaisesRegex(ValueError, "4 times"):
            shard.check(plan, {1: ["TalariaTests/B/testOne"] * 4})

    def test_cases_and_attempts_come_from_the_result_bundle_or_the_package_log(self):
        def case(identifier, results):
            return {"nodeType": "Test Case", "nodeIdentifier": identifier, "result": results[-1],
                    "children": [{"nodeType": "Repetition", "result": result} for result in results] if len(results) > 1 else []}
        bundle = {"testNodes": [{"nodeType": "Test Plan", "children": [{"nodeType": "Unit test bundle", "name": "TalariaTests",
                  "children": [{"nodeType": "Test Suite", "name": "B", "children": [
                      case("B/testOne()", ["Passed", "Passed", "Failed"]), case("B/testTwo()", ["Passed"])]}]}]}]}
        log = ("Test Case '-[TalariaKitTests.D testX]' started.\n"
               "Test Case '-[TalariaKitTests.D testX]' passed (0.003 seconds).\n"
               "Test Case '-[TalariaKitTests.D testY]' failed (0.010 seconds).\n")
        with tempfile.TemporaryDirectory() as directory:
            results, output = Path(directory) / "results.json", Path(directory) / "package.log"
            results.write_text(json.dumps(bundle))
            output.write_text(log)
            self.assertEqual(shard.cases(results), ["TalariaTests/B/testOne"] * 3 + ["TalariaTests/B/testTwo"])
            self.assertEqual(shard.attempts(results), {"TalariaTests/B/testOne": (3, 3), "TalariaTests/B/testTwo": (1, None)})
            self.assertEqual(shard.cases(output), ["TalariaKitTests/D/testX", "TalariaKitTests/D/testY"])

    def test_a_package_lane_checks_and_filters_as_one_shard(self):
        plan = {"lanes": {"TalariaKitTests": {"mode": "explicit", "identifiers": ["TalariaKitTests/D", "TalariaKitTests/E/testF"]}}}
        self.assertEqual(shard.swift_filter(plan), r"^TalariaKitTests\.D/|^TalariaKitTests\.E/testF$")
        shard.check(plan, {1: ["TalariaKitTests/D/testX", "TalariaKitTests/E/testF"]})
        with self.assertRaisesRegex(ValueError, "ran nothing for planned TalariaKitTests/E/testF"):
            shard.check(plan, {1: ["TalariaKitTests/D/testX"]})


class NativeDuoTests(unittest.TestCase):
    @staticmethod
    def bundle(*cases):
        def case(identifier, runs):
            return {"nodeType": "Test Case", "nodeIdentifier": identifier, "result": runs[-1][0], "children": [
                {"nodeType": "Repetition", "result": result,
                 "children": [{"nodeType": "Failure Message", "name": message} for message in messages]}
                for result, *messages in runs]}
        return {"testNodes": [{"nodeType": "Test Plan", "children": [{"nodeType": "Unit test bundle", "name": "TalariaTests",
                "children": [{"nodeType": "Test Suite", "name": "B", "children": [case(*item) for item in cases]}]}]}]}

    def test_native_duo_tests_get_their_own_shard_within_the_five_slots(self):
        native = (["TalariaTests/Heavy1/testSlow", "TalariaTests/Split"], {"TalariaTests/Split/testKnown": "TAL-2563"})
        four = lane("Heavy1", "Heavy2", "Heavy3", "Heavy4")
        cases = [
            # Four heavy classes alone take four shards; beside the Duo shard at most three, and two finish as early.
            ("the lane gives up a shard for the Duo", four, {}, 2),
            ("a lane with no native Duo test adds none", four, {"native": lambda identifiers: ([], {})}, 4),
        ]
        for name, selected, options, width in cases:
            with self.subTest(name):
                result = shard.plan(selected, table=TABLE, **{"native": lambda identifiers: native, **options})
                self.assertEqual(result["width"], width)
                self.assertLessEqual(len(result["shards"]), shard.MAX_SHARDS)
                duo = [entry for entry in result["shards"] if entry.get("duo")]
                if name.startswith("the lane"):
                    self.assertEqual(duo[0]["shard"], len(result["shards"]))
                    self.assertEqual(shard.selection(duo[0]), ["-only-testing:TalariaTests/Heavy1/testSlow",
                                                               "-only-testing:TalariaTests/Split",
                                                               "-skip-testing:TalariaTests/Split/testKnown"])
                else:
                    self.assertEqual(duo, [])

    def test_shards_are_listed_longest_first_with_the_duo_in_its_place(self):
        # GitHub starts a limited matrix in list order, so a long shard listed last ends the run late (TAL-3641).
        table = {**TABLE, "classes": {**TABLE["classes"], "Big": 310.0}}
        # Big and Heavy1 open the two phone shards, and Light makes the second the longer one.
        for name, native, listed in [
            ("a short Duo shard", ["Split"], [(False, 400.0), (False, 310.0), (True, 20.0)]),
            ("a long Duo shard", ["Heavy3", "Split"], [(False, 400.0), (True, 320.0), (False, 310.0)]),
        ]:
            with self.subTest(name):
                duo_planned = [f"TalariaTests/{cls}" for cls in native]
                result = shard.plan(lane("Big", "Heavy1", "Light", *native), table=table,
                                    native=lambda identifiers: (duo_planned, {}))
                self.assertEqual([(entry.get("duo", False), entry["estimate"]) for entry in result["shards"]], listed)

    def test_mixed_selection_routes_by_device_even_when_both_tests_read_the_bar(self):
        selection = lane("AppSidebarPresentationTests/testPushModeSlidesTheScreen",
                         "AppSidebarPresentationTests/testVerticalBarModePresentsOverTheScreen",
                         "RegularSplitHostedTests/testFoldingKeepsTheCompanionPagesToolResult",
                         "SessionListHostedTests/testSettingsAvatarJoinsTheDuoVerticalToolbar")
        phone, duo = shard.plan(selection, table=TABLE)["shards"]
        horizontal, vertical, companion, cover = selection["identifiers"]
        self.assertEqual(phone["only"], [horizontal, companion])
        self.assertEqual(duo["only"], [vertical, cover])

    def test_a_native_method_alone_needs_no_phone_shard(self):
        selection = lane("TalkModeHostedTests/testOnTheDuosVerticalBarTheControlsAreBarItems")
        result = shard.plan(selection)
        self.assertEqual([(entry.get("duo"), entry["only"]) for entry in result["shards"]],
                         [(True, selection["identifiers"])])

    def test_focused_diagnostics_run_known_failures_on_duo(self):
        identifier = "TalariaTests/ToolbarPriorityHostedTests/testChatsPrioritiesReachTheNativeToolbar"
        for count in (1, 3):
            with self.subTest(attempts=count):
                request = shard.focus(count, [identifier])
                result = shard.plan(request["lanes"]["TalariaTests"], repetitions=request["repetitions"])
                (entry,) = result["shards"]
                self.assertTrue(entry.get("duo"), entry)
                self.assertEqual((entry["only"], entry["skip"], entry["repetitions"]), ([identifier], [], count))

    def test_a_focused_native_duo_run_repeats_on_the_duo(self):
        identifier = "TalariaTests/TalkModeHostedTests/testOnTheDuosVerticalBarTheControlsAreBarItems"
        result = shard.plan({"mode": "explicit", "identifiers": [identifier]}, repetitions=20, table=TABLE)
        (entry,) = result["shards"]
        self.assertTrue(entry.get("duo"))
        self.assertEqual(shard.selection(entry), [f"-only-testing:{identifier}", "-test-iterations", "20",
                                                  "-run-tests-until-failure"])
        shard.check(result, {1: [identifier] * 20})

    def test_the_gate_rejects_native_receipts_on_the_phone_even_when_the_duo_skips(self):
        method = "TalariaTests/Split/testA"
        result = shard.plan(lane("Split"), table=TABLE, native=lambda identifiers: ([method], {}))
        phone = {1: [method, "TalariaTests/Split/testB"]}
        with self.assertRaisesRegex(ValueError, "Split/testA"):
            shard.check(result, {**phone, 2: [method]})
        with self.assertRaisesRegex(ValueError, "Split/testA"):
            shard.check(result, phone, {2: "no Duo runtime"})

    def test_the_native_duo_shard_reports_its_receipt_or_skip(self):
        result = shard.plan(lane("Heavy1", "Split"), table=TABLE,
                            native=lambda identifiers: (["TalariaTests/Split"], {"TalariaTests/Split/testKnown": "TAL-2563"}))
        duo = result["shards"][-1]["shard"]
        lane_ran = {1: ["TalariaTests/Heavy1/testA"]}
        lines = shard.check(result, {**lane_ran, duo: ["TalariaTests/Split/testA", "TalariaTests/Split/testB"]})
        self.assertEqual(lines[-1], f"- Native iPhone Duo shard {duo}: 2 test case(s) for 1 planned identifier(s); "
                                    "left out TalariaTests/Split/testKnown (TAL-2563)")
        skipped = shard.check(result, lane_ran, {duo: "no Duo runtime"})
        self.assertEqual(skipped[-1], f"- Native iPhone Duo shard {duo}: skipped, no Duo runtime")
        # CI's pass receipt leaves these out.
        self.assertEqual(shard.unrun(result, {duo: "no Duo runtime"}), ["TalariaTests/Split"])
        self.assertEqual(shard.unrun(result, {}), [])
        broken = {
            "has no receipt and no skip reason": {},
            "ran unplanned TalariaTests/Split/testKnown": {duo: ["TalariaTests/Split/testA", "TalariaTests/Split/testKnown"]},
            "ran unplanned TalariaTests/Heavy1/testA": {duo: ["TalariaTests/Split/testA", "TalariaTests/Heavy1/testA"]},
            "TalariaTests/Split/testA ran 2 times": {duo: ["TalariaTests/Split/testA"] * 2},
        }
        for message, receipt in broken.items():
            with self.subTest(message), self.assertRaisesRegex(ValueError, message):
                shard.check(result, {**lane_ran, **receipt})

    def test_the_native_duo_proof_names_its_device_and_each_outcome(self):
        entry = {"shard": 4, "known_failures": {"TalariaTests/B/testKnown": "TAL-2563"}}
        results = self.bundle(("B/testOne()", [("Passed",)]), ("B/testTwo()", [("Skipped",)]))
        device = {"name": "iPhone Duo", "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo",
                  "runtime": "com.apple.CoreSimulator.SimRuntime.iOS-27-1", "udid": "DUO-UDID"}
        self.assertEqual(shard.native(entry, results, device), [
            "### Native iPhone Duo shard 4",
            "- Device: iPhone Duo (com.apple.CoreSimulator.SimDeviceType.iPhone-Duo), "
            "com.apple.CoreSimulator.SimRuntime.iOS-27-1, DUO-UDID",
            "- Passed: 1", "- Skipped: 1", "  - TalariaTests/B/testTwo",
            "- Left out: TalariaTests/B/testKnown, a known Duo failure (TAL-2563)"])

class FocusTests(unittest.TestCase):
    def test_a_focused_request_is_validated_against_the_checkout(self):
        method = "TalariaTests/SessionListHostedTests/testDeepLinkedChatKeepsNavigationStackAndToolbarMountedOnPhone"
        result = shard.focus("5", [method])
        self.assertEqual((result["target"], result["repetitions"], result["lanes"]["TalariaTests"]["identifiers"]),
                         ("TalariaTests", 5, [method]))
        self.assertEqual(result["lanes"]["TalariaKitTests"]["mode"], "empty")
        invalid = {
            "no test method testTypo": ("1", ["TalariaTests/SessionListHostedTests/testTypo"]),
            "no test class SessionListHostedTest": ("1", ["TalariaTests/SessionListHostedTest"]),
            "from 1 to 100": ("101", [method]),
            "not '0'": ("0", [method]),
            "one of TalariaKitTests, TalariaTests": ("1", [method, "TalariaKitTests/SharedContractTests"]),
            "at least one": ("1", []),
        }
        for message, (repetitions, identifiers) in invalid.items():
            with self.subTest(message), self.assertRaisesRegex(ValueError, message):
                shard.focus(repetitions, identifiers)


if __name__ == "__main__":
    unittest.main()
