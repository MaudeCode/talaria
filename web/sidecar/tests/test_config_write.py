"""Config saves retain operator formatting and exact values on supported Agents."""

from __future__ import annotations

import contextlib
import json
import pathlib

import pytest

from conftest import SidecarProcess, agent_script, requires_agent
from talaria_sidecar import SIDECAR_RPC_VERSION


@requires_agent
@pytest.mark.parametrize("fallback", [False, True])
def test_config_set_preserves_divergent_alias_values(hermes_home: pathlib.Path, fallback: bool) -> None:
    agent_script(hermes_home, r'''
import json, os
from pathlib import Path
from unittest.mock import patch
from talaria_sidecar.methods import config

path = Path(os.environ["HERMES_HOME"]) / "config.yaml"
original_import = config.importlib.import_module
def import_module(name):
    if FALLBACK and name == "hermes_cli.config":
        raise ImportError("Agent config writer unavailable")
    return original_import(name)

source = '# routing notes\nmodel: &route\n  default: "old-model" # pinned route\n  options: &options\n    limits: &limits [10, 20]\nauxiliary:\n  vision: *route\n  options: *options\n  limits: *limits\n'
for case in ("model", "unchanged", "remove_anchor", "remove_alias", "nested", "sequence", "boolean"):
    path.write_text(source)
    path.chmod(0o640)
    desired = json.loads(json.dumps(config.read_config(path)["config"]))
    if case == "model":
        desired["model"]["default"] = "new-model"
    elif case == "remove_anchor":
        del desired["model"]
    elif case == "remove_alias":
        del desired["auxiliary"]["vision"]
    elif case == "nested":
        desired["model"]["options"]["limits"][0] = 30
    elif case == "sequence":
        desired["auxiliary"]["limits"].append(30)
    elif case == "boolean":
        desired["auxiliary"]["limits"][0] = True
    with patch.object(config.importlib, "import_module", side_effect=import_module):
        assert config.write_config(path, desired)["ok"] is True
    assert config.read_config(path)["config"] == desired, case
    assert path.stat().st_mode & 0o777 == 0o640
    assert not list(path.parent.glob(".config_*.tmp"))
    if not FALLBACK:
        text = path.read_text()
        assert "# routing notes" in text
        assert "# pinned route" in text
        if case == "unchanged":
            assert "*route" in text
'''.replace("FALLBACK", repr(fallback)))


@requires_agent
def test_config_set_preserves_comments_quotes_order_and_removals(handshaken: SidecarProcess, hermes_home: pathlib.Path) -> None:
    path = hermes_home / "config.yaml"
    path.write_text('# my provider notes\nmodel:\n  default: "test-model" # pinned for cost\n  provider: custom\n  obsolete: true\nagent:\n  max_turns: 10\nremoved: true\n')
    params = {"profile_home": str(hermes_home)}
    config = handshaken.result("config.get", params)["config"]
    del config["removed"]
    del config["model"]["obsolete"]
    config["agent"]["max_turns"] = 20
    config["new_setting"] = "café"
    handshaken.result("config.set", {**params, "config": config})
    text = path.read_text()
    assert "# my provider notes" in text
    assert '"test-model" # pinned for cost' in text
    assert text.index("model:") < text.index("agent:") < text.index("new_setting:")
    assert handshaken.result("config.get", params)["config"] == config


def backslash_corpus() -> list[str]:
    return [
        "A" * length + path + " " + "B" * 40 + suffix
        for length in range(60, 82)
        for path in ("C:\\Users\\test", "D:\\Central", "\\\\server\\share", "\\d+\\w+", "\\")
        for suffix in ("\t", "\n", "\x01")
    ]


@requires_agent
def test_config_set_round_trips_backslash_corpus(handshaken: SidecarProcess, hermes_home: pathlib.Path) -> None:
    params = {"profile_home": str(hermes_home)}
    config = {"policy": backslash_corpus()}
    # Exercise both creation and replacement of an existing document.
    for _ in range(2):
        handshaken.result("config.set", {**params, "config": config})
        assert handshaken.result("config.get", params)["config"] == config


@requires_agent
def test_config_fallback_round_trips_backslash_corpus(hermes_home: pathlib.Path) -> None:
    (hermes_home / "desired.json").write_text(json.dumps({"policy": backslash_corpus()}))
    agent_script(hermes_home, '''
import os, json
from pathlib import Path
from unittest.mock import patch
from talaria_sidecar.methods import config

original_import = config.importlib.import_module
def without_writer(name):
    if name == "hermes_cli.config":
        raise ImportError("Agent config writer unavailable")
    return original_import(name)

path = Path(os.environ["HERMES_HOME"]) / "config.yaml"
desired = json.loads((path.parent / "desired.json").read_text())
with patch.object(config.importlib, "import_module", side_effect=without_writer):
    config.write_config(path, desired)
assert config.read_config(path)["config"] == desired
''')


@pytest.mark.parametrize("modern", [False, True])
def test_config_retarget_during_serialization_leaves_both_targets_untouched(tmp_path: pathlib.Path, monkeypatch, modern: bool) -> None:
    from types import SimpleNamespace

    from talaria_sidecar.errors import RpcError
    from talaria_sidecar.methods import config

    original, other, link = (tmp_path / name for name in ("original.yaml", "other.yaml", "config.yaml"))
    original.write_text("value: original\n")
    other.write_text("value: other\n")
    link.symlink_to(original)

    def retarget(*args, **kwargs):
        link.unlink()
        link.symlink_to(other)
        if modern:
            args[0].write_text("value: changed\n")
        return "value: changed\n"

    module = SimpleNamespace(get_managed_system=lambda home: None, atomic_config_replace=retarget) if modern else SimpleNamespace(get_managed_system=lambda home: None)
    monkeypatch.setattr(config.importlib, "import_module", lambda name: module)
    monkeypatch.setattr(config, "managed_config", dict)
    monkeypatch.setattr(config, "yaml_parser", lambda: SimpleNamespace(safe_dump=retarget, safe_load=lambda text: {"value": "changed"}))
    with pytest.raises(RpcError) as error:
        config.write_config(link, {"value": "changed"})
    assert error.value.data["condition"] == "config_changed"
    assert original.read_text() == "value: original\n"
    assert other.read_text() == "value: other\n"
    assert link.resolve() == other
    assert not list(tmp_path.glob(".config_*.tmp"))


def test_agent_writer_failure_does_not_fall_back_or_modify_target(tmp_path: pathlib.Path, monkeypatch) -> None:
    from types import SimpleNamespace

    from talaria_sidecar.methods import config

    path = tmp_path / "config.yaml"
    path.write_text("value: original\n")

    def fail(staged, desired):
        staged.write_text("partial write")
        raise OSError("writer failed")

    monkeypatch.setattr(config.importlib, "import_module", lambda name: SimpleNamespace(get_managed_system=lambda home: None, atomic_config_replace=fail))
    monkeypatch.setattr(config, "managed_config", dict)
    with pytest.raises(OSError, match="writer failed"):
        config.write_config(path, {"value": "changed"})
    assert path.read_text() == "value: original\n"
    assert not list(tmp_path.glob(".config_*.tmp"))


@pytest.mark.parametrize("modern", [False, True])
@pytest.mark.parametrize("staged", ['{"value": "wrong"}', '{"value": true}', 'invalid'])
def test_config_staged_value_mismatch_leaves_original_untouched(tmp_path: pathlib.Path, monkeypatch, modern, staged) -> None:
    from types import SimpleNamespace

    from talaria_sidecar.errors import RpcError
    from talaria_sidecar.methods import config

    path = tmp_path / "config.yaml"
    original = '{"value": "original"}'
    path.write_text(original)
    path.chmod(0o640)
    module = SimpleNamespace(get_managed_system=lambda home: None, atomic_config_replace=lambda path, desired: path.write_text(staged)) if modern else SimpleNamespace(get_managed_system=lambda home: None)
    monkeypatch.setattr(config.importlib, "import_module", lambda name: module)
    monkeypatch.setattr(config, "managed_config", dict)
    monkeypatch.setattr(config, "yaml_parser", lambda: SimpleNamespace(safe_load=json.loads, safe_dump=lambda *a, **kw: staged))
    with pytest.raises(RpcError) as error:
        config.write_config(path, {"value": 1})
    assert error.value.data["condition"] == "config_invalid"
    assert path.read_text() == original
    assert path.stat().st_mode & 0o777 == 0o640
    assert not list(tmp_path.glob(".config_*.tmp"))


@pytest.mark.parametrize("shape", ["file", "symlink", "missing"])
def test_managed_config_set_refuses_before_any_write(tmp_path, monkeypatch, shape):
    from types import SimpleNamespace

    from talaria_sidecar.errors import RpcError
    from talaria_sidecar.methods import Registry, config

    home = tmp_path / "profile"
    home.mkdir()
    target = tmp_path / "external" / "config.yaml"
    path = home / "config.yaml" if shape == "symlink" else target
    original = b'{"delegation": {"backend": "default"}}'
    if shape != "missing":
        target.parent.mkdir()
        target.write_bytes(original)
        target.chmod(0o640)
    if shape == "symlink":
        path.symlink_to(target)
    detected = []

    def detector(owning_home):
        detected.append(owning_home)
        return "nixos"  # any manager refuses alike

    def native_import(name):
        if name == "hermes_constants":
            return SimpleNamespace(get_managed_system=detector)
        raise ImportError("heavy Agent config imports are broken")

    monkeypatch.setattr(config.importlib, "import_module", native_import)
    monkeypatch.setattr(config, "yaml_parser", lambda: SimpleNamespace(safe_load=json.loads, safe_dump=lambda value, **kw: json.dumps(value)))
    registry = Registry(None)
    config.register(registry)
    params = {"profile_home": str(home), "config_path": str(path)}
    if shape != "missing":
        assert registry.methods["config.get"](None, params)["config"]["delegation"]["backend"] == "default"
    error = None
    try:
        registry.methods["config.set"](None, {**params, "config": {"delegation": {"backend": "synthetic"}}})
    except RpcError as exc:
        error = exc
    if shape == "missing":
        assert not target.parent.exists()
    else:
        assert target.read_bytes() == original
        assert target.stat().st_mode & 0o777 == 0o640
    if shape == "symlink":
        assert path.is_symlink() and path.readlink() == target
    assert not list(tmp_path.rglob(".config_*.tmp"))
    assert detected == [home]
    assert error is not None and error.data["condition"] == "config_write_refused"
    assert "managed" in str(error) and "declarative" in str(error)


@pytest.mark.parametrize("failure", [ImportError("detector unavailable"), OSError("marker unreadable")])
def test_config_policy_failure_refuses_before_creating_directories(tmp_path, monkeypatch, failure):
    from talaria_sidecar.errors import RpcError
    from talaria_sidecar.methods import config

    def unavailable(name):
        raise failure

    monkeypatch.setattr(config.importlib, "import_module", unavailable)
    path = tmp_path / "absent" / "config.yaml"
    with pytest.raises(RpcError) as error:
        config.write_config(path, {"value": "changed"})
    assert error.value.data["condition"] == "config_policy_unavailable"
    assert not path.parent.exists()


@requires_agent
def test_native_managed_config_policy(hermes_home):
    agent_script(hermes_home, '''
import os
from pathlib import Path
from unittest.mock import patch
from hermes_constants import get_managed_system
from talaria_sidecar.errors import RpcError
from talaria_sidecar.methods import Registry, config

home = Path(os.environ["HERMES_HOME"])
other = home / "profiles" / "managed"
other.mkdir(parents=True)
path = home / "external.yaml"
path.write_text("value: original\\n")
path.chmod(0o640)
original = path.read_bytes()
registry = Registry(None)
config.register(registry)
params = {"profile_home": str(other), "config_path": str(path)}
# One exact native contract covers environment, legacy/empty and named markers,
# explicit owning-profile resolution, reads, and broken heavy imports.
for env, marker, expected in [("nixos", None, "nixos"), ("1", None, "nixos"), ("", "", "nixos"), ("", "home-manager", "home-manager"), ("", "false", None), ("", None, None)]:
    os.environ["HERMES_MANAGED"] = env
    marker_path = other / ".managed"
    marker_path.unlink(missing_ok=True)
    if marker is not None:
        marker_path.write_text(marker)
    assert get_managed_system(other) == expected
    original_import = config.importlib.import_module
    def without_heavy(name):
        if name == "hermes_cli.config":
            raise ImportError("broken heavy Agent import")
        return original_import(name)
    with patch.object(config.importlib, "import_module", side_effect=without_heavy):
        if expected:
            try:
                registry.methods["config.set"](None, {**params, "config": {"value": "changed"}})
            except RpcError as error:
                assert error.data["condition"] == "config_write_refused"
            else:
                raise AssertionError("managed config write succeeded")
            assert path.read_bytes() == original
        else:
            assert registry.methods["config.set"](None, {**params, "config": {"value": "changed"}})["ok"]
            assert config.read_config(path)["config"] == {"value": "changed"}
            path.write_bytes(original)
        assert registry.methods["config.get"](None, params)["config"] == {"value": "original"}
    assert path.stat().st_mode & 0o777 == 0o640
''')


@requires_agent
@pytest.mark.parametrize("fallback", [False, True])
def test_config_set_drops_other_access(hermes_home: pathlib.Path, fallback: bool) -> None:
    agent_script(hermes_home, '''
import os
from pathlib import Path
from unittest.mock import patch
from talaria_sidecar.methods import Registry, config

home = Path(os.environ["HERMES_HOME"])
path = home / "config.yaml"
registry = Registry(None)
config.register(registry)
original_import = config.importlib.import_module
def import_module(name):
    if FALLBACK and name == "hermes_cli.config":
        raise ImportError("Agent config writer unavailable")
    return original_import(name)

# The Agent's own writers strip other access and keep group bits for shared-group homes.
for initial, expected in [(0o644, 0o640), (0o666, 0o660), (0o640, 0o640), (None, 0o600)]:
    path.unlink(missing_ok=True)
    if initial is not None:
        path.write_text("value: original\\n")
        path.chmod(initial)
    with patch.object(config.importlib, "import_module", side_effect=import_module):
        registry.methods["config.set"](None, {"profile_home": str(home), "config": {"value": "changed"}})
    assert config.read_config(path)["config"] == {"value": "changed"}
    assert path.stat().st_mode & 0o777 == expected, (oct(initial or 0), oct(path.stat().st_mode & 0o777))
'''.replace("FALLBACK", repr(fallback)))


@requires_agent
def test_config_set_refuses_managed_leaf(hermes_home: pathlib.Path, tmp_path: pathlib.Path) -> None:
    managed = tmp_path / "managed"
    managed.mkdir()
    (managed / "config.yaml").write_text("agent:\n  max_turns: 25\n")
    path = hermes_home / "config.yaml"
    original = "agent:\n  max_turns: 10\n  max_tokens: 100\n"
    path.write_text(original)
    with contextlib.closing(SidecarProcess(hermes_home, env={"HERMES_MANAGED_DIR": str(managed)})) as sidecar:
        sidecar.result("runtime.handshake", {"rpc_version": SIDECAR_RPC_VERSION})
        params = {"profile_home": str(hermes_home)}
        response, _ = sidecar.call("config.set", {**params, "config": {"agent": {"max_turns": 30, "max_tokens": 200}}})
        assert response.get("error", {}).get("data", {}).get("condition") == "config_key_managed", response
        assert "agent.max_turns" in response["error"]["message"]
        assert path.read_text() == original
        snapshot = sidecar.result("config.get", params)
        assert snapshot["managed"] == {"agent": {"max_turns": 25}}
        assert snapshot["config"]["agent"]["max_turns"] == 10
        sidecar.result("config.set", {**params, "config": {"agent": {"max_turns": 25, "max_tokens": 200}}})
        assert sidecar.result("config.get", params)["config"]["agent"] == {"max_turns": 10, "max_tokens": 200}


@requires_agent
def test_config_get_distinguishes_unavailable_managed_policy(hermes_home: pathlib.Path) -> None:
    agent_script(hermes_home, r'''
import io, logging, os
from pathlib import Path
from talaria_sidecar.errors import RpcError
from talaria_sidecar.methods import Registry, config

home = Path(os.environ["HERMES_HOME"])
managed = home / "managed"
managed.mkdir()
os.environ["HERMES_MANAGED_DIR"] = str(managed)
marker = "synthetic-managed-yaml-marker"
(managed / "config.yaml").write_text(f"talaria: {{@{marker}: true}}\n")
path = home / "config.yaml"
original = b"talaria:\n  agent_approvals: true\n"
path.write_bytes(original)
registry = Registry(None)
config.register(registry)
params = {"profile_home": str(home)}
logs = io.StringIO()
config.log.setLevel(logging.DEBUG)
config.log.addHandler(logging.StreamHandler(logs))

result = registry.methods["config.get"](None, params)
assert result["config"] == {"talaria": {"agent_approvals": True}}
assert result["managed"] is None
try:
    registry.methods["config.set"](None, {**params, "config": {"talaria": {"agent_approvals": False}}})
except RpcError as error:
    assert error.data["condition"] == "config_policy_unavailable", error.to_json()
else:
    raise AssertionError("config.set accepted an unverifiable administrator policy")
assert path.read_bytes() == original
debug = logs.getvalue()
assert "Managed config unavailable" in debug, debug
assert marker not in debug, debug
assert "Traceback" not in debug, debug
''')


@requires_agent
def test_config_set_refuses_malformed_yaml(handshaken: SidecarProcess, hermes_home: pathlib.Path) -> None:
    path = hermes_home / "config.yaml"
    marker = "synthetic-save-yaml-marker"
    original = f"model: {{@{marker}: true}}\n".encode()
    path.write_bytes(original)

    response, _ = handshaken.call("config.set", {"profile_home": str(hermes_home), "config": {"model": "updated"}})

    assert path.read_bytes() == original
    assert marker not in json.dumps(response), response
    assert response.get("error", {}).get("data", {}).get("condition") == "config_invalid", response


# TAL-2304: a config.set that enters a credential keeps it in the profile's .env under the Agent's own name.
CREDENTIAL_HOME = r'''
import os
from pathlib import Path
from talaria_sidecar.errors import RpcError
from talaria_sidecar.methods import Registry, config

home = Path(os.environ["HERMES_HOME"])
path, env = home / "config.yaml", home / ".env"
url = "https://models.example.test/v1"
registry = Registry(None)
config.register(registry)
params = {"profile_home": str(home)}
def save(desired):
    return registry.methods["config.set"](None, {**params, "config": desired})
def env_lines():
    return env.read_text().splitlines() if env.exists() else []
'''


@requires_agent
def test_config_set_keeps_entered_credentials_in_profile_env(hermes_home: pathlib.Path) -> None:
    agent_script(hermes_home, CREDENTIAL_HOME + r'''
from hermes_cli.config_secret_refs import aux_api_key_env, endpoint_api_key_env

path.write_text("model:\n  provider: custom\n  base_url: https://models.example.test/v1\nauxiliary:\n  compression:\n    provider: custom\n    base_url: https://aux.example.test/v1\n    api_key: synthetic-inline-kept\n")
desired = config.read_config(path)["config"]
desired["model"]["api_key"] = "synthetic-model-key"
desired["auxiliary"]["vision"] = {"provider": "openrouter", "model": "synthetic", "api_key": "synthetic-vision-key"}
desired["delegation"] = {"provider": "custom", "base_url": "https://agents.example.test/v1", "api_key": "synthetic-delegation-key"}
save(desired)

names = {"model": endpoint_api_key_env(url), "vision": aux_api_key_env("vision"), "delegation": "HERMES_DELEGATION_API_KEY"}
assert names["model"] != endpoint_api_key_env("https://models-example.test/v1")
saved = config.read_config(path)["config"]
assert saved["model"]["api_key"] == "${%s}" % names["model"]
assert saved["auxiliary"]["vision"]["api_key"] == "${%s}" % names["vision"]
assert saved["delegation"]["api_key"] == "${%s}" % names["delegation"]
# An inline key the save did not change stays where the user put it.
assert saved["auxiliary"]["compression"]["api_key"] == "synthetic-inline-kept"
assert "synthetic-model-key" not in path.read_text()
assert {f"{names['model']}=synthetic-model-key", f"{names['vision']}=synthetic-vision-key", f"{names['delegation']}=synthetic-delegation-key"} <= set(env_lines())
assert env.stat().st_mode & 0o777 == 0o600
resolved = registry.methods["config.get"](None, params)["resolved"]
assert resolved["model"]["api_key"] == "synthetic-model-key"
assert resolved["auxiliary"]["vision"]["api_key"] == "synthetic-vision-key"
assert not [name for name in names.values() if name in os.environ]

# Rotating the key replaces the variable's value behind the same reference; an unrelated save moves nothing.
saved["model"]["api_key"] = "synthetic-rotated-key"
saved["agent"] = {"max_turns": 5}
save(saved)
saved = config.read_config(path)["config"]
assert saved["model"]["api_key"] == "${%s}" % names["model"]
assert saved["auxiliary"]["compression"]["api_key"] == "synthetic-inline-kept"
assert f"{names['model']}=synthetic-rotated-key" in env_lines()
assert "synthetic-model-key" not in env.read_text()
''')


@requires_agent
def test_config_set_refuses_credential_before_any_write(hermes_home: pathlib.Path, tmp_path: pathlib.Path) -> None:
    managed = tmp_path / "managed"
    managed.mkdir()
    (managed / ".env").write_text("AUXILIARY_VISION_API_KEY=synthetic-admin-key\n")
    agent_script(hermes_home, f"import os; os.environ['HERMES_MANAGED_DIR'] = {str(managed)!r}\n" + CREDENTIAL_HOME + r'''
from hermes_cli.config_secret_refs import endpoint_api_key_env

name = endpoint_api_key_env(url)
# Another endpoint already reads the saved route's variable and holds a different key in it; a route with no URL
# of its own (delegation re-pointed at a named provider) cannot prove it owns the variable either.
other = "fallback_providers:\n- provider: custom\n  base_url: https://other.example.test/v1\n  api_key: ${%s}\n"
env.write_text(f"{name}=synthetic-other-key\nHERMES_DELEGATION_API_KEY=synthetic-other-key\n")
for case in ("endpoint", "no_url", "managed", "mask"):
    if case == "mask":
        path.write_text("delegation:\n  provider: custom\n  base_url: https://old.example.test/v1\n  api_key: ${HERMES_DELEGATION_API_KEY}\n")
    else:
        path.write_text("model:\n  provider: custom\n  base_url: https://models.example.test/v1\n" + other % (name if case != "no_url" else "HERMES_DELEGATION_API_KEY"))
    original, original_env = path.read_bytes(), env.read_bytes()
    desired = config.read_config(path)["config"]
    if case == "no_url":
        desired["delegation"] = {"provider": "openrouter", "model": "synthetic", "api_key": "synthetic-delegation-key"}
    elif case == "mask":  # refuse before publishing the repointed route without its key
        desired["delegation"] = {"provider": "custom", "base_url": url, "api_key": "sk-pro...ABCD"}
    else:
        desired["model"]["api_key"] = "synthetic-model-key"
    if case == "managed":  # an administrator-managed variable refuses the whole save, not just its slot
        desired["fallback_providers"] = []
        desired["auxiliary"] = {"vision": {"provider": "openrouter", "model": "synthetic", "api_key": "synthetic-vision-key"}}
    process_key = os.environ.get("HERMES_DELEGATION_API_KEY")
    try:
        save(desired)
    except RpcError as error:
        assert error.data["condition"] == "config_write_refused", (case, error.data)
        if case == "mask":
            assert "redacted display mask" in str(error)
    else:
        raise AssertionError(f"{case}: credential save succeeded")
    assert path.read_bytes() == original, case
    assert env.read_bytes() == original_env, case
    assert os.environ.get("HERMES_DELEGATION_API_KEY") == process_key, case
''')


@requires_agent
def test_config_set_never_shows_a_repointed_route_the_old_endpoints_key(hermes_home: pathlib.Path) -> None:
    agent_script(hermes_home, CREDENTIAL_HOME + r'''
from unittest.mock import patch

# Delegation reads the fixed HERMES_DELEGATION_API_KEY for an old endpoint; the save re-points it and enters a new key.
path.write_text("delegation:\n  provider: custom\n  base_url: https://old.example.test/v1\n  api_key: ${HERMES_DELEGATION_API_KEY}\n")
env.write_text("HERMES_DELEGATION_API_KEY=synthetic-old-key\n")
seen = []
original_write = config.env_write
def observed(home, updates, **kwargs):
    if not kwargs.get("dry_run"):
        seen.append(config.read_config(path)["config"])
    return original_write(home, updates, **kwargs)
with patch.object(config, "env_write", side_effect=observed):
    save({"delegation": {"provider": "openrouter", "model": "synthetic", "api_key": "synthetic-new-key"}})
# When the new key reaches .env, config.yaml routes that variable to no endpoint at all.
assert seen and all("api_key" not in state.get("delegation", {}) and "old.example.test" not in str(state) for state in seen), seen
assert config.read_config(path)["config"]["delegation"]["api_key"] == "${HERMES_DELEGATION_API_KEY}"
assert "HERMES_DELEGATION_API_KEY=synthetic-new-key" in env_lines()
''')


@requires_agent
def test_config_set_refuses_an_entered_key_without_native_references(hermes_home: pathlib.Path) -> None:
    """A broken Agent that cannot import its credential references refuses the save; the key never lands inline."""
    agent_script(hermes_home, CREDENTIAL_HOME + r'''
from unittest.mock import patch

path.write_text("model:\n  provider: custom\n")
before = path.read_bytes()
original_import = config.importlib.import_module
def import_module(name):
    if name == "hermes_cli.config_secret_refs":
        raise ImportError("synthetic broken Agent")
    return original_import(name)

with patch.object(config.importlib, "import_module", side_effect=import_module):
    try:
        save({"model": {"provider": "custom", "base_url": url, "api_key": "synthetic-model-key"}})
    except RpcError as error:
        assert error.data["condition"] == "config_policy_unavailable", error.data
    else:
        raise AssertionError("an entered key was saved without the Agent's credential references")
assert path.read_bytes() == before
assert not env.exists()
''')


# TAL-3209: a config.set must never write back a document an Agent writer changed after the server read it.
CONFIG_RACE_HOME = r'''
import os, threading
from pathlib import Path
from talaria_sidecar.errors import RpcError
from talaria_sidecar.methods import Registry, config

home = Path(os.environ["HERMES_HOME"])
path = home / "config.yaml"
path.write_text("model: original\n")
registry = Registry(None)
config.register(registry)
params = {"profile_home": str(home), "config_path": str(path)}
'''


@requires_agent
def test_config_set_refuses_a_document_an_agent_write_changed_since_its_read(hermes_home: pathlib.Path) -> None:
    agent_script(hermes_home, CONFIG_RACE_HOME + r'''
from hermes_cli.config_store import ConfigStore

read = registry.methods["config.get"](None, params)
ConfigStore.for_path(path).patch_keys(set_keys={"plugins.enabled": ["synthetic-plugin"]})
try:
    registry.methods["config.set"](None, {**params, "config": {**read["config"], "model": "changed"}, "expected_version": read.get("version")})
except RpcError as error:
    assert error.data["condition"] == "config_changed", error.data
else:
    raise AssertionError("config.set wrote back a document the Agent changed after it was read")
assert config.read_config(path)["config"] == {"model": "original", "plugins": {"enabled": ["synthetic-plugin"]}}
fresh = registry.methods["config.get"](None, params)
registry.methods["config.set"](None, {**params, "config": {**fresh["config"], "model": "changed"}, "expected_version": fresh["version"]})
assert config.read_config(path)["config"] == {"model": "changed", "plugins": {"enabled": ["synthetic-plugin"]}}
''')


@requires_agent
def test_config_set_waits_for_the_agents_config_lock(hermes_home: pathlib.Path) -> None:
    agent_script(hermes_home, CONFIG_RACE_HOME + r'''
from hermes_cli import auth
from hermes_cli.config import _path_write_lock

blocked, settled, failures = [], threading.Event(), []
kernel_lock = auth._kernel_lock
def observed(handle, acquire):
    try:
        return kernel_lock(handle, acquire)
    except OSError:
        blocked.append(True)
        settled.set()
        raise
auth._kernel_lock = observed

def save():
    try:
        registry.methods["config.set"](None, {**params, "config": {"model": "changed"}})
    except BaseException as exc:  # noqa: BLE001 - reported by the main thread
        failures.append(exc)
    finally:
        settled.set()

with _path_write_lock(path, "config"):
    writer = threading.Thread(target=save)
    writer.start()
    settled.wait()
    assert blocked, ("config.set did not wait for the Agent's config.yaml lock", failures)
    assert path.read_text() == "model: original\n"
writer.join()
assert not failures, failures
assert config.read_config(path)["config"] == {"model": "changed"}
''')


# agent-shim: config-write-lock
def test_config_set_on_an_agent_without_the_config_lock_still_refuses_a_stale_document(tmp_path: pathlib.Path, monkeypatch) -> None:
    from types import SimpleNamespace

    from talaria_sidecar.errors import RpcError
    from talaria_sidecar.methods import config

    path = tmp_path / "config.yaml"
    path.write_text('{"model": "original"}')
    # Agent v1.0.3 and older: hermes_cli.config has no _path_write_lock and ConfigStore no cas_version.
    agent = SimpleNamespace(get_managed_system=lambda home: None, _container_or_chmod_skipped=lambda: True)
    monkeypatch.setattr(config.importlib, "import_module", lambda name: agent)
    monkeypatch.setattr(config, "managed_config", dict)
    monkeypatch.setattr(config, "yaml_parser", lambda: SimpleNamespace(safe_load=json.loads, safe_dump=lambda value, **kw: json.dumps(value)))
    token = config.config_version(path)
    path.write_text('{"model": "original", "plugins": {"enabled": ["synthetic-plugin"]}}')
    with pytest.raises(RpcError) as error:
        config.write_config(path, {"model": "changed"}, expected_version=token)
    assert error.value.data["condition"] == "config_changed"
    assert json.loads(path.read_text())["plugins"] == {"enabled": ["synthetic-plugin"]}
    config.write_config(path, {"model": "changed", "plugins": {"enabled": ["synthetic-plugin"]}}, expected_version=config.config_version(path))
    assert json.loads(path.read_text()) == {"model": "changed", "plugins": {"enabled": ["synthetic-plugin"]}}
