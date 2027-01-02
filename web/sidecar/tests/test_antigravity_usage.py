"""Antigravity (agy) account limits read through the official ``agy usage --json`` for the ``antigravity-acp`` plugin
(TAL-3047). A stand-in ``subprocess.run`` answers as the CLI: no agy launch, no network, no account."""

from __future__ import annotations

import json
import subprocess

import pytest

from conftest import patch_subprocess_run
from talaria_sidecar import antigravity_usage as agy

# `agy usage --json` 1.5.22 output, as recorded by T3 Code (descriptions trimmed), plus a non-window bucket.
USAGE_OUTPUT = {
    "conversation_id": "", "status": "SUCCESS", "response": "",
    "command": {"name": "usage", "data": {"groups": [
        {"name": "Gemini Models", "buckets": [
            {"id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 0.4, "reset_time": "2026-12-08T06:54:52Z"},
            {"id": "gemini-5h", "name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 0, "reset_time": "2026-12-02T22:37:12+02:00"},
            {"id": "gemini-blank", "window": "5h"},
        ]},
        {"name": "Claude and GPT models", "buckets": [
            {"id": "3p-5h", "name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z"},
            {"id": "3p-images", "name": "Images", "window": "daily", "remaining_fraction": 1.5},
        ]},
    ]}},
}


class FakeAgy:
    """Answers each ``subprocess.run`` with one CLI result, or raises it, and records how it was launched."""

    def __init__(self, returncode=0, stdout="", stderr="", raises=None):
        self.result, self.raises, self.calls = (returncode, stdout, stderr), raises, []

    def __call__(self, argv, **kwargs):
        self.calls.append((argv, kwargs))
        if self.raises is not None:
            raise self.raises
        return subprocess.CompletedProcess(argv, self.result[0], stdout=self.result[1], stderr=self.result[2])


@pytest.fixture
def home(tmp_path, monkeypatch):
    """A disposable home with an executable ``~/.local/bin/agy``, a sidecar secret in the environment, and no cached read."""
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("OPENAI_API_KEY", "sk-synthetic-sidecar-secret")
    monkeypatch.setattr(agy, "_cached", None)
    binary = tmp_path / ".local" / "bin" / "agy"
    binary.parent.mkdir(parents=True)
    binary.write_text("#!/bin/sh\nexit 99\n")
    binary.chmod(0o755)
    return tmp_path


def _run(monkeypatch, fake: FakeAgy) -> dict:
    patch_subprocess_run(monkeypatch, agy, fake)
    return agy.account()


def test_agy_usage_maps_each_group_bucket_to_a_labelled_window(home, monkeypatch):
    fake = FakeAgy(stdout=json.dumps(USAGE_OUTPUT))

    row = _run(monkeypatch, fake)

    assert {k: row[k] for k in ("provider", "title", "available", "unavailable_reason", "details")} == {
        "provider": "antigravity-acp", "title": "Antigravity limits", "available": True, "unavailable_reason": None, "details": []}
    assert row["windows"] == [
        {"label": "Gemini Models · Weekly", "used_percent": 60.0, "reset_at": "2026-12-08T06:54:52Z", "limit_window_seconds": 604800},
        {"label": "Gemini Models · 5-hour", "used_percent": 100.0, "reset_at": "2026-12-02T20:37:12Z", "limit_window_seconds": 18000},
        # An untouched bucket reports the Unix epoch: its window has not started.
        {"label": "Claude and GPT models · 5-hour", "used_percent": 0.0, "reset_at": None, "limit_window_seconds": 18000},
        {"label": "Claude and GPT models · Images", "used_percent": 0.0, "reset_at": None},
    ]
    [(argv, kwargs)] = fake.calls
    assert argv == [str(home / ".local" / "bin" / "agy"), "usage", "--json"]
    # The CLI never self-updates during a read and never sees the sidecar's provider keys.
    assert kwargs["env"]["AGY_CLI_DISABLE_AUTO_UPDATE"] == "true" and "OPENAI_API_KEY" not in kwargs["env"]
    assert (kwargs["env"]["HOME"], kwargs["timeout"], kwargs["stdin"]) == (str(home), 30.0, subprocess.DEVNULL)


def test_one_read_answers_every_poll_for_five_minutes(home, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(agy.time, "monotonic", lambda: clock[0])
    fake = FakeAgy(stdout=json.dumps(USAGE_OUTPUT))
    patch_subprocess_run(monkeypatch, agy, fake)

    first = agy.account()
    first["windows"].clear()  # a caller's edit never reaches the cached reading
    clock[0] += 299
    assert len(agy.account()["windows"]) == 4
    assert len(fake.calls) == 1
    clock[0] += 1
    agy.account()
    assert len(fake.calls) == 2


@pytest.mark.parametrize(("fake", "reason"), [
    pytest.param(FakeAgy(1, stderr="Error: Please sign in to view account usage."), agy.SIGN_IN, id="signed-out"),
    pytest.param(FakeAgy(2, stderr='Error: unexpected argument "usage".'), agy.UPDATE, id="before-1.5.22"),
    pytest.param(FakeAgy(3, stderr="Error: quota service unavailable for kilian@example.com"), agy.READ_FAILED, id="other-failure"),
    pytest.param(FakeAgy(raises=subprocess.TimeoutExpired("agy", 30)), agy.READ_FAILED, id="timeout"),
    pytest.param(FakeAgy(stdout="not json"), agy.READ_FAILED, id="unreadable-output"),
    pytest.param(FakeAgy(stdout=json.dumps({**USAGE_OUTPUT, "status": "ERROR"})), agy.READ_FAILED, id="unsuccessful-status"),
    pytest.param(FakeAgy(stdout=json.dumps({"status": "SUCCESS", "command": {"name": "usage", "data": {"groups": []}}})), agy.READ_FAILED, id="no-buckets"),
])
def test_an_unreadable_limit_says_why_without_echoing_the_cli(home, monkeypatch, caplog, fake, reason):
    row = _run(monkeypatch, fake)

    assert (row["available"], row["unavailable_reason"], row["windows"]) == (False, reason, [])
    assert "example.com" not in caplog.text


def test_without_agy_on_the_server_nothing_launches(home, monkeypatch):
    (home / ".local" / "bin" / "agy").unlink()
    monkeypatch.setenv("PATH", str(home))
    fake = FakeAgy()

    row = _run(monkeypatch, fake)

    assert (row["available"], row["unavailable_reason"], fake.calls) == (False, agy.NOT_INSTALLED, [])
