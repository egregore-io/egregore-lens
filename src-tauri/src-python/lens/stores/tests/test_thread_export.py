"""Exercise the legacy reader with disposable Lens stores only."""
from __future__ import annotations

import json
import sqlite3
from contextlib import closing

import pytest

from lens.stores import file_reviews
from lens.stores.comment_threads_migration import CURRENT_OBJECTS
from lens.stores.file_comments_schema import ensure_file_comments_schema
from lens.stores.ref_counters import REF_COUNTERS_STEP
from lens.stores.thread_export import export_open_threads


@pytest.fixture
def db():
    with closing(sqlite3.connect(":memory:")) as conn:
        for _, _, sql in (REF_COUNTERS_STEP, *CURRENT_OBJECTS):
            conn.execute(sql)
        yield conn


def thread(db, ref, kind="task", key="task", state="open"):
    subject = json.dumps({"kind": kind, "v": 1, "quote": "old passage"})
    db.execute(
        "INSERT INTO comment_threads VALUES (?,?,?,1,?,?,NULL,NULL,?,1,?)",
        (f"t{ref}", ref, kind, key, subject, state, 9 if state == "closed" else None),
    )


def test_snapshot_is_read_only_preserves_author_and_number_order_and_ignores_closed(db, tmp_path):
    ensure_file_comments_schema(db)
    thread(db, 60, state="closed")
    thread(db, 8)
    thread(db, 1)
    db.execute("INSERT INTO ref_counters VALUES ('thread', 9)")
    for tid in ("t60", "t8", "t1"):
        db.execute("INSERT INTO comment_thread_recipients VALUES (?,?, 'p','agent','gw','a',0,1)", (tid, tid))
        db.execute("""INSERT INTO comment_entries
            (id,thread_id,number,kind,author_type,author_id,author_label,source,relay_provider_id,
             relay_message_id,body,created_at)
            VALUES (?,?,2,'reply','agent','a','Alice','relay','lens.nexus',?,'  ok ☀',1.25)""", (tid+"r", tid, tid))
        db.execute("""INSERT INTO comment_entries
            (id,thread_id,number,kind,author_type,author_id,author_label,source,body,created_at)
            VALUES (?,?,1,'ask','user','u','Writer','local_user',?,2)""", (tid, tid, "  one\r\ntwo\n"))
        db.execute("""INSERT INTO comment_entry_recipients
            (id,entry_id,origin,thread_recipient_id,project_id,kind,source,target_id,admitted_at)
            VALUES (?,?,'thread',?,'p','agent','gw','a',2)""", (tid, tid, tid))
        db.execute("INSERT INTO comment_entry_receipts VALUES (?,?,2,'failed',NULL,NULL,'',1)", (tid+"failed", tid))
        db.execute("INSERT INTO comment_entry_receipts VALUES (?,?,1,'accepted_by_bus','lens.nexus',?,'',3)", (tid, tid, tid))
        db.execute("INSERT INTO comment_superseded_snapshots VALUES (?,?,'old',4)", (tid, tid))
        db.execute("INSERT INTO comment_dispatch_claims VALUES (?,'never-replay',NULL,1,2)", (tid,))
    db.commit()
    path = tmp_path / "copy.sqlite3"
    with closing(sqlite3.connect(path)) as copy:
        db.backup(copy)
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as copy:
        copy.execute("PRAGMA query_only=ON")
        packet = export_open_threads(copy)
        assert not copy.in_transaction
        assert packet == json.loads(json.dumps(packet, allow_nan=False)) == export_open_threads(copy)
    assert packet["highWater"] == 60
    rows = packet["tables"]
    assert [r["ref_number"] for r in rows["comment_threads"]] == [1, 8]
    assert [r["id"] for r in rows["comment_entries"]] == ["t1", "t1r", "t8", "t8r"]
    ask, reply = rows["comment_entries"][:2]
    assert ask["body"] == "  one\r\ntwo\n"
    assert (reply["body"], reply["author_id"], reply["author_label"], reply["source"], reply["created_at"]) == (
        "  ok ☀", "a", "Alice", "relay", 1.25,
    )
    assert [r["removed_at"] for r in rows["comment_thread_recipients"]] == [1, 1]
    assert [r["entry_id"] for r in rows["comment_entry_recipients"]] == ["t1", "t8"]
    assert [r["number"] for r in rows["comment_entry_receipts"]] == [1, 2, 1, 2]
    assert [r["entry_id"] for r in rows["comment_superseded_snapshots"]] == ["t1", "t8"]
    assert not set(rows).intersection({"comment_dispatch_claims", "comment_entry_admissions",
                                      "comment_reply_capabilities", "lens_store_identity"})


def test_keeps_open_anchors_and_quotes_all_saved_versions_and_the_highest_pin_number(db):
    ensure_file_comments_schema(db)
    file_reviews.ensure(db)
    for n, path in [(1, "/closed"), (2, "/open"), (3, "/open")]:
        state = "closed" if n == 1 else "open"
        thread(db, n, "file", path, state)
        thread(db, n+10, "file_mark", path, state)
        db.execute("INSERT INTO file_comment_anchors VALUES (?,?,1,1,'drifted',NULL,2,3)", (f"t{n}", path))
        db.execute("INSERT OR IGNORE INTO file_comment_baselines VALUES (?,'h','abc',3,1797007805369322598,1)", (path,))
        db.execute("INSERT INTO review_marks VALUES (?,?,?,NULL,NULL,NULL,0)", (f"t{n+10}", path, n))
        db.execute("INSERT INTO review_repeat VALUES (?,1)", (f"t{n+10}",))
        db.execute("INSERT INTO review_send_versions VALUES (?,1,1,'h')", (f"t{n+10}",))
        db.execute("INSERT OR IGNORE INTO review_documents VALUES (?,'h','s',NULL)", (path,))
        db.execute("""INSERT OR IGNORE INTO review_versions(path,number,hash,blob,author,created_at,edits)
            VALUES (?,1,'h','b','Writer',1,'[]')""", (path,))
    db.execute("INSERT INTO review_marks VALUES ('t11x','/open',9,NULL,NULL,NULL,0)")
    for sid, tid in (("s1", "t12"), ("s2", None), ("s3", "t11"), ("s4", "deleted")):
        db.execute("""INSERT INTO review_suggestions(id,path,thread_id,author,base_hash,kind,page,created_at,updated_at)
            VALUES (?,'/open',?,'Writer','b','note',1,1,1)""", (sid, tid))
    thread(db, 14, "file_mark", "/lost")
    rows = export_open_threads(db)["tables"]
    assert [r["ref_number"] for r in rows["comment_threads"]] == [2, 3, 12, 13, 14]
    assert json.loads(rows["comment_threads"][-1]["subject_json"])["quote"] == "old passage"
    assert [r["state"] for r in rows["file_comment_anchors"]] == ["drifted", "drifted"]
    assert [r["mtime_ns"] for r in rows["file_comment_baselines"]] == ["1797007805369322598"]
    for key in ("review_marks", "review_repeat", "review_send_versions"):
        assert [r["thread_id"] for r in rows[key]] == ["t12", "t13"]
    for key in ("review_documents", "review_versions"):
        assert [r["path"] for r in rows[key]] == ["/closed", "/open"]
    assert [r["highest_mark_number"] for r in rows["review_documents"]] == [1, 9]
    assert [r["id"] for r in rows["review_suggestions"]] == ["s1", "s2", "s4"]


def test_keeps_deleted_aliases_and_never_commits_or_rolls_back_outer_work(db):
    assert export_open_threads(db)["highWater"] == 0
    db.execute("INSERT INTO ref_counters VALUES ('thread', 123)")
    assert export_open_threads(db)["highWater"] == 123
    assert db.in_transaction
    db.execute("UPDATE ref_counters SET value=9007199254740992")
    with pytest.raises(ValueError, match="counter"):
        export_open_threads(db)
    assert db.in_transaction
    db.rollback()
    assert export_open_threads(db)["highWater"] == 0


def test_compare_readback_by_identity_order_and_verbatim_content():
    from copy import deepcopy
    from lens.stores.thread_export import compare_open_threads

    rows = {
        "comment_threads": [{"id": "one", "ref_number": 9}, {"id": "two", "ref_number": 10}],
        "comment_entries": [
            {"id": str(n), "thread_id": "one", "number": n, "body": "secret\r\n ",
             "author_type": "agent", "author_id": "a", "author_label": "A"} for n in (1, 2)
        ],
    }
    packet = {"tables": rows}
    stored = deepcopy(rows)
    stored["comment_entries"].reverse()
    stored["comment_entries"][0]["address"] = "TH-9:002"
    assert compare_open_threads(packet, stored)["ok"]
    for key, field in (("body", "text"), ("author_label", "authors"), ("author_id", "authors"),
                       ("author_type", "authors"), ("id", "entries"), ("thread_id", "entries")):
        changed = deepcopy(stored)
        changed["comment_entries"][0][key] += " "
        report = compare_open_threads(packet, changed)
        assert not report["ok"] and report["differences"][field] and "secret" not in str(report)
    stored["comment_threads"].pop()
    stored["comment_entries"].pop()
    report = compare_open_threads(packet, stored)
    assert not report["ok"]
    assert report["before"] == {"discussions": 2, "entries": 2}
    assert report["after"] == {"discussions": 1, "entries": 1}
