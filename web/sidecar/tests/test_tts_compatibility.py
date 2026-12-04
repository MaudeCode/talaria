"""The installed Agent's private TTS registration and profile credential scope must remain compatible."""
from pathlib import Path
import subprocess

from conftest import AGENT_DIR, AGENT_PYTHON, agent_script, isolated_env, requires_agent


@requires_agent
def test_read_aloud_normalizes_text_before_agent_startup(hermes_home):
    agent_script(hermes_home, """
from talaria_sidecar.methods.text import spoken

assert spoken('**The report is ready.**') == {'spoken_text': 'The report is ready.'}
""")


@requires_agent
def test_native_tts_providers_and_profile_credentials(tmp_path):
    probe = Path(__file__).with_name('probe_tts.py')
    result = subprocess.run([AGENT_PYTHON, str(probe), str(AGENT_DIR)],
                            env=isolated_env(tmp_path / 'agent'), capture_output=True, text=True, timeout=90)
    assert result.returncode == 0, result.stdout + result.stderr


@requires_agent
def test_speaking_voice_view_and_voice_search_use_the_agents_own_tables(hermes_home):
    """TAL-2854: provider labels, the key's `.env` name, key resolution and `search_voices` come from the Agent."""
    agent_script(hermes_home, """
import json, os
from pathlib import Path
from unittest.mock import patch
import httpx
from talaria_sidecar.methods import tts

home = Path(os.environ['HERMES_HOME'])
(home / 'config.yaml').write_text(json.dumps({'tts': {'provider': 'elevenlabs', 'elevenlabs': {'voice_id': 'voice-a'}}}))
(home / '.env').write_text('ELEVENLABS_API_KEY=synthetic-eleven-key\\n')
view = tts.voice()
labels = {row['id']: row['label'] for row in view['providers']}
assert labels['elevenlabs'] == 'ElevenLabs' and 'edge' in labels and 'openai' in labels, labels
assert (view['key_env'], view['key_set'], view['voice_id'], view['voice_search_available']) == (
    'ELEVENLABS_API_KEY', True, 'voice-a', True), view
assert view['model_id'], 'the Agent fills the ElevenLabs model from its defaults'
requests = []
def get(url, params, timeout, headers):
    requests.append((url, params, headers['xi-api-key']))
    return httpx.Response(200, json={'voices': [{'voice_id': 'v1', 'name': 'Rachel', 'description': 'Calm',
                                                 'preview_url': 'https://cdn.example/v1.mp3'}], 'has_more': True})
with patch.object(httpx, 'get', get):
    page = tts.voices({'source': 'library', 'query': 'calm', 'gender': 'female', 'page': '1'})
assert page == {'voices': [{'voice_id': 'v1', 'name': 'Rachel', 'detail': 'Calm', 'preview_url': 'https://cdn.example/v1.mp3'}],
                'next_page': '2'}, page
(url, params, key), = requests
assert url.endswith('/v1/shared-voices') and key == 'synthetic-eleven-key', requests
assert (params['search'], params['gender'], params['page']) == ('calm', 'female', 1), params
""")
