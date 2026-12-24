"""Resolved identities must agree across listing, inspection and config toggles."""

import contextlib
import json
import subprocess
import sys
import types

import pytest

from conftest import AGENT_DIR, AGENT_PYTHON, fake_module, isolated_env, requires_agent, load_schema, validate
from talaria_sidecar.errors import InvalidParams
from talaria_sidecar.methods import skills


@pytest.fixture
def skill_helpers(monkeypatch):
    fake_module(monkeypatch, "agent.skill_utils", get_disabled_skill_names=lambda platform: set(), is_disabled_entry=lambda entry, disabled: False)
    fake_module(monkeypatch, "tools.skill_usage", is_locked=lambda name: False, locked_skill_names=lambda: [])
    return fake_module(monkeypatch, "tools.skills_tool", _skill_catalog=lambda **kwargs: [])


@pytest.mark.parametrize("spelling", ["public", "private", "both"])
def test_skill_listing_helper_spellings(tmp_path, skill_helpers, spelling):
    rows = [("zebra", None), ("beta", "z"), ("alpha", None)]
    skill_helpers._skill_catalog = lambda **kwargs: [
        {"load_name": name, "name": name, "category": category, "status": "unique", "tier": 0, "path": tmp_path / name / "SKILL.md"}
        for name, category in rows
    ]
    sort = lambda items: sorted(items, key=lambda item: item["name"], reverse=True)
    if spelling in ("public", "both"):
        skill_helpers.sort_skills = sort
    if spelling in ("private", "both"):
        skill_helpers._sort_skills = sort if spelling == "private" else lambda _: pytest.fail("public helper must win")
    result = skills.list_skills(tmp_path)
    assert [row["name"] for row in result["skills"]] == ["zebra", "beta", "alpha"]
    assert result["count"] == 3
    assert result["categories"] == ["z"]
    assert [row["name"] for row in skills.list_skills(tmp_path, "z")["skills"]] == ["beta"]


@pytest.mark.parametrize("spelling", ["public", "private", "both", "mixed"])
def test_canonical_skill_lookup_helper_spellings(tmp_path, skill_helpers, spelling):
    folder = tmp_path / "canonical"
    roots = [tmp_path]
    seen = []

    def locate(name, local_name, search_roots):
        seen.append((name, local_name, search_roots))
        if name == "ambiguous":
            return json.dumps({"error": "Ambiguous skill name", "matches": ["a/one", "b/two"]}), None, None
        if name == "absent":
            return json.dumps({"error": "not found"}), None, None
        return None, folder, folder / "SKILL.md"

    helpers = {"locate_skill": locate, "skill_lookup_path_error": lambda name: "unsafe path" if ".." in name else None,
               "skill_search_dirs": lambda: (roots, [])}
    for index, (name, helper) in enumerate(helpers.items()):
        public = spelling != "private" and (spelling != "mixed" or index == 0)
        setattr(skill_helpers, name if public else "_" + name, helper)
        if spelling == "both":
            setattr(skill_helpers, "_" + name, lambda *args: pytest.fail("public helper must win"))
    assert skills.find_skill("pack:one") == (folder, folder / "SKILL.md")
    assert seen == [("pack:one", "pack/one", roots)]
    with pytest.raises(InvalidParams, match="Ambiguous skill name"):
        skills.find_skill("ambiguous")
    with pytest.raises(InvalidParams, match="unsafe path"):
        skills.find_skill("../outside")
    assert skills.find_skill("absent") == (None, None)


@requires_agent
def test_resolved_skill_catalog(hermes_home):
    code = r'''
from agent import skill_utils
from tools import skills_tool
from talaria_sidecar.methods.skills import list_skills, view_skill
from talaria_sidecar.home import scoped_home
from hermes_constants import get_hermes_home

home = get_hermes_home()
def skill(root, path, description):
    folder = root / path
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "SKILL.md").write_text(f"---\nname: dup-demo\ndescription: {description}\n---\n{description}\n")

skill(home / "skills", "a/one", "first copy")
skill(home / "skills", "b/two", "second copy")
with scoped_home(home):
    rows = list_skills(home)["skills"]
    assert [r["name"] for r in rows] == ["a/one", "b/two"], rows
    assert all(r["load_name"] == r["name"] and r["status"] == "ambiguous" for r in rows)
    assert all(r["tier"] == skill_utils.TIER_LOCAL for r in rows)
    assert "first copy" in view_skill(home, "a/one")["content"]
    assert "second copy" in view_skill(home, "b/two")["content"]
    assert view_skill(home, "dup-demo")["success"] is False
    (home / "config.yaml").write_text("skills:\n  disabled: [a/one]\n  platform_disabled:\n    webui: []\n")
    rows = list_skills(home)["skills"]
    assert {r["name"]: r["disabled"] for r in rows} == {"a/one": True, "b/two": False}, rows
    # Disabled skills remain inspectable in the management page.
    assert view_skill(home, "a/one")["success"] is True

    external = home / "external"
    skill(external, "third", "external copy")
    (home / "skills/b/two/SKILL.md").unlink()
    (home / "config.yaml").write_text(f"skills:\n  external_dirs: [{external}]\n")
    skills_tool.clear_skills_cache()
    rows = list_skills(home)["skills"]
    assert len(rows) == 1 and rows[0]["name"] == "dup-demo", rows
    assert rows[0]["status"] == "unique" and rows[0]["description"] == "first copy", rows
    assert "first copy" in view_skill(home, "dup-demo")["content"]
    assert view_skill(home, "dup-demo")["editable"] is True

    project = home / "project"
    (project / ".git").mkdir(parents=True)
    skill(project / ".agents/skills", "project-copy", "project copy")
    (home / "config.yaml").write_text(f"skills:\n  trusted_project_dirs: [{project}]\n")
    from agent.runtime_cwd import set_session_cwd, reset_session_cwd
    token = set_session_cwd(str(project))
    try:
        skills_tool.clear_skills_cache()
        rows = list_skills(home)["skills"]
        assert len(rows) == 1 and rows[0]["tier"] == skill_utils.TIER_PROJECT, rows
        detail = view_skill(home, "dup-demo")
        assert "project copy" in detail["content"]
        assert detail["editable"] is False, detail
    finally:
        reset_session_cwd(token)
print("catalog-ok")
'''
    result = subprocess.run(
        [AGENT_PYTHON, "-c", code], cwd=AGENT_DIR,
        env=isolated_env(hermes_home), text=True, capture_output=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "catalog-ok" in result.stdout


@requires_agent
def test_skill_catalog_rpc_identity_and_profile_isolation(sidecar, hermes_home):
    for home, paths in [(hermes_home, ["a/one", "b/two"]), (hermes_home / "profiles/other", ["only"])]:
        for path in paths:
            folder = home / "skills" / path
            folder.mkdir(parents=True)
            (folder / "SKILL.md").write_text(f"---\nname: dup-demo\ndescription: {path}\n---\n{path}\n")
    params = {"profile_home": str(hermes_home)}
    rows = sidecar.result("skills.list", params)
    assert validate(rows, load_schema("skills.list")) == []
    found = sidecar.result("skills.find", {**params, "name": "one"})
    assert validate(found, load_schema("skills.find")) == []
    assert found["load_name"] == "a/one"
    assert sorted(found["sibling_load_names"]) == ["a/one", "b/two"]
    ambiguous, _ = sidecar.call("skills.find", {**params, "name": "dup-demo"})
    assert "Ambiguous skill name" in ambiguous["error"]["message"]
    other = sidecar.result("skills.list", {"profile_home": str(hermes_home / "profiles/other")})
    assert [r["name"] for r in other["skills"]] == ["dup-demo"]
    assert [r["name"] for r in sidecar.result("skills.list", params)["skills"]] == ["a/one", "b/two"]
    for invalid in ("../outside", "/etc/passwd", "a:../../outside"):
        reply, _ = sidecar.call("skills.find", {**params, "name": invalid})
        assert "error" in reply


@requires_agent
def test_skill_lock_rpc_round_trip(sidecar, hermes_home):
    folder = hermes_home / "skills" / "tools" / "lock-dir"
    folder.mkdir(parents=True)
    (folder / "SKILL.md").write_text("---\nname: lock-display\ndescription: mine\n---\nmine\n")
    params = {"profile_home": str(hermes_home)}
    usage_file = hermes_home / "skills" / ".usage.json"

    def set_locked(name, locked):
        result = sidecar.result("skills.set_locked", {**params, "name": name, "locked": locked})
        assert validate(result, load_schema("skills.set_locked")) == []
        return result["status"]

    def listed():
        rows = sidecar.result("skills.list", params)
        assert validate(rows, load_schema("skills.list")) == []
        return next(row["locked"] for row in rows["skills"] if row["name"] == "lock-display")

    assert listed() is False
    assert set_locked("lock-display", True) == "ok"
    # Keyed by directory, the name the Agent's write guards resolve; rows carry the declared name.
    usage = json.loads(usage_file.read_text())
    assert usage["lock-dir"]["locked"] is True
    assert "lock-display" not in usage
    assert listed() is True
    assert set_locked("lock-display", False) == "ok"
    assert json.loads(usage_file.read_text())["lock-dir"]["locked"] is False
    assert listed() is False

    assert set_locked("does-not-exist", True) == "not_found"
    assert "does-not-exist" not in json.loads(usage_file.read_text())

    # An unreadable record cannot say a skill is unlocked, and a write must not replace it.
    usage_file.write_text("{corrupt")
    assert listed() is None
    assert set_locked("lock-display", True) == "unreadable"
    assert usage_file.read_text() == "{corrupt"


@requires_agent
def test_profile_skill_count_uses_the_skill_lists_disabled_rule(sidecar, hermes_home):
    """TAL-3266: a profile row counts a skill enabled exactly when its Skills page row is (global ∪ webui list)."""
    home = hermes_home / "profiles" / "other"
    for name in ("alpha", "beta", "gamma"):
        folder = home / "skills" / name
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_text(f"---\nname: {name}\ndescription: {name}\n---\n{name}\n")
    params = {"profile_home": str(home)}
    for platform_disabled, enabled in (('{webui: [beta]}', ["gamma"]), ("[beta]", ["beta", "gamma"])):
        (home / "config.yaml").write_text(f"skills:\n  disabled: [alpha]\n  platform_disabled: {platform_disabled}\n")
        sidecar.result("profiles.skills_stats_invalidate", params)  # the server's config write
        listed, _ = sidecar.call("skills.list", params)
        stats, _ = sidecar.call("profiles.skills_stats", params)
        if "error" in listed:  # Agents before v1.0.7 refuse a non-mapping platform list, in both views
            assert platform_disabled == "[beta]" and "has no attribute 'get'" in listed["error"]["message"], listed
            assert stats["error"]["message"] == listed["error"]["message"]
            continue
        assert [row["name"] for row in listed["result"]["skills"] if not row["disabled"]] == enabled
        assert stats["result"] == {"enabled": len(enabled), "total": 3}


GUIDE = {"name": "gateway:demo", "description": "Demo guide", "category": "gateway"}


@pytest.fixture
def gateway(monkeypatch, tmp_path, skill_helpers):
    """One local skill beside one stubbed connector-gateway guide; no network and no account (TAL-3253)."""
    skill_helpers._skill_catalog = lambda **kwargs: [
        {"load_name": "local-one", "name": "local-one", "category": None, "status": "unique", "tier": 0, "path": tmp_path / "local-one" / "SKILL.md"}]
    skill_helpers.sort_skills = lambda rows: sorted(rows, key=lambda row: row["name"])
    skill_helpers.skill_lookup_path_error = lambda name: None
    skill_helpers.skill_search_dirs = lambda: ([tmp_path], [])
    skill_helpers.locate_skill = lambda name, local_name, roots: (json.dumps({"error": "not found"}), None, None)

    def resolve(name, file_path=None):
        if name != GUIDE["name"]:
            return None
        if file_path == "references/missing.md":
            return json.dumps({"success": False, "error": f"File '{file_path}' not found in skill '{name}'.", "available_files": {"references": ["references/setup.md"]}})
        if file_path:
            return json.dumps({"success": True, "name": name, "version": "3", "file": file_path, "content": "# Setup", "file_type": ".md"})
        return json.dumps({"success": True, "name": name, "description": "Demo guide", "version": "3", "content": "# Demo",
                           "linked_files": {"references": ["references/setup.md"]}, "usage_hint": None, "readiness_status": "available"})

    return fake_module(monkeypatch, "tools.gateway_skills", list_gateway_skills=lambda: [dict(GUIDE)], resolve_gateway_skill_view=resolve)


def test_gateway_guides_list_as_managed_rows(tmp_path, gateway):
    result = skills.list_skills(tmp_path)
    assert validate(result, load_schema("skills.list")) == []
    assert [row["name"] for row in result["skills"]] == ["gateway:demo", "local-one"]
    assert [(row["source"], row["toggleable"]) for row in result["skills"]] == [("gateway", False), ("local", True)]
    # A client that predates `toggleable` shows a switch for every row carrying `disabled`, so a guide carries none.
    assert ["disabled" in row for row in result["skills"]] == [False, True]
    assert result["categories"] == ["gateway"]


@pytest.mark.parametrize("module", ["raises", "absent"])
def test_unavailable_gateway_lists_only_local_rows(monkeypatch, tmp_path, gateway, module):
    if module == "raises":
        gateway.list_gateway_skills = lambda: (_ for _ in ()).throw(RuntimeError("gateway unreachable"))
    else:
        monkeypatch.delattr(sys.modules["tools"], "gateway_skills")
        monkeypatch.setitem(sys.modules, "tools.gateway_skills", None)
    assert [row["name"] for row in skills.list_skills(tmp_path)["skills"]] == ["local-one"]


@pytest.mark.parametrize(("file_path", "expected"), [
    (None, {"name": "gateway:demo", "description": "Demo guide", "content": "# Demo", "path": "gateway:demo", "linked_files": {"references": ["references/setup.md"]}}),
    ("references/setup.md", {"name": "gateway:demo", "content": "# Setup", "path": "references/setup.md", "linked_files": {}}),
])
def test_gateway_guide_view_is_read_only(tmp_path, gateway, file_path, expected):
    result = skills.view_skill(tmp_path, "gateway:demo", **({"file_path": file_path} if file_path else {}))
    assert validate(result, load_schema("skills.view")) == []
    assert result["success"] is True and result["editable"] is False
    assert {key: result[key] for key in expected} == expected


def test_gateway_guide_file_refusal_keeps_the_agent_error(tmp_path, gateway):
    result = skills.view_skill(tmp_path, "gateway:demo", file_path="references/missing.md")
    assert validate(result, load_schema("skills.view")) == []
    assert result == {"success": False, "managed": True, "error": "File 'references/missing.md' not found in skill 'gateway:demo'."}


@pytest.fixture
def revoked(monkeypatch, tmp_path, skill_helpers):
    """Agent v1.1.0's catalog and lookup over a live ``demo``, a revoked copy declaring the same name and a revoked ``kit``
    (TAL-3323). Yields the profile home and the skills RPC methods."""
    root = tmp_path / "skills"
    notices = {"kits/demo": "Revoked skill 'demo' will not load: listed.", "kits/kit": "Revoked skill 'kit' will not load: listed."}

    def entry(path, status, **fields):
        name = path.rpartition("/")[2]
        (root / path).mkdir(parents=True)
        (root / path / "SKILL.md").write_text(f"---\nname: {name}\n---\n{path}\n")
        return {"load_name": name, "name": name, "category": None, "tier": 1, "root": root, "relative_path": path,
                "path": root / path / "SKILL.md", "status": status, "revoked": notices.get(path, ""), **fields}

    entries = [entry("kits/demo", "revoked"), entry("kits/kit", "revoked"), entry("live/demo", "unique")]

    def locate(name, local_name, roots):
        hits = [e for e in entries if name in (e["name"], e["relative_path"])]
        live = [e for e in hits if not e["revoked"]]
        if live:
            return None, live[0]["path"].parent, live[0]["path"]
        return json.dumps({"success": False, "error": hits[0]["revoked"], "revoked": True} if hits else {"error": "not found"}), None, None

    skill_helpers._skill_catalog = lambda **kwargs: [dict(e) for e in entries]
    skill_helpers.sort_skills = lambda rows: sorted(rows, key=lambda row: row["name"])
    skill_helpers.locate_skill = locate
    skill_helpers.skill_lookup_path_error = lambda name: None
    skill_helpers.skill_search_dirs = lambda: ([root], [])
    monkeypatch.setattr(skills, "scoped_home", lambda home, **_: contextlib.nullcontext(home))
    methods = {}
    registry = types.SimpleNamespace(method=lambda name, **_: lambda fn: methods.setdefault(name, fn))
    skills.register(registry)

    def call(method, **params):
        result = methods[method](types.SimpleNamespace(check_cancelled=lambda: None), {"profile_home": str(tmp_path), **params})
        assert validate(result, load_schema(method)) == []
        return result

    return types.SimpleNamespace(home=tmp_path, root=root, notices=notices, entries=entries, call=call)


def test_revoked_skill_lists_with_its_notice_and_no_controls(revoked):
    rows = {row["name"]: row for row in revoked.call("skills.list")["skills"]}
    assert rows["kit"] == {"name": "kit", "load_name": "kit", "declared_name": "kit", "status": "revoked", "tier": 1, "description": "", "category": None,
                           "locked": None, "source": "local", "toggleable": False, "editable": False, "revoked_notice": revoked.notices["kits/kit"]}
    assert rows["demo"]["status"] == "unique" and rows["demo"]["toggleable"] is True and "revoked_notice" not in rows["demo"]


def test_revoked_copy_never_shares_a_live_skills_name(revoked):
    """The Agent gives both copies the name ``demo``; a delete of the revoked row must not reach the live skill."""
    names = {row["name"]: row["status"] for row in revoked.call("skills.list")["skills"]}
    assert names == {"demo": "unique", "kit": "revoked", "kits/demo": "revoked"}
    live, copy = (revoked.call("skills.find", name=name) for name in ("demo", "kits/demo"))
    assert live["skill_dir"] == str(revoked.root / "live/demo") and "revoked" not in live
    assert copy["skill_dir"] == str(revoked.root / "kits/demo") and copy["revoked"] is True


def test_revoked_copy_whose_name_and_path_are_taken_stays_addressable(revoked, tmp_path):
    shared = tmp_path / "shared"
    revoked.entries.append({**revoked.entries[2], "root": shared, "relative_path": "kits/demo", "path": shared / "kits/demo/SKILL.md", "status": "shadowed", "load_name": None})
    assert [row["name"] for row in revoked.call("skills.list")["skills"] if row["status"] == "revoked"] == ["kit", "kits/demo (revoked 1)"]
    found = revoked.call("skills.find", name="kits/demo (revoked 1)")
    assert (found["skill_dir"], found["revoked"]) == (str(revoked.root / "kits/demo"), True)


def test_revoked_skill_is_neither_shown_nor_locked(revoked):
    assert revoked.call("skills.view", name="kit") == {"success": False, "error": revoked.notices["kits/kit"], "revoked_notice": revoked.notices["kits/kit"], "editable": False, "deletable": True}
    assert revoked.call("skills.set_locked", name="kit", locked=True) == {"status": "revoked"}


def test_revoked_skill_outside_the_profile_is_not_deletable(revoked, tmp_path):
    revoked.entries[1].update(root=tmp_path / "shared", path=tmp_path / "shared/kits/kit/SKILL.md")
    assert revoked.call("skills.view", name="kit")["deletable"] is False


def test_skill_refused_by_its_file_hash_resolves_for_deletion(revoked):
    """The Agent's listing skips the hash check, so a hand copy lists as an ordinary row that its lookup then refuses."""
    revoked.entries[1].update(status="unique")
    found = revoked.call("skills.find", name="kit")
    assert (found["skill_dir"], found["revoked"]) == (str(revoked.root / "kits/kit"), True)


def test_revoked_copy_is_no_sibling_of_a_live_skill(revoked):
    """Enabling a live copy writes its siblings' names to the disabled list; a revoked one's would keep the live copy off."""
    assert revoked.call("skills.find", name="demo")["sibling_load_names"] == ["demo"]
    revoked.entries[2].update(load_name="live/demo", status="ambiguous")
    assert revoked.call("skills.find", name="live/demo")["sibling_load_names"] == ["live/demo"]
