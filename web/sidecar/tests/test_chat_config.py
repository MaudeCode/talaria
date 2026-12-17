"""Turn setup shares one Agent config read without retaining its mutable values."""

import copy
import dataclasses
import types
from unittest.mock import Mock

import pytest

from conftest import fake_module
from talaria_sidecar.methods import chat
from talaria_sidecar.methods import config as config_methods
from test_chat_turn import Ctx, FakeAgent, _agent_surface, _params


def _stub_turn(monkeypatch, tmp_path, cfg, session_id):
    """One session whose turns read ``cfg`` through a stubbed Agent config; returns that config module and the turn params."""
    config = types.ModuleType('hermes_cli.config')
    config.load_config = Mock(side_effect=lambda: copy.deepcopy(cfg))
    config.load_config_readonly = Mock(side_effect=lambda: cfg)
    config.DEFAULT_CONFIG = {'checkpoints': {'enabled': False, 'max_snapshots': 3, 'max_total_size_mb': 20, 'max_file_size_mb': 2}}
    modules = {
        'hermes_cli': {},
        'hermes_cli.config': vars(config),
        'hermes_cli.tools_config': {'_get_platform_tools': lambda c, platform: c.get('platform_toolsets', {}).get(platform, ['file'])},
        'hermes_cli.fallback_config': {'get_fallback_chain': lambda c: c.get('fallback_providers')},
        'hermes_cli.cli_config_load': {'_resolve_prefill_messages_file': lambda c: None, '_load_prefill_messages': lambda path, home: None},
        'hermes_cli.models': {'normalize_provider': lambda provider: provider},
        'hermes_constants': {'get_hermes_home': lambda: tmp_path},
        'agent.skill_utils': {'parse_config_string_list': lambda value: value or []},
    }
    for name, attrs in modules.items():
        fake_module(monkeypatch, name, **attrs)
    _agent_surface(monkeypatch)
    monkeypatch.setattr(chat, '_resolve_runtime', lambda *args: {'model': 'm', 'provider': 'p'})
    monkeypatch.setattr(chat, '_discover_mcp_tools', lambda run: None)
    FakeAgent.instances.clear()
    monkeypatch.setattr(chat, '_agent_class', lambda: FakeAgent)
    return config, {**_params(session_id, str(tmp_path)), 'profile_home': str(tmp_path)}


@pytest.mark.parametrize('override', [None, ['file']])
@pytest.mark.parametrize('configured', [False, True])
def test_turn_reads_config_once_and_refreshes_between_turns(monkeypatch, tmp_path, override, configured):
    cfg = {
        'model': {'default': 'm', 'extra_body': {'nested': ['original']}},
        'agent': {'disabled_toolsets': ['todo']},
        'platform_toolsets': {'cli': ['web']},
        'provider_routing': {'only': ['provider-a']},
        'checkpoints': {'enabled': True, 'max_snapshots': 7},
        'fallback_providers': [{'provider': 'backup', 'model': 'fallback'}],
    } if configured else {}
    original = copy.deepcopy(cfg)
    config, params = _stub_turn(monkeypatch, tmp_path, cfg, 'config-first')
    params = {**params, 'enabled_toolsets': override}
    for index in range(2):
        config.load_config.reset_mock()
        config.load_config_readonly.reset_mock()
        assert chat.start(Ctx(), {**params, 'stream_id': f'config-{index}'})['status'] == 'completed'
        reads = config.load_config.call_count + config.load_config_readonly.call_count
        assert reads <= 1, f'turn setup loaded the config {reads} times'
        config.load_config_readonly.assert_called_once_with()
        kwargs = FakeAgent.instances[-1].kwargs
        assert kwargs['disabled_toolsets'] == (['todo' if index == 0 else 'changed'] if configured else [])
        assert kwargs['checkpoints_enabled'] is configured
        # Profile defaults carry Talaria's harness toolset (TAL-1963); an override is sent as is.
        assert kwargs['enabled_toolsets'] == (override if override is not None else ['web', 'harness'] if configured else ['file', 'harness'])
        if configured:
            assert kwargs['providers_allowed'] == ['provider-a']
            assert kwargs['checkpoint_max_snapshots'] == 7 + index
            assert kwargs['fallback_model'][0]['model'] == 'fallback'
            assert kwargs['request_overrides']['extra_body']['nested'] == ['original']
        if configured and index == 1:
            kwargs['providers_allowed'].append('agent-edit')
            kwargs['fallback_model'][0]['model'] = 'agent-edit'
            kwargs['request_overrides']['extra_body']['nested'].append('agent-edit')
            assert cfg == original, 'Agent kwargs mutated the shared read-only config'
        if index == 0:
            cfg['agent'] = {'disabled_toolsets': ['changed'] if configured else []}
            # Only a real true enables them: a quoted 'false' stays off.
            cfg['checkpoints'] = {'enabled': True if configured else 'false', 'max_snapshots': 8 if configured else 3}
            original = copy.deepcopy(cfg)


def test_a_prepare_ahead_change_rebuilds_the_resident_agent(monkeypatch, tmp_path):
    """TAL-1825: the Agent reads ``compression.prepare_ahead`` once, at construction."""
    cfg = {'compression': {'prepare_ahead': False}}
    _config, params = _stub_turn(monkeypatch, tmp_path, cfg, 'prepare-ahead')
    built = []
    for index, value in enumerate((False, False, True)):
        cfg['compression'] = {'prepare_ahead': value}
        assert chat.start(Ctx(), {**params, 'stream_id': f'prepare-ahead-{index}'})['status'] == 'completed'
        built.append(len(FakeAgent.instances))
    assert built == [1, 1, 2]


@pytest.mark.parametrize(('key', 'declared'), [('compression.prepare_ahead', True), ('compression.absent', False), ('compression.threshold.deeper', False), ('absent.prepare_ahead', False)])
def test_declares_key_walks_the_agent_defaults(monkeypatch, key, declared):
    fake_module(monkeypatch, 'hermes_cli.config', DEFAULT_CONFIG={'compression': {'threshold': 0.5, 'prepare_ahead': False}})
    assert config_methods.declares_key(key) is declared


@pytest.mark.parametrize(('prepare_ahead', 'key', 'expected'), [
    (False, 'compression.prepare_ahead', False),  # v1.0.1, v1.0.2
    (True, 'compression.prepare_ahead', True),  # v1.0.3
    (True, 'compression.absent', None),
])
def test_agent_default_reads_the_agent_defaults(monkeypatch, prepare_ahead, key, expected):
    """TAL-3178: an unset key runs with the Agent's own default, which v1.0.3 turned on for prepared compaction."""
    fake_module(monkeypatch, 'hermes_cli.config', DEFAULT_CONFIG={'compression': {'threshold': 0.5, 'prepare_ahead': prepare_ahead}})
    assert config_methods.agent_default(key) is expected


@pytest.mark.parametrize(('defaults', 'declared'), [
    ({'x_search': {'provider': None, 'model': 'grok-4.5'}}, True),
    ({'x_search': {'model': 'grok-4.5'}}, False),
    ({}, False),
])
def test_declares_key_gates_x_search_provider_on_agent_defaults(monkeypatch, defaults, declared):
    """TAL-3128: `x_search.provider` exists in v1.0.1+ DEFAULT_CONFIG (default None), not in v1.0.0 or v0.23.6."""
    fake_module(monkeypatch, 'hermes_cli.config', DEFAULT_CONFIG=defaults)
    assert config_methods.declares_key('x_search.provider') is declared


def _discussion_limits_module(monkeypatch, *fields):
    """TAL-1828: an Agent's ``gateway.hosted_room_discussion``; no fields means the module predates the limits."""
    module = fake_module(monkeypatch, 'gateway.hosted_room_discussion')
    if fields:
        module.DiscussionLimits = dataclasses.make_dataclass('DiscussionLimits', fields)
    fake_module(monkeypatch, 'hermes_cli.config', DEFAULT_CONFIG={})


@pytest.mark.parametrize(('key', 'declared'), [('hosted_rooms.discussion.max_rounds', True), ('hosted_rooms.discussion.max_messages', True), ('hosted_rooms.discussion.absent', False), ('hosted_rooms.discussion', False), ('other.max_rounds', False)])
def test_declares_key_answers_for_the_discussion_limits_the_agent_reads_without_a_default(monkeypatch, key, declared):
    _discussion_limits_module(monkeypatch, 'max_rounds', 'max_messages')
    assert config_methods.declares_key(key) is declared


def test_declares_key_denies_the_discussion_limits_on_an_agent_without_them(monkeypatch):
    _discussion_limits_module(monkeypatch)
    assert config_methods.declares_key('hosted_rooms.discussion.max_rounds') is False


@pytest.mark.parametrize(('has_policy', 'key', 'declared'), [(True, 'security.redact_phone_numbers', True), (False, 'security.redact_phone_numbers', False), (True, 'security.redact_other', False)])
def test_declares_key_answers_for_the_phone_policy_the_agent_reads_without_a_default(monkeypatch, has_policy, key, declared):
    """TAL-2651: the chat phone opt-out exists only where the Agent ships ``agent.redact_phone_policy``."""
    _discussion_limits_module(monkeypatch)
    module = fake_module(monkeypatch, 'agent.redact_phone_policy')
    if has_policy:
        module.chat_keeps_phone_numbers = lambda: False
    assert config_methods.declares_key(key) is declared


def test_reasoning_efforts_ships_the_agent_levels_trimmed_lowercased_and_unique(monkeypatch):
    """TAL-2506: the sidecar normalizes the Agent's levels once, so no client has to."""
    fake_module(monkeypatch, 'hermes_cli.main_provider_setup', _main_model_reasoning_efforts=lambda model, provider: [' High', 'high', '', 'LOW'])
    assert config_methods.reasoning_efforts('m', 'p')['efforts'] == ['high', 'low']


def _reasoning_efforts_rpc(monkeypatch, tmp_path, params):
    import contextlib

    from talaria_sidecar import home as home_mod
    from talaria_sidecar.methods import Registry

    monkeypatch.setattr(home_mod, 'scoped_home', lambda path, **kwargs: contextlib.nullcontext(path))
    registry = Registry(runtime=types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    config_methods.register(registry)
    return registry.methods['models.reasoning_efforts'](Ctx(), {'profile_home': str(tmp_path), **params})


def test_reasoning_efforts_filters_persistent_with_base_url_and_reports_rejection(monkeypatch, tmp_path):
    """TAL-3247: pass base_url into filter_persistent so custom proxies drop persistent and return the Agent refusal."""
    seen: list[tuple[tuple[str, ...], str, str, str | None]] = []

    def filter_persistent(levels, provider, model, base_url=None, api_mode=None):
        seen.append((tuple(levels), provider, model, base_url))
        if provider in ('openai', 'openai-codex') and model == 'gpt-6.3-astra' and not base_url:
            return tuple(levels)
        return tuple(lv for lv in levels if lv != 'persistent')

    def persistent_rejection(effort, provider, model, base_url=None, api_mode=None):
        if provider in ('openai', 'openai-codex') and model == 'gpt-6.3-astra' and not base_url:
            return None
        return f'Persistent reasoning is only available for GPT-6.3 Astra on OpenAI or ChatGPT/Codex routes (current model: {model or "unknown"}).'

    fake_module(monkeypatch, 'hermes_cli.main_provider_setup', _main_model_reasoning_efforts=lambda model, provider: ['low', 'high', 'persistent'])
    fake_module(monkeypatch, 'hermes_cli.reasoning_persistent', filter_persistent=filter_persistent, persistent_rejection=persistent_rejection)

    custom = _reasoning_efforts_rpc(monkeypatch, tmp_path, {'model': 'gpt-6.3-astra', 'provider': 'openai', 'base_url': 'https://proxy.example/v1'})
    assert custom['efforts'] == ['low', 'high']
    assert custom['persistent_rejection'] == 'Persistent reasoning is only available for GPT-6.3 Astra on OpenAI or ChatGPT/Codex routes (current model: gpt-6.3-astra).'
    assert seen[-1] == (('low', 'high', 'persistent'), 'openai', 'gpt-6.3-astra', 'https://proxy.example/v1')

    official = _reasoning_efforts_rpc(monkeypatch, tmp_path, {'model': 'gpt-6.3-astra', 'provider': 'openai'})
    assert official['efforts'] == ['low', 'high', 'persistent']
    assert official['persistent_rejection'] is None
    assert seen[-1] == (('low', 'high', 'persistent'), 'openai', 'gpt-6.3-astra', None)


def test_reasoning_efforts_leaves_list_unchanged_without_reasoning_persistent_module(monkeypatch, tmp_path):
    """TAL-3247: older Agents without hermes_cli.reasoning_persistent keep the Agent's list as is."""
    import sys

    fake_module(monkeypatch, 'hermes_cli.main_provider_setup', _main_model_reasoning_efforts=lambda model, provider: ['low', 'medium', 'high'])
    monkeypatch.setitem(sys.modules, 'hermes_cli.reasoning_persistent', None)
    result = _reasoning_efforts_rpc(monkeypatch, tmp_path, {'model': 'gpt-6.3-astra', 'provider': 'openai', 'base_url': 'https://proxy.example/v1'})
    assert result['efforts'] == ['low', 'medium', 'high']
    assert result['persistent_rejection'] is None
