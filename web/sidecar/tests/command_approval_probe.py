"""Real Agent approval prompts answered through ``approval.respond``, with in-memory config IO.

No commands execute. Each prompt is raised by the Agent's own gate on a waiting thread, which applies the answer; the
sidecar only delivers it. The save boundary deterministically interleaves a revocation after the Agent has captured
the grants it is about to save.
"""

import contextlib
import os
import queue
import sys
import threading
from pathlib import Path
from types import SimpleNamespace

sys.path.append(sys.argv[1])
os.environ["HERMES_GATEWAY_SESSION"] = "1"

from hermes_constants import hermes_home_key
from hermes_cli import config
from tools import approval
from tools.approval_context import set_current_session_key
from talaria_sidecar import home
from talaria_sidecar.methods import Registry, chat
from approval_entry_fixture import park_approval

# Keep real context-local home binding; credentials, terminals and processes are unrelated.
home._secret_scope = home._terminal_scope = lambda value, *_args, **_kwargs: contextlib.nullcontext(value)
home._recover_processes = lambda _: None
base = Path(os.environ["HERMES_HOME"])
named = base / "profiles" / "named"
# Can discard the owner's unsaved work, so every supported Agent offers it neither session nor always.
ONE_SHOT = "osascript -e 'tell application \"TextEdit\" to quit saving no'"
disk = {}
fail_write = False


def read():
    return {"approvals": {"mode": "manual"}, "command_allowlist": sorted(disk.get(hermes_home_key(), set()))}


def write(value):
    if fail_write:
        raise OSError("synthetic persistence failure")
    disk[hermes_home_key()] = set(value["command_allowlist"])


config.load_config = config.load_config_readonly = read
config.save_config = write
registry = Registry(SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
chat.register(registry)
respond = registry.methods["approval.respond"]


def seed(profile, patterns):
    with home.scoped_home(profile):
        disk[hermes_home_key()] = set(patterns)
        approval.load_permanent_allowlist()


def saved(profile):
    with home.scoped_home(profile):
        return set(disk[hermes_home_key()])


def revoke(profile, key):
    with home.scoped_home(profile):
        disk[hermes_home_key()].remove(key)


def approved(profile, sid, key):
    with home.scoped_home(profile):
        return approval.is_approved(sid, key)


class Prompt:
    """One prompt the Agent raised in ``sid``, whose tool call waits on its own thread as a turn's does."""

    def __init__(self, profile, sid, rule, command=None):
        self.profile, self.sid, self.key, self.result = profile, sid, f"plugin_rule:{rule}", {}
        raised = queue.Queue()
        approval.register_gateway_notify(sid, raised.put)

        def call():
            set_current_session_key(sid)
            with home.scoped_home(profile):
                self.result.update(approval.check_all_command_guards(command, "local") if command
                                   else approval.request_tool_approval("tool", rule, rule_key=rule))

        self.thread = threading.Thread(target=call, daemon=True)
        self.thread.start()
        self.data = raised.get(timeout=20)
        if command:
            self.key = self.data["pattern_key"]

    def finish(self):
        self.thread.join(20)
        assert not self.thread.is_alive(), f"{self.key} still waits after its answer"
        return self.result

    def answer(self, choice="always"):
        assert reply(self.profile, self.sid, self.data["request_id"], choice) == {"ok": True, "resolved": 1, "choice": choice}
        assert self.finish()["approved"] is True, self.result


def reply(profile, sid, rid, choice):
    return respond(None, {"profile_home": str(profile), "session_id": sid, "request_id": rid, "choice": choice})


# The answer itself grants nothing: no tool call waits on these requests, so nothing has accepted it yet.
seed(named, {"ls *"})
for choice in ("session", "always"):
    parked = park_approval("unheard", choice, [f"{choice} *"])
    assert reply(named, "unheard", choice, choice)["resolved"] == 1
    assert parked.result == choice and parked.event.is_set()
    assert not approved(named, "unheard", f"{choice} *"), f"{choice} granted before the Agent accepted the answer"
    assert saved(named) == {"ls *"}

# A prompt that offers neither session nor always runs once, whatever an older client answers.
for choice in ("session", "always"):
    once = Prompt(named, f"one-shot-{choice}", "", ONE_SHOT)
    assert once.data["allow_session"] is once.data["allow_permanent"] is False
    once.answer(choice)
    assert not approved(named, once.sid, once.key), f"{choice} outlived a one-shot prompt"
    assert saved(named) == {"ls *"}

# A session answer covers its own chat only.
session = Prompt(named, "session", "session")
session.answer("session")
assert approved(named, "session", session.key) and not approved(named, "observer", session.key)
assert saved(named) == {"ls *"}

# A revocation that lands while Always is being saved stays revoked, in the answering profile only.
seed(base, {"launch-only"})
seed(named, {"rm -rf build", "ls *"})
chosen, untouched = Prompt(named, "chosen", "chosen"), Prompt(named, "chosen", "other")
save = approval.save_permanent_allowlist


def revoke_then_save(grants):
    approval.save_permanent_allowlist = save
    revoke(named, "rm -rf build")
    # The Agent syncs the allowlist from disk on every check.
    assert not approval.is_approved("observer", "rm -rf build")
    save(grants)


approval.save_permanent_allowlist = revoke_then_save
chosen.answer()
assert approval.save_permanent_allowlist is save, "the Agent never saved the grant"
assert saved(named) == {"ls *", chosen.key}, f"revoked grant restored: {saved(named)}"
assert not approved(named, "observer", "rm -rf build")
assert approved(named, "observer", chosen.key)
assert untouched.thread.is_alive() and not approved(named, "chosen", untouched.key)
assert saved(base) == {"launch-only"} and not approved(base, "observer", chosen.key)
assert reply(named, "chosen", untouched.data["request_id"], "deny")["resolved"] == 1
assert untouched.finish()["approved"] is False

# Revoking an Always reaches the chat that gave it exactly when it does for an answer the Agent took itself: at once
# since v1.1.0, which stopped adding a session grant beside the permanent one.
native = Prompt(named, "native", "native")
assert approval.resolve_gateway_approval("native", "always", request_id=native.data["request_id"]) == 1
assert native.finish()["approved"] is True
for prompt in (chosen, native):
    revoke(named, prompt.key)
assert approved(named, "chosen", chosen.key) == approved(named, "native", native.key), "revoked Always survives in its chat"

# Two chats wait at once; both grants persist.
first, second = Prompt(named, "first", "first"), Prompt(named, "second", "second")
first.answer()
second.answer()
assert saved(named) == {"ls *", first.key, second.key}

# Native best-effort persistence keeps the explicit grant in memory after an IO failure.
fail_write = True
failed = Prompt(named, "failed", "failed")
failed.answer()
assert failed.key not in saved(named)
assert approved(named, "observer", failed.key)
fail_write = False
retry = Prompt(named, "retry", "retry")
retry.answer()
assert {failed.key, retry.key} <= saved(named)
print("unaccepted answers, one-shot prompts, revocation, profile isolation, two chats and persistence failure passed")
