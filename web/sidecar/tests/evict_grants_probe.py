"""Run on the Agent interpreter: evict a session's cached agent the way model switch/truncate and delete/clear do.

Prints one JSON line: whether an "allow for session" grant and a parked approval survive a cache-only eviction (idle
and during a live run), whether the live run keeps its cached agent, and what a delete/clear eviction leaves behind.
"""

from __future__ import annotations

import json
import os
import sys
import types

sys.path.append(sys.argv[1])

from tools import approval  # noqa: E402

from approval_entry_fixture import park_approval  # noqa: E402
from talaria_sidecar.methods import Registry, chat  # noqa: E402

SID = "evict-probe"
PATTERN = "recursive delete"
registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
chat.register(registry)
evict = registry.methods["chat.evict_agent"]
out: dict = {}

# Model switch / truncate on an idle session.
approval.approve_session(SID, PATTERN)
chat._AGENT_CACHE[SID] = (object(), "sig", os.environ["HERMES_HOME"])
out["idle_evicted"] = evict(None, {"session_id": SID})["evicted"]
out["grant_after_switch"] = approval.is_approved(SID, PATTERN)

# Model switch while a turn is parked on an approval.
parked = park_approval(SID, "pending-for-eviction", [PATTERN])
chat._AGENT_CACHE[SID] = (object(), "sig", os.environ["HERMES_HOME"])
run = chat._Run("evict-stream", SID, None)
chat._RUNS["evict-stream"], chat._RUNS_BY_SESSION[SID] = run, "evict-stream"
out["live_evicted"] = evict(None, {"session_id": SID})["evicted"]
out["live_agent_cached"] = SID in chat._AGENT_CACHE
out["pending_after_switch"] = [entry["request_id"] for entry in approval.list_gateway_approvals(SID)]
out["parked_after_switch"] = not parked.event.is_set()
run.finished.set()
chat._RUNS.pop("evict-stream"), chat._RUNS_BY_SESSION.pop(SID)

# Delete / clear ends the session's approval state.
out["clear_evicted"] = evict(None, {"session_id": SID, "clear_session": True})["evicted"]
out["grant_after_clear"] = approval.is_approved(SID, PATTERN)
out["pending_after_clear"] = approval.list_gateway_approvals(SID)
out["released_without_approval"] = parked.event.is_set() and parked.result is None
print(json.dumps(out))
