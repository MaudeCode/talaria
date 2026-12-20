"""TAL-3243: the installed Agent's FAL image and video catalogs reach ``plugins.media_models`` through the profile scope."""
from conftest import agent_script, requires_agent


@requires_agent
def test_fal_catalogs_and_configured_models_come_from_the_agents_providers(hermes_home):
    """The rows the shared fixture names come back as the installed Agent lists them, with the profile's FAL key and
    configured models: ``fal`` from v1.0.5 on, ``older_agent`` (no capability flags) from v1.0.4."""
    agent_script(hermes_home, """
import json, os
from pathlib import Path
from talaria_sidecar.home import scoped_home
from talaria_sidecar.methods.media_models import media_models
from talaria_sidecar.runtime import installed_agent_version

home = Path(os.environ['HERMES_HOME'])
case = 'fal' if tuple(map(int, installed_agent_version().split('.')[:3])) >= (1, 0, 5) else 'older_agent'
shared = json.loads((Path(os.environ['PYTHONPATH']).parents[1] / 'contracts' / 'fixtures' / 'media-models.json').read_text())[case]['sidecar']
(home / 'config.yaml').write_text(json.dumps({f'{kind}_gen': {'model': found['configured']} for kind, found in shared.items() if found['configured']}))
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
