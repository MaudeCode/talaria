#!/usr/bin/env python3
"""Smoke all Compose variants using only test-owned ports, names, and state."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import contextlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import uuid


ROOT = Path(__file__).resolve().parent.parent


def render_compose(variant, env):
    suffix = "" if variant == "single" else f".{variant}"
    return json.loads(subprocess.check_output([
        "docker", "compose", "--env-file", os.devnull, "-f", str(ROOT / "web" / f"docker-compose{suffix}.yml"),
        "config", "--format", "json",
    ], env=env))


def load_image(archive):
    """Use the producer's unique tag, including when only a failed consumer job is rerun."""
    output = subprocess.check_output([
        "bash", "-o", "pipefail", "-c", 'zstd -dc -- "$1" | docker load', "load-image", archive,
    ], text=True)
    tags = re.findall(r"^Loaded image: (?:docker.io/library/)?(talaria-monorepo-smoke:[\w.-]+)$", output, re.MULTILINE)
    if len(tags) != 1:
        raise ValueError(f"Expected one Web smoke image in {archive}, got: {output}")
    return tags[0]


UPGRADE_LAYOUTS = ("two-container", "three-container")


def hosted_runner():
    return os.environ.get("GITHUB_ACTIONS") == "true"


def temporary_directory(prefix, *, keep=False):
    if keep:
        return contextlib.nullcontext(tempfile.mkdtemp(prefix=prefix))
    return tempfile.TemporaryDirectory(prefix=prefix)


def main():
    variants = ("single", "two-container", "three-container", "auto-uid", "explicit-uid", "agent-upgrade")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("variants", nargs="*", choices=variants)
    parser.add_argument("--image-archive", type=Path, help="Load a trusted CI Web image (.tar.zst) instead of building")
    releases = json.loads((ROOT / "web/sidecar/agent_support.json").read_text())["releases"]
    parser.add_argument("--agent-release", choices=[release["releaseTag"] for release in releases],
                        help="Test a supported older Agent image with the current Web image")
    parser.add_argument("--layout", choices=UPGRADE_LAYOUTS,
                        help="Run agent-upgrade for one Compose layout instead of both")
    args = parser.parse_args()
    selected = args.variants or variants
    if args.layout and "agent-upgrade" not in selected:
        parser.error("--layout applies only to agent-upgrade")
    hosted = hosted_runner()
    if "agent-upgrade" in selected:
        remaining = [variant for variant in selected if variant != "agent-upgrade"]
        upgrade_smoke(releases, layout=args.layout, keep_last=hosted and not remaining)
        selected = remaining
        if not selected:
            return
    agent_image = next((release["image"] for release in releases if release["releaseTag"] == args.agent_release), None)
    image = load_image(args.image_archive) if args.image_archive else "talaria-monorepo-smoke:" + uuid.uuid4().hex[:12]
    try:
        if not args.image_archive:
            subprocess.run(["docker", "build", "-t", image, str(ROOT / "web")], check=True)
        subprocess.run(["docker", "run", "--rm", "--entrypoint", "/bin/sh", image, "-c",
                        "test ! -e /apptoo/.venv && test ! -e /apptoo/.codex-tmp && test ! -e /apptoo/packages/frontend/node_modules && test -f /apptoo/packages/server/dist/bin/talaria-web.js"], check=True)
        # Variants own their project, container names, state and ephemeral ports, so they run concurrently.
        with ThreadPoolExecutor(max_workers=len(selected)) as pool:
            for future in [pool.submit(smoke, variant, image, agent_image, keep=hosted) for variant in selected]:
                future.result()
    finally:
        if not hosted:
            subprocess.run(["docker", "image", "rm", image], check=False)


def upgrade_smoke(releases, layout=None, *, keep_last=False):
    """Upgrade legacy source volumes through the shipped Agent service's entrypoint."""
    pin = json.loads((ROOT / "web/sidecar/agent_dependency.json").read_text())
    current_image = pin["services"]["hermes-agent"]["image"]
    current = pin["x-talaria"]
    # Cover both the oldest and immediately previous supported image across the two layouts.
    previous = [release for release in releases if release["sourceRevision"] != current["sourceRevision"]]
    by_layout = dict(zip(UPGRADE_LAYOUTS, (previous[0], previous[-1])))
    if layout is not None:
        if layout not in by_layout:
            raise ValueError(f"Unknown agent-upgrade layout {layout!r}; expected one of {', '.join(UPGRADE_LAYOUTS)}")
        targets = [(layout, by_layout[layout])]
    else:
        targets = list(by_layout.items())
    for index, (variant, old) in enumerate(targets):
        keep = keep_last and index == len(targets) - 1
        with temporary_directory("talaria-agent-upgrade-", keep=keep) as temporary:
            project = "talaria-upgrade-" + uuid.uuid4().hex[:12]
            env = {"PATH": os.environ["PATH"], "HOME": str(Path.home()),
                   "HERMES_WORKSPACE": temporary, "UID": "1000", "GID": "1000"}
            config = render_compose(variant, env)
            agent = config["services"]["hermes-agent"]
            config["services"] = {"hermes-agent": agent}
            config.pop("name", None)
            agent.pop("container_name", None)
            agent.pop("ports", None)
            agent["restart"] = "no"
            for kind in ("volumes", "networks"):
                for resource in config.get(kind, {}).values():
                    resource.pop("name", None)
            configured = Path(temporary) / "compose.json"
            compose = ["docker", "compose", "--env-file", os.devnull, "-p", project, "-f", str(configured)]

            def run_agent(image, command, legacy=False):
                agent["image"] = image
                original = json.loads(json.dumps(agent))
                if legacy:
                    # Reproduce a pre-fix deployment, including Docker's initial volume copy-up.
                    agent.pop("entrypoint", None)
                    agent.pop("healthcheck", None)
                    agent["volumes"] = [mount for mount in agent["volumes"] if mount["type"] == "volume"]
                    for mount in agent["volumes"]:
                        if mount["source"] == "hermes-agent-src":
                            mount["target"] = "/opt/hermes"
                configured.write_text(json.dumps(config))
                try:
                    return subprocess.run([*compose, "run", "--rm", "--no-deps", "-T", "hermes-agent",
                                           "/bin/sh", "-c", command], env=env, text=True,
                                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=180)
                finally:
                    agent.clear()
                    agent.update(original)

            def source(command):
                return subprocess.check_output([
                    "docker", "run", "--rm", "--entrypoint", "/bin/sh", "-v",
                    f"{project}_hermes-agent-src:/fixture", current_image, "-c", "set -eu; " + command,
                ], env=env, text=True, timeout=180).strip()

            try:
                first = run_agent(old["image"], 'printf preserved > "$HERMES_HOME/upgrade-sentinel"; hermes --version', legacy=True)
                assert first.returncode == 0 and f"Hermes Agent v{old['version']}" in first.stdout, first.stdout
                source("touch /fixture/.obsolete-source")
                probe = 'set -e; hermes --version; python3 --version; test "$(cat "$HERMES_HOME/upgrade-sentinel")" = preserved'
                upgraded = run_agent(current_image, probe)
                assert f"Hermes Agent v{current['version']}" in upgraded.stdout, upgraded.stdout
                assert upgraded.returncode == 0, upgraded.stdout
                revision = source("cat /fixture/.talaria-source-revision")
                assert revision == current["sourceRevision"], revision
                stamp = json.loads(source("cat /fixture/install-stamp.json"))
                assert stamp["commit"] == current["sourceRevision"], stamp
                source("test ! -e /fixture/.obsolete-source; touch /fixture/.restart-sentinel")
                restarted = run_agent(current_image, probe)
                assert restarted.returncode == 0, restarted.stdout
                source("test -f /fixture/.restart-sentinel")
                # A missing completion marker represents an interrupted copy and must be repaired.
                source("rm /fixture/.talaria-source-revision")
                repaired = run_agent(current_image, probe)
                assert repaired.returncode == 0, repaired.stdout
                source("test ! -e /fixture/.restart-sentinel")
                assert source("cat /fixture/.talaria-source-revision") == current["sourceRevision"]
                rolled_back = run_agent(old["image"], probe)
                assert rolled_back.returncode == 0 and f"Hermes Agent v{old['version']}" in rolled_back.stdout, rolled_back.stdout
                assert source("cat /fixture/.talaria-source-revision") == old["sourceRevision"]
                print(f"PASS Docker {variant} upgrade {old['releaseTag']} -> {current['releaseTag']}, restart, interrupted copy, rollback and home preservation", flush=True)
            finally:
                if not keep:
                    subprocess.run([*compose, "down", "--volumes", "--remove-orphans"], env=env, check=True)


def check_dashboard(compose, env):
    """The dashboard answers only after a basic-auth login: /api/auth/me is 401 without a session and names the
    basic provider with one."""
    address = subprocess.check_output([*compose, "port", "hermes-dashboard", "9119"], env=env, text=True).strip()
    # The dashboard has no healthcheck, so wait for its public liveness route before probing the gate.
    for attempt in range(60):
        try:
            urllib.request.urlopen(f"http://{address}/api/health", timeout=5).close()
            break
        except (urllib.error.URLError, ConnectionError):
            if attempt == 59:
                raise
            time.sleep(1)
    me = f"http://{address}/api/auth/me"
    try:
        urllib.request.urlopen(me, timeout=10).close()
    except urllib.error.HTTPError as error:
        assert error.code == 401, error.code
    else:
        raise AssertionError("the dashboard answered /api/auth/me without a login")
    login = urllib.request.Request(
        f"http://{address}/auth/password-login", method="POST", headers={"Content-Type": "application/json"},
        data=json.dumps({"provider": "basic", "username": env["HERMES_DASHBOARD_BASIC_AUTH_USERNAME"],
                         "password": env["HERMES_DASHBOARD_BASIC_AUTH_PASSWORD"]}).encode())
    with urllib.request.urlopen(login, timeout=10) as response:
        assert json.load(response)["ok"] is True
        cookie = "; ".join(header.split(";", 1)[0] for header in response.headers.get_all("Set-Cookie") or [])
    assert cookie, "the dashboard login set no session cookie"
    with urllib.request.urlopen(urllib.request.Request(me, headers={"Cookie": cookie}), timeout=10) as response:
        assert json.load(response)["provider"] == "basic"


def check_identity(compose, env, expected_uid):
    """hermeswebui runs as the requested UID with its passwd home intact, and no home entry outside the Agent source
    keeps the build-time UID 1024 after a UID change, including .git trees that the ownership walk prunes."""
    def run(*command):
        return subprocess.check_output([*compose, "exec", "-T", "hermes-webui", *command], env=env, text=True).strip()
    assert run("id", "-u", "hermeswebui") == expected_uid
    assert run("getent", "passwd", "hermeswebui").split(":")[5] == "/home/hermeswebui"
    if expected_uid != "1024":
        stale = run("find", "/home/hermeswebui", "-path", "/home/hermeswebui/.hermes/hermes-agent", "-prune",
                    "-o", "-uid", "1024", "-print", "-quit")
        assert not stale, f"{stale} kept the build-time UID 1024"


def check_guarded_writes(variant, service_name, service, env):
    """Exercise the Agent's real write tool with the resolved service's image, home mount, and environment."""
    settings = service["environment"]
    home_mount = next(mount for mount in service["volumes"] if mount["source"] == "hermes-home")
    home = home_mount["target"]
    assert home == settings["HERMES_HOME"] and not home_mount.get("read_only"), home_mount
    environment = []
    for key in ("HERMES_HOME", "HERMES_WRITE_SAFE_ROOT"):
        if key in settings:
            environment.extend(["--env", f"{key}={settings[key]}"])
    # Mount empty writable state at the service's actual target. Keep /tmp writable so an outside-root
    # rejection proves the guard made the decision, even with the rest of the container read-only.
    subprocess.run([
        "docker", "run", "--rm", "-i", "--network", "none", "--read-only",
        "--user", f"{settings['HERMES_UID']}:{settings['HERMES_GID']}",
        "--tmpfs", f"{home}:mode=1777", "--tmpfs", "/tmp:mode=1777",
        "--env", "PYTHONPATH=/opt/hermes", *environment,
        "--entrypoint", "/opt/hermes/.venv/bin/python", service["image"], "-",
    ], env=env, text=True, check=True, timeout=180, input="""\
import json
import os
from pathlib import Path

# A bare interpreter skips the Agent's bootstrap, so install its moved-module finder as Agent processes do.
from hermes_agent.compat import install

install()
from tools.file_tools import write_file_tool

home = Path(os.environ["HERMES_HOME"])
marker = "talaria-guarded-write-smoke"
allowed = home / "smoke-write.txt"
result = json.loads(write_file_tool(str(allowed), marker))
assert "error" not in result, result
assert allowed.read_text() == marker
for denied in (Path("/tmp/talaria-smoke-outside.txt"), home / ".env"):
    result = json.loads(write_file_tool(str(denied), marker))
    assert result.get("error") and not denied.exists(), (denied, result)
assert os.environ.get("HERMES_WRITE_SAFE_ROOT") == str(home)
""")
    print(f"PASS Docker {variant} {service_name} guarded home write and protected paths", flush=True)


def smoke(variant, image, agent_image=None, *, keep=False):
    with temporary_directory("talaria-docker-", keep=keep) as temporary:
        state = Path(temporary)
        (state / "home").mkdir()
        (state / "workspace").mkdir()
        env = {"PATH": os.environ["PATH"], "HOME": str(Path.home()),
               "HERMES_HOME": str(state / "home"), "HERMES_WORKSPACE": str(state / "workspace"),
               "UID": "1000", "GID": "1000"}
        if variant == "three-container":
            # The Agent refuses to start a dashboard listening on 0.0.0.0 without a login.
            env.update(HERMES_DASHBOARD_BASIC_AUTH_USERNAME="smoke", HERMES_DASHBOARD_BASIC_AUTH_PASSWORD=secrets.token_urlsafe(24))
        project = "talaria-smoke-" + uuid.uuid4().hex[:12]
        if variant == "single":
            # A checkout owned by the build-time UID: the ownership walk prunes .git, so only the old-UID migration
            # that replaces usermod's own home walk can move it to the new UID.
            subprocess.run([
                "docker", "run", "--rm", "--entrypoint", "/bin/sh", "-v", f"{state / 'home'}:/fixture", image, "-c",
                "mkdir -p /fixture/project/.git && echo ref > /fixture/project/.git/HEAD && chown -R 1024:1024 /fixture/project",
            ], env=env, check=True)
        if variant.endswith("-uid"):
            data = state / "data"
            data.mkdir()
            subprocess.run([
                "docker", "run", "--rm", "--entrypoint", "/bin/sh", "-v", f"{data}:/fixture",
                image, "-c", "chown 1001:1001 /fixture && chmod 777 /fixture",
            ], env=env, check=True)
            # Published on 127.0.0.1 only (below), like the shipped Compose files.
            environment = {"TALARIA_WEB_STATE_DIR": "/app/data", "TALARIA_WEB_ALLOW_UNAUTHENTICATED": "1"}
            mounts = [f"{data}:/app/data"]
            if variant == "explicit-uid":
                environment.update(WANTED_UID="1024", WANTED_GID="1024")
                mounts.append(f"{data}:/home/hermeswebui/.hermes")
            config = {"services": {"hermes-webui": {
                "image": image, "environment": environment,
                "ports": [{"target": 8787}],
                "volumes": mounts,
            }}}
        else:
            config = render_compose(variant, env)
        config.pop("name", None)
        for service_name, service in config["services"].items():
            if agent_image and service_name in ("hermes-agent", "hermes-dashboard"):
                service["image"] = agent_image
            service["container_name"] = f"{project}-{service_name}"
            service["restart"] = "no"
            for port in service.get("ports", []):
                port.update(published="0", host_ip="127.0.0.1")
        web = config["services"]["hermes-webui"]
        web["image"] = image
        web.setdefault("environment", {}).update(TIRITH_ENABLED="0", HERMES_STATE_DB_GUARD_BYPASS="1")
        web.setdefault("healthcheck", {})["start_period"] = "600s"
        web.pop("build", None)
        for kind in ("volumes", "networks"):
            for resource in config.get(kind, {}).values():
                resource.pop("name", None)
        configured = state / "compose.json"
        configured.write_text(json.dumps(config))
        compose = ["docker", "compose", "--env-file", os.devnull, "-p", project, "-f", str(configured)]
        try:
            for service_name in ("hermes-agent", "hermes-dashboard"):
                if service_name in config["services"]:
                    check_guarded_writes(variant, service_name, config["services"][service_name], env)
            # A cold Agent install downloads its full dependency set before Web can become healthy.
            subprocess.run([*compose, "up", "-d", "--wait", "--wait-timeout", "600"], env=env, check=True)
            address = subprocess.check_output([*compose, "port", "hermes-webui", "8787"], env=env, text=True).strip()
            with urllib.request.urlopen(f"http://{address}/health", timeout=10) as response:
                assert json.load(response)["status"] == "ok"
            if variant in ("two-container", "three-container"):
                # The shared Agent source volume omits the runtime tool store, venvs, uv-cache, git and playwright
                # while keeping tools/facts.json; the staged copy drops tools/facts.json as well (TAL-3649).
                subprocess.run([*compose, "exec", "-T", "--user", "hermeswebui", "hermes-webui",
                                "python3", "-"], input="""\
import json
from pathlib import Path

volume = Path("/home/hermeswebui/.hermes/hermes-agent")
staged = Path("/app/hermes-agent-src")
facts = volume / "tools/facts.json"
assert facts.is_file(), "shared volume must keep tools/facts.json"
assert not (staged / "tools/facts.json").exists(), "staged copy must omit tools/facts.json"
store_entries = [
    f"tools/{pkg['entry']}"
    for pkg in json.loads(facts.read_text())["packages"].values()
    if "entry" in pkg
]
shared_forbidden = [".venv", "venv", "uv-cache", ".git", ".playwright", "tools/.install.lock", *store_entries]
# /app/hermes-agent-src/venv is the sidecar venv that docker_init.bash creates after staging.
staged_forbidden = [".venv", "uv-cache", ".git", ".playwright", "tools/.install.lock", "tools/facts.json", *store_entries]
for root, forbidden in ((volume, shared_forbidden), (staged, staged_forbidden)):
    present = [rel for rel in forbidden if (root / rel).exists()]
    assert not present, f"{root} unexpectedly holds excluded entries: {present}"
""", text=True, env=env, check=True, timeout=60)
                # The pinned Agent's venv carries every non-opt-in extra; lazy installs are off, so one missing
                # here could never load (TAL-3267). An Agent older than v1.0.7 keeps the [all] install.
                extras = "" if agent_image else "; import anthropic, firecrawl, edge_tts, fal_client"
                subprocess.run([*compose, "exec", "-T", "--user", "hermeswebui", "hermes-webui",
                                "/app/hermes-agent-src/venv/bin/python", "-c",
                                "from run_agent import AIAgent" + extras], env=env, check=True, timeout=60)
                subprocess.run([*compose, "exec", "-T", "--user", "hermeswebui", "hermes-webui",
                                "/app/hermes-agent-src/venv/bin/python", "-"],
                               input=(ROOT / "web/scripts/lib/docker_chat_smoke.py").read_text(),
                               text=True, env=env, check=True, timeout=180)
            if variant == "three-container":
                check_dashboard(compose, env)
            # Compose variants change the build-time UID 1024 to 1000 (two- and three-container beside a read-only
            # Agent source mount), auto-uid to 1001, and explicit-uid keeps 1024. A restart re-runs the entrypoint
            # with the identity already aligned.
            expected = {"auto-uid": "1001", "explicit-uid": "1024"}.get(variant, "1000")
            check_identity(compose, env, expected)
            subprocess.run([*compose, "restart", "hermes-webui"], env=env, check=True)
            subprocess.run([*compose, "up", "-d", "--wait", "--wait-timeout", "300"], env=env, check=True)
            check_identity(compose, env, expected)
            print(f"PASS Docker {variant} health, identity and restart", flush=True)
        finally:
            subprocess.run([*compose, "logs", "--no-color", "--tail=60"], env=env, check=False)
            if not keep:
                try:
                    subprocess.run([*compose, "down", "--volumes", "--remove-orphans"], env=env, check=True)
                finally:
                    # The containers write bind-mounted state as their own UIDs (1000, 1001, 1024), which the
                    # invoking user cannot delete unless it happens to share one; hand the tree back through the
                    # image so the temporary directory's own cleanup, which stays strict, can remove it.
                    subprocess.run(["docker", "run", "--rm", "--entrypoint", "/bin/sh", "-v", f"{state}:/state", image,
                                    "-c", f"chown -R {os.getuid()}:{os.getgid()} /state && chmod -R u+rwX /state"],
                                   env=env, check=False)


if __name__ == "__main__":
    main()
