"""Provision reviewed native API bytes outside tests, into the checker's disposable directory."""
import hashlib
import json
from pathlib import Path


def provision(target, fetch):
    """Fetch every reviewed revision into ``target/<revision>``; the probe picks the one its Agent's catalog pins."""
    reviewed = json.loads((Path(__file__).parents[1] / 'agent_importer.json').read_text())['revisions']
    target = Path(target)
    target.mkdir()
    for pin, files in reviewed.items():
        (target / pin).mkdir()
        for name, expected in files.items():
            body = fetch(f'https://raw.githubusercontent.com/NousResearch/hermes-official-plugins/{pin}/agent-importers/{name}', limit=256 * 1024)
            if hashlib.sha256(body).hexdigest() != expected:
                raise ValueError('Reviewed importer contract source changed')
            (target / pin / name).write_bytes(body)
    return target
