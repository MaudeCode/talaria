"""Receipts from CI Gate for the exact Git tree a pull request tested (TAL-3624)."""

import io
import json
import os
import re
import subprocess
import sys
import zipfile

from app_test_plan import HOSTED, PACKAGE, full_plan

WORKFLOW = ".github/workflows/ci.yml"
LIMIT = 1024 * 1024
LANES = {PACKAGE: "app_package", HOSTED: "app_hosted"}


def record(outputs, suites, tree):
    """Only the successful PR gate calls this. The ordinary release checks always run, even without full tooling. A PR
    labelled full-ci has no plans: its lanes ran in full and its image job checked every release."""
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
    result = {"tree": tree, "run_id": int(os.environ["GITHUB_RUN_ID"]), "attempt": int(os.environ["GITHUB_RUN_ATTEMPT"]),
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
    ids = lane["identifiers"]
    if lane["mode"] == "full":
        return ids == [target]
    if lane["mode"] == "empty":
        return ids == []
    return (lane["mode"] == "explicit" and isinstance(ids, list) and ids
            and all(re.fullmatch(rf"{target}/[^/\s]+(?:/[^/\s]+)?", name) for name in ids))


def lookup(tree, suites):
    """Establish provenance from GitHub before opening the archive. Never extract PR files onto the runner."""
    repo = int(os.environ["GITHUB_REPOSITORY_ID"])
    name = f"ci-passed-{tree}"
    artifact, = json.loads(api(f"artifacts?name={name}"))["artifacts"]
    source = artifact["workflow_run"]
    if (artifact["name"] != name or artifact["expired"] is not False or source["repository_id"] != repo
            or source["head_repository_id"] != repo or artifact.get("size_in_bytes", 0) > LIMIT):
        return None
    run = json.loads(api(f"runs/{source['id']}"))
    if (run["id"] != source["id"] or run["status"] != "completed" or run["conclusion"] != "success"
            or run["event"] != "pull_request" or run["path"] != WORKFLOW or not run["head_branch"]
            or run["repository"]["id"] != repo or run["head_repository"]["id"] != repo):
        return None
    with zipfile.ZipFile(io.BytesIO(api(f"artifacts/{artifact['id']}/zip"))) as archive:
        entry, = archive.infolist()
        if entry.filename != "passed.json" or entry.file_size > LIMIT:
            return None
        receipt = json.loads(archive.read(entry), object_pairs_hook=unique)
    if receipt["tree"] != tree or receipt["run_id"] != run["id"] or receipt["attempt"] != run["run_attempt"]:
        return None
    passed, lanes = receipt["suites"], receipt["lanes"]
    targets = {PACKAGE, HOSTED} if "app" in passed else {PACKAGE} if "contract_decode" in passed else set()
    if (not passed.keys() <= suites or not set(passed.values()) <= {"lean", "full"}
            or lanes.keys() != targets or not all(valid_lane(target, lane) for target, lane in lanes.items())):
        return None
    if "contract_decode" in passed and lanes[PACKAGE]["mode"] == "empty":
        return None
    if "web_agent_image" in passed and not re.fullmatch("all|[a-f0-9]{40}", receipt["image_base"]):
        return None
    return receipt


def lane_covered(passed, planned):
    if passed["mode"] == "full":
        return True
    ids = set(passed["identifiers"])
    return planned["mode"] == "explicit" and all(
        name in ids or name.rsplit("/", 1)[0] in ids for name in planned["identifiers"])


def reuse(selected, plan, image_base, suites, tree):
    """Return covered suites and empty only covered lanes. An uncovered hosted lane still needs its own build."""
    try:
        receipt = lookup(tree, suites)
    except Exception as error:
        # Bad API responses, timeouts and corrupt archives must never prevent testing the original selection.
        print(f"PR checks unavailable ({type(error).__name__}). Running the selected suites.", file=sys.stderr)
        return set()
    if not receipt:
        return set()
    reused = selected.intersection(receipt["suites"])
    # The image job, unlike ordinary suites, tests releases relative to its base.
    if receipt.get("image_base") not in ("all", image_base):
        reused.discard("web_agent_image")
    for target, passed in receipt["lanes"].items():
        lane = plan["lanes"][target]
        if lane["mode"] == "empty" or not lane_covered(passed, lane):
            continue
        reused.add(LANES[target])
        lane.update(mode="empty", identifiers=[], reasons=[f"Passed in PR run {receipt['run_id']}."])
    if any(lane["mode"] != "empty" for lane in plan["lanes"].values()):
        reused.discard("app")
    # The package lane is the whole decode check: every plan that selects it names the contract proof there.
    if plan["lanes"][PACKAGE]["mode"] == "empty":
        reused |= selected & {"contract_decode"}
    else:
        reused.discard("contract_decode")
    if reused:
        url = f"https://github.com/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{receipt['run_id']}"
        print(f"::notice title=Reused pull request checks::{url} ({', '.join(sorted(reused))})", file=sys.stderr)
    return reused
