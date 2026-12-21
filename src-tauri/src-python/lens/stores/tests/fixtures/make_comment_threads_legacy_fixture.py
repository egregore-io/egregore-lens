"""Generate ``comment_threads_legacy_populated.sqlite3`` from the revision 1 comment code.

Run ONLY against a tree whose comment store is still C39 revision 1 (main at
37891824), in an isolated process whose Lens data home is a throwaway
directory. It never reads or writes a real data home: it refuses to run unless
``LENS_DATA_HOME`` is set and is not under ``~/.local``.

    python lens/stores/tests/fixtures/make_comment_threads_legacy_fixture.py OUT.sqlite3

The rows go through the real revision 1 verbs (projects, tasks, threads, comments,
recipients, admission and receipts), plus one relay reply inserted directly,
which revision 1 allows but no revision 1 verb writes. The file is a page-level copy (rowids
kept) in rollback-journal mode, so it is one self-contained file; the project
home path is replaced with a neutral ``/fixture/...`` path.
"""
from __future__ import annotations

import asyncio
import os
import sqlite3
import sys
import time
from pathlib import Path


def _refuse_real_data_home() -> Path:
    raw = os.environ.get("LENS_DATA_HOME")
    if not raw:
        raise SystemExit("LENS_DATA_HOME must point at a throwaway directory")
    home = Path(raw).resolve()
    real = Path(os.path.expanduser("~")).resolve()
    if str(home).startswith(str(real / ".local")):
        raise SystemExit(f"refusing to use a real data home: {home}")
    return home


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def main(out: Path) -> None:
    _refuse_real_data_home()
    import lens.domains.comments.threads as threads
    import lens.domains.projects.action_items as items
    import lens.domains.projects.crud as crud
    from lens.schemas import (
        ActionItem,
        ActionItemCreateArgs,
        CommentAdmissionArgs,
        CommentEntryAppendArgs,
        CommentReceiptArgs,
        CommentRecipientAddArgs,
        CommentRecipientRemoveArgs,
        CommentThreadOpenArgs,
        CommentThreadStateArgs,
        CreateProjectArgs,
    )
    from lens.stores import scaffold_cache as sc

    for module in (threads, items, crud):
        module.emit_change = lambda *a, **k: None
    handle = object()

    sql = sc._connect_ui_cache_db()
    columns = {row[1] for row in sql.execute("PRAGMA table_info(comment_entries)")}
    sql.close()
    if "metadata_json" in columns:
        raise SystemExit("this tree is not C39 v1; run the generator against main 37891824")

    project = _run(crud.create_project_impl(CreateProjectArgs(name="Fixture project"), handle))
    now = int(time.time() * 1000)
    task = _run(items.action_item_create_impl(ActionItemCreateArgs(item=ActionItem(
        id="", title="Fixture task", egregoreProjectId=project.id, createdAt=now, updatedAt=now,
    )), handle))
    loose = _run(items.action_item_create_impl(ActionItemCreateArgs(item=ActionItem(
        id="", title="Loose fixture task", createdAt=now, updatedAt=now,
    )), handle))

    def ident(target: str) -> dict:
        return {"project_id": project.id, "kind": "nexus-agent",
                "source": "http://127.0.0.1:8765", "target_id": target}

    on_task = _run(threads.comment_thread_open_impl(CommentThreadOpenArgs(
        subject={"kind": "task", "v": 1, "taskId": task.id},
        title="Release checklist",
        recipients=[ident("planner"), ident("builder")],
    ), handle))
    on_file = _run(threads.comment_thread_open_impl(CommentThreadOpenArgs(
        subject={
            "kind": "file_range", "v": 1, "projectId": project.id, "path": "docs/plan.md",
            "range": {"startLine": 3, "startColumn": 0, "endLine": 4, "endColumn": 12},
            "quote": "Build only the storage.", "headingPath": ["Plan", "Shape"],
        },
    ), handle))
    on_loose = _run(threads.comment_thread_open_impl(CommentThreadOpenArgs(
        subject={"kind": "task", "v": 1, "taskId": loose.id},
    ), handle))

    def append(thread_id: str, kind: str, body: str):
        return _run(threads.comment_entry_append_impl(
            CommentEntryAppendArgs(thread_id=thread_id, kind=kind, body=body), handle))

    append(on_task.id, "note", "First note")
    ask = append(on_task.id, "ask", "Can you check the tarball?\n\tline two")
    append(on_task.id, "system", "Moved to Daemon")
    append(on_file.id, "note", "Quote is stale — résumé ✓")
    append(on_loose.id, "note", "Loose note")

    recipients = {r.recipient.target_id: r for r in _run(threads.comment_recipients_list_impl(
        threads.CommentRecipientsListArgs(thread_id=on_task.id), handle)).recipients}
    _run(threads.comment_recipient_remove_impl(CommentRecipientRemoveArgs(
        thread_id=on_task.id, recipient_id=recipients["builder"].id), handle))
    carol = _run(threads.comment_recipient_add_impl(CommentRecipientAddArgs(
        thread_id=on_task.id, recipient=ident("carol")), handle))
    snapshot = _run(threads.admit_comment_for_delivery(CommentAdmissionArgs(entry_id=ask.id, recipients=[
        {"thread_recipient_id": recipients["planner"].id, "agent_id": "agent-planner", "session_id": "s-1"},
        {"thread_recipient_id": carol.id},
    ]), handle))
    by_target = {s.recipient.target_id: s for s in snapshot}
    for state, kwargs in (
        ("not_sent", {"detail": "no gateway"}),
        ("accepted_by_bus", {"provider_id": "lens.nexus", "message_id": "m-1"}),
    ):
        _run(threads.record_comment_receipt(CommentReceiptArgs(
            entry_recipient_id=by_target["planner"].id, state=state, **kwargs), handle))
    _run(threads.record_comment_receipt(CommentReceiptArgs(
        entry_recipient_id=by_target["carol"].id, state="failed", detail="unreachable"), handle))

    conn = sc._connect_ui_cache_db()
    try:
        conn.execute(
            """
            INSERT INTO comment_entries (id, thread_id, number, kind, author_type, author_id,
                author_label, source, relay_provider_id, relay_message_id, body, created_at)
            VALUES ('relay-fixture-1', ?, 2, 'reply', 'agent', 'planner', 'Planner', 'relay',
                'lens.nexus', 'm-relay-1', 'Done.', ?)
            """,
            (on_file.id, time.time()),
        )
        conn.commit()
    finally:
        conn.close()
    _run(threads.comment_thread_close_impl(CommentThreadStateArgs(thread_id=on_file.id), handle))

    source = sc._connect_ui_cache_db()
    source.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists():
        out.unlink()
    target = sqlite3.connect(out)
    source.backup(target)
    source.close()
    target.execute("PRAGMA journal_mode=DELETE")
    # The project home row records this run's temporary path; replace it with
    # a neutral one (secure_delete zeroes the old bytes) so no host path ships.
    target.execute("PRAGMA secure_delete=ON")
    target.execute(
        "UPDATE project_resources SET uri = 'file:///fixture/lens/projects/' || project_id,"
        " path = '/fixture/lens/projects/' || project_id"
    )
    target.commit()
    counts = {
        table: target.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
        for table in ("comment_threads", "comment_thread_recipients", "comment_entries",
                      "comment_entry_recipients", "comment_entry_receipts")
    }
    target.close()
    print("wrote", out.name, counts)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    main(Path(sys.argv[1]))
