#!/usr/bin/env python3
"""Fail a test run whose tests break the per-test run-time budget (TAL-2403, test-audit rules heavy and oversized).

Reads JUnit XML (vitest, Playwright, pytest), `xcrun xcresulttool get test-results tests` JSON (App hosted tests) and
XCTest logs (`swift test` output, *.log: the App package tests).
A test over `failSeconds` in scripts/test-durations.json fails. One over `warnSeconds` passes with a warning in the log
and the job summary, because a stalled runner can slow a healthy test that far (TAL-2611); it fails when the pull request
changes its file. `overBudget` exempts a test, listed with its ticket.
TALARIA_CHANGED_FILES holds a pull request's changed paths as JSON (ci.yml's `changed_files`). Without a readable list a
pull request holds every test to `warnSeconds`; a run of any other event changes no test.
A listed key is `suite::test`; it matches a JUnit case whose name ends with the test's title after its describe
blocks, and every parameter of a parametrized pytest case.

With --slowest N it prints the N slowest cases instead and judges no budget.

Run: python3 scripts/check-test-durations.py [--slowest N] REPORT...
"""
import argparse
import ast
import functools
import json
import os
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

BUDGET = Path(__file__).with_name("test-durations.json")
ROOT = Path(__file__).resolve().parent.parent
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


def _pytest_file_has_title(path, suite, title):
    try:
        body = ast.parse(path.read_text(encoding="utf-8", errors="replace")).body
    except SyntaxError:
        return False
    if path.stem != suite.rsplit(".", 1)[-1]:
        class_name = suite.rsplit(".", 1)[-1]
        body = [item for node in body if isinstance(node, ast.ClassDef) and node.name == class_name for item in node.body]
    bare = re.sub(r"\[.*\]$", "", title)
    return any(isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == bare for node in body)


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


@functools.cache  # Every App test's lookup reads the same sources.
def _swift_suites(root):
    """Each App test suite's files, with the methods it declares in each."""
    suites = {}
    for directory in (root / "app/TalariaTests", root / "app/TalariaKit/Tests"):
        for path in sorted(directory.rglob("*.swift")):
            for suite, body in _swift_type_bodies(path.read_text(encoding="utf-8", errors="replace")):
                suites.setdefault(suite, {}).setdefault(path, set()).update(
                    re.findall(r"\bfunc\s+([A-Za-z_]\w*)\s*\(", body))
    return suites


def test_files(suite, title, root=ROOT):
    """The files that can hold a report's suite, and those of them that declare the test."""
    if suite.endswith(PLAYWRIGHT_SUFFIXES):
        places = ("web/packages/frontend/e2e", "web/packages/frontend", ".")
    elif suite.endswith(VITEST_SUFFIXES):
        places = ("web/packages/server", "web/packages/frontend", "web/packages/contracts", "relay", ".")
    elif suite.startswith("tests.") and "/" not in suite:
        module = root / "web/sidecar" / suite.replace(".", "/")
        # A test class's suite is its module's name and its own.
        path = next((path for path in (module.with_suffix(".py"), module.parent.with_suffix(".py")) if path.is_file()), None)
        files = [path] if path else []
        return files, [path for path in files if _pytest_file_has_title(path, suite, title)]
    else:
        files = _swift_suites(root).get(suite, {})
        return list(files), [path for path, methods in files.items() if title in methods]
    files = [root / place / suite for place in places if (root / place / suite).is_file()]
    return files, [path for path in files if _js_file_has_title(path, title)]


def stale_entries(over_budget, root=ROOT):
    """Return sorted overBudget keys whose referenced test file or test method no longer exists in `root`."""
    return [key for key in sorted(over_budget) if not test_files(*key.partition("::")[::2], root)[1]]


def pull_request_files():
    """The paths this pull request changes, None when its list cannot be read, or no path on any other event."""
    if os.environ.get("GITHUB_EVENT_NAME") != "pull_request":
        return frozenset()
    try:
        paths = json.loads(os.environ.get("TALARIA_CHANGED_FILES", ""))
    except ValueError:
        return None
    return frozenset(paths) if isinstance(paths, list) and all(isinstance(path, str) for path in paths) else None


def changed_test(suite, title, changed):
    """Whether a pull request changes the test's file. A test without a known file counts as changed."""
    if not changed:
        return changed is None
    files, declaring = test_files(suite, title, ROOT)
    # A generated title, such as it.each's, is declared nowhere, so any file that can hold the suite counts.
    return not files or any(path.relative_to(ROOT).as_posix() in changed for path in declaring or files)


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
    warn, fail, over_budget = budget["warnSeconds"], budget["failSeconds"], budget["overBudget"]
    changed = pull_request_files()
    if changed is None:
        print(f"check-test-durations: this pull request's changed files could not be read, so every test is held to {warn} s",
              file=sys.stderr)
    failures, warnings = [], []
    for suite, name, seconds in measured:
        if seconds <= warn or listed(suite, name, over_budget):
            continue
        took = f"{suite}::{name} took {seconds:.1f} s"
        if seconds > fail:
            failures.append(f"  {took}, over {fail} s")
        elif changed_test(suite, name, changed):
            failures.append(f"  {took}, over the {warn} s limit for a test this pull request adds or changes")
        else:
            warnings.append(f"warning: {took}, over {warn} s; it fails above {fail} s")
    if warnings:
        print("\n".join(warnings))
        if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
            with open(summary, "a", encoding="utf-8") as file:
                print("#### Slow tests", "```text", *warnings, "```", sep="\n", file=file)
    if failures:
        print(f"check-test-durations: {len(failures)} test(s) over the per-test budget. Split the test or prove"
              " it at a cheaper layer (test-audit rules heavy and oversized, docs/testing.md):", file=sys.stderr)
        print("\n".join(failures), file=sys.stderr)
        return 1
    print(f"check-test-durations: {len(measured)} test case(s), {len(warnings)} slow, none over budget")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
