"""``config.env_catalog`` and ``config.env_write`` credential lifecycle (TAL-2660)."""

from __future__ import annotations

import json
import os
import pathlib
import subprocess

from conftest import AGENT_DIR, AGENT_PYTHON, SIDECAR_ROOT, SidecarProcess, isolated_env, requires_agent


@requires_agent
def test_env_catalog_returns_sections_and_boundaries_without_secrets(handshaken: SidecarProcess, hermes_home: pathlib.Path) -> None:
    secret = "sk-synthetic-catalog-secret-987654"
    (hermes_home / ".env").write_text(f"OPENROUTER_API_KEY={secret}\nCUSTOM_SYNTHETIC_KEY={secret}\n", encoding="utf-8")
    message, _ = handshaken.call("config.env_catalog", {"profile_home": str(hermes_home)})
    assert "result" in message, message
    result = message["result"]
    serialized = json.dumps(result)
    assert secret not in serialized
    by_key = {row["key"]: row for row in result["entries"]}
    assert by_key["OPENROUTER_API_KEY"]["category"] == "provider"
    assert by_key["OPENROUTER_API_KEY"]["is_password"] is True
    assert by_key["OPENROUTER_API_KEY"]["channel_managed"] is False
    assert by_key["EXA_API_KEY"]["category"] == "tool"
    assert by_key["NOTION_API_KEY"]["category"] == "skill"
    assert by_key["SUDO_PASSWORD"]["category"] == "setting"
    assert by_key["TELEGRAM_BOT_TOKEN"]["channel_managed"] is True
    assert "TELEGRAM_BOT_TOKEN" in result["channel_managed_keys"]
    assert "TELEGRAM_" in result["channel_managed_prefixes"]
    assert "LD_PRELOAD" in result["denylisted_keys"]
    assert "HERMES_HOME" in result["denylisted_keys"]
    assert "LD_" in result["denylisted_prefixes"]
    assert result["managed_install"] is False


@requires_agent
def test_env_catalog_reports_administrator_managed_keys_without_values(hermes_home: pathlib.Path, tmp_path: pathlib.Path) -> None:
    managed = tmp_path / "managed"
    managed.mkdir()
    admin_secret = "sk-admin-pinned-secret-555555"
    (managed / ".env").write_text(f"PINNED_ADMIN_API_KEY={admin_secret}\n", encoding="utf-8")
    proc = SidecarProcess(hermes_home, env={"HERMES_MANAGED_DIR": str(managed)})
    try:
        from talaria_sidecar import SIDECAR_RPC_VERSION

        proc.result("runtime.handshake", {"rpc_version": SIDECAR_RPC_VERSION})
        result = proc.result("config.env_catalog", {"profile_home": str(hermes_home)})
    finally:
        proc.close()
    assert "PINNED_ADMIN_API_KEY" in result["managed_keys"]
    assert admin_secret not in json.dumps(result)


@requires_agent
def test_env_write_lifecycle_reconciles_mirrors_pool_and_model_cache(handshaken: SidecarProcess, hermes_home: pathlib.Path) -> None:
    old_key = "sk-old-synthetic-openai-1111"
    new_key = "sk-new-synthetic-openai-2222"
    (hermes_home / ".env").write_text(f"OPENAI_API_KEY={old_key}\n", encoding="utf-8")
    (hermes_home / "config.yaml").write_text(
        f"model:\n  provider: openai\n  api_key: {old_key}\n",
        encoding="utf-8",
    )
    (hermes_home / "auth.json").write_text(
        json.dumps(
            {
                "credential_pool": {
                    "openai-api": [
                        {"id": "env-openai", "source": "env:OPENAI_API_KEY", "access_token": old_key, "auth_type": "api_key"},
                        {"id": "manual-openai", "source": "manual", "access_token": "sk-manual-keep-9999", "auth_type": "api_key"},
                    ]
                }
            }
        ),
        encoding="utf-8",
    )
    (hermes_home / "provider_models_cache.json").write_text(
        json.dumps({"openai-api": {"models": ["gpt-stale"], "fetched_at": 9999999999}}),
        encoding="utf-8",
    )

    rotated = handshaken.result(
        "config.env_write",
        {"profile_home": str(hermes_home), "updates": {"OPENAI_API_KEY": new_key}, "lifecycle": True},
    )
    assert rotated["changed"] is True
    assert f"OPENAI_API_KEY={new_key}" in (hermes_home / ".env").read_text(encoding="utf-8").splitlines()
    assert new_key in (hermes_home / "config.yaml").read_text(encoding="utf-8")
    assert old_key not in (hermes_home / "config.yaml").read_text(encoding="utf-8")
    auth_after_rotate = json.loads((hermes_home / "auth.json").read_text(encoding="utf-8"))
    pool_after_rotate = auth_after_rotate["credential_pool"]["openai-api"]
    assert old_key not in json.dumps(auth_after_rotate)
    assert any(entry.get("source") == "env:OPENAI_API_KEY" for entry in pool_after_rotate)
    assert any(entry.get("source") == "manual" and entry.get("access_token") == "sk-manual-keep-9999" for entry in pool_after_rotate)
    cache_after_rotate = json.loads((hermes_home / "provider_models_cache.json").read_text(encoding="utf-8"))
    assert "openai-api" not in cache_after_rotate

    # Re-seed model cache to prove removal also clears it alongside pool and config mirrors.
    (hermes_home / "provider_models_cache.json").write_text(
        json.dumps({"openai-api": {"models": ["gpt-after-rotate"], "fetched_at": 9999999999}}),
        encoding="utf-8",
    )

    removed = handshaken.result(
        "config.env_write",
        {"profile_home": str(hermes_home), "updates": {"OPENAI_API_KEY": None}, "lifecycle": True},
    )
    assert removed["changed"] is True
    assert removed["removed_keys"] == ["OPENAI_API_KEY"]
    assert "OPENAI_API_KEY=" not in (hermes_home / ".env").read_text(encoding="utf-8")
    assert new_key not in (hermes_home / "config.yaml").read_text(encoding="utf-8")
    auth_after_remove = json.loads((hermes_home / "auth.json").read_text(encoding="utf-8"))
    pool_after_remove = auth_after_remove["credential_pool"]["openai-api"]
    assert not any(entry.get("source") == "env:OPENAI_API_KEY" for entry in pool_after_remove)
    assert any(entry.get("source") == "manual" and entry.get("access_token") == "sk-manual-keep-9999" for entry in pool_after_remove)
    cache_after_remove = json.loads((hermes_home / "provider_models_cache.json").read_text(encoding="utf-8"))
    assert "openai-api" not in cache_after_remove

    # Duplicate removal is a clean no-op with empty removed_keys.
    duplicate = handshaken.result(
        "config.env_write",
        {"profile_home": str(hermes_home), "updates": {"OPENAI_API_KEY": None}, "lifecycle": True},
    )
    assert duplicate["changed"] is False
    assert duplicate["removed_keys"] == []


@requires_agent
def test_env_write_refuses_display_mask_sentinels_and_denylisted_keys(handshaken: SidecarProcess, hermes_home: pathlib.Path) -> None:
    path = hermes_home / ".env"
    original = b"CUSTOM_SERVICE_VAR=real-synthetic-value-1234\n"
    path.write_bytes(original)
    params = {"profile_home": str(hermes_home)}
    for sentinel in ("«redacted:real...1234»", "***", "[REDACTED]"):
        message, _ = handshaken.call("config.env_write", {**params, "updates": {"CUSTOM_SERVICE_VAR": sentinel}, "lifecycle": True})
        assert message["error"]["data"]["condition"] == "env_write_refused", (sentinel, message)
    for blocked in ("LD_PRELOAD", "HERMES_HOME", "HERMES_YOLO_MODE"):
        message, _ = handshaken.call("config.env_write", {**params, "updates": {blocked: "synthetic-val"}, "lifecycle": True})
        assert message["error"]["data"]["condition"] == "env_write_refused", (blocked, message)
    assert path.read_bytes() == original


@requires_agent
def test_env_write_lifecycle_never_publishes_into_os_environ(hermes_home: pathlib.Path) -> None:
    script = """
import os, sys
sys.path.insert(0, sys.argv[1])
from pathlib import Path
from talaria_sidecar.methods.config import env_write
home = Path(os.environ["HERMES_HOME"])
env_write(home, {"OPENAI_API_KEY": "sk-isolated-synthetic-1234"}, lifecycle=True)
assert "OPENAI_API_KEY" not in os.environ
env_write(home, {"OPENAI_API_KEY": None}, lifecycle=True)
assert "OPENAI_API_KEY" not in os.environ
"""
    result = subprocess.run(
        [AGENT_PYTHON, "-c", script, str(AGENT_DIR)],
        env=isolated_env(hermes_home, PYTHONPATH=str(SIDECAR_ROOT) + os.pathsep + str(AGENT_DIR)),
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr


@requires_agent
def test_env_catalog_and_write_refuse_package_managed_install(handshaken: SidecarProcess, hermes_home: pathlib.Path) -> None:
    (hermes_home / ".managed").write_text("nix\n", encoding="utf-8")
    path = hermes_home / ".env"
    original = b"OPENROUTER_API_KEY=sk-existing-synthetic-1234\n"
    path.write_bytes(original)

    catalog = handshaken.result("config.env_catalog", {"profile_home": str(hermes_home)})
    assert catalog["managed_install"] is True
    assert catalog["managed_message"]

    message, _ = handshaken.call(
        "config.env_write",
        {"profile_home": str(hermes_home), "updates": {"OPENROUTER_API_KEY": "sk-new-synthetic-9999"}, "lifecycle": True},
    )
    assert message["error"]["data"]["condition"] == "env_write_refused", message
    assert path.read_bytes() == original
