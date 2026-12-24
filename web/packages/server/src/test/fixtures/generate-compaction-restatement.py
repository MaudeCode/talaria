"""Generate state.db rows for the model-only text compaction leaves on user rows, as a released, unmodified Agent stores them:
a request re-stated mid-turn (TAL-2818) and the continuation marker, alone or merged into a prompt (TAL-2946).

Usage: <agent-python> generate-compaction-restatement.py <agent-checkout>
No model calls, account data or live store; fixed IDs and clock make the fixture reproducible. Every row is written by the
Agent's own store from the Agent's own compressor helpers: `_reappend_inflight_user_task` re-states the cut request
(a standalone user row for `plain` and `parts`, after a user carrier's end marker for `summary-tail`), and a second
compaction merges its summary into the re-stated row for `carrier-prior`. `lookalike` is a person typing the frame.
"""
import copy
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from unittest.mock import patch
import uuid

agent = Path(sys.argv[1]).resolve()
revision = subprocess.check_output(["git", "-C", str(agent), "rev-parse", "HEAD"], text=True).strip()
sys.path.insert(0, str(agent))
uids = (uuid.UUID(int=n) for n in range(1, 1000))
with tempfile.TemporaryDirectory(prefix="tal2818-restatement-") as home, patch("time.time", return_value=1000), patch("uuid.uuid4", lambda: next(uids)):
    os.environ["HERMES_HOME"] = home
    from persistence_assembly import open_persistence, profile_scope
    from persistence.conversation.messages import ConversationRequest, NewMessage
    from persistence.conversation.sessions import NewSession
    from agent.context_compressor import ContextCompressor, SUMMARY_PREFIX, _SUMMARY_END_MARKER
    from hermes_cli.version_info import get_version_info
    from session_rules.turns import _INFLIGHT_TASK_REPLAY_HEADER

    request = "  Inspect every shard\n    and keep the indentation.  "
    image = {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}
    store = open_persistence(profile_scope(home=Path(home)))
    compressor = ContextCompressor.__new__(ContextCompressor)
    compressor.quiet_mode, compressor._summary_has_user_turn = True, True

    def conversation(sid):
        return [m.as_openai_message() for m in store.messages.read_conversation(sid, ConversationRequest(include_row_ids=True))]

    def seed(sid, ask):
        store.sessions.create(NewSession(session_id=sid, source="cli"))
        rows = [{"role": "user", "content": "Older request"}, {"role": "assistant", "content": "Older request done."}, {"role": "user", "content": ask},
                {"role": "assistant", "content": "", "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}]},
                {"role": "tool", "tool_call_id": "call_1", "content": "Shard one"}]
        for i, msg in enumerate(rows):
            msg.update(timestamp=1000 + i, message_uid=f"{sid}-{i + 1}")
            store.messages.append(sid, NewMessage.from_live(msg))

    def compact(sid, carrier, inflight, tail, clock):
        compacted = compressor._reappend_inflight_user_task([carrier, *tail], inflight)
        with patch("time.time", return_value=clock):
            store.messages.compact(sid, [NewMessage.from_live(m) for m in compacted])

    def summary(sid, role, text, clock):
        return {"role": role, "content": f"{SUMMARY_PREFIX}\n{text}\n\n{_SUMMARY_END_MARKER}", "_compressed_summary": True, "message_uid": f"{sid}-summary-{clock}"}

    for sid, ask, role in (("plain", request, "assistant"), ("parts", [{"type": "text", "text": request}, image], "assistant"),
                           ("summary-tail", request, "user"), ("carrier-prior", request, "assistant")):
        seed(sid, ask)
        history = conversation(sid)
        compact(sid, summary(sid, role, "Shards in progress.", 2000), history[2], copy.deepcopy(history[-2:]), 2000)
    # A later compaction folds its summary into the re-stated row (the kept tail) and re-states the request after it.
    restated = conversation("carrier-prior")[-1]
    carrier = copy.deepcopy(restated)
    carrier.pop("timestamp", None)
    compressor._merge_summary_into_tail_row(carrier, f"{SUMMARY_PREFIX}\nShards still in progress.", "user", False)
    compact("carrier-prior", carrier, restated, [], 3000)
    # A person typing the frame text is not a re-statement.
    store.sessions.create(NewSession(session_id="lookalike", source="cli"))
    lookalike = f"{_INFLIGHT_TASK_REPLAY_HEADER}\n{request}"
    store.messages.append("lookalike", NewMessage.from_live({"role": "user", "content": lookalike, "timestamp": 1000, "message_uid": "lookalike-1"}))
    # TAL-2946: builds before Agent v1.0.0 put the compactor's continuation marker after a finished reply, in either wording
    # (`marker`, `legacy-marker`), and a later compaction's alternation repair merged it into the next user row (`merged`).
    # `quoted` is a person quoting the marker. The Agent's own test of the stored shape writes the same rows.
    from agent.context_compressor import COMPRESSION_CONTINUATION_USER_CONTENT
    from session_rules.turns import _LEGACY_COMPRESSION_CONTINUATION_USER_CONTENT, _merge_consecutive_users
    prompt = "  Any shards left?\n    Keep the indentation."
    quoted = f"Why does the chat say \"{COMPRESSION_CONTINUATION_USER_CONTENT}\"?"
    for sid, marker in (("marker", COMPRESSION_CONTINUATION_USER_CONTENT), ("legacy-marker", _LEGACY_COMPRESSION_CONTINUATION_USER_CONTENT),
                        ("merged", COMPRESSION_CONTINUATION_USER_CONTENT), ("quoted", None)):
        store.sessions.create(NewSession(session_id=sid, source="cli"))
        for i, msg in enumerate(({"role": "user", "content": "Older request"}, {"role": "assistant", "content": "Older request done."})):
            store.messages.append(sid, NewMessage.from_live({**msg, "timestamp": 1000 + i, "message_uid": f"{sid}-{i + 1}"}))
        rows = [summary(sid, "user", "Older request handled.", 2000), {"role": "assistant", "content": "Older request done.", "timestamp": 1001, "message_uid": f"{sid}-2"},
                *([{"role": "user", "content": marker, "timestamp": 2000, "message_uid": f"{sid}-marker"}] if marker else []),
                {"role": "user", "content": quoted if sid == "quoted" else prompt, "timestamp": 2001, "message_uid": f"{sid}-3"},
                {"role": "assistant", "content": "No shards left.", "timestamp": 2002, "message_uid": f"{sid}-4"}]
        if sid == "merged":
            rows, _ = _merge_consecutive_users(rows)
            # Agent v1.1.1 keeps the marker a row of its own; stored chats still hold the merged row older releases wrote.
            if len(rows) != 4:
                sys.exit("this Agent no longer merges the marker into the prompt; record from v1.1.0")
        with patch("time.time", return_value=2000):
            store.messages.compact(sid, [NewMessage.from_live(m) for m in rows])
    store.close()

    def sql_value(value):
        if value is None:
            return "NULL"
        if isinstance(value, bytes):
            return f"X'{value.hex()}'"
        if isinstance(value, str):
            # sqlite3.iterdump uses quote(), which truncates the Agent's NUL-prefixed structured content.
            if "\0" in value:
                return f"CAST(X'{value.encode().hex()}' AS TEXT)"
            return "'" + value.replace("'", "''") + "'"
        return repr(value)

    tables = ("sessions", "messages", "system_prompts")
    with sqlite3.connect(Path(home) / "state.db") as conn:
        definitions = [row[0] for row in conn.execute("SELECT sql FROM sqlite_master WHERE tbl_name IN (?, ?, ?) AND type IN ('table', 'index') AND sql IS NOT NULL ORDER BY type DESC, name", tables)]
        inserts = [f'INSERT INTO "{table}" VALUES({",".join(sql_value(v) for v in row)});' for table in tables for row in conn.execute(f'SELECT * FROM "{table}"')]
    fixture = {"agentRevision": revision, "agentRelease": f"v{get_version_info().base_version}", "request": request, "lookalike": lookalike,
               "prompt": prompt, "quoted": quoted, "markers": [COMPRESSION_CONTINUATION_USER_CONTENT, _LEGACY_COMPRESSION_CONTINUATION_USER_CONTENT],
               "schema": (";\n".join(definitions) + ";").splitlines(), "inserts": inserts}
    Path(__file__).with_name("compaction-restatement.json").write_text(json.dumps(fixture, indent=2) + "\n")
