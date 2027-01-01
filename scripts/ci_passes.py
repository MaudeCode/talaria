"""Receipts from CI Gate for what a pull request tested and passed, and the suites a main push reuses from them: those
no file changed since then reaches (TAL-3624, TAL-3639)."""

from contextlib import contextmanager
import io
import json
import os
import re
import subprocess
import sys
import time
import zipfile

from app_test_plan import HOSTED, PACKAGE, full_plan

WORKFLOW = ".github/workflows/ci.yml"
LIMIT = 1024 * 1024
LANES = {PACKAGE: "app_package", HOSTED: "app_hosted"}
# The checks an App lane proves. The package lane is the whole decode check: a plan that needs the contract proof names
# it there.
TARGETS = {"app_package": PACKAGE, "contract_decode": PACKAGE, "app_hosted": HOSTED}
# Path detection has five minutes. No further receipt is read after this many seconds.
BUDGET = 60


class Miss(Exception):
    """Why a receipt does not prove a check."""


@contextmanager
def otherwise(reason):
    """A failed read or proof is a miss, which runs the check: it must never stop path detection."""
    try:
        yield
    except Miss:
        raise
    except Exception as error:
        raise Miss(f"{reason} ({type(error).__name__})") from error


def record(outputs, suites, commit, unrun=""):
    """Only the successful PR gate calls this. The ordinary release checks always run, even without full tooling. A PR
    labelled full-ci has no plans: its lanes ran in full and its image job checked every release. `commit` is the merge
    commit the jobs tested (`git cat-file commit`). `unrun` is the hosted suite's JSON list of the planned native Duo
    tests it skipped; without that list the receipt claims no hosted test."""
    header = [line.split(" ", 1) for line in commit.split("\n\n", 1)[0].splitlines()]
    tree, = (value for key, value in header if key == "tree")
    base, head = (value for key, value in header if key == "parent")
    passed = {suite: "lean" for suite in suites if outputs[suite] == "true"}
    lanes = {}
    if passed.keys() & {"app", "contract_decode"}:
        plan = (json.loads(outputs["app_plan"]) if outputs.get("app_plan") else full_plan("full-ci"))["lanes"]
        for target, output in LANES.items():
            if target == HOSTED and "app" not in passed:
                continue
            lane = plan[target]
            if lane["mode"] != (outputs.get(output) or "full"):
                raise ValueError(f"Inconsistent {target} plan")
            lanes[target] = {key: lane[key] for key in ("mode", "identifiers")}
            if target == HOSTED and lane["mode"] != "empty":
                lanes[target] = {**lanes[target], "unrun": json.loads(unrun)} if unrun else {"mode": "empty", "identifiers": []}
    result = {"tree": tree, "base": base, "head": head, "run_id": int(os.environ["GITHUB_RUN_ID"]), "attempt": int(os.environ["GITHUB_RUN_ATTEMPT"]),
              "suites": passed, "lanes": lanes}
    if "web_agent_image" in passed:
        result["image_base"] = outputs.get("web_agent_image_base") or "all"
    return result


def api(path):
    return subprocess.run(["gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/actions/{path}"],
                          capture_output=True, check=True, timeout=15).stdout


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate receipt field")
    return result


def valid_lane(target, lane):
    def named(ids):
        return isinstance(ids, list) and all(re.fullmatch(rf"{target}/[^/\s]+(?:/[^/\s]+)?", name) for name in ids)
    ids = lane["identifiers"]
    if not named(lane.get("unrun", [])):
        return False
    if lane["mode"] == "full":
        return ids == [target]
    if lane["mode"] == "empty":
        return ids == []
    return lane["mode"] == "explicit" and bool(ids) and named(ids)


def git(*args, timeout=30):
    return subprocess.run(["git", *args], capture_output=True, check=True, timeout=timeout).stdout.decode().strip()


def pulls(base, sha):
    """The pull requests merged since the last tested commit, newest first; without one, only the pushed commit's. A
    squash merge's subject names them, and a wrong name proves nothing: the receipt must still match the tree."""
    span = ["-1", sha] if base == "all" else [f"{base}..{sha}"]
    subjects = git("log", "--first-parent", "--format=%s", *span).splitlines()
    return [int(found[1]) for subject in subjects if (found := re.search(r"\(#(\d+)\)$", subject))]


def lookup(pull, suites):
    """A merged pull request's receipt for its last head. Establishes provenance from GitHub before opening the archive.
    Never extracts PR files onto the runner."""
    repo = int(os.environ["GITHUB_REPOSITORY_ID"])
    with otherwise("API error"):
        git("fetch", "--quiet", "--no-tags", "origin", f"refs/pull/{pull}/head")
        head = git("rev-parse", "--verify", "FETCH_HEAD^{commit}")
        name = f"ci-passed-{head}"
        artifact = max(json.loads(api(f"artifacts?name={name}"))["artifacts"], key=lambda item: item["id"], default=None)
        if not artifact:
            raise Miss("no receipt")
        source = artifact["workflow_run"]
        if (artifact["name"] != name or artifact["expired"] is not False or source["repository_id"] != repo
                or source["head_repository_id"] != repo or artifact.get("size_in_bytes", 0) > LIMIT):
            raise Miss("no receipt")
        run = json.loads(api(f"runs/{source['id']}"))
        if (run["id"] != source["id"] or run["status"] != "completed" or run["conclusion"] != "success"
                or run["event"] != "pull_request" or run["path"] != WORKFLOW or not run["head_branch"]
                or run["head_sha"] != head or run["repository"]["id"] != repo or run["head_repository"]["id"] != repo):
            raise Miss("no receipt")
        data = api(f"artifacts/{artifact['id']}/zip")
    with otherwise("unreadable receipt"):
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            entry, = archive.infolist()
            if entry.filename != "passed.json" or entry.file_size > LIMIT:
                raise ValueError("Unexpected archive")
            receipt = json.loads(archive.read(entry), object_pairs_hook=unique)
        passed, lanes = receipt["suites"], receipt["lanes"]
        targets = {PACKAGE, HOSTED} if "app" in passed else {PACKAGE} if "contract_decode" in passed else set()
        if (receipt["head"] != head or receipt["run_id"] != run["id"] or receipt["attempt"] != run["run_attempt"]
                or not all(re.fullmatch("[a-f0-9]{40}", receipt[key]) for key in ("tree", "base"))
                or not passed.keys() <= suites or not set(passed.values()) <= {"lean", "full"}
                or lanes.keys() != targets or not all(valid_lane(target, lane) for target, lane in lanes.items())
                or ("contract_decode" in passed and lanes[PACKAGE]["mode"] == "empty")
                or ("web_agent_image" in passed and not re.fullmatch("all|[a-f0-9]{40}", receipt["image_base"]))):
            raise ValueError("Invalid receipt")
    return receipt


def changed_since(receipt, tree, reached):
    """The suites reached by the files that differ between the tree a receipt tested and the pushed one. The tested tree
    is rebuilt from its commits: GitHub need not keep a merged pull request's merge commit."""
    if receipt["tree"] == tree:
        return set()
    with otherwise("tree not rebuilt"):
        if git("merge-tree", "--write-tree", "--no-messages", receipt["base"], receipt["head"]) != receipt["tree"]:
            raise Miss("tree not rebuilt")
        return reached(receipt["tree"], tree)


def lane_covered(passed, planned):
    """The passed tests include every planned one, and the run skipped none of those."""
    def within(name, outer):
        return f"{name}/".startswith(f"{outer}/")
    return all(any(within(name, test) for test in passed["identifiers"])
               and not any(within(name, test) or within(test, name) for test in passed.get("unrun", []))
               for name in planned["identifiers"])


def prove(check, receipt, changed, lanes, image_base, reached):
    """Raise the reason this receipt does not prove the check on the pushed tree."""
    target = TARGETS.get(check)
    if changed & ({"app", "contract_decode"} if target == PACKAGE else {"app"} if target else {check}):
        raise Miss("inputs changed")
    if target and not lane_covered(receipt["lanes"][target], lanes[target]):
        raise Miss("lane not covered")
    # The image job, unlike ordinary suites, tests the releases changed since its base: that change must be the same.
    if check == "web_agent_image" and receipt["image_base"] not in ("all", image_base):
        with otherwise("inputs changed"):
            if image_base == "all" or check in reached(receipt["image_base"], image_base):
                raise Miss("inputs changed")


def reuse(checks, lanes, image_base, suites, sha, reached):
    """The selected checks that receipts of the pull requests merged since `image_base`, the last tested commit, prove on
    the pushed commit. Empties the covered lanes and writes the summary. `reached(old, new)` names the suites the diff
    between two trees or commits reaches."""
    proven, misses = {}, {check: [] for check in checks}
    tree = git("rev-parse", "--verify", "--end-of-options", f"{sha}^{{tree}}")
    deadline = time.monotonic() + BUDGET
    for pull in pulls(image_base, sha):
        if not (left := checks - proven.keys()):
            break
        try:
            if time.monotonic() > deadline:
                raise Miss("API error (out of time)")
            receipt = lookup(pull, suites)
            changed = changed_since(receipt, tree, reached)
        except Miss as miss:
            for check in left:
                misses[check].append(f"#{pull} {miss}")
            continue
        for check in left:
            if TARGETS.get(check, check) not in receipt["suites"].keys() | receipt["lanes"].keys():
                continue
            try:
                prove(check, receipt, changed, lanes, image_base, reached)
                proven[check] = pull, receipt["run_id"]
            except Miss as miss:
                misses[check].append(f"#{pull} {miss}")
    # The lanes that still run need the App job, which builds the App whenever `app` is selected.
    if "app" in proven and checks & set(LANES.values()) - proven.keys():
        del proven["app"]
        misses["app"].append("its test lanes run")
    for target, output in LANES.items():
        if output in proven:
            lanes[target].update(mode="empty", identifiers=[], reasons=[f"Passed in PR run {proven[output][1]}."])
    print(describe(checks, proven, misses), file=sys.stderr)
    return set(proven)


def describe(checks, proven, misses):
    runs = f"https://github.com/{os.environ['GITHUB_REPOSITORY']}/actions/runs"
    lines = ["### Selected suites: run or reused", "", "| Suite | Result | Why |", "| --- | --- | --- |"]
    for check in sorted(checks):
        if check in proven:
            pull, run = proven[check]
            lines.append(f"| {check} | reused | Passed in [run {run}]({runs}/{run}) of #{pull} |")
        else:
            lines.append(f"| {check} | run | {'; '.join(misses[check]) or 'no receipt: no merged pull request ran it'} |")
    return "\n".join(lines) + "\n"
