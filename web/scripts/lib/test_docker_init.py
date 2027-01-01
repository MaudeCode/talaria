"""Root-phase ownership alignment in docker_init.bash, run from the shipped script against disposable state.

The entrypoint's helpers and guards are extracted verbatim; only the hardcoded home is mapped into a temporary
directory. PATH stubs stand in for chown, find, id, getent, groupmod and usermod, so every error class is forced
deterministically and usermod never runs on the host.
"""

import json
import os
from pathlib import Path
import re
import shutil
import socketserver
import ssl
import subprocess
import sys
import tempfile
import textwrap
import threading
import unittest

SCRIPT = Path(__file__).resolve().parents[2] / "docker_init.bash"
HOME = "/home/hermeswebui"
ENOENT = "No such file or directory"

# Each stub appends one JSON line per call to $STUB_LOG, then follows its $STUB_* instructions. The real tool
# keeps the bare argv[0] the entrypoint uses, because GNU tools prefix their diagnostics with it.
STUB = textwrap.dedent("""\
    #!/usr/bin/env python3
    import json, os, shutil, sys
    name, args = os.path.basename(sys.argv[0]), sys.argv[1:]
    with open(os.environ["STUB_LOG"], "a") as log:
        log.write(json.dumps([name, *args]) + "\\n")
    real = os.environ.get("STUB_REAL_" + name.upper())
    if name == "chown":
        target = os.environ.get("STUB_TARGET")
        if target in args:
            mode = os.environ.get("STUB_CHOWN", "")
            if mode == "vanish":
                if os.path.lexists(target):
                    shutil.rmtree(target) if os.path.isdir(target) and not os.path.islink(target) else os.remove(target)
            elif mode == "silent":
                sys.exit(1)
            elif mode:
                sys.stderr.write(mode.replace("{}", target) + "\\n")
                sys.exit(1)
        if os.environ.get("STUB_CHOWN_DRY"):
            sys.exit(0)
    if name == "find":
        code = os.spawnv(os.P_WAIT, real, [name, *args])
        extra = os.environ.get("STUB_FIND_STDERR")
        if extra:
            sys.stderr.write(extra + "\\n")
            sys.exit(1)
        sys.exit(code)
    if name in ("groupmod", "usermod"):
        if any(" ".join(args).startswith(prefix) for prefix in os.environ.get("STUB_FAIL", "").split("|") if prefix):
            sys.stderr.write(name + ": synthetic failure\\n")
            sys.exit(1)
        sys.exit(0)
    if name == "id":
        print(os.environ["STUB_ID_" + args[0][1:].upper()])
        sys.exit(0)
    if name == "getent":
        print("hermeswebui:x:1024:1024::" + os.environ["STUB_PASSWD_HOME"] + ":/bin/bash")
        sys.exit(0)
    os.execv(real, [name, *args])
""")


def entrypoint_code():
    """Every function and top-level helper string from the shipped script."""
    text = SCRIPT.read_text()
    parts = re.findall(r"^[A-Za-z_]\w*\(\) \{\n.*?^\}\n", text, re.M | re.S)
    parts += re.findall(r"^_\w+='\n.*?^'\n", text, re.M | re.S)
    return "\n".join(parts)


def startup_guard(name):
    """The entrypoint's own call of `name`, including its fatal error branch."""
    match = re.search(rf"^\s*{name} .*\|\| error_exit .*$", SCRIPT.read_text(), re.M)
    assert match, f"docker_init.bash has no guarded {name} call"
    return match.group(0).strip()


class HomeFixture(unittest.TestCase):
    """A home shared with a running Agent: state, a git checkout, an Agent source tree and symlinks."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="talaria-docker-init-")
        root = Path(self.temporary.name)
        self.home = root / "home"
        self.outside = root / "outside"
        stubs = root / "stubs"
        self.log = root / "calls.jsonl"
        for path in (self.home, self.outside, stubs):
            path.mkdir()
        self.env = {"PATH": f"{stubs}:{os.environ['PATH']}", "STUB_LOG": str(self.log), "LC_ALL": "C",
                    "WANTED_UID": str(os.getuid()), "WANTED_GID": str(os.getgid())}
        for name in ("chown", "find", "id", "getent", "groupmod", "usermod"):
            (stubs / name).write_text(STUB)
            (stubs / name).chmod(0o755)
            if real := shutil.which(name):
                self.env["STUB_REAL_" + name.upper()] = real
        for relative in (".hermes/state.db", ".hermes/sessions/a.json", ".hermes/churn/atomic.tmp",
                         ".hermes/churn/keep.json", "project/.git/HEAD", "project/.git/objects/pack/p.pack",
                         "project/src/main.py", ".hermes/hermes-agent/README.md", ".hermes/hermes-agent/.git/HEAD"):
            path = self.home / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("fixture")
        (self.outside / "secret").write_text("outside")
        (self.home / "link-to-outside").symlink_to(self.outside)
        (self.home / "dangling").symlink_to(self.outside / "missing")

    def tearDown(self):
        if self.home.exists():
            for path in [self.home, *self.home.rglob("*")]:
                if path.is_dir() and not path.is_symlink():
                    path.chmod(0o755)
        self.temporary.cleanup()

    def run_entrypoint(self, command, **env):
        script = (entrypoint_code() + "\n" + command + "\necho STARTUP-CONTINUES\n").replace(HOME, str(self.home))
        self.log.write_text("")
        result = subprocess.run(["bash", "-c", script], env={**self.env, **env}, text=True, capture_output=True)
        calls = [json.loads(line) for line in self.log.read_text().splitlines()]
        return result, calls

    def chowned(self, calls, owner):
        """Paths passed to chown with `owner`, excluding the per-entry retries of a failed batch."""
        return {Path(path) for call in calls if call[:3] == ["chown", "-h", owner] for path in call[3:]}

    def assertStarts(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("STARTUP-CONTINUES", result.stdout)

    def assertFails(self, result, message):
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("STARTUP-CONTINUES", result.stdout)
        self.assertIn(message, result.stdout + result.stderr)

    def eligible(self):
        """Home entries the main walk must own: everything except .git trees and the Agent source."""
        skipped = (self.home / ".hermes/hermes-agent",)
        return {self.home} | {path for path in self.home.rglob("*")
                              if ".git" not in path.relative_to(self.home).parts
                              and not any(path == s or s in path.parents for s in skipped)}



class OwnershipWalk(HomeFixture):
    def test_child_removed_between_find_and_chown_does_not_stop_startup(self):
        vanished = self.home / ".hermes/churn/atomic.tmp"
        result, calls = self.run_entrypoint(startup_guard("chown_home_hermeswebui"),
                                            STUB_CHOWN="vanish", STUB_TARGET=str(vanished))
        self.assertStarts(result)
        self.assertFalse(vanished.exists())
        owner = f"{os.getuid()}:{os.getgid()}"
        surviving = self.eligible()
        self.assertTrue(surviving <= self.chowned(calls, owner), surviving - self.chowned(calls, owner))
        # Every surviving entry was chowned by a successful call: the retry covers the batch the vanished entry broke.
        failed_batch = next(call for call in calls if call[0] == "chown" and str(vanished) in call)
        for path in failed_batch[3:]:
            if path != str(vanished):
                self.assertIn(["chown", "-h", owner, path], calls)

    def test_main_walk_prunes_git_agent_source_and_never_follows_symlinks(self):
        result, calls = self.run_entrypoint(startup_guard("chown_home_hermeswebui"))
        self.assertStarts(result)
        walked = self.chowned(calls, f"{os.getuid()}:{os.getgid()}")
        self.assertEqual(walked, self.eligible())
        self.assertIn(self.home / "link-to-outside", walked)
        self.assertIn(self.home / "dangling", walked)
        self.assertFalse(any(self.outside in path.parents for path in walked))

    def test_directory_removed_before_find_opens_it_does_not_stop_startup(self):
        gone = self.home / ".hermes/churn"
        shutil.rmtree(gone)
        result, _ = self.run_entrypoint(startup_guard("chown_home_hermeswebui"),
                                        STUB_FIND_STDERR=f"find: '{gone}': {ENOENT}")
        self.assertStarts(result)

    def test_real_failures_still_stop_startup(self):
        target = str(self.home / ".hermes/state.db")
        guard = startup_guard("chown_home_hermeswebui")
        cases = {
            "EPERM": dict(STUB_CHOWN="chown: changing ownership of '{}': Operation not permitted"),
            "EACCES": dict(STUB_CHOWN="chown: cannot access '{}': Permission denied"),
            "EROFS": dict(STUB_CHOWN="chown: changing ownership of '{}': Read-only file system"),
            "EIO": dict(STUB_CHOWN="chown: changing ownership of '{}': Input/output error"),
            "ENOTDIR": dict(STUB_CHOWN="chown: cannot access '{}': Not a directory"),
            "unreadable chown diagnostic": dict(STUB_CHOWN="silent"),
            "ENOENT beside another diagnostic": dict(STUB_CHOWN="chown: warning\nchown: cannot access '{}': " + ENOENT),
            "find EIO": dict(STUB_FIND_STDERR=f"find: '{target}': Input/output error"),
            "find ENOENT outside the home": dict(STUB_FIND_STDERR=f"find: '/elsewhere/x': {ENOENT}"),
            "vanished root": dict(STUB_FIND_STDERR=f"find: '{self.home}': {ENOENT}"),
        }
        for name, env in cases.items():
            with self.subTest(name):
                result, _ = self.run_entrypoint(guard, STUB_TARGET=target, **env)
                self.assertFails(result, f"Failed to set owner of {self.home}")
        with self.subTest("root vanished before chown"):
            result, _ = self.run_entrypoint(guard, STUB_CHOWN="vanish", STUB_TARGET=str(self.home))
            self.assertFails(result, f"Failed to set owner of {self.home}")
        with self.subTest("missing root"):
            shutil.rmtree(self.home, ignore_errors=True)
            result, _ = self.run_entrypoint(guard)
            self.assertFails(result, f"Failed to set owner of {self.home}")

    @unittest.skipIf(os.geteuid() == 0, "root bypasses directory permissions")
    def test_unreadable_directory_still_stops_startup(self):
        locked = self.home / ".hermes/sessions"
        locked.chmod(0)
        result, _ = self.run_entrypoint(startup_guard("chown_home_hermeswebui"))
        self.assertFails(result, f"Failed to set owner of {self.home}")


@unittest.skipIf(os.geteuid() == 0, "root bypasses the read-only Agent source permission")
class IdentityChange(HomeFixture):
    """usermod's own home walk is skipped; the entrypoint restores the home and migrates old-UID files itself."""

    def align(self, old_uid="1024", fail="", readonly_root="false", **env):
        stubbed = dict(STUB_CHOWN_DRY="1", STUB_ID_U=old_uid, STUB_ID_G="1024", STUB_FAIL=fail,
                       STUB_PASSWD_HOME="/srv/configured-home", WANTED_UID="2000", WANTED_GID="3000")
        return self.run_entrypoint(f"align_hermeswebui_identity {readonly_root}", **{**stubbed, **env})

    def accounts(self, calls):
        return [call for call in calls if call[0] in ("groupmod", "usermod")]

    def test_uid_change_skips_usermod_walk_restores_home_and_migrates_pruned_trees(self):
        (self.home / ".hermes/hermes-agent").chmod(0o755)
        result, calls = self.align(old_uid=str(os.getuid()))
        self.assertStarts(result)
        accounts = self.accounts(calls)
        self.assertEqual(accounts[0], ["groupmod", "-o", "-g", "3000", "hermeswebui"])
        self.assertEqual(accounts[1][:4], ["usermod", "-o", "-u", "2000"])
        self.assertEqual(accounts[1][4], "-d")
        self.assertFalse(os.path.lexists(accounts[1][5]), "usermod -u must not see an existing home to walk")
        self.assertEqual(accounts[2], ["usermod", "-d", "/srv/configured-home", "hermeswebui"])
        self.assertEqual(len(accounts), 3)
        self.assertEqual(self.chowned(calls, "2000:3000"), self.eligible())
        migrated = self.chowned(calls, "2000")
        for path in ("project/.git/HEAD", "project/.git/objects/pack/p.pack", ".hermes/hermes-agent/README.md",
                     ".hermes/hermes-agent/.git/HEAD", "link-to-outside"):
            self.assertIn(self.home / path, migrated)
        self.assertFalse(any(self.outside in path.parents for path in migrated))
        self.assertTrue(all(call[:2] == ["find", str(self.home)] for call in calls if call[0] == "find"))
        uid_walk = next(call for call in calls if call[0] == "find" and "-uid" in call)
        self.assertEqual(uid_walk[uid_walk.index("-uid") + 1], str(os.getuid()))

    def test_read_only_agent_source_is_not_migrated(self):
        agent = self.home / ".hermes/hermes-agent"
        agent.chmod(0o555)
        result, calls = self.align(old_uid=str(os.getuid()))
        self.assertStarts(result)
        migrated = self.chowned(calls, "2000")
        self.assertIn(self.home / "project/.git/HEAD", migrated)
        self.assertFalse(any(path == agent or agent in path.parents for path in migrated))

    def test_unchanged_uid_skips_usermod_and_migration(self):
        result, calls = self.align(old_uid="2000")
        self.assertStarts(result)
        self.assertEqual(self.accounts(calls), [["groupmod", "-o", "-g", "3000", "hermeswebui"]])
        self.assertEqual(self.chowned(calls, "2000:3000"), self.eligible())
        self.assertEqual(self.chowned(calls, "2000"), set())

    def test_failed_uid_change_still_restores_home(self):
        result, calls = self.align(fail="-o -u")
        self.assertFails(result, "Failed to set UID of hermeswebui user")
        self.assertEqual(self.accounts(calls)[-1], ["usermod", "-d", "/srv/configured-home", "hermeswebui"])
        self.assertFalse(any(call[0] == "chown" for call in calls))

    def test_failed_home_restore_and_group_change_stop_startup(self):
        result, _ = self.align(fail="-d /srv/configured-home")
        self.assertFails(result, "Failed to restore home directory of hermeswebui user")
        result, calls = self.align(fail="-o -g")
        self.assertFails(result, "Failed to set GID of hermeswebui user")
        self.assertEqual(len(self.accounts(calls)), 1)

    def test_read_only_root_keeps_matching_identity_and_rejects_a_change(self):
        result, calls = self.align(old_uid="2000", readonly_root="true", STUB_ID_G="3000")
        self.assertStarts(result)
        self.assertEqual(self.accounts(calls), [])
        result, calls = self.align(readonly_root="true")
        self.assertFails(result, "read-only root fs")
        self.assertEqual(self.accounts(calls), [])

    def test_migration_failure_stops_startup(self):
        target = str(self.home / "project/.git/HEAD")
        result, _ = self.align(old_uid=str(os.getuid()), STUB_TARGET=target,
                               STUB_CHOWN="chown: changing ownership of '{}': Read-only file system")
        self.assertFails(result, "Failed to")


class MissingUv(unittest.TestCase):
    """The image ships uv; the entrypoint never downloads a replacement at runtime (TAL-2215)."""

    def test_missing_uv_stops_startup_without_downloading(self):
        block = re.search(r"^if command -v uv .*?^fi\n", SCRIPT.read_text(), re.M | re.S)
        self.assertIsNotNone(block, "docker_init.bash no longer checks for uv")
        with tempfile.TemporaryDirectory(prefix="talaria-docker-init-uv-") as temporary:
            bin_dir, marker = Path(temporary) / "bin", Path(temporary) / "downloaded"
            bin_dir.mkdir()
            for name in ("curl", "sh"):
                (bin_dir / name).write_text(f"#!{shutil.which('bash')}\necho {name} >> {marker}\n")
                (bin_dir / name).chmod(0o755)
            script = f"{entrypoint_code()}\n{block.group(0)}echo STARTUP-CONTINUES\n"
            result = subprocess.run([shutil.which("bash"), "-c", script], env={"PATH": str(bin_dir)},
                                    text=True, capture_output=True)
            self.assertFalse(marker.exists(), marker.read_text() if marker.exists() else "")
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0, output)
        self.assertNotIn("STARTUP-CONTINUES", result.stdout)
        self.assertIn("uv is missing from this image, so the image is damaged. Pull the image again.", output)


class AgentExtras(unittest.TestCase):
    """The Agent venv's extras: every one but the opt-in ones from v1.0.7's lock, else [all] (TAL-3267)."""

    def install(self, help_text):
        block = re.search(r"^\s*if grep -qF -- 'for --all-extras' .*?^\s*fi$", SCRIPT.read_text(), re.M | re.S)
        self.assertIsNotNone(block, "docker_init.bash no longer chooses the Agent venv's extras")
        with tempfile.TemporaryDirectory(prefix="talaria-docker-init-extras-") as temporary:
            root = Path(temporary)
            (root / "agent/pm").mkdir(parents=True)
            (root / "agent/pm/build_env.py").write_text(f'parser.add_argument("--record-selection", help="{help_text}")\n')
            (root / "agent/pyproject.toml").write_text('[tool.hermes]\nopt-in-extras = ["kittentts", "rl"]\n')
            (root / "bin").mkdir()
            (root / "bin/uv").write_text(f'#!/bin/sh\necho "$PWD $UV_PROJECT_ENVIRONMENT uv $*" >> "{root}/calls"\n')
            (root / "bin/uv").chmod(0o755)
            script = f"{entrypoint_code()}\n_stage_src={root / 'agent'}\n_agent_python=3.14\n{block.group(0)}\n"
            result = subprocess.run(["bash", "-c", script], env={"PATH": f"{root / 'bin'}:{os.environ['PATH']}"},
                                    text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            return (root / "calls").read_text().replace(str(root), "ROOT").splitlines()

    def test_agent_builder_with_all_extras_selection_gets_every_extra_but_opt_in(self):
        self.assertEqual(self.install("every non-opt-in extra for --all-extras"), [
            "ROOT/agent ROOT/agent/venv uv sync --frozen --all-packages --all-extras --no-extra kittentts"
            " --no-extra rl --python 3.14 --no-python-downloads",
        ])

    def test_older_agent_keeps_the_all_extra(self):
        calls = self.install("record the --extra list")
        self.assertEqual(calls[0], "ROOT/agent  uv venv venv --python 3.14 --no-python-downloads")
        self.assertRegex(calls[1], r" uv pip install .* -e ROOT/agent\[all\]$")


class SpoofedPyPI(socketserver.ThreadingTCPServer):
    """An HTTPS proxy that answers every CONNECT as pypi.org with a certificate from a test-owned CA."""

    daemon_threads = True

    def __init__(self, certs):
        self.tls = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        self.tls.load_cert_chain(certs / "leaf.pem", certs / "leaf.key")
        self.tunnels, self.requests = [], []
        super().__init__(("127.0.0.1", 0), SpoofedPyPIHandler)


class SpoofedPyPIHandler(socketserver.StreamRequestHandler):
    def handle(self):
        self.server.tunnels.append(self.rfile.readline().decode().split()[1])
        while self.rfile.readline() not in (b"\r\n", b"\n", b""):
            pass
        self.wfile.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
        try:
            with self.server.tls.wrap_socket(self.connection, server_side=True) as tunnel:
                self.server.requests.append(tunnel.makefile("rb").readline().decode().strip())
                tunnel.sendall(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        except (ssl.SSLError, OSError):
            pass  # The client refused the certificate: nothing was requested.


class PackageInstall(unittest.TestCase):
    """The shipped Agent dependency install, run through a spoofed PyPI on the network path."""

    def setUp(self):
        self.assertIsNotNone(shutil.which("uv"), "uv runs the shipped install; CI installs it")
        self.assertIsNotNone(shutil.which("openssl"), "openssl issues the spoofed certificate")
        temporary = tempfile.TemporaryDirectory(prefix="talaria-docker-init-tls-")
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.root, self.certs, self.source = root, root / "certs", root / "agent"
        self.certs.mkdir()
        self.source.mkdir()
        self.issue_certificates()
        (self.source / "pyproject.toml").write_text(textwrap.dedent("""\
            [project]
            name = "agent-probe"
            version = "0"
            [project.optional-dependencies]
            all = ["talaria-tls-probe"]
            [build-system]
            requires = ["hatchling"]
            build-backend = "hatchling.build"
            """))
        self.env = {"PATH": os.environ["PATH"], "HOME": str(root), "UV_CACHE_DIR": str(root / "cache"),
                    "UV_NO_CONFIG": "1", "UV_PYTHON_DOWNLOADS": "never", "UV_HTTP_TIMEOUT": "10",
                    "UV_HTTP_RETRIES": "0", "LC_ALL": "C"}
        subprocess.run(["uv", "venv", str(self.source / "venv"), "--python", sys.executable],
                       env=self.env, check=True, capture_output=True)
        self.proxy = SpoofedPyPI(self.certs)
        threading.Thread(target=self.proxy.serve_forever, daemon=True).start()
        self.addCleanup(self.proxy.server_close)
        self.addCleanup(self.proxy.shutdown)

    def issue_certificates(self):
        def openssl(*args):
            subprocess.run(["openssl", *args], cwd=self.certs, check=True, capture_output=True)
        openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=Talaria test CA",
                "-keyout", "ca.key", "-out", "ca.pem")
        openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=pypi.org", "-keyout", "leaf.key", "-out", "leaf.csr")
        (self.certs / "leaf.ext").write_text("basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\n"
                                             "extendedKeyUsage=serverAuth\nsubjectAltName=DNS:pypi.org\n")
        openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
                "-days", "2", "-extfile", "leaf.ext", "-out", "leaf.pem")

    def install(self, **env):
        """Run the entrypoint's own install command, fatal branch included, with PyPI traffic sent to the spoof."""
        command = re.search(r"^\s*uv pip install .*\\\n\s*\|\| error_exit .*$", SCRIPT.read_text(), re.M)
        self.assertIsNotNone(command, "docker_init.bash no longer installs the Agent's dependencies with uv")
        script = f"{entrypoint_code()}\n_stage_src={self.source}\n{command.group(0).strip()}\necho INSTALL-CONTINUES\n"
        proxy = f"http://127.0.0.1:{self.proxy.server_address[1]}"
        return subprocess.run(["bash", "-c", script], env={**self.env, "HTTPS_PROXY": proxy, "https_proxy": proxy, **env},
                              text=True, capture_output=True, timeout=120)

    def test_spoofed_pypi_certificate_stops_the_install(self):
        result = self.install()
        output = result.stdout + result.stderr
        self.assertIn("pypi.org:443", self.proxy.tunnels, output)
        self.assertEqual(self.proxy.requests, [], output)
        self.assertIn("Failed to install hermes-agent's requirements", output)
        self.assertNotIn("INSTALL-CONTINUES", result.stdout)

    def test_proxy_ca_in_ssl_cert_file_is_trusted(self):
        result = self.install(SSL_CERT_FILE=str(self.certs / "ca.pem"))
        self.assertTrue(any(request.startswith("GET /simple/") for request in self.proxy.requests),
                        result.stdout + result.stderr)


AGENT_ENTRYPOINT = Path(__file__).resolve().parents[2] / "docker_agent_entrypoint.bash"


class AgentSourceCopy(unittest.TestCase):
    """Both container entrypoints copy the same filtered Agent source tree and preserve modes (TAL-3649)."""

    REVISION = "4" * 40

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="talaria-agent-source-copy-")
        self.root = Path(self.temporary.name)
        self.source = self.root / "opt-hermes"
        self.shared = self.root / "shared-src"
        self.stage = self.root / "stage-src"
        self.ready = self.root / "ready"
        self.stubs = self.root / "stubs"
        for directory in (self.source, self.shared, self.stubs):
            directory.mkdir()
        self.build_agent_tree(self.source)
        self.build_stubs()

    def tearDown(self):
        for root in (self.source, self.shared, self.stage):
            if root.exists():
                for path in [root, *root.rglob("*")]:
                    if path.is_symlink():
                        continue
                    try:
                        path.chmod(0o755 if path.is_dir() else 0o644)
                    except OSError:
                        pass
        self.temporary.cleanup()

    def build_agent_tree(self, target):
        files = {
            "pyproject.toml": "[project]\nname = 'hermes-agent'\n",
            "install-stamp.json": json.dumps({"commit": self.REVISION}),
            ".install_method": "docker\n",
            "hermes": "#!/bin/sh\necho hermes\n",
            "agent/run.py": "print('ok')\n",
            "agent/secret.cfg": "mode-640\n",
            "tools/__init__.py": "",
            "tools/file_tools.py": "# kept\n",
            "tools/facts.json": json.dumps({
                "schema": 1,
                "packages": {
                    "chromium": {"entry": "chromium-1254"},
                    "node": {"entry": "node-26.15.1-linux-x64"},
                    "venv": {"extras": ["all"]},
                },
            }),
            "tools/chromium-1254/chrome": "large-browser-binary",
            "tools/node-26.15.1-linux-x64/bin/node": "large-node-binary",
            "tools/.install.lock": "",
            ".venv/bin/python": "venv-python",
            "venv/bin/python": "legacy-venv-python",
            "uv-cache/archive-v0/wheel.whl": "cached-wheel",
            ".git/HEAD": "ref: refs/heads/main\n",
            ".playwright/browser": "playwright-data",
            "build/output.o": "build-artifact",
            "dist/pkg.whl": "dist-artifact",
            "hermes_agent.egg-info/PKG-INFO": "egg-info",
            "agent/nested.egg-info/PKG-INFO": "nested-egg-info",
            "__pycache__/top.pyc": "pyc",
            "agent/__pycache__/run.cpython-314.pyc": "nested-pyc",
            "docker/entrypoint-dispatch.sh": "#!/bin/sh\necho DISPATCHED:$*\n",
        }
        for relative, content in files.items():
            path = target / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        (target / "empty-dir").mkdir()
        (target / "hermes").chmod(0o755)
        (target / "docker/entrypoint-dispatch.sh").chmod(0o755)
        (target / "agent/secret.cfg").chmod(0o640)
        (target / "agent/link.py").symlink_to("run.py")

    def build_stubs(self):
        for name, body in (
            ("mountpoint", "#!/bin/sh\nexit 0\n"),
            ("flock", "#!/bin/sh\nexit 0\n"),
        ):
            stub = self.stubs / name
            stub.write_text(body)
            stub.chmod(0o755)

    def clean_env(self, *, with_rsync=True):
        if with_rsync:
            path = f"{self.stubs}:{os.environ['PATH']}"
        else:
            no_rsync = self.root / "no-rsync-bin"
            no_rsync.mkdir(exist_ok=True)
            for tool in ("bash", "cat", "chmod", "cp", "dirname", "find", "id", "mkdir", "mv", "python3", "rm", "tar", "touch"):
                real = shutil.which(tool)
                if real and not (no_rsync / tool).exists():
                    (no_rsync / tool).symlink_to(real)
            path = f"{self.stubs}:{no_rsync}"
        return {"PATH": path, "LC_ALL": "C", "HOME": str(self.root)}

    def run_agent_entrypoint(self, *, with_rsync=False):
        text = (
            AGENT_ENTRYPOINT.read_text()
            .replace("/opt/hermes", str(self.source))
            .replace("/var/lib/talaria/hermes-agent-src", str(self.shared))
            .replace("/tmp/talaria-agent-source-ready", str(self.ready))
        )
        script = self.root / "docker_agent_entrypoint.bash"
        script.write_text(text)
        return subprocess.run(
            ["bash", str(script), "gateway", "run"],
            env=self.clean_env(with_rsync=with_rsync),
            text=True,
            capture_output=True,
        )

    def run_web_staging(self, source, stage, *, with_rsync=True):
        text = SCRIPT.read_text()
        match = re.search(
            r"^\s*# Agents since v0\.21\.6.*?chmod -R u\+w \"\$_stage_src\"[^\n]*\n\s*\|\| error_exit [^\n]*",
            text,
            re.M | re.S,
        )
        self.assertIsNotNone(match, "docker_init.bash staging block not found")
        block = match.group(0).replace("/apptoo/", f"{SCRIPT.parent}/")
        snippet = (
            f"{entrypoint_code()}\n"
            f"_agent_src={source}\n"
            f"_stage_src={stage}\n"
            f"{block}\n"
            "echo STAGED-OK\n"
        )
        return subprocess.run(
            ["bash", "-e", "-c", snippet],
            env=self.clean_env(with_rsync=with_rsync),
            text=True,
            capture_output=True,
        )

    def snapshot_tree(self, root, *, ignore=()):
        entries = {}
        for path in sorted(root.rglob("*")):
            rel = str(path.relative_to(root))
            if rel in ignore:
                continue
            if path.is_symlink():
                entries[rel] = ("symlink", os.readlink(path))
            elif path.is_dir():
                entries[rel] = ("dir", path.stat().st_mode & 0o7777)
            else:
                entries[rel] = ("file", path.stat().st_mode & 0o7777, path.read_bytes())
        return entries

    def test_entrypoint_and_web_staging_copy_the_same_filtered_set_and_preserve_modes(self):
        result = self.run_agent_entrypoint(with_rsync=False)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("DISPATCHED:gateway run", result.stdout)
        self.assertTrue(self.ready.is_file())
        self.assertEqual((self.shared / ".talaria-source-revision").read_text().strip(), self.REVISION)

        volume_entries = self.snapshot_tree(
            self.shared,
            ignore=(".talaria-source-revision", ".talaria-source.lock"),
        )
        # Volume keeps tools/facts.json and all real source, and omits store entries, caches, venvs and vcs.
        self.assertIn("tools/facts.json", volume_entries)
        self.assertIn("pyproject.toml", volume_entries)
        self.assertIn("tools/file_tools.py", volume_entries)
        self.assertIn("empty-dir", volume_entries)
        for forbidden in (
            "tools/chromium-1254",
            "tools/chromium-1254/chrome",
            "tools/node-26.15.1-linux-x64",
            "tools/.install.lock",
            ".venv",
            "venv",
            "uv-cache",
            ".git",
            ".playwright",
            "build",
            "dist",
            "hermes_agent.egg-info",
            "agent/nested.egg-info",
            "__pycache__",
            "agent/__pycache__",
        ):
            self.assertNotIn(forbidden, volume_entries, f"volume unexpectedly contains {forbidden}")

        # Modes and symlinks in the volume match cp -a from the source tree.
        self.assertEqual(volume_entries["hermes"][1], 0o755)
        self.assertEqual(volume_entries["agent/secret.cfg"][1], 0o640)
        self.assertEqual(volume_entries["agent/link.py"], ("symlink", "run.py"))

        # Staging from the original full tree (simulating an old volume) with both rsync and tar
        # copies the exact same set as the entrypoint, minus tools/facts.json.
        expected_staged_paths = set(volume_entries) - {"tools/facts.json"}
        for with_rsync in (True, False):
            if with_rsync and not shutil.which("rsync"):
                continue
            with self.subTest(transport="rsync" if with_rsync else "tar"):
                stage = self.root / f"stage-{'rsync' if with_rsync else 'tar'}"
                staged = self.run_web_staging(self.source, stage, with_rsync=with_rsync)
                self.assertEqual(staged.returncode, 0, staged.stdout + staged.stderr)
                self.assertIn("STAGED-OK", staged.stdout)
                staged_entries = self.snapshot_tree(stage)
                self.assertNotIn("tools/facts.json", staged_entries)
                self.assertNotIn("uv-cache", staged_entries)
                self.assertEqual(set(staged_entries), expected_staged_paths)

    def test_volume_filled_by_previous_entrypoint_is_not_refilled_and_stages_without_uv_cache(self):
        # Simulate a volume filled by the previous cp -a entrypoint at the current revision,
        # including unreadable excluded entries (.playwright and tools/.install.lock).
        self.build_agent_tree(self.shared)
        (self.shared / ".playwright").chmod(0o000)
        (self.shared / "tools/.install.lock").chmod(0o000)
        (self.shared / ".talaria-source-revision").write_text(f"{self.REVISION}\n")
        (self.shared / ".legacy-volume-sentinel").write_text("keep")

        result = self.run_agent_entrypoint(with_rsync=False)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(f"Shared Agent source already at {self.REVISION}", result.stdout)
        self.assertTrue((self.shared / ".legacy-volume-sentinel").is_file())
        self.assertTrue((self.shared / "uv-cache/archive-v0/wheel.whl").is_file())

        staged = self.run_web_staging(self.shared, self.stage, with_rsync=bool(shutil.which("rsync")))
        self.assertEqual(staged.returncode, 0, staged.stdout + staged.stderr)
        self.assertIn("STAGED-OK", staged.stdout)
        self.assertFalse((self.stage / "uv-cache").exists())
        self.assertFalse((self.stage / "tools/chromium-1254").exists())
        self.assertFalse((self.stage / "tools/.install.lock").exists())
        self.assertFalse((self.stage / "tools/facts.json").exists())
        self.assertTrue((self.stage / "pyproject.toml").is_file())

    def test_malformed_facts_json_fails_closed(self):
        (self.source / "tools/facts.json").write_text("{not-json")
        result = self.run_agent_entrypoint(with_rsync=False)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(self.ready.exists())
        staged = self.run_web_staging(self.source, self.stage, with_rsync=False)
        self.assertNotEqual(staged.returncode, 0, staged.stdout + staged.stderr)


if __name__ == "__main__":
    unittest.main()
