"""Run through scripts/test-python. No live profiles or model downloads."""
from __future__ import annotations

from collections import Counter
from contextlib import closing
from hashlib import sha256
import json
import math
from pathlib import Path
import resource
from statistics import median
import sys
from time import perf_counter

from corpus import CASES, PINNED, corpus, verify_snapshot
from lens.domains.projects import passage_search as search
from lens.domains.projects._helpers import _project_internal_workspace_dir
from lens.domains.projects.tests.test_action_decisions import events  # noqa: F401
from lens.domains.projects.tests.test_passage_search import _search, project  # noqa: F401
from lens.project_document_watch import _directory


def _milliseconds(start):
    return round(1000 * (perf_counter() - start), 3)


def _peak_kib():
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss


def _load_inputs(config, monkeypatch):
    monkeypatch.delenv("LENS_PASSAGE_MODEL_DIR", raising=False)
    snapshot = config.getoption("--nerve-model-dir")
    if not snapshot:
        return False
    verify_snapshot(Path(snapshot))
    monkeypatch.setenv("OPENBLAS_NUM_THREADS", "1")
    monkeypatch.setenv("OMP_NUM_THREADS", "1")
    packages = config.getoption("--nerve-numpy-dir")
    if packages:
        if not Path(packages).is_absolute() or not (Path(packages) / "numpy").is_dir():
            raise ValueError("Provide the installed NumPy site-packages directory.")
        # Append only for this import. Never change Lens's package paths.
        sys.path.append(packages)
        try:
            import numpy  # noqa: F401
        finally:
            sys.path.remove(packages)
    monkeypatch.setenv("LENS_PASSAGE_MODEL_DIR", snapshot)
    return True


def _index(project_id, home, pages):
    started = perf_counter()
    with _directory(home.parent) as parent, _directory(home.name, parent) as root:
        with closing(search._connect(project_id)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            assert not search._scan(db, root, project_id)
            assert db.execute("SELECT COUNT(*) FROM blocks").fetchone()[0] == len(pages)
    return _milliseconds(started)


def _check_citation(project_id, home, pages, hit, anchors):
    assert hit.project_id == project_id and hit.kind == "docs"
    assert Path(hit.path) == home / "docs" / f"{hit.slug}.md"
    body = pages[hit.slug]
    assert hit.sha256 == sha256(body).hexdigest()
    assert hit.document_id and hit.revision_id and hit.block_id
    identity = hit.document_id, hit.revision_id, hit.block_id
    assert anchors.setdefault(hit.slug, identity) == identity
    expected_line = 3 if hit.slug == "table" else 1
    assert hit.line == hit.range.start_line == hit.range.end_line == expected_line
    line = body.splitlines()[expected_line - 1]
    assert hit.range.start_byte == body.index(line)
    assert hit.range.end_byte == hit.range.start_byte + len(line)
    assert body[hit.range.start_byte:hit.range.end_byte] == line


def _measure(project_id, home, pages, questions, mode, anchors):
    # Same ungraded warm-up for both rankings. Hybrid includes loading the
    # weights and creating scoped vectors on the first non-reference query.
    start = perf_counter()
    warm = _search(project_id, "review", ranking=mode, limit=5)
    first_ms = _milliseconds(start)
    assert warm.ranking == mode, f"Requested {mode}, got {warm.ranking}"
    trials = []
    times = []
    for q in questions:
        start = perf_counter()
        response = _search(project_id, q["query"], ranking=mode, limit=5)
        times.append(_milliseconds(start))
        if q["category"] != "exact-ticket":
            assert response.ranking == mode
        slugs = [hit.slug for hit in response.results]
        assert len(slugs) <= 5 and len(set(slugs)) == len(slugs)
        for hit in response.results:
            _check_citation(project_id, home, pages, hit, anchors)
        rank = slugs.index(q["answer"]) + 1 if q["answer"] in slugs else None
        trials.append({"category": q["category"], "rank": rank, "returned": slugs,
                       "ranking": response.ranking})
    count = len(questions)
    citations = sum(len(t["returned"]) for t in trials)
    hits = sum(t["rank"] is not None for t in trials)
    totals = Counter(t["category"] for t in trials)
    matched = Counter(t["category"] for t in trials if t["rank"])
    return {
        "hit_at_5": hits / count,
        "categories": {key: {"hits": matched[key], "queries": n} for key, n in totals.items()},
        "hits": hits,
        "mrr_at_5": round(sum(1 / t["rank"] for t in trials if t["rank"]) / count, 4),
        "graded_relevant_fraction": round(hits / citations, 4) if citations else None,
        "checked_citations": citations,
        "exact_source_fraction": 1.0 if citations else None,  # Every bad citation fails above.
        "first_request_ms": first_ms,
        "median_ms": round(median(times), 3),
        "p95_ms": sorted(times)[math.ceil(0.95 * count) - 1],
        "peak_process_kib": _peak_kib(),
        "ranking_counts": dict(Counter(t["ranking"] for t in trials)),
        "trials": trials,
    }


def test_passage_retrieval(project, monkeypatch, pytestconfig):
    pages, questions = corpus()
    home = _project_internal_workspace_dir(project)
    folder = home / "docs"
    folder.mkdir(parents=True, exist_ok=True)
    for slug, body in pages.items():
        with (folder / f"{slug}.md").open("xb") as page:
            page.write(body)
    anchors = {}
    report = {"fixture_sha256": sha256(CASES.read_bytes()).hexdigest(),
              "questions": len(questions), "pages": len(pages), "initial_peak_kib": _peak_kib()}
    report["fts_build_ms"] = _index(project, home, pages)
    report["fts_bytes"] = search.cache_path(project).stat().st_size
    baseline = _measure(project, home, pages, questions, "bm25", anchors)
    report["bm25"] = baseline
    assert all(t["rank"] == 1 for t in baseline["trials"] if t["category"] == "exact-ticket")
    if _load_inputs(pytestconfig, monkeypatch):
        hybrid = _measure(project, home, pages, questions, "hybrid", anchors)
        report["hybrid"] = hybrid
        report["model_sha256"] = PINNED["model.safetensors"]
        for old, new in zip(baseline["trials"], hybrid["trials"], strict=True):
            if old["category"] == "exact-ticket":
                assert old["returned"] == new["returned"]
    else:
        assert _search(project, "review", ranking="hybrid", limit=5).ranking == "bm25_fallback"
        report["hybrid"] = "not measured"
    print("\nNERVE_SEARCH_EVAL " + json.dumps(report, separators=(",", ":")))
