"""T-1561 2.1: atomic publication into immutable revision folders (C47 R3)."""

import fcntl
import json
from pathlib import Path

import pytest

from lens.domains.design_runs import manifest as runs

SCREENS = [{"id": "home", "label": "Home", "icon": "Home", "states": [{"id": "default", "label": "Filled"}]}]
VIEWPORTS = [{"id": "desktop", "kind": "desktop", "width": 1360, "height": 850}]


def _source(base: Path, rid: str, text: str) -> None:
    folder = base / rid
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "home.html").write_text(f"<!doctype html><title>{rid}</title><p>{text}</p>", "utf-8")
    (folder / "style.css").write_text("p{color:#eee}", "utf-8")


def _rev(rid, label, direction="a", parent=None):
    return {"id": rid, "label": label, "direction": direction, "title": label, "parent": parent, "source": rid,
            "boards": [{"screen": "home", "state": "default", "viewport": "desktop", "entry": "home.html"}]}


def _first(src):
    _source(src, "a1", "first")
    return {"expectedGeneration": 0, "id": "nexus-run", "title": "Nexus redesign", "ticket": "T-1514",
            "screens": SCREENS, "viewports": VIEWPORTS,
            "directions": [{"id": "a", "letter": "A", "name": "Horizon"}],
            "revisions": [_rev("a1", "A1")],
            "default": {"revision": "a1", "screen": "home", "state": "default", "viewport": "desktop"}}


def _hashes(root):
    return {p.relative_to(root).as_posix(): runs.sha256_file(p) for p in sorted((root / "revisions").rglob("*")) if p.is_file()}


def test_initial_publish_append_and_unchanged_earlier_hashes(tmp_path):
    src, root = tmp_path / "src", tmp_path / "run"
    first = runs.publish(root, _first(src), source_root=src)
    assert first["generation"] == 1 and not first["unchanged"]
    assert not (root / "revisions/a1/home.html").stat().st_mode & 0o222  # read-only bytes
    before = _hashes(root)
    _source(src, "a2", "second")
    second = runs.publish(root, {"expectedGeneration": 1, "revisions": [_rev("a2", "A2", parent="a1")]}, source_root=src)
    assert second["generation"] == 2
    after = _hashes(root)
    assert {k: v for k, v in after.items() if k.startswith("revisions/a1/")} == before
    m = runs.read(root)
    assert [r["id"] for r in m["revisions"]] == ["a1", "a2"] and m["order"] == ["a1", "a2"]
    assert (root / ".design-run/generation-1.json").is_file() and (root / ".design-run/generation-2.json").is_file()


def test_identical_retry_is_harmless(tmp_path):
    src, root = tmp_path / "src", tmp_path / "run"
    runs.publish(root, _first(src), source_root=src)
    _source(src, "a2", "second")
    request = {"expectedGeneration": 1, "revisions": [_rev("a2", "A2", parent="a1")]}
    runs.publish(root, request, source_root=src)
    retry = runs.publish(root, request, source_root=src)
    assert retry == {"generation": 2, "manifest": runs.read(root), "unchanged": True}


def test_changed_payload_for_an_existing_revision_conflicts(tmp_path):
    src, root = tmp_path / "src", tmp_path / "run"
    runs.publish(root, _first(src), source_root=src)
    _source(src, "a1", "edited after publishing")
    with pytest.raises(runs.RunConflict) as error:
        runs.publish(root, {"expectedGeneration": 1, "revisions": [_rev("a1", "A1")]}, source_root=src)
    assert error.value.code == "changed_revision"
    with pytest.raises(runs.RunConflict) as stale:
        runs.publish(root, {"expectedGeneration": 0, "revisions": [_rev("a1", "A1")]}, source_root=src)
    assert stale.value.code == "stale_generation"
    assert runs.read(root)["generation"] == 1


def test_concurrent_write_conflicts(tmp_path):
    src, root = tmp_path / "src", tmp_path / "run"
    runs.publish(root, _first(src), source_root=src)
    _source(src, "a2", "second")
    with (root / ".design-run/lock").open("a+") as other:
        fcntl.flock(other, fcntl.LOCK_EX)
        with pytest.raises(runs.RunConflict) as error:
            runs.publish(root, {"expectedGeneration": 1, "revisions": [_rev("a2", "A2", parent="a1")]}, source_root=src)
    assert error.value.code == "concurrent_write"
    assert runs.read(root)["generation"] == 1


def test_interrupted_write_keeps_the_previous_generation(tmp_path, monkeypatch):
    src, root = tmp_path / "src", tmp_path / "run"
    runs.publish(root, _first(src), source_root=src)
    before = _hashes(root)
    _source(src, "a2", "second")
    real = runs._atomic_json

    def crash(dest, data):
        if dest.name == runs.MANIFEST:
            raise OSError("power lost")
        real(dest, data)

    monkeypatch.setattr(runs, "_atomic_json", crash)
    request = {"expectedGeneration": 1, "revisions": [_rev("a2", "A2", parent="a1")]}
    with pytest.raises(OSError):
        runs.publish(root, request, source_root=src)
    monkeypatch.setattr(runs, "_atomic_json", real)
    assert runs.read(root)["generation"] == 1
    assert _hashes(root) == before and not (root / "revisions/a2").exists()
    # A process killed mid-copy leaves staging; the next sweep removes it and the retry succeeds.
    (root / "revisions/.a2.staging-dead").mkdir()
    runs.sweep_staging(root)
    assert not (root / "revisions/.a2.staging-dead").exists()
    assert runs.publish(root, request, source_root=src)["generation"] == 2


def test_cli_publish_and_check(tmp_path, capsys):
    src, root = tmp_path / "src", tmp_path / "run"
    request = _first(src)
    (src / "request.json").write_text(json.dumps(request))
    assert runs.main(["publish", str(root), str(src / "request.json")]) == 0
    assert json.loads(capsys.readouterr().out)["generation"] == 1
    assert runs.main(["check", str(root)]) == 0
    assert json.loads(capsys.readouterr().out)["revisions"] == ["A1"]
    assert runs.main(["publish", str(root), str(src / "request.json")]) == 0  # an identical retry
    assert json.loads(capsys.readouterr().out)["unchanged"] is True
    (src / "a1" / "home.html").write_text("changed")
    assert runs.main(["publish", str(root), str(src / "request.json")]) == 3  # changed payload: conflict
