"""Antigravity (agy) account limits read by the sidecar for the ``antigravity-acp`` plugin (TAL-3047).

Every credential is synthetic and every HTTP answer comes from a stub opener: nothing reaches Google or a keychain.
"""

from __future__ import annotations

import io
import json
import logging
import subprocess
import sys
import urllib.error
import urllib.parse

import pytest

from talaria_sidecar import antigravity_usage as agy

SECRETS = ("synthetic-client-secret", "synthetic-refresh-token", "synthetic-access-token")
TOKEN = {"client_id": "synthetic-client", "client_secret": SECRETS[0], "refresh_token": SECRETS[1], "project_id": "proj-1"}
DAILY, PROD = (f"{endpoint}/v1internal:" for endpoint in agy._ENDPOINTS)


class Stub:
    """A stub opener: each URL answers its JSON payload, or raises the exception given for it; unknown URLs fail."""

    def __init__(self, answers: dict):
        self.answers = answers
        self.requests: list = []

    def __call__(self, request, timeout):
        self.requests.append(request)
        answer = self.answers.get(request.full_url)
        if isinstance(answer, Exception):
            raise answer
        if answer is None:
            raise urllib.error.HTTPError(request.full_url, 404, "Not Found", {}, None)
        return io.BytesIO(json.dumps(answer).encode())

    def urls(self) -> list[str]:
        return [r.full_url for r in self.requests]


def _refusal(url: str) -> urllib.error.HTTPError:
    return urllib.error.HTTPError(url, 400, "Bad Request", {}, io.BytesIO(b'{"error":"invalid_grant"}'))


@pytest.fixture(autouse=True)
def gemini_home(tmp_path, monkeypatch):
    """A disposable GEMINI_HOME, a non-macOS host unless a test says otherwise, and no cached access token."""
    monkeypatch.setenv("GEMINI_HOME", str(tmp_path))
    monkeypatch.delenv("AGY_ACP_FORCE_FILE_STORAGE", raising=False)
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(agy, "_cached", None)
    return tmp_path


def _token_file(home, token=TOKEN) -> None:
    (home / "antigravity-acp").mkdir()
    (home / "antigravity-acp" / "acp_token.json").write_text(json.dumps(token))


def _refresh() -> dict:
    return {agy._TOKEN_URL: {"access_token": SECRETS[2], "expires_in": 3600}}


def _no_keychain(*_args, **_kwargs):
    raise AssertionError("the keychain must not be read")


def test_summary_buckets_map_to_labelled_windows_and_merge_across_endpoints(gemini_home):
    _token_file(gemini_home)
    daily = {"groups": [
        {"displayName": "Gemini models", "buckets": [
            {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.75, "resetTime": "2027-01-15T13:00:00Z"},
            {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.4, "resetTime": "2027-01-20T10:00:00+02:00"},
            {"bucketId": "gemini-old", "window": "5h", "remainingFraction": 0.1, "disabled": True},
            {"bucketId": "gemini-blank", "window": "weekly"},
        ]},
        {"displayName": "Media", "buckets": [{"bucketId": "image-gen", "window": "daily", "displayName": "Images", "remainingFraction": 1.4}]},
        {"displayName": "Partners", "buckets": [
            {"bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.9},
            {"bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 1.0},
        ]},
    ]}
    # The other endpoint reads Claude & GPT as more used and Gemini as less used: each bucket keeps its most-used reading.
    prod = {"buckets": [{"bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.5}, {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.9}]}
    stub = Stub({**_refresh(), DAILY + "retrieveUserQuotaSummary": daily, PROD + "retrieveUserQuotaSummary": prod})

    row = agy.account(open_=stub, run=_no_keychain)

    assert (row["provider"], row["title"], row["available"], row["unavailable_reason"], row["details"]) == ("antigravity-acp", "Antigravity limits", True, None, [])
    assert row["windows"] == [
        {"label": "Gemini · 5-hour", "used_percent": 25.0, "reset_at": "2027-01-15T13:00:00Z", "limit_window_seconds": 18000},
        {"label": "Gemini · Weekly", "used_percent": 60.0, "reset_at": "2027-01-20T08:00:00Z", "limit_window_seconds": 604800},
        {"label": "Media · Images", "used_percent": 0.0, "reset_at": None},
        {"label": "Claude & GPT (shared) · 5-hour", "used_percent": 50.0, "reset_at": None, "limit_window_seconds": 18000},
        {"label": "Claude & GPT (shared) · Weekly", "used_percent": 0.0, "reset_at": None, "limit_window_seconds": 604800},
    ]
    refresh = next(r for r in stub.requests if r.full_url == agy._TOKEN_URL)
    assert urllib.parse.parse_qs(refresh.data.decode()) == {"client_id": ["synthetic-client"], "client_secret": [SECRETS[0]], "refresh_token": [SECRETS[1]], "grant_type": ["refresh_token"]}
    for request in stub.requests[1:]:
        assert (request.get_method(), request.get_header("Authorization"), json.loads(request.data)) == ("POST", f"Bearer {SECRETS[2]}", {"project": "proj-1"})
    assert "fetchAvailableModels" not in " ".join(stub.urls())


def test_an_empty_summary_falls_back_to_the_model_quotas(gemini_home):
    _token_file(gemini_home, {**TOKEN, "project_id": None})
    models = {"models": {
        "gemini-3-pro": {"modelProvider": "MODEL_PROVIDER_GOOGLE", "quotaInfo": {"remainingFraction": 0.8}, "weeklyQuotaInfo": {"remainingFraction": 0.5, "resetTime": "2027-01-20T00:00:00Z"}},
        "gemini-3-flash": {"quotaInfo": {"remainingFraction": 0.6}},
        "claude-opus": {"modelProvider": "MODEL_PROVIDER_ANTHROPIC", "quotaInfo": {"remainingFraction": 0.25}},
        "mystery": {"quotaInfo": {"remainingFraction": 0.0}},
    }}
    stub = Stub({**_refresh(), DAILY + "retrieveUserQuotaSummary": {"groups": []}, PROD + "retrieveUserQuotaSummary": {},
                 DAILY + "fetchAvailableModels": models, PROD + "fetchAvailableModels": {"models": {}}})

    row = agy.account(open_=stub, run=_no_keychain)

    assert row["available"] is True
    assert [(w["label"], w["used_percent"], w.get("limit_window_seconds")) for w in row["windows"]] == [
        ("Gemini · Reported quota", 40.0, None), ("Gemini · Weekly", 50.0, 604800), ("Claude · Reported quota", 75.0, None)]
    # A credential without a project sends an empty body.
    assert {json.dumps(json.loads(r.data)) for r in stub.requests[1:]} == {"{}"}


def test_the_access_token_is_reused_until_a_minute_before_it_expires(gemini_home, monkeypatch):
    _token_file(gemini_home)
    clock = [1_000_000.0]
    monkeypatch.setattr(agy.time, "time", lambda: clock[0])
    summary = {"buckets": [{"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.5}]}
    stub = Stub({**_refresh(), DAILY + "retrieveUserQuotaSummary": summary, PROD + "retrieveUserQuotaSummary": summary})

    agy.account(open_=stub, run=_no_keychain)
    clock[0] += 3600 - 61
    agy.account(open_=stub, run=_no_keychain)
    assert stub.urls().count(agy._TOKEN_URL) == 1
    clock[0] += 2
    agy.account(open_=stub, run=_no_keychain)
    assert stub.urls().count(agy._TOKEN_URL) == 2


def test_on_macos_the_credential_comes_from_agys_keychain_item(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    calls = []

    def run(argv, **kwargs):
        calls.append((argv, kwargs["timeout"]))
        return subprocess.CompletedProcess(argv, 0, stdout=json.dumps(TOKEN) + "\n", stderr="")

    summary = {"buckets": [{"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.3}]}
    row = agy.account(open_=Stub({**_refresh(), DAILY + "retrieveUserQuotaSummary": summary}), run=run)

    assert calls == [(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity-acp", "-w"], 5.0)]
    assert (row["available"], [w["label"] for w in row["windows"]]) == (True, ["Gemini · Weekly"])


def _keychain(returncode=None, exc=None):
    def run(argv, **_kwargs):
        if exc is not None:
            raise exc
        return subprocess.CompletedProcess(argv, returncode, stdout="", stderr="security: SecKeychainSearchCopyNext failed")
    return run


@pytest.mark.parametrize(("platform", "force_files", "run", "answers", "reason"), [
    pytest.param("linux", False, _no_keychain, {}, agy.NO_SIGN_IN, id="no-token-file"),
    pytest.param("darwin", True, _no_keychain, {}, agy.NO_SIGN_IN, id="forced-file-storage"),
    pytest.param("darwin", False, _keychain(44), {}, agy.NO_SIGN_IN, id="no-keychain-item"),
    pytest.param("darwin", False, _keychain(51), {}, agy.KEYCHAIN_REFUSED, id="keychain-refused"),
    pytest.param("darwin", False, _keychain(exc=subprocess.TimeoutExpired("security", 5)), {}, agy.KEYCHAIN_REFUSED, id="keychain-timeout"),
    pytest.param("file", False, _no_keychain, {agy._TOKEN_URL: _refusal(agy._TOKEN_URL)}, agy.READ_FAILED, id="refresh-refused"),
    pytest.param("file", False, _no_keychain, _refresh(), agy.READ_FAILED, id="quota-endpoints-fail"),
])
def test_an_unreadable_quota_says_why_and_never_discloses_a_credential(gemini_home, monkeypatch, caplog, platform, force_files, run, answers, reason):
    if platform == "file":
        _token_file(gemini_home)
    else:
        monkeypatch.setattr(sys, "platform", platform)
    if force_files:
        monkeypatch.setenv("AGY_ACP_FORCE_FILE_STORAGE", "1")
    caplog.set_level(logging.DEBUG, logger="talaria_sidecar.antigravity_usage")

    row = agy.account(open_=Stub(answers), run=run)

    assert (row["available"], row["unavailable_reason"], row["windows"]) == (False, reason, [])
    for secret in SECRETS:
        assert secret not in json.dumps(row) and secret not in caplog.text
