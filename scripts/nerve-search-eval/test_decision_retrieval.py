"""Check a decision row, its heading, and the offline keyword fallback."""
from test_benchmark import _load_inputs
from lens.domains.projects.tests.test_action_decisions import events  # noqa: F401
from lens.domains.projects.tests.test_passage_search import _search, _save, project  # noqa: F401


def test_decision_row(project, monkeypatch, pytestconfig):
    local = _load_inputs(pytestconfig, monkeypatch)
    text = ("# Agent identities\n\n## Decisions\n\n"
            "| Decision | Question | Ruling |\n|---|---|---|\n"
            "| D-143 | What survives a rename? | Keep the author's permanent identity on the byline. |\n"
            "| D-144 | What happens at release? | Export the approved guides. |\n"
            "\n## Further work\n\nConfirm the release date.\n")
    _save(project, text)
    exact, = _search(project, "D-143").results
    assert exact.block_kind == "table_row" and exact.range.start_line == 7
    assert "Decision" in exact.snippet and "Question" in exact.snippet and "Ruling" in exact.snippet
    if local:
        answer = _search(project, "Who gets credit for writing a page after the agent changes its name?", ranking="hybrid")
        assert answer.ranking == "hybrid" and answer.results[0].block_id == exact.block_id
    monkeypatch.delenv("LENS_PASSAGE_MODEL_DIR", raising=False)
    result = _search(project, "permanent identity", ranking="hybrid")
    assert result.ranking == "bm25_fallback" and result.results[0].block_id == exact.block_id
