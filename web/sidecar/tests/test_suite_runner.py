"""Exercise the shared shell entry point using disposable pytest projects."""

import contextlib
import os
import importlib.util
import json
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import textwrap
import xml.etree.ElementTree as ET

import pytest

import conftest
from suite_runner import EVENT_CEILING

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"


@pytest.fixture
def project(tmp_path):
    # A worker name in an ancestor path must not match an inner worker launch.
    root = tmp_path / "worker-2" / "suite"
    (root / "scripts").mkdir(parents=True)
    (root / "tests").mkdir()
    (root / ".venv").symlink_to(sys.prefix, target_is_directory=True)
    for name in ("test.sh", "suite_runner.py"):
        if (SCRIPTS / name).exists():
            shutil.copy(SCRIPTS / name, root / "scripts" / name)
    (root / "pytest.ini").write_text("[pytest]\ntestpaths = tests\naddopts = -p no:cacheprovider\n")
    return root


def run(project, workers, *args):
    env = {**os.environ, "TALARIA_WEB_AGENT_DIR": str(project), "TALARIA_SIDECAR_WORKERS": str(workers)}
    if workers is None:
        del env["TALARIA_SIDECAR_WORKERS"]
    return subprocess.run(
        [str(project / "scripts/test.sh"), *args], env=env,
        capture_output=True, text=True, timeout=EVENT_CEILING,
    )


def review_process_cases(project, reason, *nodeids):
    path = project / 'tests/process_inventory.json'
    inventory = json.loads(path.read_text()) if path.exists() else {'schemaVersion': 1, 'families': {}}
    for nodeid in nodeids:
        family, bracket, case = nodeid.partition('[')
        entry = inventory['families'].setdefault(family, {'layer': 'process', 'reason': reason, 'cases': []})
        entry['cases'].append('[' + case if bracket else '')
    path.write_text(json.dumps(inventory))


@pytest.mark.parametrize('api', ['subprocess', 'os-system'])
def test_policy_rejects_an_unclassified_process_launch(project, api):
    launch = "subprocess.run([sys.executable, '-c', 'pass'], check=True)" if api == 'subprocess' else "os.system('exit 0')"
    (project / 'tests/test_launch.py').write_text(
        'import os, subprocess, sys\ndef test_launch(): ' + launch + '\n')
    result = run(project, 1)
    assert result.returncode != 0, result.stdout + result.stderr
    assert 'unclassified process launch' in result.stdout


def test_policy_rejects_a_multiprocessing_child_in_a_fast_case(project):
    # Spawn starts its child through _posixsubprocess.fork_exec, past subprocess.Popen and os.fork.
    (project / 'tests/test_spawn.py').write_text(
        "import multiprocessing\ndef test_spawn():\n"
        " child = multiprocessing.get_context('spawn').Process(target=print)\n child.start()\n child.join()\n")
    result = run(project, 1)
    assert result.returncode != 0, result.stdout + result.stderr
    assert 'unclassified process launch' in result.stdout


def test_policy_allows_boundary_fakes_without_an_agent(project):
    (project / 'tests/test_fake.py').write_text(
        "import subprocess\nfrom unittest.mock import patch\ndef test_fake():\n"
        " with patch('subprocess.run', return_value=subprocess.CompletedProcess(['synthetic'], 0, 'ok')):\n"
        "  assert subprocess.run(['synthetic']).stdout == 'ok'\n")
    result = run(project, 1)
    assert result.returncode == 0, result.stdout + result.stderr


def test_policy_rejects_expanding_a_reviewed_process_family(project):
    (project / 'tests/test_launch.py').write_text(
        "import pytest, subprocess, sys\n@pytest.mark.parametrize('mode', ['reviewed', 'extra'])\n"
        "def test_launch(mode): subprocess.run([sys.executable, '-c', 'pass'], check=True)\n")
    (project / 'tests/process_inventory.json').write_text(json.dumps({
        'schemaVersion': 1,
        'families': {'tests/test_launch.py::test_launch': {
            'layer': 'process', 'reason': 'Proves the harness permits an explicitly classified child process.',
            'cases': ['[reviewed]'],
        }},
    }))
    result = run(project, 1)
    assert result.returncode != 0, result.stdout + result.stderr
    assert 'unreviewed process case' in result.stdout


@pytest.mark.parametrize('release', [None, 'active', 'older'])
def test_layers_execute_each_case_once_and_fast_has_no_agent(project, release):
    (project / 'agent_dependency.json').write_text(json.dumps({'x-talaria': {'releaseTag': 'active'}}))
    (project / 'tests/test_layers.py').write_text(
        "import os, pytest, subprocess, sys\n"
        "def test_fast(): assert 'TALARIA_WEB_AGENT_DIR' not in os.environ\n"
        "def test_process(): subprocess.run([sys.executable, '-c', 'pass'], check=True)\n"
        "@pytest.fixture\ndef lock_watched(): return os.environ['TALARIA_WEB_AGENT_DIR']\n"
        "@pytest.mark.requires_agent\ndef test_compatibility(lock_watched): assert lock_watched\n")
    (project / 'tests/process_inventory.json').write_text(json.dumps({'schemaVersion': 1, 'families': {
        'tests/test_layers.py::test_process': {'layer': 'process', 'reason': 'Proves a reviewed disposable child launch.', 'cases': ['']},
        'tests/test_layers.py::test_compatibility': {'layer': 'compatibility', 'reason': 'Proves compatibility workers receive the selected Agent environment.', 'cases': ['']},
    }}))
    report = project / 'result.xml'
    result = run(project, 4, f'--junitxml={report}', *([f'--agent-release={release}'] if release else []))
    assert result.returncode == 0, result.stdout + result.stderr
    cases = ET.parse(report).findall('.//testcase')
    assert sorted(case.get('name') for case in cases) == (['test_compatibility'] if release == 'older'
        else ['test_compatibility', 'test_fast', 'test_process'])


def test_policy_rejects_losing_a_reviewed_compatibility_case(project):
    (project / 'tests/test_kept.py').write_text('def test_kept(): pass\n')
    (project / 'tests/process_inventory.json').write_text(json.dumps({'schemaVersion': 1, 'families': {
        'tests/test_removed.py::test_removed': {'layer': 'compatibility', 'reason': 'Proves required coverage cannot disappear.', 'cases': ['']},
    }}))
    result = run(project, 1)
    assert result.returncode != 0, result.stdout + result.stderr
    assert 'missing reviewed coverage' in result.stdout


def test_collection_only_validates_inventory_without_executing_cases(project):
    marker = project / 'executed'
    (project / 'tests/test_collect.py').write_text(
        f'from pathlib import Path\ndef test_collect(): Path({str(marker)!r}).touch()\n')
    result = run(project, 4, '--collect-only')
    assert result.returncode == 0, result.stdout + result.stderr
    assert 'tests/test_collect.py::test_collect' in result.stdout
    assert not marker.exists()


@pytest.mark.parametrize('phase', ['call', 'exit'])
def test_policy_fails_even_when_a_boundary_catches_the_launch_error(project, phase):
    (project / 'tests/test_caught.py').write_text(
        "import atexit, subprocess, sys\ndef attempt():\n"
        " try: subprocess.run([sys.executable, '-c', 'pass'])\n"
        " except RuntimeError: pass\n"
        + ("def test_caught(): atexit.register(attempt)\n" if phase == 'exit' else 'def test_caught(): attempt()\n'))
    result = run(project, 1)
    assert result.returncode != 0, result.stdout + result.stderr
    assert 'unclassified process launch' in result.stdout


@pytest.mark.parametrize('declaration', [
    pytest.param("def test_agent(lock_watched): pass", id="lock"),
    pytest.param("@pytest.mark.requires_agent\ndef test_agent(): pass", id="marker"),
    pytest.param("@pytest.mark.skipif(True, reason='Agent without the parked helpers')\ndef test_agent(): pass", id="skip"),
    pytest.param("@pytest.mark.skipif(False, reason='checkout unavailable')\ndef test_agent(): pass", id="inactive"),
])
def test_policy_rejects_an_unclassified_agent_case(project, declaration):
    (project / 'tests/test_agent.py').write_text(
        "import pytest\n@pytest.fixture\ndef lock_watched(): return 1\n" + declaration + "\n")
    result = run(project, 1, '--layer=fast')
    assert result.returncode != 0, result.stdout + result.stderr
    assert 'unclassified Agent case: tests/test_agent.py::test_agent' in result.stdout


@pytest.mark.parametrize('layer', ['process', 'fast'])
def test_policy_owns_setup_hooks_before_the_fixture_protocol(project, layer):
    (project / 'tests/conftest.py').write_text(
        "import pytest, subprocess, sys\n@pytest.hookimpl(tryfirst=True)\n"
        "def pytest_runtest_setup(item): subprocess.run([sys.executable, '-c', 'pass'], check=True)\n")
    (project / 'tests/test_setup.py').write_text('def test_ok(): pass\n')
    if layer == 'process':
        review_process_cases(project, 'Proves a classified real launch in an early pytest setup hook has its owning case.',
                             'tests/test_setup.py::test_ok')
    result = run(project, 1)
    assert (result.returncode == 0) is (layer == 'process'), result.stdout + result.stderr


@pytest.mark.parametrize('api', ['bind', 'udp'])
def test_policy_rejects_real_network_access_in_fast_cases(project, api):
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as receiver:
        receiver.bind(('127.0.0.1', 0))
        operation = "server.bind(('127.0.0.1', 0))" if api == 'bind' else f"server.sendto(b'proof', {receiver.getsockname()!r})"
        (project / 'tests/test_network.py').write_text(
            'import socket\ndef test_network():\n'
            ' with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as server: ' + operation + '\n')
        result = run(project, 1)
    assert result.returncode != 0, result.stdout + result.stderr
    assert 'unclassified network access' in result.stdout


@pytest.mark.parametrize("workers,modules", [(1, 2), (2, 3), (8, 2)])
def test_independent_modules_overlap(project, workers, modules):
    barrier = project / "barrier"
    barrier.mkdir()
    concurrent = min(workers, modules)
    for index in range(modules):
        (project / f"tests/test_{index}.py").write_text(textwrap.dedent(f"""
            import time, os, json
            from pathlib import Path
            def test_overlap():
                barrier = Path({str(barrier)!r})
                state = {{key: os.environ[key] for key in ('HOME', 'TMPDIR')}}
                state['pid'] = os.getpid()
                (barrier / '{index}').write_text(json.dumps(state))
                deadline = time.monotonic() + {EVENT_CEILING}
                while len(list(barrier.iterdir())) < {concurrent} and time.monotonic() < deadline:
                    time.sleep(.02)
                assert len(list(barrier.iterdir())) >= {concurrent}, 'independent modules never overlapped'
        """))
    result = run(project, workers)
    assert result.returncode == 0, result.stdout + result.stderr
    states = [json.loads(path.read_text()) for path in barrier.iterdir()]
    assert len(states) == modules
    for key in ('HOME', 'TMPDIR', 'pid'):
        assert len({state[key] for state in states}) == concurrent


def test_shards_split_cases_so_each_runs_exactly_once(project):
    # A release checks each Agent in three jobs (TAL-1599): a module's cases spread over the shards, every case runs in
    # exactly one, and each shard's coverage names the whole suite it was dealt from.
    (project / 'tests/test_slow.py').write_text("import pytest\n@pytest.mark.parametrize('n', range(7))\ndef test_case(n): pass\n")
    (project / 'tests/test_one.py').write_text("def test_alone(): pass\n")
    ran, suites = [], []
    for index in (1, 2, 3):
        report = project / f'shard-{index}.xml'
        result = run(project, 2, f'--shard={index}/3', f'--junitxml={report}')
        assert result.returncode == 0, result.stdout + result.stderr
        assert f'for shard {index}/3' in result.stdout
        coverage = json.loads(Path(str(report) + '.coverage.json').read_text())
        assert coverage['shard'] == f'{index}/3'
        assert sorted(coverage['started']) == sorted(coverage['collected'])
        names = [case.find("properties/property[@name='talaria_nodeid']").get('value') for case in ET.parse(report).iter('testcase')]
        assert sorted(names) == sorted(coverage['started'])
        assert sum(name.startswith('tests/test_slow.py') for name in names) in (2, 3)
        ran += names
        suites.append(coverage['suite'])
    assert suites[0] == suites[1] == suites[2]
    assert sorted(ran) == sorted(suites[0]) and len(ran) == 8


def test_recorded_durations_change_the_shard_split(project):
    # Collection order alone puts both slow cases in one shard, which then sets the release's job time (TAL-1938).
    (project / 'tests/test_cases.py').write_text(
        "def test_slow_1(): pass\ndef test_quick_1(): pass\ndef test_slow_2(): pass\ndef test_quick_2(): pass\n")
    def first_shard():
        report = project / 'shard.xml'
        result = run(project, 2, '--shard=1/2', f'--junitxml={report}')
        assert result.returncode == 0, result.stdout + result.stderr
        return sorted(case.get('name') for case in ET.parse(report).iter('testcase'))
    assert first_shard() == ['test_slow_1', 'test_slow_2']
    (project / 'tests/case_durations.json').write_text(json.dumps({
        'tests/test_cases.py::test_slow_1': 5.0, 'tests/test_cases.py::test_slow_2': 5.0,
        'tests/test_cases.py::test_quick_1': 0.1, 'tests/test_cases.py::test_quick_2': 0.1}))
    assert first_shard() == ['test_quick_1', 'test_slow_1']


def test_server_requiring_cases_pin_to_shard_one_and_count_the_build_cost(project):
    # Cases that spawn Node against the built Web server run only on shard 1, whose balance accounts for the build time
    # so the other shards skip Node and finish alongside it (TAL-3642).
    (project / 'tests/test_cases.py').write_text(
        "import pytest\n"
        "@pytest.mark.requires_server\n"
        "def test_server_a(): pass\n"
        "@pytest.mark.parametrize('mode', ['plain', pytest.param('voice', marks=pytest.mark.requires_server)])\n"
        "def test_param(mode): pass\n"
        "@pytest.mark.parametrize('n', range(6))\n"
        "def test_other(n): pass\n")
    (project / 'tests/case_durations.json').write_text(json.dumps({
        'tests/test_cases.py::test_server_a': 10.0,
        'tests/test_cases.py::test_param': 10.0,
        'tests/test_cases.py::test_other': 20.0}))
    by_shard = {}
    for index in (1, 2, 3):
        report = project / f'shard-{index}.xml'
        result = run(project, 2, f'--shard={index}/3', f'--junitxml={report}')
        assert result.returncode == 0, result.stdout + result.stderr
        by_shard[index] = [case.find("properties/property[@name='talaria_nodeid']").get('value')
                           for case in ET.parse(report).iter('testcase')]
    pinned = {'tests/test_cases.py::test_server_a', 'tests/test_cases.py::test_param[voice]'}
    assert pinned <= set(by_shard[1])
    assert not (pinned & set(by_shard[2])) and not (pinned & set(by_shard[3]))
    # Shard 1 carries the server build cost, so it gets fewer remaining cases than shards 2 and 3.
    unpinned_counts = {index: len(set(cases) - pinned) for index, cases in by_shard.items()}
    assert unpinned_counts[1] < unpinned_counts[2] and unpinned_counts[1] < unpinned_counts[3], unpinned_counts
    all_cases = [case for cases in by_shard.values() for case in cases]
    assert len(all_cases) == len(set(all_cases)) == 9


@pytest.mark.parametrize("arguments,message", [(('--shard=0/3',), 'shard must be N/M'), (('--shard=4/3',), 'shard must be N/M'),
                                               (('--shard=1/3', '-k', 'one'), 'takes no other selection'),
                                               (('--shard=3/3',), 'selected no cases')],
                         ids=['zero', 'over', 'selector', 'empty'])
def test_invalid_shards_fail(project, arguments, message):
    (project / 'tests/test_cases.py').write_text("def test_one(): pass\ndef test_two(): pass\n")
    result = run(project, 2, *arguments)
    assert result.returncode != 0
    assert message in result.stderr


def test_an_oversized_case_id_fails_collection(project):
    # Every run prints the collection and every shard receipt lists its cases, and the CI runner takes minutes per
    # 256 KiB log line (TAL-1776): a parametrized value that becomes the case ID needs an explicit short id.
    (project / 'tests/test_ids.py').write_text("import pytest\n@pytest.mark.parametrize('value', ['x' * 2000])\ndef test_long(value): pass\n")
    result = run(project, 2)
    assert result.returncode != 0
    assert 'pytest case IDs over 1024 characters: tests/test_ids.py::test_long[xxx' in result.stderr


@pytest.mark.parametrize("value", ["", "0", "abc"])
def test_invalid_worker_count_fails(project, value):
    (project / "tests/test_ok.py").write_text("def test_ok(): pass\n")
    report = project / 'result.xml'
    coverage = Path(str(report) + '.coverage.json')
    report.write_text('<testsuites/>')
    coverage.write_text('{"stale":true}')
    result = run(project, value, f'--junitxml={report}')
    assert result.returncode != 0
    assert "positive integer" in result.stderr
    assert not report.exists() and not coverage.exists()


def test_selectors_stay_serial(project):
    (project / "tests/test_cases.py").write_text("import pytest\n@pytest.mark.focus\ndef test_one(): pass\ndef test_two(): pass\n")
    report = project / "result.xml"
    result = run(project, 8, "tests/test_cases.py::test_one", f"--junitxml={report}")
    assert result.returncode == 0, result.stdout + result.stderr
    assert "workers=1" in result.stdout
    assert len(ET.parse(report).findall(".//testcase")) == 1


@pytest.mark.parametrize('source', ['provisioned', 'installed', None])
def test_the_pm_store_is_warmed_once_only_for_a_marked_case_and_reaches_every_worker(project, source):
    # The provisioned PM home seeds the store (tools, uv cache and baseline install); without it the Agent interpreter
    # installs them once. It records each call.
    calls = project / 'warm-calls'
    python = project / 'agent-python'
    python.write_text(f'#!/bin/sh\necho "$(cd "$HERMES_HOME" && pwd -P) $*" >> {calls}\n')
    python.chmod(0o755)
    pm_home = project / 'agent.pm'
    provisioned = pm_home / 'tools'
    provisioned.mkdir(parents=True)
    (provisioned / 'facts.json').write_text('{"uv": "provisioned"}')
    install = pm_home / 'installs/abc123'
    (install / 'environments/gen1/venv').mkdir(parents=True)
    (install / 'environments/gen1/venv/pyvenv.cfg').write_text('home = /bin\n')
    (install / 'facts.json').write_text(json.dumps({
        'packages': {'venv': {'environment': str(pm_home.resolve() / 'installs/abc123/environments/gen1/venv')}},
    }))
    seen = project / 'seen'
    seen.mkdir()
    (project / 'tests/test_store.py').write_text(
        "import json, os, pathlib, pytest\n"
        "from suite_runner import link_pm_store\n"
        + "".join(f"{'@pytest.mark.pm_store' if source and n == 0 else ''}\n"
                  f"def test_{n}(tmp_path):\n"
                  f"    store = os.environ.get('TALARIA_PM_STORE', '')\n"
                  f"    pathlib.Path({str(seen)!r}, '{n}').write_text(store)\n"
                  f"    tools = pathlib.Path(store, 'tools', 'facts.json')\n"
                  f"    if store and tools.exists(): pathlib.Path({str(seen)!r}, 'tools').write_text(tools.read_text())\n"
                  f"    if store: assert not pathlib.Path(store, 'tools').is_symlink()\n"
                  f"    if store and {n == 0!r}:\n"
                  f"        home = tmp_path / 'case-home'\n"
                  f"        link_pm_store(home, pathlib.Path(store))\n"
                  f"        facts = home / 'installs/abc123/facts.json'\n"
                  f"        if facts.is_file():\n"
                  f"            env_path = json.loads(facts.read_text())['packages']['venv']['environment']\n"
                  f"            assert env_path == str(home.resolve() / 'installs/abc123/environments/gen1/venv')\n"
                  f"            assert pathlib.Path(env_path, 'pyvenv.cfg').is_file()\n"
                  f"            assert not pathlib.Path(env_path).is_symlink()\n"
                  f"            pathlib.Path({str(seen)!r}, 'seeded').write_text('yes')\n"
                  for n in range(3)))
    (project / 'tests/test_other.py').write_text("def test_other(): pass\n")
    result = subprocess.run([str(project / 'scripts/test.sh')], capture_output=True, text=True, timeout=EVENT_CEILING, env={
        **os.environ, 'TALARIA_WEB_AGENT_DIR': str(project), 'TALARIA_WEB_PYTHON': str(python), 'TALARIA_SIDECAR_WORKERS': '4',
        'TALARIA_WEB_PM_TOOLS': str(provisioned) if source == 'provisioned' else ''})
    assert result.returncode == 0, result.stdout + result.stderr
    stores = {(seen / str(n)).read_text() for n in range(3)}
    if source == 'provisioned':
        [store] = stores
        assert not calls.exists(), 'a provisioned Agent must not install the PM tools again'
        # Each worker saw a copy (asserted in the case), so no case writes the Agent cache.
        assert (seen / 'tools').read_text() == '{"uv": "provisioned"}'
        assert (seen / 'seeded').read_text() == 'yes'
    elif source == 'installed':
        [warmed] = calls.read_text().splitlines()
        [store] = stores
        assert Path(store).name == 'pm-store', store
        assert warmed == os.path.realpath(store) + ' -m pm.cli install uv python venv', 'the install must fill the store the workers are given'
    else:
        assert not calls.exists() and stores == {''}


def test_merged_outcomes_and_durations(project):
    (project / "tests/test_cases.py").write_text(textwrap.dedent("""
        import pytest
        def test_pass(): pass
        def test_fail(): assert False, 'synthetic failure'
        @pytest.mark.skip(reason='synthetic skip')
        def test_skip(): pass
        @pytest.fixture
        def broken(): raise RuntimeError('synthetic setup failure')
        def test_error(broken): pass
        @pytest.fixture
        def double_broken(request):
            request.addfinalizer(lambda: pytest.fail('synthetic finalizer failure'))
            raise RuntimeError('synthetic setup failure')
        def test_two_setup_errors(double_broken): pass
        @pytest.fixture
        def teardown_error():
            yield
            pytest.fail('synthetic teardown failure')
        def test_call_and_teardown_error(teardown_error): assert False, 'synthetic call failure'
    """))
    (project / "tests/test_other.py").write_text("def test_other(): pass\n")
    report = project / "result.xml"
    result = run(project, 2, f"--junitxml={report}")
    assert result.returncode != 0
    suites = ET.parse(report).findall("testsuite")
    assert {key: sum(int(suite.get(key)) for suite in suites) for key in ('tests', 'failures', 'errors', 'skipped')} == {
        'tests': 8, 'failures': 2, 'errors': 4, 'skipped': 1,
    }
    assert all(float(case.get('time')) >= 0 for suite in suites for case in suite.findall('testcase'))
    assert 'Slow modules:' in result.stdout


@pytest.mark.parametrize("damage", ["crash", "manifest-missing", "missing", "malformed", "omitted", "duplicate", "junit-count", "junit-coverage", "junit-duplicate"])
def test_partial_evidence_never_succeeds(project, damage):
    source = "import atexit, os, pathlib, json, sys\ndef test_ok():\n"
    if damage == "crash":
        source += "    os._exit(7)\n"
    else:
        edits = {
            "manifest-missing": "manifest.unlink()",
            "missing": "report.unlink()",
            "malformed": "report.write_text('<broken')",
            "omitted": "data['started'].pop(); manifest.write_text(json.dumps(data))",
            "duplicate": "data['started'] *= 2; manifest.write_text(json.dumps(data))",
            "junit-count": "report.write_text(report.read_text().replace('failures=\"0\"', 'failures=\"1\"'))",
            "junit-coverage": "report.write_text(report.read_text().replace('talaria_nodeid', 'missing_nodeid'))",
            "junit-duplicate": "import xml.etree.ElementTree as ET; tree = ET.parse(report); suite = tree.getroot().find('testsuite'); suite.append(ET.fromstring(ET.tostring(suite.find('testcase')))); suite.set('tests', '2'); tree.write(report)",
        }
        source += textwrap.indent(textwrap.dedent(f"""
            def damage():
                manifest = pathlib.Path(os.environ['TALARIA_PYTEST_MANIFEST'])
                data = json.loads(manifest.read_text())
                report = manifest.parent / 'junit.xml'
                {edits[damage]}
            atexit.register(damage)
        """), "    ")
    (project / "tests/test_cases.py").write_text(source)
    report = project / "result.xml"
    report.write_text('<testsuites/>')
    coverage = Path(str(report) + '.coverage.json')
    coverage.write_text('{"stale":true}')
    result = run(project, 2, f"--junitxml={report}")
    assert result.returncode != 0, result.stdout + result.stderr
    if damage == "manifest-missing":
        assert "Sidecar suite failed: [Errno 2] No such file or directory" in result.stderr and "manifest.json" in result.stderr, result.stderr
    assert not report.exists(), "partial or stale evidence was published"
    assert not coverage.exists(), 'stale coverage survived the failed invocation'
    assert list(Path(str(report) + '.workers').glob('run-*/worker-*/output.log'))


def test_collection_failure_starts_no_workers(project):
    (project / "tests/test_bad.py").write_text("raise RuntimeError('cannot collect this module')\n")
    result = run(project, 4)
    assert result.returncode != 0
    assert "pytest collection failed" in result.stderr
    assert not list((project.parent / '.codex-tmp').glob('**/worker-*'))


def wait_for(path, process):
    conftest.wait_for(lambda: path.exists() or process.poll() is not None)
    assert path.exists(), process.communicate(timeout=EVENT_CEILING)


def process_is_live(pid):
    result = subprocess.run(['ps', '-p', str(pid), '-o', 'stat='], capture_output=True, text=True)
    return result.returncode == 0 and not result.stdout.strip().startswith('Z')


def project_pids(root):
    listing = subprocess.run(['ps', '-ww', '-eo', 'pid=,args='], capture_output=True, text=True).stdout
    return [int(pid) for pid, args in (line.split(None, 1) for line in listing.splitlines() if ' ' in line.strip())
            if str(root) in args and int(pid) != os.getpid()]


def hide_proc_children(project):
    (project / 'sitecustomize.py').write_text(textwrap.dedent("""
        import pathlib
        original = pathlib.Path.read_text
        def read_text(path, *args, **kwargs):
            if str(path).startswith('/proc/self/task/') and path.name == 'children':
                raise FileNotFoundError('optional kernel children entry unavailable')
            return original(path, *args, **kwargs)
        pathlib.Path.read_text = read_text
    """))


# 'poll' lands SIGTERM inside Popen.poll's `except OSError` window, as a busy CI runner can.
@pytest.mark.parametrize('failure', ['cancel', 'startup', 'poll'])
@pytest.mark.parametrize('proc_entry', ['present', 'missing'])
def test_workers_and_detached_children_cleaned_on_abort(project, failure, proc_entry):
    if proc_entry == 'missing' and sys.platform != 'linux':
        pytest.skip('Linux proc fallback')
    review_process_cases(project, 'Proves runner cancellation/startup failure reaps actual detached children while another worker starts.',
                         'tests/test_a.py::test_child', 'tests/test_b.py::test_other')
    if proc_entry == 'missing':
        hide_proc_children(project)
    pidfile = project / 'child.pid'
    observed = project / 'parent-observed-child'
    (project / 'tests/test_a.py').write_text(textwrap.dedent(f"""
        import subprocess, sys, pathlib, time
        def test_child(tmp_path):
            child = subprocess.Popen([sys.executable, '-c', 'import signal; signal.pause()', str(tmp_path)], start_new_session=True)
            pidfile = pathlib.Path({str(pidfile)!r})
            temporary = pidfile.with_suffix('.tmp')
            temporary.write_text(str(child.pid))
            temporary.replace(pidfile)
            time.sleep({EVENT_CEILING})
    """))
    (project / 'tests/test_b.py').write_text("def test_other(): pass\n")
    # Hold startup failure until the parent has observed worker 1's live child.
    wrapper = project / 'scripts/abort.py'
    wrapper.write_text(textwrap.dedent(f"""
        import os, signal, sys
        from pathlib import Path
        if {failure!r} == 'poll':
            # subprocess binds waitpid at import, so fault it before the runner loads.
            assert 'subprocess' not in sys.modules
            real_waitpid = os.waitpid
            def waitpid(pid, options):
                result = real_waitpid(pid, options)
                if Path({str(observed)!r}).exists() and sys._getframe(1).f_code.co_name == '_internal_poll':
                    signal.raise_signal(signal.SIGTERM)
                return result
            os.waitpid = waitpid
        import suite_runner as runner, time
        if {proc_entry!r} == 'missing':
            try:
                Path('/proc/self/task/' + str(runner.os.getpid()) + '/children').read_text()
            except FileNotFoundError:
                pass
            else:
                raise AssertionError('optional proc entry fault was not installed')
        original = runner.subprocess.Popen
        def launch(command, **kwargs):
            if any(arg.startswith('--junitxml=') and Path(arg.split('=', 1)[1]).parent.name == 'worker-2' for arg in command):
                deadline = time.monotonic() + {EVENT_CEILING}
                while not Path({str(observed)!r}).exists() and time.monotonic() < deadline:
                    time.sleep(.02)
                assert Path({str(observed)!r}).exists(), 'parent never observed the live child'
                raise OSError('synthetic startup failure')
            return original(command, **kwargs)
        if {failure!r} == 'startup':
            runner.subprocess.Popen = launch
        raise SystemExit(runner.main())
    """))
    proc = subprocess.Popen([sys.executable, str(wrapper)], cwd=project,
                            env={**os.environ, 'TALARIA_SIDECAR_WORKERS': '2',
                                 'PYTHONPATH': str(project) + os.pathsep + os.environ.get('PYTHONPATH', '')},
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
    try:
        wait_for(pidfile, proc)
        child = int(pidfile.read_text())
        assert process_is_live(child)
        observed.touch()
        if failure == 'cancel':
            proc.send_signal(signal.SIGTERM)
        try:
            output = proc.communicate(timeout=EVENT_CEILING)[0]
        except subprocess.TimeoutExpired as expired:
            pytest.fail(f'runner ignored the abort: {expired.output}')
        assert proc.returncode != 0, output
        assert 'worker-1/output.log' in output, 'aborted worker diagnostics were not retained in the run output'
        conftest.wait_for(lambda: not process_is_live(child), lambda: output)
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            # Workers run in their own sessions; stop them so a hang reports one failure.
            for pid in project_pids(project.parent):
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        if pidfile.exists() and process_is_live(int(pidfile.read_text())):
            os.kill(int(pidfile.read_text()), signal.SIGKILL)


def test_shell_reaps_state_after_runner_is_killed(project):
    review_process_cases(project, 'Proves shell cleanup after the Python runner loses its finally block.',
                         'tests/test_crash.py::test_crash')
    pidfile = project / 'survivor.pid'
    (project / 'tests/test_crash.py').write_text(textwrap.dedent(f"""
        import os, pathlib, signal, subprocess, sys
        from suite_runner import process_snapshot
        def test_crash(tmp_path):
            runner = os.getppid()
            assert any(pid == runner and {str(project / 'scripts/suite_runner.py')!r} in args
                       for pid, _, _, args in process_snapshot())
            child = subprocess.Popen([sys.executable, '-c', 'import signal; signal.pause()', str(tmp_path)])
            pathlib.Path({str(pidfile)!r}).write_text(str(child.pid))
            assert child.poll() is None
            os.kill(runner, signal.SIGKILL)
    """))
    try:
        result = run(project, 1)
        assert result.returncode != 0
        assert not process_is_live(int(pidfile.read_text())), 'shell left a live worker child'
    finally:
        if pidfile.exists() and process_is_live(int(pidfile.read_text())):
            os.kill(int(pidfile.read_text()), signal.SIGKILL)


def use_real_conftest(project):
    for name in ('conftest.py', 'agent_fork.py'):
        shutil.copy(SCRIPTS.parent / 'tests' / name, project / 'tests' / name)


def test_cleanup_fixture_runs_after_subprocess_mocks_are_restored(project):
    review_process_cases(project, 'Proves the real process scan runs after subprocess mocks unwind and cache state stays test-local.',
                         'tests/test_mocks.py::test_mock', 'tests/test_mocks.py::test_next_cache')
    use_real_conftest(project)
    (project / 'tests/test_mocks.py').write_text(textwrap.dedent(f"""
        import subprocess, sys, types
        chat = types.ModuleType('talaria_sidecar.methods.chat')
        chat._AGENT_CACHE = {{'previous': object()}}
        sys.modules[chat.__name__] = chat
        def test_mock(monkeypatch):
            assert not chat._AGENT_CACHE
            chat._AGENT_CACHE['current'] = object()
            def mocked(*args, **kwargs):
                raise AssertionError('subprocess mock survived into process cleanup')
            # Every subprocess helper the scan could use ends in Popen.
            monkeypatch.setattr(subprocess, 'Popen', mocked)
        def test_next_cache():
            assert not chat._AGENT_CACHE
    """))
    result = run(project, 1)
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.parametrize('hosted', [False, True], ids=['local', 'hosted'])
def test_cleanup_fixture_leaves_sibling_child_alive_and_detects_own_leak(project, monkeypatch, hosted):
    monkeypatch.setenv('TMPDIR', str(project))
    monkeypatch.setenv('GITHUB_ACTIONS', 'true' if hosted else 'false')
    review_process_cases(project, 'Proves real leak detection kills owned children and preserves children belonging to a concurrent worker.',
        'tests/test_a.py::test_own_child', 'tests/test_a.py::test_leak',
        'tests/test_b.py::test_sibling', 'tests/test_b.py::test_after_sibling_cleanup')
    # Exercise the real basetemp-scanning fixture, without another harness.
    use_real_conftest(project)
    ready, finished, pidfile = (project / name for name in ('ready', 'finished', 'child.pid'))
    (project / 'tests/test_a.py').write_text(textwrap.dedent(f"""
        import os, subprocess, sys, pathlib, time
        def start_child(tmp_path):
            # GNU readline changes C environ without updating Python's mapping.
            os.putenv('COLUMNS', '80')
            started = tmp_path / 'child-started'
            child = subprocess.Popen([sys.executable, '-c', 'import pathlib, sys, time; pathlib.Path(sys.argv[1]).touch(); time.sleep({EVENT_CEILING})', str(started)])
            deadline = time.monotonic() + {EVENT_CEILING}
            while not started.exists() and child.poll() is None and time.monotonic() < deadline:
                time.sleep(.02)
            assert started.exists() and child.poll() is None, 'child did not finish startup'
            return child
        def test_own_child(tmp_path):
            child = start_child(tmp_path)
            pathlib.Path({str(pidfile)!r}).write_text(str(child.pid))
            pathlib.Path({str(ready)!r}).touch()
            deadline = time.monotonic() + {EVENT_CEILING}
            while not pathlib.Path({str(finished)!r}).exists() and time.monotonic() < deadline:
                time.sleep(.02)
            assert pathlib.Path({str(finished)!r}).exists()
            assert child.poll() is None, 'sibling fixture killed this worker child'
            child.terminate()
            child.wait()
        def test_leak(tmp_path):
            start_child(tmp_path)
    """))
    (project / 'tests/test_b.py').write_text(textwrap.dedent(f"""
        import pathlib, time
        def test_sibling():
            deadline = time.monotonic() + {EVENT_CEILING}
            while not pathlib.Path({str(ready)!r}).exists() and time.monotonic() < deadline:
                time.sleep(.02)
            assert pathlib.Path({str(ready)!r}).exists()
        def test_after_sibling_cleanup():
            pathlib.Path({str(finished)!r}).touch()
    """))
    result = run(project, 2, f'--junitxml={project / "result.xml"}')
    assert result.returncode != 0, result.stdout + result.stderr
    assert 'processes outlived the test' in result.stdout
    assert 'sibling fixture killed' not in result.stdout
    assert not process_is_live(int(pidfile.read_text()))
    homes = list(project.glob('talaria-sidecar-tests.*'))
    assert bool(homes) == hosted
    if hosted:
        assert list(homes[0].glob('talaria-pytest-state-*/worker-*/home'))


def test_a_sidecar_that_never_answers_ends_with_the_process_it_started(tmp_path, monkeypatch):
    sidecar = conftest.SidecarProcess(tmp_path, python=sys.executable, args=['-c', '''
import json, signal, subprocess, sys
request = json.loads(sys.stdin.readline())
subprocess.Popen([sys.executable, '-c', 'import signal; signal.pause()', sys.argv[1]])
print(json.dumps({'id': request['id'], 'result': {}}))
signal.pause()
''', str(tmp_path)])
    def running():
        return [args for _, _, _, args in conftest.process_snapshot() if str(tmp_path) in args]
    with contextlib.closing(sidecar):
        sidecar.result('start.child')
        assert len(running()) == 2
        with monkeypatch.context() as patch:
            patch.setattr(conftest, 'EVENT_CEILING', 0)
            with pytest.raises(AssertionError, match='the sidecar did not answer never.answered'):
                sidecar.call('never.answered')
        assert running() == []
        monkeypatch.setattr('suite_runner.EVENT_CEILING', 0)
        conftest.kill_tree(sidecar.proc.pid)  # dead and not yet reaped: nothing is left to wait for


def test_a_command_that_hangs_until_the_ceiling_ends_with_the_process_it_started(tmp_path, monkeypatch):
    def running():
        return [args for _, _, _, args in conftest.process_snapshot() if str(tmp_path) in args]
    start = conftest.start_agent
    def start_then_reach_the_ceiling(*args, **options):
        process = start(*args, **options)
        conftest.wait_for(lambda: len(running()) == 2)
        monkeypatch.setattr(conftest, 'EVENT_CEILING', 0)
        return process
    monkeypatch.setattr(conftest, 'AGENT_PYTHON', sys.executable)
    monkeypatch.setattr(conftest, 'start_agent', start_then_reach_the_ceiling)
    with pytest.raises(AssertionError, match='the command did not end within 0 s: started a child'):
        conftest.run_agent(['-c', '''
import signal, subprocess, sys
print('started a child', flush=True)
subprocess.Popen([sys.executable, '-c', 'import signal; signal.pause()', sys.argv[1]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
signal.pause()
''', str(tmp_path)], real='the kill covers a real process tree', capture_output=True, text=True)
    assert running() == []


@pytest.mark.parametrize('proc_entry', ['present', 'missing'])
def test_exited_orphans_are_reaped_while_worker_runs(project, proc_entry):
    if sys.platform != 'linux':
        pytest.skip('Linux subreaper ownership')
    review_process_cases(project, 'Proves actual Linux orphan adoption and child reaping with and without the proc children entry.',
                         'tests/test_orphan.py::test_orphan')
    if proc_entry == 'missing':
        hide_proc_children(project)
    child = "import pathlib, sys, time\nrelease = pathlib.Path(sys.argv[1])\nwhile not release.exists(): time.sleep(.01)\n"
    parent = f"import subprocess, sys\nchild = subprocess.Popen([sys.executable, '-c', {child!r}, sys.argv[1]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\nprint(child.pid, flush=True)\n"
    (project / 'tests/test_orphan.py').write_text(textwrap.dedent(f"""
        import os, subprocess, sys, time
        def test_orphan(tmp_path):
            release = tmp_path / 'release'
            # Waiting for the parent to exit establishes orphan adoption before release.
            pid = int(subprocess.check_output([sys.executable, '-c', {parent!r}, str(release)], text=True))
            release.touch()
            deadline = time.monotonic() + {EVENT_CEILING}
            while time.monotonic() < deadline:
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    break
                time.sleep(.02)
            else:
                raise AssertionError('exited orphan was not reaped during worker execution')
    """))
    result = run(project, 1)
    assert result.returncode == 0, result.stdout + result.stderr


def load_runner():
    spec = importlib.util.spec_from_file_location('runner_under_test', SCRIPTS / 'suite_runner.py')
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    return runner


def test_balance_splits_modules_by_recorded_duration():
    runner = load_runner()
    weights = {'tests/test_a.py::test_slow': 10.0, **{f'tests/test_a.py::test_quick[{n}]': 1.0 for n in range(6)},
               'tests/test_b.py::test_one': 3.0, 'tests/test_b.py::test_two': 3.0}
    groups = runner.balance(list(weights), weights, 2)
    assert [estimate for estimate, _ in groups] == [11.0, 11.0]
    assert sorted(sum((group for _, group in groups), [])) == sorted(weights)
    assert all(any(node.startswith('tests/test_a.py') for node in group) for _, group in groups)
    assert runner.balance(list(weights), weights, 2) == groups


OWNER = 'tests/test_owner.py::owner'


@pytest.mark.parametrize('mode,other,owners,slowest', [(5.0, 20.0, 1, 44.0), (5.0, 4.0, 2, 38.0), (None, 5.0, 2, 39.0)],
                         ids=['together', 'split', 'unrecorded'])
def test_cases_sharing_a_module_fixture_split_only_when_that_is_faster(mode, other, owners, slowest):
    # Every group that gets one of the four cases pays the fixture's 24 s start (TAL-3651): 44 s in one of two groups, or
    # 34 s in each, one of them beside the other case. Cases without a recorded time weigh their layer's median.
    runner = load_runner()
    shared = [f'tests/test_owner.py::test_mode[{n}]' for n in range(4)]
    nodes = ['tests/test_a.py::test_other', *shared]
    recorded = {OWNER: 24.0, 'tests/test_a.py::test_other': other, **({'tests/test_owner.py::test_mode': mode} if mode else {})}
    weights = runner.case_weights(nodes, dict.fromkeys(nodes, 'compatibility'), recorded)
    groups = runner.balance(nodes, weights, 2, runner.fixture_starts(nodes, {node: [OWNER] for node in shared}, recorded))
    assert sorted(sum((group for _, group in groups), [])) == sorted(nodes)
    assert sum(bool(set(group) & set(shared)) for _, group in groups) == owners
    assert max(estimate for estimate, _ in groups) == slowest


def test_unknown_cases_weigh_their_layer_median():
    runner = load_runner()
    recorded = {'tests/test_a.py::test_x': 2.0, 'tests/test_a.py::test_y': 4.0, 'tests/test_a.py::test_z': 10.0,
                'tests/test_c.py::test_native': 30.0}
    recorded['tests/test_a.py::test_x[2]'] = 9.0
    nodes = ['tests/test_a.py::test_x[1]', 'tests/test_a.py::test_x[2]', 'tests/test_a.py::test_y', 'tests/test_a.py::test_z',
             'tests/test_a.py::test_new', 'tests/test_c.py::test_native', 'tests/test_c.py::test_new']
    layers = {node: 'compatibility' if 'test_c' in node else 'fast' for node in nodes}
    assert runner.case_weights(nodes, layers, recorded) == {
        'tests/test_a.py::test_x[1]': 2.0, 'tests/test_a.py::test_x[2]': 9.0, 'tests/test_a.py::test_y': 4.0, 'tests/test_a.py::test_z': 10.0,
        'tests/test_a.py::test_new': 6.5, 'tests/test_c.py::test_native': 30.0, 'tests/test_c.py::test_new': 30.0}


def test_recorded_durations_are_deterministic_per_function(tmp_path):
    runner = load_runner()
    def case(node, seconds, fixture=''):
        return (f'<testcase name="x" time="{seconds}"><properties><property name="talaria_nodeid" value="{node}"/>'
                + (f'<property name="talaria_fixture" value="{fixture}"/>' if fixture else '') + '</properties></testcase>')
    report = tmp_path / 'merged.xml'
    # A parametrized case that is slow on its own keeps its own time, so its quick siblings cannot hide it.
    report.write_text('<testsuites><testsuite tests="4">' + case('tests/test_b.py::test_p[1]', '1.0')
                      + case('tests/test_b.py::test_p[2]', '3.0') + case('tests/test_b.py::test_p[3]', '20.0') + case('tests/test_a.py::test_q', '0.25') + '</testsuite>'
                      # The first case of each worker that used the fixture also paid its start.
                      + '<testsuite>' + case('tests/test_owner.py::test_m[1]', '24.0', OWNER) + case('tests/test_owner.py::test_m[2]', '4.0', OWNER)
                      + '</testsuite><testsuite>' + case('tests/test_owner.py::test_m[3]', '26.0', OWNER) + case('tests/test_owner.py::test_m[4]', '6.0', OWNER)
                      + '</testsuite></testsuites>')
    outputs = []
    for name in ('first.json', 'second.json'):
        runner.record_durations(report, tmp_path / name)
        outputs.append((tmp_path / name).read_bytes())
    assert outputs[0] == outputs[1]
    assert json.loads(outputs[0]) == {'tests/test_a.py::test_q': 0.25, 'tests/test_b.py::test_p': 2.0, 'tests/test_b.py::test_p[3]': 20.0,
                                      'tests/test_owner.py::test_m': 5.0, OWNER: 20.0}


def test_a_slow_module_splits_across_workers(project):
    pids = project / 'pids'
    pids.mkdir()
    (project / 'tests/case_durations.json').write_text(json.dumps({
        'tests/test_slow.py::test_case': 5.0, 'tests/test_quick.py::test_quick': 0.1}))
    (project / 'tests/test_slow.py').write_text(
        f"import os, pytest\nfrom pathlib import Path\n@pytest.mark.parametrize('n', range(4))\n"
        f"def test_case(n): Path({str(pids)!r}, str(n)).write_text(str(os.getpid()))\n")
    (project / 'tests/test_quick.py').write_text('def test_quick(): pass\n')
    report = project / 'result.xml'
    result = run(project, 2, f'--junitxml={report}')
    assert result.returncode == 0, result.stdout + result.stderr
    names = [case.find("properties/property[@name='talaria_nodeid']").get('value') for case in ET.parse(report).iter('testcase')]
    assert sorted(names) == sorted([f'tests/test_slow.py::test_case[{n}]' for n in range(4)] + ['tests/test_quick.py::test_quick'])
    assert len({path.read_text() for path in pids.iterdir()}) == 2, 'the slow module never split across workers'


def test_a_shard_runs_its_tight_cases_two_at_a_time_before_the_rest():
    runner = load_runner()
    tight, quick = [f'tests/test_a.py::test_tight[{n}]' for n in range(3)], [f'tests/test_a.py::test_quick[{n}]' for n in range(40)]
    nodes = [*quick, *tight]
    layers, weights = dict.fromkeys(nodes, 'compatibility'), {**dict.fromkeys(tight, 20.0), **dict.fromkeys(quick, 2.0)}
    plan = runner.worker_plan(nodes, layers, weights, {}, 3, (1, 8))
    assert [set(group) <= set(tight) for _, _, _, group in plan] == [True, True, False, False, False]
    assert sorted(sum((group for *_, group in plan), [])) == sorted(nodes)
    assert runner.has_room(plan[:1], 3) and not runner.has_room(plan[:2], 3) and not runner.has_room(plan[1:3], 3)
    assert runner.has_room(plan[2:4], 3) and not runner.has_room(plan[2:], 3)
    assert not runner.has_room(plan[:1], 1)
    # A run without --shard keeps every slot busy.
    assert len(runner.worker_plan(nodes, layers, weights, {}, 3, None)) == 3
    # A shared module fixture whose first case pays TIGHT_SECONDS or more (start + case) runs tight without splitting
    # across tight and non-tight pools, while a fast fixture stays non-tight.
    slow_fx, fast_fx = [f'tests/test_b.py::test_slow[{n}]' for n in range(2)], [f'tests/test_c.py::test_fast[{n}]' for n in range(2)]
    fx_nodes = [*slow_fx, *fast_fx, 'tests/test_d.py::test_tight_peer', 'tests/test_d.py::test_plain']
    fx_layers = dict.fromkeys(fx_nodes, 'compatibility')
    fx_weights = {**dict.fromkeys(slow_fx, 7.0), **dict.fromkeys(fast_fx, 1.0),
                  'tests/test_d.py::test_tight_peer': 24.0, 'tests/test_d.py::test_plain': 2.0}
    fx_starts = {**dict.fromkeys(slow_fx, (OWNER, 10.0)), **dict.fromkeys(fast_fx, ('tests/test_c.py::fast', 1.0))}
    fx_plan = runner.worker_plan(fx_nodes, fx_layers, fx_weights, fx_starts, 3, (1, 5))
    assert [(is_tight, sorted(group)) for is_tight, _, _, group in fx_plan if set(group) & set(slow_fx)] == [(True, sorted(slow_fx))]
    assert all(not is_tight for is_tight, _, _, group in fx_plan if set(group) & set(fast_fx))


def test_a_shard_imports_the_agent_before_its_first_case(project, monkeypatch):
    (project / 'gateway').mkdir()
    (project / 'gateway/run.py').write_text(f"import pathlib\npathlib.Path({str(project / 'imported')!r}).touch()\n")
    (project / 'run_agent.py').touch()
    (project / 'tests/test_case.py').write_text(
        f"import pathlib\ndef test_warm(): assert pathlib.Path({str(project / 'imported')!r}).exists()\n")
    monkeypatch.setenv('TALARIA_WEB_PYTHON', sys.executable)
    result = run(project, 1, '--shard=1/1')
    assert result.returncode == 0, result.stdout + result.stderr
    # The other layers never need an Agent, so they leave it alone.
    (project / 'imported').unlink()
    (project / 'tests/test_case.py').write_text('def test_cold(): pass\n')
    result = run(project, 1, '--layer=fast', '--shard=1/1')
    assert result.returncode == 0, result.stdout + result.stderr
    assert not (project / 'imported').exists()


def test_a_shared_module_fixture_starts_in_one_shard_and_worker(project):
    # The split knows each case's module fixture from the collection, and the report names it for --record-durations.
    # Without TALARIA_SIDECAR_WORKERS every shard plans for the same number of workers, whatever its host.
    starts = project / 'starts'
    (project / 'tests/case_durations.json').write_text(json.dumps({
        OWNER: 2.0, 'tests/test_owner.py::test_mode': 0.1, 'tests/test_other.py::test_other': 3.0}))
    (project / 'tests/test_owner.py').write_text(textwrap.dedent(f"""
        import pytest
        @pytest.fixture(scope='module')
        def owner():
            with open({str(starts)!r}, 'a') as log:
                log.write('start ')
        @pytest.mark.parametrize('mode', range(4))
        def test_mode(owner, mode): pass
    """))
    (project / 'tests/test_other.py').write_text("import pytest\n@pytest.mark.parametrize('n', range(5))\ndef test_other(n): pass\n")
    named = []
    for index in (1, 2):
        report = project / f'shard-{index}.xml'
        result = run(project, None, f'--shard={index}/2', f'--junitxml={report}')
        assert result.returncode == 0, result.stdout + result.stderr
        assert f'workers={load_runner().SHARD_WORKERS},' in result.stdout
        named += [case.find("properties/property[@name='talaria_nodeid']").get('value') for case in ET.parse(report).iter('testcase')
                  if case.find(f"properties/property[@name='talaria_fixture'][@value='{OWNER}']") is not None]
    assert sorted(named) == [f'tests/test_owner.py::test_mode[{n}]' for n in range(4)]
    assert starts.read_text() == 'start '


def test_layers_share_one_bounded_worker_pool(project):
    active, seen = project / 'active', project / 'seen'
    active.mkdir()
    seen.mkdir()
    (project / 'tests/test_pool.py').write_text(textwrap.dedent(f"""
        import time
        from pathlib import Path
        ACTIVE, SEEN = Path({str(active)!r}), Path({str(seen)!r})
        def visit(name, partner=None):
            marker = ACTIVE / name
            marker.touch()
            (SEEN / name).write_text(str(len(list(ACTIVE.iterdir()))))
            deadline = time.monotonic() + {EVENT_CEILING}
            while partner and not (SEEN / partner).exists() and time.monotonic() < deadline:
                time.sleep(.02)
            time.sleep(.2)
            marker.unlink()
            assert not partner or (SEEN / partner).exists(), name + ' never overlapped ' + partner
        def test_fast(): visit('fast', 'compatibility')
        def test_process(): visit('process')
        def test_compatibility(): visit('compatibility', 'fast')
    """))
    review_process_cases(project, 'Proves process workers share the pool.', 'tests/test_pool.py::test_process')
    inventory = json.loads((project / 'tests/process_inventory.json').read_text())
    inventory['families']['tests/test_pool.py::test_compatibility'] = {
        'layer': 'compatibility', 'reason': 'Proves compatibility workers share the pool.', 'cases': ['']}
    (project / 'tests/process_inventory.json').write_text(json.dumps(inventory))
    result = run(project, 2)
    assert result.returncode == 0, result.stdout + result.stderr
    assert sorted(path.name for path in seen.iterdir()) == ['compatibility', 'fast', 'process']
    assert max(int(path.read_text()) for path in seen.iterdir()) <= 2
