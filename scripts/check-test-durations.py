#!/usr/bin/env python3
"""Fail a test run whose tests break the per-test run-time budget (TAL-2403, test-audit rules heavy and oversized).

Reads JUnit XML (vitest, Playwright, pytest), `xcrun xcresulttool get test-results tests` JSON (App hosted tests) and
XCTest logs (`swift test` output, *.log: the App package tests).
A test over `budgetSeconds` in scripts/test-durations.json fails unless `overBudget` lists it with its ticket.
A listed key is `suite::test`; it matches a JUnit case whose name ends with the test's title after its describe
blocks, and every parameter of a parametrized pytest case.

With --slowest N it prints the N slowest cases instead and judges no budget.

Run: python3 scripts/check-test-durations.py [--slowest N] REPORT...
"""
import argparse
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

BUDGET = Path(__file__).with_name("test-durations.json")
ROOT = Path(__file__).resolve().parent.parent
SWIFT_IDENTIFIER = re.compile(r"^[A-Za-z_]\w*$")
VITEST_SUFFIXES = (".test.ts", ".test.tsx", ".test.js", ".test.mjs", ".test.mts")
PLAYWRIGHT_SUFFIXES = (".spec.ts", ".spec.tsx")


def _unescape_js(text):
    return text.replace("\\'", "'").replace('\\"', '"')


def _js_file_has_title(path, title):
    if not path.is_file():
        return False
    leaf = title.rsplit(" › ", 1)[-1].rsplit(" > ", 1)[-1].strip()
    if not leaf:
        return False
    text = _unescape_js(path.read_text(encoding="utf-8", errors="replace"))
    return title in text or leaf in text


def _pytest_entry_exists(root, suite, title):
    bare = re.sub(r"\[.*\]$", "", title)
    if not SWIFT_IDENTIFIER.fullmatch(bare):
        return False
    sidecar = root / "web/sidecar"
    def_pattern = re.compile(rf"^\s*(?:async\s+)?def\s+{re.escape(bare)}\s*\(", re.M)
    direct = sidecar / (suite.replace(".", "/") + ".py")
    if direct.is_file() and def_pattern.search(direct.read_text(encoding="utf-8", errors="replace")):
        return True
    parts = suite.split(".")
    if len(parts) >= 2:
        parent = sidecar / ("/".join(parts[:-1]) + ".py")
        if parent.is_file():
            text = parent.read_text(encoding="utf-8", errors="replace")
            if re.search(rf"^\s*class\s+{re.escape(parts[-1])}\b", text, re.M) and def_pattern.search(text):
                return True
    return False


def _swift_texts(root):
    texts = []
    for directory in (root / "app/TalariaTests", root / "app/TalariaKit/Tests"):
        if directory.is_dir():
            for path in sorted(directory.rglob("*.swift")):
                texts.append(path.read_text(encoding="utf-8", errors="replace"))
    return texts


def stale_entries(over_budget, root=ROOT):
    """Return sorted overBudget keys whose referenced test file or test method no longer exists in `root`."""
    swift_cache = None
    stale = []
    for key in sorted(over_budget):
        suite, sep, title = key.partition("::")
        if not sep or not suite or not title:
            stale.append(key)
            continue
        if suite.endswith(PLAYWRIGHT_SUFFIXES):
            candidates = (root / "web/packages/frontend/e2e" / suite, root / "web/packages/frontend" / suite, root / suite)
            if not any(_js_file_has_title(path, title) for path in candidates):
                stale.append(key)
        elif suite.endswith(VITEST_SUFFIXES):
            candidates = (
                root / "web/packages/server" / suite,
                root / "web/packages/frontend" / suite,
                root / "web/packages/contracts" / suite,
                root / "relay" / suite,
                root / suite,
            )
            if not any(_js_file_has_title(path, title) for path in candidates):
                stale.append(key)
        elif suite.startswith("tests.") and "/" not in suite:
            if not _pytest_entry_exists(root, suite, title):
                stale.append(key)
        elif SWIFT_IDENTIFIER.fullmatch(suite) and SWIFT_IDENTIFIER.fullmatch(title):
            if swift_cache is None:
                swift_cache = _swift_texts(root)
            type_pattern = re.compile(rf"\b(?:class|struct|actor|extension)\s+{re.escape(suite)}\b")
            func_pattern = re.compile(rf"\bfunc\s+{re.escape(title)}\s*\(")
            if not any(type_pattern.search(text) and func_pattern.search(text) for text in swift_cache):
                stale.append(key)
        else:
            stale.append(key)
    return stale


def junit(path):
    for case in ET.parse(path).getroot().iter("testcase"):
        yield case.get("classname", ""), case.get("name", ""), float(case.get("time") or 0)


def xcresult(path):
    def visit(node, suite):
        if node.get("nodeType") == "Test Case" and isinstance(node.get("durationInSeconds"), (int, float)):
            yield suite, node["name"].removesuffix("()"), node["durationInSeconds"]
        for child in node.get("children", []):
            yield from visit(child, node["name"] if node.get("nodeType") == "Test Suite" else suite)

    for root in json.loads(Path(path).read_text())["testNodes"]:
        yield from visit(root, "")


def xctest_log(path):
    for suite, name, seconds in XCTEST_LOG.findall(Path(path).read_text(errors="replace")):
        yield suite, name, float(seconds)


XCTEST_LOG = re.compile(r"Test Case '-\[\w+\.(\w+) (\w+)\]' (?:passed|failed|skipped) \((\d+(?:\.\d+)?) seconds\)")


def cases(path):
    if path.endswith(".log"):
        return xctest_log(path)
    return xcresult(path) if path.endswith(".json") else junit(path)


def listed(suite, name, over_budget):
    bare = re.sub(r"\[.*\]$", "", name)
    for key in over_budget:
        listed_suite, _, title = key.partition("::")
        if listed_suite == suite and (title in (name, bare) or name.endswith((f" > {title}", f" › {title}"))):
            return True
    return False


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--slowest", type=int, metavar="N", help="print the N slowest test cases")
    parser.add_argument("paths", nargs="*", metavar="REPORT")
    args = parser.parse_args(argv)
    paths = args.paths
    if not paths:
        print("check-test-durations: no test report given", file=sys.stderr)
        return 1
    measured = [case for path in paths for case in cases(path)]
    if not measured:
        print(f"check-test-durations: no test cases in {', '.join(paths)}", file=sys.stderr)
        return 1
    if args.slowest is not None:
        print("Slowest test cases:")
        for suite, name, seconds in sorted(measured, key=lambda case: case[2], reverse=True)[:args.slowest]:
            print(f"{seconds:8.3f}s  {suite}::{name}")
        return 0
    budget = json.loads(BUDGET.read_text())
    limit, over_budget = budget["budgetSeconds"], budget["overBudget"]
    failures = [f"  {suite}::{name} took {seconds:.1f} s" for suite, name, seconds in measured
                if seconds > limit and not listed(suite, name, over_budget)]
    if failures:
        print(f"check-test-durations: {len(failures)} test(s) over the {limit} s per-test budget. Split the test or prove"
              " it at a cheaper layer (test-audit rules heavy and oversized, docs/testing.md):", file=sys.stderr)
        print("\n".join(failures), file=sys.stderr)
        return 1
    print(f"check-test-durations: {len(measured)} test case(s), none over the {limit} s budget outside the listed ones")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
