"""TAL-2731: the installed Agent's own parallel-call decision for every shared fixture config.

Each case points its placeholder endpoint at a disposable stub MCP server (Streamable HTTP, legacy SSE or stdio) and
runs real discovery. On the connected server, the Agent's own call scope either releases the session lock (calls
share the session) or holds it for the call; that must match the fixture's ``state: parallel`` exactly. A case that
shares the session then dispatches two calls of a tool that waits for its sibling, and both must see each other."""
import json
import os
import socket
import subprocess
import sys
import threading
from pathlib import Path

sys.path.insert(0, sys.argv[1])
stub, fixture_path = sys.argv[2], sys.argv[3]
cases = json.loads(Path(fixture_path).read_text())["cases"]
home = Path(os.environ["HERMES_HOME"])
home.mkdir(parents=True, exist_ok=True)

from talaria_sidecar.home import scoped_home  # noqa: E402
from talaria_sidecar.runtime import agent_mcp  # noqa: E402
from tools.registry import registry  # noqa: E402

discover_mcp_tools = agent_mcp("discovery").discover_mcp_tools
shutdown_mcp_servers, _stop_mcp_loop = agent_mcp("lifecycle").shutdown_mcp_servers, agent_mcp("loop")._stop_mcp_loop
connected_server, call_scope = agent_mcp("manager")._get_connected_server_for_call, agent_mcp("handlers")._tool_call_scope
server_key, store, run_on_loop = agent_mcp("models")._server_key, agent_mcp("models").get_runtime_store(), agent_mcp("runtime")._run_on_mcp_loop


def serve(transport: str) -> tuple[subprocess.Popen, str]:
    """A stub on a free loopback port, returned once uvicorn reports it is serving; its log keeps draining after."""
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    process = subprocess.Popen([sys.executable, stub, transport, str(port)], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    for line in process.stderr:
        if "Uvicorn running on" in line:
            threading.Thread(target=process.stderr.read, daemon=True).start()
            return process, f"http://127.0.0.1:{port}/{'sse' if transport == 'sse' else 'mcp'}"
    raise SystemExit(f"{transport} stub exited before serving: {process.wait()}")


def endpoint(config: dict, urls: dict) -> dict:
    if "url" in config:
        return {**config, "url": urls["sse" if config.get("transport") == "sse" else "streamable-http"]}
    return {**config, "command": sys.executable, "args": [stub, "stdio"]}


def shares_session() -> bool:
    """The Agent's call scope for the connected server: True when it releases the session lock for the call."""
    with scoped_home(home):
        server = connected_server("parallel")
        parallel = server_key("parallel") in store.parallel_safe
    assert server is not None and server.session is not None

    async def decide():
        async with call_scope(server, parallel, ()):
            return not server._rpc_lock.locked()
    return run_on_loop(decide)


def overlapped() -> bool:
    seen: list[str] = []

    def call():
        with scoped_home(home):
            seen.append(json.loads(registry.dispatch("mcp__parallel__overlap", {}))["result"])
    threads = [threading.Thread(target=call) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)
    return seen == ["2", "2"]


processes, urls = [], {}
for transport in ("streamable-http", "sse"):
    process, url = serve(transport)
    processes.append(process)
    urls[transport] = url
observed = {}
try:
    for case in cases:
        (home / "config.yaml").write_text(json.dumps({"mcp_servers": {"parallel": endpoint(case["config"], urls)}}))
        with scoped_home(home):
            discover_mcp_tools()
            assert "mcp__parallel__overlap" in registry.get_all_tool_names(), case["name"]
        shared = shares_session()
        assert not shared or overlapped(), f"{case['name']}: the shared session ran the calls one at a time"
        observed[case["name"]] = "parallel" if shared else "serial"
        shutdown_mcp_servers()
finally:
    _stop_mcp_loop()
    for process in processes:
        process.terminate()
        process.wait(10)
print(json.dumps(observed))
