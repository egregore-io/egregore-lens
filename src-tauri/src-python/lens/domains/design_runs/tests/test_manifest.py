"""T-1561 1.2: the design run manifest refuses what C47 R says it must refuse."""

import copy
import json
import os
from pathlib import Path

import pytest

from lens.domains.design_runs import fixtures
from lens.domains.design_runs import manifest as runs


@pytest.fixture(scope="module")
def six(tmp_path_factory):
    root = tmp_path_factory.mktemp("six") / "nexus-mockups"
    fixtures.publish_fixture(root)
    return root


def test_six_screen_fixture_is_valid(six):
    m = runs.read(six)
    assert m["generation"] == 2
    assert [r["label"] for r in m["revisions"]] == ["A1", "B1", "C1", "C2", "C3"]
    assert {r["id"]: r["parent"] for r in m["revisions"]} == {"a1": None, "b1": None, "c1": None, "c2": "c1", "c3": "c2"}
    c3 = next(r for r in m["revisions"] if r["id"] == "c3")
    # Six screens, Accounts in two states, both viewports.
    assert len(c3["boards"]) == 14
    assert {b["state"] for b in c3["boards"] if b["screen"] == "manager"} == {"default", "empty"}
    assert m["default"] == {"revision": "c3", "screen": "agents", "state": "default", "viewport": "desktop"}


def test_97_screen_fixture_is_valid(tmp_path):
    fixtures.publish_fixture(tmp_path / "big", screens=97)
    m = runs.read(tmp_path / "big")
    assert len(m["screens"]) == 97
    assert all(len(r["boards"]) == 194 for r in m["revisions"])


def test_legacy_folder_is_not_a_run(tmp_path):
    fixtures.legacy_folder(tmp_path / "old-mockups")
    with pytest.raises(runs.RunError) as error:
        runs.read(tmp_path / "old-mockups")
    assert error.value.code == "not_a_run"
    assert not (tmp_path / "old-mockups" / runs.MANIFEST).exists()


def _broken(six, mutate):
    m = copy.deepcopy(runs.read(six))
    mutate(m)
    with pytest.raises(runs.RunError) as error:
        runs.validate(m, six)
    return error.value.code


def _rev(m, rid):
    return next(r for r in m["revisions"] if r["id"] == rid)


def test_cycle_is_refused(six):
    assert _broken(six, lambda m: _rev(m, "c1").__setitem__("parent", "c3")) == "cycle"


def test_duplicate_ids_are_refused(six):
    assert _broken(six, lambda m: m["revisions"].append(copy.deepcopy(_rev(m, "a1")))) == "duplicate_id"
    assert _broken(six, lambda m: m["screens"].append(copy.deepcopy(m["screens"][0]))) == "duplicate_id"
    assert _broken(six, lambda m: _rev(m, "c3").__setitem__("label", "C2")) == "duplicate_id"


def test_unknown_parent_and_missing_default_are_refused(six):
    assert _broken(six, lambda m: _rev(m, "c2").__setitem__("parent", "zz")) == "unknown_parent"
    assert _broken(six, lambda m: m.__setitem__("default", {"revision": "zz"})) == "missing_default"
    assert _broken(six, lambda m: m["default"].__setitem__("screen", "nowhere")) == "missing_default"


def test_unsafe_paths_are_refused(six):
    for bad in ("../outside.html", "/etc/passwd", "revisions/c3/../../x.html", "revisions/c3/.hidden.html",
                "revisions\\c3\\home.html"):
        def mutate(m, bad=bad):
            rev = _rev(m, "c3")
            rev["files"][bad] = "sha256:" + "0" * 64
            rev["boards"][0]["entry"] = bad
        assert _broken(six, mutate) == "unsafe_path", bad


def test_symlink_out_of_the_run_is_refused(six, tmp_path):
    m = copy.deepcopy(runs.read(six))
    outside = tmp_path / "secret.html"
    outside.write_text("secret")
    link = six / "revisions" / "c3" / "leak.html"
    os.symlink(outside, link)
    try:
        _rev(m, "c3")["files"]["revisions/c3/leak.html"] = runs.sha256_file(outside)
        with pytest.raises(runs.RunError) as error:
            runs.validate(m, six)
        assert error.value.code == "unsafe_path"
    finally:
        link.unlink()


def test_changed_hash_and_unsupported_version_are_refused(six):
    assert _broken(six, lambda m: _rev(m, "a1")["files"].__setitem__("revisions/a1/home.html", "sha256:" + "1" * 64)) == "changed_hash"
    assert _broken(six, lambda m: m.__setitem__("version", 2)) == "unsupported_version"
    assert _broken(six, lambda m: m.__setitem__("schema", "something-else")) == "unsupported_format"
    assert _broken(six, lambda m: _rev(m, "a1")["boards"][0].__setitem__("entry", "revisions/a1/fonts.css")) == "unsupported_format"


def test_stale_generation_is_a_conflict(six, tmp_path):
    root = tmp_path / "run"
    fixtures.publish_fixture(root)
    with pytest.raises(runs.RunConflict) as error:
        runs.publish(root, {"expectedGeneration": 1, "title": "Renamed"})
    assert error.value.code == "stale_generation"
    assert runs.read(root)["title"] == "Nexus redesign"


def test_malformed_update_keeps_the_last_valid_generation(tmp_path):
    root = tmp_path / "run"
    fixtures.publish_fixture(root)
    (root / runs.MANIFEST).write_text("{ not json")
    m, reason = runs.last_valid(root)
    assert m["generation"] == 2 and "not valid JSON" in reason


def test_a_run_opens_from_its_manifest_folder_or_board_file(six, tmp_path):
    by_manifest = runs.open_run(six / runs.MANIFEST)
    assert by_manifest["root"] == str(six) and by_manifest["board"] is None and by_manifest["warning"] is None
    assert runs.open_run(six)["manifest"]["id"] == by_manifest["manifest"]["id"]
    # A folder link (index.html beside the manifest) opens the run at its default.
    assert runs.open_run(six / "index.html")["board"] is None
    # A board file opens that exact board.
    assert runs.open_run(six / "revisions/c2/manager-empty.html")["board"] == {
        "revision": "c2", "screen": "manager", "state": "empty", "viewport": "desktop"}
    # A run file no board uses is reported, not replaced by a guess.
    assert runs.open_run(six / "revisions/c2/fonts.css")["missing"] == "revisions/c2/fonts.css"
    # T-1743: a plain folder (no manifest) opens too, derived at read time (tests/test_folder.py).
    fixtures.legacy_folder(tmp_path / "old-mockups")
    plain = runs.open_run(tmp_path / "old-mockups" / "home-v1.html")
    assert plain["derived"] is True and plain["board"]["revision"] == "home-v1"
    assert not (tmp_path / "old-mockups" / runs.MANIFEST).exists()


def test_a_broken_board_is_reported_and_the_rest_stay_usable(tmp_path):
    root = tmp_path / "run"
    fixtures.publish_fixture(root)
    target = root / "revisions/b1/home.html"
    os.chmod(target, 0o644)
    target.write_text("<p>tampered</p>")
    (root / "revisions/a1/fonts.css").unlink()
    opened = runs.open_run(root)
    assert opened["warning"] is None and opened["manifest"]["generation"] == 2
    assert opened["broken"]["revisions/b1/home.html"] == "home.html changed after it was published"
    assert opened["broken"]["revisions/a1/agents.html"] == "fonts.css is missing"
    assert not any(e.startswith("revisions/c3/") for e in opened["broken"])
