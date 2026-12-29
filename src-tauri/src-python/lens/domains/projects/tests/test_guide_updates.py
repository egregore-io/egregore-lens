"""Disposable repository, Board receipts and C45 pages for the guide workflow."""
from __future__ import annotations

import hashlib

import pytest

from lens.domains.projects.guide_updates import GuideUpdateRefused, plan_update, read_artifact
from lens.domains.projects.page_coverage import _guide_proof
from lens.domains.projects.tests.test_coverage_sources import _git, _link, _verify, receipt  # noqa: F401
from lens.domains.projects.tests.test_nerve_pages import _ok, _write, project  # noqa: F401
from lens.project_document_rules import check_page
from lens.schemas.projects import ProjectCoverageEvidence, ProjectCoverageGuide


def _digest(data):
    return hashlib.sha256(data).hexdigest()


@pytest.fixture
def inputs(receipt):
    db, root, _ = receipt
    source = "Keep your identity between sessions."
    test = "Your name stays the same."
    design = "Start another session"
    raw = f"<button>{design}</button>".encode()
    _git(root, "checkout", "-qb", "identity")
    (root / "identity.ts").write_text(f'// Hint\nconst hint = "{source}"\n')
    (root / "identity.test.ts").write_text(f'it("{test}", checkName)\n')
    (root / "alias").symlink_to("identity.ts")
    _git(root, "add", ".")
    _git(root, "commit", "-qm", "Identity")
    _git(root, "checkout", "-q", "main")
    _git(root, "merge", "-q", "--no-ff", "identity", "-m", "Land identity")
    commit = _git(root, "rev-parse", "HEAD")
    (root / "identity.ts").write_text("Unrelated later change")
    _git(root, "commit", "-qam", "Later change")
    (root / "identity.test.ts").write_text("Uncommitted edit")
    _link(db, "implementation", "implemented_in", "merge_commit", commit)
    _link(db, "design", "approved_mockup", "mockup", "/private/identity.html", version="v1",
          meta={"sourceHash": _digest(raw)})
    return dict(commit=commit, audience="user", slug="identity", title="Your identity",
                proof=_verify(db, commit), artifacts=[
                    read_artifact(root, commit=commit, path="identity.ts", role="source", excerpt=source),
                    read_artifact(root, commit=commit, path="identity.test.ts", role="test", excerpt=test),
                    dict(role="design", ref="link:design", version="v1", raw=raw, sha256=_digest(raw), excerpt=design),
                ])


def test_guide_uses_approved_version_and_pinned_files(inputs, project):
    preview = plan_update(**inputs)
    assert preview["state"] == "preview" and not preview["verified"]
    assert preview["sources"][0]["start_line"] == preview["sources"][0]["end_line"] == 2
    assert all("raw" not in row and "excerpt" not in row for row in preview["sources"])
    assert all(a["excerpt"] in preview["content"] for a in inputs["artifacts"])
    assert "Unrelated" not in preview["content"] and "Uncommitted" not in preview["content"]
    assert not check_page(preview["content"], strict=True)
    ready = plan_update(**inputs, policy="generated", verification_ref="checks:ok")
    assert ready["state"] == "ready" and ready["verified"] and ready["content"] == preview["content"]
    _write(project, "docs", ready["slug"], ready["content"])
    import shutil
    from lens.domains.projects._helpers import _project_internal_workspace_dir
    dot_git = _project_internal_workspace_dir(project) / ".git"
    if dot_git.exists():
        shutil.rmtree(dot_git)
    inventory = _ok("projects.project_page_inventory", {"project_id": project})
    _ok("projects.project_page_enroll", {"project_id": project, "digest": inventory["digest"], "confirmed": True})
    history = _ok("projects.project_page_history", {"project_id": project, "kind": "docs", "slug": ready["slug"]})
    guide = ProjectCoverageGuide(
        kind="docs", slug=ready["slug"], audience="user", state="verified", agent="reviewer",
        changed=True, verification_ref=ready["verification_ref"], sha256=ready["sha256"],
        commit=history["entries"][0]["commit"], blocks=[ready["block"]],
    )
    _guide_proof(project, guide, [ProjectCoverageEvidence(**e) for e in inputs["proof"]["evidence"]])


def test_developer_examples_are_literal_and_generated_prose_is_separate(inputs):
    inputs["audience"] = "developer"
    inputs["artifacts"][0]["excerpt"] = 'const hint = "Keep your identity between sessions."'
    proposal = "An unverified claim"
    result = plan_update(**inputs, policy="generated", verification_ref="checks:ok", proposal=proposal)
    assert "~~~text\nconst hint" in result["content"]
    assert result["state"] == "pending_review" and result["proposal"] == proposal
    assert proposal not in result["content"]
    collaborative = plan_update(**inputs, policy="collaborative")
    assert collaborative["state"] == "pending_review"
    inputs["artifacts"][0]["excerpt"] = "Keep your identity between sessions."
    edited = plan_update(**inputs, policy="generated", verification_ref="checks:ok",
                         base=collaborative["content"], expected_block_sha256=collaborative["block"]["sha256"])
    assert edited["state"] == "pending_review"


def test_literal_examples_cannot_claim_ownership_or_expand_into_components(inputs, receipt):
    db, _, _ = receipt
    quote = "- [Example](path) <Ticket id=\"T-1\"/> <!-- /lens:generated main -->"
    raw = quote.encode()
    _link(db, "approved", "approved_mockup", "mockup", "/private/new.html", version="v2",
          meta={"sourceHash": _digest(raw)})
    inputs["proof"] = _verify(db, inputs["commit"])
    inputs["artifacts"][2].update(ref="link:approved", version="v2", sha256=_digest(raw), raw=raw, excerpt=quote)
    preview = plan_update(**inputs)
    body = preview["deterministic"]
    assert "&#45;" in body and "[Example]" not in body and "<Ticket" not in body and "<!--" not in body
    example = "\n~~~text\n<!-- lens:generated main -->\n<!-- /lens:generated main -->\n~~~\n"
    base = preview["content"] + example
    inputs["artifacts"][0]["excerpt"] = "Keep your identity"
    revised = plan_update(**inputs, base=base, expected_block_sha256=preview["block"]["sha256"])
    assert revised["content"] != base and revised["content"].endswith(example)


def test_preserve_every_byte_outside_verified_block_and_noop_on_retry(inputs):
    old = plan_update(**inputs)
    prefix, suffix = old["content"].split(old["deterministic"])
    prefix = prefix.replace("# Your identity", "# My introduction\n\nOwn notes.").replace("\n", "\r\n")
    suffix += "\n<!-- lens:generated other -->\nOther text\n<!-- /lens:generated other -->\n"
    previous = old["deterministic"].replace("\n", "\r\n")
    base = prefix + previous + suffix
    inputs["artifacts"][0]["excerpt"] = "Keep your identity"
    result = plan_update(**inputs, base=base, expected_block_sha256=_digest(previous.encode()))
    assert result["base_sha256"] == _digest(base.encode()) and result["content"] != base
    assert result["content"] == prefix + result["deterministic"] + suffix
    assert "\r\n" in result["deterministic"]
    assert result["block"]["sha256"] == _digest(result["deterministic"].encode())
    retry = plan_update(**inputs, base=result["content"], expected_block_sha256=result["block"]["sha256"])
    assert retry["state"] == "unchanged"


def test_refuse_changed_removed_ambiguous_or_non_owned_blocks(inputs):
    initial = plan_update(**inputs)
    content, sha = initial["content"], initial["block"]["sha256"]
    for base, expected in [
        (None, sha), (content, None), (content.replace("Start another", "Human edit"), sha),
        (content.replace("ownership: generated", "ownership: historical"), sha),
        (content.replace("ownership: generated", "ownership: historical\nownership: generated"), sha),
        (content.replace("audience: user", "audience: developer"), sha),
        (content.replace("<!-- /lens", "<!-- /other"), sha),
        (content + "\n<!-- lens:generated main -->\n<!-- /lens:generated main -->\n", sha),
        (content.replace("<!-- lens", "~~~text\n<!-- lens") + "~~~\n", sha),
    ]:
        with pytest.raises(GuideUpdateRefused) as error:
            plan_update(**inputs, base=base, expected_block_sha256=expected)
        assert error.value.code == "conflict"


def test_fail_closed_without_test_approval_merge_or_verification(inputs):
    proof = inputs["proof"]
    for change in [
        dict(artifacts=inputs["artifacts"][:1] + inputs["artifacts"][2:]),
        dict(proof={**proof, "reverted_by": "a" * 40}),
        dict(proof={**proof, "evidence": proof["evidence"][:1]}),
        dict(proof={**proof, "evidence": proof["evidence"][1:]}),
    ]:
        with pytest.raises(GuideUpdateRefused) as error:
            plan_update(**(inputs | change))
        assert error.value.code == "missing_evidence"
    with pytest.raises(GuideUpdateRefused, match="verification receipt"):
        plan_update(**inputs, policy="generated")
    inputs["artifacts"][2]["version"] = "v2"
    with pytest.raises(GuideUpdateRefused, match="approval"):
        plan_update(**inputs)


def test_refuse_tampering_ambiguous_quotes_and_missing_sources(inputs, receipt):
    _, root, _ = receipt
    for index, change in [
        (0, {"raw": b"other"}), (1, {"sha256": "f" * 64}), (2, {"raw": b"unapproved"}),
        (0, {"blob": "1" * 40}), (1, {"commit": "b" * 40}), (2, {"excerpt": "button"}),
        (0, {"excerpt": "Invented text"}),
    ]:
        artifacts = list(inputs["artifacts"])
        artifacts[index] = artifacts[index] | change
        with pytest.raises(GuideUpdateRefused) as error:
            plan_update(**(inputs | dict(artifacts=artifacts)))
        assert error.value.code == "failed_verification"
    for path in ("alias", "absent", "/file", "../identity.ts", ".git/index", "*.ts"):
        with pytest.raises(GuideUpdateRefused):
            read_artifact(root, commit=inputs["commit"], path=path, role="source", excerpt="anything")
    with pytest.raises(GuideUpdateRefused):
        read_artifact(root / "missing", commit=inputs["commit"], path="file", role="test", excerpt="test")


def test_exemption_has_a_reason_and_no_content(inputs):
    inputs["artifacts"] = []
    exempt = plan_update(**inputs, exemption_reason="Only internal diagnostics changed.")
    assert exempt["state"] == "exempt" and exempt["reason"] == "Only internal diagnostics changed."
    assert not exempt["content"] and not exempt["sources"] and not exempt["verified"]
    with pytest.raises(GuideUpdateRefused):
        plan_update(**inputs, exemption_reason="  ")
