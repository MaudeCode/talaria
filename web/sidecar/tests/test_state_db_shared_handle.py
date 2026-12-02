"""TAL-1191: ``state_db.*`` writes reuse the Agent's shared store handle for the profile home instead of a full writer
open (schema pass, WAL setup) and close-time checkpoint per RPC; a replaced ``state.db`` takes the next write. TAL-2591:
the same on the v0.23.3 storage interface, each profile home on its own store, every handle given back at shutdown.
Pinned Agent, in its own interpreter."""

from __future__ import annotations

import json
import subprocess
import textwrap

from conftest import AGENT_DIR, AGENT_PYTHON, SIDECAR_ROOT, isolated_env, requires_agent

pytestmark = requires_agent

_SCRIPT = textwrap.dedent("""
    import json, os, shutil, sqlite3
    from pathlib import Path
    import persistence_assembly as store
    from talaria_sidecar.methods import state_db

    home = Path(os.environ["HERMES_HOME"])
    other = home / "profiles" / "other"
    other.mkdir(parents=True)
    db_path = home / "state.db"
    # Count backend assemblies; the store's writes are its own.
    opens = []
    for path in (home, other):
        store.open_persistence(store.profile_scope(home=path), eager=True).close()
    assemble = store._assemble
    store._assemble = lambda *args, **kwargs: opens.append(1) or assemble(*args, **kwargs)
    live = lambda: sorted(store._shared)
    usage = dict(input_tokens=3, output_tokens=4, model="stub", title="Shared")
    result = {"ok": [state_db.sync_session_usage(home, "webui-1", **usage), state_db.sync_session_usage(home, "webui-1", **usage)]}
    result["opens_warm"] = len(opens)
    result["ok"].append(state_db.sync_session_usage(home, "webui-1", **{**usage, "input_tokens": 5}))
    # Another profile's home is another store: its rows never reach this one.
    result["ok"].append(state_db.sync_session_start(other, "webui-other"))
    # An out-of-band replace (snapshot restore): a new inode under the same path.
    with sqlite3.connect(db_path) as conn:
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    shutil.copy(db_path, home / "restored.db")
    os.replace(home / "restored.db", db_path)
    result["ok"].append(state_db.sync_session_usage(home, "webui-1", **{**usage, "input_tokens": 7, "title": "Restored"}))
    result["opens_replaced"] = len(opens)
    result["live_before_release"] = len(live())
    state_db.release_all()
    result["live_after_release"] = len(live())
    for name, path in (("rows", db_path), ("other_rows", other / "state.db")):
        with sqlite3.connect(path) as conn:
            result[name] = [list(row) for row in conn.execute("SELECT id, input_tokens, title FROM sessions ORDER BY id")]
    print(json.dumps(result))
""")


def test_sync_usage_reuses_one_handle_until_the_file_is_replaced(hermes_home) -> None:
    out = subprocess.run([AGENT_PYTHON, "-c", _SCRIPT], env=isolated_env(hermes_home, PYTHONPATH=f"{SIDECAR_ROOT}:{AGENT_DIR}"),
                         capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr[-2000:]
    result = json.loads(out.stdout.strip().splitlines()[-1])
    assert result["ok"] == [True] * 5
    # The replaced file took the last write; the other profile kept only its own row.
    assert result["rows"] == [["webui-1", 7, "Restored"]]
    assert result["other_rows"] == [["webui-other", 0, None]]
    # One backend per profile home, kept across the replace (the Agent rebinds its file), all given back at shutdown.
    assert (result["opens_warm"], result["opens_replaced"]) == (1, 2)
    assert (result["live_before_release"], result["live_after_release"]) == (2, 0)
