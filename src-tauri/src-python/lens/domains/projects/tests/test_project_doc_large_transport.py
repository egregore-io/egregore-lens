"""T-517 on the Coding Mode plan path (Bob's hold of c21db3c3).

A 552,029-byte plan read through the Electron bridge arrived as 500,000
characters plus the truncation note, unmarked; Coding Mode saved that buffer
through ``file_manager.write`` or, failing that, ``projects.project_doc_write``,
and the plan lost its tail. Every message here crosses the real bridge encoder.
"""

from __future__ import annotations

import asyncio
import io
import json

import pytest

from lens import electron_bridge
from lens.domains.projects.docs import _project_doc_path
from lens.domains.projects.service import ProjectsService
from lens.json_safety import count_transport_truncation_markers, transport_truncation_marker
from lens.runtime.egregore_adapter.scaffolds import _refuse_shortened_text

TAIL = "END-OF-PLAN-T517\n"


def _plan_text(size: int = 552_029) -> str:
    head = "# Work plan\n"
    filler = "notes for the next step\n" * ((size - len(head) - len(TAIL)) // 24 + 1)
    text = head + filler[: size - len(head) - len(TAIL)] + TAIL
    assert len(text.encode("utf-8")) == size
    return text


def _through_bridge(command: str, args: dict) -> dict:
    response = asyncio.run(
        electron_bridge._invoke_response({"type": "invoke", "id": 9, "command": command, "args": args}, object())
    )
    output = io.StringIO()
    stdout = electron_bridge.sys.stdout
    electron_bridge.sys.stdout = output
    try:
        electron_bridge.write_line(response)
    finally:
        electron_bridge.sys.stdout = stdout
    lines = output.getvalue().splitlines()
    assert len(lines) == 1
    return json.loads(lines[0])


@pytest.fixture
def plan(request):
    ProjectsService()
    project = _through_bridge("projects.create_project", {"name": f"T-517 {request.node.name}"})["result"]
    created = _through_bridge("projects.project_doc_write", {
        "project_id": project["id"], "kind": "plans", "slug": "work", "content": "# Work plan\n",
    })
    assert created["ok"] is True, created
    path = _project_doc_path(project["id"], "plans", "work")
    return project["id"], path


def _read(project_id: str) -> dict:
    return _through_bridge("projects.project_doc_read", {"project_id": project_id, "kind": "plans", "slug": "work"})


def _write(project_id: str, content: str) -> dict:
    return _through_bridge("projects.project_doc_write", {
        "project_id": project_id, "kind": "plans", "slug": "work", "content": content,
    })


def test_a_552_kb_plan_reads_whole_and_saves_every_byte(plan) -> None:
    project_id, path = plan
    original = _plan_text()
    path.write_bytes(original.encode("utf-8"))

    read = _read(project_id)
    assert read["ok"] is True
    assert read["result"]["content"] == original
    assert count_transport_truncation_markers(read["result"]["content"]) == 0

    edited = "plain edit\n" + read["result"]["content"]
    saved = _write(project_id, edited)
    assert saved["ok"] is True, saved
    on_disk = path.read_text(encoding="utf-8")
    assert on_disk == edited
    assert on_disk.endswith(TAIL)
    assert len(on_disk.encode("utf-8")) == 552_029 + len("plain edit\n")


def test_a_plan_over_the_whole_text_ceiling_is_refused_visibly(plan, monkeypatch) -> None:
    project_id, path = plan
    original = _plan_text()
    path.write_bytes(original.encode("utf-8"))
    monkeypatch.setattr(electron_bridge, "MAX_BRIDGE_WHOLE_TEXT_CHARS", 100_000)

    read = _read(project_id)
    assert read["ok"] is False
    assert "whole file" in read["error"]
    assert path.read_text(encoding="utf-8") == original


def test_the_docs_writer_refuses_a_shortened_plan(plan) -> None:
    project_id, path = plan
    original = _plan_text()
    path.write_bytes(original.encode("utf-8"))
    # Bob's control: the old wire shape (preview plus note) with an edit prepended.
    shortened = "plain edit\n" + original[:500_000] + transport_truncation_marker(len(original) - 500_000)

    refused = _write(project_id, shortened)
    assert refused["ok"] is False
    assert "shortened preview" in refused["error"]
    assert path.read_text(encoding="utf-8") == original


def test_the_docs_writer_still_saves_a_plan_that_quotes_the_note(plan) -> None:
    project_id, path = plan
    quoting = "# Notes\n" + transport_truncation_marker(7) + "\nend\n"
    path.write_bytes(quoting.encode("utf-8"))
    saved = _write(project_id, quoting + "more\n")
    assert saved["ok"] is True, saved
    assert path.read_text(encoding="utf-8") == quoting + "more\n"


def test_file_manager_ui_writes_refuse_a_shortened_text(tmp_path) -> None:
    target = tmp_path / "plan.md"
    original = _plan_text()
    target.write_text(original, encoding="utf-8")
    shortened = original[:500_000] + transport_truncation_marker(len(original) - 500_000)

    with pytest.raises(RuntimeError, match="shortened preview"):
        _refuse_shortened_text("write", {"path": str(target), "content": shortened})
    with pytest.raises(RuntimeError, match="shortened preview"):
        _refuse_shortened_text("write", {"path": "relative/plan.md", "content": shortened})
    # The whole text, and a file that already quotes the note, still write.
    _refuse_shortened_text("write", {"path": str(target), "content": original + "x"})
    quoting = tmp_path / "log.md"
    quoting.write_text("a" + transport_truncation_marker(3), encoding="utf-8")
    _refuse_shortened_text("write", {"path": str(quoting), "content": "a" + transport_truncation_marker(3) + "b"})
    _refuse_shortened_text("read", {"path": str(target), "content": shortened})
