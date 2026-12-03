#!/usr/bin/env python3
"""Shard CI's sidecar suite per Agent release and prove the shards ran every case once (TAL-1776).

``--list-shards`` feeds web-verify.yml's matrix: each listed Agent release's sidecar suite runs as ``SHARDS`` jobs of
``scripts/check-agent-compatibility.py --release TAG --shard N/M``. ``--verify-pr-shards --receipts DIR --releases JSON``
requires every one of those jobs to have left a passing receipt, and each release's shards together to have run every
sidecar test case exactly once. A release runs no Agent gate of its own (TAL-2828)."""

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path

# Each listed release's sidecar suite runs as this many jobs.
SHARDS = 3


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


def verify_pr_shards(directory, releases):
    """CI's sidecar shards (TAL-1776): every release's shards left a passing receipt and together ran its whole suite
    exactly once. A rerun of a failed shard leaves the earlier attempt's receipt beside the passing one."""
    for tag in releases:
        coverages = []
        for shard in range(1, SHARDS + 1):
            passing = [receipt for receipt in (json.loads(path.read_text()) for path in sorted(directory.rglob(f"{tag}.shard-{shard}.json")))
                       if (receipt.get("result"), receipt.get("kind"), receipt.get("releaseTag"), (receipt.get("shard") or {}).get("shard"))
                       == ("success", "supported", tag, f"{shard}/{SHARDS}")]
            if not passing:
                raise ValueError(f"Agent {tag} shard {shard}/{SHARDS} left no passing receipt")
            coverages.append(passing[-1]["shard"])
        verify_coverage(tag, coverages)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--list-shards", action="store_true", help="Print the shard numbers of each release's sidecar suite as JSON.")
    selection.add_argument("--verify-pr-shards", action="store_true",
                           help="Require CI's passing shard receipts in --receipts for every release in --releases.")
    parser.add_argument("--receipts", type=Path, help="With --verify-pr-shards: the directory holding each shard's receipt.")
    parser.add_argument("--releases", help="With --verify-pr-shards: the checked release tags as JSON.")
    args = parser.parse_args()
    if args.list_shards:
        print(json.dumps(list(range(1, SHARDS + 1))))
        return
    if not (args.receipts and args.releases):
        parser.error("--verify-pr-shards needs --receipts and --releases")
    releases = json.loads(args.releases)
    if not releases:
        parser.error("--releases lists no supported release")
    verify_pr_shards(args.receipts, releases)
    print(f"Every checked Agent release's sidecar shards passed: {', '.join(releases)}")


if __name__ == "__main__":
    main()
