"""Generate state.db rows for a steer stored with the turn's prompt in `content`, as a released, unmodified Agent stores them (TAL-2947).

Usage: <agent-python> generate-steer-sidecar.py <agent-checkout>
No model calls, account data or live store; fixed IDs and clock make the fixture reproducible. A steer written while the
current-turn anchor sat on it carries the opening prompt and its timestamp in `content` and the steer marker only in its
`api_content` sidecar (Agent #132165). `current` is that turn as this build stores it, `compacted` adds a mid-turn compaction
whose kept tail copies the steer, and `legacy` rewrites the steer to the prompt's display identity and slot, as a build before
the sidecar was keyed stored it (the Agent's own `_as_the_old_build_stored_it`).
"""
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
with tempfile.TemporaryDirectory(prefix="tal2947-steer-") as home, patch("time.time", return_value=1000), patch("uuid.uuid4", lambda: next(uids)):
    os.environ["HERMES_HOME"] = home
    from persistence_assembly import open_persistence, profile_scope
    from persistence.conversation.messages import ConversationRequest, NewMessage
    from persistence.conversation.sessions import NewSession
    from agent.prompt_builder import format_steer_marker, STEER_DISPLAY_KIND
    from hermes_cli.version_info import get_version_info

    prompt, steer = "Run the migration", "Skip the backfill"
    store = open_persistence(profile_scope(home=Path(home)))

    def seed(sid):
        store.sessions.create(NewSession(session_id=sid, source="cli"))
        rows = [{"role": "user", "content": prompt, "timestamp": 1000},
                {"role": "assistant", "content": "", "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}], "timestamp": 1001},
                {"role": "tool", "tool_call_id": "call_1", "content": "Schema v2", "timestamp": 1002},
                {"role": "user", "content": prompt, "api_content": format_steer_marker(steer).lstrip(), "display_kind": STEER_DISPLAY_KIND, "timestamp": 1000},
                {"role": "assistant", "content": "Migrated without the backfill.", "timestamp": 1003}]
        for i, msg in enumerate(rows):
            store.messages.append(sid, NewMessage.from_live({**msg, "message_uid": f"{sid}-{i + 1}"}))

    for sid in ("current", "compacted", "legacy"):
        seed(sid)
    # A mid-turn compaction whose protected tail carries the steer and the reply: their originals are archived, copies written.
    live = [m.as_openai_message() for m in store.messages.read_conversation("compacted", ConversationRequest(include_row_ids=True))]
    with patch("time.time", return_value=2000):
        store.messages.compact("compacted", [NewMessage.from_live(m) for m in [{"role": "assistant", "content": "[CONTEXT COMPACTION] Migration underway.", "_compressed_summary": True, "message_uid": "compacted-summary"}, *live[-2:]]])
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
        (identity, order), = conn.execute("SELECT display_identity, display_order FROM messages WHERE session_id = 'legacy' AND display_kind IS NULL AND role = 'user'")
        conn.execute("UPDATE messages SET display_identity = ?, display_order = ? WHERE session_id = 'legacy' AND display_kind = ?", (identity, order, STEER_DISPLAY_KIND))
        definitions = [row[0] for row in conn.execute("SELECT sql FROM sqlite_master WHERE tbl_name IN (?, ?, ?) AND type IN ('table', 'index') AND sql IS NOT NULL ORDER BY type DESC, name", tables)]
        inserts = [f'INSERT INTO "{table}" VALUES({",".join(sql_value(v) for v in row)});' for table in tables for row in conn.execute(f'SELECT * FROM "{table}"')]
    fixture = {"agentRevision": revision, "agentRelease": f"v{get_version_info().base_version}", "prompt": prompt, "steer": steer,
               "schema": (";\n".join(definitions) + ";").splitlines(), "inserts": inserts}
    Path(__file__).with_name("steer-sidecar.json").write_text(json.dumps(fixture, indent=2) + "\n")
