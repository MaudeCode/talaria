"""RpcServer dispatch in-process: no Agent checkout needed."""

from __future__ import annotations

import io
import json
import os
import threading
import pytest

from talaria_sidecar.errors import CANCELLED, Cancelled
from talaria_sidecar.rpc import RpcServer


@pytest.mark.parametrize('max_calls', [1, 2, 64])
def test_unanswered_commands_leave_capacity_for_clarification_replies(max_calls):
    release, replied = threading.Event(), threading.Event()
    requests = [{'jsonrpc': '2.0', 'id': n, 'method': 'commands.exec', 'params': {'profile_home': f'/profile/{n}'}} for n in range(64)]
    requests.append({'jsonrpc': '2.0', 'id': 'answer', 'method': 'clarify.respond'})
    output = io.BytesIO()
    server = RpcServer({'commands.exec': lambda ctx, params: release.wait(5), 'clarify.respond': lambda ctx, params: {'ok': True}},
                       stdin=io.BytesIO(b''.join(json.dumps(r).encode() + b'\n' for r in requests)), stdout=output, max_calls=max_calls)
    write = server._write

    def observe(message):
        write(message)
        if message.get('id') == 'answer':
            replied.set()

    server._write = observe
    try:
        server.serve_forever()
        assert replied.wait(3)
        replies = {json.loads(raw)['id']: json.loads(raw) for raw in output.getvalue().splitlines()}
        assert replies['answer'].get('result') == {'ok': True}, replies['answer']
        busy = [r for r in replies.values() if r.get('error', {}).get('data', {}).get('condition') == 'sidecar_busy']
        assert len(busy) >= 56
    finally:
        release.set()


def test_dispatch_is_bounded_and_cancel_still_reaches_a_running_call() -> None:
    release = threading.Event()
    started = threading.Semaphore(0)

    def slow(ctx, params):
        started.release()
        while not ctx.cancelled:
            if release.wait(0.05):
                return {"done": params["n"]}
        raise Cancelled()

    requests = [{"jsonrpc": "2.0", "id": n, "method": "slow", "params": {"n": n}} for n in range(3)]
    requests.append({"jsonrpc": "2.0", "id": "c", "method": "rpc.cancel", "params": {"id": 1}})
    stdin = io.BytesIO(b"".join(json.dumps(line).encode() + b"\n" for line in requests))
    stdout = io.BytesIO()
    server = RpcServer({"slow": slow}, stdin=stdin, stdout=stdout, max_calls=2)
    reader = threading.Thread(target=server.serve_forever, daemon=True)
    reader.start()
    assert started.acquire(timeout=5) and started.acquire(timeout=5)
    reader.join(5)
    assert not reader.is_alive()

    def replies_so_far() -> dict:
        return {json.loads(raw)["id"]: json.loads(raw) for raw in stdout.getvalue().splitlines()}

    pause = threading.Event()
    for _ in range(100):
        if {1, 2, "c"} <= set(replies_so_far()):
            break
        pause.wait(0.05)
    release.set()
    for _ in range(100):
        replies = replies_so_far()
        if len(replies) == 4:
            break
        pause.wait(0.05)
    assert replies[2]["error"]["data"] == {"condition": "sidecar_busy"}
    assert replies[0]["result"] == {"done": 0}
    assert replies[1]["error"]["code"] == CANCELLED
    assert replies["c"]["result"] == {"cancelled": True}


def test_a_released_slot_admits_the_next_call() -> None:
    read_fd, write_fd = os.pipe()
    stdout = io.BytesIO()
    server = RpcServer({"ping": lambda ctx, params: {"ok": True}}, stdin=os.fdopen(read_fd, "rb"), stdout=stdout, max_calls=1)
    reader = threading.Thread(target=server.serve_forever, daemon=True)
    reader.start()
    pause = threading.Event()
    for n in range(3):
        # Wait for the previous call to hand its slot back before sending the next one.
        for _ in range(100):
            if server._slots.acquire(blocking=False):
                server._slots.release()
                break
            pause.wait(0.02)
        os.write(write_fd, json.dumps({"jsonrpc": "2.0", "id": n, "method": "ping"}).encode() + b"\n")
        for _ in range(100):
            if f'"id":{n}' in stdout.getvalue().decode():
                break
            pause.wait(0.02)
    os.close(write_fd)
    reader.join(5)
    replies = [json.loads(raw) for raw in stdout.getvalue().splitlines()]
    assert [r["result"] for r in replies] == [{"ok": True}] * 3


def test_a_cancel_read_immediately_after_the_call_still_finds_it() -> None:
    """Registration happens on the reader thread, so a cancel that follows the request in the same buffer is never `not_active`."""
    seen: list[bool] = []

    def waits_for_cancel(ctx, params):
        for _ in range(200):
            if ctx.cancelled:
                break
            threading.Event().wait(0.01)
        seen.append(ctx.cancelled)
        return {"cancelled": ctx.cancelled}

    for _ in range(20):
        requests = [{"jsonrpc": "2.0", "id": 1, "method": "slow"}, {"jsonrpc": "2.0", "id": "c", "method": "rpc.cancel", "params": {"id": 1}}]
        stdin = io.BytesIO(b"".join(json.dumps(line).encode() + b"\n" for line in requests))
        stdout = io.BytesIO()
        server = RpcServer({"slow": waits_for_cancel}, stdin=stdin, stdout=stdout)
        server.serve_forever()
        for _ in range(300):
            replies = {json.loads(raw)["id"]: json.loads(raw) for raw in stdout.getvalue().splitlines()}
            if len(replies) == 2:
                break
            threading.Event().wait(0.01)
        assert replies["c"]["result"] == {"cancelled": True}
        assert replies[1]["result"] == {"cancelled": True}
    assert all(seen)


def test_a_result_that_is_not_json_becomes_an_error_answer_instead_of_a_dropped_line() -> None:
    requests = [{"jsonrpc": "2.0", "id": 7, "method": "nan"}]
    stdin = io.BytesIO(b"".join(json.dumps(line).encode() + b"\n" for line in requests))
    stdout = io.BytesIO()
    server = RpcServer({"nan": lambda ctx, params: {"value": float("nan")}}, stdin=stdin, stdout=stdout)
    server.serve_forever()
    for _ in range(100):
        replies = [json.loads(raw) for raw in stdout.getvalue().splitlines()]
        if replies:
            break
        threading.Event().wait(0.01)
    assert replies[0]["id"] == 7 and replies[0]["error"]["code"] == -32603
    assert "JSON" in replies[0]["error"]["message"]


def test_shutdown_wakes_an_open_input_reader_and_flushes_its_final_reply() -> None:
    read_fd, write_fd = os.pipe()
    waiting, release = threading.Event(), threading.Event()
    pipe = os.fdopen(read_fd, 'rb')
    class Input:
        reads = 0
        def readline(self):
            self.reads += 1
            if self.reads == 2:
                waiting.set()
            return pipe.readline()
    def shutdown(ctx, params):
        assert release.wait(5)
        ctx.server.request_shutdown(exit_code=3)
        return {'ok': True}
    output = io.BytesIO()
    server = RpcServer({'runtime.handshake': shutdown}, stdin=Input(), stdout=output)
    result = []
    reader = threading.Thread(target=lambda: result.append(server.serve_forever()), daemon=True)
    reader.start()
    try:
        os.write(write_fd, b'{"jsonrpc":"2.0","id":7,"method":"runtime.handshake"}\n')
        assert waiting.wait(5), 'reader never waited for another input line'
        release.set()
        reader.join(1)
        assert not reader.is_alive(), 'shutdown must not wait for the caller to close stdin'
        assert result == [3]
        assert json.loads(output.getvalue())['result'] == {'ok': True}
    finally:
        release.set()
        os.close(write_fd)
        reader.join(5)
        pipe.close()


def test_unbuffered_input_preserves_a_large_utf8_frame_across_os_reads() -> None:
    read_fd, write_fd = os.pipe()
    output = io.BytesIO()
    text = 'synthetic-🌲\n' * 30000
    server = RpcServer({'echo': lambda ctx, params: {'length': len(params['text']), 'matches': params['text'] == text}},
                       stdin=os.fdopen(read_fd, 'rb'), stdout=output, max_calls=1)
    reader = threading.Thread(target=server.serve_forever, daemon=True)
    reader.start()
    with os.fdopen(write_fd, 'wb') as pipe:
        pipe.write(json.dumps({'jsonrpc': '2.0', 'id': 8, 'method': 'echo', 'params': {'text': text}}, ensure_ascii=False).encode() + b'\n')
    reader.join(5)
    for _ in range(100):
        if output.getvalue():
            break
        threading.Event().wait(.01)
    assert json.loads(output.getvalue())['result'] == {'length': len(text), 'matches': True}


def test_a_huge_request_body_parses_on_its_worker_so_the_next_call_is_answered_first(monkeypatch) -> None:
    """A multi-MB chat.start history must not hold up a request that arrives while it parses (TAL-1228).

    Decoding is real. ``gil`` stands for the interpreter lock CPython's C JSON scanner keeps for one whole call, and
    answering also needs it. Each call over the chat.start text holds it; before its second call, the decoder parks
    until models.list is answered. A parse that walks the body in several calls on its worker lets the answer in
    between; one call over the whole body, or a parse on the reader, answers only after the body has decoded.
    """
    real_raw_decode = json.JSONDecoder.raw_decode
    gil = threading.Lock()
    decoding, yielded, answered, replied = threading.Event(), threading.Event(), threading.Event(), threading.Event()
    order: list[str] = []
    history = [{'role': 'tool', 'tool_call_id': f'call-{n}', 'content': [{'type': 'text', 'text': f'line {n}'}]} for n in range(3)]
    big = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'chat.start', 'params': {'session_id': 'synthetic', 'conversation_history': history},
                      'trace_id': '22222222-2222-4222-8222-222222222222'})
    small = json.dumps({'jsonrpc': '2.0', 'id': 2, 'method': 'models.list', 'params': {}})

    def gated_raw_decode(self, text, idx=0):
        if len(text) != len(big):
            return real_raw_decode(self, text, idx)
        if decoding.is_set() and not yielded.is_set():
            yielded.set()
            answered.wait(10)  # the decoder yields here, between its first two scanner calls
        with gil:
            decoding.set()
            decoded = real_raw_decode(self, text, idx)
            order.append('scan')
        return decoded

    def models_list(ctx, params):
        with gil:
            return {'models': []}

    read_fd, write_fd = os.pipe()
    output = io.BytesIO()
    server = RpcServer({'chat.start': lambda ctx, params: {'turns': len(params['conversation_history'])}, 'models.list': models_list},
                       stdin=os.fdopen(read_fd, 'rb'), stdout=output)
    write = server._write

    def observe(message):
        write(message)
        if message.get('id') == 2:
            order.append('answered')
            answered.set()
        if len(output.getvalue().splitlines()) == 2:
            replied.set()

    server._write = observe
    reader = threading.Thread(target=server.serve_forever, daemon=True)
    monkeypatch.setattr(json.JSONDecoder, 'raw_decode', gated_raw_decode)
    try:
        reader.start()
        with os.fdopen(write_fd, 'wb') as pipe:
            pipe.write((big + '\n').encode())
            pipe.flush()
            assert decoding.wait(10)  # models.list arrives once the chat.start body is being parsed
            pipe.write((small + '\n').encode())
        assert replied.wait(10)
        reader.join(10)
    finally:
        monkeypatch.undo()
    replies = {json.loads(raw)['id']: json.loads(raw) for raw in output.getvalue().splitlines()}
    assert replies[1]['result'] == {'turns': 3}
    assert replies[2]['result'] == {'models': []}
    assert 'scan' in order[order.index('answered') + 1:], f'models.list was answered only after the chat.start body decoded: {order}'


def _serve_lines(lines: list[bytes], methods: dict) -> list[dict]:
    stdout = io.BytesIO()
    RpcServer(methods, stdin=io.BytesIO(b''.join(line + b'\n' for line in lines)), stdout=stdout).serve_forever()
    for _ in range(300):
        replies = [json.loads(raw) for raw in stdout.getvalue().splitlines()]
        if len(replies) == len(lines):
            break
        threading.Event().wait(0.01)
    return replies


def test_malformed_bodies_answer_the_standard_errors_under_the_best_known_id() -> None:
    lines = [
        b'{"jsonrpc":"2.0","id":1,"method":"echo","params":{"broken":',  # routed by its head, parsed on the worker
        b'not json',
        b'{"jsonrpc":"1.0","id":3,"method":"echo"}',
        b'{"jsonrpc":"2.0","id":4,"method":"echo","params":{},"method":"other"}',  # body disagrees with its routing head
        b'{"jsonrpc":"2.0","params":{"method":"nested","id":0},"id":5,"method":"echo"}',  # head after params: full parse
    ]
    replies = {r['id']: r for r in _serve_lines(lines, {'echo': lambda ctx, params: {'params': params}})}
    assert replies[1]['error']['code'] == -32700
    assert replies[None]['error']['code'] == -32700
    assert replies[3]['error']['code'] == -32600
    assert replies[4]['error']['code'] == -32600
    assert replies[5]['result'] == {'params': {'method': 'nested', 'id': 0}}


def test_an_unknown_method_and_a_cancel_of_an_inactive_call_answer_without_a_handler() -> None:
    lines = [b'{"jsonrpc":"2.0","id":1,"method":"nope.nothing"}', b'{"jsonrpc":"2.0","id":2,"method":"rpc.cancel","params":{"id":12345}}']
    replies = {r['id']: r for r in _serve_lines(lines, {})}
    assert replies[1]['error']['code'] == -32601
    assert replies[2]['result'] == {'cancelled': False, 'reason': 'not_active'}


def test_a_routed_chat_start_keeps_the_trace_and_session_identity_from_its_body(caplog) -> None:
    import logging
    caplog.set_level(logging.INFO)
    trace = '33333333-3333-4333-8333-333333333333'
    line = json.dumps({'jsonrpc': '2.0', 'id': 9, 'method': 'chat.start', 'params': {'session_id': 'synthetic'}, 'trace_id': trace}).encode()
    assert _serve_lines([line], {'chat.start': lambda ctx, params: {'status': 'completed'}})[0]['result'] == {'status': 'completed'}
    for _ in range(300):  # the terminal record follows the reply
        records = [json.loads(r.message) for r in caplog.records if r.message.startswith('{"event":"chat_start_timing"')]
        if records:
            break
        threading.Event().wait(0.01)
    assert [(r['trace_id'], r['rpc_id'], 'session_key' in r) for r in records] == [(trace, 9, True)]


@pytest.mark.parametrize('line', [
    '{"jsonrpc":"2.0","id":1,"method":"m","params":{"a":[1,2.5,-3e2,true,false,null],"b":{"c":[{"d":"\\u00e9\\n"}],"e":[]},"f":{}}}',
    ' { "id" : "x" , "params" : { "h" : [ [ [ 1 ] , { } ] , "s" ] , "dup" : 1 , "dup" : 2 } } ',
    '{"params":{"n":NaN,"i":-Infinity,"deep":[[[[[[{"k":[1]}]]]]]]}}',
    '[{"a":1},[2,[3]],"t"]',
    '"just a string"',
    '{"params":{"emoji":"🌲","esc":"\\ud83c\\udf32"}}',
])
def test_the_yielding_decoder_matches_json_loads(line) -> None:
    from talaria_sidecar.rpc import _loads_yielding
    assert _loads_yielding(line.encode()) == json.loads(line) or line.find('NaN') >= 0
    if 'NaN' in line:
        assert json.dumps(_loads_yielding(line.encode())) == json.dumps(json.loads(line))


@pytest.mark.parametrize('line', [
    '{"params":{"a":1,}}', '{"params":[1,]}', '{"params":{"a" 1}}', '{"params":{a:1}}', '{"params":[1 2]}',
    '{"params":{"a":1}} x', '{"params":{"a":"\x01"}}', '{"params":{"a":[1}}', '{"params":', '', '{"id":1}{"id":2}',
])
def test_the_yielding_decoder_rejects_what_json_loads_rejects(line) -> None:
    from talaria_sidecar.rpc import _loads_yielding
    with pytest.raises(ValueError):
        json.loads(line)
    with pytest.raises(ValueError):
        _loads_yielding(line.encode())


def test_an_idle_loop_rarely_wakes_and_still_cancels_and_shuts_down_promptly(monkeypatch) -> None:
    """TAL-1746: the idle loop polled its input queue 10x/s; input and shutdown now both arrive on the queue."""
    import queue
    from types import SimpleNamespace

    from talaria_sidecar import rpc

    class SimulatedQueue(queue.Queue):
        """Each empty timed wait returns at once and advances a simulated clock by its timeout, ending after 5 s."""

        waits = 0
        elapsed = 0.0

        def get(self, block=True, timeout=None):
            if timeout is not None and self.empty():
                type(self).waits += 1
                type(self).elapsed += timeout
                if type(self).elapsed >= 5:
                    return None
                raise queue.Empty
            return super().get(block, timeout)

    # Open inputs that never send a line: one per server, since a finished loop's reader thread keeps reading its own.
    (idle_read, idle_write), (read_fd, write_fd) = os.pipe(), os.pipe()
    idle, pipe = os.fdopen(idle_read, 'rb'), os.fdopen(read_fd, 'rb')
    try:
        monkeypatch.setattr(rpc, 'queue', SimpleNamespace(Queue=SimulatedQueue, Empty=queue.Empty, Full=queue.Full))
        RpcServer({}, stdin=idle, stdout=io.BytesIO()).serve_forever()
        assert SimulatedQueue.waits <= 10
        monkeypatch.undo()

        class BackstopFreeQueue(queue.Queue):
            """The loop's 1 s backstop never fires: a timed wait lasts until an item arrives. Reports the loop parking
            again once it has taken the cancel."""

            def get(self, block=True, timeout=None):
                if cancel_taken.is_set() and self.empty():
                    parked.set()
                item = super().get(block)
                if item and b'rpc.cancel' in item:
                    cancel_taken.set()
                return item

        started, cancelled, cancel_taken, parked = threading.Event(), threading.Event(), threading.Event(), threading.Event()

        def slow(ctx, params):
            started.set()
            if ctx.cancel_event.wait(10):
                cancelled.set()
            raise Cancelled()

        monkeypatch.setattr(rpc, 'queue', SimpleNamespace(Queue=BackstopFreeQueue, Empty=queue.Empty, Full=queue.Full))
        server = RpcServer({'slow': slow}, stdin=pipe, stdout=io.BytesIO())
        result = []
        reader = threading.Thread(target=lambda: result.append(server.serve_forever()), daemon=True)
        reader.start()
        os.write(write_fd, b'{"jsonrpc":"2.0","id":1,"method":"slow"}\n')
        assert started.wait(10)
        os.write(write_fd, b'{"jsonrpc":"2.0","id":"c","method":"rpc.cancel","params":{"id":1}}\n')
        assert cancelled.wait(10), 'the cancel never reached the parked loop'
        assert parked.wait(10)  # the loop is idle again, parked in its queue wait
        server.request_shutdown(exit_code=4)
        reader.join(10)
        assert not reader.is_alive(), 'shutdown must wake the parked loop without its backstop'
        assert result == [4]
    finally:
        os.close(idle_write)
        os.close(write_fd)
        idle.close()
        pipe.close()
