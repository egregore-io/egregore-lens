"""Regression tests for T-1485: zero Pydantic schema warnings and stdlib-only agent scripts."""
from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest
from pydantic import TypeAdapter

SRC_PYTHON = Path(__file__).resolve().parents[4]


def test_importing_lens_schemas_emits_no_pydantic_warnings() -> None:
    proc = subprocess.run(
        [
            sys.executable,
            "-W",
            "error::UserWarning",
            "-c",
            "import lens.schemas, lens.schemas.scaffolds, lens.schemas.sessions, lens.cli",
        ],
        capture_output=True,
        text=True,
        env={"PYTHONPATH": str(SRC_PYTHON)},
        check=False,
    )
    assert proc.returncode == 0, f"stderr:\n{proc.stderr}"
    assert proc.stderr == ""


def test_schema_wire_key_preserved_across_all_ten_result_models() -> None:
    from lens.schemas.scaffolds import InvokeScaffoldResult, ScaffoldStateResult, ScaffoldStatesResult
    from lens.schemas.sessions import (
        AguiHistoryResult,
        AppliedFileRestoreResult,
        FileVersionReadResult,
        FileVersionRef,
        FileVersionsResult,
        PreparedFileRestoreResult,
        SessionArtifactsResult,
        SessionToolsResult,
    )

    ref = FileVersionRef(file_id="f1", branch_id="b1", revision=1, record_id="rec_1")
    cases = [
        (ScaffoldStateResult, {"session_id": "s1", "scaffold_key": "k1"}, "lens.scaffold_state.v1"),
        (ScaffoldStatesResult, {"session_id": "s1"}, "lens.scaffold_states.v1"),
        (InvokeScaffoldResult, {"ok": True}, "lens.scaffold_control_result.v1"),
        (SessionToolsResult, {"session_id": "s1"}, "lens.session_tools.v1"),
        (SessionArtifactsResult, {"session_id": "s1"}, "lens.session_artifacts.v1"),
        (AguiHistoryResult, {}, "lens.agui_history.v1"),
        (FileVersionsResult, {"session_id": "s1", "path": "/a.py", "available": True}, "lens.file_versions.v1"),
        (
            FileVersionReadResult,
            {"session_id": "s1", "agent_id": "a1", "scope_id": "sc1", "path": "/a.py", "ref": ref, "exists": True},
            "lens.file_version_read.v1",
        ),
        (
            PreparedFileRestoreResult,
            {
                "session_id": "s1",
                "path": "/a.py",
                "candidate_id": "c1",
                "expected_target_checkpoint_id": "cp1",
                "expires_at_ms": 1000,
            },
            "lens.file_restore_candidate.v1",
        ),
        (
            AppliedFileRestoreResult,
            {"session_id": "s1", "path": "/a.py", "checkpoint_id": "cp1"},
            "lens.file_restore_applied.v1",
        ),
    ]
    for model_cls, kwargs, expected_schema in cases:
        inst = model_cls(**kwargs)
        dumped = inst.model_dump()
        assert dumped["schema"] == expected_schema
        assert "schema_version" not in dumped
        assert json.loads(inst.model_dump_json())["schema"] == expected_schema
        ta = TypeAdapter(model_cls)
        assert json.loads(ta.dump_json(inst))["schema"] == expected_schema
        assert ta.dump_python(inst)["schema"] == expected_schema
        custom = model_cls(**kwargs, schema="lens.custom.v9")
        assert custom.model_dump()["schema"] == "lens.custom.v9"
        validated = model_cls.model_validate({**dumped, "schema": "lens.validated.v2"})
        assert validated.model_dump()["schema"] == "lens.validated.v2"


@pytest.mark.parametrize(
    "script_rel",
    [
        "lens/domains/comments/lens_thread.py",
        "lens/domains/projects/lens_links.py",
    ],
)
def test_stdlib_agent_cli_scripts_run_without_pydantic_and_with_clean_stderr(script_rel: str) -> None:
    script = SRC_PYTHON / script_rel
    probe = (
        "import runpy, sys\n"
        "sys.modules['pydantic'] = None\n"
        "sys.modules['pydantic_core'] = None\n"
        f"sys.argv = [{str(script)!r}, '--help']\n"
        "try:\n"
        f"    runpy.run_path({str(script)!r}, run_name='__main__')\n"
        "except SystemExit as exc:\n"
        "    raise SystemExit(exc.code)\n"
    )
    proc = subprocess.run(
        [sys.executable, "-I", "-c", probe],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"{script_rel} failed without pydantic:\n{proc.stderr}"
    assert proc.stderr == ""


@pytest.mark.parametrize(
    "cmd",
    [
        [sys.executable, "-W", "error::UserWarning", "-m", "lens.cli", "--help"],
        [sys.executable, "-W", "error::UserWarning", str(SRC_PYTHON / "lens/domains/projects/lens_update.py"), "--help"],
    ],
)
def test_pydantic_cli_entrypoints_emit_empty_stderr(cmd: list[str]) -> None:
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        env={"PYTHONPATH": str(SRC_PYTHON)},
        check=False,
    )
    assert proc.returncode == 0, f"cmd={cmd} failed:\n{proc.stderr}"
    assert proc.stderr == ""


def test_board_lane_out_of_process_helpers_work_without_pydantic(tmp_path: Path) -> None:
    db_path = tmp_path / "cache" / "ui-cache.sqlite3"
    db_path.parent.mkdir(parents=True)
    probe = (
        "import sqlite3, sys\n"
        "from pathlib import Path\n"
        "sys.modules['pydantic'] = None\n"
        "sys.modules['pydantic_core'] = None\n"
        f"sys.path.insert(0, {str(SRC_PYTHON)!r})\n"
        "from lens.domains.projects import board_lane\n"
        f"conn = sqlite3.connect({str(db_path)!r})\n"
        "board_lane.ensure_out_of_process_schema(conn)\n"
        "with conn:\n"
        "    conn.execute('BEGIN IMMEDIATE')\n"
        "    board_lane.stage_out_of_process(conn, 'thread', 'th_1', {'change': 'created'}, event_type=board_lane.THREAD_CHANGED)\n"
        "conn.close()\n"
        f"board_lane.nudge_out_of_process(Path({str(tmp_path)!r}))\n"
    )
    proc = subprocess.run(
        [sys.executable, "-I", "-c", probe],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"stderr:\n{proc.stderr}"
    assert proc.stderr == ""
    with sqlite3.connect(db_path) as conn:
        rows = conn.execute("SELECT lane, envelope_json FROM lens_bus_queue").fetchall()
    assert len(rows) == 1
    lane, envelope_json = rows[0]
    assert lane == "lens.action-board/items"
    envelope = json.loads(envelope_json)
    assert envelope["key"] == "thread:th_1"
    assert envelope["type"] == "thread.changed"


def test_lazy_package_exports_remain_accessible() -> None:
    import lens.bus as bus_pkg
    import lens.domains.projects as projects_pkg
    import lens.plugin as plugin_pkg

    assert projects_pkg.ProjectsService.__name__ == "ProjectsService"
    for name in plugin_pkg.__all__:
        assert getattr(plugin_pkg, name) is not None
    for name in bus_pkg.__all__:
        assert getattr(bus_pkg, name) is not None
    with pytest.raises(AttributeError):
        getattr(projects_pkg, "DefinitelyDoesNotExist")
    with pytest.raises(AttributeError):
        getattr(plugin_pkg, "DefinitelyDoesNotExist")
    with pytest.raises(AttributeError):
        getattr(bus_pkg, "DefinitelyDoesNotExist")
