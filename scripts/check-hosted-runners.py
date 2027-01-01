#!/usr/bin/env python3
"""Fail when a job in any workflow, including a local reusable workflow it calls, can run on a runner that is
not GitHub-hosted for any event, when a workflow references the retired NAS S3 credentials, or when a workflow
(or a local action it uses) calls a third-party action by anything but a full commit SHA. The release images get the
same rule: every base image and `COPY --from` image names a digest, and no build or entrypoint pipes a download into a
shell (TAL-2215)."""

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
HOSTED = re.compile(r"(?:ubuntu|macos|windows)-[a-z0-9.-]+|ubuntu-slim|xcode-\d+")
NAS_CREDENTIALS = re.compile(r"TALARIA_\w*S3")
LITERAL = re.compile(r"'((?:[^']|'')*)'")
# First-party actions/* may float on a major tag; everything else must be immutable.
PINNED = re.compile(r"(?:\./.+|actions/[\w.-]+(?:/[\w./-]+)?@[\w.-]+|[\w.-]+/[\w./-]+@[0-9a-f]{40})")
DOCKERFILES = ("web/Dockerfile",)
IMAGE_SCRIPTS = (*DOCKERFILES, "web/docker_init.bash")
DIGEST = re.compile(r"\S+@sha256:[0-9a-f]{64}")
PIPED_INSTALL = re.compile(r"\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:env(?:\s+\w+=\S*)*\s+)?(?:ba|da|z)?sh\b")
FLOATING_NPM = re.compile(r"(?:^|[\s;&|/(])(?:npm\s+(?:install|i)|npx)\s+[^\n;&|#]*@latest\b")
VARIABLE = re.compile(r"\$\{?(\w+)\}?")


def load(path):
    # Ruby's standard library parses YAML; Python's does not.
    return json.loads(subprocess.check_output(
        ["ruby", "-ryaml", "-rjson", "-e", "puts JSON.generate(YAML.safe_load_file(ARGV[0], aliases: true))", str(path)],
        text=True))


def _split_top_level(expr, op):
    """Split a GitHub Actions expression on top-level `op` (`||` or `&&`), respecting quotes and parentheses."""
    parts, start, depth, i, n = [], 0, 0, 0, len(expr)
    while i < n:
        ch = expr[i]
        if ch == "'":
            i += 1
            while i < n:
                if expr[i] == "'":
                    if i + 1 < n and expr[i + 1] == "'":
                        i += 2
                        continue
                    i += 1
                    break
                i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif depth == 0 and expr[i:i + len(op)] == op:
            parts.append(expr[start:i].strip())
            i += len(op)
            start = i
            continue
        i += 1
    parts.append(expr[start:].strip())
    return parts


def _strip_outer_parens(expr):
    expr = expr.strip()
    while expr.startswith("(") and expr.endswith(")"):
        depth, wraps = 0, True
        i, n = 0, len(expr)
        while i < n:
            if expr[i] == "'":
                i += 1
                while i < n:
                    if expr[i] == "'":
                        if i + 1 < n and expr[i + 1] == "'":
                            i += 2
                            continue
                        i += 1
                        break
                    i += 1
                continue
            if expr[i] == "(":
                depth += 1
            elif expr[i] == ")":
                depth -= 1
                if depth == 0 and i < n - 1:
                    wraps = False
                    break
            i += 1
        if not wraps:
            break
        expr = expr[1:-1].strip()
    return expr


def _output_branches(expr):
    """Every output branch a GitHub Actions expression can evaluate to (excluding pure && predicates)."""
    expr = _strip_outer_parens(expr)
    or_parts = _split_top_level(expr, "||")
    if len(or_parts) > 1:
        return [branch for part in or_parts for branch in _output_branches(part)]
    and_parts = _split_top_level(expr, "&&")
    if len(and_parts) > 1:
        return _output_branches(and_parts[-1])
    return [expr]


def candidates(label, job):
    """Every value an expression can yield: its output branch literals, matrix expansions, or unresolved branches."""
    if "${{" not in label:
        return [label]
    lone = re.fullmatch(r"\$\{\{(.*?)\}\}", label.strip(), re.S)
    if not lone:
        return [label]
    matrix = (job.get("strategy") or {}).get("matrix") or {}
    found = []
    for branch in _output_branches(lone.group(1)):
        lit = LITERAL.fullmatch(branch)
        if lit:
            found.append(lit.group(1).replace("''", "'"))
            continue
        mat = re.fullmatch(r"matrix\.([A-Za-z0-9_-]+)", branch)
        if mat:
            key = mat.group(1)
            values = matrix.get(key)
            entries = [*(values if isinstance(values, list) else [values] if values is not None else []),
                       *(entry.get(key) for entry in matrix.get("include", []) if isinstance(entry, dict) and key in entry)]
            if entries:
                found += [value if isinstance(value, str) else json.dumps(value) for value in entries]
                continue
        found.append(f"${{{{ {branch} }}}}")
    return found or [label]


def runner_labels(job):
    runs_on = job.get("runs-on")
    if isinstance(runs_on, str):
        runs_on = [runs_on]
    if not isinstance(runs_on, list) or not runs_on or not all(isinstance(label, str) for label in runs_on):
        return [json.dumps(runs_on)]  # Groups and unparsed forms are not provably GitHub-hosted.
    return [value for label in runs_on for value in candidates(label, job)]


def action_manifests(action_dir):
    return [path for name in ("action.yml", "action.yaml") if (path := action_dir / name).is_file()]


def _unpinned_job_images(image, job):
    if not isinstance(image, str):
        return [repr(image)]
    if not image:
        return [repr(image)]
    is_expr = "${{" in image
    bad = []
    for candidate in candidates(image, job):
        if is_expr and candidate == "":
            continue
        if not DIGEST.fullmatch(candidate):
            bad.append(repr(candidate))
    return bad


def container_image_violations(where, job):
    """Every job.container and job.services[*].image must pin a sha256 digest."""
    found = []
    if "container" in job and job["container"] is not None:
        container = job["container"]
        image = container.get("image") if isinstance(container, dict) else container
        for bad in _unpinned_job_images(image, job):
            found.append(f"{where}: container image {bad} is not pinned to a sha256 digest")
    for service_name, service in (job.get("services") or {}).items():
        image = service.get("image") if isinstance(service, dict) else service
        for bad in _unpinned_job_images(image, job):
            found.append(f"{where}: service {service_name} image {bad} is not pinned to a sha256 digest")
    return found


def scan_local_action(root, action_ref, seen):
    """Visit a local action directory once, checking both action.yml and action.yaml when present."""
    normalized = action_ref.rstrip("/")
    if normalized in seen:
        return []
    seen.add(normalized)
    found = []
    for action in action_manifests(root / normalized):
        if NAS_CREDENTIALS.search(action.read_text(encoding="utf-8")):
            found.append(f"{normalized}: references TALARIA_*S3* NAS credentials")
        found += unpinned(root, normalized, (load(action).get("runs") or {}).get("steps"), seen)
    return found


def unpinned(root, where, steps, seen):
    """Third-party uses in these steps, and in the local composite actions they call, that are not SHA-pinned."""
    found = []
    for step in steps or []:
        if FLOATING_NPM.search(str(step.get("run", "")).replace("\\\n", " ")):
            found.append(f"{where}: pin npm install and npx packages instead of @latest")
        uses = step.get("uses")
        if not uses:
            continue
        if not PINNED.fullmatch(uses):
            found.append(f"{where}: {uses} is not pinned to a full commit SHA")
        elif uses.startswith("./"):
            found += scan_local_action(root, uses, seen)
    return found


def local_actions(root=ROOT):
    actions_dir = root / ".github/actions"
    if not actions_dir.is_dir():
        return []
    return sorted({manifest.parent for manifest in actions_dir.rglob("action.y*ml")})


def workflows(root=ROOT):
    """Every workflow file; each is checked whatever events trigger it."""
    return sorted(path.name for path in (root / ".github/workflows").glob("*.y*ml"))


def violations(root=ROOT, scope=None):
    workflows_directory = root / ".github/workflows"
    found, pending, seen, actions = [], list(workflows(root) if scope is None else scope), set(), set()
    while pending:
        name = pending.pop(0)
        if name in seen:
            continue
        seen.add(name)
        path = workflows_directory / name
        if not path.is_file():
            found.append(f"{name}: workflow not found")
            continue
        if NAS_CREDENTIALS.search(path.read_text(encoding="utf-8")):
            found.append(f"{name}: references TALARIA_*S3* NAS credentials")
        for job_name, job in (load(path).get("jobs") or {}).items():
            uses = job.get("uses")
            if uses:
                if uses.startswith("./.github/workflows/"):
                    pending.append(uses.removeprefix("./.github/workflows/"))
                else:
                    found.append(f"{name}: job {job_name} calls {uses}, which this check cannot follow")
                continue
            where = f"{name}: job {job_name}"
            found += container_image_violations(where, job)
            found += unpinned(root, where, job.get("steps"), actions)
            for label in runner_labels(job):
                if not HOSTED.fullmatch(label):
                    found.append(f"{name}: job {job_name} can run on {label!r}, which is not a GitHub-hosted runner")
    if scope is None:
        for action_dir in local_actions(root):
            action_ref = f"./{action_dir.relative_to(root).as_posix()}"
            found += scan_local_action(root, action_ref, actions)
    return found


def image_violations(root=ROOT):
    """Release image inputs that can change without a commit: an image without a digest or a piped install."""
    found = []
    for name in IMAGE_SCRIPTS:
        path = root / name
        if not path.is_file():
            found.append(f"{name}: not found")
            continue
        text = re.sub(r"\\\n", " ", path.read_text(encoding="utf-8"))
        found += [f"{name}: pipes a download into a shell: {' '.join(match.group(0).split())}"
                  for match in PIPED_INSTALL.finditer(text)]
        if name in DOCKERFILES:
            found += [f"{name}: {image} is not pinned to a sha256 digest" for image in unpinned_images(text)]
    return found


def unpinned_images(text):
    """Base and `COPY --from` images that are neither an earlier stage nor digest-pinned after global ARG defaults."""
    arguments, stages, found = {}, set(), []
    for line in text.splitlines():
        words = line.split()
        if not words or words[0].startswith("#"):
            continue
        instruction = words[0].upper()
        if instruction == "ARG" and not stages and len(words) > 1 and "=" in words[1]:
            key, _, value = words[1].partition("=")
            arguments[key] = value
        elif instruction == "FROM":
            image = next(word for word in words[1:] if not word.startswith("--"))
            if len(words) > 2 and words[-2].upper() == "AS":
                stages.add(words[-1].lower())
            found.append(VARIABLE.sub(lambda match: arguments.get(match.group(1), match.group(0)), image))
        elif instruction == "COPY":
            found += [VARIABLE.sub(lambda match: arguments.get(match.group(1), match.group(0)), word.split("=", 1)[1])
                      for word in words[1:] if word.startswith("--from=")]
    return [image for image in found if not (DIGEST.fullmatch(image) or image.lower() in stages or image.isdigit())]


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    found = violations() + image_violations()
    for violation in found:
        print(violation, file=sys.stderr)
    if found:
        return 1
    print(f"Hosted runners only, pinned third-party actions, no NAS credentials: all {len(workflows(ROOT))} workflows; "
          f"digest-pinned images and no piped installs: {', '.join(IMAGE_SCRIPTS)}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
