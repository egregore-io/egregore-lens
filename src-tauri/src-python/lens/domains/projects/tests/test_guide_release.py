"""Copy-only C45 release pilot. All approvals are synthetic test inputs."""
from __future__ import annotations

from hashlib import sha256
import io
import json
import os

from PIL import Image, PngImagePlugin
import pytest

from lens.domains.projects.guide_release import export_release, select_release
from lens.domains.projects.tests.test_coverage_sources import _git, receipt  # noqa: F401


def _digest(data):
    return sha256(data).hexdigest()


def _guide(audience, slug, title, body):
    text = (f"---\ntemplate: note\nsection: documents\naudience: {audience}\nguide: {slug}\n"
            f"ownership: generated\nplugins: [lens.nexus]\nprivate_label: NEVER-EXPORT\n---\n\n# {title}\n\n"
            f"<!-- NEVER-EXPORT -->\n\n{body}\n")
    return dict(project_id="test-project", audience=audience, kind="docs", slug=slug,
                state="verified", revision="2" * 40, source_commit="1" * 40,
                content=text, sha256=_digest(text.encode()), verification_ref="fixture-check")


def _approval(guide, version):
    receipt = {k: guide[k] for k in ("project_id", "audience", "slug", "revision", "source_commit",
                                     "sha256", "verification_ref")}
    return dict(receipt, release=version, approved=True,
                visibility="internal" if guide["audience"] == "internal" else "public")


def _output(tmp_path, name="offline-pilot"):
    dest = tmp_path / name
    dest.mkdir(mode=0o700)
    return dest


def _package(guides, version="1"):
    return dict(project_id="test-project", release=version, guides=guides,
                approvals=[_approval(g, version) for g in guides])


def _pilot(home, commit, version):
    metadata = PngImagePlugin.PngInfo()
    metadata.add_text("Description", "NEVER-EXPORT")
    raw = io.BytesIO()
    Image.new("RGBA", (2, 2), (12, 20, 27, 255)).save(raw, format="PNG", pnginfo=metadata)
    asset = "assets/agent.png"
    literal = 'recipient = "agent_id"\n'
    guides = [
        _guide("user", "delivery", "Check the recipient",
               f"Edition {version}. Confirm the project link before retrying a refused comment.\n\n"
               "Read [Connection status](connection.md).\n\n![Agent](assets/agent.png)\n\n"
               ":::lens.plugins.nexus.agent-activity\nversion: 1\nperiod: now\nstate: all\nlimit: 5\n:::"),
        _guide("user", "connection", "Connection status", "Check which Gateway the project link uses."),
        _guide("developer", "routing", "Inspect agent routing",
               f"Developer reference {version}. Resolve the recipient by ID.\n\n~~~text\n{literal}~~~"),
        _guide("internal", "review", "Review log", "RESTRICTED-EDITION"),
    ]
    for guide in guides:
        (home / "docs" / (guide["slug"] + ".md")).write_bytes(guide["content"].encode())
    _git(home, "add", "docs")
    _git(home, "commit", "-qm", "Synthetic guide snapshot " + version)
    revision = _git(home, "rev-parse", "HEAD")
    for guide in guides:
        guide.update(source_commit=commit, revision=revision)
    package = _package(guides, version)
    package["assets"] = {asset: raw.getvalue()}
    package["approvals"][0].update(
        assets={asset: _digest(raw.getvalue())},
        components={"lens.plugins.nexus.agent-activity": {
            "version": 1, "fallback": "Open Linked agents in Lens to check current availability."}},
    )
    package["approvals"][2]["examples"] = [_digest(literal.encode())]
    return package


def test_two_version_offline_pilot_and_guarded_rollback(tmp_path, receipt):
    _, _, commit = receipt
    home = tmp_path / "guide-history"
    (home / "docs").mkdir(parents=True)
    _git(home, "init", "-q", "-b", "main")
    root = _output(tmp_path)
    receipts = []
    current = None
    for version in ("1.0", "2.0"):
        package = _pilot(home, commit, version)
        original = _git(home, "status", "--porcelain")
        result = export_release(root, **package)
        assert _git(home, "status", "--porcelain") == original == ""
        receipts.append(result)
        dest = root / version
        manifest = json.loads((dest / "manifest.json").read_bytes())
        assert manifest["documents"][0]["source_commit"] == commit
        assert manifest["documents"][0]["revision"] == _git(home, "rev-parse", "HEAD")
        assert _digest((dest / "manifest.json").read_bytes()) == result["manifest_sha256"]
        for audience in ("user", "developer", "internal"):
            edition = dest / audience
            assert (edition / "index.html").is_file()
            search = json.loads((edition / "search.json").read_bytes())
            assert all((edition / entry["href"]).is_file() for entry in search)
            data = b"".join(p.read_bytes() for p in edition.rglob("*") if p.is_file())
            assert b"NEVER-EXPORT" not in data and b"test-project" not in data
            assert b"fixture-check" not in data and commit.encode() not in data
            assert b"<script" not in data and b":::lens." not in data
            assert (b"RESTRICTED-EDITION" in data) == (audience == "internal")
            assert (b"Developer reference" in data) == (audience == "developer")
            assert (b"Open Linked agents" in data) == (audience == "user")
        assert 'href="connection.html"' in (dest / "user/delivery.html").read_text()
        with Image.open(dest / "user/assets/agent.png") as image:
            assert image.size == (2, 2) and not image.info
        package["guides"].reverse()
        package["approvals"].reverse()
        assert export_release(root, **package) == result
        assert export_release(_output(tmp_path, "repeat-" + version), **package) == result
        pointer = root / "current.json"
        assert (json.loads(pointer.read_bytes()) if pointer.exists() else None) == current
        select_release(root, **result, expected_current=current and current["manifest_sha256"])
        current = result
    first, second = receipts
    with pytest.raises(ValueError, match="changed"):
        select_release(root, **first, expected_current=None)
    assert json.loads(pointer.read_bytes()) == second
    select_release(root, **first, expected_current=second["manifest_sha256"])
    assert json.loads(pointer.read_bytes()) == first
    for version in ("1.0", "2.0"):
        assert "Edition " + version in (root / version / "user/delivery.html").read_text()
    print("NERVE_OFFLINE_PILOT", root, json.dumps(receipts))


@pytest.mark.parametrize("change", [
    {"visibility": "internal"}, {"revision": "3" * 40}, {"project_id": "other"}, {"approved": False},
    {"release": "2"}, {"audience": "developer"}, {"sha256": "b" * 64}, {"source_commit": "0" * 40},
])
def test_approval_is_separate_from_the_document_and_binds_each_pin(tmp_path, change):
    root = _output(tmp_path)
    package = _package([_guide("user", "page", "A page", "An ordinary paragraph.")])
    package["approvals"][0].update(change)
    with pytest.raises(ValueError):
        export_release(root, **package)
    assert not list(root.iterdir())


@pytest.mark.parametrize("body", [
    "[Missing](missing.md)", "[Other edition](review.md)", "[Outside](../other.md)",
    "[Site](https://example.org)", "![Undeclared](assets/other.png)", "See T-33 and TH-44.",
    "See &#84;-33", "<script>run()</script>", "<BottomLine />", "~~~text\nunchecked\n~~~",
    ":::lens.plugins.nexus.agent-activity\nversion: 1\nperiod: now\n:::",
])
def test_missing_or_restricted_content_fails_the_whole_release(tmp_path, body):
    root = _output(tmp_path)
    package = _package([_guide("user", "page", "A page", body),
                        _guide("internal", "review", "Review", "Private notes")])
    with pytest.raises(ValueError):
        export_release(root, **package)
    assert not list(root.iterdir())


def test_document_declaring_draft_cannot_be_released_by_adding_a_receipt(tmp_path):
    guide = _guide("developer", "example", "Draft", "Text")
    guide["content"] = guide["content"].replace("template: note", "template: note\nstatus: draft")
    guide["sha256"] = _digest(guide["content"].encode())
    with pytest.raises(ValueError):
        export_release(_output(tmp_path), **_package([guide]))


@pytest.mark.parametrize("damage", ["extra", "changed", "manifest", "symlink", "hardlink", "missing"])
def test_failed_restore_keeps_last_known_good_pointer(tmp_path, damage):
    root = _output(tmp_path)
    guide = _guide("user", "page", "A page", "Reviewed text.")
    previous = export_release(root, **_package([guide]))
    active = export_release(root, **_package([guide], "2"))
    select_release(root, **active, expected_current=None)
    page = root / "1/user/page.html"
    if damage == "extra":
        (page.parent / "notes.txt").write_text("confidential material")
    elif damage == "manifest":
        (root / "1/manifest.json").write_text("{}")
    elif damage == "changed":
        page.write_text("changed content")
    else:
        page.unlink()
        if damage == "symlink":
            page.symlink_to(root / "2/user/page.html")
        if damage == "hardlink":
            os.link(root / "2/user/page.html", page)
    with pytest.raises(ValueError):
        select_release(root, **previous, expected_current=active["manifest_sha256"])
    assert json.loads((root / "current.json").read_bytes()) == active


def test_cannot_replace_an_existing_release_or_claim_another_project(tmp_path):
    root = _output(tmp_path)
    original = _package([_guide("user", "page", "First", "Reviewed text.")])
    saved = export_release(root, **original)
    replacement = _package([_guide("user", "page", "Revised", "Other approved text.")])
    with pytest.raises(ValueError, match="Manifest"):
        export_release(root, **replacement)
    assert export_release(root, **original) == saved
    replacement["project_id"] = "different"
    replacement["guides"][0]["project_id"] = "different"
    replacement["approvals"][0]["project_id"] = "different"
    with pytest.raises(ValueError, match="another project"):
        export_release(root, **replacement)
    with pytest.raises(ValueError):
        export_release(root, **dict(original, release="../escape"))
    link = tmp_path / "alias"
    link.symlink_to(root, target_is_directory=True)
    with pytest.raises(ValueError):
        export_release(link, **original)
    assert not (tmp_path / "escape").exists()


def test_static_version_pins_and_fallback_content_are_checked(tmp_path):
    root = _output(tmp_path)
    package = _package([_guide("user", "page", "Guide", "<BottomLine />")])
    component = {"version": 1, "fallback": "Choose your linked agent."}
    package["approvals"][0]["components"] = {"BottomLine": component}
    for version, text in ((2, "Wrong version."), (1, "See TH-600."), (1, " ")):
        component.update(version=version, fallback=text)
        with pytest.raises(ValueError):
            export_release(root, **package)
    component.update(version=1, fallback="Choose your linked agent.")
    export_release(root, **package)
    rendered = (root / "1/user/page.html").read_text()
    assert "Choose your linked agent." in rendered and "BottomLine" not in rendered


def test_image_approval_requires_exact_decodable_bytes(tmp_path):
    root = _output(tmp_path)
    name = "assets/badge.png"
    raw = b"<svg/>"
    package = _package([_guide("user", "page", "Guide", "![Badge](assets/badge.png)")])
    package["assets"] = {name: raw}
    for pin in ("f" * 64, _digest(raw)):
        package["approvals"][0]["assets"] = {name: pin}
        with pytest.raises(ValueError):
            export_release(root, **package)
    assert not list(root.iterdir())


def test_history_and_publishing_require_supported_locks(monkeypatch, tmp_path):
    from lens.domains.projects import guide_release, nerve_history

    monkeypatch.setattr(guide_release, "fcntl", None)
    monkeypatch.setattr(nerve_history, "fcntl", None)
    monkeypatch.delattr(os, "geteuid", raising=False)
    with pytest.raises(ValueError, match="unavailable"):
        select_release(tmp_path, release="1", manifest_sha256="1" * 64, expected_current=None)
    directory, _, problem = nerve_history._open_home(tmp_path)
    assert directory is None and "unavailable" in problem
    assert not list(tmp_path.iterdir())
