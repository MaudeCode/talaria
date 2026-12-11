"""TAL-2322: every tool a supported Agent registers has a Talaria presentation (``TOOL_PRESENTATIONS``), and the table
lists no tool the newest supported Agent dropped."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

from conftest import AGENT_DIR, AGENT_PYTHON, SIDECAR_ROOT, isolated_env, requires_agent

FIXTURE = Path(__file__).resolve().parents[3] / 'contracts/fixtures/tool-presentations.json'

# Tools only an older supported release registers, by release. They stay in the table while that release is supported.
OLDER_RELEASE_TOOLS: dict[str, set[str]] = {}
# Agent v0.23.6 moved these core registrations into the opt-in Feishu plugin; their generic presentations stay listed.
OPT_IN_PLUGIN_TOOLS = {
    'feishu_doc_read', 'feishu_drive_add_comment', 'feishu_drive_list_comment_replies',
    'feishu_drive_list_comments', 'feishu_drive_reply_comment',
}

PROBE = 'import json, model_tools\nfrom tools.registry import registry\nprint(json.dumps(sorted(registry.get_all_tool_names())))'


def supported_releases() -> list[dict]:
    return json.loads((SIDECAR_ROOT / 'agent_support.json').read_text())['releases']


def coverage_errors(registered: set[str], listed: set[str], *, newest: bool) -> list[str]:
    """A registered tool the table lacks; on the newest supported Agent, a listed tool no supported Agent registers."""
    errors = [f'Agent tool `{name}` has no Talaria presentation: add it to TOOL_PRESENTATIONS (generic until its view ships) '
              'and file a display ticket' for name in sorted(registered - listed)]
    if newest:
        retained = set().union(*OLDER_RELEASE_TOOLS.values(), OPT_IN_PLUGIN_TOOLS)
        errors += [f'TOOL_PRESENTATIONS lists `{name}`, which the newest supported Agent does not register: remove it, or list it '
                   'under the older supported release that still does in OLDER_RELEASE_TOOLS' for name in sorted(listed - registered - retained)]
    return errors


def test_a_new_or_dropped_agent_tool_fails_with_its_fix(monkeypatch) -> None:
    listed = {'terminal', 'read_file'}
    assert coverage_errors({'terminal', 'read_file', 'image_edit'}, listed, newest=False) == [
        'Agent tool `image_edit` has no Talaria presentation: add it to TOOL_PRESENTATIONS (generic until its view ships) '
        'and file a display ticket']
    # An older Agent may lack a newer tool; only the newest supported one makes an entry stale.
    assert coverage_errors({'terminal'}, listed, newest=False) == []
    assert coverage_errors({'terminal'}, listed, newest=True) == [
        'TOOL_PRESENTATIONS lists `read_file`, which the newest supported Agent does not register: remove it, or list it '
        'under the older supported release that still does in OLDER_RELEASE_TOOLS']
    # A tool an older supported release or an opt-in plugin still registers stays listed.
    monkeypatch.setitem(OLDER_RELEASE_TOOLS, 'v0.0.0', {'retired_tool'})
    assert coverage_errors({'terminal'}, {'terminal', 'retired_tool'}, newest=True) == []
    assert coverage_errors({'terminal'}, {'terminal', 'feishu_doc_read'}, newest=True) == []


def test_older_release_tools_leave_with_their_release() -> None:
    supported = {release['releaseTag'] for release in supported_releases()}
    listed = set(json.loads(FIXTURE.read_text()))
    assert OPT_IN_PLUGIN_TOOLS <= listed
    for tag, tools in OLDER_RELEASE_TOOLS.items():
        assert tag in supported, f'Agent {tag} left support: remove its entry from OLDER_RELEASE_TOOLS'
        assert tools <= listed


@requires_agent
def test_every_registered_agent_tool_has_a_presentation(tmp_path) -> None:
    run = subprocess.run([AGENT_PYTHON, '-c', PROBE], cwd=AGENT_DIR, env=isolated_env(tmp_path / 'hermes'),
                         capture_output=True, text=True, timeout=120)
    assert run.returncode == 0, run.stdout + run.stderr
    registered = set(json.loads(run.stdout.strip().splitlines()[-1]))
    releases = supported_releases()
    newest = max(releases, key=lambda release: tuple(int(part) for part in release['version'].split('.')))
    head = AGENT_DIR / '.git/HEAD'
    revision = head.read_text().strip() if head.is_file() else None
    tag = next((release['releaseTag'] for release in releases if release['sourceRevision'] == revision), None)
    missing_retained = OLDER_RELEASE_TOOLS.get(tag, set()) - registered
    assert not missing_retained, f'Agent {tag} did not register its retained tools: {sorted(missing_retained)}'
    on_newest = revision == newest['sourceRevision']
    errors = coverage_errors(registered, set(json.loads(FIXTURE.read_text())), newest=on_newest)
    assert not errors, '\n'.join(errors)
