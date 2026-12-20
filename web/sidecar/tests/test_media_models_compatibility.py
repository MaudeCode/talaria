"""TAL-3243: the installed Agent's FAL image and video catalogs reach ``plugins.media_models`` through the profile scope."""
from conftest import agent_script, requires_agent


@requires_agent
def test_fal_catalogs_and_configured_models_come_from_the_agents_providers(hermes_home):
    """The rows the shared fixture names come back as the installed Agent lists them, with the profile's FAL key and
    configured models."""
    agent_script(hermes_home, """
import json, os
from pathlib import Path
from talaria_sidecar.home import scoped_home
from talaria_sidecar.methods.media_models import media_models

home = Path(os.environ['HERMES_HOME'])
shared = json.loads((Path(os.environ['PYTHONPATH']).parents[1] / 'contracts' / 'fixtures' / 'media-models.json').read_text())['fal']['sidecar']
(home / 'config.yaml').write_text(json.dumps({'image_gen': {'model': 'google/nano-banana-3'}, 'video_gen': {'model': 'kling-v4.5-preview'}}))
(home / '.env').write_text('FAL_KEY=synthetic-fal-key\\n')
with scoped_home(home):
    listing = media_models()
for kind in ('image', 'video'):
    got, want = listing[kind], shared[kind]
    assert (got['provider'], got['configured'], got['default']) == (want['provider'], want['configured'], want['default']), (kind, got['provider'], got['configured'], got['default'])
    rows = {row['id']: row for row in got['models']}
    for row in want['models']:
        assert rows.get(row['id']) == row, (row, rows.get(row['id']))
assert 'synthetic-fal-key' not in json.dumps(listing)
""")
