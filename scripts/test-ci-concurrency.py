#!/usr/bin/env python3
"""CI's concurrency policy, evaluated from the real ci.yml against synthetic event contexts (TAL-1656, TAL-2461).

Initial attempts share one group per pull request, and main's initial push runs share one, so a newer head or push
cancels superseded work. Manual runs of one commit on one ref queue behind each other (TAL-3522). A retry gets its own
run-scoped group. Neither can cancel or delay a pull request's or main push's checks."""

import importlib.util
import json
import math
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("hosted", Path(__file__).with_name("check-hosted-runners.py"))
hosted = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hosted)

TOKEN = re.compile(r"\s*(?:('(?:[^']|'')*')|(\d+)|(==|!=|&&|\|\||[!(),])|([A-Za-z_][\w.*-]*))")


def number(value):
    if value is None or isinstance(value, (bool, int, float)):
        return int(value or 0) if not isinstance(value, float) else value
    try:
        return float(value) if value.strip() else 0
    except ValueError:
        return math.nan


def equal(left, right):
    """GitHub's loose equality: mismatched types compare as numbers; strings ignore case."""
    if isinstance(left, str) and isinstance(right, str):
        return left.lower() == right.lower()
    return number(left) == number(right)


def text(value):
    return "" if value is None else str(value).lower() if isinstance(value, bool) else str(value)


def evaluate(expression, context):
    """The subset of GitHub's expression syntax ci.yml's concurrency uses."""
    tokens, position = [], 0
    while position < len(expression.rstrip()):
        match = TOKEN.match(expression, position)
        if not match:
            raise ValueError(f"cannot parse {expression[position:]!r}")
        tokens.append(match.groups())
        position = match.end()
    tokens.append((None, None, None, None))
    index = 0

    def take(operator=None):
        nonlocal index
        token = tokens[index]
        if operator is not None and token[2] != operator:
            raise ValueError(f"expected {operator!r} in {expression!r}")
        index += 1
        return token

    def either():
        value = both()
        while tokens[index][2] == "||":
            take()
            right = both()
            value = value or right
        return value

    def both():
        value = comparison()
        while tokens[index][2] == "&&":
            take()
            right = comparison()
            value = value and right
        return value

    def comparison():
        value = unary()
        while tokens[index][2] in ("==", "!="):
            same = take()[2] == "=="
            value = equal(value, unary()) == same
        return value

    def unary():
        if tokens[index][2] == "!":
            take()
            return not unary()
        if tokens[index][2] == "(":
            take()
            value = either()
            take(")")
            return value
        literal, digits, _, name = take()
        if literal is not None:
            return literal[1:-1].replace("''", "'")
        if digits is not None:
            return int(digits)
        if name in ("true", "false", "null"):
            return {"true": True, "false": False, "null": None}[name]
        if tokens[index][2] == "(":
            take()
            arguments = [] if tokens[index][2] == ")" else [either()]
            while tokens[index][2] == ",":
                take()
                arguments.append(either())
            take(")")
            if name == "fromJSON":
                return json.loads(arguments[0])
            if name == "contains":
                return any(equal(item, arguments[1]) for item in arguments[0] or [])
            if name != "format":
                raise ValueError(f"unsupported function {name}")
            return re.sub(r"\{(\d+)\}", lambda found: text(arguments[1 + int(found.group(1))]), arguments[0])
        value = context
        for part in name.split("."):
            if part == "*":
                continue
            if isinstance(value, list):
                value = [item.get(part) for item in value]
            else:
                value = value.get(part) if isinstance(value, dict) else None
        return value

    value = either()
    if tokens[index][2] is not None or tokens[index][3] is not None:
        raise ValueError(f"trailing tokens in {expression!r}")
    return value


def render(value, context):
    """A workflow value: a lone expression keeps its type; otherwise expressions interpolate into the string."""
    if not isinstance(value, str):
        return value
    lone = re.fullmatch(r"\$\{\{(.*?)\}\}", value.strip(), re.S)
    if lone:
        return evaluate(lone.group(1), context)
    return re.sub(r"\$\{\{(.*?)\}\}", lambda found: text(evaluate(found.group(1), context)), value, flags=re.S)


WORKFLOW = hosted.load(ROOT / ".github/workflows/ci.yml")
CONCURRENCY = WORKFLOW["concurrency"]
APP_MAIN_WORKFLOW = hosted.load(ROOT / ".github/workflows/app-main-ci.yml")
APP_MAIN_CONCURRENCY = APP_MAIN_WORKFLOW["concurrency"]


def run(event_name, run_id, sha, attempt=1, pr=None, ref="refs/heads/main", concurrency=CONCURRENCY):
    event = {"pull_request": {"number": pr, "head": {"sha": sha}}} if pr is not None else {}
    ref = f"refs/pull/{pr}/merge" if pr is not None else ref
    context = {"github": {"event_name": event_name, "run_id": run_id, "run_attempt": attempt, "sha": sha,
                          "ref": ref, "event": event}}
    return render(concurrency["group"], context), bool(render(concurrency["cancel-in-progress"], context))


def cancels(newer, running):
    """Whether starting `newer` cancels `running`: same group and the newcomer cancels in-progress work."""
    return newer[0] == running[0] and newer[1]


class ServerMatrixTests(unittest.TestCase):
    def test_only_json_runs_latency_in_full_ci(self):
        matrix = hosted.load(ROOT / ".github/workflows/web-verify.yml")["jobs"]["server"]["strategy"]["matrix"]
        for full in (True, False):
            context = {"inputs": {"full": full}}
            latency = [backend for backend in render(matrix["storage"], context)
                       for shard in render(matrix["shard"], context)
                       if shard == "latency" and {"storage": backend, "shard": shard} not in matrix["exclude"]]
            self.assertEqual(latency, ["json"] if full else [])


class FullDepthTests(unittest.TestCase):
    def test_a_manual_run_or_the_full_ci_label_runs_web_at_full_depth(self):
        full = WORKFLOW["jobs"]["web"]["with"]["full"]
        for event, labels, expected in (("workflow_dispatch", None, True), ("pull_request", ["web", "full-ci"], True),
                                        ("pull_request", ["hosted-tests"], False), ("pull_request", [], False),
                                        ("push", None, False)):
            with self.subTest(event=event, labels=labels):
                payload = {} if labels is None else {"pull_request": {"labels": [{"name": name} for name in labels]}}
                self.assertEqual(render(full, {"github": {"event_name": event, "event": payload}}), expected)


class FailFastTests(unittest.TestCase):
    def test_a_pull_request_stops_only_matrices_no_receipt_join_reads(self):
        """A failed shard ends its siblings on a pull request. Main and full runs report every failure, and the Sidecar
        and App hosted joins need each shard's receipt (TAL-3522)."""
        for event, expected in (("pull_request", {"smoke", "agent-upgrade", "server", "frontend-unit", "frontend-e2e-specs"}),
                                ("push", set()), ("workflow_dispatch", set())):
            with self.subTest(event=event):
                stopping = {name for path in ("web-verify", "web-docker-smoke", "app-tests")
                            for name, job in hosted.load(ROOT / f".github/workflows/{path}.yml")["jobs"].items()
                            if "matrix" in job.get("strategy", {})
                            and render(job["strategy"].get("fail-fast", True), {"github": {"event_name": event}})}
                self.assertEqual(stopping, expected)


class WebBuildTests(unittest.TestCase):
    def test_web_build_runs_only_for_suites_that_consume_it(self):
        """Outside a full run Playwright may have no spec to run. Without the build, selecting it alone would skip the
        whole Web workflow, which fails the gate (TAL-3623). Sidecar shards build only on shard 1 and never consume
        web-build (TAL-3642)."""
        build = hosted.load(ROOT / ".github/workflows/web-verify.yml")["jobs"]["web-build"]
        suites = ("server", "sidecar", "frontend", "e2e")
        for selected in (None, *suites):
            with self.subTest(selected=selected):
                inputs = {suite: suite == selected for suite in suites}
                self.assertEqual(bool(evaluate(build["if"], {"inputs": inputs})), selected in ("server", "frontend", "e2e"))

    def test_test_shards_start_without_waiting_on_the_shared_build(self):
        """Only jobs that consume the built frontend wait for web-build; test shards start right away and only
        Sidecar shard 1 sets up Node and builds the server (TAL-3642)."""
        jobs = hosted.load(ROOT / ".github/workflows/web-verify.yml")["jobs"]
        def needs(name):
            value = jobs[name].get("needs", [])
            return [value] if isinstance(value, str) else list(value)
        for name in ("server-checks", "frontend-static", "frontend-e2e", "frontend-e2e-specs"):
            with self.subTest(waits=name):
                self.assertIn("web-build", needs(name))
        for name in ("server", "frontend-unit", "sidecar"):
            with self.subTest(independent=name):
                self.assertNotIn("web-build", needs(name))
        toolchain = next(step for step in jobs["sidecar"]["steps"]
                         if step.get("uses") == "./.github/actions/web-toolchain")
        self.assertEqual(toolchain["with"].get("prebuilt"), None)
        for shard, expected in ((1, True), (2, False), (8, False)):
            with self.subTest(sidecar_shard=shard):
                self.assertEqual(bool(render(toolchain["with"]["node"], {"matrix": {"shard": shard}})), expected)


class DockerSmokeConcurrencyTests(unittest.TestCase):
    def test_parallel_variants_share_one_image_producer(self):
        jobs = hosted.load(ROOT / ".github/workflows/web-docker-smoke.yml")["jobs"]
        smoke = jobs["smoke"]
        self.assertEqual(smoke.get("needs"), "build-image")
        self.assertNotIn("matrix", jobs["build-image"].get("strategy", {}))
        # One job runs several variants at once on one host (TAL-3627); each variant runs in exactly one.
        self.assertCountEqual(" ".join(smoke["strategy"]["matrix"]["variants"]).split(),
                              ["single", "two-container", "three-container", "auto-uid", "explicit-uid"])
        self.assertFalse(jobs["agent-upgrade"].get("needs"))
        self.assertCountEqual(jobs["agent-upgrade"]["strategy"]["matrix"]["layout"],
                              ["two-container", "three-container"])


class ConcurrencyTests(unittest.TestCase):
    def test_retry_of_an_older_head_or_push_cannot_cancel_the_latest_run(self):
        for event, pr in (("pull_request", 42), ("push", None)):
            for attempt in (2, "2", 3, "3"):
                with self.subTest(event=event, attempt=attempt):
                    latest = run(event, 200, "b" * 40, attempt=1, pr=pr)
                    retry = run(event, 100, "a" * 40, attempt=attempt, pr=pr)
                    self.assertNotEqual(retry[0], latest[0])
                    self.assertFalse(cancels(retry, latest))
                    self.assertFalse(cancels(latest, retry))

    def test_a_newer_main_push_cancels_the_run_it_supersedes(self):
        for attempt in (1, "1"):
            with self.subTest(attempt=attempt):
                older = run("push", 100, "a" * 40, attempt=attempt)
                newer = run("push", 200, "b" * 40, attempt=attempt)
                self.assertEqual(newer[0], older[0])
                self.assertTrue(cancels(newer, older))

    def test_successive_initial_heads_share_the_group_and_cancel_superseded_work(self):
        for attempt in (1, "1"):
            with self.subTest(attempt=attempt):
                older = run("pull_request", 100, "a" * 40, attempt=attempt, pr=42)
                newer = run("pull_request", 200, "b" * 40, attempt=attempt, pr=42)
                self.assertEqual(newer[0], older[0])
                self.assertTrue(cancels(newer, older))

    def test_runs_outside_one_initial_group_are_isolated(self):
        initial = run("pull_request", 100, "a" * 40, pr=42)
        others = [
            run("pull_request", 101, "a" * 40, pr=43),
            run("pull_request", 102, "a" * 40, attempt="2", pr=42),
            run("push", 103, "a" * 40),
            run("push", 104, "a" * 40, attempt=2),
            run("workflow_dispatch", 106, "a" * 40),
            run("workflow_dispatch", 107, "b" * 40),
            run("workflow_dispatch", 108, "a" * 40, ref="refs/heads/topic"),
            run("workflow_dispatch", 109, "a" * 40, attempt=2),
        ]
        groups = [initial[0], *(other[0] for other in others)]
        self.assertEqual(len(set(groups)), len(groups), groups)
        for other in others:
            self.assertFalse(cancels(other, initial), other)
            self.assertFalse(cancels(initial, other), other)

    def test_a_second_manual_run_of_a_commit_waits_for_the_first(self):
        for ref in ("refs/heads/main", "refs/heads/topic"):
            for attempt in (1, "1"):
                with self.subTest(ref=ref, attempt=attempt):
                    first = run("workflow_dispatch", 100, "a" * 40, attempt=attempt, ref=ref)
                    second = run("workflow_dispatch", 200, "a" * 40, attempt=attempt, ref=ref)
                    self.assertEqual(second[0], first[0])
                    self.assertFalse(cancels(second, first))

    def test_only_a_manual_run_s_first_attempt_looks_for_one_that_passed(self):
        step, = (step for step in WORKFLOW["jobs"]["changes"]["steps"] if step.get("id") == "earlier")
        for event, attempt, looks in (("workflow_dispatch", 1, True), ("workflow_dispatch", 2, False),
                                      ("push", 1, False), ("pull_request", 1, False)):
            with self.subTest(event=event, attempt=attempt):
                context = {"github": {"event_name": event, "run_attempt": attempt}}
                self.assertEqual(evaluate(step["if"], context), looks)

    def test_a_retry_keeps_its_own_runs_group(self):
        self.assertEqual(run("push", 103, "a" * 40, attempt=2)[0], run("push", 103, "a" * 40, attempt=3)[0])

    def test_web_docs_cancels_superseded_prs_queues_pushes_and_isolates_retries(self):
        concurrency = hosted.load(ROOT / ".github/workflows/web-docs.yml").get("concurrency")
        self.assertIsNotNone(concurrency, "web-docs.yml must define a concurrency group")
        older_pr = run("pull_request", 100, "a" * 40, attempt=1, pr=42, concurrency=concurrency)
        newer_pr = run("pull_request", 200, "b" * 40, attempt=1, pr=42, concurrency=concurrency)
        other_pr = run("pull_request", 201, "b" * 40, attempt=1, pr=43, concurrency=concurrency)
        self.assertEqual(newer_pr[0], older_pr[0])
        self.assertTrue(cancels(newer_pr, older_pr))
        self.assertNotEqual(other_pr[0], older_pr[0])

        older_push = run("push", 300, "a" * 40, attempt=1, concurrency=concurrency)
        newer_push = run("push", 301, "b" * 40, attempt=1, concurrency=concurrency)
        self.assertEqual(newer_push[0], older_push[0])
        self.assertFalse(cancels(newer_push, older_push))

        retry_pr = run("pull_request", 100, "a" * 40, attempt=2, pr=42, concurrency=concurrency)
        self.assertNotEqual(retry_pr[0], newer_pr[0])
        self.assertFalse(cancels(retry_pr, newer_pr))

    def test_app_main_ci_queues_without_cancelling_running_work_and_isolates_retries(self):
        # Initial main push runs share one group with cancel-in-progress: false so GitHub keeps one running and one
        # pending run, replacing only the pending one on newer merges (TAL-3640).
        for attempt in (1, "1"):
            with self.subTest(attempt=attempt):
                running = run("push", 100, "a" * 40, attempt=attempt, concurrency=APP_MAIN_CONCURRENCY)
                newer = run("push", 200, "b" * 40, attempt=attempt, concurrency=APP_MAIN_CONCURRENCY)
                self.assertEqual(newer[0], running[0])
                self.assertFalse(cancels(newer, running))
                self.assertNotEqual(running[0], run("push", 100, "a" * 40, attempt=attempt)[0])
        for attempt in (2, "2", 3, "3"):
            with self.subTest(retry_attempt=attempt):
                latest = run("push", 200, "b" * 40, attempt=1, concurrency=APP_MAIN_CONCURRENCY)
                retry = run("push", 100, "a" * 40, attempt=attempt, concurrency=APP_MAIN_CONCURRENCY)
                self.assertNotEqual(retry[0], latest[0])
                self.assertFalse(cancels(retry, latest))
                self.assertFalse(cancels(latest, retry))
        self.assertEqual(
            run("push", 103, "a" * 40, attempt=2, concurrency=APP_MAIN_CONCURRENCY)[0],
            run("push", 103, "a" * 40, attempt=3, concurrency=APP_MAIN_CONCURRENCY)[0],
        )

    def test_ci_push_never_starts_app_job_while_pr_and_manual_still_do(self):
        condition = WORKFLOW["jobs"]["app"]["if"]
        for event, changes_result, app, decode, expected in (
            ("push", "success", "true", "false", False),
            ("push", "success", "false", "true", False),
            ("push", "failure", "false", "false", False),
            ("pull_request", "success", "true", "false", True),
            ("pull_request", "success", "false", "true", True),
            ("pull_request", "success", "false", "false", False),
            ("pull_request", "failure", "false", "false", True),
            ("workflow_dispatch", "success", "true", "false", True),
            ("workflow_dispatch", "success", "false", "false", False),
        ):
            with self.subTest(event=event, changes_result=changes_result, app=app, decode=decode):
                context = {
                    "github": {"event_name": event},
                    "needs": {"changes": {"result": changes_result, "outputs": {"app": app, "contract_decode": decode}}},
                }
                self.assertEqual(bool(render(condition.replace("!cancelled() && ", ""), context)), expected)

    def test_evaluator_follows_github_loose_equality(self):
        context = {"github": {"run_attempt": "1", "n": 7}}
        self.assertTrue(evaluate("github.run_attempt == 1", context))
        self.assertTrue(evaluate("github.run_attempt == '1'", context))
        self.assertFalse(evaluate("github.run_attempt != 1", context))
        self.assertEqual(evaluate("github.missing || format('x-{0}-{1}', github.n, true)", context), "x-7-true")
        self.assertEqual(evaluate("!(github.n == 7) && 'a' || 'b'", context), "b")


if __name__ == "__main__":
    unittest.main()
