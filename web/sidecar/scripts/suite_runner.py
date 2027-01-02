"""Bounded, duration-balanced pytest subprocesses and verified JUnit aggregation.

Also loaded as a pytest plugin to record collection and actual test starts. Only
the existing pytest dependency is used; orchestration itself is Python stdlib.
"""

from collections import Counter, defaultdict
import atexit
import json
import contextlib
import os
import re
from pathlib import Path
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import time
import traceback
import xml.etree.ElementTree as ET

WORKERS = "TALARIA_SIDECAR_WORKERS"
# The split depends on the worker count, so every shard job takes this one whatever its host. A hosted runner has four
# CPUs, and one worker's Agent processes can keep more than one busy, so five workers slow every case and bring the
# longest near their 30 s budget. So a shard runs cases recorded at TIGHT_SECONDS or more first, and two at a time.
SHARD_WORKERS = 5
TIGHT_SECONDS = 12.0
TIGHT_WORKERS = 2
# Every wait for an event ends with that event or the exit of the process that owes it. This only ends a hang, so it is
# far beyond what a busy host needs: cases that take 15 s have taken 115 s. The run-time budget is checked separately.
EVENT_CEILING = 300.0
# The longest real case ID is under 500 characters.
MAX_CASE_ID = 1024


def temporary_directory(prefix):
    """Hosted jobs discard the filesystem after the run. Process cleanup still runs on every host."""
    if os.environ.get("GITHUB_ACTIONS") == "true":
        return contextlib.nullcontext(tempfile.mkdtemp(prefix=prefix))
    return tempfile.TemporaryDirectory(prefix=prefix)


def worker_count(value=None):
    if value is None:
        cpu = getattr(os, "process_cpu_count", os.cpu_count)() or 1
        if hasattr(os, "sched_getaffinity"):
            cpu = min(cpu, len(os.sched_getaffinity(0)))
        return min(4, cpu)
    if not value.isdecimal() or int(value) < 1:
        raise ValueError(f"{WORKERS} must be a positive integer")
    return int(value)


DURATIONS = Path(__file__).resolve().parents[1] / 'tests/case_durations.json'
# Shard 1 sets up Node and builds contracts and server for cases marked requires_server, so each of its workers starts
# about this much later than a Node-less shard's (TAL-3642).
SERVER_BUILD_SECONDS = 30.0
# A case marked pm_store reaches a real PM admission or venv sync. PM keeps its toolchain, uv cache and baseline
# dependency install machine-scoped under the default Hermes root, shared by every profile; a disposable root would
# rebuild pm-runtime and an 88-package baseline venv in each case (TAL-3638).
# The runner seeds one store before workers start and names it in PM_STORE; conftest.share_pm_store links a case's root
# into it (TAL-2493) and hardlinks the baseline install into the case's own installs/ dir so every case stays isolated
# and runs offline. The store's tools and baseline install come from the Agent's provisioned PM home
# (PM_TOOLS_SOURCE), so no case downloads uv, Python or wheels (TAL-1985, TAL-3638).
PM_STORE = 'TALARIA_PM_STORE'
PM_TOOLS_SOURCE = 'TALARIA_WEB_PM_TOOLS'
PM_SHARED = ('tools', 'cache/uv', 'cache/partials')
# The Agent's own PM install of the pinned tools and baseline venv a plugin admission needs.
PM_TOOLS = ['-m', 'pm.cli', 'install', 'uv', 'python', 'venv']


def install_pm_tools(python, agent, home, env):
    """Install the Agent's pinned PM tools and baseline venv into the Hermes home ``home``."""
    subprocess.run([str(python), *PM_TOOLS], cwd=agent, env={**env, 'HERMES_HOME': str(home)}, check=True, timeout=600)


def _copy_or_link(source, destination):
    """Hardlink immutable files on the same filesystem; copy lock/metadata files so a test never writes the cache."""
    name = Path(source).name
    if name.endswith('.lock') or name.endswith('.json') or name == '.seeded':
        return shutil.copy2(source, destination)
    try:
        os.link(source, destination)
    except OSError:
        return shutil.copy2(source, destination)
    return destination


def _rewrite_root_paths(text, source_root, destination_root):
    """Replace ``source_root`` (both canonical and as-spelled) with canonical ``destination_root`` in a PM facts file."""
    target = str(destination_root.resolve())
    for spelling in dict.fromkeys((str(source_root.resolve()), str(source_root))):
        text = text.replace(spelling, target)
    return text


def _seed_pm_installs(destination, source_root, destination_root):
    """Seed each install key's read-only generation trees into ``destination/installs/`` using hardlinks, giving the
    destination its own locks, leases and facts.json pointing inside its own root (TAL-3638)."""
    source_installs = source_root / 'installs'
    if not source_installs.is_dir():
        return
    for key_dir in source_installs.iterdir():
        if not key_dir.is_dir():
            continue
        target_key = destination / 'installs' / key_dir.name
        target_key.mkdir(parents=True, exist_ok=True)
        runtime = key_dir / 'pm-runtime'
        if (runtime / 'selected.json').is_file():
            target_runtime = target_key / 'pm-runtime'
            target_runtime.mkdir(parents=True, exist_ok=True)
            shutil.copy2(runtime / 'selected.json', target_runtime / 'selected.json')
            if (runtime / 'generations').is_dir():
                shutil.copytree(runtime / 'generations', target_runtime / 'generations',
                                symlinks=True, copy_function=_copy_or_link)
        facts = key_dir / 'facts.json'
        if facts.is_file():
            if (key_dir / 'environments').is_dir():
                shutil.copytree(key_dir / 'environments', target_key / 'environments',
                                symlinks=True, copy_function=_copy_or_link)
            rewritten = _rewrite_root_paths(facts.read_text(encoding='utf-8'), source_root, destination_root)
            (target_key / 'facts.json').write_text(rewritten, encoding='utf-8')


def link_pm_store(root, store):
    """Point a Hermes root's machine-scoped PM toolchain and uv cache at ``store``, and seed its baseline install."""
    root.mkdir(parents=True, exist_ok=True)
    for name in PM_SHARED:
        (store / name).mkdir(parents=True, exist_ok=True)
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).symlink_to(store / name, target_is_directory=True)
    _seed_pm_installs(root, store, root)


def warm_pm_store(state):
    """Seed ``state/pm-store`` with the provisioned PM tools, uv cache and baseline install, copied/hardlinked so no
    case writes the Agent cache. An Agent checkout the compatibility checker did not provision gets them installed here
    once, before any case's timeout runs."""
    store = state / 'pm-store'
    store.mkdir()
    if source := os.environ.get(PM_TOOLS_SOURCE):
        source_tools = Path(source)
        shutil.copytree(source_tools, store / 'tools', symlinks=True)
        pm_root = source_tools.parent
        if (pm_root / 'cache/uv').is_dir():
            (store / 'cache').mkdir(parents=True, exist_ok=True)
            shutil.copytree(pm_root / 'cache/uv', store / 'cache/uv', symlinks=True, copy_function=_copy_or_link)
        _seed_pm_installs(store, pm_root, store)
    else:
        env = {key: os.environ[key] for key in ('PATH', 'LD_LIBRARY_PATH') if key in os.environ}
        env.update(HOME=str(state / 'pm-warm'), TMPDIR=str(state / 'pm-warm'))
        (state / 'pm-warm').mkdir()
        install_pm_tools(os.environ['TALARIA_WEB_PYTHON'], os.environ['TALARIA_WEB_AGENT_DIR'], store, env)
    return store


def warm_agent(state):
    """Import the Agent once while pytest collects. A job's first import compiles and reads thousands of files, and the
    workers' longest cases, which run first, would all pay for it within their time budget (TAL-3651)."""
    home, agent = state / 'agent-warm', os.environ['TALARIA_WEB_AGENT_DIR']
    home.mkdir()
    env = {key: os.environ[key] for key in ('PATH', 'LD_LIBRARY_PATH') if key in os.environ}
    env.update(HOME=str(home), TMPDIR=str(home), HERMES_HOME=str(home / 'hermes'), PYTHONPATH=agent, TIRITH_ENABLED='0',
               HERMES_DISABLE_LAZY_INSTALLS='1')
    return subprocess.Popen([os.environ['TALARIA_WEB_PYTHON'], '-c', 'import gateway.run, hermes_cli.web_server, run_agent'], cwd=agent, env=env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)


def family(nodeid):
    return nodeid.split('[', 1)[0]


def case_weights(nodeids, layers, recorded):
    """Recorded seconds per case, its own or its test function's; an unrecorded case weighs its layer's median. A stale
    record only skews balance: every case is still dealt to exactly one group."""
    known = {node: recorded.get(node, recorded.get(family(node))) for node in nodeids if {node, family(node)} & recorded.keys()}
    medians = {layer: statistics.median([seconds for node, seconds in known.items() if layers[node] == layer] or [1.0])
               for layer in {layers[node] for node in nodeids}}
    return {node: known.get(node, medians[layers[node]]) for node in nodeids}


def fixture_starts(nodeids, fixtures, recorded):
    """Each case's shared module fixture and what one start of it costs. An unrecorded fixture costs nothing.
    ponytail: one fixture per case, its costliest; charge every one when a case uses two slow ones."""
    costs = {node: max((recorded.get(name, 0), name) for name in fixtures[node]) for node in nodeids if fixtures.get(node)}
    return {node: (name, seconds) for node, (seconds, name) in costs.items() if seconds}


def deal(units, count, pinned=(), first=0):
    """Longest-processing-time first: each (seconds, cases) unit, slowest first, joins the group with the least
    estimated time (then the fewest cases). A unit holding a ``pinned`` case joins one of the ``first`` groups, which
    start later by the server build."""
    groups = [[SERVER_BUILD_SECONDS if index < first else 0.0, 0, index, []] for index in range(count)]
    for seconds, cases in sorted(units, key=lambda unit: -unit[0]):
        group = min(groups[:first] if first and not pinned.isdisjoint(cases) else groups)
        group[0] += seconds
        group[1] += len(cases)
        group[3] += cases
    return [(estimate, cases) for estimate, _, _, cases in groups]


def balance(nodeids, weights, count, starts=None, pinned=(), first=0):
    """Deal cases into ``count`` groups, some of them empty when cases are few, as (estimated seconds, cases) pairs.
    Cases that share a module fixture (``starts``, from fixture_starts) stay in one group, which pays one start, unless
    splitting them over more groups, each paying its own, makes the slowest group faster (TAL-3651)."""
    starts = starts or {}
    pinned = set(pinned)
    alone, shared, parts = [], defaultdict(list), {}
    for node in nodeids:
        (shared[starts[node]] if node in starts else alone).append((weights[node], [node]))

    def groups(parts):
        return deal(alone + [(start + seconds, cases) for (name, start), units in shared.items()
                             for seconds, cases in deal(units, parts.get((name, start), 1))], count, pinned, first)

    for fixture, units in shared.items():
        # Rounded, so float noise never buys a start.
        parts[fixture] = min(range(1, min(count, len(units)) + 1), key=lambda split: round(
            max(estimate for estimate, _ in groups({**parts, fixture: split})), 3))
    return groups(parts)


def record_durations(report, destination=DURATIONS):
    """Mean seconds per case for each test function in a merged JUnit report, each parametrized case of TIGHT_SECONDS or
    more on its own, and seconds per start of each shared module fixture, written byte-for-byte reproducibly. In each
    worker, the first case to use a fixture also paid its start: the start is what those cases took beyond their
    function's other cases."""
    cases, starting = defaultdict(float), {}
    for suite in ET.parse(report).iter('testsuite'):
        started = set()
        for case in suite.iter('testcase'):
            node = case.find("properties/property[@name='talaria_nodeid']").get('value')
            cases[node] += float(case.get('time', '0'))
            for shared in case.findall("properties/property[@name='talaria_fixture']"):
                if shared.get('value') not in started:
                    started.add(shared.get('value'))
                    starting[node] = shared.get('value')
    functions, starts = defaultdict(list), defaultdict(list)
    for node, seconds in cases.items():
        if node not in starting:
            functions[family(node)].append(seconds)
    slow = {node: seconds for node, seconds in cases.items() if family(node) != node and node not in starting and seconds >= TIGHT_SECONDS}
    means = {name: sum(rest) / len(rest) for name, values in functions.items()
             for rest in [[seconds for seconds in values if seconds < TIGHT_SECONDS] or values]}
    for node, fixture in starting.items():
        # A function whose every case started the fixture is charged as the start alone.
        starts[fixture].append(cases[node] - means.setdefault(family(node), 0.0))
    means.update({fixture: max(0.0, sum(values) / len(values)) for fixture, values in starts.items()})
    means.update(slow)
    Path(destination).write_text(json.dumps({name: round(seconds, 3) for name, seconds in sorted(means.items())}, indent=1) + '\n')


# Pytest plugin hooks. The collection and execution journal is independent of
# JUnit, which can contain an extra testcase for a teardown error.
_collected, _started, _layers, _fixtures, _pm_store, _requires_server = [], [], {}, {}, [], []
_inventory, _active_case, _harness_launch = {}, None, False
_launches, _violations = [], []
_active_phase = 'collection'
# Every worker runs exactly its listed cases (TAL-1599, TAL-1781).
SELECTION = 'TALARIA_PYTEST_SELECTION'
_selection = None


def pytest_addoption(parser):
    parser.addoption('--talaria-layer', choices=('all', 'fast', 'process', 'compatibility'), default='all')


def pytest_configure(config):
    global _inventory
    config.addinivalue_line('markers', 'requires_agent: the case needs the pinned Agent checkout and interpreter')
    config.addinivalue_line('markers', 'pm_store: the case reaches a real PM admission or venv sync and shares the warmed PM store')
    config.addinivalue_line('markers', 'requires_server: the case spawns Node against the built Web server and runs on shard 1')
    path = Path(config.rootpath) / 'tests/process_inventory.json'
    if path.exists():
        data = json.loads(path.read_text())
        if data.get('schemaVersion') != 1 or not isinstance(data.get('families'), dict):
            raise ValueError('invalid process inventory')
        _inventory = data['families']
        for family, entry in _inventory.items():
            if (not isinstance(entry, dict) or entry.get('layer') not in ('process', 'compatibility')
                    or not isinstance(entry.get('reason'), str) or not entry['reason'].strip()
                    or not isinstance(entry.get('cases'), list) or not entry['cases']
                    or any(not isinstance(case, str) or (case and not (case.startswith('[') and case.endswith(']'))) for case in entry['cases'])
                    or len(entry['cases']) != len(set(entry['cases']))):
                raise ValueError(f'invalid process inventory family: {family}')
    sys.addaudithook(_audit_launch)
    if sys.version_info < (3, 14):
        # multiprocessing's spawn starts its child through _posixsubprocess.fork_exec, which audits itself only from 3.14.
        import _posixsubprocess
        fork_exec = _posixsubprocess.fork_exec
        def audited_fork_exec(*args):
            sys.audit('_posixsubprocess.fork_exec', args[1], args[0], args[5])
            return fork_exec(*args)
        _posixsubprocess.fork_exec = audited_fork_exec
    def final_policy_check():
        if _violations:
            try:
                pytest_sessionfinish(None)
            finally:
                os._exit(1)
    atexit.register(final_policy_check)


def _audit_launch(event, args):
    if event not in ('subprocess.Popen', '_posixsubprocess.fork_exec', 'os.fork', 'os.forkpty', 'os.posix_spawn', 'os.exec',
                     'os.system', 'os.startfile', 'os.startfile/2', 'socket.connect', 'socket.bind',
                     'socket.getaddrinfo', 'socket.gethostbyname', 'socket.gethostbyname_ex',
                     'socket.gethostbyaddr', 'socket.getnameinfo', 'socket.sendto', 'socket.sendmsg'):
        return
    family = (_active_case or '').split('[', 1)[0]
    if family not in _inventory:
        boundary = 'network access' if event.startswith('socket.') else 'process launch'
        violation = f'unclassified {boundary} in {_active_case or "collection"}: {event} {args[:2]!r}'
        _violations.append(violation)
        raise RuntimeError(violation)
    _launches.append({'nodeid': _active_case, 'phase': _active_phase, 'harness': _harness_launch, 'event': event, 'args': repr(args[:2])})


@contextlib.contextmanager
def harness_process_scan():
    global _harness_launch
    previous, _harness_launch = _harness_launch, True
    try:
        yield
    finally:
        _harness_launch = previous


def running_case():
    """The case this process runs. None in a process a test started, which inherits PYTEST_CURRENT_TEST."""
    return _active_case


def pytest_runtest_logreport(report):
    global _active_case, _active_phase
    _active_phase = {'setup': 'call', 'call': 'teardown', 'teardown': 'collection'}[report.when]
    if report.when == 'teardown':
        _active_case = None


def case_layer(nodeid):
    return _inventory.get(nodeid.split('[', 1)[0], {}).get('layer', 'fast')


def needs_agent(item):
    return (item.get_closest_marker('requires_agent') is not None
            or not {'sidecar', 'handshaken', 'lock_watched'}.isdisjoint(item.fixturenames))


def module_fixtures(item):
    """The module fixtures a case uses, which every case in the same worker and module shares."""
    return [item.nodeid.split('::', 1)[0] + '::' + name
            for name, definitions in item._fixtureinfo.name2fixturedefs.items() if definitions[-1].scope == 'module']


def pytest_collection_modifyitems(items, config):
    global _selection
    if path := os.environ.get(SELECTION):
        _selection = set(json.loads(Path(path).read_text()))
    selected, deselected = [], []
    layer = config.getoption('--talaria-layer')
    for item in items:
        family, bracket, case = item.nodeid.partition('[')
        entry = _inventory.get(family)
        # A skipif condition has already become a bool by collection. Its reason cannot prove
        # it is independent of the Agent, even when the current checkout makes it false.
        if case_layer(item.nodeid) != 'compatibility' and (needs_agent(item) or item.get_closest_marker('skipif')):
            raise ValueError(f'unclassified Agent case: {item.nodeid} (use requires_agent and review compatibility coverage; '
                             'check host-only skips at runtime)')
        if entry and ('[' + case if bracket else '') not in entry['cases']:
            raise ValueError(f'unreviewed process case: {item.nodeid}')
        target = selected if (layer == 'all' or layer == case_layer(item.nodeid)) and (
            _selection is None or item.nodeid in _selection) else deselected
        target.append(item)
    config.hook.pytest_deselected(items=deselected)
    items[:] = selected
    for item in items:
        item.user_properties.append(("talaria_nodeid", item.nodeid))
        item.user_properties += [("talaria_fixture", name) for name in module_fixtures(item)]


def pytest_collection_finish(session):
    _collected.extend(item.nodeid for item in session.items)
    for item in session.items:
        _layers[item.nodeid] = case_layer(item.nodeid)
        if names := module_fixtures(item):
            _fixtures[item.nodeid] = names
        if item.get_closest_marker('pm_store'):
            _pm_store.append(item.nodeid)
        if item.get_closest_marker('requires_server'):
            _requires_server.append(item.nodeid)
    if os.environ.get('TALARIA_POLICY_CHECK_ALL') == '1':
        reviewed = {family + case
                    for family, entry in _inventory.items() for case in entry['cases']}
        missing = reviewed - set(_collected)
        if missing:
            raise ValueError(f'missing reviewed coverage: {sorted(missing)}')


def pytest_runtest_logstart(nodeid):
    global _active_case, _active_phase
    _active_case, _active_phase = nodeid, 'setup'
    _started.append(nodeid)


def pytest_sessionfinish(session):
    if _violations:
        print('\n'.join(_violations), file=sys.stderr, flush=True)
        if session is not None:
            session.exitstatus = 1
    if path := os.environ.get('TALARIA_PYTEST_MANIFEST'):
        Path(path).write_text(json.dumps({'collected': _collected, 'started': _started, 'layers': _layers, 'fixtures': _fixtures,
                                           'pm_store': _pm_store, 'requires_server': _requires_server, 'launches': _launches,
                                           'violations': _violations}))


def layer_arguments(args):
    remaining, layer, release = [], 'all', None
    for arg in args:
        if arg.startswith('--layer='):
            layer = arg.split('=', 1)[1]
        elif arg.startswith('--agent-release='):
            release = arg.split('=', 1)[1]
        else:
            remaining.append(arg)
    if layer not in ('all', 'fast', 'process', 'compatibility'):
        raise ValueError('layer must be all, fast, process or compatibility')
    layers = ['fast', 'process', 'compatibility'] if layer == 'all' else [layer]
    if release and layer == 'all':
        pin = Path(__file__).resolve().parents[1] / 'agent_dependency.json'
        active = json.loads(pin.read_text())['x-talaria']['releaseTag']
        if release != active:
            layers = ['compatibility']
    return remaining, layers


def shard_argument(args):
    """``--shard=N/M`` runs the full suite's Nth of M case sets (TAL-1599); every other argument passes through."""
    remaining, shard = [], None
    for arg in args:
        if arg.startswith('--shard='):
            index, _, count = arg.split('=', 1)[1].partition('/')
            if not (index.isdecimal() and count.isdecimal() and 1 <= int(index) <= int(count)):
                raise ValueError('shard must be N/M with 1 <= N <= M')
            shard = (int(index), int(count))
        else:
            remaining.append(arg)
    return remaining, shard


def tight_cases(nodeids, weights, starts):
    """Cases that run in a shard's 2-worker phase: any case of TIGHT_SECONDS or more, and every case of a shared
    module fixture whose first case pays TIGHT_SECONDS or more (its start plus a case) or that holds a tight case, so
    worker_plan never splits one fixture across phases (TAL-3638)."""
    tight = {node for node in nodeids if weights[node] >= TIGHT_SECONDS}
    by_fixture = defaultdict(list)
    for node in nodeids:
        if node in starts:
            by_fixture[starts[node]].append(node)
    for (_, start), group in by_fixture.items():
        if any(node in tight or start + weights[node] >= TIGHT_SECONDS for node in group):
            tight.update(group)
    return tight


def shard_cases(nodeids, layers, weights, starts, index, count, workers, pinned=()):
    """Each layer's cases, dealt by recorded duration to the workers of every shard at once: every shard computes the
    same split from the same collection, committed record and worker count, so each case runs in exactly one. The
    ``pinned`` cases run in shard 1, whose workers wait for the server build. A tight case also costs the slot that
    worker_plan leaves empty beside it."""
    chosen = []
    tight = tight_cases(nodeids, weights, starts)
    scale = max(1, workers / TIGHT_WORKERS)
    weights = {node: seconds * scale if node in tight else seconds for node, seconds in weights.items()}
    starts = {node: (name, seconds * scale) if node in tight else (name, seconds) for node, (name, seconds) in starts.items()}
    for layer in dict.fromkeys(layers[node] for node in nodeids):
        cases = [node for node in nodeids if layers[node] == layer]
        first = 0 if set(pinned).isdisjoint(cases) else workers
        groups = balance(cases, weights, count * workers, starts, pinned, first)
        shards = [(0.0, sum((group for _, group in groups[:first]), []))] if first else []
        shards += deal(groups[first:], count - len(shards))
        chosen += shards[index - 1][1]
    return chosen


def worker_plan(nodeids, layers, weights, starts, count, shard):
    """Every layer's balanced (tight, estimated seconds, layer, cases) groups, longest first. They share one pool of
    ``count`` workers. In a shard, the tight cases form groups of their own that run before the others."""
    tight = tight_cases(nodeids, weights, starts) if shard else set()
    groups = []
    for layer in dict.fromkeys(layers[node] for node in nodeids):
        cases = [node for node in nodeids if layers[node] == layer]
        groups += [(True, estimate, layer, group) for estimate, group in
                   balance([node for node in cases if node in tight], weights, min(count, TIGHT_WORKERS), starts)]
        groups += [(False, estimate, layer, group) for estimate, group in
                   balance([node for node in cases if node not in tight], weights, count, starts)]
    return sorted((entry for entry in groups if entry[3]), key=lambda entry: (not entry[0], -entry[1]))


def has_room(running, count):
    """Whether another group may start: a tight group never shares the host with more than one other."""
    return len(running) < (min(count, TIGHT_WORKERS) if any(tight for tight, *_ in running) else count)


def report_argument(args):
    """Only an unfiltered full suite is parallelized; all other pytest arguments pass through serially."""
    remaining, report = [], None
    iterator = iter(args)
    for arg in iterator:
        if arg in ("--junitxml", "--junit-xml"):
            report = next(iterator)  # pytest would reject a missing value too.
        elif arg.startswith(("--junitxml=", "--junit-xml=")):
            report = arg.split("=", 1)[1]
        else:
            remaining.append(arg)
    return remaining, Path(report).resolve() if report else None


def reap_orphans(processes, *, terminate=False):
    if sys.platform != "linux":
        return
    # Only adopted children belong to this reaper. Popen must retain the exit
    # statuses of registered collection/workers, including already-dead workers.
    managed = {proc.pid for proc in processes if proc.returncode is None}
    children = Path(f"/proc/self/task/{os.getpid()}/children")
    while True:
        try:
            direct = None if terminate else set(map(int, children.read_text().split()))
        except FileNotFoundError:  # CONFIG_PROC_CHILDREN is optional.
            direct = None
        # During final cleanup, children are exiting and the proc list can omit
        # entries. Use the same fallback snapshot for that discovery too.
        if direct is None:
            direct = {pid for pid, ppid, _, _ in process_snapshot() if ppid == os.getpid()}
        adopted, reaped = direct - managed, False
        for pid in adopted:
            try:
                # The fallback snapshot includes its already-reaped ps child.
                # Confirm wait ownership before signaling any remaining child.
                waited, _ = os.waitpid(pid, os.WNOHANG)
                if terminate and not waited:
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    waited, _ = os.waitpid(pid, 0)
                reaped |= bool(waited)
            except ChildProcessError:
                pass
        if not terminate or not reaped:
            return


def wait_for(proc, processes):
    while proc.poll() is None:
        reap_orphans(processes)
        time.sleep(.02)
    reap_orphans(processes)
    return proc.returncode


def process_snapshot():
    # Readline can set native COLUMNS behind os.environ's back. Ownership paths
    # must survive that terminal width in both pytest fixtures and final cleanup.
    with harness_process_scan():
        listing = subprocess.check_output(["ps", "-ww", "-eo", "pid=,ppid=,pgid=,args="], text=True)
    return [(int(row[0]), int(row[1]), int(row[2]), row[3])
            for row in (line.split(None, 3) for line in listing.splitlines()) if len(row) == 4]


def cleanup(processes, state):
    """Reap workers and kill their process groups even when pytest exited first."""
    for proc in processes:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except PermissionError:
            # If group signaling is refused, kill the leader directly; the
            # ownership scan below still covers its group and detached children.
            proc.kill()
        except ProcessLookupError:
            pass
        proc.wait()
    try:
        reap_state(state, groups={proc.pid for proc in processes})
    finally:
        reap_orphans(processes, terminate=True)


def kill_tree(root):
    """SIGKILL ``root`` and its descendants. Each is stopped first, so none starts another child unseen."""
    tree = set()
    while True:
        rows = process_snapshot()
        fresh = {pid for pid, ppid, _, _ in rows if pid not in tree and (pid == root or ppid in tree)}
        if not fresh:
            break
        for pid in fresh:
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGSTOP)
        tree |= fresh
    # A zombie lists other args, so a process that dies stops matching. One dead from the start would match forever.
    stopped = {pid: args for pid, _, _, args in rows if pid in tree and not args.endswith('<defunct>')}
    for pid in tree:
        with contextlib.suppress(ProcessLookupError):
            os.kill(pid, signal.SIGKILL)
    deadline = time.monotonic() + EVENT_CEILING
    while left := [(pid, args) for pid, _, _, args in process_snapshot() if stopped.get(pid) == args]:
        if time.monotonic() >= deadline:
            raise RuntimeError(f"processes survived SIGKILL: {left}")
        time.sleep(.02)


def reap_state(*paths, groups=None, recorded=()):
    """Stop detached jobs and descendants, including successors born during a sweep."""
    matches = re.compile('(?:' + '|'.join(re.escape(str(path)) for path in paths) + r')(?=/|\s|$)')
    deadline = time.monotonic() + EVENT_CEILING
    while True:
        rows = process_snapshot()
        parents = {pid: ppid for pid, ppid, _, _ in rows}
        ancestors, pid = {0, 1}, os.getpid()
        while pid not in ancestors:
            ancestors.add(pid)
            pid = parents.get(pid, 0)
        # An ancestor can name the directory in its command line. Never expand
        # from it into sibling workers or other invocations.
        owned = {pid for pid, ppid, pgid, args in rows if pid not in ancestors
                 and (matches.search(args) or (groups is not None and (pgid in groups or ppid == os.getpid())))}
        while True:
            expanded = owned | {pid for pid, parent in parents.items() if parent in owned}
            if expanded == owned:
                break
            owned = expanded
        if not owned:
            return
        # Stop known service leaders first, but never trust stale PID files alone.
        for pid in sorted(owned, key=lambda pid: pid not in recorded):
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)
        # Only the first snapshot includes the runner's already-exited ps child.
        groups = None
        if time.monotonic() >= deadline:
            raise RuntimeError(f"test processes survived SIGKILL: {owned}")
        time.sleep(.02)


def merge_reports(jobs, destination, extra=None):
    merged = ET.Element("testsuites")
    durations, modules, manifests = [], defaultdict(float), []
    for job, expected in jobs:
        manifest = json.loads((job / "manifest.json").read_text())
        if manifest.get('violations'):
            raise ValueError('; '.join(manifest['violations']))
        manifests.append(manifest)
        if Counter(manifest["collected"]) != Counter(expected) or Counter(manifest["started"]) != Counter(expected):
            raise ValueError(f"incomplete or duplicate test coverage in {job}")
        report = ET.parse(job / "junit.xml").getroot()
        suites = [report] if report.tag == "testsuite" else list(report.findall("testsuite"))
        if not suites:
            raise ValueError(f"missing testsuites in {job}")
        cases = [case for suite in suites for case in suite.findall("testcase")]
        covered = [case.find("properties/property[@name='talaria_nodeid']") for case in cases]
        if any(prop is None for prop in covered) or set(prop.get("value") for prop in covered) != set(expected):
            raise ValueError(f"JUnit coverage differs from collection in {job}")
        by_node = defaultdict(list)
        for case, prop in zip(cases, covered):
            by_node[prop.get("value")].append(case)
        for records in by_node.values():
            # Pytest emits two records only for a call failure plus a teardown
            # error. Repeated successful records would inflate receipt counts.
            if len(records) > 1 and (len(records) != 2 or
                    sum(case.find("failure") is not None for case in records) != 1 or
                    sum(case.find("error") is not None for case in records) != 1):
                raise ValueError(f"duplicate JUnit testcase in {job}")
        for suite in suites:
            cases = suite.findall("testcase")
            counts = {key: sum(len(case.findall(tag)) for case in cases)
                      for key, tag in (("failures", "failure"), ("errors", "error"), ("skipped", "skipped"))}
            if any(int(suite.get(key, "-1")) != count for key, count in counts.items()):
                raise ValueError(f"JUnit counts differ from testcases in {job}")
            # Pytest 9.0 counts outcome reports, not testcases, when a setup or call failure also has a teardown
            # error, so its suite total is not evidence. The merged report counts the verified testcases.
            suite.set("tests", str(len(cases)))
            merged.append(suite)
            for case in cases:
                duration = float(case.get("time", "0"))
                nodeid = case.find("properties/property[@name='talaria_nodeid']").get("value")
                durations.append((duration, nodeid))
                modules[nodeid.split("::", 1)[0]] += duration
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_suffix(".tmp")
    coverage = {'collected': [node for manifest in manifests for node in manifest['collected']],
                'started': [node for manifest in manifests for node in manifest['started']],
                'layers': {node: layer for manifest in manifests for node, layer in manifest.get('layers', {}).items()},
                'launches': [launch for manifest in manifests for launch in manifest.get('launches', [])], **(extra or {})}
    coverage_path = Path(str(destination) + '.coverage.json')
    coverage_temporary = coverage_path.with_suffix('.tmp')
    coverage_temporary.write_text(json.dumps(coverage))
    coverage_temporary.replace(coverage_path)
    ET.ElementTree(merged).write(temporary, encoding="utf-8", xml_declaration=True)
    temporary.replace(destination)
    for label, entries in (("Slow tests", durations), ("Slow modules", [(seconds, name) for name, seconds in modules.items()])):
        print(label + ":", flush=True)
        for seconds, name in sorted(entries, reverse=True)[:10]:
            print(f"  {seconds:.3f}s {name}", flush=True)
    return any(case.find(tag) is not None for case in merged.iter("testcase") for tag in ("failure", "error"))


def run(args):
    remaining, report = report_argument(args)
    if report:
        report.unlink(missing_ok=True)  # A stale report must never prove this run passed.
        Path(str(report) + '.coverage.json').unlink(missing_ok=True)
    remaining, shard = shard_argument(remaining)
    remaining, layers = layer_arguments(remaining)
    if shard and remaining:
        raise ValueError('--shard runs the full suite and takes no other selection')
    count = worker_count(os.environ.get(WORKERS, str(SHARD_WORKERS) if shard else None))
    selected = 1 if remaining else count
    print(f"Sidecar pytest: workers={selected}, host budget={os.environ.get('TALARIA_SIDECAR_TOTAL_WORKERS', count)}", flush=True)
    diagnostics = Path(str(report) + ".workers") if report else Path(__file__).resolve().parents[2] / ".codex-tmp/sidecar-pytest"
    diagnostics.mkdir(parents=True, exist_ok=True)
    # A unique invocation directory also prevents reusing evidence on retries.
    output = Path(tempfile.mkdtemp(prefix="run-", dir=diagnostics))
    processes, streams, pm_store = [], [], None
    with temporary_directory("talaria-pytest-state-") as directory:
        state = Path(directory)

        def launch(name, arguments, layer=None, complete=False, cases=None):
            job, home = output / name, state / name
            job.mkdir()
            for child in ("home", "tmp"):
                (home / child).mkdir(parents=True)
            env = {**os.environ, "HOME": str(home / "home"), "TMPDIR": str(home / "tmp"),
                   "PYTHONPATH": str(Path(__file__).parent) + os.pathsep + os.environ.get("PYTHONPATH", ""),
                   "TALARIA_PYTEST_MANIFEST": str(job / "manifest.json")}
            env.pop("GITHUB_ACTIONS", None)  # Only the runner owns the hosted job's cleanup policy.
            if layer in ('fast', 'process'):
                env.pop('TALARIA_WEB_AGENT_DIR', None)
                env.pop('TALARIA_WEB_PYTHON', None)
            env['TALARIA_TEST_LAYER'] = layer or 'collection'
            env.pop(PM_STORE, None)
            if pm_store is not None:
                env[PM_STORE] = str(pm_store)
            env['TALARIA_POLICY_CHECK_ALL'] = '1' if complete else '0'
            env.pop(SELECTION, None)
            if cases is not None:
                (home / 'selection.json').write_text(json.dumps(cases))
                env[SELECTION] = str(home / 'selection.json')
            log = (job / "output.log").open("w")
            streams.append(log)
            proc = subprocess.Popen([sys.executable, "-m", "pytest", "-p", "suite_runner", "-q",
                                     f"--basetemp={home / 'pytest'}", *arguments], env=env,
                                    stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            processes.append(proc)
            return job, proc

        try:
            agent = os.environ.get('TALARIA_WEB_PYTHON') and os.environ.get('TALARIA_WEB_AGENT_DIR')
            warming = warm_agent(state) if shard and agent and 'compatibility' in layers else None
            if warming:
                processes.append(warming)
            job, collection = launch("collection", [*remaining, "--collect-only"], complete=not remaining)
            if wait_for(collection, processes):
                raise ValueError("pytest collection failed")
            collected = json.loads((job / "manifest.json").read_text())
            nodeids = collected['collected']
            if not nodeids or len(nodeids) != len(set(nodeids)):
                raise ValueError("empty or duplicate pytest collection")
            # The run log prints the collection and each shard receipt lists its cases; the CI runner takes minutes per
            # 256 KiB line (TAL-1776), so a parametrized value that becomes the case ID needs an explicit short id.
            oversized = [node for node in nodeids if len(node) > MAX_CASE_ID]
            if oversized:
                raise ValueError(f"pytest case IDs over {MAX_CASE_ID} characters: {oversized[0][:MAX_CASE_ID]}")
            expected = [node for node in nodeids if collected['layers'][node] in layers]
            if not expected:
                raise ValueError('empty selected layer coverage')
            if any(arg in ('--collect-only', '--collectonly', '--co') for arg in remaining):
                print('\n'.join(expected), flush=True)
                return 0
            recorded = json.loads(DURATIONS.read_text()) if DURATIONS.exists() else {}
            weights = case_weights(expected, collected['layers'], recorded)
            starts = fixture_starts(expected, collected['fixtures'], recorded)
            suite = None
            if shard:
                suite = {'shard': f'{shard[0]}/{shard[1]}', 'suite': expected}
                expected = shard_cases(expected, collected['layers'], weights, starts, *shard, selected,
                                       collected['requires_server'])
                if not expected:
                    raise ValueError(f'shard {shard[0]}/{shard[1]} selected no cases')
            if set(expected) & set(collected['pm_store']) and os.environ.get('TALARIA_WEB_PYTHON'):
                pm_store = warm_pm_store(state)
                print(f"Seeded the shared PM store: {pm_store}", flush=True)
            print(f"Collected {len(nodeids)} cases; selected {len(expected)} in {layers}"
                  f"{f' for shard {shard[0]}/{shard[1]}' if shard else ''}; diagnostics: {output}", flush=True)
            pending = worker_plan(expected, collected['layers'], weights, starts, selected, shard)
            if warming:  # A failed import shows in the cases that need the Agent.
                wait_for(warming, processes)
            jobs, running, failed = [], [], False
            while pending or running:
                while pending and has_room(running, selected):
                    tight, estimate, layer, group = pending.pop(0)
                    name = f'worker-{len(jobs) + 1}'
                    selection = remaining if remaining else list(dict.fromkeys(node.split('::', 1)[0] for node in group))
                    job, proc = launch(name, [f"--junitxml={output / name / 'junit.xml'}",
                                              f'--talaria-layer={layer}', *selection], layer, cases=group)
                    jobs.append((job, group, proc))
                    running.append((tight, job, proc, layer, group, estimate, time.monotonic()))
                for entry in [entry for entry in running if entry[2].poll() is not None]:
                    running.remove(entry)
                    _, job, proc, layer, group, estimate, started = entry
                    print(f'{job.name} ({layer}): exit={proc.returncode}, cases={len(group)}, '
                          f'estimated={estimate:.1f}s, actual={time.monotonic() - started:.1f}s', flush=True)
                    failed |= proc.returncode != 0
                reap_orphans(processes)
                time.sleep(.02)
            if Counter(node for _, group, _ in jobs for node in group) != Counter(expected):
                raise ValueError('missing or duplicate selected layer coverage')
            report_failed = merge_reports([(job, group) for job, group, _ in jobs], report or output / "junit.xml", suite)
            return int(failed or report_failed)
        finally:
            for sig in (signal.SIGINT, signal.SIGTERM):
                signal.signal(sig, signal.SIG_IGN)
            try:
                cleanup(processes, state)
            finally:
                # Release checkouts may be disposable. Keep logs in the run
                # output too, including cancellation and partial startup.
                for stream in streams:
                    stream.close()
                    path = Path(stream.name)
                    print(f"=== {path.parent.name}/output.log ===\n{path.read_text()}", flush=True)
                print(f"Worker diagnostics retained: {output}", flush=True)


def main():
    if sys.argv[1:] == ['--reap-state']:
        state = Path(os.environ['TMPDIR'])
        if not state.is_absolute() or not state.name.startswith('talaria-sidecar-tests.'):
            raise ValueError('expected a disposable sidecar test directory')
        reap_state(state)
        return 0
    if sys.argv[1:2] == ['--record-durations'] and len(sys.argv) == 3:
        record_durations(sys.argv[2])
        return 0
    if sys.argv[1:2] == ['--requires-agent']:
        print(str('compatibility' in layer_arguments(shard_argument(sys.argv[2:])[0])[1]).lower())
        return 0
    if sys.platform == "linux":
        import ctypes
        if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0):  # PR_SET_CHILD_SUBREAPER
            raise OSError("could not enable pytest child reaping")

    def interrupt(signum, frame):
        # Not an OSError: Popen.poll() swallows those around waitpid, dropping the signal.
        raise KeyboardInterrupt(f"sidecar suite interrupted by signal {signum}")

    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, interrupt)
    try:
        return run(sys.argv[1:])
    except (Exception, KeyboardInterrupt) as error:
        print(f"Sidecar suite failed: {error}", file=sys.stderr, flush=True)
        traceback.print_exc()
        return 1


if __name__ == "__main__":
    sys.exit(main())
