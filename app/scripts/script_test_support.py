"""Child environments for the App's synthetic tool tests."""
import os


def fake_tool_env(directory, **variables):
    """Keep shell startup files from putting host tools ahead of the fixture."""
    env = dict(os.environ, **variables)
    env.pop('BASH_ENV', None)
    env.pop('ENV', None)
    env['PATH'] = f'{directory}{os.pathsep}{env["PATH"]}'
    return env
