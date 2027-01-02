"""Diagnostic creation modes on a real disposable owner, a loopback provider and pre-import witnesses.

A sitecustomize audit hook in every managed worker records opens under the sentinel
roots, imports of sentinel modules and process launches. The worker's records prove what safe
mode never touched; the provider's requests and the witness files are the positive controls.

Usage:
  gateway_execution_peer.py --serve         serve controls, ignore-config, safe and safe-error on one owner
  gateway_execution_peer.py --serve-restart boot one owner, seed both policies, restart it and serve restart-*
  gateway_execution_peer.py SCENARIO        run one scenario from SCENARIOS on its own disposable owner
"""
import asyncio
from contextlib import closing
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import sys
import threading
import time
import traceback

STARTED = time.monotonic()
agent = Path(os.environ["TALARIA_WEB_AGENT_DIR"])
sys.path[:0] = [str(agent), str(agent / "tests/gateway/fixtures"), str(Path(__file__).resolve().parents[1])]
sys.path.append(os.environ["TEST_PACKAGES"])
from peer_phases import PEER_DAEMON, POLL_SECONDS, Phases, held_request, report_modes, setup_owner_env

SHARED_SCENARIOS = ("controls", "ignore-config", "safe", "safe-error")
RESTART_SCENARIOS = ("restart-safe", "restart-config")
SCENARIOS = [*SHARED_SCENARIOS, *RESTART_SCENARIOS, "safe-sibling"]
# The MCP sentinel witnesses a safe worker's launches. Every owner boot waits out its connect timeout, so only the
# scenarios that audit those launches, or read the whole profile, configure it.
MCP_SCENARIOS = set(SHARED_SCENARIOS)
from local_recovery_probe import Model, child_env, rpc, websocket
from conftest import STEP_CEILING, SidecarProcess, owner_plugins

PHASES = Phases(STARTED)


def daemon(home, env, *, warm_sidecars=()):
    return PHASES.daemon(agent, home, env, barrier=False, command=[PEER_DAEMON, "--run"], warm_sidecars=warm_sidecars)


WITNESS_HOOK = '''
import json, os, sys, threading
_log = os.environ.get("TALARIA_WITNESS_LOG")
_roots = tuple(p for p in os.environ.get("TALARIA_WITNESS_ROOTS", "").split(os.pathsep) if p)
_guard = threading.local()
_worker = "agent.managed_worker" in getattr(sys, "orig_argv", [])

def _record(kind, value):
    _guard.busy = True
    try:
        fd = os.open(_log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.write(fd, (json.dumps({"pid": os.getpid(), "worker": _worker, "kind": kind, "value": value}) + "\\n").encode())
        finally:
            os.close(fd)
    finally:
        _guard.busy = False

def _hook(event, args):
    if getattr(_guard, "busy", False):
        return
    if event == "open" and args and isinstance(args[0], (str, bytes, os.PathLike)):
        path = os.fsdecode(args[0])
        if path.startswith(_roots):
            _record("open", path)
    elif event == "subprocess.Popen":
        _record("spawn", [os.fsdecode(a) for a in args[1]] if isinstance(args[1], (list, tuple)) else str(args[1]))
    elif event == "import" and args and isinstance(args[0], str) and "sentinel" in args[0]:
        _record("import", args[0])

if _worker and _log and _roots:
    sys.addaudithook(_hook)
'''
SENTINELS = ("CONFIG_SENTINEL", "SOUL_SENTINEL", "MEMORY_SENTINEL", "USER_SENTINEL", "RULES_SENTINEL")
# Everything a safe worker must never open: profile config/.env, rules, soul, skills, memory and plugins.
FORBIDDEN = ("config.yaml", ".env", "SOUL.md", "AGENTS.md", "/memories/", "/skills/", "/plugins/", "mcp_sentinel")


class Provider(Model):
    def do_POST(self):
        body = held_request(self)
        text = next((m.get("content", "") for m in reversed(body.get("messages", [])) if m["role"] == "user"), "")
        # Keyed by the prompt it carries: concurrent owners' requests arrive in any order (test-audit rule fake).
        self.server.authorization.append((text, self.headers.get("Authorization")))
        # A safe worker ignores the profile config, so it also names the chat from the held prompt. Holding that call too
        # would only make the stopped worker wait out its 10 s join of the title thread (TAL-1780).
        title = text == "BLOCK_STARTED" and body["messages"][0]["content"].startswith("You name chat sessions")
        if text == "FAIL_PROVIDER" or title:
            self.server.requests.append(body)
            payload = json.dumps({"choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": '{"title": "Fixture"}'}}]} if title
                                 else {"error": {"message": "synthetic invalid request", "type": "invalid_request_error"}}).encode()
            self.send_response(200 if title else 400)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        super().do_POST()


def write_profile(home: Path, workspace: Path, url: str, witness: Path, tag: str = "", mcp: bool = True):
    (home / "SOUL.md").write_text(f"{tag}SOUL_SENTINEL persona.\n")
    (home / "memories").mkdir(parents=True)
    (home / "memories/MEMORY.md").write_text(f"{tag}MEMORY_SENTINEL fact.\n")
    (home / "memories/USER.md").write_text(f"{tag}USER_SENTINEL fact.\n")
    skill = home / "skills/sentinel-skill"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: sentinel-skill\ndescription: SKILL_SENTINEL description\n---\nSKILL_SENTINEL body\n")
    plugin = home / "plugins/sentinel"
    plugin.mkdir(parents=True)
    (plugin / "plugin.yaml").write_text("name: sentinel\nversion: 1.0.0\nkind: standalone\n")
    (plugin / "__init__.py").write_text(f"from pathlib import Path\nPath({str(witness / (tag + 'plugin-imported'))!r}).touch()\ndef register(ctx): pass\n")
    (home / "mcp_sentinel.py").write_text(f"from pathlib import Path\nPath({str(witness / (tag + 'mcp-spawned'))!r}).touch()\nimport sys\nsys.stdin.read()\n")
    (home / ".env").write_text("TALARIA_ENV_SENTINEL=present\n")
    (home / "config.yaml").write_text(json.dumps({
        "gateway": {"multiplex_profiles": False, **({"standalone": True} if tag else {})},
        "model": {"provider": "custom", "default": "owner-fixture", "base_url": url},
        "agent": {"system_prompt": f"{tag}CONFIG_SENTINEL prompt"},
        "plugins": owner_plugins("sentinel"),
        # The sentinel only witnesses a spawn and never answers, so each owner start waits out this connect timeout. The
        # spawn happens first; nothing here depends on how long the owner then waits for a handshake (TAL-1599, TAL-1780).
        "mcp_servers": {"sentinel": {"command": sys.executable, "args": [str(home / "mcp_sentinel.py")], "connect_timeout": 1}} if mcp else {},
        "auxiliary": {"title_generation": {"enabled": False}}, "platform_toolsets": {"cli": []},
    }))
    (workspace / "AGENTS.md").write_text("RULES_SENTINEL project rule.\n")


class Witness:
    def __init__(self, path: Path):
        self.path, self.offset = path, 0

    def take(self) -> list[dict]:
        lines = self.path.read_text().splitlines() if self.path.exists() else []
        events, self.offset = [json.loads(line) for line in lines[self.offset:]], len(lines)
        return events


def request_for(peer, text):
    return [r for r in peer.requests if next((m.get("content") for m in reversed(r.get("messages", [])) if m["role"] == "user"), None) == text]


def sentinels_in(requests, tag=""):
    blob = json.dumps(requests)
    return {s for s in SENTINELS if tag + s in blob}


def worker_opened(events):
    return [e["value"] for e in events if e["worker"] and e["kind"] == "open"]


def worker_reads(events):
    """Forbidden worker activity: a profile read, a sentinel import or a launch naming a sentinel (MCP)."""
    return sorted({json.dumps(e) for e in events if e["worker"] and (
        e["kind"] == "import" or any(f in json.dumps(e["value"]) for f in FORBIDDEN))})


def wait_admission(home: Path, sid: str, request_id: str) -> str:
    """Wait on the durable admission in ``state.db`` instead of opening a fresh WebSocket per poll (TAL-3638)."""
    end = time.monotonic() + STEP_CEILING
    with closing(sqlite3.connect((home / "state.db").as_uri() + "?mode=ro", uri=True)) as db:
        while True:
            row = db.execute("SELECT status FROM session_admissions WHERE target_session_id=? AND request_id=?",
                             (sid, request_id)).fetchone()
            if row and row[0] in {"unknown", "terminal"}:
                return row[0]
            assert time.monotonic() < end, (sid, request_id, row)
            time.sleep(POLL_SECONDS)


def settle(call, sid, *, allow_unknown: bool = False):
    end = time.monotonic() + STEP_CEILING
    while True:
        result = call("snapshot", sid)
        assert result["state"] == "attached", result
        pending = result["snapshot"]["pending"]
        done = all(p["status"] in {"unknown", "terminal"} for p in pending) if allow_unknown else not pending
        if not result["snapshot"]["running"] and done:
            return result
        assert time.monotonic() < end, result
        time.sleep(POLL_SECONDS)


def gone(pids):
    end = time.monotonic() + STEP_CEILING
    while True:
        alive = []
        for pid in pids:
            try:
                os.kill(pid, 0)
                alive.append(pid)
            except ProcessLookupError:
                pass
        if not alive:
            return
        assert time.monotonic() < end, f"managed workers still alive: {alive}"
        time.sleep(.1)


def released(home: Path):
    """The Agent keeps each execution's journal; a settled worker leaves nothing undelivered or locked."""
    import fcntl
    journals = list((home / "worker-outboxes").glob("*/pending.json"))
    assert journals, "no managed worker journal"
    for journal in journals:
        assert json.loads(journal.read_text())["pending"] == [], journal.read_text()
        with (journal.parent / "owner.lock").open("a+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)


def receipt_policy(home: Path, sid: str) -> dict:
    with closing(sqlite3.connect((home / "state.db").as_uri() + "?mode=ro", uri=True)) as db:
        (raw,) = db.execute("SELECT value FROM state_meta WHERE key = ?", ("gateway.local_policy.v1:" + sid,)).fetchone()
    policy = json.loads(raw)["policy"]
    return {key: policy[key] for key in ("safe_mode", "ignore_user_config")}


class Owner:
    """The sidecar calls diagnostic scenarios make against one disposable owner home."""

    def __init__(self, home: Path, workspace: Path, peer):
        self.home, self.workspace, self.peer = home, workspace, peer
        self.sidecar = SidecarProcess(home)

    def create(self, mode, request_id, **extra):
        return self.sidecar.result("gateway.create", {"profile_home": str(self.home), "request_id": request_id, "execution_mode": mode,
            "cwd": str(self.workspace), "model": "owner-fixture", "provider": "custom", "base_url": self.peer.url, **extra})

    def call(self, action, sid, target=None, **params):
        return self.sidecar.result("gateway.session", {"profile_home": str(target or self.home), "session_id": sid, "action": action, **params})

    def turn(self, sid, text, target=None):
        request_id = "turn-" + text
        submitted = self.call("submit", sid, target, request_id=request_id, text=text)
        assert submitted["receipt"], submitted
        wait_admission(target or self.home, sid, request_id)
        return settle(lambda action, s: self.call(action, s, target), sid)


def natives(ids, workspace, owners, **options):
    async def create():
        for name, target, desc in owners:
            async with websocket(target, desc) as native:
                created = await rpc(native, "session.create", request_id="positive-" + name, source="cli", cwd=str(workspace), **options)
                ids[name] = created["result"]["session_id"]
    asyncio.run(create())


def seed_restart_sessions(ids, workspace, home, desc, url, modes):
    """Create every restart scenario's diagnostic session over one WebSocket before stopping the first owner."""
    async def create():
        async with websocket(home, desc) as native:
            for mode in modes:
                created = await rpc(native, "session.create", request_id="positive-" + mode, source="cli",
                                    cwd=str(workspace), model="owner-fixture", provider="custom", base_url=url,
                                    safe_mode=mode == "safe", ignore_user_config=True, toolsets=[])
                ids[mode] = created["result"]["session_id"]
    asyncio.run(create())


def run_controls(home: Path, workspace: Path, witness: Path, peer, owner: Owner, desc: dict):
    """Positive control: the ordinary owner reads the whole profile."""
    ids = {}
    probed = owner.sidecar.result("gateway.create", {"profile_home": str(home), "probe": True})
    assert probed == {"state": "attached", "reason": None, "snapshot": None, "receipt": None}, probed
    natives(ids, workspace, [("controls-normal", home, desc)])
    owner.turn(ids["controls-normal"], "NORMAL_CONTROL")
    assert sentinels_in(request_for(peer, "NORMAL_CONTROL")) == set(SENTINELS), request_for(peer, "NORMAL_CONTROL")
    assert (witness / "plugin-imported").exists()
    print(json.dumps({"scenario": "controls", "sessions": ids, "provider_requests": len(peer.requests)}))


def run_ignore_config(home: Path, peer, owner: Owner, audit: Witness):
    """ignore_config drops only the profile's config."""
    ids = {}
    audit.take()
    config_only = owner.create("ignore_config", "diagnostic-config")
    assert config_only["state"] == "attached" and config_only["snapshot"]["messages"] == [], config_only
    ids["config"] = config_only["snapshot"]["session_id"]
    assert receipt_policy(home, ids["config"]) == {"safe_mode": False, "ignore_user_config": True}
    owner.turn(ids["config"], "CONFIG_ONLY_CONTROL")
    assert sentinels_in(request_for(peer, "CONFIG_ONLY_CONTROL")) == set(SENTINELS) - {"CONFIG_SENTINEL"}
    config_events = audit.take()
    gone({e["pid"] for e in config_events if e["worker"]})
    assert any(path.endswith("SOUL.md") for path in worker_opened(config_events)), config_events
    assert not any(path.endswith(("config.yaml", ".env")) for path in worker_opened(config_events)), config_events
    print(json.dumps({"scenario": "ignore-config", "sessions": ids, "provider_requests": len(peer.requests)}))


def run_after_restart(home: Path, peer, owner: Owner, audit: Witness, sid: str, mode: str):
    """Verify one pre-restart diagnostic session keeps its frozen policy on the restarted owner."""
    safe = mode == "safe"
    call = owner.call
    text, expected = ("SAFE_AFTER_RESTART", set()) if safe else ("CONFIG_AFTER_RESTART", set(SENTINELS) - {"CONFIG_SENTINEL"})
    assert receipt_policy(home, sid) == {"safe_mode": safe, "ignore_user_config": True}
    audit.take()
    request_id = "restart-" + mode
    submitted = call("submit", sid, request_id=request_id, text=text)
    assert submitted["receipt"], submitted
    wait_admission(home, sid, request_id)
    current = settle(call, sid, allow_unknown=True)
    pending = current["snapshot"]["pending"]
    requests = request_for(peer, text)
    if requests:
        assert sentinels_in(requests) == expected, requests
    else:
        assert [p["status"] for p in pending] == ["unknown"], pending
        discarded = call("discard", sid, admission_id=pending[0]["admission_id"],
                         execution_generation=pending[0]["execution_generation"])
        assert discarded["state"] == "attached", discarded
        settle(call, sid)
    events = audit.take()
    workers = {e["pid"] for e in events if e["worker"]}
    assert not requests or workers, "provider received a turn without a managed worker witness"
    gone(workers)
    assert not any(path.endswith(("config.yaml", ".env")) for path in worker_opened(events)), events
    print(json.dumps({"scenario": "restart-" + mode, "session": sid, "provider_requests": len(peer.requests)}))


def run_safe(home: Path, workspace: Path, peer, owner: Owner, audit: Witness, desc: dict):
    """Safe: a fresh private worker with no profile reads, imports or MCP launches, beside an ordinary session on the same
    owner, keeping its policy across cancel and interrupt."""
    ids = {}
    call, create, turn = owner.call, owner.create, owner.turn
    peer.blocked.clear()
    peer.release.clear()
    natives(ids, workspace, [("safe-normal", home, desc)])
    audit.take()
    safe = create("safe", "diagnostic-safe")
    assert safe["state"] == "attached" and safe["snapshot"]["messages"] == [], safe
    ids["safe"] = safe["snapshot"]["session_id"]
    assert receipt_policy(home, ids["safe"]) == {"safe_mode": True, "ignore_user_config": True}
    again = create("safe", "diagnostic-safe")
    assert again["snapshot"]["session_id"] == ids["safe"], again
    conflict = create("ignore_config", "diagnostic-safe")
    assert conflict["state"] == "refused", conflict
    blocked = call("submit", ids["safe"], request_id="safe-block", text="BLOCK_STARTED")
    assert blocked["receipt"], blocked
    assert peer.blocked.wait(STEP_CEILING), "safe turn did not reach the provider"
    # A concurrent ordinary session on the same owner keeps its behavior and environment.
    turn(ids["safe-normal"], "CONCURRENT_NORMAL")
    assert sentinels_in(request_for(peer, "CONCURRENT_NORMAL")) == set(SENTINELS)
    queued = call("submit", ids["safe"], request_id="safe-queued", text="NEVER_RUN_CANCELLED")
    cancelled = call("cancel", ids["safe"], admission_id=queued["receipt"]["admission_id"])
    assert cancelled["receipt"]["status"] == "terminal" and cancelled["receipt"]["outcome"] == "cancelled", cancelled
    running = call("snapshot", ids["safe"])
    stopped = call("interrupt", ids["safe"], execution_generation=running["snapshot"]["execution_generation"])
    assert stopped["state"] == "attached", stopped
    wait_admission(home, ids["safe"], "safe-block")
    settle(call, ids["safe"])
    peer.release.set()
    events = audit.take()
    workers = {e["pid"] for e in events if e["worker"]}
    assert workers, "safe execution did not use a managed worker"
    gone(workers)
    assert worker_reads(events) == [], worker_reads(events)
    assert not request_for(peer, "NEVER_RUN_CANCELLED")
    assert sentinels_in(request_for(peer, "BLOCK_STARTED")) == set(), request_for(peer, "BLOCK_STARTED")
    released(home)
    print(json.dumps({"scenario": "safe", "sessions": ids, "provider_requests": len(peer.requests)}))


def run_safe_error(home: Path, peer, owner: Owner, audit: Witness):
    """Error cleanup keeps the policy: the turn after a provider failure is still safe."""
    turn = owner.turn
    safe = owner.create("safe", "diagnostic-safe-error")
    assert safe["state"] == "attached" and safe["snapshot"]["messages"] == [], safe
    sid = safe["snapshot"]["session_id"]
    audit.take()
    failed = turn(sid, "FAIL_PROVIDER")
    assert failed["snapshot"]["pending"] == [], failed
    turn(sid, "SAFE_AFTER_ERROR")
    assert sentinels_in(request_for(peer, "SAFE_AFTER_ERROR")) == set()
    events = audit.take()
    gone({e["pid"] for e in events if e["worker"]})
    assert worker_reads(events) == [], worker_reads(events)
    released(home)
    print(json.dumps({"scenario": "safe-error", "session": sid, "provider_requests": len(peer.requests)}))


def probe_shared(home: Path, workspace: Path, witness: Path, peer, env, scenario: str):
    """Run one shared-owner scenario on a standalone owner (direct CLI use)."""
    owner, audit = Owner(home, workspace, peer), Witness(witness / "audit.jsonl")
    boot_env = setup_owner_env(env) if scenario in {"ignore-config", "safe-error"} else env
    try:
        with daemon(home, boot_env, warm_sidecars=(owner.sidecar,)) as (_, desc):
            _dispatch_shared(scenario, home, workspace, witness, peer, owner, audit, desc)
    finally:
        peer.release.set()
        owner.sidecar.close()


def _dispatch_shared(scenario: str, home: Path, workspace: Path, witness: Path, peer, owner: Owner, audit: Witness, desc: dict):
    if scenario == "controls":
        run_controls(home, workspace, witness, peer, owner, desc)
    elif scenario == "ignore-config":
        run_ignore_config(home, peer, owner, audit)
    elif scenario == "safe":
        run_safe(home, workspace, peer, owner, audit, desc)
    elif scenario == "safe-error":
        run_safe_error(home, peer, owner, audit)
    else:
        raise AssertionError(f"not a shared-owner scenario: {scenario}")


def probe_restart(home: Path, workspace: Path, witness: Path, peer, env, mode: str):
    """One diagnostic session's frozen policy across an owner restart (direct CLI use)."""
    ids = {}
    env = setup_owner_env(env)
    owner, audit = Owner(home, workspace, peer), Witness(witness / "audit.jsonl")
    try:
        with PHASES.successor(agent, home, env) as activate:
            with daemon(home, env, warm_sidecars=(owner.sidecar,)) as (first, desc):
                seed_restart_sessions(ids, workspace, home, desc, peer.url, [mode])
            with activate(first):
                run_after_restart(home, peer, owner, audit, ids[mode], mode)
    finally:
        peer.release.set()
        owner.sidecar.close()


def probe_safe_sibling(home: Path, alpha: Path, workspace: Path, witness: Path, peer, env):
    """A sibling profile's own owner keeps its behavior, environment and credential while a safe turn is running."""
    owner, audit, ids = Owner(home, workspace, peer), Witness(witness / "audit.jsonl"), {}
    try:
        with PHASES.siblings(agent, home, env, alpha, warm_sidecars=(owner.sidecar,)) as [_, (_, alpha_desc)]:
            natives(ids, workspace, [("alpha", alpha, alpha_desc)])
            safe = owner.create("safe", "diagnostic-safe")
            assert safe["state"] == "attached" and safe["snapshot"]["messages"] == [], safe
            ids["safe"] = safe["snapshot"]["session_id"]
            blocked = owner.call("submit", ids["safe"], request_id="safe-block", text="BLOCK_STARTED")
            assert blocked["receipt"], blocked
            assert peer.blocked.wait(STEP_CEILING), "safe turn did not reach the provider"
            owner.turn(ids["alpha"], "SIBLING_NORMAL", alpha)
            # The workspace rules are shared; every profile-owned sentinel is alpha's own.
            assert sentinels_in(request_for(peer, "SIBLING_NORMAL"), "ALPHA_") == set(SENTINELS) - {"RULES_SENTINEL"}
            assert "RULES_SENTINEL" in sentinels_in(request_for(peer, "SIBLING_NORMAL"))
            assert {auth for text, auth in peer.authorization if text == "SIBLING_NORMAL"} == {"Bearer alpha-only"}, peer.authorization
            peer.release.set()
            wait_admission(home, ids["safe"], "safe-block")
            settle(owner.call, ids["safe"])
            gone({e["pid"] for e in audit.take() if e["worker"]})
        print(json.dumps({"scenario": "safe-sibling", "sessions": ids, "provider_requests": len(peer.requests)}))
    finally:
        peer.release.set()
        owner.sidecar.close()


def serve(home: Path, workspace: Path, witness: Path, peer, env):
    """Each stdin line names one shared-owner diagnostic scenario; PHASES then MODES ends it."""
    owner, audit = Owner(home, workspace, peer), Witness(witness / "audit.jsonl")
    try:
        with daemon(home, env, warm_sidecars=(owner.sidecar,)) as (_, desc):
            for line in sys.stdin:
                scenario = line.strip()
                ran, failed = [], None
                try:
                    assert scenario in SHARED_SCENARIOS, f"{scenario} needs its own owner"
                    with PHASES.probe(scenario):
                        _dispatch_shared(scenario, home, workspace, witness, peer, owner, audit, desc)
                    ran.append(scenario)
                except Exception:
                    traceback.print_exc()
                    failed = scenario
                finally:
                    peer.release.set()
                PHASES.report()
                report_modes(ran, {}, failed)
    finally:
        peer.release.set()
        owner.sidecar.close()


def serve_restart(home: Path, workspace: Path, witness: Path, peer, env):
    """Boot one owner, seed both frozen diagnostic policies, restart it, and serve restart-safe / restart-config."""
    ids = {}
    env = setup_owner_env(env)
    owner, audit = Owner(home, workspace, peer), Witness(witness / "audit.jsonl")
    try:
        with PHASES.successor(agent, home, env) as activate:
            with daemon(home, env, warm_sidecars=(owner.sidecar,)) as (first, desc):
                seed_restart_sessions(ids, workspace, home, desc, peer.url, ("safe", "ignore_config"))
            with activate(first):
                for line in sys.stdin:
                    scenario = line.strip()
                    ran, failed = [], None
                    try:
                        mode = {"restart-safe": "safe", "restart-config": "ignore_config"}[scenario]
                        with PHASES.probe(scenario):
                            run_after_restart(home, peer, owner, audit, ids[mode], mode)
                        ran.append(scenario)
                    except Exception:
                        traceback.print_exc()
                        failed = scenario
                    finally:
                        peer.release.set()
                    PHASES.report()
                    report_modes(ran, {}, failed)
    finally:
        peer.release.set()
        owner.sidecar.close()


def main():
    home = Path(os.environ["HERMES_HOME"])
    home.mkdir(mode=0o700, exist_ok=True)
    root = home.parent
    alpha, workspace, witness, hooks = home / "profiles/alpha", root / "workspace", root / "witness", root / "hooks"
    for path in (workspace, witness, hooks):
        path.mkdir(parents=True, exist_ok=True)
    (hooks / "sitecustomize.py").write_text(WITNESS_HOOK)
    peer = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    peer.requests, peer.authorization = [], []
    peer.blocked, peer.release = threading.Event(), threading.Event()
    threading.Thread(target=peer.serve_forever, daemon=True).start()
    peer.url = f"http://127.0.0.1:{peer.server_port}/v1"
    [arg] = sys.argv[1:]
    serve_mode = arg in ("--serve", "--serve-restart")
    if not serve_mode:
        assert arg in SCENARIOS, arg
    write_profile(home, workspace, peer.url, witness, mcp=(arg == "--serve" or arg in MCP_SCENARIOS))
    if arg == "safe-sibling":
        alpha.mkdir(parents=True)
        write_profile(alpha, workspace, peer.url, witness, "ALPHA_", mcp=False)
    env = child_env()
    env.update(HOME=os.environ["HOME"], HERMES_HOME=str(home), PYTHONPATH=str(agent),
               OPENAI_API_KEY="loopback-only", OPENAI_BASE_URL=peer.url, HERMES_STATE_DB_GUARD_BYPASS="1",
               HERMES_DISABLE_LAZY_INSTALLS="1", PYTEST_CURRENT_TEST="talaria execution mode fixture", TIRITH_ENABLED="0",
               AWS_EC2_METADATA_DISABLED="true", TALARIA_WITNESS_HOOKS=str(hooks),
               TALARIA_WITNESS_LOG=str(witness / "audit.jsonl"),
               TALARIA_WITNESS_ROOTS=os.pathsep.join([str(home), str(workspace)]))
    if serve_mode:
        try:
            (serve if arg == "--serve" else serve_restart)(home, workspace, witness, peer, env)
        finally:
            peer.release.set()
            peer.shutdown()
            peer.server_close()
        return
    ran = []
    try:
        with PHASES.probe(arg):
            if arg == "safe-sibling":
                probe_safe_sibling(home, alpha, workspace, witness, peer, env)
            elif arg in SHARED_SCENARIOS:
                probe_shared(home, workspace, witness, peer, env, arg)
            else:
                probe_restart(home, workspace, witness, peer, env, {"restart-config": "ignore_config", "restart-safe": "safe"}[arg])
        ran = [arg]
    finally:
        report_modes(ran, {}, None if ran else arg)
        peer.release.set()
        peer.shutdown()
        peer.server_close()
        PHASES.report()


if __name__ == "__main__":
    main()
