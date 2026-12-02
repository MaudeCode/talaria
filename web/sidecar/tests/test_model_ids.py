"""`providers.model_ids` flags the Agent's curated placeholder for an unreachable catalog (TAL-799)."""
import json
import sys
from contextlib import nullcontext
from pathlib import Path
from types import ModuleType, SimpleNamespace

from conftest import load_schema, validate
from talaria_sidecar.methods import Registry, providers


def install_models(monkeypatch, answer):
    package = ModuleType('hermes_cli')
    models = ModuleType('hermes_cli.models')

    class CuratedFallbackModels(list):
        pass

    models.CuratedFallbackModels = CuratedFallbackModels
    models.provider_model_ids = lambda provider, *, force_refresh=False: answer(CuratedFallbackModels)
    package.models = models
    monkeypatch.setitem(sys.modules, 'hermes_cli', package)
    monkeypatch.setitem(sys.modules, 'hermes_cli.models', models)
    monkeypatch.setattr(providers, '_unavailable_plugin', lambda provider_id: False)


def test_a_curated_fallback_list_is_flagged(monkeypatch):
    install_models(monkeypatch, lambda curated: curated(['claude-fable-5.1', 'claude-opus-5-5']))
    assert providers.model_ids('anthropic', force_refresh=False) == (['claude-fable-5.1', 'claude-opus-5-5'], True)


def test_a_live_list_is_not(monkeypatch):
    install_models(monkeypatch, lambda curated: ['claude-fable-5.1'])
    assert providers.model_ids('anthropic', force_refresh=False) == (['claude-fable-5.1'], False)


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


def test_v0236_window_plan_survives_model_ids_validation(monkeypatch, tmp_path):
    row = json.loads((Path(__file__).parent / 'fixtures/nous-window-plan-v0.23.6.json').read_text())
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
    row = json.loads((Path(__file__).parent / 'fixtures/nous-window-plan-v0.23.6.json').read_text())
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
    inventory = ModuleType('hermes_cli.inventory')
    usage = ModuleType('hermes_cli.model_picker_usage')
    inventory.load_picker_context = lambda: None
    inventory.build_model_options_payload = lambda context, **kwargs: {'providers': rows}
    usage.nous_picker_usage = lambda: object() if fresh else None
    monkeypatch.setitem(sys.modules, 'hermes_cli.inventory', inventory)
    monkeypatch.setitem(sys.modules, 'hermes_cli.model_picker_usage', usage)


def test_pending_native_entitlement_is_unknown_not_unavailable(monkeypatch):
    install_plan_inventory(monkeypatch, [
        {'slug': 'nous', 'free_tier_pending': True, 'unavailable_models': ['model-a']},
    ], fresh=False)
    result = providers.model_allowance_snapshot('nous', force_refresh=False)
    assert result['metadata_status'] == 'pending'
    assert result['unavailable_model_ids'] == []


def test_direct_usage_carries_native_gauge_and_omits_missing_capability(monkeypatch):
    from talaria_sidecar.methods import chat
    native = ModuleType('gateway.session_usage')
    gauge = {'id': 'day', 'label': 'Today', 'used_bp': 8000, 'resets_at_ms': None}
    native.plan_gauge = lambda agent: gauge
    monkeypatch.setitem(sys.modules, 'gateway.session_usage', native)
    agent = SimpleNamespace(session_prompt_tokens=42)
    assert chat._usage(agent)['plan_gauge'] == gauge
    assert chat._usage(agent)['prompt_tokens'] == 42
    native.plan_gauge = lambda agent: None
    assert 'plan_gauge' not in chat._usage(agent)
    monkeypatch.setitem(sys.modules, 'gateway.session_usage', None)
    assert 'plan_gauge' not in chat._usage(agent)
