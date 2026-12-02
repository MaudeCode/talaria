"""Stop requests target only the selected session's work; completion remains Agent-owned."""
from contextlib import nullcontext
from io import BytesIO
import json
from types import ModuleType, SimpleNamespace
import sys

import pytest

from conftest import requires_agent
from talaria_sidecar.methods import Registry, process
from talaria_sidecar.rpc import RpcServer
from test_process_delivery import _agent


@pytest.fixture
def stop_rpc(monkeypatch, tmp_path):
    monkeypatch.setattr(process, 'scoped_home', lambda home: nullcontext(home))
    registry = Registry(SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    process.register(registry)

    def call(process_id, session_id='owner'):
        output = BytesIO()
        rpc = RpcServer(registry.methods, stdout=output)
        rpc._dispatch({'id': 1, 'method': 'process.stop', 'params': {'profile_home': str(tmp_path), 'session_id': session_id, 'process_id': process_id}})
        return json.loads(output.getvalue())
    return call


def test_stop_registered_process_and_preserve_completion(monkeypatch, stop_rpc):
    proc = SimpleNamespace(id='proc_1', session_key='owner', exited=False)
    killed = []
    def kill(pid, **kwargs):
        killed.append((pid, kwargs))
        proc.exited = True
        return {'status': 'killed'}
    monkeypatch.setattr(process, '_registry', lambda: SimpleNamespace(get=lambda pid: proc if pid == proc.id else None, kill_process=kill))
    assert stop_rpc('proc_1').get('result') == {'outcome': 'stopped'}
    assert killed == [('proc_1', {'consume_output': False})]
    assert stop_rpc('proc_1').get('result') == {'outcome': 'not_running'}
    assert stop_rpc('proc_1', 'foreign').get('result') == {'outcome': 'not_found'}
    assert stop_rpc('missing').get('result') == {'outcome': 'not_found'}
    assert len(killed) == 1


def test_stop_delegation_interrupts_only_its_children(monkeypatch, stop_rpc):
    monkeypatch.setattr(process, '_registry', lambda: None)
    monkeypatch.setattr(process, '_ledger_rows', lambda home, ids: [{'delegation_id': 'd1', 'origin_ui_session_id': 'owner', 'state': 'running'}] if ids == ['owner'] else [])
    monkeypatch.setattr(process, '_live_delegations', lambda: {'d1': {'origin_ui_session_id': 'owner'}})
    api = ModuleType('tools.delegate_tool_registry')
    api.list_active_subagents = lambda: [
        {'subagent_id': 'sa1', 'delegation_id': 'd1', 'owner_agent_session_id': 'owner'},
        {'subagent_id': 'sa2', 'delegation_id': 'd1', 'owner_agent_session_id': 'owner'},
        {'subagent_id': 'other', 'delegation_id': 'd2', 'owner_agent_session_id': 'owner'},
        {'subagent_id': 'foreign', 'delegation_id': 'd1', 'owner_agent_session_id': 'foreign'},
    ]
    interrupted = []
    api.interrupt_subagent = lambda sid: interrupted.append(sid) or True
    monkeypatch.setitem(sys.modules, 'tools.delegate_tool_registry', api)
    assert stop_rpc('d1').get('result') == {'outcome': 'stopped'}
    assert interrupted == ['sa1', 'sa2']
    assert stop_rpc('d1', 'foreign').get('result') == {'outcome': 'not_found'}
    api.list_active_subagents = lambda: []
    assert stop_rpc('d1').get('result') == {'outcome': 'not_running'}


def test_failed_kill_is_not_reported_as_stopped(monkeypatch, stop_rpc):
    monkeypatch.setattr(process, '_registry', lambda: SimpleNamespace(get=lambda pid: SimpleNamespace(session_key='owner', exited=False), kill_process=lambda *a, **kw: {'status': 'error', 'error': 'still alive'}))
    reply = stop_rpc('proc_1')
    assert 'error' in reply
    assert 'still alive' in reply['error']['message']


@requires_agent
def test_split_delegation_never_interrupts_sibling_unit(hermes_home):
    result = _agent(hermes_home, """
from types import SimpleNamespace
from talaria_sidecar.methods import process
try:
    from agent.subagents import registry
except ModuleNotFoundError as exc:
    if exc.name != "agent.subagents":
        raise
    from tools import delegate_tool_registry as registry

unit = {"delegation_id": "call-1", "dispatched_at": time.time(), "status": "running",
        "session_key": "owner", "origin_ui_session_id": "owner", "task_indexes": [1, 2]}
ad._persist_dispatch(unit)
ad._records["call-1"] = unit
interrupted = []
for index, owner in [(0, "owner"), (1, "owner"), (2, "owner"), (2, "foreign"), (3, "owner")]:
    sid = f"sa-{index}-{owner}"
    child = SimpleNamespace(interrupt=lambda _message=None, *, sid=sid: interrupted.append(sid))
    registry._register_subagent({"subagent_id": sid, "agent": child, "delegation_id": "call",
                                 "owner_agent_session_id": owner})
print(json.dumps({"outcome": process.stop(HOME, "owner", "call-1"), "interrupted": interrupted}))
""")
    assert json.loads(result.splitlines()[-1]) == {
        "outcome": "stopped",
        "interrupted": ["sa-1-owner", "sa-2-owner"],
    }


def test_finished_delegation_does_not_interrupt_live_roster(monkeypatch, stop_rpc):
    monkeypatch.setattr(process, '_registry', lambda: None)
    monkeypatch.setattr(process, '_ledger_rows', lambda home, ids: [{'delegation_id': 'done', 'state': 'completed'}])
    assert stop_rpc('done').get('result') == {'outcome': 'not_running'}


def test_partial_interrupt_is_an_error_and_attempts_every_child(monkeypatch, stop_rpc):
    monkeypatch.setattr(process, '_registry', lambda: None)
    monkeypatch.setattr(process, '_ledger_rows', lambda home, ids: [{'delegation_id': 'd1', 'state': 'running'}])
    monkeypatch.setattr(process, '_live_delegations', lambda: {'d1': {'origin_ui_session_id': 'owner'}})
    api = ModuleType('tools.delegate_tool_registry')
    api.list_active_subagents = lambda: [{'subagent_id': sid, 'delegation_id': 'd1', 'owner_agent_session_id': 'owner'} for sid in ['sa1', 'sa2']]
    interrupted = []
    api.interrupt_subagent = lambda sid: interrupted.append(sid) or sid != 'sa1'
    monkeypatch.setitem(sys.modules, 'tools.delegate_tool_registry', api)
    assert 'error' in stop_rpc('d1')
    assert interrupted == ['sa1', 'sa2']


@pytest.mark.parametrize('split', [False, True])
def test_stop_compressed_session_uses_the_dispatch_parent(monkeypatch, stop_rpc, split):
    # Web retains 'owner', while the Agent and its children execute on a compression continuation.
    unit_id, call_id = ('call-1', 'call') if split else ('d1', 'd1')
    monkeypatch.setattr(process, '_registry', lambda: None)
    monkeypatch.setattr(process, '_ledger_rows', lambda home, ids: [{'delegation_id': unit_id, 'state': 'running'}] if ids == ['owner'] else [])
    monkeypatch.setattr(process, '_live_delegations', lambda: {unit_id: {
        'origin_ui_session_id': 'owner', 'parent_session_id': 'compression-tip-at-dispatch',
        **({'task_indexes': [1]} if split else {}),
    }})
    api = ModuleType('tools.delegate_tool_registry')
    api.list_active_subagents = lambda: [
        {'subagent_id': 'sa-1-abcd', 'delegation_id': call_id, 'owner_agent_session_id': 'compression-tip-at-dispatch'},
        {'subagent_id': 'sa-2-abcd', 'delegation_id': call_id, 'owner_agent_session_id': 'foreign'},
        {'subagent_id': 'sa-3-abcd', 'delegation_id': 'another-call', 'owner_agent_session_id': 'compression-tip-at-dispatch'},
    ]
    interrupted = []
    api.interrupt_subagent = lambda sid: interrupted.append(sid) or True
    monkeypatch.setitem(sys.modules, 'tools.delegate_tool_registry', api)
    assert stop_rpc(unit_id).get('result') == {'outcome': 'stopped'}
    assert interrupted == ['sa-1-abcd']
