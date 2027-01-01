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
import ast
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


JS_TOKEN_OR_COMMENT = re.compile(
    r"""('(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|`(?:\\.|[^`\\])*`)|//[^\n]*|/\*.*?\*/""",
    re.S,
)
JS_TEST_DECL = re.compile(
    r"""\b(?:it|test)(?:\.[A-Za-z_]\w*)*\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\\r\n])*)\1"""
)
SWIFT_TYPE_DECL = re.compile(r"\b(?:class|struct|actor|extension)\s+([A-Za-z_]\w*)\b")


def _unescape_js(text):
    return text.replace("\\'", "'").replace('\\"', '"').replace("\\`", "`").replace("\\\\", "\\")


def _js_declared_titles(text):
    stripped = JS_TOKEN_OR_COMMENT.sub(lambda match: match.group(1) or " ", text)
    return {_unescape_js(match.group(2)) for match in JS_TEST_DECL.finditer(stripped)}


def _js_file_has_title(path, title):
    if not path.is_file():
        return False
    leaf = title.rsplit(" › ", 1)[-1].rsplit(" > ", 1)[-1].strip()
    if not leaf:
        return False
    declared = _js_declared_titles(path.read_text(encoding="utf-8", errors="replace"))
    return title in declared or leaf in declared


def _pytest_entry_exists(root, suite, title):
    bare = re.sub(r"\[.*\]$", "", title)
    if not SWIFT_IDENTIFIER.fullmatch(bare):
        return False
    sidecar = root / "web/sidecar"
    direct = sidecar / (suite.replace(".", "/") + ".py")
    if direct.is_file():
        try:
            tree = ast.parse(direct.read_text(encoding="utf-8", errors="replace"))
        except SyntaxError:
            return False
        return any(
            isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == bare
            for node in tree.body
        )
    parts = suite.split(".")
    if len(parts) >= 2:
        parent = sidecar / ("/".join(parts[:-1]) + ".py")
        if parent.is_file():
            try:
                tree = ast.parse(parent.read_text(encoding="utf-8", errors="replace"))
            except SyntaxError:
                return False
            cls_name = parts[-1]
            for node in tree.body:
                if isinstance(node, ast.ClassDef) and node.name == cls_name:
                    if any(
                        isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == bare
                        for item in node.body
                    ):
                        return True
    return False


def _strip_swift_comments_and_strings(text):
    """Replace Swift comments and string literals with spaces while preserving line structure and braces."""
    out = []
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if ch == "/" and nxt == "/":
            end = text.find("\n", i)
            if end == -1:
                break
            out.append("\n")
            i = end + 1
        elif ch == "/" and nxt == "*":
            depth = 1
            i += 2
            while i < n and depth > 0:
                if text[i:i + 2] == "/*":
                    depth += 1
                    i += 2
                elif text[i:i + 2] == "*/":
                    depth -= 1
                    i += 2
                else:
                    if text[i] == "\n":
                        out.append("\n")
                    i += 1
            out.append(" ")
        elif ch == '"':
            if text[i:i + 3] == '"""':
                i += 3
                while i < n and text[i:i + 3] != '"""':
                    if text[i] == "\\" and i + 1 < n:
                        i += 2
                    else:
                        if text[i] == "\n":
                            out.append("\n")
                        i += 1
                i += 3
                out.append(" ")
            else:
                i += 1
                while i < n and text[i] != '"':
                    if text[i] == "\\" and i + 1 < n:
                        i += 2
                    else:
                        i += 1
                i += 1
                out.append(" ")
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _swift_type_bodies(text):
    """Yield (type_name, body_text) for every class/struct/actor/extension block in a Swift file."""
    cleaned = _strip_swift_comments_and_strings(text)
    n = len(cleaned)
    for match in SWIFT_TYPE_DECL.finditer(cleaned):
        brace = cleaned.find("{", match.end())
        if brace == -1:
            continue
        depth = 0
        pos = brace
        while pos < n:
            if cleaned[pos] == "{":
                depth += 1
            elif cleaned[pos] == "}":
                depth -= 1
                if depth == 0:
                    yield match.group(1), cleaned[brace + 1:pos]
                    break
            pos += 1


def _swift_methods_by_suite(root):
    methods = {}
    for directory in (root / "app/TalariaTests", root / "app/TalariaKit/Tests"):
        if directory.is_dir():
            for path in sorted(directory.rglob("*.swift")):
                text = path.read_text(encoding="utf-8", errors="replace")
                for suite_name, body in _swift_type_bodies(text):
                    methods.setdefault(suite_name, set()).update(
                        re.findall(r"\bfunc\s+([A-Za-z_]\w*)\s*\(", body)
                    )
    return methods


def stale_entries(over_budget, root=ROOT):
    """Return sorted overBudget keys whose referenced test file or test method no longer exists in `root`."""
    swift_methods = None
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
            if swift_methods is None:
                swift_methods = _swift_methods_by_suite(root)
            if title not in swift_methods.get(suite, ()):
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
