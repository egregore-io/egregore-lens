"""Passage search via the existing Projects command in an isolated Lens profile."""
from __future__ import annotations

from contextlib import closing
import hashlib
from pathlib import Path
import sqlite3

import pytest
from pydantic import ValidationError

from lens.domains.projects import docs, passage_search as search
from lens.domains.projects._helpers import _project_internal_workspace_dir
from lens.domains.projects.service import ProjectsService
from lens.domains.projects.tests.test_action_decisions import _dispatch, _project, _run, events
from lens.electron_bridge import ElectronAppHandle
from lens.runtime.command import dispatch


WIRE = "projects.project_docs_search"


def _search(project_id, query, **options):
    return _run(dispatch(WIRE, {"project_id": project_id, "query": query, "mode": "passages", **options},
                         ElectronAppHandle()))


@pytest.fixture
def project(events):
    ProjectsService()
    return _project("Nerve search").id


def _save(project_id: str, content: str, name: str = "weekly.md") -> Path:
    path = _project_internal_workspace_dir(project_id) / "docs" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content.encode())
    return path


def test_lexical_passage_uses_absolute_bytes_heading_context_and_row_labels(project):
    text = ("---\r\nowner: hiddenword\r\n---\r\n# Zoë\r\n\r\n## Rollout\r\n\r\n"
            "| Ticket | Ruling |\r\n|---|---|\r\n| T-132 | Ready |\r\n| T-1320 | Later |\r\n"
            "\r\n## Timing\r\n\r\n```\r\n# Fake heading\r\nmarker\r\n```\r\n")
    path = _save(project, text)
    result = _search(project, "T-132")
    assert not result.truncated
    hit, = result.results
    assert hit.block_kind == "table_row" and hit.line == 10
    assert hit.heading_path == ["Zoë", "Rollout"]
    assert hit.parent_range.start_line == 6 and hit.parent_range.end_line < 13
    assert hit.range.start_line == hit.range.end_line == 10
    assert path.read_bytes()[hit.range.start_byte:hit.range.end_byte] == b"| T-132 | Ready |"
    assert "Ticket" in hit.snippet and "Ruling" in hit.snippet and "Ready" in hit.snippet
    assert hit.sha256 == hashlib.sha256(path.read_bytes()).hexdigest()
    assert hit.access_scope_id == "local-operator" and hit.audience == "internal"
    assert result.model_dump()["results"][0]["block_id"] == hit.block_id
    assert not _search(project, "hiddenword").results
    code, = _search(project, "marker").results
    assert code.heading_path == ["Zoë", "Timing"] and code.block_kind == "code"
    assert code.range.end_line == 18
    assert path.read_bytes() == text.encode()


def test_rebuild_keeps_ids_and_edit_only_updates_the_affected_fts_entry(project, monkeypatch):
    page = _save(project, "# Notes\n\nOriginal paragraph.\n\nUnchanged paragraph.\n")
    _save(project, "# More\n\nAnother paragraph.", "other.md")
    first = _search(project, "unchanged").results[0]
    untouched = _search(project, "another").results[0]
    cache = search.cache_path(project)
    cache.unlink()
    rebuilt = _search(project, "unchanged").results[0]
    assert rebuilt == first
    parsed = []
    parse = search.parse_blocks

    def count(raw):
        parsed.append(raw)
        return parse(raw)

    monkeypatch.setattr(search, "parse_blocks", count)
    assert _search(project, "another").results[0] == untouched
    assert not parsed
    with closing(sqlite3.connect(cache)) as db, db:
        # Record FTS mutations independently of the parser and the page-level hash.
        db.executescript("""
            CREATE TABLE writes(action TEXT, id INTEGER);
            CREATE TRIGGER new_row AFTER INSERT ON passages_content
            BEGIN INSERT INTO writes VALUES('insert', NEW.id); END;
            CREATE TRIGGER removed_row AFTER DELETE ON passages_content
            BEGIN INSERT INTO writes VALUES('delete', OLD.id); END;
        """)
    page.write_text("# Notes\n\nRevised paragraph.\n\nUnchanged paragraph.\n")
    edited = _search(project, "unchanged").results[0]
    assert parsed == [page.read_bytes()]
    assert edited.document_id == first.document_id and edited.block_id == first.block_id
    assert edited.revision_id != first.revision_id and edited.sha256 != first.sha256
    assert _search(project, "another").results[0] == untouched
    assert not _search(project, "original").results
    assert _search(project, "revised").results
    with closing(sqlite3.connect(cache)) as db:
        assert sorted(action for action, in db.execute("SELECT action FROM writes")) == ["delete", "insert"]


def test_heading_rename_and_row_reorder_preserve_unique_block_ids(project):
    page = _save(project, "# Plan\n\n## Alpha\n\n| ID | State |\n|---|---|\n| T-2 | Done |\n| T-3 | Pending |\n")
    before = _search(project, "pending").results[0]
    page.write_text("# Plan\n\n## Beta\n\n| ID | State |\n|---|---|\n| T-3 | Pending |\n| T-2 | Done |\n")
    after = _search(project, "pending").results[0]
    assert after.block_id == before.block_id and after.line == before.line - 1
    assert after.heading_path == ["Plan", "Beta"]
    assert not _search(project, "alpha").results
    assert _search(project, "beta pending").results == [after]


def test_source_isolation_removal_and_recreation(project):
    page = _save(project, "# One\n\nPrivatephrase")
    other = _project("Other home").id
    _save(other, "# Two\n\nOtherphrase")
    hit = _search(project, "privatephrase").results[0]
    assert not _search(other, "privatephrase").results
    assert not _search(project, "otherphrase").results
    assert search.cache_path(project) != search.cache_path(other)
    page.unlink()
    assert not _search(project, "privatephrase").results
    _save(project, "# One\n\nPrivatephrase")
    assert _search(project, "privatephrase").results[0].document_id != hit.document_id


def test_links_templates_indexes_and_partial_sources_are_not_ranked(project, tmp_path, monkeypatch):
    page = _save(project, "Privatephrase")
    assert _search(project, "privatephrase").results
    external = tmp_path / "unrelated.md"
    page.replace(external)
    page.symlink_to(external)
    page.with_name("hardlink.md").hardlink_to(external)
    for name in ("index.md", ".hidden.md", "bad_name.md", "invalid--slug.md"):
        _save(project, "Privatephrase", name)
    _save(project, "Privatephrase " * 20, "too-large.md")
    monkeypatch.setattr(docs, "_SEARCH_FILE_BYTES", 100)
    result = _search(project, "privatephrase")
    assert not result.results and result.truncated
    with closing(sqlite3.connect(search.cache_path(project))) as db:
        assert db.execute("SELECT COUNT(*) FROM passages").fetchone()[0] == 0


def test_host_only_fixed_scope_and_legacy_response(project):
    _save(project, "# A\n\nSearchable")
    args = {"project_id": project, "query": "Search"}
    legacy = _dispatch(WIRE, args)
    assert legacy.results[0].line == 3
    assert "block_id" not in legacy.model_dump()["results"][0] and "ranking" not in legacy.model_dump()
    with pytest.raises(docs.ProjectPageRefused):
        _dispatch(WIRE, {**args, "mode": "passages"})
    for field in ("caller", "audience", "release", "path", "app_handle"):
        with pytest.raises(ValidationError):
            _search(project, "searchable", **{field: "operator"})
    with pytest.raises(RuntimeError):
        _search("../other", "searchable")
    with pytest.raises(docs.ProjectPageRefused):
        _search(project, "   ")


def test_caps_literal_operators_and_clipped_snippets(project):
    _save(project, "\n\n".join("lookup " + "x" * 300 for _ in range(55)))
    result = _search(project, "lookup", limit=500)
    assert result.truncated and len(result.results) == 50
    assert all(len(hit.snippet) <= 160 for hit in result.results)
    assert not _search(project, 'lookup OR "absent"*').results
    assert not _search(project, '()* "').results


def test_replacement_after_ranking_never_returns_a_stale_snippet(project, monkeypatch):
    page = _save(project, "Original text")
    rank = search._rank

    def replace(*args, **kwargs):
        rows = rank(*args, **kwargs)
        page.write_text("Replacement")
        return rows

    monkeypatch.setattr(search, "_rank", replace)
    result = _search(project, "original")
    assert result.truncated and not result.results


def test_electron_passage_roundtrip_and_warm_index_leave_the_home_untouched(project, tmp_path):
    from lens.electron_bridge import _invoke_response
    home = _project_internal_workspace_dir(project)
    _save(project, "# Hello\n\nAgent identities.")

    def snapshot(root):
        return {path.relative_to(root): (path.stat().st_ino, path.stat().st_mtime_ns, path.stat().st_size)
                for path in [root, *root.rglob("*")]}

    def run():
        result = _run(_invoke_response({
            "type": "invoke", "id": 42, "command": WIRE,
            "args": {"project_id": project, "query": "identities", "mode": "passages"},
        }, ElectronAppHandle()))
        assert result["ok"], result
        return result["result"]

    before = snapshot(home)
    first = run()
    assert first["ranking"] == "bm25"
    assert first["results"][0]["range"]["start_line"] == 3
    with closing(sqlite3.connect(tmp_path / "ui-cache.sqlite3")) as db, db:
        db.executescript("""
            CREATE TRIGGER no_insert BEFORE INSERT ON project_passage_documents
            BEGIN SELECT RAISE(ABORT, 'rewrote identities'); END;
            CREATE TRIGGER no_update BEFORE UPDATE ON project_passage_documents
            BEGIN SELECT RAISE(ABORT, 'rewrote identities'); END;
            CREATE TRIGGER no_delete BEFORE DELETE ON project_passage_documents
            BEGIN SELECT RAISE(ABORT, 'rewrote identities'); END;
        """)
    assert run() == first
    search.cache_path(project).unlink()
    assert run() == first
    assert snapshot(home) == before


def test_an_observed_restore_receives_a_distinct_revision_id(project):
    page = _save(project, "# Start\n\nAlpha")
    first = _search(project, "alpha").results[0]
    page.write_text("# Start\n\nBeta")
    middle = _search(project, "beta").results[0]
    page.write_text("# Start\n\nAlpha")
    final = _search(project, "alpha").results[0]
    assert first.document_id == middle.document_id == final.document_id
    assert first.sha256 == final.sha256
    assert len({first.revision_id, middle.revision_id, final.revision_id}) == 3


def test_hybrid_offline_fallback_preserves_lexical_order(project, monkeypatch):
    monkeypatch.delenv("LENS_PASSAGE_MODEL_DIR", raising=False)
    _save(project, "First lookup.\n\nA second lookup.\n\nThird lookup.")
    base = _search(project, "lookup")
    actual = _search(project, "lookup", ranking="hybrid")
    assert actual.ranking == "bm25_fallback"
    assert actual.results == base.results


def test_hybrid_reranker_receives_only_this_projects_authorized_candidates(project, monkeypatch):
    from lens.domains.projects import passage_ranking
    _save(project, "# Plan\n\nOperator can retire an identity.")
    outsider = _project("Private").id
    _save(outsider, "Private project text")
    _search(outsider, "private")

    def rank(query, lexical, candidates, *, scope, enabled):
        assert query == "deactivate" and not lexical and enabled
        assert project in scope and "project-home" in scope and "local-operator" in scope
        assert not any("Private project" in value for value in candidates.values())
        winner = next(key for key, value in candidates.items() if "retire" in value)
        return ["unadmitted", winner, winner], "hybrid"

    monkeypatch.setattr(passage_ranking, "semantic_enabled", lambda: True)
    monkeypatch.setattr(passage_ranking, "rank_passages", rank)
    result = _search(project, "deactivate", ranking="hybrid")
    assert result.ranking == "hybrid"
    hit, = result.results
    assert hit.project_id == project and hit.line == 3 and "retire" in hit.snippet


def test_hybrid_does_not_select_an_arbitrary_subset_for_an_oversized_corpus(project, monkeypatch):
    from lens.domains.projects import passage_ranking
    _save(project, "\n\n".join(f"lookup {i}" for i in range(513)))
    monkeypatch.setattr(passage_ranking, "semantic_enabled", lambda: True)
    monkeypatch.setattr(passage_ranking, "rank_passages", lambda *args, **kwargs: pytest.fail("partial corpus"))
    actual = _search(project, "lookup", ranking="hybrid")
    assert actual.ranking == "bm25_fallback" and actual.truncated
    assert actual.results == _search(project, "lookup").results


def test_bm25_relaxes_prose_only_after_a_stricter_search_misses(project):
    _save(project, "# Handbook\n\nHow do we rotate certificates?\n\n"
                   "Rotate certificates at dawn.\n\nRotate the tires.\n\nHow do we do it?")
    assert [hit.line for hit in _search(project, "How do we rotate certificates?").results] == [3]
    compact = _search(project, "Could you please explain how to rotate certificates?")
    assert {hit.line for hit in compact.results} == {3, 5}
    partial = _search(project, "Which certificates require renewal?")
    assert {hit.line for hit in partial.results} == {3, 5}
    assert not _search(project, "Which are they?").results
    assert not _search(project, '"certificates renewal"').results


def test_bm25_relaxed_questions_keep_identifiers_mandatory(project):
    _save(project, "# Changes\n\nT-19 records D-3.\n\nT-190 records D-31.\n\n"
                   "Replacement maintenance schedule.\n\nTH-7 records T-19.")
    assert {hit.line for hit in _search(project, "What changed in T-19?").results} == {3, 9}
    assert [hit.line for hit in _search(project, "Where was T-19 linked with D-3?").results] == [3]
    assert not _search(project, "Did T-19 move to D-31?").results
    assert not _search(project, "What is the schedule for TH-17?").results


def test_partial_matches_remain_within_the_reconciled_project(project):
    private = _project("Separate").id
    _save(private, "Renewal appears in the forbidden archive.")
    assert _search(private, "forbidden").results
    page = _save(project, "Local renewal.")
    hits = _search(project, "How can I start renewal in the forbidden archive?").results
    assert [(hit.project_id, hit.snippet) for hit in hits] == [(project, "Local renewal.")]
    page.unlink()
    assert not _search(project, "How can I start renewal in the forbidden archive?").results
