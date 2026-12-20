"""TAL-3243: ``plugins.media_models`` reads the active image and video providers' catalogs and the configured models."""
import contextlib
import json
import pathlib
import types

import pytest

from conftest import fake_module
from talaria_sidecar.methods import build_methods
from talaria_sidecar.methods.media_models import model_row

# The rows every client reads; `fal` was recorded from Agent v1.0.5 by test_media_models_compatibility.
SHARED = json.loads((pathlib.Path(__file__).resolve().parents[3] / 'contracts' / 'fixtures' / 'media-models.json').read_text())


def _row(kind: str, case: str, model_id: str) -> dict:
    return next(row for row in SHARED[case]['sidecar'][kind]['models'] if row['id'] == model_id)


class _Provider:
    def __init__(self, name, display_name, models, default, fail=False):
        self.name, self.display_name, self._models, self._default, self._fail = name, display_name, models, default, fail

    def list_models(self):
        if self._fail:
            raise RuntimeError('catalog unavailable')
        return self._models

    def default_model(self):
        return self._default


@pytest.fixture
def agent(monkeypatch, tmp_path):
    """Fake Agent registries over `state`: the active provider per kind and the profile config."""
    state = {'config': {}, 'active': {'image': None, 'video': None}, 'discovered': 0}
    for kind in ('image', 'video'):
        fake_module(monkeypatch, f'agent.{kind}_gen_registry', get_active_provider=lambda kind=kind: state['active'][kind])
    fake_module(monkeypatch, 'hermes_cli.config', load_config=lambda: state['config'])
    fake_module(monkeypatch, 'hermes_cli.plugins', discover_plugins=lambda: state.update(discovered=state['discovered'] + 1))
    fake_module(monkeypatch, 'tools.image_generation_catalog', picker_model_id=lambda model, provider, catalog: (
        'fal-ai/successor' if (model, provider) == ('fal-ai/retired', 'fal') and 'fal-ai/successor' in catalog else model))
    from talaria_sidecar import home

    monkeypatch.setattr(home, 'scoped_home', lambda home: contextlib.nullcontext(home))
    methods = build_methods(types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    state['call'] = lambda: methods['plugins.media_models'](None, {'profile_home': str(tmp_path)})
    return state


def test_rows_keep_the_agents_capabilities_and_leave_unstated_ones_unknown():
    kling = {'id': 'kling-v4.5-preview', 'display': 'Kling 4.5 Preview', 'speed': '~90s', 'strengths': 'Long clips', 'price': 'premium',
             'tier': 'premium', 'modalities': ['text', 'image'], 'min_duration': 3, 'max_duration': 45, 'supports_end_image': True,
             'default_duration': 10, 'max_reference_images': 0, 'max_reference_videos': 0, 'max_reference_audios': 0,
             'min_reference_images': 0, 'min_reference_videos': 0}
    assert model_row(kling) == _row('video', 'fal', 'kling-v4.5-preview')
    # Agent v1.0.4 listed no end frame, camera moves, default length or reference counts.
    older = {'id': 'pixverse-v6', 'display': 'Pixverse v6', 'price': 'cheap', 'tier': 'cheap', 'modalities': ['text', 'image'], 'min_duration': 1, 'max_duration': 15}
    assert model_row(older) == _row('video', 'older_agent', 'pixverse-v6')
    assert model_row({'id': 'bare'}) == {'id': 'bare', 'label': 'bare', 'price': None, 'durations': None, 'end_frame': None, 'camera_motions': [], 'references': None}
    assert model_row({'display': 'no id'}) is None


def test_lists_each_active_provider_with_its_configured_and_default_models(agent):
    assert agent['call']() == {'image': None, 'video': None}
    agent['active']['image'] = _Provider('fal', 'FAL.ai', [{'id': 'fal-ai/successor', 'display': 'Successor'}, 'junk', {'display': 'no id'}], 'fal-ai/default')
    agent['active']['video'] = _Provider('fal', None, [], None, fail=True)
    agent['config'] = {'image_gen': {'model': ' fal-ai/retired '}, 'video_gen': {'model': 'kling-v4.5-preview'}}
    assert agent['call']() == {
        'image': {'provider': {'id': 'fal', 'label': 'FAL.ai'}, 'configured': 'fal-ai/successor', 'default': 'fal-ai/default',
                  'models': [{'id': 'fal-ai/successor', 'label': 'Successor', 'price': None, 'durations': None, 'end_frame': None, 'camera_motions': [], 'references': None}]},
        # A provider whose catalog fails is still the active one, with nothing to pick.
        'video': {'provider': {'id': 'fal', 'label': 'fal'}, 'configured': 'kling-v4.5-preview', 'default': None, 'models': []},
    }
    assert agent['discovered'] == 2
