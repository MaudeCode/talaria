"""TAL-2731: the parallel-calls view Talaria derives from config.yaml matches what the installed Agent does."""
import json
import pathlib
import subprocess

from conftest import AGENT_DIR, AGENT_PYTHON, isolated_env, requires_agent

FIXTURE = pathlib.Path(__file__).resolve().parents[3] / "contracts" / "fixtures" / "mcp-parallel-calls.json"

# One tool that waits for a sibling call: it answers "2" once one overlapped it, or "1" when none came.
STUB_SERVER = """
import asyncio, sys
from mcp.server.mcpserver import MCPServer

transport = sys.argv[1]
server = MCPServer("parallel")
active = 0
sibling = asyncio.Event()


@server.tool()
async def overlap() -> str:
    global active
    active += 1
    if active > 1:
        sibling.set()
    try:
        await asyncio.wait_for(sibling.wait(), 10)
        return "2"
    except TimeoutError:
        return "1"
    finally:
        active -= 1
        if not active:
            sibling.clear()


server.run(transport, **({"host": "127.0.0.1", "port": int(sys.argv[2])} if transport != "stdio" else {}))
"""


@requires_agent
def test_native_parallel_calls_follow_the_fixture_on_disposable_transports(tmp_path):
    stub = tmp_path / "parallel_stub.py"
    stub.write_text(STUB_SERVER)
    probe = pathlib.Path(__file__).with_name("probe_mcp_parallel_calls.py")
    run = subprocess.run([AGENT_PYTHON, str(probe), str(AGENT_DIR), str(stub), str(FIXTURE)], env=isolated_env(tmp_path / ".hermes"),
                         capture_output=True, text=True, timeout=300)
    assert run.returncode == 0, run.stdout + run.stderr[-4000:]
    observed = json.loads(run.stdout.strip().splitlines()[-1])
    expected = {case["name"]: "parallel" if case["expected"]["state"] == "parallel" else "serial" for case in json.loads(FIXTURE.read_text())["cases"]}
    assert observed == expected
