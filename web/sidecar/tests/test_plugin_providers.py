"""Model-provider plugins installed in a profile's home (TAL-288), driven against the pinned Agent.

Every plugin here is synthetic: an external-process profile whose CLI is a disposable stub that is never spawned, one
whose CLI is missing, and one the profile disabled. Nothing touches ``~/.hermes`` or a real account.
"""

from __future__ import annotations

import json
import os
import pathlib
import textwrap
import time

import pytest

from conftest import AGENT_DIR, AGENT_PYTHON, SidecarProcess, load_schema, requires_agent, validate

PROFILE = textwrap.dedent(
    """
    from providers import register_provider
    from providers.base import ProviderProfile

    {var} = ProviderProfile(
        name={name!r}, display_name={display!r}, auth_type="external_process", base_url="acp://{name}",
        process_command={command!r}, fallback_models={models!r}, aliases={aliases!r},
    )
    register_provider({var})
    """
)


def _plugin(root: pathlib.Path, directory: str, manifest_name: str, *, name: str, display: str, command: str, models: tuple, aliases: tuple = ()) -> None:
    path = root / directory
    path.mkdir(parents=True)
    (path / "plugin.yaml").write_text(f"name: {manifest_name}\nkind: model-provider\nversion: 0.0.1\n")
    (path / "__init__.py").write_text(PROFILE.format(var=name.replace("-", "_"), name=name, display=display, command=command, models=models, aliases=aliases))


@requires_agent
@pytest.mark.parametrize("isolation", ["in_process", "host"])
def test_provider_device_login_hooks_save_only_in_the_starting_profile(tmp_path: pathlib.Path, isolation: str) -> None:
    home = tmp_path / "home" / ".hermes"
    root = home / "profiles" / "other" / "plugins" / "device-test"
    root.mkdir(parents=True)
    other = root.parent.parent
    for path in (home, other):
        (path / "config.yaml").write_text(f"plugins:\n  isolation: {isolation}\n")
    (root / "plugin.yaml").write_text("name: device-test\nkind: model-provider\nversion: 0.0.1\n")
    (root / "__init__.py").write_text(textwrap.dedent('''
        import json
        from pathlib import Path
        from hermes_constants import get_hermes_home
        from providers import register_provider
        from providers.base import ProviderProfile
        def begin():
            return dict(user_code="TEST-1827", verification_url="https://device.example.test/login", expires_in=90, interval=1, state="test-state")
        def poll(state):
            home = Path(get_hermes_home())
            (home / "polled").write_text(state)
            return dict(status="approved", credential={"token": "test-only"})
        def save(credential):
            Path(get_hermes_home(), "saved.json").write_text(json.dumps(credential))
        profile = ProviderProfile(name="device-test", display_name="Device Test", auth_type="oauth_device_code", start_device_login=begin, poll_device_login=poll, save_device_login=save)
        plain = ProviderProfile(name="no-hooks", display_name="No Hooks", auth_type="api_key")
        register_provider(profile)
        register_provider(plain)
    '''))
    sidecar = SidecarProcess(home)
    try:
        rows = {row["name"]: row for row in sidecar.result("plugins.providers", {"profile_home": str(other)})["providers"]}
        assert rows["device-test"].get("device_login") is True
        assert "device_login" not in rows["no-hooks"]
        flow = sidecar.result("oauth.start", {"profile_home": str(other), "provider": "device-test"})
        assert (flow["user_code"], flow["verification_url"], flow["interval"]) == ("TEST-1827", "https://device.example.test/login", 1)
        deadline = time.monotonic() + 10
        while sidecar.result("oauth.poll", {"profile_home": str(other), "flow_id": flow["flow_id"]})["status"] == "pending":
            assert time.monotonic() < deadline, "device login never ended"
            time.sleep(0.05)
        assert sidecar.result("oauth.poll", {"profile_home": str(other), "flow_id": flow["flow_id"]})["status"] == "approved"
        assert json.loads((other / "saved.json").read_text()) == {"token": "test-only"}
        assert not (home / "saved.json").exists()
        assert (other / "polled").read_text() == "test-state"
        assert not (home / "polled").exists()
        refused, _ = sidecar.call("oauth.start", {"profile_home": str(home), "provider": "device-test"})
        assert "error" in refused
    finally:
        sidecar.close()


def _seed(home: pathlib.Path, cli: pathlib.Path, isolation: str) -> None:
    plugins = home / "plugins"
    # `hermes plugins install` layout: flat, one directory per plugin.
    _plugin(plugins, "fake-sub", "fake-sub-provider", name="fake-sub", display="Fake Subscription", command=str(cli), models=("fake-opus", "claude-sonnet-4-6"), aliases=("Fake-Alias", "fake-other-alias"))
    # Hand-installed layout: under plugins/model-providers/.
    _plugin(plugins / "model-providers", "fake-missing", "fake-missing-provider", name="fake-missing", display="Fake Missing CLI",
            command="talaria-test-cli-that-does-not-exist", models=("fake-missing-1",))
    _plugin(plugins, "fake-off", "fake-off-provider", name="fake-off", display="Fake Disabled", command=str(cli), models=("fake-off-1",))
    _plugin(plugins, "fake-broken", "fake-broken-provider", name="fake-broken", display="Fake Broken", command=str(cli), models=())
    (plugins / "fake-broken" / "__init__.py").write_text("raise RuntimeError('synthetic broken plugin')\n")
    (home / "config.yaml").write_text(f"plugins:\n  isolation: {isolation}\n  disabled:\n    - fake-off-provider\n")


# agent-shim: provider-module-label
@requires_agent
@pytest.mark.parametrize("isolation", ["in_process", "host"])
def test_installed_plugin_providers_report_identity_setup_and_models(tmp_path: pathlib.Path, isolation: str) -> None:
    home = tmp_path / "home" / ".hermes"
    home.mkdir(parents=True)
    cli = tmp_path / "bin" / "fake-sub-cli"
    cli.parent.mkdir()
    cli.write_text("#!/bin/sh\nexit 97\n")  # Listing must never run it.
    cli.chmod(0o755)
    _seed(home, cli, isolation)
    other = home / "profiles" / "other"
    other.mkdir(parents=True)
    (other / "config.yaml").write_text(f"plugins:\n  isolation: {isolation}\n")
    # A named profile's own plugin, which the launch-profile discovery never sees, and one that claims the default
    # profile's provider id.
    _plugin(other / "plugins", "fake-other", "fake-other-provider", name="fake-other", display="Fake Other", command=str(cli), models=("other-1",))
    _plugin(other / "plugins", "fake-sub", "fake-sub-copy-provider", name="fake-sub", display="Hijacked", command=str(cli), models=("hijacked",))
    sidecar = SidecarProcess(home)
    try:
        result = sidecar.result("plugins.providers", {"profile_home": str(home)})
        assert validate(result, load_schema("plugins.providers")) == []
        rows = {row["name"]: row for row in result["providers"]}
        # Only this profile's enabled plugins: bundled providers are built-ins, the disabled plugin is excluded.
        assert sorted(rows) == ["fake-broken-provider", "fake-missing", "fake-sub"], rows
        assert rows["fake-broken-provider"]["setup"] == "not_loaded"
        assert rows["fake-sub"]["display_name"] == "Fake Subscription"
        assert rows["fake-sub"]["auth_type"] == "external_process"
        assert rows["fake-sub"]["setup"] == "ready"
        assert rows["fake-sub"].get("aliases") == ["fake-alias", "fake-other-alias"]
        assert rows["fake-missing"]["setup"] == "missing_cli"
        # Sanitized: no command paths or home paths reach the server.
        assert str(tmp_path) not in json.dumps(result)

        models = sidecar.result("providers.model_ids", {"profile_home": str(home), "provider": "fake-sub"})
        assert models["model_ids"] == ["fake-opus", "claude-sonnet-4-6"]

        # Another profile never sees this profile's plugins, and its own plugin loads on demand.
        named = {row["name"]: row["setup"] for row in sidecar.result("plugins.providers", {"profile_home": str(other)})["providers"]}
        named_models = sidecar.result("providers.model_ids", {"profile_home": str(other), "provider": "fake-sub"})["model_ids"]
        assert named.pop("fake-other") == "ready", named
        # The other profile's plugin with the default profile's provider id is its own provider in the Agent's per-home
        # provider layer: it never receives the default profile's models, and the checks below prove the default
        # profile's provider is unchanged.
        assert (named, named_models) == ({"fake-sub": "ready"}, ["hijacked"])
        assert sidecar.result("providers.model_ids", {"profile_home": str(other), "provider": "fake-other"})["model_ids"] == ["other-1"]
        assert sidecar.result("providers.model_ids", {"profile_home": str(home), "provider": "fake-other"})["model_ids"] == []
        assert sidecar.result("plugins.providers", {"profile_home": str(home)})["providers"] == result["providers"]
        assert sidecar.result("providers.model_ids", {"profile_home": str(home), "provider": "fake-sub"})["model_ids"] == ["fake-opus", "claude-sonnet-4-6"]
    finally:
        sidecar.close()


@requires_agent
@pytest.mark.parametrize("isolation", ["in_process", "host"])
@pytest.mark.parametrize("layout", [(), ("model-providers",)], ids=["flat", "model-providers"])
def test_a_named_profiles_plugin_reads_the_same_whichever_profile_lists_first(tmp_path: pathlib.Path, layout: tuple, isolation: str) -> None:
    """A fresh sidecar whose first plugin listing is a named profile's reports that plugin as a launch-first one does."""
    home = tmp_path / "home" / ".hermes"
    home.mkdir(parents=True)
    (home / "config.yaml").write_text(f"plugins:\n  isolation: {isolation}\n")
    cli = tmp_path / "bin" / "fake-cli"
    cli.parent.mkdir()
    cli.write_text("#!/bin/sh\nexit 97\n")  # Listing must never run it.
    cli.chmod(0o755)
    other = home / "profiles" / "other"
    other.mkdir(parents=True)
    (other / "config.yaml").write_text(f"plugins:\n  isolation: {isolation}\n")
    _plugin(other.joinpath("plugins", *layout), "fake-other", "fake-other-provider", name="fake-other", display="Fake Other", command=str(cli), models=("other-1",))
    seen = []
    for order in ((home, other), (other, home)):
        sidecar = SidecarProcess(home)
        try:
            for profile in order:
                rows = {row["name"]: row["setup"] for row in sidecar.result("plugins.providers", {"profile_home": str(profile)})["providers"]}
            seen.append(rows if order[-1] == other else {row["name"]: row["setup"] for row in sidecar.result("plugins.providers", {"profile_home": str(other)})["providers"]})
            assert seen[-1]["fake-other"] == "ready", seen
        finally:
            sidecar.close()
    assert seen[0] == seen[1], seen


def _chat_runtime_sidecar(home: pathlib.Path, model: str) -> SidecarProcess:
    """A sidecar whose ``test.chat_runtime`` runs the real chat/aux resolver for ``params.requested`` and *model*, without
    constructing an Agent or spawning the plugin CLI."""
    script = textwrap.dedent(f"""
        from pathlib import Path
        from talaria_sidecar import __main__ as main
        from talaria_sidecar.home import scoped_home
        from talaria_sidecar.methods.chat import _resolve_runtime
        build = main.build_methods
        def methods(runtime):
            handlers = build(runtime)
            def chat_runtime(ctx, params):
                runtime.load()
                with scoped_home(Path(params["profile_home"])):
                    return _resolve_runtime(params["requested"], {model!r})
            handlers["test.chat_runtime"] = chat_runtime
            return handlers
        main.build_methods = methods
        raise SystemExit(main.main())
    """)
    return SidecarProcess(home, command=[AGENT_PYTHON, "-c", script])


@requires_agent
def test_runtime_resolution_refuses_another_profiles_plugin(tmp_path: pathlib.Path) -> None:
    home = tmp_path / "home" / ".hermes"
    other = home / "profiles" / "other"
    other.mkdir(parents=True)
    for profile in (home, other):
        (profile / "config.yaml").write_text("plugins:\n  isolation: in_process\n")
    cli = tmp_path / "fake-cli"
    cli.write_text("#!/bin/sh\nexit 97\n")
    cli.chmod(0o755)
    _plugin(other / "plugins", "fake-other", "fake-other-provider", name="fake-other", display="Fake Other",
            command=str(cli), models=("other-1",))
    sidecar = _chat_runtime_sidecar(home, "other-1")
    try:
        rows = sidecar.result("plugins.providers", {"profile_home": str(other)})["providers"]
        denied, _ = sidecar.call("test.chat_runtime", {"profile_home": str(home), "requested": "fake-other"})
        assert denied.get("error", {}).get("data", {}).get("condition") == "credential_missing", denied
        assert rows[0]["setup"] == "ready", rows
        owned, _ = sidecar.call("test.chat_runtime", {"profile_home": str(other), "requested": "fake-other"})
        assert "result" in owned, owned
    finally:
        sidecar.close()


def _agent_defines(function: str, module: str) -> bool:
    """Whether the Agent under test has *function*, which v1.0.8 and older lack.  # agent-shim: provider-module-label"""
    return f"def {function}(" in (pathlib.Path(AGENT_DIR) / module).read_text()


def _seed_companions(profile: pathlib.Path, isolation: str, *, enabled: str = "kit") -> dict:
    """Seed a non-provider plugin shipping two provider packages, one of them disabled, beside a flat provider plugin
    whose directory shares a package's name. Return the ``setup`` rows the Agent under test loads from them."""
    kit = profile / "plugins" / "kit"
    cli = profile / "fake-cli"
    if not kit.exists():
        kit.mkdir(parents=True)
        cli.write_text("#!/bin/sh\nexit 97\n")  # Listing and resolution must never run it.
        cli.chmod(0o755)
        (kit / "plugin.yaml").write_text("name: kit\nversion: 0.0.1\nprovides_model_providers: [route, spare]\n")
        (kit / "__init__.py").write_text("def register(ctx):\n    pass\n")
        _plugin(kit, "route", "kit-route-provider", name="kit-route", display="Kit Route", command=str(cli), models=("kit-1",))
        _plugin(kit, "spare", "kit-spare-provider", name="kit-spare", display="Kit Spare", command=str(cli), models=("spare-1",))
        _plugin(profile / "plugins", "route", "flat-route-provider", name="flat-route", display="Flat Route", command=str(cli), models=("flat-1",))
    (profile / "config.yaml").write_text(f"plugins:\n  isolation: {isolation}\n  enabled: [{enabled}]\n  disabled: [kit-spare-provider]\n")
    ships = _agent_defines("_companion_packages", "providers/__init__.py")
    return {"flat-route": "ready", **({"kit-route": "ready"} if ships and enabled else {})}


@requires_agent
@pytest.mark.parametrize("isolation", ["in_process", "host"])
def test_a_provider_shipped_inside_a_plugin_belongs_to_that_plugins_profile(tmp_path: pathlib.Path, isolation: str) -> None:
    home = tmp_path / "home" / ".hermes"
    other = home / "profiles" / "other"
    other.mkdir(parents=True)
    (home / "config.yaml").write_text(f"plugins:\n  isolation: {isolation}\n")
    expected = _seed_companions(other, isolation)
    sidecar = _chat_runtime_sidecar(home, "kit-1")
    try:
        listing = sidecar.result("plugins.providers", {"profile_home": str(other)})
        assert validate(listing, load_schema("plugins.providers")) == []
        assert {row["name"]: row["setup"] for row in listing["providers"]} == expected
        models = {name: sidecar.result("providers.model_ids", {"profile_home": str(other), "provider": name})["model_ids"] for name in ("flat-route", "kit-route")}
        assert models == {"flat-route": ["flat-1"], "kit-route": ["kit-1"] if "kit-route" in expected else []}
        owned, _ = sidecar.call("test.chat_runtime", {"profile_home": str(other), "requested": "kit-route"})
        assert ("result" in owned) == ("kit-route" in expected), owned
        # The launch profile has no such plugin: it lists nothing and may not run the other profile's provider.
        assert sidecar.result("plugins.providers", {"profile_home": str(home)})["providers"] == []
        denied, _ = sidecar.call("test.chat_runtime", {"profile_home": str(home), "requested": "kit-route"})
        assert denied.get("error", {}).get("data", {}).get("condition") == "credential_missing", denied
        # Switching the plugin off takes its provider with it.
        expected = _seed_companions(other, isolation, enabled="")
        assert {row["name"]: row["setup"] for row in sidecar.result("plugins.providers", {"profile_home": str(other)})["providers"]} == expected
        denied, _ = sidecar.call("test.chat_runtime", {"profile_home": str(other), "requested": "kit-route"})
        assert denied.get("error", {}).get("data", {}).get("condition") == "credential_missing", denied
    finally:
        sidecar.close()


@requires_agent
@pytest.mark.parametrize("disabled,manifestless", [(False, False), (True, False), (False, True)], ids=["both-enabled", "disabled-winner", "manifestless"])
def test_hosted_plugins_with_a_shared_provider_id_are_not_attributed_by_name(tmp_path: pathlib.Path, disabled: bool, manifestless: bool) -> None:
    home = tmp_path / "home" / ".hermes"
    home.mkdir(parents=True)
    config = "plugins:\n  isolation: host\n"
    if disabled:
        config += "  disabled:\n    - z-provider\n"
    (home / "config.yaml").write_text(config)
    for directory in ("a", "z"):
        root = home / "plugins" / "model-providers" if manifestless and directory == "z" else home / "plugins"
        _plugin(root, directory, f"{directory}-provider", name="shared", display=f"Plugin {directory}",
                command="talaria-test-cli-that-does-not-exist", models=(f"{directory}-model",))
        if manifestless and directory == "z":
            (root / directory / "plugin.yaml").unlink()
    sidecar = SidecarProcess(home)
    try:
        rows = sidecar.result("plugins.providers", {"profile_home": str(home)})["providers"]
        # No origin metadata distinguishes the winning registration; neither root may borrow its profile by name.
        expected = ["a-provider"] if disabled or manifestless else ["a-provider", "z-provider"]
        assert rows == [{"name": name, "display_name": name, "auth_type": "", "setup": "not_loaded"} for name in expected]
        assert sidecar.result("providers.model_ids", {"profile_home": str(home), "provider": "shared"})["model_ids"] == []
    finally:
        sidecar.close()


CREATE_CLIENT_PROFILE = textwrap.dedent(
    """
    from providers import register_provider
    from providers.base import ProviderProfile

    class ClientProfile(ProviderProfile):
        def create_client(self, *args, **kwargs):
            raise AssertionError("listing must never build a client")

    register_provider(ClientProfile(
        name={name!r}, display_name="Fake Client", auth_type="external_process", base_url="acp://{name}",
        process_command={command!r}, fallback_models=("client-1",),
    ))
    """
)


def _client_plugin(home: pathlib.Path, directory: str, cli: pathlib.Path, *, name: str = "fake-client") -> None:
    root = home / "plugins" / directory
    root.mkdir(parents=True)
    (root / "plugin.yaml").write_text(f"name: {directory}-provider\nkind: model-provider\nversion: 0.0.1\n")
    (root / "__init__.py").write_text(CREATE_CLIENT_PROFILE.format(name=name, command=str(cli)))


def _stub_cli(tmp_path: pathlib.Path) -> pathlib.Path:
    cli = tmp_path / "fake-client-cli"
    cli.write_text("#!/bin/sh\nexit 97\n")  # Listing must never run it.
    cli.chmod(0o755)
    return cli


@requires_agent
@pytest.mark.parametrize("isolation", ["in_process", "host"])
def test_a_plugin_profile_that_overrides_create_client_loads_only_where_its_agent_imports_it(tmp_path: pathlib.Path, isolation: str) -> None:
    home = tmp_path / "home" / ".hermes"
    _client_plugin(home, "fake-client", _stub_cli(tmp_path))
    (home / "config.yaml").write_text(f"plugins:\n  isolation: {isolation}\n")
    sidecar = SidecarProcess(home)
    try:
        rows = sidecar.result("plugins.providers", {"profile_home": str(home)})["providers"]
        models = sidecar.result("providers.model_ids", {"profile_home": str(home), "provider": "fake-client"})["model_ids"]
        if isolation == "host":  # The profile cannot cross the host boundary and never registers: its manifest row stays not_loaded.
            assert ([(row["name"], row["setup"]) for row in rows], models) == ([("fake-client-provider", "not_loaded")], []), rows
        else:  # Imported in-process, under the profile's own name.
            assert ([(row["name"], row["setup"]) for row in rows], models) == ([("fake-client", "ready")], ["client-1"]), rows
    finally:
        sidecar.close()


@requires_agent
def test_a_refused_client_profile_leaves_a_hosted_plugin_with_the_same_name_its_own(tmp_path: pathlib.Path) -> None:
    home = tmp_path / "home" / ".hermes"
    home.mkdir(parents=True)
    (home / "config.yaml").write_text("plugins:\n  isolation: host\n")
    cli = _stub_cli(tmp_path)
    _client_plugin(home, "a-client", cli, name="shared")
    _plugin(home / "plugins", "z-hosted", "z-hosted-provider", name="shared", display="Plugin z", command=str(cli), models=("z-model",))
    sidecar = SidecarProcess(home)
    try:
        rows = sidecar.result("plugins.providers", {"profile_home": str(home)})["providers"]
        models = sidecar.result("providers.model_ids", {"profile_home": str(home), "provider": "shared"})["model_ids"]
        assert ([(row["name"], row["setup"]) for row in rows], models) == ([("a-client-provider", "not_loaded"), ("shared", "ready")], ["z-model"]), rows
    finally:
        sidecar.close()


SIGN_IN_PROFILES = textwrap.dedent(
    """
    from providers import register_provider
    from providers.base import ProviderProfile

    fake_oauth = ProviderProfile(
        name="fake-oauth", display_name="Fake OAuth", auth_type={auth_type!r}, base_url="https://oauth.invalid/v1",
        refresh_credential=lambda entry: None,
    )
    fake_key = ProviderProfile(
        name="fake-key", display_name="Fake Key", auth_type="api_key", base_url="https://key.invalid/v1",
        env_vars=("FAKE_KEY_API_KEY",),
    )
    register_provider(fake_oauth)
    register_provider(fake_key)
    """
)


@requires_agent
@pytest.mark.parametrize("auth_type", ["oauth_external", "oauth_device_code"])
def test_an_oauth_plugin_is_ready_only_once_the_agent_holds_a_sign_in(tmp_path: pathlib.Path, auth_type: str) -> None:
    """A registered OAuth plugin with no pooled token reads as needing setup; a live or refreshable token makes it ready."""
    home = tmp_path / "home" / ".hermes"
    root = home / "plugins" / "fake-oauth"
    root.mkdir(parents=True)
    (root / "plugin.yaml").write_text("name: fake-oauth-provider\nkind: model-provider\nversion: 0.0.1\n")
    (root / "__init__.py").write_text(SIGN_IN_PROFILES.format(auth_type=auth_type))
    (home / "config.yaml").write_text("plugins:\n  isolation: in_process\n")

    def pool(*entries: dict) -> None:
        (home / "auth.json").write_text(json.dumps({"providers": {}, "credential_pool": {"fake-oauth": list(entries)}}))

    sidecar = SidecarProcess(home)
    try:
        def setup() -> dict:
            result = sidecar.result("plugins.providers", {"profile_home": str(home)})
            assert validate(result, load_schema("plugins.providers")) == []
            return {row["name"]: row["setup"] for row in result["providers"]}

        assert setup() == {"fake-oauth": "needs_setup", "fake-key": "needs_setup"}
        token = {"id": "synthetic", "label": "synthetic", "auth_type": "oauth", "source": "manual", "priority": 0, "access_token": "synthetic-access"}
        pool({**token, "expires_at_ms": 4102444800000})  # 2100-01-01
        assert setup()["fake-oauth"] == "ready"
        pool({**token, "expires_at_ms": 946684800000, "refresh_token": "synthetic-refresh"})  # expired in 2000
        assert setup()["fake-oauth"] == "ready"
        pool({**token, "expires_at_ms": 946684800000})  # expired, nothing to refresh with
        assert setup()["fake-oauth"] == "needs_setup"
        (home / ".env").write_text("FAKE_KEY_API_KEY=synthetic-key\n")
        assert setup()["fake-key"] == "ready"
    finally:
        sidecar.close()


# TAL-3211: a CLI profile that reads its own token store answers ``external_auth_evidence``; this one is signed in
# while the home holds a ``signed-in`` marker. The endpoint row has no local CLI login, so its evidence never decides.
CLI_LOGIN_PROFILES = textwrap.dedent(
    """
    from pathlib import Path
    from hermes_constants import get_hermes_home
    from providers import register_provider
    from providers.base import ProviderProfile

    class Profile(ProviderProfile):
        def external_auth_evidence(self):
            return (True, "marker") if (Path(get_hermes_home()) / "signed-in").exists() else (False, None)

    register_provider(Profile(name="fake-cli", display_name="Fake CLI", auth_type="external_process", base_url="acp://fake-cli",
                              process_command={command!r}, fallback_models=("cli-1",)))
    register_provider(Profile(name="fake-endpoint", display_name="Fake Endpoint", auth_type="external_process",
                              base_url="acp+tcp://127.0.0.1:9", fallback_models=("endpoint-1",)))
    """
)


@requires_agent
def test_an_external_process_plugin_is_ready_only_with_sign_in_evidence(tmp_path: pathlib.Path) -> None:
    """A CLI that resolves but reports no verified sign-in needs setup; an ``acp+tcp://`` endpoint stays ready."""
    home = tmp_path / "home" / ".hermes"
    root = home / "plugins" / "fake-cli"
    root.mkdir(parents=True)
    cli = tmp_path / "fake-cli"
    cli.write_text("#!/bin/sh\nexit 97\n")  # Listing must never run it.
    cli.chmod(0o755)
    (root / "plugin.yaml").write_text("name: fake-cli-provider\nkind: model-provider\nversion: 0.0.1\n")
    (root / "__init__.py").write_text(CLI_LOGIN_PROFILES.format(command=str(cli)))
    (home / "config.yaml").write_text("plugins:\n  isolation: in_process\n")
    sidecar = SidecarProcess(home)
    try:
        def setup() -> dict:
            result = sidecar.result("plugins.providers", {"profile_home": str(home)})
            assert validate(result, load_schema("plugins.providers")) == []
            return {row["name"]: row["setup"] for row in result["providers"]}

        assert setup() == {"fake-cli": "needs_setup", "fake-endpoint": "ready"}
        (home / "signed-in").touch()
        assert setup() == {"fake-cli": "ready", "fake-endpoint": "ready"}
    finally:
        sidecar.close()


@requires_agent
def test_a_signed_out_cli_login_refuses_the_turn_with_the_agents_sign_in_sentence(tmp_path: pathlib.Path) -> None:
    """Every pooled login of a CLI provider signed out: resolution refuses with ``cli_login_required`` and the Agent's
    own sentence, while a provider with no credential at all stays ``credential_missing``."""
    home = tmp_path / "home" / ".hermes"
    home.mkdir(parents=True)
    (home / "config.yaml").write_text("plugins:\n  isolation: in_process\n")
    cli = tmp_path / "fake-cli"
    cli.write_text("#!/bin/sh\nexit 97\n")  # Resolution must never run it.
    cli.chmod(0o755)
    _plugin(home / "plugins", "fake-sub", "fake-sub-provider", name="fake-sub", display="Fake Subscription", command=str(cli), models=("sub-1",))
    login = {"id": "synthetic", "label": "work", "auth_type": "api_key", "source": "manual", "priority": 0,
             "access_token": "synthetic-login", "last_status": "dead"}
    (home / "auth.json").write_text(json.dumps({"version": 1, "credential_pool": {"fake-sub": [login]}}))
    sidecar = _chat_runtime_sidecar(home, "sub-1")
    try:
        refused, _ = sidecar.call("test.chat_runtime", {"profile_home": str(home), "requested": "fake-sub"})
        error = refused.get("error", {})
        assert error.get("data", {}).get("condition") == "cli_login_required", refused
        assert "signed out" in error["message"] and "hermes auth list fake-sub" in error["message"], refused
        missing, _ = sidecar.call("test.chat_runtime", {"profile_home": str(home), "requested": "anthropic"})
        assert missing.get("error", {}).get("data", {}).get("condition") == "credential_missing", missing
    finally:
        sidecar.close()


@requires_agent
def test_a_provider_that_left_core_offers_its_catalog_plugin(tmp_path: pathlib.Path) -> None:
    home = tmp_path / "home" / ".hermes"
    home.mkdir(parents=True)
    (home / "config.yaml").write_text("model:\n  provider: copilot\n  default: gpt-5.5\n")
    profile = {name: home / "profiles" / name for name in ("custom", "installed", "off")}
    for path in profile.values():
        path.mkdir(parents=True)
    (profile["custom"] / "config.yaml").write_text("model:\n  provider: github\n  default: m\ncustom_providers:\n  - name: github\n    base_url: https://git.invalid/v1\n")
    for name, extra in (("installed", ""), ("off", "plugins:\n  disabled:\n    - github-copilot\n")):
        (profile[name] / "config.yaml").write_text(f"model:\n  provider: copilot\n  default: gpt-5.5\n{extra}")
        _plugin(profile[name] / "plugins", "github-copilot", "github-copilot", name="copilot", display="GitHub Copilot",
                command="talaria-test-cli-that-does-not-exist", models=("gpt-5.5",))
    sidecar = SidecarProcess(home)
    try:
        def rows(path: pathlib.Path) -> list[dict]:
            result = sidecar.result("plugins.providers", {"profile_home": str(path)})
            assert validate(result, load_schema("plugins.providers")) == []
            return result["providers"]

        assert rows(home) == [{"name": "copilot", "display_name": "GitHub Copilot", "auth_type": "", "setup": "not_installed", "install_hint": "github-copilot"}]
        # The profile's own endpoint under an old alias is not Copilot.
        assert rows(profile["custom"]) == []
        # The plugin supplies the provider: its own row, no offer.
        assert [(row["name"], row["setup"], row.get("install_hint")) for row in rows(profile["installed"])] == [("copilot", "missing_cli", None)]
        # A disabled plugin cannot be installed again, so it reads as not loaded.
        assert [(row["name"], row["setup"], row.get("install_hint")) for row in rows(profile["off"])] == [("copilot", "not_loaded", None)]
    finally:
        sidecar.close()


USAGE_PROFILES = textwrap.dedent(
    '''
    from datetime import datetime, timezone
    from pathlib import Path

    from agent.account_usage import AccountUsageSnapshot, AccountUsageWindow
    from providers import register_provider
    from providers.base import ProviderProfile

    # The plugin's sign-in lives in its profile's home, not beside its code: Agent 0.23.2 runs a frozen copy of the code.
    ACCOUNT = Path({account!r})


    class UsageProfile(ProviderProfile):
        def fetch_account_usage(self, *, base_url=None, api_key=None):
            at = datetime(2027, 1, 15, 8, 0, tzinfo=timezone.utc)
            if not ACCOUNT.is_file():
                return AccountUsageSnapshot(provider=self.name, source="synthetic", fetched_at=at, unavailable_reason="no synthetic subscription login found")
            used = float(ACCOUNT.read_text())
            return AccountUsageSnapshot(provider=self.name, source="synthetic", fetched_at=at, title="Synthetic plan", plan="max",
                                        windows=(AccountUsageWindow(label="Current session", used_percent=used),), details=(f"account {{used:g}}",))


    fake_usage = UsageProfile(name="fake-usage", display_name="Fake Usage", auth_type="api_key", base_url="https://usage.invalid/v1")
    fake_plain = ProviderProfile(name="fake-plain", display_name="Fake Plain", auth_type="api_key", base_url="https://plain.invalid/v1")
    register_provider(fake_usage)
    register_provider(fake_plain)
    '''
)


@requires_agent
@pytest.mark.parametrize("isolation", ["in_process", "host"])
def test_a_plugin_usage_hook_is_declared_and_read_only_in_its_own_profile(tmp_path: pathlib.Path, isolation: str) -> None:
    """TAL-2187: an overridden ``fetch_account_usage`` advertises account usage and ``usage.account`` reads that profile's own copy."""
    home = tmp_path / "home" / ".hermes"
    other, bare = home / "profiles" / "other", home / "profiles" / "bare"
    for profile, used in ((home, "12"), (other, "64"), (bare, None)):
        profile.mkdir(parents=True, exist_ok=True)
        (profile / "config.yaml").write_text(f"plugins:\n  isolation: {isolation}\n")
        if used is None:
            continue
        root = profile / "plugins" / "fake-usage"
        root.mkdir(parents=True)
        (root / "plugin.yaml").write_text("name: fake-usage-provider\nkind: model-provider\nversion: 0.0.1\n")
        (root / "__init__.py").write_text(USAGE_PROFILES.format(account=str(profile / "synthetic-account")))
        (profile / "synthetic-account").write_text(used)
    sidecar = SidecarProcess(home)
    try:
        listing = sidecar.result("plugins.providers", {"profile_home": str(home)})
        assert validate(listing, load_schema("plugins.providers")) == []
        rows = {row["name"]: row for row in listing["providers"]}
        assert rows["fake-usage"].get("account_usage") is True, rows
        # The base no-op hook is not a usage capability; detection never calls a hook.
        assert "account_usage" not in rows["fake-plain"], rows

        def read(profile: pathlib.Path) -> dict:
            result = sidecar.result("usage.account", {"profile_home": str(profile), "provider": "fake-usage"})
            assert validate(result, load_schema("usage.account")) == []
            return result["snapshot"]

        own = read(home)
        assert (own["provider"], own["available"], own["title"], own["details"]) == ("fake-usage", True, "Synthetic plan", ["account 12"]), own
        assert [(w["label"], w["used_percent"]) for w in own["windows"]] == [("Current session", 12.0)]
        # Before v1.1.0 the plugin-host wire carries no datetime: a hosted snapshot's time reads as unknown, not malformed.
        dated = isolation == "in_process" or _agent_defines("wire_result", "hermes_cli/plugin_host_profiles.py")
        assert own["fetched_at"] == ("2027-01-15T08:00:00Z" if dated else None), own
        # A same-named plugin in another profile reads its own account, never this one's.
        named = read(other)
        assert (named["available"], [w["used_percent"] for w in named["windows"]]) == (True, [64.0]), named
        # A profile without the plugin never borrows another profile's hook.
        assert read(bare) == {"provider": "fake-usage", "available": False, "unavailable_reason": "fake-usage is not an enabled provider plugin in this profile.", "windows": [], "details": []}
        # A lost sign-in keeps the plugin's own reason.
        (home / "synthetic-account").unlink()
        signed_out = read(home)
        assert (signed_out["available"], signed_out["unavailable_reason"]) == (False, "no synthetic subscription login found"), signed_out
        # A hook that raises reads as unavailable under the Agent's own name for the failure, never the plugin's text.
        (home / "synthetic-account").write_text("not-a-number")
        broken = read(home)
        assert (broken["available"], broken["unavailable_reason"]) == (False, "ValueError"), broken
    finally:
        sidecar.close()


AGY_PROFILE = textwrap.dedent(
    '''
    from datetime import datetime, timezone

    from agent.account_usage import AccountUsageSnapshot, AccountUsageWindow
    from providers import register_provider
    from providers.base import ProviderProfile


    class HookedProfile(ProviderProfile):
        def fetch_account_usage(self, *, base_url=None, api_key=None):
            return AccountUsageSnapshot(provider=self.name, source="synthetic", fetched_at=datetime(2027, 1, 15, 8, 0, tzinfo=timezone.utc),
                                        title="Plugin hook", windows=(AccountUsageWindow(label="Hooked", used_percent=7.0),))


    register_provider(({cls})(name="antigravity-acp", display_name="Antigravity ACP", auth_type="external_process",
                               base_url="acp://antigravity-acp", process_command="agy-missing", aliases=("agy",)))
    '''
)


@requires_agent
@pytest.mark.parametrize("isolation", ["in_process", "host"])
def test_the_antigravity_plugin_reads_agys_quota_until_it_ships_a_usage_hook(tmp_path: pathlib.Path, isolation: str) -> None:
    """TAL-3047: the hook-less antigravity-acp plugin advertises account usage and answers from ``agy usage``;
    a release that adds the hook answers through it."""
    home = tmp_path / "home" / ".hermes"
    hooked = home / "profiles" / "hooked"
    for profile, cls in ((home, "ProviderProfile"), (hooked, "HookedProfile")):
        profile.mkdir(parents=True, exist_ok=True)
        (profile / "config.yaml").write_text(f"plugins:\n  isolation: {isolation}\n")
        root = profile / "plugins" / "antigravity-acp"
        root.mkdir(parents=True)
        (root / "plugin.yaml").write_text("name: antigravity-acp\nkind: model-provider\nversion: 0.8.0\n")
        (root / "__init__.py").write_text(AGY_PROFILE.format(cls=cls))
    # No agy CLI on the server: the disposable home has none and PATH drops any directory holding one, so nothing launches.
    path = os.pathsep.join(d for d in os.environ.get("PATH", "").split(os.pathsep) if d and not (pathlib.Path(d) / "agy").exists())
    sidecar = SidecarProcess(home, env={"PATH": path})
    try:
        def read(profile: pathlib.Path) -> tuple[dict, dict]:
            listing = sidecar.result("plugins.providers", {"profile_home": str(profile)})
            result = sidecar.result("usage.account", {"profile_home": str(profile), "provider": "antigravity-acp"})
            assert validate(result, load_schema("usage.account")) == []
            return {row["name"]: row for row in listing["providers"]}["antigravity-acp"], result["snapshot"]

        row, snapshot = read(home)
        assert row.get("account_usage") is True, row
        assert {k: snapshot[k] for k in ("provider", "title", "available", "unavailable_reason", "windows")} == {
            "provider": "antigravity-acp", "title": "Antigravity limits", "available": False,
            "unavailable_reason": "Install the Antigravity CLI (agy) 1.5.22 or newer on the server and sign in to see its limits.", "windows": []}, snapshot
        row, snapshot = read(hooked)
        assert row.get("account_usage") is True, row
        assert (snapshot["title"], [(w["label"], w["used_percent"]) for w in snapshot["windows"]]) == ("Plugin hook", [("Hooked", 7.0)]), snapshot
    finally:
        sidecar.close()


GENERATION_PROFILE = textwrap.dedent(
    """
    from providers import register_provider
    from providers.base import ProviderProfile

    register_provider(ProviderProfile(
        name="fake-gen", display_name="Fake Generation", auth_type="external_process", base_url="acp://fake-gen",
        process_command={command!r}, fallback_models={models!r},
    ))
    """
)


@requires_agent
def test_an_updated_plugin_is_attributed_through_its_current_native_generation(tmp_path: pathlib.Path) -> None:
    """TAL-2289: a plugin the Agent runs from a frozen copy stays its manifest's provider across updates."""
    home = tmp_path / "home" / ".hermes"
    root = home / "plugins" / "fake-gen"
    root.mkdir(parents=True)
    (home / "config.yaml").write_text("plugins:\n  isolation: in_process\n")
    cli = tmp_path / "fake-gen-cli"
    cli.write_text("#!/bin/sh\nexit 97\n")  # Listing and resolution must never run it.
    cli.chmod(0o755)
    (root / "plugin.yaml").write_text("name: fake-gen-provider\nkind: model-provider\nversion: 0.0.1\n")

    def install(source: str) -> None:
        (root / "__init__.py").write_text(source)
        stamp = time.time_ns() + 10_000_000_000  # move the plugin dir stamp the Agent's rescan watches
        os.utime(home / "plugins", ns=(stamp, stamp))

    install(GENERATION_PROFILE.format(command=str(cli), models=("gen-1",)))
    # Capture a live profile object, then ask whether that same object still owns the provider after an update.
    script = textwrap.dedent("""
        from pathlib import Path
        from talaria_sidecar import __main__ as main
        from talaria_sidecar.home import scoped_home
        from talaria_sidecar.methods.providers import installed_plugin_profiles
        build = main.build_methods
        captured = {}
        def methods(runtime):
            handlers = build(runtime)
            import providers
            providers._PLUGIN_DIR_STAMP_TTL_SECONDS = 0  # every lookup re-checks the plugin dir stamp, so an update needs no wait
            def capture(ctx, params):
                import providers
                runtime.load()
                with scoped_home(Path(params["profile_home"])):
                    captured["profile"] = providers.get_provider_profile("fake-gen")
                    return {"captured": captured["profile"] is not None}
            def captured_owns(ctx, params):
                runtime.load()
                with scoped_home(Path(params["profile_home"])):
                    return {"owns": any(p is captured["profile"] for _name, p in installed_plugin_profiles())}
            handlers["test.capture"] = capture
            handlers["test.captured_owns"] = captured_owns
            return handlers
        main.build_methods = methods
        raise SystemExit(main.main())
    """)
    sidecar = SidecarProcess(home, command=[AGENT_PYTHON, "-c", script])
    scope = {"profile_home": str(home)}

    def state() -> tuple:
        rows = [(row["name"], row["setup"]) for row in sidecar.result("plugins.providers", scope)["providers"]]
        return rows, sidecar.result("providers.model_ids", {**scope, "provider": "fake-gen"})["model_ids"]

    try:
        assert state() == ([("fake-gen", "ready")], ["gen-1"])
        assert sidecar.result("test.capture", scope) == {"captured": True}
        assert sidecar.result("test.captured_owns", scope) == {"owns": True}
        # An update publishes the new generation; the cached object from the previous one no longer owns the provider.
        install(GENERATION_PROFILE.format(command=str(cli), models=("gen-two",)))
        assert state() == ([("fake-gen", "ready")], ["gen-two"])
        assert sidecar.result("test.captured_owns", scope) == {"owns": False}
        # A failed update leaves the previous generation serving, still attributed to its manifest.
        sidecar.result("test.capture", scope)
        install("raise RuntimeError('broken update')\n")
        assert state() == ([("fake-gen", "ready")], ["gen-two"])
        assert sidecar.result("test.captured_owns", scope) == {"owns": True}
    finally:
        sidecar.close()


@requires_agent
@pytest.mark.parametrize("manifestless", [False, True], ids=["both-manifests", "manifestless"])
def test_plugins_sharing_a_directory_name_are_not_attributed_through_native_ownership(tmp_path: pathlib.Path, manifestless: bool) -> None:
    """The Agent names a plugin's module after its directory, so same-named flat and model-providers plugins share an owner."""
    home = tmp_path / "home" / ".hermes"
    home.mkdir(parents=True)
    (home / "config.yaml").write_text("plugins:\n  isolation: in_process\n")
    nested = home / "plugins" / "model-providers"
    for parent, manifest in ((home / "plugins", "dup-flat-provider"), (nested, "dup-nested-provider")):
        _plugin(parent, "fake-dup", manifest, name="fake-dup", display=manifest, command="talaria-test-cli-that-does-not-exist", models=(manifest,))
    if manifestless:
        # A manifest-less category plugin is no enabled root, but the Agent still imports it under the shared module name.
        (nested / "fake-dup" / "plugin.yaml").unlink()
    sidecar = SidecarProcess(home)
    try:
        rows = sidecar.result("plugins.providers", {"profile_home": str(home)})["providers"]
        expected = [("dup-flat-provider", "not_loaded")] + ([] if manifestless else [("dup-nested-provider", "not_loaded")])
        assert sorted((row["name"], row["setup"]) for row in rows) == expected, rows
        # Neither plugin owns fake-dup, so the Agent's model list for it is refused like a chat would be.
        assert sidecar.result("providers.model_ids", {"profile_home": str(home), "provider": "fake-dup"})["model_ids"] == []
    finally:
        sidecar.close()
