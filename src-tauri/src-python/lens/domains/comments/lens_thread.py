"""Read an Action Board discussion or a file comment, or append an agent's reply.

    python3 -I lens_thread.py history T-63/TH-1
    python3 -I lens_thread.py --home /path/to/data reply T-63/TH-1 --who bea < reply.txt
    python3 -I lens_thread.py history D-12/TH-9     # a discussion of a decision
    python3 -I lens_thread.py history TH-7          # a comment made in the file reader

Messages carry the least they can: the entry (``id``, ``type``, ``seq``,
``content``), for a file comment ``at`` (``/abs/path:5-7``, ``(drifted)`` when
the text is gone or heavily rewritten), the ``history`` command, and on the
first message the ``reply`` command. ``history`` prints the whole context
first: for a file comment ``path``, ``start_line``/``end_line`` (where the
commented text is now), ``block``, ``anchor`` (the commented source lines),
``quote`` (the selected words) and ``drifted``; and always ``reply``. Then one
line per entry. Older messages that carried all of this still work.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

# -I excludes the script directory. Load only the installed tree's stdlib
# storage modules, even when the caller's cwd or PYTHONPATH points elsewhere.
if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from lens.appspace import resolve_lens_data_home
from lens.stores.comment_replies import SCRIPT_PROVIDER_ID, append_agent_reply
from lens.stores.comment_threads_v2_migration import recognise_state

MAX_BODY_CHARS = 8000
TASK_SOURCE = "action-board"
FILE_SOURCE = "file-reader"
#: What a file comment's reply may echo of what it points at (never stored):
#: ``at`` from today's messages, the rest from messages sent before.
FILE_LOCATION_FIELDS = ("at", "path", "start_line", "end_line", "block", "anchor", "quote", "drifted")


def source_for(subject_type: str) -> str:
    return FILE_SOURCE if subject_type == "file" else TASK_SOURCE


def pointer(location: dict[str, object]) -> str:
    """One line naming what a file comment points at: ``/abs/path:5-7``."""
    start, end = location["start_line"], location["end_line"]
    lines = f"{start}" if start == end else f"{start}-{end}"
    return f"{location['path']}:{lines}" + (" (drifted)" if location.get("drifted") else "")


def commands(discussion_id: str, home: Path) -> dict[str, str]:
    """The exact reply and history command lines for one discussion."""
    command = ["python3", "-I", str(Path(__file__).resolve()), "--home", str(home.resolve())]
    return {
        "reply": shlex.join([*command, "reply", discussion_id]) + ' "<your reply>"',
        "history": shlex.join([*command, "history", discussion_id]),
    }


def encode_message(discussion_id: str, subject_type: str, seq: int, content: str,
                   *, speaker: str | None = None, home: Path | None = None,
                   location: dict[str, object] | None = None) -> str:
    """A message carries the least it can: the entry and a one-line pointer.

    Everything else (the anchor, quote and block of a file comment, the earlier
    entries, the reply command) comes from ``history`` on demand. With ``home``
    every message names that one history command, so an agent without the Lens
    skill can always find its way; the first message also names the reply
    command, so it can answer straight away.
    """
    payload: dict[str, object] = {"id": discussion_id, "type": subject_type, "seq": seq, "content": content}
    if location:
        payload["at"] = pointer(location)
    if home is not None:
        lines = commands(discussion_id, home)
        if seq == 0:
            payload["reply"] = lines["reply"]
        payload["history"] = lines["history"]
    message = {
        "type": "message-thread",
        "source": source_for(subject_type),
        "payload": payload,
    }
    if speaker is not None:
        message["speaker"] = speaker
    return json.dumps(message, ensure_ascii=False, separators=(",", ":"))


def lookup_thread(conn: sqlite3.Connection, discussion_id: str) -> tuple[str, str] | None:
    """``T-<n>/TH-<m>`` names a task's discussion, ``D-<n>/TH-<m>`` a
    decision's; ``TH-<m>`` a file comment. Each resolves only to a thread
    about that kind of subject, whose record still exists."""
    refs = re.fullmatch(r"T-([1-9][0-9]*)/TH-([1-9][0-9]*)", discussion_id)
    if refs:
        return conn.execute(
            """SELECT t.id, t.subject_kind FROM comment_threads t
               JOIN action_items i ON t.subject_key = i.id AND t.subject_kind = 'task'
               WHERE i.ref_number = ? AND t.ref_number = ?""",
            refs.groups(),
        ).fetchone()
    decision_refs = re.fullmatch(r"D-([1-9][0-9]*)/TH-([1-9][0-9]*)", discussion_id)
    if decision_refs:
        return conn.execute(
            """SELECT t.id, t.subject_kind FROM comment_threads t
               JOIN action_decisions d ON t.subject_key = d.id AND t.subject_kind = 'decision'
               WHERE d.ref_number = ? AND t.ref_number = ?""",
            decision_refs.groups(),
        ).fetchone()
    file_ref = re.fullmatch(r"TH-([1-9][0-9]*)", discussion_id)
    if not file_ref:
        return None
    return conn.execute(
        "SELECT id, subject_kind FROM comment_threads WHERE ref_number = ? AND subject_kind = 'file'",
        file_ref.groups(),
    ).fetchone()


def file_location(conn: sqlite3.Connection, thread_id: str) -> dict[str, object] | None:
    """What a file comment points at, with the lines where its text is now."""
    row = conn.execute(
        """SELECT t.subject_json, a.start_line, a.end_line, a.state FROM comment_threads t
           LEFT JOIN file_comment_anchors a ON a.thread_id = t.id
           WHERE t.id = ? AND t.subject_kind = 'file'""",
        (thread_id,),
    ).fetchone()
    try:
        subject = json.loads(row[0]) if row is not None else None
    except ValueError:
        subject = None
    if not isinstance(subject, dict):
        return None
    location: dict[str, object] = {
        "path": subject["path"],
        "start_line": int(row[1] if row[1] is not None else subject["startLine"]),
        "end_line": int(row[2] if row[2] is not None else subject["endLine"]),
        "block": subject["block"],
        "anchor": subject["anchor"],
    }
    if "quote" in subject:
        location["quote"] = subject["quote"]
    if row[3] == "drifted":
        location["drifted"] = True
    return location


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, help="Lens data home")
    parser.add_argument("--who", help="replying agent (default: NEXUS_NAME)")
    parser.add_argument("command", choices=("history", "reply"))
    parser.add_argument("id")
    parser.add_argument("text", nargs="?", help="reply text (default: UTF-8 stdin)")
    args = parser.parse_intermixed_args()
    replying = args.command == "reply"
    if not replying and (args.text is not None or args.who is not None):
        parser.error("text and --who are for reply only")
    try:
        if replying:
            who = (args.who if args.who is not None else os.environ.get("NEXUS_NAME", "")).strip()
            if not who or len(who) > 120 or re.search(r"[\x00-\x1f\x7f-\x9f]", who):
                raise ValueError("Provide an agent name with --who or NEXUS_NAME.")
            # Collect stdin before taking the same writer lock Lens uses.
            body = args.text
            if body is None:
                body = sys.stdin.buffer.read(4 * MAX_BODY_CHARS + 1).decode("utf-8")
            if not body.strip() or len(body) > MAX_BODY_CHARS or re.search(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]", body):
                raise ValueError("Reply text must be 1 to 8000 characters of nonblank plain text.")
        path = (args.home or resolve_lens_data_home()).expanduser() / "cache" / "ui-cache.sqlite3"
        uri = path.absolute().as_uri() + ("?mode=rw" if replying else "?mode=ro")
        with closing(sqlite3.connect(uri, uri=True, timeout=10)) as conn, conn:
            # Match projects.action_items._write_transaction; lock before resolving refs/number.
            conn.execute("BEGIN IMMEDIATE" if replying else "BEGIN")
            if replying and recognise_state(conn).state != "v2":
                raise ValueError("Action Board comment store unavailable.")
            thread = lookup_thread(conn, args.id)
            if thread is None:
                raise ValueError("Unknown Action Board thread.")
            thread_id, subject_type = thread
            if not replying:
                location = file_location(conn, thread_id) if subject_type == "file" else None
                # First line: the whole context and the reply command; then
                # the entries, each as small as a delivered message.
                home = (args.home or resolve_lens_data_home()).expanduser()
                print(json.dumps({"thread": args.id, "type": subject_type, **(location or {}),
                                  "reply": commands(args.id, home)["reply"]},
                                 ensure_ascii=False, separators=(",", ":")))
                rows = conn.execute(
                    """SELECT number - 1, author_id, body FROM comment_entries
                       WHERE thread_id = ? ORDER BY number""", (thread_id,),
                )
                for seq, speaker, content in rows:
                    print(encode_message(args.id, subject_type, seq, content, speaker=speaker, location=location))
                return 0
            state, = conn.execute("SELECT state FROM comment_threads WHERE id = ?", (thread_id,)).fetchone()
            if state != "open":
                raise ValueError("Action Board thread is closed.")
            if not append_agent_reply(conn, thread_id, who, who, body, provider_id=SCRIPT_PROVIDER_ID):
                raise ValueError("Could not append the Action Board reply.")
        print(f"Replied on {args.id}.")
        return 0
    except (sqlite3.Error, OSError, UnicodeError, RuntimeError, KeyError, TypeError):
        print("Could not access the Action Board discussion or reply text.", file=sys.stderr)
        return 1
    except ValueError as exc:
        print(exc, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
