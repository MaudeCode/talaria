"""Seed a native gateway approval that the sidecar can list, resolve or clear."""

from unittest.mock import patch


def park_approval(session_id, request_id, pattern_keys):
    from approval import gateway_wait
    from tools import approval

    entry = gateway_wait._ApprovalEntry({"request_id": request_id, "pattern_keys": pattern_keys})
    approval._gateway_queues.setdefault(session_id, []).append(entry)
    return entry


def patch_elicitation_consent(answer):
    from approval import prompt

    return patch.object(prompt, "request_elicitation_consent", side_effect=answer)
