"""TAL-1357: ``plugins.off_peak_status`` reads an enabled plugin's own off-peak status command, and nothing else."""

from __future__ import annotations

import json

import pytest

from conftest import fake_module, load_schema, validate
from talaria_sidecar.methods import commands

STATUS = {
    "pencere": "peak", "gelecek_pencere": "off-peak", "gelecek_gecis_utc": "2026-12-21T18:00:00+00:00",
    "kuyruk": {"onaylı": 1, "onay_bekleyen": 3, "toplam": 9}, "kuyruk_hata": None,
    "kalemler": [{"id": "q1", "metin": "private queued prompt"}], "kuyruk_dosyasi": "/home/user/.hermes/offpeak-bekci/kuyruk.md",
}


def _plugins(monkeypatch: pytest.MonkeyPatch, commands_table: dict, hooks: list) -> None:
    fake_module(monkeypatch, "hermes_cli.plugins", get_plugin_commands=lambda: commands_table, resolve_plugin_command_result=lambda result: result)
    fake_module(monkeypatch, "hermes_cli.plugin_command_dispatch", invoke_plugin_command=lambda handler, arg, **_context: handler(arg))
    monkeypatch.setattr(commands, "_fire_pre_command", lambda *args, **kwargs: hooks.append(args))


def test_the_named_plugins_status_command_answers_its_window_and_counts_only(monkeypatch: pytest.MonkeyPatch) -> None:
    hooks: list = []
    args: list = []
    _plugins(monkeypatch, {"offpeak-durum": {"plugin": "offpeak-bekci", "handler": lambda arg: args.append(arg) or json.dumps(STATUS)}}, hooks)
    result = commands.off_peak_status("offpeak-bekci")
    assert result == {"state": "ok", "status": {
        "window": "peak", "next_window": "off-peak", "next_change_at": "2026-12-21T18:00:00+00:00", "pending": 3, "approved": 1, "queue_error": False}}
    assert validate(result, load_schema("plugins.off_peak_status")) == []
    assert args == ["json"]
    assert hooks == []


@pytest.mark.parametrize("table", [{}, {"offpeak-durum": {"plugin": "impostor", "handler": lambda arg: json.dumps(STATUS)}}])
def test_a_missing_plugin_or_another_plugins_command_is_absent(monkeypatch: pytest.MonkeyPatch, table: dict) -> None:
    _plugins(monkeypatch, table, [])
    assert commands.off_peak_status("offpeak-bekci") == {"state": "absent", "status": None}
    assert commands.off_peak_status("unknown-plugin") == {"state": "absent", "status": None}


@pytest.mark.parametrize("handler", [lambda arg: "not json", lambda arg: json.dumps([1]), lambda arg: (_ for _ in ()).throw(RuntimeError("boom"))])
def test_a_failing_or_non_object_answer_is_failed(monkeypatch: pytest.MonkeyPatch, handler) -> None:
    _plugins(monkeypatch, {"offpeak-durum": {"plugin_key": "offpeak-bekci", "handler": handler}}, [])
    assert commands.off_peak_status("offpeak-bekci") == {"state": "failed", "status": None}


def test_a_plugin_discovery_that_raises_is_failed_not_absent(monkeypatch: pytest.MonkeyPatch) -> None:
    def broken() -> dict:
        raise RuntimeError("discovery failed")
    fake_module(monkeypatch, "hermes_cli.plugins", get_plugin_commands=broken, resolve_plugin_command_result=lambda result: result)
    assert commands.off_peak_status("offpeak-bekci") == {"state": "failed", "status": None}
