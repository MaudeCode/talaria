#!/usr/bin/env python3
"""Map failed CI jobs to their evidence and reproduction: the report a main or release repair session works from
(TAL-1103, TAL-2397, TAL-2460). Forge decides when a repair session starts (FORGE-136); docs/main-ci-repair.md is the
session's guide.

report    A repair session's entry point: given a run ID, re-reads that main or release run from GitHub and prints
          its verified failure report, or why there is nothing to repair.
findings  Everything the session reads about its own repair PR, and a text-free wait for its next change.
land      Merges the session's repair PR at an exact head once CI Gate passed there, and reads the merge back on main.
base      CI's path detection on a main push: prints the commit of the last earlier main run that completed, whose
          changes since a newer push's run tests (TAL-2461); nothing when none did.
passed    CI's path detection on a manual run: prints the ID of the manual run that already passed this commit on this
          ref, so this one selects no suite (TAL-3522); nothing when none did.

GitHub is read through `gh`. Only `land` writes: a repair PR's merge. A failure a session leaves is recorded in Kanvil
TAL, never on GitHub (TAL-2574).
"""

import argparse
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import time
import urllib.parse

REPOSITORY = "MaudeCode/talaria"
WORKFLOW = ".github/workflows/ci.yml"
APP_WORKFLOW = ".github/workflows/app-main-ci.yml"
RELEASE_WORKFLOW = ".github/workflows/production-cutover.yml"
BRANCH = "main"
GATE = "CI Gate"
APP_GATE = "App CI Gate"
CHANGES = "Detect changed paths"
# App jobs named for their lane, not the tests their plan picked (app-tests.yml, TAL-2390, TAL-2402).
SELECTIVE = re.compile(r"^App / App (?:build and )?(?:selected|repeated) ")
# The notice CHANGES leaves on a main push: "since <commit>", or "every suite" (TAL-2461).
RANGE = "Tested range"
# The step of CHANGES that runs only when a manual run selected no suite (TAL-3522).
REPEATED = "Name the earlier manual run"
TIMEOUT_ANNOTATION = "exceeded the maximum execution time"
MAX_NAME = 200
# The first segment of a job name routes it to the component check that reproduces it.
COMPONENTS = {"App": "app", "App static checks": "app", "App simulator tooling": "app", "App tooling": "app",
              "web": "web", "web-agent-image": "web", "web-docker": "docker", "relay": "relay",
              "Web contract probe": "contracts", "tooling": "tooling", CHANGES: "tooling",
              GATE: "tooling", APP_GATE: "tooling", "Experimental Web": "tooling"}


class GitHub:
    def get(self, path):
        result = subprocess.run(["gh", "api", "-H", "Accept: application/vnd.github+json", path],
                                capture_output=True, text=True, check=True)
        return json.loads(result.stdout)

    def send(self, method, path, body):
        result = subprocess.run(["gh", "api", "-X", method, path, "--input", "-"], input=json.dumps(body),
                                capture_output=True, text=True, check=True)
        return json.loads(result.stdout or "null")

    def log(self, job_id):
        # The job-log API serves a completed job while its siblings still run; `gh run view --log` waits for the run.
        # Newer gh refuses to print a log's escape sequences without --allow-escape-sequences, which gh 2.96 (CI's
        # runners) does not know, so a gh that rejects the flag is asked again without it.
        path = f"repos/{REPOSITORY}/actions/jobs/{job_id}/logs"
        try:
            return subprocess.run(["gh", "api", "--allow-escape-sequences", path], capture_output=True, text=True,
                                  check=True).stdout
        except subprocess.CalledProcessError as error:
            if "unknown flag" not in (error.stderr or ""):
                raise
            return subprocess.run(["gh", "api", path], capture_output=True, text=True, check=True).stdout


def jobs(github, run_id, attempts="latest"):
    found, page = [], 1
    while True:
        data = github.get(f"repos/{REPOSITORY}/actions/runs/{run_id}/jobs?filter={attempts}&per_page=100&page={page}")
        found += data.get("jobs", [])
        if not data.get("jobs") or len(found) >= data.get("total_count", 0):
            return found
        page += 1


def annotations(github, job):
    """Every page of a job's annotations: a failure on a later page counts as much as one on the first."""
    return listed(github, f"repos/{REPOSITORY}/check-runs/{job['id']}/annotations")


def timed_out(github, job, notes=None):
    notes = annotations(github, job) if notes is None else notes
    return any(TIMEOUT_ANNOTATION in (note.get("message") or "") for note in notes)


def main_runs(github, event="push", workflow="ci.yml"):
    """main's latest completed push runs of `workflow`, or runs of another event, newest first."""
    return github.get(f"repos/{REPOSITORY}/actions/workflows/{workflow}/runs?branch={BRANCH}&event={event}"
                      "&status=completed&per_page=100").get("workflow_runs", [])


def tested_base(runs, run_number):
    """The commit of the last main run before `run_number` that completed, or None (TAL-2461).

    A newer push cancels the run it supersedes, so a run tests every change since this commit. A run that failed
    completed and was handed to a repair; a cancelled one did not complete, so its changes fall to the next run.
    """
    done = [item for item in runs if item.get("run_number", 0) < run_number
            and item.get("conclusion") in ("success", "failure")
            and re.fullmatch(r"[0-9a-f]{40}", str(item.get("head_sha", "")))]
    return max(done, key=lambda item: item["run_number"])["head_sha"] if done else None


def repeated(found):
    """Whether these jobs are a manual run's that tested nothing because an earlier one had passed its commit: its
    success proves nothing of its own (TAL-3522)."""
    return any(step.get("name") == REPEATED and step.get("conclusion") == "success"
               for job in found if job.get("name") == CHANGES for step in job.get("steps") or [])


def passed_run(github, ref, commit):
    """The manual run of CI that tested and passed `commit` on the branch `ref`, or None (TAL-3522)."""
    runs = github.get(f"repos/{REPOSITORY}/actions/workflows/ci.yml/runs?branch={urllib.parse.quote(ref, safe='')}"
                      f"&event=workflow_dispatch&head_sha={commit}&status=success&per_page=100")["workflow_runs"]
    return next((run["id"] for run in runs if (run["head_branch"], run["head_sha"], run["conclusion"]) ==
                 (ref, commit, "success") and not repeated(jobs(github, run["id"]))), None)


def recorded_base(github, run_id):
    """The commit a run's path detection tested from, as its notice recorded it; None when it ran every suite or left
    no record, so a later lookup never narrows what the run tested."""
    for job in jobs(github, run_id):
        if job.get("name") == CHANGES:
            for note in annotations(github, job):
                found = re.fullmatch(r"since ([0-9a-f]{40})", str(note.get("message", "")))
                if note.get("title") == RANGE and found:
                    return found.group(1)
    return None


def tested_range(base, head):
    """Where a main run's failure can be: the commits it tested."""
    if base is None:
        return "This run tested every suite: the failure can be in any commit up to it."
    return (f"This run tested every change since {base}, the last main run that completed: the failure is in "
            f"https://github.com/{REPOSITORY}/compare/{base}...{head}")


# Failures (TAL-2397). Main push runs and release runs report their failures; a pull request's own agent owns its
# failures. Each failure is keyed by its failing test or, without one, its job and step; a TAL ticket for a failure
# left to a person carries that key in its title. A release runs no test suite (TAL-2828): its jobs build or publish,
# and the release recovery path owns those.
XCTEST = re.compile(r"Test Case '-\[(TalariaTests|TalariaKitTests)\.([A-Za-z_]\w*) ([A-Za-z_]\w*)\]' failed")
# Preflight's log names the commit a release froze, which a dispatch's `sha` input can set apart from the workflow
# revision.
RELEASE_SOURCE = re.compile(r"\bSOURCE: ([0-9a-f]{40})\b")
GATES = {GATE, APP_GATE, "release / build-gate"}

# The trust boundary (TAL-2460). A repair session holds gh and Kanvil credentials, and
# anything read from GitHub, CI or Kanvil may be written by someone else: a collaborator pushing to a repair branch,
# a commenter on a repair PR. Everything this script hands an agent leaves through emit(), which lets a field out only when SHAPES
# lists it and its value has that shape. Free text never crosses: `message`, `reason` and `title` are this script's
# own templates, filled only with values that passed cross(). A field SHAPES does not list never leaves.
TEST_ID = r"(?:TalariaTests|TalariaKitTests)/[A-Za-z_]\w*/test\w*|e2e/(?!.*\.\.)[\w./-]+\.spec\.ts(?::[1-9][0-9]{0,5})?"
KNOWN_JOBS = {*COMPONENTS, *GATES, "tooling / Repository Tooling", "App / App build", "App / App project drift", "App / App package tests",
              "relay / check", "Experimental Web / Publish Experimental Web", "Experimental Web / Advance experimental"}
RELEASE_JOBS = {"preflight", "freeze", "thaw"} | {f"release / {name}" for name in (
    "prepare", "candidate", "tag", "publish-set", "web-build", "web-publish", "relay-build", "relay-publish",
    "app-dry-build", "Publish iOS app", "app-signed-build / Build signed iOS release")}
LAND_REFUSALS = {"bad_head", "bad_run", "not_the_worker_s_pr", "not_a_repair_branch", "not_open", "not_main",
                 "other_repository", "head_moved", "no_run_line", "no_regression_proof", "foreign_commits",
                 "gate_not_passed", "merge_refused", "not_on_main_yet"}


def job_name(name):
    """A job name that reproduces through the trusted table or is one this repository's workflows define."""
    name = str(name)
    return name in KNOWN_JOBS or name in RELEASE_JOBS or any(re.fullmatch(pattern, name) for pattern, *_ in REPRODUCE)


SHAPES = {
    "action": r"stop|work", "lane": r"main|release",
    "kind": r"failing test|failed step|timed out|infrastructure",
    "route": r"runner fault|release publication", "status": r"queued|in_progress|completed|waiting|pending|requested",
    "conclusion": r"success|failure|neutral|cancelled|skipped|timed_out|action_required|stale|startup_failure",
    "run": r"[1-9][0-9]{0,19}", "job": r"[1-9][0-9]{0,19}", "attempt": r"[1-9][0-9]{0,3}", "step": r"[1-9][0-9]{0,2}",
    "merged": r"[1-9][0-9]{0,9}", "id": r"[1-9][0-9]{0,19}", "line": r"[1-9][0-9]{0,6}",
    "sha": r"[0-9a-f]{40}", "head": r"[0-9a-f]{40}", "commit": r"[0-9a-f]{40}", "source": r"[0-9a-f]{40}",
    "foreign": r"[0-9a-f]{12}", "incident": r"[0-9a-f]{12}",
    "test": TEST_ID, "name": job_name, "path": r"(?!.*\.\.)[\w./-]{1,200}", "priority": r"P[0-3]",
    "created": r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", "url": r"https://github\.com/MaudeCode/talaria/actions/runs/"
    r"[1-9][0-9]*(?:/job/[1-9][0-9]*)?", "refused": lambda value: value in LAND_REFUSALS,
    "clean": bool, "overflow": bool, "timed_out": bool, "verified_on": BRANCH,
    # This script's own templates, filled only from crossed values; the sentinel test holds them to that.
    "message": str, "reason": str,
    # Containers: their items are checked field by field.
    "failures": list, "checks": list, "findings": list, "verdicts": list,
}


def shaped(field, value):
    shape = SHAPES[field]  # An unlisted field raises: nothing crosses by default.
    if shape in (bool, str, dict, list):
        return isinstance(value, shape) and not isinstance(value, bool) or shape is bool and isinstance(value, bool)
    if callable(shape):
        return bool(shape(value))
    return isinstance(value, (str, int)) and not isinstance(value, bool) and bool(re.fullmatch(shape, str(value)))


def cross(field, value):
    """`value` if it has `field`'s shape, else None: the only way a value read from GitHub reaches an agent."""
    return value if value is not None and shaped(field, value) else None


def emit(value):
    """Every value this script hands an agent, checked against SHAPES on its way out; raises on anything else. A list
    field's items each have the field's shape, and a nested record's fields are checked the same way."""
    for name, item in value.items():
        for element in item if isinstance(item, list) else [item]:
            if isinstance(element, dict):
                SHAPES[name]  # An unlisted field raises: nothing crosses by default.
                emit(element)
            elif element is not None and not shaped(name, element):
                raise ValueError(f"{name} does not have its shape")
    return value


def log_text(github, job_id):
    """A job's log, or "" when GitHub no longer serves it (deleted, or an older attempt's expired): missing evidence."""
    try:
        return github.log(job_id)
    except subprocess.CalledProcessError:
        return ""


def lane(run):
    """main or release for a main push run of CI or App main CI, a manual CI run on main, or a release run of this
    repository; otherwise None. A pull request's run is its own agent's to repair."""
    if (run.get("repository") or {}).get("full_name") != REPOSITORY:
        return None
    own = (run.get("head_repository") or {}).get("full_name") == REPOSITORY
    path, event = run.get("path"), run.get("event")
    # A manual run on main, Pipeline's daily full run included (TAL-2544), is repaired like a push.
    if own and run.get("head_branch") == BRANCH and path == WORKFLOW and event in ("push", "workflow_dispatch"):
        return "main"
    if own and run.get("head_branch") == BRANCH and path == APP_WORKFLOW and event == "push":
        return "main"
    if own and run.get("head_branch") == BRANCH and (path, event) == (RELEASE_WORKFLOW, "workflow_dispatch"):
        return "release"
    return None


def key(identity):
    return hashlib.sha256(identity.encode()).hexdigest()[:12]


def incident(github, run, kind):
    """Every attempt's failures: (actionable, routed), each a dict of crossed values. Raw names and steps stay here:
    they decide routing and key the incident (a hash), and only `label` and the other crossed values leave."""
    found = jobs(github, run["id"], "all")
    actionable, routed, gates, cancelled = [], [], [], set()
    for job in found:
        if job.get("status") != "completed" or job.get("conclusion") not in ("failure", "cancelled"):
            continue
        attempt, notes = str(job.get("run_attempt", 1)), annotations(github, job)
        if job["conclusion"] == "cancelled" and not timed_out(None, job, notes):
            cancelled.add(attempt)
            continue
        name = str(job.get("name", ""))[:MAX_NAME]
        test_lane, _, _, groups = reproduction(name, attempt)
        # Every failing test the job names is its own failure with its own key, never folded into another: each
        # XCTest its log names as failed, and each spec file Playwright annotated as failed.
        logged_tests = list(dict.fromkeys("/".join(found) for found in XCTEST.findall(log_text(github, job["id"])))) \
            if test_lane in TARGETS else []
        specs = {}
        for note in notes if test_lane == "playwright" else []:
            if note.get("annotation_level") == "failure" and (spec := re.fullmatch(SPEC, note.get("path") or "")):
                specs.setdefault(spec.group(1), note)
        for logged, shown_notes in ([(test, notes) for test in logged_tests] or
                                    [(None, [note]) for note in specs.values()] or [(None, notes)]):
            tests = {}
            if logged:
                tests[(test_lane, groups[0] if test_lane == "hosted" else None)] = (logged, job.get("started_at") or "")
            line = entry(job, attempt, shown_notes, tests, {})
            if not line:
                continue
            later = [other for other in found if other.get("name") == job.get("name") and other.get("conclusion") ==
                     "success" and int(other.get("run_attempt", 1)) > int(attempt)]
            step = next((item.get("number") for item in job.get("steps") or [] if item.get("conclusion") == "failure"), None)
            test, shown = cross("test", line["test"]), cross("name", name)
            label = test and re.sub(r":\d+$", "", test) or f"{shown or 'job ' + str(cross('job', job.get('id')))}" + (
                f" › step {cross('step', step)}" if cross("step", step) else "")
            fact = {"job": cross("job", job.get("id")), "name": shown, "attempt": cross("attempt", attempt),
                    "kind": cross("kind", line["kind"]), "test": test, "step": cross("step", step),
                    "url": cross("url", job.get("html_url")), "passed": cross("attempt", later[0].get("run_attempt"))
                    if later else None,
                    # The trusted table builds the command from the validated test or the name's validated groups.
                    "command": reproduction(name, attempt)[1] if shown and not test else line["command"] if test
                    else f"scripts/check {COMPONENTS.get(name.split(' / ')[0], 'all')}",
                    "label": label, "completed": job.get("completed_at") or "",
                    # A Playwright failure's line moves with each edit and attempt: its spec file keys the incident.
                    "key": key(re.sub(r":\d+$", "", line["test"]) if line["test"]
                               else f"{name} › {(line['step'] or line['kind'])[:MAX_NAME]}"),
                    "raw_test": line["test"]}
            if name in GATES:
                gates.append(fact)
            elif kind == "release":
                routed.append(fact | {"route": "release publication"})
            elif line["kind"] == "infrastructure":
                routed.append(fact | {"route": "runner fault"})
            else:
                actionable.append(fact)
    # A gate that failed in an attempt a person cancelled a job of names nothing to fix.
    if not actionable and not routed:
        actionable = [fact for fact in gates if fact["attempt"] not in cancelled]
    return sorted(actionable, key=lambda fact: fact["completed"]), routed


ROUTES = {"runner fault": "runner fault: the CI harness owner (tooling) decides, not a failing test",
          "release publication": "release publication: the release recovery path owns it"}

# A repair session's records on GitHub (TAL-2460). Each repair commit and PR body carries the run it repairs and each
# commit its own branch, which bind `findings` and `land` to that repair.
RUN_LINE = "ci-repair-run"
BRANCH_LINE = "ci-repair-branch"


def listed(github, path):
    """Every item of a paginated GitHub list, 100 per page."""
    found, page = [], 1
    while True:
        items = github.get(f"{path}?per_page=100&page={page}")
        found += items
        if len(items) < 100:
            return found
        page += 1


def on_main(github, commit):
    return github.get(f"repos/{REPOSITORY}/compare/{commit}...{BRANCH}").get("status") in ("identical", "ahead")


def decide(github, run, kind):
    """What a red run asks of a repair session: {"work": failures, "routed": ...} or {"stop": reason}."""
    failures, routed = incident(github, run, kind)
    if not failures:
        return {"stop": "; ".join(f"{fact['label']}: {ROUTES[fact['route']]}" for fact in routed)
                or "no failed or timed-out job in any attempt"}
    if kind == "main" and not any(fact["passed"] for fact in failures):
        # A main push runs only what its range reaches (TAL-2461, TAL-2544), so a newer green run supersedes the
        # failures only if it passed every failed job under the same name, and only a full-suite job's name says which
        # tests it ran: a selected or repeated App job's runs whatever its plan picked.
        names = {fact["name"] for fact in failures}
        names = names if not any(name is None or SELECTIVE.search(name) for name in names) else set()
        if names:
            workflow_file = (run.get("path") or WORKFLOW).removeprefix(".github/workflows/")
            same = [item for item in (main_runs(github, "push", workflow_file)
                                      + (main_runs(github, "workflow_dispatch", workflow_file) if workflow_file == "ci.yml" else []))
                    if item.get("run_number", 0) > run.get("run_number", 0)]
            cross_runs = (main_runs(github, "workflow_dispatch", "ci.yml") if workflow_file == "app-main-ci.yml"
                          else main_runs(github, "push", "app-main-ci.yml")
                          if workflow_file == "ci.yml" and (run.get("event") == "workflow_dispatch"
                                                            or any(name.startswith("App / ") for name in names)) else [])
            run_created = cross("created", run.get("created_at"))
            other = [item for item in cross_runs
                     if run_created and (created := cross("created", item.get("created_at"))) and created > run_created]
            green = [item for item in same + other
                     if item.get("head_sha") != run.get("head_sha") and item.get("conclusion") == "success"
                     and cross("run", item.get("id")) and cross("sha", item.get("head_sha"))]
            for item in green:
                found = jobs(github, item["id"])
                if not repeated(found) and names <= {job.get("name") for job in found if job.get("conclusion") == "success"}:
                    return {"stop": f"superseded: main run {item['id']} at {item['head_sha']} passed"}
    return {"work": failures, "routed": routed}


def message(run, kind, failures, routed, base=None):
    """The verified failure report a repair session works from, filled only with crossed values. How to repair is the
    repository's repair guide, docs/main-ci-repair.md."""
    head = run["source"]
    source = {"main": f"main run at {head}", "release": f"release run of {head} on main"}[kind]
    lines = [f"CI failure on {REPOSITORY}, {source} (run {run['run']}, attempt {run['attempt']}): {run['url']}", "",
             *([tested_range(base, head), ""] if kind == "main" else []),
             "Failures to repair, verified against GitHub, each with its key:"]
    for fact in failures:
        what = f"test `{fact['test']}`" if fact["test"] else f"step {fact['step']}" if fact["step"] else "a failed step"
        rerun = f"; attempt {fact['passed']} passed the same job, so it is intermittent" if fact["passed"] else ""
        where = f"{fact['name'] or 'job ' + str(fact['job'])} ({fact['kind']}, attempt {fact['attempt']})"
        log = f" Log: {fact['url']}" if fact["url"] else ""
        lines.append(f"- [{fact['key']}] {where}: {what}{rerun}. Focused command: `{fact['command']}`.{log}")
    for fact in routed:
        lines.append(f"- Not yours: {fact['label']}: {ROUTES[fact['route']]}.")
    lines += ["", f"Evidence: `gh run view {run['run']} --repo {REPOSITORY} --log-failed` and `gh run download "
              f"{run['run']} --repo {REPOSITORY}`. Reproduce at {head}. Repair this run as docs/main-ci-repair.md says, "
              f"with `{RUN_LINE}: {run['run']}` in the pull request body and every commit."]
    return "\n".join(lines)


def failure_report(github, run_id):
    """A repair session's entry point: the verified report of a main or release run, or why there is nothing to
    repair. The run ID arrives in a prompt, so it is checked, and the run is re-read from GitHub."""
    if not cross("run", run_id):
        return {"action": "stop", "reason": "malformed run ID"}
    run = github.get(f"repos/{REPOSITORY}/actions/runs/{run_id}")
    kind, head = lane(run), cross("sha", run.get("head_sha"))
    if not kind or not head:
        return {"action": "stop", "reason": "not a main or release run of this repository"}
    if not on_main(github, head):
        return {"action": "stop", "reason": f"{head} is not on {BRANCH}"}
    facts = {"run": cross("run", run_id), "attempt": cross("attempt", run.get("run_attempt")) or 1, "source": head,
             "url": cross("url", run.get("html_url")) or f"https://github.com/{REPOSITORY}/actions/runs/{run_id}"}
    if kind == "release":
        preflight = next((job for job in jobs(github, run["id"]) if job.get("name") == "preflight"), None)
        source = preflight and RELEASE_SOURCE.search(log_text(github, preflight["id"]))
        if not source:
            return {"action": "stop", "reason": "the release's preflight log names no source commit; an operator decides"}
        if not on_main(github, source.group(1)):
            return {"action": "stop", "reason": f"{source.group(1)} is not on {BRANCH}"}
        facts["source"] = source.group(1)
    decision = decide(github, run, kind)
    if "stop" in decision:
        return {"action": "stop", "reason": decision["stop"]}
    return {"action": "work", "lane": kind,
            "message": message(facts, kind, decision["work"], decision["routed"],
                               recorded_base(github, run_id) if kind == "main" else None)}


CODEX = "chatgpt-codex-connector[bot]"
PRIORITY = re.compile(r"!\[(P[0-3]) Badge\]")


def foreign_commits(github, head, worker, run_id, branch):
    """The commits `head` adds to main that are not the worker's own signed work for this repair, and whether there
    were too many to check. Read for the exact head SHA, never the branch's current list, so a branch swapped between a
    check and the merge cannot pass one head's check and merge another. GitHub verifies a signature against the
    committer, so author and committer must both be the worker: a collaborator who can push to its branch cannot sign
    as it. Each commit's message carries this repair's run line and its own branch's, so a genuine worker commit
    replayed from another repair, or from another branch, is foreign too."""
    compared = github.get(f"repos/{REPOSITORY}/compare/{BRANCH}...{head}")
    commits = compared.get("commits") or []
    lines = [re.compile(rf"^{RUN_LINE}: {re.escape(str(run_id))}$", re.M),
             re.compile(rf"^{BRANCH_LINE}: {re.escape(str(branch))}$", re.M)]
    foreign = [str(commit.get("sha", ""))[:12] for commit in commits
               if {(commit.get("author") or {}).get("login"), (commit.get("committer") or {}).get("login")} != {worker}
               or not ((commit.get("commit") or {}).get("verification") or {}).get("verified")
               or not all(line.search((commit.get("commit") or {}).get("message") or "") for line in lines)]
    overflow = len(commits) >= 250 or int(compared.get("total_commits") or 0) > len(commits)
    return [sha for sha in foreign if cross("foreign", sha)] or (["0" * 12] if foreign else []), overflow


def findings(github, number, run_id):
    """Everything a repair worker reads about its PR, as crossed values: each Codex finding's priority and location,
    Codex's clean verdicts, and the check runs of a head made only of its own signed commits. No comment's text
    crosses (anyone who comments can steer Codex's too), and a foreign head returns only its foreign commits."""
    pull = github.get(f"repos/{REPOSITORY}/pulls/{number}")
    head = cross("head", pull["head"]["sha"])
    if not cross("run", run_id):
        return {"head": head, "refused": ["bad_run"]}
    foreign, overflow = foreign_commits(github, head, github.get("user").get("login"), run_id,
                                        pull["head"].get("ref"))
    if foreign or overflow:
        return {"head": head, "foreign": foreign, "overflow": overflow}

    def codex(items):
        return [item for item in items if (item.get("user") or {}).get("login") == CODEX]
    inline = codex(listed(github, f"repos/{REPOSITORY}/pulls/{number}/comments"))
    verdicts = codex(listed(github, f"repos/{REPOSITORY}/issues/{number}/comments"))
    checks = github.get(f"repos/{REPOSITORY}/commits/{head}/check-runs?per_page=100").get("check_runs", [])
    return {"head": head,
            "checks": [{"id": cross("id", check.get("id")), "name": cross("name", check.get("name")),
                        "status": cross("status", check.get("status")),
                        "conclusion": cross("conclusion", check.get("conclusion")),
                        "url": cross("url", check.get("html_url"))} for check in checks],
            "findings": [{"id": cross("id", item.get("id")), "commit": cross("commit", item.get("commit_id")),
                          "path": cross("path", item.get("path")), "line": cross("line", item.get("line")),
                          "priority": cross("priority", (PRIORITY.search(item.get("body") or "") or [None, None])[1])}
                         for item in inline if not item.get("in_reply_to_id")],
            "verdicts": [{"created": cross("created", item.get("created_at")),
                          "clean": "Didn't find any major issues" in (item.get("body") or "")} for item in verdicts]}


def wait(github, number, run_id, minutes, sleep=time.sleep):
    """`findings` once something is actionable: a check failed, CI Gate finished, a commit is foreign, or Codex posted a
    finding or verdict since the wait began. After `minutes` it returns what it has with `timed_out`. A text-free wake
    for the worker in place of PR notifications, which show comment text."""
    def posted(found):
        return len(found.get("findings", [])) + len(found.get("verdicts", []))
    start = found = findings(github, number, run_id)
    for _ in range(max(0, minutes) * 60 // POLL_SECONDS):
        checks = found.get("checks", [])
        if "checks" not in found or posted(found) > posted(start) or any(
                check["conclusion"] in ("failure", "timed_out", "cancelled", "action_required") for check in checks) \
                or any(check["name"] == GATE and check["status"] == "completed" for check in checks):
            return found
        sleep(POLL_SECONDS)
        found = findings(github, number, run_id)
    return found | {"timed_out": True}


REPAIR_BRANCH = re.compile(r"fix/TAL-[1-9][0-9]*-[a-z0-9][a-z0-9-]*")


def land(github, number, head, run_id, out=print):
    """Merges the worker's own repair PR for its run at exactly `head` once CI Gate passed there, then reads the
    merge back on main. Any other PR, a collaborator's included, is refused: land is the worker's only merge. Its
    output is crossed values only: refusal codes, the PR's current head and the merge commit."""
    pull = github.get(f"repos/{REPOSITORY}/pulls/{number}")
    body, worker = pull.get("body") or "", github.get("user").get("login")
    current = cross("head", pull["head"].get("sha"))
    refused = [code for code, broken in (
        ("bad_head", not cross("sha", head)), ("bad_run", not cross("run", run_id)),
        ("not_the_worker_s_pr", (pull.get("user") or {}).get("login") != worker),
        ("not_a_repair_branch", not REPAIR_BRANCH.fullmatch(pull["head"].get("ref") or "")),
        ("not_open", pull.get("state") != "open"), ("not_main", pull["base"]["ref"] != BRANCH),
        ("other_repository", (pull["head"].get("repo") or {}).get("full_name") != REPOSITORY),
        ("head_moved", current != head),
        ("no_run_line", not re.search(rf"^{RUN_LINE}: {re.escape(str(run_id))}$", body, re.M)),
        ("no_regression_proof", "Regression proof" not in body)) if broken]
    if not refused and any(foreign_commits(github, head, worker, run_id, pull["head"].get("ref"))):
        refused.append("foreign_commits")
    if not refused:
        checks = github.get(f"repos/{REPOSITORY}/commits/{head}/check-runs?check_name={GATE.replace(' ', '%20')}"
                            "&filter=latest&per_page=100").get("check_runs", [])
        if not any(check.get("conclusion") == "success" for check in checks):
            refused.append("gate_not_passed")
    if refused:
        out(json.dumps(emit({"refused": refused, "head": current})))
        return 1
    try:
        commit = cross("commit", github.send("PUT", f"repos/{REPOSITORY}/pulls/{number}/merge", {
            "sha": head, "merge_method": "squash", "commit_title": f"{pull['title']} (#{number})"})["sha"])
    except subprocess.CalledProcessError:
        out(json.dumps(emit({"refused": ["merge_refused"], "head": current})))
        return 1
    if not commit or not on_main(github, commit):
        out(json.dumps(emit({"refused": ["not_on_main_yet"], "commit": commit})))
        return 1
    out(json.dumps(emit({"merged": number, "commit": commit, "verified_on": BRANCH})))
    return 0


POLL_SECONDS = 30
TARGETS = {"hosted": "TalariaTests", "package": "TalariaKitTests"}
# Playwright's github reporter annotates each failed test with its spec file and line.
SPEC = re.compile(r"(?:.*/)?(e2e/[\w./-]+\.spec\.ts)")
INFRA_STEP = re.compile(r"Set up |Run actions/|Clean install|Install |Restore |Download |Boot the simulator|Prepare the sim"
                        r"|Wait (?:for|until) |Plan the simulator")
INFRA_NOTE = re.compile(r"Simulator runner fault|lost communication with the server|received a shutdown signal", re.I)
# Each job's narrowest local reproduction, from this trusted table: (job name, test lane, command, failure artifact).
# {0}... are the name's groups; a failing test's validated identifier replaces the command. Other jobs fall back to
# `scripts/check <component>` (COMPONENTS).
REPRODUCE = [
    # The planner and receipt gate have no shard number or XCTest log.
    (r"App / App (?:build started|(?:selected )?hosted tests)", None, "python3 app/ci/hosted_test_shard_test.py", None),
    (r"App / App (?:selected )?hosted tests (\d+)", "hosted", "app/scripts/test-ios", "app-test-results-{0}"),
    # Older runs repeated changed test methods without a shard number.
    (r"App / App repeated tests()", "hosted", "app/scripts/test-ios", None),
    # The native Duo shard runs its tests on an iPhone Duo; on any other simulator they skip (TAL-1456).
    (r"App / App native Duo tests()", "hosted",
     "IOS_SIMULATOR_DEVICE_TYPE=com.apple.CoreSimulator.SimDeviceType.iPhone-Duo app/scripts/test-ios", None),
    (r"App / App (?:build and selected package tests|selected package tests|repeated package tests|package tests)",
     "package",
     "app/scripts/test-package", None),
    # Hosted mode's build job runs the package tests after the build.
    (r"App / App build", "package", "app/ci/build-for-testing 'platform=iOS Simulator,name=iPhone 17'", None),
    (r"web-agent-image / Verify Agent release images", None,
     "python3 scripts/check-agent-compatibility.py --skip-sidecar-tests", "agent-image-verification-{attempt}"),
    (r"web-docker / Build the Web smoke image", None, "docker build web", "web-smoke"),
    (r"web-docker / Build the Node stage for arm64 on amd64", None,
     "docker buildx build --platform linux/arm64 --target node-build web", None),
    (r"web-docker / Smoke Agent upgrades \((two-container|three-container)\)", None,
     "python3 scripts/check-docker.py agent-upgrade --layout {0}", None),
    # A repair can still refer to a run from before the split (TAL-3645).
    (r"web-docker / Smoke Agent upgrades", None, "python3 scripts/check-docker.py agent-upgrade", None),
    # One job runs several variants (TAL-3627); a repair can still refer to a run with one variant a job.
    (r"web-docker / Smoke Compose variants? "
     r"((?: ?\b(?:single|two-container|three-container|auto-uid|explicit-uid|agent-upgrade)\b)+) and container identity",
     None, "python3 scripts/check-docker.py {0}", None),
    (r"web / frontend / e2e \((\d+)/(\d+)\)", "playwright", "scripts/check-web-browser --shard={0}/{1}",
     "frontend-e2e-test-results-{0}-{attempt}"),
    (r"web / frontend / changed e2e specs \((\d+)/\d+\)", "playwright", "scripts/check-web-browser",
     "frontend-e2e-test-results-changed-specs-{0}-{attempt}"),
    # Main's repair script can read a run from before the selected job was renamed or batched (TAL-2409, TAL-3053).
    (r"web / frontend / (?:changed e2e specs|e2e \(changed specs\))", "playwright", "scripts/check-web-browser",
     "frontend-e2e-test-results-changed-specs-{attempt}"),
    (r"web / frontend / static checks", None, "cd web/packages/frontend && npm run lint && npm run typecheck", None),
    (r"web / frontend / unit tests \((\d/\d)\)", None, "cd web/packages/frontend && npm test -- --shard={0}", None),
    # A repair can still refer to a run from before the split (TAL-3519).
    (r"web / frontend / checks", None,
     "cd web/packages/frontend && npm run i18n:gate && npm run lint && npm run typecheck && npm test", None),
    (r"web / server \((\w+) storage, (\d/\d)\)", None,
     "cd web && TALARIA_STORAGE={0} npm test -w packages/server -- --project 'server-*' --shard={1}", None),
    (r"web / server \((\w+) storage, latency\)", None,
     "cd web && TALARIA_STORAGE={0} npm test -w packages/server -- --project state-db-latency", None),
    (r"web / web-build", None, "cd web && npm run build:fast", None),
    (r"web / (?:server-checks|server \(json storage, checks\))", None, "scripts/check-web-server", None),
    (r"web / Supported Agent releases", None,
     "python3 scripts/check-agent-compatibility.py --list && python3 scripts/check-release-agent.py --list-shards", None),
    (r"web / Sidecar shards ran every case once", None, "python3 scripts/test-check-release-agent.py", None),
    (r"web / Sidecar pytest against Agent ([\w.-]+) \((\d+)/(\d+)\)", None,
     "python3 scripts/check-agent-compatibility.py --skip-docker --release {0} --shard {1}/{2}", None),
    (r"App static checks", None, "node scripts/check-ui-rules.mjs --config app/ci/ui-rules.json && cd app && "
     "node --test ci/ui-rules.test.mjs && ci/check-string-catalogs && python3 ci/check_string_catalogs_test.py && "
     "scripts/test-benchmark-display-phases", None),
    (r"App simulator tooling", None, "cd app && scripts/test-test-ios 20 && scripts/test-ios-simulator-pool && "
     "scripts/test-ios-simulator-doctor", None),
    # A repair can still refer to a run from before the split.
    (r"App tooling", None, "node scripts/check-ui-rules.mjs --config app/ci/ui-rules.json && cd app && "
     "ci/check-string-catalogs && scripts/test-test-ios 20", None),
    (r"Web contract probe", None, "app/scripts/validate-upstream-contract --server-only", None),
]


def reproduction(name, attempt):
    for pattern, lane, command, artifact in REPRODUCE:
        if found := re.fullmatch(pattern, name):
            groups = found.groups()
            return lane, command.format(*groups), artifact and artifact.format(*groups, attempt=attempt), groups
    return None, f"scripts/check {COMPONENTS.get(name.split(' / ')[0], 'all')}", None, ()


def entry(job, attempt, notes, tests, artifacts):
    """One job's report line, or None while it has neither failed nor been cancelled."""
    completed = job.get("status") == "completed"
    if completed and job.get("conclusion") not in ("failure", "cancelled"):
        return None
    name = str(job.get("name", ""))[:MAX_NAME]
    lane, command, artifact, groups = reproduction(name, attempt)
    step = next((item.get("name") for item in job.get("steps") or [] if item.get("conclusion") == "failure"), None)
    test = None
    if lane in TARGETS:
        found = tests.get((lane, groups[0] if lane == "hosted" else None))
        # A status older than this job is an earlier attempt's.
        if found and found[1] >= (job.get("started_at") or ""):
            test = found[0]
    if lane == "playwright":
        for note in notes:
            spec = re.fullmatch(SPEC, note.get("path") or "")
            if note.get("annotation_level") == "failure" and spec and str(note.get("start_line", "")).isdigit():
                test = f"{spec.group(1)}:{note['start_line']}"
                break
    if completed and job.get("conclusion") == "cancelled":
        kind = "timed out" if timed_out(None, job, notes) else "cancelled"
    elif not (test or step or (completed and job.get("conclusion") == "failure")):
        return None
    elif test:
        kind = "failing test"
        command = (f"{command if lane == 'hosted' else 'app/scripts/test-ios'} --repeat 3 {test}" if lane in TARGETS
                   else f"scripts/check-web-browser {shlex.quote(test)}")
    elif (not step and completed) or (step and INFRA_STEP.match(step)) or any(
            INFRA_NOTE.search(f"{note.get('title')} {note.get('message')}") for note in notes):
        kind = "infrastructure"
    else:
        kind = "failed step"
        if name == "App / App build" and "package" in step.lower():
            command = "app/scripts/test-package"
    links = [f"[job log]({job.get('html_url', '')})"]
    if artifact in artifacts:
        links.append(f"[{artifact}]({artifacts[artifact]})")
    return {"name": name, "kind": kind, "test": test, "step": step, "command": command, "links": links}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    base_parser = commands.add_parser("base")
    base_parser.add_argument("--workflow", choices=("ci.yml", "app-main-ci.yml"), default="ci.yml")
    commands.add_parser("passed")
    reporter = commands.add_parser("report", help="the verified failure report of a main or release run")
    reporter.add_argument("--run-id", required=True)
    reader = commands.add_parser("findings")
    reader.add_argument("--pr", type=int, required=True)
    reader.add_argument("--run-id", required=True, help="the run every commit carries")
    reader.add_argument("--wait", type=int, default=0, metavar="MINUTES",
                        help="return once a check fails, CI Gate finishes or Codex posts, or after MINUTES")
    lander = commands.add_parser("land")
    lander.add_argument("--pr", type=int, required=True)
    lander.add_argument("--head", required=True)
    lander.add_argument("--run-id", required=True, help="the run the PR body carries")
    args = parser.parse_args(argv)
    if args.command == "base":
        print(tested_base(main_runs(GitHub(), workflow=args.workflow), int(os.environ["GITHUB_RUN_NUMBER"])) or "")
        return 0
    if args.command == "passed":
        print(passed_run(GitHub(), os.environ["GITHUB_REF_NAME"], os.environ["GITHUB_SHA"]) or "")
        return 0
    if args.command == "land":
        return land(GitHub(), args.pr, args.head, args.run_id)
    result = {"findings": lambda: wait(GitHub(), args.pr, args.run_id, args.wait),
              "report": lambda: failure_report(GitHub(), args.run_id)}[args.command]()
    print(json.dumps(emit(result), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
