#!/usr/bin/env python3
"""Shard CI's sidecar suite per Agent release and prove the shards ran every case once (TAL-1776).

``--list-shards`` feeds web-verify.yml's matrix: the active Agent pin's sidecar suite runs as ``SHARDS`` jobs of
``scripts/check-agent-compatibility.py --release TAG --shard N/M``; with ``--full``, every supported release's runs as
``FULL_SHARDS``. ``--verify-pr-shards --receipts DIR --releases JSON --shards JSON`` takes that listing and requires every
one of those jobs to have left a passing receipt, and each release's shards together to have run every sidecar test case
exactly once. A release runs no Agent gate of its own (TAL-2828)."""

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path

# Sidecar jobs on a pull request or a main push, which check one Agent release. With seven the
# average job took 14% longer (TAL-3651).
SHARDS = 8
# Sidecar jobs per supported release on a full run, which nobody waits for: fewer, to leave job slots free (TAL-3627).
FULL_SHARDS = 5


def verify_coverage(tag, coverages):
    """One release's shards were dealt from one sidecar suite and together ran each of its cases exactly once."""
    cases, suites = Counter(), set()
    for coverage in coverages:
        cases.update(coverage["cases"])
        suites.add((coverage["suiteCases"], coverage["suiteDigest"]))
    repeated = sorted(case for case, count in cases.items() if count > 1)
    if repeated:
        raise ValueError(f"Agent {tag} shards ran {len(repeated)} cases more than once, first {repeated[0]}")
    if len(suites) != 1:
        raise ValueError(f"Agent {tag} shards were dealt from different suites")
    (total, digest), = suites
    if len(cases) != total or hashlib.sha256("\n".join(sorted(cases)).encode()).hexdigest() != digest:
        raise ValueError(f"Agent {tag} shards ran {len(cases)} of its {total} sidecar test cases")
    print(f"Agent {tag}: {len(coverages)} shards ran every one of {total} sidecar test cases exactly once", flush=True)


def verify_pr_shards(directory, releases, shards):
    """CI's sidecar shards (TAL-1776): every release's shards left a passing receipt and together ran its whole suite
    exactly once. A rerun of a failed shard leaves the earlier attempt's receipt beside the passing one."""
    for tag in releases:
        coverages = []
        for shard in shards:
            passing = [receipt for receipt in (json.loads(path.read_text()) for path in sorted(directory.rglob(f"{tag}.shard-{shard}.json")))
                       if (receipt.get("result"), receipt.get("kind"), receipt.get("releaseTag"), (receipt.get("shard") or {}).get("shard"))
                       == ("success", "supported", tag, f"{shard}/{len(shards)}")]
            if not passing:
                raise ValueError(f"Agent {tag} shard {shard}/{len(shards)} left no passing receipt")
            coverages.append(passing[-1]["shard"])
        verify_coverage(tag, coverages)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--list-shards", action="store_true", help="Print the shard numbers of each release's sidecar suite as JSON.")
    selection.add_argument("--verify-pr-shards", action="store_true",
                           help="Require CI's passing shard receipts in --receipts for every release in --releases.")
    parser.add_argument("--full", action="store_true", help="With --list-shards: the shards of a full run.")
    parser.add_argument("--receipts", type=Path, help="With --verify-pr-shards: the directory holding each shard's receipt.")
    parser.add_argument("--releases", help="With --verify-pr-shards: the checked release tags as JSON.")
    parser.add_argument("--shards", help="With --verify-pr-shards: the run's shard numbers, as --list-shards printed them.")
    args = parser.parse_args()
    if args.list_shards:
        print(json.dumps(list(range(1, (FULL_SHARDS if args.full else SHARDS) + 1))))
        return
    if not (args.receipts and args.releases and args.shards):
        parser.error("--verify-pr-shards needs --receipts, --releases and --shards")
    releases, shards = json.loads(args.releases), json.loads(args.shards)
    if not releases:
        parser.error("--releases lists no supported release")
    if not shards:
        parser.error("--shards lists no shard")
    verify_pr_shards(args.receipts, releases, shards)
    print(f"Every checked Agent release's sidecar shards passed: {', '.join(releases)}")


if __name__ == "__main__":
    main()
