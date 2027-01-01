#!/usr/bin/env python3
"""The scheduled Nightly channel (TAL-1569): pick the day's source, verify its App build for TestFlight, record it.

The `nightly` git tag names the last source a run completed. A failed run leaves it in place, so the next run retries
everything since then.
"""

import argparse
import json
import subprocess
import sys
from pathlib import Path

from build import next_patch
from cli import REPOSITORY, ROOT
from experimental import newest_published
from plan import git, tag_commit
from publish import testflight_notes, verify_ipa

TAG = "nightly"
WORKFLOWS = ("ci.yml", "app-main-ci.yml")


def last_nightly(root):
    return tag_commit(root, TAG)


def workflow_green_commits(workflow):
    """Head commits of main's recent successful push runs of `workflow`."""
    output = subprocess.check_output(
        ["gh", "api", f"repos/{REPOSITORY}/actions/workflows/{workflow}/runs?branch=main&event=push&status=success&per_page=100",
         "--jq", ".workflow_runs[].head_sha"], text=True)
    return set(output.split())


def green_commits():
    """Head commits of main's recent push runs that passed both CI and App main CI."""
    return sorted(set.intersection(*(workflow_green_commits(workflow) for workflow in WORKFLOWS)))


def cutover_running():
    """A production cutover in flight may be shipping the same App train; Nightly then waits a day."""
    return any(subprocess.check_output(["gh", "api", f"repos/{REPOSITORY}/actions/workflows/{workflow}/runs?status={status}&per_page=1",
                                        "--jq", ".total_count"], text=True).strip() != "0"
               for workflow in ("production-cutover.yml", "recover-cutover.yml") for status in ("queued", "in_progress", "waiting"))


def select(root, green, force=False, main_ref="main"):
    """The newest green commit on HEAD's history after the last Nightly; whether the App changed since then; its version.

    An unchanged run still names the last source, so Web's `nightly` tag picks up an Experimental build that was
    published only after that source was recorded. A forced run counts HEAD as green, so an urgent fix ships before its
    CI finishes (TAL-2918)."""
    previous = last_nightly(root)
    if force:
        green = [*green, git(root, "rev-parse", "HEAD")]
    source = newest_published(root, previous, green, "HEAD")
    if source is None or source == previous:
        return {"changed": "false", "source": previous or ""}
    # GITHUB_TOKEN cannot move the tag across a workflow change. Refuse before Web or TestFlight publishes.
    if git(root, "diff", "--name-only", source, main_ref, "--", ".github/workflows"):
        raise ValueError(f"Nightly source {source} has different workflows from main. Wait for a newer green commit.")
    # An unknown base (the first run) selects every suite, so the App uploads.
    suites = subprocess.check_output([sys.executable, str(ROOT / "scripts/changed-components.py"), f"--base={previous or ''}", f"--head={source}"],
                                     cwd=root, text=True).split()
    return {"changed": "true", "source": source, "app": str("app=true" in suites).lower(), "app_version": next_patch(root, "app-v")}


def verify(ipa, version, build_number, source, notes):
    """Check the exported IPA carries the Nightly identity, and write its TestFlight notes; ios-publish uploads it."""
    component = {"version": version, "buildNumber": build_number, "sourceRevision": source, "releaseSet": source}
    verify_ipa(ipa, component, keys=tuple(component))
    testflight_notes(component, notes)


def record(source):
    """Move the `nightly` tag forward to `source`; GitHub refuses a non-fast-forward move."""
    if last_nightly(ROOT) is None:
        command = ["gh", "api", "--method", "POST", f"repos/{REPOSITORY}/git/refs", "-f", f"ref=refs/tags/{TAG}", "-f", f"sha={source}"]
    else:
        command = ["gh", "api", "--method", "PATCH", f"repos/{REPOSITORY}/git/refs/tags/{TAG}", "-f", f"sha={source}", "-F", "force=false"]
    subprocess.run(command, check=True, stdout=subprocess.DEVNULL)
    print(f"{TAG} is at {source}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("select", help="Print the selection as GITHUB_OUTPUT lines.").add_argument(
        "--force", action="store_true", help="Take HEAD without waiting for its CI.")
    commands.add_parser("require-no-cutover", help="Fail while a production cutover is queued or running.")
    checking = commands.add_parser("verify", help="Verify the exported IPA's Nightly identity and write its TestFlight notes.")
    checking.add_argument("--ipa", type=Path, required=True)
    checking.add_argument("--version", required=True)
    checking.add_argument("--build-number", type=int, required=True)
    checking.add_argument("--source", required=True)
    checking.add_argument("--notes", type=Path, required=True)
    commands.add_parser("record", help="Move the nightly tag to a completed source.").add_argument("source")
    args = parser.parse_args()
    if args.action == "select":
        selection = {"changed": "false", "source": ""}
        if not cutover_running():
            git(ROOT, "fetch", "--no-tags", "origin", "main:refs/remotes/origin/main")
            selection = select(ROOT, green_commits(), args.force, main_ref="origin/main")
        print(json.dumps(selection), file=sys.stderr)
        print("\n".join(f"{key}={value}" for key, value in selection.items()))
    elif args.action == "require-no-cutover":
        if cutover_running():
            sys.exit("A production cutover started after Nightly selected its source; the next Nightly uploads instead.")
    elif args.action == "verify":
        verify(args.ipa, args.version, args.build_number, args.source, args.notes)
    else:
        record(args.source)


if __name__ == "__main__":
    main()
