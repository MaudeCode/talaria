"""``report_export.*`` (TAL-3242): the Agent's bundled report_export helper, run without ever building its environment."""

from __future__ import annotations

import pathlib
import subprocess

import pytest

from conftest import SidecarProcess, fake_module, patch_subprocess_run, requires_agent
from talaria_sidecar.errors import RpcError
from talaria_sidecar.methods import report_export


def test_an_agent_without_the_helper_is_unsupported_and_runs_nothing(monkeypatch: pytest.MonkeyPatch, tmp_path: pathlib.Path) -> None:
    """Agent v1.0.4 and older bundle no ``report_export.py``: preflight says so and no process starts."""
    fake_module(monkeypatch, "hermes_constants", get_bundled_skills_dir=lambda default: tmp_path / "skills")
    fake_module(monkeypatch, "hermes_cli._startup_fast", project_root_str=lambda: str(tmp_path))
    patch_subprocess_run(monkeypatch, report_export, lambda *a, **k: pytest.fail("no helper process may start"))
    assert report_export.preflight(None, {}) == {"supported": False, "unavailable_codes": {}}
    with pytest.raises(RpcError) as refused:
        report_export.plan(None, {"report": str(tmp_path / "r.md"), "base_dir": str(tmp_path), "formats": ["md"]})
    assert refused.value.data["condition"] == "report_export_unsupported"


@requires_agent
def test_markdown_exports_without_building_the_documents_environment(handshaken: SidecarProcess, hermes_home: pathlib.Path, tmp_path: pathlib.Path) -> None:
    """The supported Agent's real helper and ``pm.environment_python``: with no documents environment, Markdown is
    ready, Word and PDF read ``documents_env_missing``, nothing builds it, and an export writes ``<stem>-export/<stem>.md``."""
    home = str(hermes_home)
    assert handshaken.result("report_export.preflight", {"profile_home": home}) == {
        "supported": True, "unavailable_codes": {"docx": "documents_env_missing", "pdf": "documents_env_missing"}}
    report = tmp_path / "findings.md"
    report.write_text("# Findings\n\nExported by Talaria.\n", encoding="utf-8")
    out_dir = tmp_path / "findings-export"
    job = {"profile_home": home, "report": str(report), "base_dir": str(tmp_path), "formats": ["md", "docx", "pdf"]}
    assert handshaken.result("report_export.plan", job)["writes"] == ["findings.md", "findings.export.json"]
    result = handshaken.result("report_export.export", {**job, "out_dir": str(out_dir)})
    assert result["ok"], result
    assert result["outputs"]["md"]["path"] == str(out_dir / "findings.md")
    assert (out_dir / "findings.md").read_text(encoding="utf-8") == report.read_text(encoding="utf-8")
    assert not (hermes_home / "environments" / "documents").exists()
