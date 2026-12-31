#!/usr/bin/env python3
"""Tests for scripts/phone-test-server (TAL-2621, TAL-2622 scenarios, TAL-2623 add-server link, TAL-2867 verify-build,
TAL-2869 tailnet HTTPS).

Run: python3 scripts/test-phone-test-server.py
"""
import argparse
import contextlib
import functools
import http.cookiejar
import importlib.machinery
import importlib.util
import io
import json
import os
import plistlib
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import unittest
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).with_name("phone-test-server")
_loader = importlib.machinery.SourceFileLoader("phone_test_server", str(SCRIPT))
_spec = importlib.util.spec_from_loader("phone_test_server", _loader)
pts = importlib.util.module_from_spec(_spec)
_loader.exec_module(pts)
# Share the compiled checkout, but keep tests that need no server free of Node setup.
build_once = functools.cache(pts.build)

DNS_NAME = "phone.tailnet.test"

# Mirrors the real CLI: `up` refuses with the restate-settings error and prints the command to run, or waits for a
# login and prints its URL. Each call is logged; `up --accept-routes` brings the backend to Running. `serve status`
# prints the test's serve-status file; `serve --bg` starts proxy.py, a TLS proxy for DNS_NAME on a free loopback port
# it writes to proxy-port, and `serve ... off` stops it.
FAKE_TAILSCALE = """#!{python}
import json, os, signal, subprocess, sys
from pathlib import Path
here = Path(__file__).parent
scenario = (here / "scenario").read_text()
state = here / "state"
args = sys.argv[1:]
with (here / "calls").open("a") as calls:
    calls.write(" ".join(args) + "\\n")
if args == ["status", "--json"]:
    print(json.dumps({{"BackendState": state.read_text() if state.exists() else "Stopped", "AuthURL": "",
                      "Self": {{"DNSName": "{dns}."}}}}))
elif args == ["serve", "status", "--json"]:
    status = (here / "serve-status").read_text()
    sys.exit(status) if status == "unavailable" else print(status)
elif args[:2] == ["serve", "--bg"]:
    backend = args[3].rsplit(":", 1)[1]
    proxy = subprocess.Popen([sys.executable, str(here / "proxy.py"), str(here), backend], start_new_session=True,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    (here / "proxy.pid").write_text(str(proxy.pid))
elif args[0] == "serve" and args[-1] == "off":
    os.kill(int((here / "proxy.pid").read_text()), signal.SIGTERM)
elif args[0] == "up" and scenario == "login":
    sys.stderr.write("\\nTo authenticate, visit:\\n\\n\\thttps://login.tailscale.com/a/fake123\\n\\n")
    sys.stderr.write("timeout waiting for Tailscale service to enter a Running state; last state: NeedsLogin\\n")
    sys.exit(1)
elif args == ["up", "--timeout=20s"]:
    sys.stderr.write("Error: changing settings via 'tailscale up' requires mentioning all\\n"
                     "non-default flags. To proceed, either re-run your command with --reset or\\n"
                     "use the command below to explicitly mention the current value of\\n"
                     "all non-default settings:\\n\\n\\ttailscale up --accept-routes --timeout=20s\\n\\n")
    sys.exit(1)
elif args == ["up", "--accept-routes", "--timeout=20s"]:
    state.write_text("Running")
else:
    sys.exit(2)
"""


PROXY = """import socket, ssl, sys, threading
from pathlib import Path
here, backend = Path(sys.argv[1]), int(sys.argv[2])
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(here / "cert.pem", here / "key.pem")
listener = socket.create_server(("127.0.0.1", 0))
(here / "proxy-port").write_text(str(listener.getsockname()[1]))

def pipe(source, target):
    try:
        while data := source.recv(65536):
            target.sendall(data)
    except OSError:
        pass
    for end in (source, target):
        try:
            end.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

def forward(client):
    try:
        client = context.wrap_socket(client, server_side=True)
        upstream = socket.create_connection(("127.0.0.1", backend))
    except OSError:
        return client.close()
    threading.Thread(target=pipe, args=(upstream, client), daemon=True).start()
    pipe(client, upstream)

while True:
    threading.Thread(target=forward, args=(listener.accept()[0],), daemon=True).start()
"""


def fake_tailscale(test, scenario):
    directory = Path(os.path.realpath(tempfile.mkdtemp()))
    test.addCleanup(shutil.rmtree, directory)
    cli = directory / "tailscale"
    cli.write_text(FAKE_TAILSCALE.format(python=sys.executable, dns=DNS_NAME))
    cli.chmod(0o755)
    (directory / "scenario").write_text(scenario)
    (directory / "serve-status").write_text("{}")
    (directory / "proxy.py").write_text(PROXY)
    return cli, directory / "calls"


def call_lines(calls):
    return calls.read_text().splitlines() if calls.exists() else []


class TailscaleTests(unittest.TestCase):
    def test_a_stopped_backend_comes_up_through_the_suggested_command(self):
        cli, calls = fake_tailscale(self, "restate")
        self.assertEqual(pts.tailscale_dns_name(str(cli)), DNS_NAME)
        ups = [line for line in calls.read_text().splitlines() if line.startswith("up")]
        self.assertEqual(ups, ["up --timeout=20s", "up --accept-routes --timeout=20s"])

    def test_a_login_exits_nonzero_with_the_login_url_and_never_binds(self):
        cli, calls = fake_tailscale(self, "login")
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "start", "--no-build", "--tailscale", str(cli)], capture_output=True, text=True
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("https://login.tailscale.com/a/fake123", result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertEqual([line for line in call_lines(calls) if line.startswith("serve")], [])

    def test_an_unreadable_serve_status_adds_no_serve(self):
        cli, calls = fake_tailscale(self, "restate")
        (cli.parent / "serve-status").write_text("unavailable")
        with self.assertRaisesRegex(pts.Failure, "tailscale serve status failed"):
            pts.serve(str(cli), 8790)
        self.assertEqual(call_lines(calls), ["serve status --json"])

    def test_host_override_refuses_wildcard_and_lan_addresses(self):
        for host in ("0.0.0.0", "192.168.1.20", "::1"):
            with self.assertRaises(pts.Failure, msg=host):
                pts.checked_host(host)

    def test_the_preferred_port_is_used_when_free_and_skipped_while_held(self):
        with socket.socket() as holder:
            holder.bind(("127.0.0.1", 0))
            holder.listen()
            held = holder.getsockname()[1]
            self.assertNotEqual(pts.server_port("127.0.0.1", preferred=held), held)
        self.assertEqual(pts.server_port("127.0.0.1", preferred=held), held)


def verify_build(test, link, accepts="YES"):
    """Runs verify-build on a test-owned IPA whose Info.plist bakes LINK in, or omits the key when LINK is None, with
    TalariaAcceptsAddServerLinks set to ACCEPTS as Config/Dev.xcconfig does."""
    directory = Path(os.path.realpath(tempfile.mkdtemp()))
    test.addCleanup(shutil.rmtree, directory)
    ipa = directory / "Talaria Dev.ipa"
    info = {"CFBundleVersion": "1", "TalariaAcceptsAddServerLinks": accepts} | (
        {"TalariaPreloadedServerLink": link} if link is not None else {})
    with zipfile.ZipFile(ipa, "w") as archive:
        archive.writestr("Payload/Talaria Dev.app/Info.plist", plistlib.dumps(info, fmt=plistlib.FMT_BINARY))
    return subprocess.run([sys.executable, str(SCRIPT), "verify-build", str(ipa)], capture_output=True, text=True)


class VerifyBuildTests(unittest.TestCase):
    def test_a_build_without_a_baked_link_fails_with_the_reason(self):
        for link in (None, ""):
            missing = verify_build(self, link)
            self.assertEqual(missing.returncode, 1, link)
            self.assertIn("has no TalariaPreloadedServerLink", missing.stderr)

    def test_a_build_that_ignores_add_server_links_fails_with_the_reason(self):
        ignored = verify_build(self, "talaria-branch://add-server?url=http%3A%2F%2F127.0.0.1%3A1&password=p", accepts="NO")
        self.assertEqual(ignored.returncode, 1)
        self.assertIn("TalariaAcceptsAddServerLinks is not YES", ignored.stderr)


def disposable_checkout(test):
    """A test-owned checkout with its own hostile web/.env: the script and server dist are copied, the rest of web/ is
    linked. The server finds its web root above its dist, so it reads this .env, never the developer's."""
    real = SCRIPT.resolve().parents[1] / "web"
    root = Path(os.path.realpath(tempfile.mkdtemp()))
    test.addCleanup(shutil.rmtree, root)
    server = root / "web" / "packages" / "server"
    server.mkdir(parents=True)
    for source, target, own in ((real, root / "web", {"packages", ".env"}), (real / "packages", server.parent, {"server"}),
                                (real / "packages" / "server", server, {"dist"})):
        for entry in source.iterdir():
            if entry.name not in own:
                (target / entry.name).symlink_to(entry)
    shutil.copytree(real / "packages" / "server" / "dist", server / "dist")
    (root / "web" / ".env").write_text("TALARIA_WEB_PASSWORD=checkout-password\n")
    (root / "scripts").mkdir()
    return Path(shutil.copy2(SCRIPT, root / "scripts" / SCRIPT.name))


class ServerTests(unittest.TestCase):
    setUpClass = staticmethod(build_once)

    def test_start_serves_a_password_login_and_stop_removes_the_server(self):
        script = disposable_checkout(self)
        cli, calls = fake_tailscale(self, "restate")
        started = subprocess.run(
            [sys.executable, str(script), "start", "--no-build", "--host", "127.0.0.1", "--name", "TAL-1 test",
             "--tailscale", str(cli)],
            capture_output=True, text=True
        )
        self.assertEqual(started.returncode, 0, started.stderr[-4000:])
        server = json.loads(started.stdout)
        try:
            link = urllib.parse.urlsplit(server.get("addServerLink", ""))
            self.assertEqual((link.scheme, link.netloc), ("talaria-branch", "add-server"))
            self.assertEqual(urllib.parse.parse_qs(link.query),
                             {"url": [server["url"]], "password": [server["password"]], "name": ["TAL-1 test"]})
            opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
            login = urllib.request.Request(
                f"{server['url']}/api/auth/login",
                data=json.dumps({"password": server["password"]}).encode(),
                headers={"Content-Type": "application/json"},
            )
            with opener.open(login, timeout=10) as response:
                self.assertIs(json.load(response)["ok"], True)
            with opener.open(f"{server['url']}/api/sessions", timeout=10) as response:
                self.assertEqual(response.status, 200)
        finally:
            stopped = subprocess.run([sys.executable, str(script), "stop", server["stateDir"]], capture_output=True, text=True)
        self.assertEqual(stopped.returncode, 0, stopped.stderr)
        with self.assertRaises(ProcessLookupError):
            os.kill(server["pid"], 0)
        self.assertFalse(Path(server["stateDir"]).exists())
        # --host is the loopback test mode: the server answers at its plain loopback URL and no tailnet serve is added.
        self.assertRegex(server["url"], r"^http://127\.0\.0\.1:\d+$")
        self.assertEqual([line for line in call_lines(calls) if line.startswith("serve")], [])

    def test_start_serves_over_tailnet_https_and_stop_removes_only_its_own_serve(self):
        cli, calls = fake_tailscale(self, "restate")
        fake = cli.parent
        (fake / "state").write_text("Running")
        # The Mac's deployer (8443) and an earlier server (8791) already hold tailnet HTTPS ports.
        held = {"8443", "8791"}
        (fake / "serve-status").write_text(json.dumps({
            "TCP": {port: {"HTTPS": True} for port in held},
            "Web": {f"{DNS_NAME}:8443": {"Handlers": {"/deployer": {"Proxy": "http://127.0.0.1:8794"}}},
                    f"{DNS_NAME}:8791": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:8790"}}}},
            "AllowFunnel": {f"{DNS_NAME}:8443": True},
        }))
        subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
                        "-keyout", "key.pem", "-out", "cert.pem", "-days", "1", "-subj", f"/CN={DNS_NAME}",
                        "-addext", f"subjectAltName=DNS:{DNS_NAME}"], cwd=fake, check=True, capture_output=True)
        self.addCleanup(lambda: (fake / "proxy.pid").exists() and subprocess.run(["kill", (fake / "proxy.pid").read_text()], capture_output=True))
        resolve = socket.getaddrinfo

        def tailnet(host, port, *rest, **options):
            # The phone resolves the MagicDNS name to the Mac; here it reaches the fake serve's TLS proxy.
            if host == DNS_NAME:
                if not (fake / "proxy-port").exists():
                    raise socket.gaierror(f"{DNS_NAME} has no serve yet")
                return resolve("127.0.0.1", int((fake / "proxy-port").read_text()), *rest, **options)
            return resolve(host, port, *rest, **options)

        # urlopen's opener, which the script uses, trusts the fake serve's certificate as the phone trusts Tailscale's.
        trusting = urllib.request.build_opener(urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=fake / "cert.pem")))
        with mock.patch.object(socket, "getaddrinfo", tailnet), mock.patch.object(urllib.request, "_opener", trusting):
            out, error = io.StringIO(), None
            with contextlib.redirect_stdout(out):
                try:
                    pts.start(argparse.Namespace(scenario=None, name=None, no_build=True, host=None, tailscale=str(cli)))
                except pts.Failure as failure:
                    error = failure
            serves = [line for line in call_lines(calls) if line.startswith("serve --bg")]
            self.assertEqual(len(serves), 1, f"serve calls {serves}; start failed with {error}")
            self.assertIsNone(error)
            server = json.loads(out.getvalue())
            state_dir = Path(server["stateDir"])
            self.addCleanup(lambda: state_dir.exists() and pts.stop(state_dir))
            backend = json.loads((state_dir / "server.json").read_text())["port"]
            https = urllib.parse.urlsplit(server["url"]).port
            self.assertNotIn(str(https), held)
            self.assertEqual(serves, [f"serve --bg --https={https} http://127.0.0.1:{backend}"])
            self.assertEqual(server["url"], f"https://{DNS_NAME}:{https}")
            self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(server["addServerLink"]).query)["url"], [server["url"]])
            # The proxy keeps the Host header, so the server answers only because start allowed DNS_NAME.
            with urllib.request.urlopen(f"{server['url']}/health", timeout=10) as response:
                self.assertEqual(response.status, 200)
            pts.stop(state_dir)
        # Besides the status reads, the only calls add and remove this server's own port: the held entries stay.
        self.assertEqual([line for line in call_lines(calls) if line not in ("status --json", "serve status --json")],
                         [serves[0], f"serve --https={https} off"])
        with self.assertRaises(ProcessLookupError):
            os.kill(server["pid"], 0)
        self.assertFalse(state_dir.exists())

    def test_verify_build_accepts_a_build_baked_with_the_live_server_and_names_a_refused_password(self):
        started = subprocess.run([sys.executable, str(SCRIPT), "start", "--no-build", "--host", "127.0.0.1"],
                                 capture_output=True, text=True)
        self.assertEqual(started.returncode, 0, started.stderr[-4000:])
        server = json.loads(started.stdout)
        self.addCleanup(subprocess.run, [sys.executable, str(SCRIPT), "stop", server["stateDir"]], capture_output=True)

        verified = verify_build(self, server["addServerLink"])
        self.assertEqual((verified.returncode, verified.stdout.strip()), (0, server["url"]), verified.stderr)

        refused = verify_build(self, pts.add_server_link(server["url"], "not-the-password"))
        self.assertEqual(refused.returncode, 1)
        self.assertIn("/api/auth/login answered 401", refused.stderr)

    def test_stop_never_signals_a_reused_pid(self):
        bystander = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.read()"], stdin=subprocess.PIPE)
        self.addCleanup(bystander.wait)
        self.addCleanup(bystander.kill)
        state_dir = Path(os.path.realpath(tempfile.mkdtemp(prefix=pts.STATE_PREFIX)))
        self.addCleanup(shutil.rmtree, state_dir, True)
        # The record names the bystander's PID with another process's start time, as after the server exited and the
        # PID was reused.
        (state_dir / "server.json").write_text(json.dumps({"pid": bystander.pid, "started": "Thu Jan  1 00:00:00 1970"}))
        stopped = subprocess.run([sys.executable, str(SCRIPT), "stop", str(state_dir)], capture_output=True, text=True)
        self.assertIsNone(bystander.poll())
        self.assertEqual(stopped.returncode, 0, stopped.stderr)
        self.assertFalse(state_dir.exists())


EXAMPLE = SCRIPT.parent / "phone-test-scenarios" / "example.json"


class ScenarioTests(unittest.TestCase):
    setUpClass = staticmethod(build_once)

    def seeded(self):
        """Starts a server seeded with the example (start verifies it and exits non-zero on a mismatch) and returns it
        with a logged-in API client."""
        started = subprocess.run([sys.executable, str(SCRIPT), "start", "--no-build", "--host", "127.0.0.1", "--scenario", str(EXAMPLE)],
                                 capture_output=True, text=True)
        self.assertEqual(started.returncode, 0, started.stderr[-4000:])
        server = json.loads(started.stdout)
        self.addCleanup(subprocess.run, [sys.executable, str(SCRIPT), "stop", server["stateDir"]], capture_output=True)
        return server, pts.Api(server["url"], server["password"])

    def session_id(self, api, title):
        return next(row["session_id"] for row in api.call("/api/sessions", include_archived="1")["sessions"] if row["title"] == title)

    def test_start_seeds_the_example_and_names_any_difference_from_it(self):
        server, api = self.seeded()
        scenario = json.loads(EXAMPLE.read_text())
        self.assertTrue((Path(server["stateDir"]) / "workspace" / "notes" / "todo.md").is_file())
        self.assertEqual(pts.verify(api, scenario), [])
        scenario["chats"][0]["pinned"] = False
        scenario["chats"][0]["turns"][0]["tools"].pop()
        self.assertEqual(pts.verify(api, scenario), [
            "chat 'Wide table': expected pinned False, got True",
            "chat 'Wide table': turn 'Read my todo list': expected tool rows ['read_file'], got ['read_file', 'terminal']",
        ])

    def test_answering_a_seeded_approval_and_clarification_completes_the_turn_with_its_reply(self):
        _, api = self.seeded()
        sid = self.session_id(api, "Waiting for approval")
        approval = api.call("/api/approval/pending", session_id=sid)["pending"]
        self.assertEqual(approval["command"], "rm -rf build")
        self.assertIs(api.call("/api/approval/respond", {"session_id": sid, "choice": "once", "approval_id": approval["approval_id"]})["ok"], True)
        clarify = pts.until("the clarification", lambda: api.call("/api/clarify/pending", session_id=sid).get("pending"))
        api.call("/api/clarify/respond", {"session_id": sid, "clarify_id": clarify["clarify_id"], "response": "Keep logs"})
        messages = pts.until("the reply", lambda: (lambda rows: rows if rows[-1].get("content") == "The build folder is clean." else None)(
            api.call("/api/session", session_id=sid, messages="1")["session"]["messages"]))
        self.assertEqual([(row["role"], row.get("name")) for row in messages],
                         [("user", None), ("assistant", None), ("tool", "search_files"), ("assistant", None)])

    def test_seeded_transcripts_keep_their_tool_rows_and_replies_after_a_restart(self):
        server, _ = self.seeded()
        state_dir = Path(server["stateDir"])
        pts.terminate(state_dir)
        url = pts.launch(state_dir)
        self.addCleanup(pts.terminate, state_dir)  # in this process, so the relaunched child is reaped
        api = pts.Api(url, server["password"])
        settled = [chat for chat in json.loads(EXAMPLE.read_text())["chats"] if chat["title"] in ("Wide table", "Archived notes")]
        for chat in settled:
            self.assertEqual(pts.transcript_mismatches(api, self.session_id(api, chat["title"]), chat["turns"]), [], chat["title"])

    def test_a_scenario_the_seeding_cannot_reproduce_is_refused(self):
        directory = Path(os.path.realpath(tempfile.mkdtemp()))
        self.addCleanup(shutil.rmtree, directory)
        bad = directory / "bad.json"
        bad.write_text(json.dumps({"files": [{"path": "../escape.md", "content": ""}], "chats": [
            {"title": "A", "project": "Missing", "turns": [{"user": "hi", "approval": {"command": "ls"}}, {"user": "again", "reply": "x"}]},
            {"title": "B", "turns": [{"user": "hi", "reply": "y"}]},
        ]}))
        with self.assertRaises(pts.Failure) as refused:
            pts.load_scenario(bad)
        for problem in ("'../escape.md' needs a relative path", "unknown project 'Missing'", "only its last turn may wait",
                        "turn message 'hi' is used twice"):
            self.assertIn(problem, str(refused.exception))


if __name__ == "__main__":
    unittest.main()
