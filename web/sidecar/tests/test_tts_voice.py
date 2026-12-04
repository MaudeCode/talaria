"""TAL-2854: the speaking-voice view and ElevenLabs voice search read the Agent's config, key resolver and search."""
import contextlib
import json
import sys
import types

import pytest

from talaria_sidecar.errors import InvalidParams, RpcError
from talaria_sidecar.methods import build_methods

SECRET = 'synthetic-eleven-key'


@pytest.fixture
def agent(monkeypatch, tmp_path):
    """Fake Agent modules: a tts config, a key resolver over `env`, and a recording `search_voices`."""
    state = {'config': {'provider': 'elevenlabs', 'elevenlabs': {'voice_id': 'voice-a', 'model_id': 'eleven_flash_v2_5'}},
             'env': {'ELEVENLABS_API_KEY': SECRET}, 'searches': [], 'page': {'success': True, 'voices': [], 'next_page': None}}
    tool = types.ModuleType('tools.tts_tool')
    tool._BUILTIN_DISPATCH = {'elevenlabs': (None, 'ElevenLabs'), 'piper': (None, 'Piper (local)')}
    tool._load_tts_config = lambda: state['config']
    tool._get_provider = lambda config: (config.get('provider') or 'edge').lower().strip()
    tool._resolve_command_provider_config = lambda name, config: config['providers'].get(name)
    tool._resolve_provider_key = lambda env_var, provider: state['env'].get(env_var, '')
    search = types.ModuleType('tools.tts_elevenlabs_voices')

    def search_voices(find, tts_config, api_key):
        state['searches'].append((find, tts_config, api_key))
        return json.dumps(state['page'])

    search.search_voices = search_voices
    setup = types.ModuleType('hermes_cli.setup_tts')
    setup._TTS_API_KEY_PROVIDERS = {'elevenlabs': (('ELEVENLABS_API_KEY',), 'ELEVENLABS_API_KEY', '', '', '')}
    setup._TTS_PROVIDER_LABELS = {'edge': 'Edge TTS', 'elevenlabs': 'ElevenLabs'}
    for name, module in (('tools', types.ModuleType('tools')), ('tools.tts_tool', tool),
                         ('tools.tts_elevenlabs_voices', search), ('hermes_cli', types.ModuleType('hermes_cli')),
                         ('hermes_cli.setup_tts', setup)):
        monkeypatch.setitem(sys.modules, name, module)
    from talaria_sidecar.methods import tts

    monkeypatch.setattr(tts, 'scoped_home', lambda home: contextlib.nullcontext(home))
    methods = build_methods(types.SimpleNamespace(load=lambda: None, ensure_current=lambda: None))
    state['call'] = lambda method, **params: methods[method](None, {'profile_home': str(tmp_path), **params})
    return state


def test_voice_view_reports_the_profile_voice_and_whether_its_key_resolves(agent):
    agent['config']['providers'] = {'mycmd': {'type': 'command'}}
    view = agent['call']('tts.voice')
    assert view == {'provider': 'elevenlabs', 'key_env': 'ELEVENLABS_API_KEY', 'key_set': True,
                    'providers': [{'id': 'edge', 'label': 'Edge TTS'}, {'id': 'elevenlabs', 'label': 'ElevenLabs'},
                                  {'id': 'piper', 'label': 'Piper (local)'}, {'id': 'mycmd', 'label': 'mycmd'}],
                    'voice_id': 'voice-a', 'model_id': 'eleven_flash_v2_5', 'voice_search_available': True}
    assert SECRET not in json.dumps(view)
    agent['env'].clear()
    assert agent['call']('tts.voice')['key_set'] is False
    agent['config']['provider'] = 'piper'
    assert {key: agent['call']('tts.voice')[key] for key in ('key_env', 'voice_id', 'model_id', 'voice_search_available')} == {
        'key_env': None, 'voice_id': None, 'model_id': None, 'voice_search_available': False}


def test_an_agent_without_voice_search_reports_it_unavailable(agent, monkeypatch):
    monkeypatch.setitem(sys.modules, 'tools.tts_elevenlabs_voices', None)
    assert agent['call']('tts.voice')['voice_search_available'] is False
    with pytest.raises(RpcError) as refused:
        agent['call']('tts.voices', source='account')
    assert refused.value.data['condition'] == 'voice_search_unavailable'


def test_voice_search_passes_the_request_to_the_agent_and_returns_its_rows(agent):
    agent['page'] = {'success': True, 'next_page': '2', 'voices': [
        {'voice_id': 'v1', 'name': 'Rachel', 'description': 'Calm narrator', 'preview_url': 'https://cdn.example/v1.mp3'},
        {'voice_id': 'v2', 'name': 'Brian', 'gender': 'male', 'age': 'middle_aged', 'preview_url': 'http://cdn.example/v2.mp3'},
        {'name': 'no id'}]}
    page = agent['call']('tts.voices', source='library', query=' calm ', gender='female', age='young', accent='british',
                         language='en', page='1')
    assert agent['searches'] == [({'source': 'library', 'query': 'calm', 'gender': 'female', 'age': 'young',
                                   'accent': 'british', 'language': 'en', 'page': '1'}, agent['config'], SECRET)]
    assert page == {'next_page': '2', 'voices': [
        {'voice_id': 'v1', 'name': 'Rachel', 'detail': 'Calm narrator', 'preview_url': 'https://cdn.example/v1.mp3'},
        {'voice_id': 'v2', 'name': 'Brian', 'detail': 'male · middle aged', 'preview_url': None}]}


@pytest.mark.parametrize('case', ['other provider', 'no key'])
def test_voice_search_refuses_unless_elevenlabs_speaks_with_a_key(agent, case):
    if case == 'other provider':
        agent['config']['provider'] = 'piper'
    else:
        agent['env'].clear()
    with pytest.raises(RpcError) as refused:
        agent['call']('tts.voices', source='account')
    assert refused.value.data['condition'] == 'voice_search_unconfigured'
    assert agent['searches'] == []


def test_voice_search_reports_the_agents_failure_and_rejects_bad_params(agent):
    agent['page'] = {'success': False, 'error': 'ElevenLabs voice search failed (HTTP 401)'}
    with pytest.raises(RpcError, match='HTTP 401') as failed:
        agent['call']('tts.voices', source='account')
    assert failed.value.data['condition'] == 'voice_search_failed'
    with pytest.raises(InvalidParams):
        agent['call']('tts.voices', source='everything')
