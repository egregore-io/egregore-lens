"""Read an Action Board discussion or format a reply from stdin.

    python3 -I lens_thread.py history T-63/TH-1
    python3 -I lens_thread.py reply T-63/TH-1 < reply.txt
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from contextlib import closing
from pathlib import Path


def encode_message(discussion_id: str, subject_type: str, seq: int, content: str,
                   *, speaker: str | None = None) -> str:
    message = {
        "type": "message-thread",
        "source": "action-board",
        "payload": {"id": discussion_id, "type": subject_type, "seq": seq, "content": content},
    }
    if speaker is not None:
        message["speaker"] = speaker
    return json.dumps(message, ensure_ascii=False, separators=(",", ":"))


def _data_home() -> Path:
    # Match lens.appspace.resolve_lens_data_home without importing Lens under -I.
    override = os.environ.get("LENS_DATA_HOME") or os.environ.get("EGREGORE_LENS_DATA_HOME")
    if override:
        return Path(override).expanduser()
    xdg = os.environ.get("XDG_DATA_HOME")
    base = Path(xdg).expanduser() if xdg else Path.home() / ".local" / "share"
    return base / "egregore-lens"


def lookup_thread(conn: sqlite3.Connection, discussion_id: str) -> tuple[str, str] | None:
    refs = re.fullmatch(r"T-([1-9][0-9]*)/TH-([1-9][0-9]*)", discussion_id)
    if not refs:
        return None
    return conn.execute(
        """SELECT t.id, t.subject_kind FROM comment_threads t
           JOIN action_items i ON t.subject_key = i.id AND t.subject_kind = 'task'
           WHERE i.ref_number = ? AND t.ref_number = ?""",
        refs.groups(),
    ).fetchone()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("history", "reply"))
    parser.add_argument("id")
    args = parser.parse_args()
    try:
        path = _data_home() / "cache" / "ui-cache.sqlite3"
        uri = path.absolute().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True)) as conn:
            conn.execute("BEGIN")
            thread = lookup_thread(conn, args.id)
            if thread is None:
                print("Unknown Action Board thread.", file=sys.stderr)
                return 1
            thread_id, subject_type = thread
            if args.command == "history":
                rows = conn.execute(
                    """SELECT number - 1, author_id, body FROM comment_entries
                       WHERE thread_id = ? ORDER BY number""", (thread_id,),
                ).fetchall()
                for seq, speaker, content in rows:
                    print(encode_message(args.id, subject_type, seq, content, speaker=speaker))
                return 0
            # Store numbers start at one. The highest number is the next wire seq.
            seq, = conn.execute(
                "SELECT COALESCE(MAX(number), 0) FROM comment_entries WHERE thread_id = ?",
                (thread_id,),
            ).fetchone()
        content = sys.stdin.buffer.read().decode("utf-8")
        print(encode_message(args.id, subject_type, seq, content))
        return 0
    except (sqlite3.Error, OSError, UnicodeError, RuntimeError):
        print("Could not read the Action Board discussion or reply text.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
