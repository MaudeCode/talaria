"""Generate a state.db snapshot of two safety-refused chats as a released, unmodified Agent stores them (TAL-2057).

Usage: <agent-python> generate-content-refused.py <agent-checkout>
No model calls, account data or live store; fixed IDs and clock make the fixture reproducible. Both refusals are written by the
Agent's own storage interface: `retained` by the owner retention a current build runs after a refused turn
(`messages.retain_refused_turn_for_display`), `repaired` by the one-time repair a writable store open runs on a chat an older
build locked (`legacy_refusal`, keyed on the `failed_turn` boundary that build wrote).
"""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from unittest.mock import patch

agent = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(agent))
with tempfile.TemporaryDirectory(prefix="tal2057-content-refused-") as home:
    os.environ["HERMES_HOME"] = home
    from persistence.conversation.messages import NewMessage, TranscriptRead, TranscriptView
    from persistence.conversation.sessions import NewSession
    from persistence_assembly import open_persistence, profile_scope
    from agent.turn_failure_copy import CONTENT_REFUSED_NOTICE, FAILED_TURN_DISPLAY_KIND
    from hermes_cli.version_info import get_version_info

    path = Path(home) / "state.db"
    scope = profile_scope(home=Path(home))
    answered = [{"role": "user", "content": "Plan the trip"}, {"role": "assistant", "content": "Here is the plan."}]

    def append(store, sid, messages, prefix):
        for i, msg in enumerate(messages, 1):
            store.messages.append(sid, NewMessage.from_live({**msg, "timestamp": 999 + i, "message_uid": f"{prefix}-{i}"}))

    with closing(open_persistence(scope, eager=True)) as store:
        with patch("time.time", return_value=1000):
            store.sessions.create(NewSession(session_id="retained", source="cli"))
            store.sessions.create(NewSession(session_id="repaired", source="cli"))
        # A current build flushed the refused ask at turn start, then its owner retains it for display only.
        append(store, "retained", [*answered, {"role": "user", "content": "The refused ask"}], "retained")
        boundary = store.messages.read_transcript("retained", TranscriptRead())[-1].as_wire_row()["id"]
        assert store.messages.retain_refused_turn_for_display("retained", notice=CONTENT_REFUSED_NOTICE, boundary_row_id=boundary)
        # An older build closed the refused turn with a failed-turn boundary naming the refusal, and left it in the context.
        legacy = {"role": "assistant", "content": "Your request was not processed. Send it again if you still want me to carry it out.",
                  "display_kind": FAILED_TURN_DISPLAY_KIND, "display_metadata": {"error_surface": {"code": "content_policy_blocked"}}}
        append(store, "repaired", [*answered, {"role": "user", "content": "The refused ask"}, legacy], "repaired")
    # The repair runs when a writable store opens; this store marked itself repaired when it was created, so let it look again.
    with sqlite3.connect(path) as conn:
        conn.execute("DELETE FROM state_meta WHERE key LIKE 'legacy_refusal_repair%'")
    with closing(open_persistence(scope, eager=True)) as store:
        # A surface showing either chat reads its display rows, which indexes the refused ask for read-only readers.
        for sid in ("retained", "repaired"):
            rows = store.messages.read_transcript(sid, TranscriptRead(view=TranscriptView.DISPLAY))
            assert [row.as_wire_row()["content"] for row in rows][-1] == "The refused ask"

    def sql_value(value):
        if value is None:
            return "NULL"
        if isinstance(value, bytes):
            return f"X'{value.hex()}'"
        if isinstance(value, str):
            return "'" + value.replace("'", "''") + "'"
        return repr(value)

    with sqlite3.connect(path) as conn:
        repaired = conn.execute("SELECT display_kind FROM messages WHERE session_id = 'repaired' AND content = 'The refused ask'").fetchone()
        assert repaired == ("content_refused",), repaired
        tables = ("sessions", "messages", "system_prompts")
        definitions = [row[0] for row in conn.execute("SELECT sql FROM sqlite_master WHERE tbl_name IN (?, ?, ?) AND type IN ('table', 'index') AND sql IS NOT NULL ORDER BY type DESC, name", tables)]
        inserts = [f'INSERT INTO "{table}" VALUES({",".join(sql_value(v) for v in row)});' for table in tables for row in conn.execute(f'SELECT * FROM "{table}" ORDER BY rowid')]
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=agent, text=True).strip()
    fixture = {"agentRevision": revision, "agentRelease": f"v{get_version_info().base_version}", "notice": CONTENT_REFUSED_NOTICE,
               "schema": (";\n".join(definitions) + ";").splitlines(), "inserts": inserts}
    Path(__file__).with_name("content-refused.json").write_text(json.dumps(fixture, indent=2) + "\n")
