"""Artifact projection over PACT tool rows — the session brief's Drill down feed.

Honesty rules under test (session-brief-completion-spec Track A):
- only explicit file paths from Write/Edit params become artifacts (no guessing);
- turn numbers come only from real cycle metadata — absent means EARLIER, never
  an invented number.
"""

from lens.context_artifact_reader.artifacts import (
    artifact_groups_from_tool_rows,
    artifact_rows_from_tool_rows,
)


def _row(name, params, *, result=None, ts=1000, meta=None):
    return {
        "id": f"n-{name}-{ts}",
        "kind": "tool_call",
        "name": name,
        "params": params,
        "status": "done",
        "result": result,
        "timestamp": ts,
        "metadata": meta or {},
    }


def test_write_tool_produces_artifact_by_extension():
    groups = artifact_groups_from_tool_rows(
        [_row("file_manager_write", {"file_path": "/p/shot.png"}, meta={"cycle": 3})]
    )
    assert len(groups) == 1
    art = groups[0].artifacts[0]
    assert art.name == "shot.png"
    assert art.kind == "png"
    assert art.path == "/p/shot.png"
    assert art.turn == 3
    assert groups[0].label == "TURN 3"


def test_edit_tool_is_diff_kind():
    groups = artifact_groups_from_tool_rows(
        [_row("file_manager_edit", {"file_path": "/p/app.css"}, meta={"cycle": 2})]
    )
    assert groups[0].artifacts[0].kind == "diff"


def test_non_file_tools_produce_nothing():
    assert (
        artifact_groups_from_tool_rows(
            [_row("Bash", {"command": "ls"}), _row("recall", {"q": "x"})]
        )
        == []
    )


def test_rows_without_cycle_group_as_earlier_and_invent_no_turn():
    groups = artifact_groups_from_tool_rows([_row("Write", {"file_path": "/p/a.md"})])
    assert groups[0].artifacts[0].turn is None
    assert groups[0].label == "EARLIER"


def test_groups_newest_first_and_query_filter():
    rows = [
        _row("Write", {"file_path": "/p/old.md"}, ts=1, meta={"cycle": 1}),
        _row("Write", {"file_path": "/p/new.png"}, ts=2, meta={"cycle": 5}),
    ]
    groups = artifact_groups_from_tool_rows(rows)
    assert groups[0].turn == 5
    assert groups[1].turn == 1
    filtered = artifact_groups_from_tool_rows(rows, query="new")
    assert len(filtered) == 1
    assert filtered[0].artifacts[0].name == "new.png"


def test_missing_or_blank_path_is_skipped():
    groups = artifact_groups_from_tool_rows(
        [_row("Write", {"file_path": "  "}), _row("Write", {}), _row("Write", None)]
    )
    assert groups == []


def test_camel_case_file_path_qualifies() -> None:
    """opencode's write tool sends filePath (camelCase) — live wire shape."""
    rows = [
        {
            "id": "t9",
            "kind": "tool_call",
            "name": "write",
            "params": {"filePath": "/tmp/live.md", "content": "x"},
            "status": "done",
        }
    ]
    artifacts = artifact_rows_from_tool_rows(rows)
    assert [a.path for a in artifacts] == ["/tmp/live.md"]


def test_codex_edit_list_projects_each_explicit_path() -> None:
    artifacts = artifact_rows_from_tool_rows(
        [
            _row(
                "edit",
                [
                    {"path": "/p/src/app.ts", "kind": {"type": "update"}},
                    {"path": "/p/docs/readme.md", "kind": {"type": "create"}},
                ],
            )
        ]
    )

    assert [artifact.path for artifact in artifacts] == [
        "/p/src/app.ts",
        "/p/docs/readme.md",
    ]
    assert len({artifact.id for artifact in artifacts}) == 2
