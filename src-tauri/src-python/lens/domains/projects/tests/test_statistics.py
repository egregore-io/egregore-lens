"""Project statistics from persisted Board records."""
import json
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from lens.domains.projects import statistics
from lens.schemas.projects import ProjectStatisticsResult
from lens.stores import scaffold_cache
from lens.stores.action_board_schema import ensure_action_board_schema


@pytest.fixture
def board(tmp_path, monkeypatch):
    monkeypatch.setattr(scaffold_cache, "UI_CACHE_DB_PATH", tmp_path / "ui-cache.sqlite3")
    now = datetime(2026, 3, 10, 12, tzinfo=ZoneInfo("America/New_York")).timestamp()
    monkeypatch.setattr(statistics, "time", type("Clock", (), {"time": lambda: now}))
    with statistics._read_connection() as conn:
        ensure_action_board_schema(conn)
        conn.executemany("INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,?,?)",
                         [(p, p, now, now) for p in ("a", "b")])
        for n, scope, parent, idea, closed in [
            (1, "a", None, False, now), (2, "b", None, False, now),
            (3, "a", "1", False, now), (4, "a", None, True, now),
            (5, "a", None, False, None),
        ]:
            conn.execute("""INSERT INTO action_items(id,ref_number,project_id,parent_id,title,status,
                priority,item_json,created_at,updated_at,completed_at)
                VALUES (?,?,?,?,'Title','done','none',?,?,?,?)""",
                (str(n), n, scope, parent, json.dumps({"idea": idea}), now - 8 * 86400, now, closed))
        conn.execute("""INSERT INTO board_items(id,project_id,type,title,status,created_at,updated_at)
            VALUES ('1','a','ticket','Title','done',?,?), ('5','a','ticket','Other','done',0,0)""", (now - 8 * 86400, now))
        conn.commit()
        yield conn, now


def test_scope_dates_and_repeat_reviews(board):
    conn, now = board
    for i, (item, kind, at) in enumerate([
        ("1", "started", now - 7200), ("1", "started", now - 3600),
        ("1", "held", now - 3000), ("1", "passed", now - 600),
        ("2", "passed", now), ("1", "held", now - 9 * 86400),
    ]):
        conn.execute("""INSERT INTO action_item_updates(id,item_id,kind,body,author,source,created_at)
             VALUES (?,?,?,'Update','tester','ui',?)""", (str(i), item, kind, at))
    conn.commit()
    result = ProjectStatisticsResult.model_validate(statistics.project_statistics("a", 7, "America/New_York"))
    assert result.start_ms == datetime(2026, 3, 4, tzinfo=ZoneInfo("America/New_York")).timestamp() * 1000
    assert (result.total, result.missing) == (2, 1)
    assert [(t.ref, t.opened_ms, t.cycle_minutes) for t in result.tickets] == [("T-1", None, 120)]
    assert [r.verdict for r in result.reviews] == ["held", "passed"]
    assert len(statistics.project_statistics("a", 14)["tickets"]) == 2


def test_build_deduplication_interruption_and_bounds(board, monkeypatch):
    conn, now = board
    for i, (run, status) in enumerate([("r1", "failed"), ("r1", "passed"), ("r2", "cancelled")]):
        conn.execute("""INSERT INTO board_links(id,from_id,to_type,to_ref,kind,state,metadata_json,created_at,updated_at)
             VALUES (?,?,'build_run',?,'built_by','active',?,?,?)""",
             (str(i), '5' if i == 0 else '1', run, json.dumps({"status": status}), now - 4 + i, now))
    conn.commit()
    result = statistics.project_statistics("a")
    assert [(b["run_id"], b["status"]) for b in result["builds"]] == [("r1", "passed"), ("r2", "interrupted")]
    monkeypatch.setattr(statistics, "_LIMIT", 1)
    assert statistics.project_statistics("a")["partial"]
    with pytest.raises(ValueError):
        statistics.project_statistics("unknown")
    with pytest.raises(ValueError):
        statistics.project_statistics("a", 30)
