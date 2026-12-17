"""`providers.model_ids` flags the Agent's curated placeholder for an unreachable catalog (TAL-799)."""
import json
import sys
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace

from conftest import fake_module, load_schema, validate
from talaria_sidecar.methods import Registry, providers


def install_models(monkeypatch, answer):
    class CuratedFallbackModels(list):
        pass

    fake_module(monkeypatch, 'hermes_cli.models', CuratedFallbackModels=CuratedFallbackModels,
                provider_model_ids=lambda provider, *, force_refresh=False: answer(CuratedFallbackModels))
    monkeypatch.setattr(providers, '_unavailable_plugin', lambda provider_id: False)


def test_a_curated_fallback_list_is_flagged(monkeypatch):
    install_models(monkeypatch, lambda curated: curated(['claude-fable-5.1', 'claude-opus-5-5']))
    assert providers.model_ids('anthropic', force_refresh=False) == (['claude-fable-5.1', 'claude-opus-5-5'], True)


def test_a_live_list_is_not(monkeypatch):
    install_models(monkeypatch, lambda curated: ['claude-fable-5.1'])
    assert providers.model_ids('anthropic', force_refresh=False) == (['claude-fable-5.1'], False)


def test_a_forced_refresh_revalidates_the_agent_catalog_once_and_tolerates_its_failure(monkeypatch):
    install_models(monkeypatch, lambda curated: ['claude-fable-5.1'])
    calls = []

    def refresh_catalogs():
        calls.append(1)
        raise OSError('manifest unreachable')

    fake_module(monkeypatch, 'hermes_cli.model_catalog', refresh_catalogs=refresh_catalogs)
    assert providers.model_ids('anthropic', force_refresh=False) == (['claude-fable-5.1'], False)
    assert calls == []
    assert providers.model_ids('anthropic', force_refresh=True) == (['claude-fable-5.1'], False)
    assert calls == [1]


def test_native_plan_metadata_is_bounded_to_the_selected_provider(monkeypatch):
    fixture = json.loads((Path(__file__).parents[3] / 'contracts/fixtures/plan-allowance.json').read_text())
    install_plan_inventory(monkeypatch, [
        {'slug': 'nous', **fixture, 'unavailable_models': [], 'api_key': 'synthetic-secret'},
        {'slug': 'foreign', 'plan_usage': {'plan': 'wrong account'}},
    ])
    result = providers.model_allowance_snapshot('nous', force_refresh=False)
    assert result['plan_usage'] == fixture['plan_usage']
    assert result['usage_levels'] == fixture['usage_levels']
    assert result['metadata_status'] == 'current'
    assert 'synthetic-secret' not in json.dumps(result)
    assert providers.model_allowance_snapshot('foreign', force_refresh=False) == {}


def test_recorded_window_plan_survives_model_ids_validation(monkeypatch, tmp_path):
    row = json.loads((Path(__file__).parent / 'fixtures/nous-window-plan-v1.0.5.json').read_text())
    install_models(monkeypatch, lambda curated: row['models'] + ['outside-inventory'])
    install_plan_inventory(monkeypatch, [row])
    monkeypatch.setattr(providers, 'scoped_home', nullcontext)
    registry = Registry(SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    providers.register(registry)
    method = 'providers.model_ids'
    result = registry.methods[method](None, {'provider': 'nous', 'profile_home': str(tmp_path)})

    assert validate(result, load_schema(method)) == []
    assert result['model_ids'] == row['models'] + ['outside-inventory']
    assert result['plan_usage'] == {**row['plan_usage'], 'top_tier_model_ids': []}
    assert result['metadata_status'] == 'current'
    assert result['usage_window_model_ids'] == row['models']
    assert result['usage_levels'] == {'free': 'free', 'subscribed': 'free'}
    assert result['usage_comparison'] == {
        'basis': {'model_id': row['usage_basis'], 'name': row['usage_basis_name']},
        'multipliers': row['usage_multipliers'],
    }


def test_window_comparison_drops_invalid_multipliers_and_requires_a_named_basis(monkeypatch):
    row = json.loads((Path(__file__).parent / 'fixtures/nous-window-plan-v1.0.5.json').read_text())
    row['models'] += ['fractional', 'zero', 'boolean', 'huge', 'infinite', 'string']
    row['usage_multipliers'].update({
        'fractional': 0.4, 'zero': 0, 'boolean': True, 'huge': 100001,
        'infinite': float('inf'), 'string': '3', 'outside-inventory': 4,
    })
    install_plan_inventory(monkeypatch, [row])
    result = providers.model_allowance_snapshot('nous', force_refresh=False)
    assert result['usage_comparison']['multipliers'] == {'included': 1, 'fractional': 0.4}

    for missing in ('usage_basis', 'usage_basis_name'):
        install_plan_inventory(monkeypatch, [{**row, missing: ' '}])
        result = providers.model_allowance_snapshot('nous', force_refresh=False)
        assert 'usage_comparison' not in result
        assert result['metadata_status'] == 'current'


def install_plan_inventory(monkeypatch, rows, *, fresh=True):
    fake_module(monkeypatch, 'hermes_cli.inventory', load_picker_context=lambda: None,
                build_model_options_payload=lambda context, **kwargs: {'providers': rows})
    fake_module(monkeypatch, 'hermes_cli.model_picker_usage', nous_picker_usage=lambda: object() if fresh else None)


def test_pending_native_entitlement_is_unknown_not_unavailable(monkeypatch):
    install_plan_inventory(monkeypatch, [
        {'slug': 'nous', 'free_tier_pending': True, 'unavailable_models': ['model-a']},
    ], fresh=False)
    result = providers.model_allowance_snapshot('nous', force_refresh=False)
    assert result['metadata_status'] == 'pending'
    assert result['unavailable_model_ids'] == []


def test_direct_usage_carries_native_gauge_and_omits_missing_capability(monkeypatch):
    from talaria_sidecar.methods import chat
    gauge = {'id': 'day', 'label': 'Today', 'used_bp': 8000, 'resets_at_ms': None}
    native = fake_module(monkeypatch, 'gateway.session_usage', plan_gauge=lambda agent: gauge)
    agent = SimpleNamespace(session_prompt_tokens=42)
    assert chat._usage(agent)['plan_gauge'] == gauge
    assert chat._usage(agent)['prompt_tokens'] == 42
    native.plan_gauge = lambda agent: None
    assert 'plan_gauge' not in chat._usage(agent)
    monkeypatch.setitem(sys.modules, 'gateway.session_usage', None)
    assert 'plan_gauge' not in chat._usage(agent)


def test_direct_idle_plan_gauge_uses_account_fallback_prefers_live_headers_and_handles_older_agents(monkeypatch, tmp_path):
    from talaria_sidecar.methods import chat

    home = (tmp_path / 'profile-a').resolve()
    other = (tmp_path / 'profile-b').resolve()
    home.mkdir()
    other.mkdir()
    cached = {'id': 'day', 'label': 'Today', 'used_bp': 4200, 'resets_at_ms': None}
    live = {'id': 'day', 'label': 'Today', 'used_bp': 8100, 'resets_at_ms': 1_900_000_000_000}
    active_home: list[Path | None] = [None]
    seen_homes: list[Path | None] = []

    def set_home(value: Path):
        prev = active_home[0]
        active_home[0] = Path(value).resolve()
        return prev

    def reset_home(prev):
        active_home[0] = prev

    fake_module(monkeypatch, 'hermes_constants',
                set_hermes_home_override=set_home, reset_hermes_home_override=reset_home)

    def account_gauge():
        seen_homes.append(active_home[0])
        return cached

    registry = Registry(SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    chat.register(registry)
    assert 'chat.plan_gauge' in registry.methods
    call = lambda sid='idle-chat', profile=home: registry.methods['chat.plan_gauge'](None, {'profile_home': str(profile), 'session_id': sid})

    native = fake_module(monkeypatch, 'gateway.session_usage',
                         plan_gauge=lambda agent: getattr(agent, 'live_gauge', None),
                         account_plan_gauge=account_gauge)
    try:
        # Fresh/idle chat with no resident agent falls back to account_plan_gauge() inside scoped profile home.
        result = call()
        assert validate(result, load_schema('chat.plan_gauge')) == []
        assert result == {'plan_gauge': cached}
        assert seen_homes == [home]
        assert active_home[0] is None

        # Resident agent with live reply headers takes precedence over cached account snapshot.
        chat._AGENT_CACHE['idle-chat'] = (SimpleNamespace(live_gauge=live, session_api_calls=1), (), str(home))
        assert call() == {'plan_gauge': live}

        # Resident agent that ran on a non-window provider (calls > 0, no live gauge) stays null instead of misreporting.
        chat._AGENT_CACHE['idle-chat'] = (SimpleNamespace(live_gauge=None, session_api_calls=1), (), str(home))
        assert call() == {'plan_gauge': None}

        # Resident agent built before its first API call still falls back to the cached account snapshot.
        chat._AGENT_CACHE['idle-chat'] = (SimpleNamespace(live_gauge=None, session_api_calls=0), (), str(home))
        assert call() == {'plan_gauge': cached}

        # A cached agent from another profile home is ignored.
        chat._AGENT_CACHE['idle-chat'] = (SimpleNamespace(live_gauge=live, session_api_calls=1), (), str(other))
        assert call() == {'plan_gauge': cached}

        # Malformed gauge payloads fail closed to None.
        chat._AGENT_CACHE.pop('idle-chat', None)
        native.account_plan_gauge = lambda: {'id': 'day', 'label': 'Today', 'used_bp': 10001, 'resets_at_ms': None}
        assert call() == {'plan_gauge': None}

        # Older supported releases (v0.23.6, v1.0.0) without account_plan_gauge return None cleanly.
        fake_module(monkeypatch, 'gateway.session_usage', plan_gauge=lambda agent: None)
        assert call() == {'plan_gauge': None}

        monkeypatch.setitem(sys.modules, 'gateway.session_usage', None)
        assert call() == {'plan_gauge': None}
    finally:
        chat._AGENT_CACHE.pop('idle-chat', None)
