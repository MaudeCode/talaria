#!/usr/bin/env python3
"""Publish a `build.py web --experimental` tarball to GHCR as the Experimental OCI artifact (TAL-343).

Two forward-only tags name builds: `experimental` follows main, and `nightly` (TAL-1569) the commit the nightly run selects."""

import argparse
import json
import re
import subprocess
from pathlib import Path

from cli import ROOT, load

REGISTRY = "ghcr.io/maudecode/talaria-web-experimental"
PACKAGE = "orgs/MaudeCode/packages/container/talaria-web-experimental"
ARTIFACT_TYPE = "application/vnd.maudecode.talaria-web.experimental.v1"
LAYER_TYPE = "application/vnd.maudecode.talaria-web.npm.tgz"
REVISION = "org.opencontainers.image.revision"
AGENT_SUPPORT = "io.github.maudecode.talaria.agent-support"
MOVING = "experimental"
NIGHTLY = "nightly"
RETAINED = 50


def _ancestor(root, older, newer):
    """git merge-base --is-ancestor: True, False, or None when either commit is unknown."""
    code = subprocess.run(["git", "-C", str(root), "merge-base", "--is-ancestor", older, newer], capture_output=True, check=False).returncode
    return {0: True, 1: False}.get(code)


def moves_forward(root, current, source):
    """Move a tag onto `source` only when it is missing or `source` descends from its revision."""
    if current is None:
        return True
    forward = _ancestor(root, current, source)
    if forward is None:
        raise ValueError(f"cannot order the current revision {current} against {source}")
    return forward


def newest_published(root, current, sources, tip):
    """The newest published source on `tip`'s history that a tag at `current` may move forward to.

    Advances are serialized but can run out of commit order, so each one reconciles every
    published sha- tag instead of assuming its own commit is the newest.
    """
    target = current
    for source in sources:
        if _ancestor(root, source, tip) and moves_forward(root, target, source):
            target = source
    return target


def pruned(versions, protected=(MOVING, NIGHTLY), retained=RETAINED):
    """Package version IDs beyond the newest `retained` by creation time, never one carrying a `protected` tag."""
    newest = sorted(versions, key=lambda version: version["created_at"], reverse=True)
    return [version["id"] for version in newest[retained:] if not set(protected) & set(version["metadata"]["container"]["tags"])]


def current_revision(moving):
    result = subprocess.run(["oras", "manifest", "fetch", f"{REGISTRY}:{moving}"], capture_output=True, text=True, check=False)
    if result.returncode:
        if "not found" in result.stderr.lower():
            return None
        raise ValueError(f"could not read {moving}: {result.stderr.strip()}")
    revision = json.loads(result.stdout).get("annotations", {}).get(REVISION, "")
    if not re.fullmatch(r"[a-f0-9]{40}", revision):
        raise ValueError(f"{moving} lacks its source revision annotation")
    return revision


def publish_base(fallback):
    """The revision Experimental's publish decision diffs from: the one `experimental` names, so a Web change whose own
    CI failed ships with the next green commit (TAL-1986). Only a missing tag falls back to the push's base."""
    return current_revision(MOVING) or fallback


def published_sources():
    """The package's versions and every commit that has a sha- build among them."""
    pages = json.loads(subprocess.check_output(["gh", "api", "--paginate", "--slurp", f"{PACKAGE}/versions?per_page=100"]))
    versions = [version for page in pages for version in page]
    return versions, {tag.removeprefix("sha-") for version in versions for tag in version["metadata"]["container"]["tags"]
                      if re.fullmatch(r"sha-[a-f0-9]{40}", tag)}


def verified_base(head, fallback):
    """The revision Experimental's checks must cover the changes since (TAL-3161): the newest sha- build on `head`'s
    history from the one `experimental` names. Each build passed its own run's Web checks, so one whose advance failed
    still counts and the next push publishes and moves the tag on, rather than waiting for those checks to run again."""
    base = publish_base(fallback)
    try:
        return newest_published(ROOT, base or None, sorted(published_sources()[1]), head) or base
    except ValueError:  # The base cannot be ordered against the builds, so nothing narrows it.
        return base


def push(build):
    result = load(build / "build-result.json")
    source, version = result["sourceRevision"], result["version"]
    # TAL-2834: a server reads a candidate's Agent window from this annotation before it installs the build.
    window = result.get("agentSupport")
    if not isinstance(window, list) or not window:
        raise ValueError("an Experimental build must carry its Agent window")
    reference = f"{REGISTRY}:sha-{source}"
    # sha- tags are immutable: a rerun keeps the first artifact rather than replacing it.
    if subprocess.run(["oras", "resolve", reference], capture_output=True, check=False).returncode:
        subprocess.run(["oras", "push", reference, "--artifact-type", ARTIFACT_TYPE,
                        "--annotation", f"{REVISION}={source}", "--annotation", f"org.opencontainers.image.version={version}",
                        "--annotation", f"{AGENT_SUPPORT}={json.dumps(window, separators=(',', ':'))}",
                        f"{result['tarball']}:{LAYER_TYPE}"], cwd=build / "npm", check=True)


def advance(source, moving=MOVING):
    """`experimental` moves to the newest build on main, including the one this run pushed as `source`, then prunes;
    `nightly` moves to the newest build on `source`'s history, which need not have one of its own. Only the
    serialized `experimental` advance prunes, so two runs never delete from stale listings at once."""
    if not re.fullmatch(r"[a-f0-9]{40}", source):
        raise ValueError("advance requires a 40-hex source revision")
    # Main may have moved past this run's checkout; later published commits must be orderable.
    subprocess.run(["git", "-C", str(ROOT), "fetch", "--quiet", "origin", "main"], check=True)
    versions, published = published_sources()
    published |= {source} if moving == MOVING else set()
    current = current_revision(moving)
    target = newest_published(ROOT, current, sorted(published), "FETCH_HEAD" if moving == MOVING else source)
    if target is None:
        print(f"No published build is on {source}'s history; {moving} stays unset.")
        return
    if target != current:
        subprocess.run(["oras", "tag", f"{REGISTRY}:sha-{target}", moving], check=True)
    print(f"{moving} is at {target}.")
    if moving != MOVING:
        return
    for version_id in pruned(versions, protected=(MOVING, NIGHTLY, f"sha-{target}")):
        subprocess.run(["gh", "api", "--method", "DELETE", f"{PACKAGE}/versions/{version_id}"], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("push", help="Push the build as its immutable sha- tag.").add_argument(
        "build", type=Path, help="The build.py web --experimental output directory.")
    base = commands.add_parser("base", help="Print the revision a publish decision diffs from.")
    base.add_argument("--fallback", default="", help="The push's base, used only while experimental is missing.")
    base.add_argument("--verified-on", metavar="HEAD",
                      help="Print instead the newest published build on HEAD's history, which the Web checks cover.")
    forward = commands.add_parser("advance", help="Move a tag forward to the newest build up to a source; experimental also prunes.")
    forward.add_argument("source")
    forward.add_argument("--tag", choices=(MOVING, NIGHTLY), default=MOVING)
    args = parser.parse_args()
    if args.action == "push":
        push(args.build)
    elif args.action == "base":
        print(verified_base(args.verified_on, args.fallback) if args.verified_on else publish_base(args.fallback))
    else:
        advance(args.source, args.tag)


if __name__ == "__main__":
    main()
