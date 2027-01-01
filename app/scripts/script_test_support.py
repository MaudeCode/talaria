"""Child environments and waits for the App's synthetic tool tests."""
import os
import time


def fake_tool_env(directory, **variables):
    """Keep shell startup files from putting host tools ahead of the fixture."""
    env = dict(os.environ, **variables)
    env.pop('BASH_ENV', None)
    env.pop('ENV', None)
    env['PATH'] = f'{directory}{os.pathsep}{env["PATH"]}'
    return env


def wait_until(check, failure, timeout=10):
    """Poll `check` under one shared ceiling; past it, raise `failure`, which names what never happened."""
    deadline = time.monotonic() + timeout
    while not check():
        if time.monotonic() >= deadline:
            raise AssertionError(failure)
        time.sleep(.01)
