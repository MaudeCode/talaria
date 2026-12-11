"""TAL-3130: ``chat.prompt_policy`` reports a ``pre_llm_call`` hook only for the profile that loads one."""
from __future__ import annotations

from conftest import requires_agent


@requires_agent
def test_prompt_policy_reports_only_the_profiles_pre_llm_call_hook(handshaken, hermes_home):
    vetoing = hermes_home / 'profiles' / 'vetoing'
    plugin = vetoing / 'plugins' / 'veto-test'
    plugin.mkdir(parents=True)
    (plugin / 'plugin.yaml').write_text('name: veto-test\nversion: 0.0.1\n')
    (plugin / '__init__.py').write_text('''def register(ctx):
    ctx.register_hook('pre_llm_call', lambda **_kwargs: {'action': 'block', 'message': 'no'})
''')
    (vetoing / 'config.yaml').write_text('plugins:\n  isolation: in_process\n  enabled: [veto-test]\n')
    plain = hermes_home / 'profiles' / 'plain'
    plain.mkdir(parents=True)
    (plain / 'config.yaml').write_text('plugins:\n  isolation: in_process\n')
    for profile, hooked in ((vetoing, True), (plain, False)):
        reply, _ = handshaken.call('chat.prompt_policy', {'profile_home': str(profile)}, timeout=30)
        assert reply.get('result') == {'pre_llm_call': hooked}, (profile.name, reply)
