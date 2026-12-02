"""Seed a native gateway approval that the sidecar can list, resolve or clear."""

from importlib import import_module

from tools import approval

from talaria_sidecar.runtime import moved_agent_module


def park_approval(session_id, request_id, pattern_keys):
    # agent-shim: pre-module-move-test-imports
    gateway_wait = import_module(moved_agent_module("approval.gateway_wait", "tools.approval_gateway_wait"))
    entry = gateway_wait._ApprovalEntry({"request_id": request_id, "pattern_keys": pattern_keys})
    approval._gateway_queues.setdefault(session_id, []).append(entry)
    return entry
