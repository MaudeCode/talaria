"""Seed a native gateway approval that the sidecar can list, resolve or clear."""

from importlib import import_module
from unittest.mock import patch

from talaria_sidecar.runtime import agent_module, moved_agent_module


def park_approval(session_id, request_id, pattern_keys):
    from tools import approval

    # agent-shim: pre-module-move-test-imports
    gateway_wait = import_module(moved_agent_module("approval.gateway_wait", "tools.approval_gateway_wait"))
    entry = gateway_wait._ApprovalEntry({"request_id": request_id, "pattern_keys": pattern_keys})
    approval._gateway_queues.setdefault(session_id, []).append(entry)
    return entry


def patch_elicitation_consent(answer):
    # agent-shim: pre-module-move-test-imports
    prompt = agent_module("approval.prompt", "tools.approval_prompt")
    return patch.object(prompt, "request_elicitation_consent", side_effect=answer)
