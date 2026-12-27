"""Find, open and read Action Board discussions, and append an agent's reply.

    python3 -I lens_thread.py list T-63                     # a ticket's discussions
    python3 -I lens_thread.py open T-63 "Rollout plan"      # start one; prints T-63/TH-4
    lens-cmd thread history T-63/TH-1
    lens-cmd --home /path/to/data thread reply T-63/TH-1 --who reader < reply.txt
    python3 -I lens_thread.py list D-12                     # a decision's discussions
    lens-cmd thread history D-12/TH-9             # a discussion of a decision
    lens-cmd thread history TH-7                  # a comment made in the file reader

``list`` prints one tab-separated line per discussion: its id, its state
(``closed (ticket done)`` when its ticket closed it), its title, its number
of entries, and when and by whom the last entry was written. ``open`` needs
a title. A ticket that is done or dropped, or a decision that is decided or
withdrawn, takes no new discussion and no reply: reopen it first.

Messages carry the least they can: the entry (``id``, ``type``, ``seq``,
``content``), for a file comment ``at`` (``/abs/path:5-7``, ``(drifted)`` when
the text is gone or heavily rewritten), the ``history`` command, and on the
first message the ``reply`` command. ``history`` prints the whole context
first: for a file comment ``path``, ``start_line``/``end_line`` (where the
commented text is now), ``block``, ``anchor`` (the commented source lines),
``quote`` (the selected words) and ``drifted``; and always ``reply``. Then one
line per entry. Older messages that carried all of this still work.

Errors are one line on stderr and a non-zero exit.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import socket
import sqlite3
import stat
import struct
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path

# -I excludes the script directory. Load only the installed tree's stdlib
# storage modules, even when the caller's cwd or PYTHONPATH points elsewhere.
if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from lens.appspace import resolve_lens_data_home
from lens.domains.projects import board_lane
from lens.stores import comment_lifecycle as lifecycle
from lens.stores import file_reviews, standalone_sqlite
from lens.stores.comment_replies import SCRIPT_PROVIDER_ID, append_agent_reply
from lens.stores.comment_threads_migration import recognise_state
from lens.stores.comments_moved import refuse_moved

MAX_BODY_CHARS = 8000
MAX_TITLE_CHARS = 200
TASK_SOURCE = "action-board"
FILE_SOURCE = "file-reader"
#: What a file comment's reply may echo of what it points at (never stored):
#: ``at`` from today's messages, the rest from messages sent before.
FILE_LOCATION_FIELDS = ("at", "path", "start_line", "end_line", "block", "anchor", "quote", "drifted", "revision")


def source_for(subject_type: str) -> str:
    return FILE_SOURCE if subject_type in ("file", "file_mark") else TASK_SOURCE


def _short_quote(text: str, most: int = 60) -> str:
    flat = " ".join(text.split()).replace('"', "'")
    return flat[: most - 1] + "…" if len(flat) > most else flat


def _worktree_for_branch(path: str, branch: str) -> str | None:
    """Resolve a linked worktree currently holding ``branch``, read-only at send time."""
    if not path.startswith("/") or not branch:
        return None
    cur = Path(path).parent
    while cur != cur.parent and not cur.exists():
        cur = cur.parent
    if not cur.exists():
        return None
    try:
        top = subprocess.run(["git", "-C", str(cur), "rev-parse", "--show-toplevel"],
                             capture_output=True, text=True, timeout=2, check=False)
        if top.returncode != 0 or not top.stdout.strip():
            return None
        repo_root = os.path.realpath(top.stdout.strip())
        rel = os.path.relpath(os.path.realpath(path), repo_root)
        if rel.startswith(".."):
            return None
        wt = subprocess.run(["git", "-C", repo_root, "worktree", "list", "--porcelain"],
                            capture_output=True, text=True, timeout=2, check=False)
        if wt.returncode != 0:
            return None
    except Exception:
        return None
    want, wt_root = f"refs/heads/{branch}", None
    for raw in wt.stdout.splitlines():
        if raw.startswith("worktree "):
            wt_root = raw[9:].strip()
        elif raw == f"branch {want}" and wt_root:
            return str(Path(wt_root) / rel)
        elif not raw.strip():
            wt_root = None
    return None


def pointer(location: dict[str, object]) -> str:
    """One line naming what a file comment points at: ``/abs/path:5-7``."""
    if "rect" in location:
        return f"{location['path']} · v{location['version']} · p{location['page']} · mark {location['number']}"
    start, end = location["start_line"], location["end_line"]
    lines = f"{start}" if start == end else f"{start}-{end}"
    rev = location.get("revision")
    if isinstance(rev, dict) and isinstance(rev.get("commit"), str):
        short = rev["commit"][:9]
        branch = rev.get("branch") if isinstance(rev.get("branch"), str) and rev.get("branch") else None
        tag = f"{branch} @ {short}" if branch else short
        wt_path = _worktree_for_branch(str(location["path"]), branch) if branch else None
        if wt_path:
            return f"{wt_path}:{lines} ({tag})"
        excerpt = str(location.get("quote") or location.get("anchor") or "").strip()
        quote = f' — "{_short_quote(excerpt)}"' if excerpt else ""
        return f"{location['path']}:{lines} ({tag}){quote}"
    return f"{location['path']}:{lines}" + (" (drifted)" if location.get("drifted") else "")


def _default_lens_data_home() -> Path:
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg:
        return (Path(xdg).expanduser() / "egregore-lens").resolve()
    return (Path.home() / ".local" / "share" / "egregore-lens").resolve()


def commands(discussion_id: str, home: Path | None = None) -> dict[str, str]:
    """The exact reply and history command lines for one discussion.

    Uses the first-class ``lens-cmd`` SDK CLI directly (never a raw script or
    interpreter path). Includes ``--home`` only when targeting a non-default
    Lens data home.
    """
    command = ["lens-cmd"]
    if home is not None:
        resolved = home.resolve()
        if resolved != _default_lens_data_home():
            command.extend(["--home", str(resolved)])
    return {
        "reply": shlex.join([*command, "thread", "reply", discussion_id]) + ' "<your reply>"',
        "history": shlex.join([*command, "thread", "history", discussion_id]),
    }


def encode_message(discussion_id: str, subject_type: str, seq: int, content: str,
                   *, speaker: str | None = None, home: Path | None = None,
                   location: dict[str, object] | None = None,
                   include_reply: bool = False) -> str:
    """A message carries the least it can: the entry and a one-line pointer.

    Everything else (the anchor, quote and block of a file comment, the earlier
    entries, the reply command) comes from ``history`` on demand. With ``home``
    every message names that one history command, so an agent without the Lens
    skill can always find its way; the first message (or the first message a
    newly mentioned recipient sees on this thread, ``include_reply=True``) also
    names the reply command, so it can answer straight away.
    """
    payload: dict[str, object] = {"id": discussion_id, "type": subject_type, "seq": seq, "content": content}
    if location:
        payload["at"] = pointer(location)
    if home is not None:
        lines = commands(discussion_id, home)
        if seq == 0 or include_reply:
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
        "SELECT id, subject_kind FROM comment_threads WHERE ref_number = ? AND subject_kind IN ('file','file_mark','file_range')",
        file_ref.groups(),
    ).fetchone()


def file_location(conn: sqlite3.Connection, thread_id: str) -> dict[str, object] | None:
    """What a file comment points at, with the lines where its text is now."""
    row = conn.execute(
        """SELECT t.subject_json, a.start_line, a.end_line, a.state FROM comment_threads t
           LEFT JOIN file_comment_anchors a ON a.thread_id = t.id
           WHERE t.id = ? AND t.subject_kind IN ('file','file_mark','file_range')""",
        (thread_id,),
    ).fetchone()
    try:
        subject = json.loads(row[0]) if row is not None else None
    except ValueError:
        subject = None
    if not isinstance(subject, dict):
        return None
    if subject.get("kind") == "file_mark":
        return {k:subject[k] for k in ("path","version","number","page","rect","key","quote","contentHash")}
    if subject.get("kind") == "file_range":
        span = subject.get("range") if isinstance(subject.get("range"), dict) else {}
        location: dict[str, object] = {
            "path": subject["path"],
            "start_line": int(span.get("startLine", 1)),
            "end_line": int(span.get("endLine", span.get("startLine", 1))),
        }
        if "quote" in subject:
            location["quote"] = subject["quote"]
        return location
    location: dict[str, object] = {
        "path": subject["path"],
        "start_line": int(row[1] if row[1] is not None else subject["startLine"]),
        "end_line": int(row[2] if row[2] is not None else subject["endLine"]),
        "block": subject["block"],
        "anchor": subject["anchor"],
    }
    if "quote" in subject:
        location["quote"] = subject["quote"]
    if isinstance(subject.get("revision"), dict):
        location["revision"] = subject["revision"]
    if row[3] == "drifted":
        location["drifted"] = True
    return location


#: ``T-<n>`` names a ticket, ``D-<n>`` a decision.
_SUBJECT_REF = re.compile(r"(T|D)-([1-9][0-9]*)")
_SUBJECTS = {"T": ("task", "action_items", "ticket"), "D": ("decision", "action_decisions", "decision")}
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")


def lookup_subject(conn: sqlite3.Connection, ref: str) -> tuple[str, str, str | None]:
    """``(kind, id, project_id)`` of the ticket or decision ``ref`` names."""
    match = _SUBJECT_REF.fullmatch(ref)
    if not match:
        raise ValueError(f"Name a ticket or decision, like T-12 or D-3, not {ref!r}.")
    kind, table, noun = _SUBJECTS[match.group(1)]
    row = conn.execute(f"SELECT id, project_id FROM {table} WHERE ref_number = ?", (match.group(2),)).fetchone()
    if row is None:
        raise ValueError(f"Unknown {noun} {ref}.")
    return kind, str(row[0]), None if row[1] is None else str(row[1])


def subject_json(kind: str, key: str) -> str:
    """The stored subject, exactly as Lens encodes it (``subjects.Subject.json``)."""
    value = {"kind": kind, "v": 1, ("taskId" if kind == "task" else "decisionId"): key}
    return json.dumps(value, separators=(",", ":"), sort_keys=True, ensure_ascii=False)


def _when(seconds: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(seconds))


def _require_current_schema(conn: sqlite3.Connection) -> None:
    if recognise_state(conn).state != "v2":
        raise ValueError("Action Board comment store unavailable.")


# ---------------------------------------------------------------------------
# Verbs: each takes the open connection (inside its transaction), the parsed
# arguments and the data home. ``VERBS`` names whether a verb writes.
# ---------------------------------------------------------------------------

def verb_history(conn: sqlite3.Connection, args: argparse.Namespace, home: Path) -> int:
    thread = lookup_thread(conn, args.id)
    if thread is None:
        raise ValueError("Unknown Action Board thread.")
    thread_id, subject_type = thread
    location = file_location(conn, thread_id) if subject_type in ("file","file_mark") else None
    if subject_type == "file_mark" and location is not None:
        path = str(location["path"])
        latest, _, blob, edits = file_reviews.version(conn, path)
        original = file_reviews.version(conn, path, int(location["version"]))
        location["original_rendition"] = {
            "file":str(file_reviews.blob_path(home,path,original[2])), "edits":json.loads(original[3])}
        location["latest_rendition"] = {"version":latest, "file":str(file_reviews.blob_path(home,path,blob)),
                                        "edits":json.loads(edits)}
        pending_entry = file_reviews.latest_pending_send_entry(conn, thread_id)
        entry_flag = f" --for-entry {pending_entry}" if pending_entry is not None else ""
        if Path(path).suffix.lower() == ".pdf":
            reply_cmd = commands(args.id, home)["reply"]
            mark_row = conn.execute(
                "SELECT kept_version FROM review_marks WHERE thread_id = ?",
                (thread_id,),
            ).fetchone()
            kept_version = mark_row[0] if mark_row else None
            fallback_base = (
                int(kept_version)
                if isinstance(kept_version, int) and not isinstance(kept_version, bool)
                else int(location["version"])
            )
            addressed_base, frozen_hash = file_reviews.addressed_witness_for_entry(
                conn, thread_id, pending_entry, fallback_base
            )
            addressed_base = addressed_base or fallback_base
            addressed = file_reviews.version(conn, path, addressed_base)
            location["addressed_rendition"] = {
                "version": addressed_base,
                "file": str(file_reviews.blob_path(home, path, addressed[2])),
                "source_hash": frozen_hash or str(addressed[2]),
                "edits": json.loads(addressed[3]),
            }
            example = [
                {
                    "kind": "text_replace",
                    "page": 1,
                    "rect": {"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.06},
                    "before": "...",
                    "after": "...",
                    "summary": "...",
                }
            ]
            base_flags = f"--base-version {addressed_base}{entry_flag}"
            location["submit_suggestions"] = (
                f"{reply_cmd} --suggestions '<json-array-or-@file>' {base_flags}"
            )
            location["suggestions_example"] = example
            location["instructions"] = (
                "Submit on-document tracked suggestions instead of returning a separate thread PDF file: "
                f"{reply_cmd} --suggestions '{json.dumps(example, separators=(',', ':'))}' {base_flags}"
            )
        else:
            location["return_version"] = (commands(args.id,home)["reply"] +
                                          f" --review-file <revised-file> --base-version {latest}{entry_flag}")
    elif subject_type == "file" and location is not None and Path(str(location.get("path", ""))).suffix.lower() == ".pdf":
        reply_cmd = commands(args.id, home)["reply"]
        location["submit_suggestions"] = f"{reply_cmd} --suggestions '<json-array-or-@file>'"
        location["suggestions_example"] = [
            {
                "kind": "text_replace",
                "page": 1,
                "rect": {"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.06},
                "before": "...",
                "after": "...",
                "summary": "...",
            }
        ]
    # First line: the whole context and the reply command; then the entries,
    # each as small as a delivered message.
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


def _extract_pdf_page_diffs(base_file: Path, revised_file: Path) -> list[dict[str, object]]:
    try:
        import pypdf  # type: ignore[import-not-found]
    except Exception:
        return []
    try:
        base_reader = pypdf.PdfReader(str(base_file))
        rev_reader = pypdf.PdfReader(str(revised_file))
        count = max(len(base_reader.pages), len(rev_reader.pages))
        diffs: list[dict[str, object]] = []
        for idx in range(count):
            before = base_reader.pages[idx].extract_text() if idx < len(base_reader.pages) else ""
            after = rev_reader.pages[idx].extract_text() if idx < len(rev_reader.pages) else ""
            if before != after:
                diffs.append({"page": idx + 1, "before": before[:4000], "after": after[:4000]})
        return diffs[:20]
    except Exception:
        return []


def _parse_suggestions_arg(raw: str) -> list[dict[str, object]]:
    text = raw.strip()
    if text.startswith("@"):
        file_path = Path(text[1:]).expanduser()
        try:
            data = file_path.read_bytes()
        except OSError as exc:
            raise ValueError(f"Could not read suggestions file: {exc}") from exc
        if len(data) > 2 * 1024 * 1024:
            raise ValueError("Suggestions file exceeds 2 MiB")
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError("Suggestions file must be UTF-8 JSON") from exc
    if not text:
        raise ValueError("--suggestions requires non-empty JSON")
    try:
        parsed = json.loads(text)
    except ValueError as exc:
        raise ValueError(f"Invalid --suggestions JSON: {exc}") from exc
    items = [parsed] if isinstance(parsed, dict) else parsed
    if not isinstance(items, list) or not items:
        raise ValueError("--suggestions must be a non-empty JSON array or object")
    if len(items) > 512:
        raise ValueError("--suggestions supports at most 512 items per reply")
    return [file_reviews.validate_suggestion_spec(item) for item in items]


def verb_reply(conn: sqlite3.Connection, args: argparse.Namespace, home: Path) -> int:
    _require_current_schema(conn)
    thread = lookup_thread(conn, args.id)
    if thread is None:
        if _SUBJECT_REF.fullmatch(args.id):
            raise ValueError(f"Name a discussion, like {args.id}/TH-1; list them with: list {args.id}")
        raise ValueError("Unknown Action Board thread.")
    thread_id, _subject_type = thread
    state, kind, key, raw_subject = conn.execute(
        "SELECT state, subject_kind, subject_key, subject_json FROM comment_threads WHERE id = ?",
        (thread_id,),
    ).fetchone()
    if state != "open" and not lifecycle.reopen_for_reply(conn, thread_id):
        raise ValueError(lifecycle.closed_thread_message(args.id, lifecycle.closure_reason(conn, thread_id)))
    ref, word = lifecycle.subject_terminal(conn, str(kind), str(key))
    if word is not None and not lifecycle.allows_decision_followup(conn, str(kind), str(key)):
        # Lens closes these when it next starts; the rule holds before that too.
        raise ValueError(f"{ref or args.id} is {word}: its discussions are closed")
    if args.review_file and kind != "file_mark":
        raise ValueError("--review-file requires a file review mark")
    parsed_suggestions = getattr(args, "parsed_suggestions", [])
    if parsed_suggestions and kind not in ("file_mark", "file"):
        raise ValueError("--suggestions requires a file or file review thread")
    target_path: str | None = None
    if kind == "file_mark":
        target_path = file_reviews.canonical(str(key))
    elif kind == "file" and parsed_suggestions:
        subject_obj = json.loads(raw_subject)
        target_path = file_reviews.canonical(str(subject_obj["path"]))
    reply_id = append_agent_reply(conn, thread_id, args.who, args.who, args.body, provider_id=SCRIPT_PROVIDER_ID)
    if not reply_id:
        raise ValueError("Could not append the Action Board reply.")
    if args.review_file:
        returned_version, returned_blob, base_blob, replayed = file_reviews.return_file(
            conn, home, thread_id, reply_id, args.review_file, args.base_version, args.who, for_entry=args.for_entry
        )
        if target_path and Path(target_path).suffix.lower() == ".pdf" and not replayed:
            file_reviews.ensure(conn)
            subject_obj = json.loads(raw_subject) if raw_subject else {}
            mark_page = subject_obj.get("page", 1) if isinstance(subject_obj, dict) else 1
            if isinstance(mark_page, bool) or not isinstance(mark_page, int) or mark_page < 1:
                mark_page = 1
            payload: dict[str, object] = {
                "replacementHash": returned_blob,
                "returnedVersion": returned_version,
            }
            page_diffs = _extract_pdf_page_diffs(
                file_reviews.blob_path(home, target_path, base_blob),
                file_reviews.blob_path(home, target_path, returned_blob),
            )
            if page_diffs:
                payload["pageDiffs"] = page_diffs
            summary = " ".join(args.body.split())[:200] or f"PDF revision v{returned_version} by {args.who}"
            file_reviews.create_suggestion(
                conn,
                target_path,
                author=args.who,
                kind="pdf_patch",
                page=mark_page,
                base_hash=base_blob,
                thread_id=thread_id,
                summary=summary,
                payload=payload,
            )
    if parsed_suggestions and target_path is not None:
        base_blob = file_reviews.resolve_suggestion_base(
            conn,
            home,
            thread_id,
            str(kind),
            raw_subject,
            target_path,
            args.who,
            base_version=args.base_version,
            for_entry=args.for_entry,
        )
        for item in parsed_suggestions:
            file_reviews.create_suggestion(
                conn,
                target_path,
                author=args.who,
                kind=str(item["kind"]),
                page=int(item["page"]),  # type: ignore[arg-type]
                base_hash=base_blob,
                thread_id=thread_id,
                summary=str(item["summary"]),
                rect=item["rect"],  # type: ignore[arg-type]
                before_text=str(item["before_text"]),
                after_text=str(item["after_text"]),
                anchor_key=str(item["anchor_key"]),
                payload=item["payload"],  # type: ignore[arg-type]
            )
    if kind == "file_mark":
        args.export_path = str(key)
    print(f"Replied on {args.id}.")
    return 0


def verb_list(conn: sqlite3.Connection, args: argparse.Namespace, home: Path) -> int:
    kind, key, _project = lookup_subject(conn, args.id)
    rows = conn.execute(
        """
        SELECT t.id, t.ref_number, t.state, t.title,
               (SELECT COUNT(*) FROM comment_entries e WHERE e.thread_id = t.id),
               (SELECT e.created_at FROM comment_entries e WHERE e.thread_id = t.id ORDER BY e.number DESC LIMIT 1),
               (SELECT e.author_label FROM comment_entries e WHERE e.thread_id = t.id ORDER BY e.number DESC LIMIT 1)
        FROM comment_threads t WHERE t.subject_kind = ? AND t.subject_key = ? ORDER BY t.ref_number
        """,
        (kind, key),
    ).fetchall()
    if not rows:
        print(f"No discussions on {args.id}.")
        return 0
    for thread_id, number, state, title, count, last_at, last_by in rows:
        if state == "closed":
            reason = lifecycle.closure_reason(conn, str(thread_id))
            state = f"closed ({reason})" if reason else "closed"
        entries = "1 entry" if count == 1 else f"{count} entries"
        last = "no entries" if last_at is None else f"last {_when(float(last_at))} by {last_by}"
        print("\t".join((f"{args.id}/TH-{int(number)}", str(state), title or "(untitled)", entries, last)))
    return 0


def verb_open(conn: sqlite3.Connection, args: argparse.Namespace, home: Path) -> int:
    _require_current_schema(conn)
    kind, key, project_id = lookup_subject(conn, args.id)
    thread_id, number = lifecycle.insert_thread(
        conn, subject_kind=kind, subject_version=1, subject_key=key, subject_json=subject_json(kind, key),
        project_id=project_id, title=args.title, now=time.time(),
    )
    board_lane.stage_out_of_process(
        conn,
        "thread",
        thread_id,
        {"change": "created", "subjectKind": kind, "subjectKey": key, "threadId": thread_id},
        event_type=board_lane.THREAD_CHANGED,
    )
    print(f"{args.id}/TH-{number}")
    return 0


#: verb -> (handler, writes). A new verb is one function and one row here.
VERBS = {
    "history": (verb_history, False),
    "list": (verb_list, False),
    "open": (verb_open, True),
    "reply": (verb_reply, True),
}


class _Parser(argparse.ArgumentParser):
    """Usage errors are one line too."""

    def error(self, message: str):  # type: ignore[override]
        self.exit(2, f"{self.prog}: {message}\n")


def _parse(argv: list[str] | None) -> tuple[argparse.Namespace, _Parser]:
    parser = _Parser(prog="lens_thread.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--home", type=Path, help="Lens data home")
    parser.add_argument("--review-file",type=Path,help="Revised PDF, image or HTML for this review mark")
    parser.add_argument("--base-version",type=int,help="Version number this revision was prepared from")
    parser.add_argument("--for-entry",type=int,help="1-based entry number of the delivered review send being answered")
    parser.add_argument(
        "--suggestions",
        help="JSON array/object or @path/to/suggestions.json of on-document tracked suggestions",
    )
    parser.add_argument("--who", help="replying agent (default: NEXUS_NAME)")
    parser.add_argument("command", choices=tuple(VERBS))
    parser.add_argument("id", help="T-n or D-n (list, open); T-n/TH-m, D-n/TH-m or TH-m (history, reply)")
    parser.add_argument("text", nargs="?", help="reply text (default: UTF-8 stdin); the title for open")
    args = parser.parse_intermixed_args(argv)
    if args.suggestions is not None and args.command != "reply":
        parser.error("--suggestions is for reply only")
    if args.review_file is not None:
        if args.command != "reply" or not args.base_version or args.base_version < 1:
            parser.error("--review-file and a positive --base-version belong together on a reply")
    if args.base_version is not None:
        if (
            args.command != "reply"
            or (args.review_file is None and args.suggestions is None)
            or args.base_version < 1
        ):
            parser.error(
                "--base-version must be positive and paired with --review-file or --suggestions on a reply"
            )
    if args.for_entry is not None:
        if (
            args.command != "reply"
            or (args.review_file is None and args.suggestions is None)
            or args.for_entry < 1
        ):
            parser.error(
                "--for-entry requires a positive entry number with --review-file or --suggestions on a reply"
            )
    if args.command != "reply" and args.who is not None:
        parser.error("--who is for reply only")
    if args.command not in ("reply", "open") and args.text is not None:
        parser.error(f"{args.command} takes no text")
    return args, parser


def _prepare(args: argparse.Namespace, parser: _Parser) -> None:
    """Validate a write's input before the writer lock is taken."""
    if args.command == "reply":
        who = (args.who if args.who is not None else os.environ.get("NEXUS_NAME", "")).strip()
        if not who or len(who) > 120 or _CONTROL.search(who):
            raise ValueError("Provide an agent name with --who or NEXUS_NAME.")
        args.parsed_suggestions = (
            _parse_suggestions_arg(args.suggestions) if args.suggestions is not None else []
        )
        # Collect stdin before taking the same writer lock Lens uses.
        body = args.text
        if body is None:
            body = sys.stdin.buffer.read(4 * MAX_BODY_CHARS + 1).decode("utf-8")
        if not body.strip() or len(body) > MAX_BODY_CHARS or re.search(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]", body):
            raise ValueError("Reply text must be 1 to 8000 characters of nonblank plain text.")
        args.who, args.body = who, body
    elif args.command == "open":
        title = (args.text or "").strip()
        if not title:
            parser.error('open needs a title, e.g. open T-12 "Rollout plan"')
        if len(title) > MAX_TITLE_CHARS or _CONTROL.search(title):
            raise ValueError(f"The title must be one line of at most {MAX_TITLE_CHARS} characters.")
        args.title = title


def _send_reply_via_lens(home: Path, args: argparse.Namespace) -> int:
    """Send a reply to the running Lens over its local peer socket or Windows named pipe.
    Never opens ui-cache.sqlite3 directly."""
    payload: dict[str, object] = {
        "v": 1,
        "kind": "thread_reply",
        "ref": args.id,
        "who": args.who,
        "body": args.body,
    }
    if args.review_file is not None:
        payload["review_file"] = str(args.review_file.expanduser().resolve())
    if args.base_version is not None:
        payload["base_version"] = args.base_version
    if args.for_entry is not None:
        payload["for_entry"] = args.for_entry
    parsed_suggestions = getattr(args, "parsed_suggestions", [])
    if parsed_suggestions:
        payload["suggestions"] = parsed_suggestions

    encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    frame = struct.pack(">I", len(encoded)) + encoded
    if os.name == "nt":
        from lens.domains.comments.win32_peer_pipe import (
            pipe_name_for_home,
            win32_named_pipe_round_trip,
        )

        try:
            response = win32_named_pipe_round_trip(
                pipe_name_for_home(home),
                frame,
                timeout=15.0,
                max_response=512 * 1024,
            )
        except FileNotFoundError:
            print(
                "Lens is not running for this profile; start Lens to reply (lens_thread.py never writes Lens SQLite directly).",
                file=sys.stderr,
            )
            return 1
        except (EOFError, TimeoutError, OSError, ValueError):
            print("Could not reach the running Lens reply endpoint.", file=sys.stderr)
            return 1
    else:
        sock_path = Path(os.path.abspath(home)) / "comment-reply" / "reply.sock"
        try:
            st = os.lstat(sock_path)
        except FileNotFoundError:
            print(
                "Lens is not running for this profile; start Lens to reply (lens_thread.py never writes Lens SQLite directly).",
                file=sys.stderr,
            )
            return 1
        if not stat.S_ISSOCK(st.st_mode) or st.st_uid != os.geteuid() or (stat.S_IMODE(st.st_mode) & 0o077):
            print("Lens reply endpoint has unsafe ownership or permissions.", file=sys.stderr)
            return 1
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                sock.settimeout(15.0)
                sock.connect(str(sock_path))
                sock.sendall(frame)
                header = _recv_exact(sock, 4)
                (length,) = struct.unpack(">I", header)
                if length == 0 or length > 512 * 1024:
                    print("Invalid response from Lens reply endpoint.", file=sys.stderr)
                    return 1
                raw = _recv_exact(sock, length)
        except (FileNotFoundError, ConnectionRefusedError):
            print(
                "Lens is not running for this profile; start Lens to reply (lens_thread.py never writes Lens SQLite directly).",
                file=sys.stderr,
            )
            return 1
        except OSError:
            print("Could not reach the running Lens reply endpoint.", file=sys.stderr)
            return 1
        try:
            response = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            print("Invalid JSON response from Lens reply endpoint.", file=sys.stderr)
            return 1
    if not isinstance(response, dict) or not response.get("ok"):
        message = response.get("message") if isinstance(response, dict) else None
        print(str(message or "Lens refused the reply."), file=sys.stderr)
        return 1
    warning = response.get("warning")
    if isinstance(warning, str) and warning:
        print(warning, file=sys.stderr)
    print(f"Replied on {args.id}.")
    return 0


def _recv_exact(sock: socket.socket, size: int) -> bytes:
    buf = bytearray()
    while len(buf) < size:
        chunk = sock.recv(size - len(buf))
        if not chunk:
            raise OSError("unexpected EOF from Lens reply endpoint")
        buf.extend(chunk)
    return bytes(buf)


def main(argv: list[str] | None = None) -> int:
    args, parser = _parse(argv)
    handler, writes = VERBS[args.command]
    try:
        if args.command == "reply" and os.name != "nt" and (not hasattr(os, "geteuid") or not hasattr(socket, "AF_UNIX")):
            raise ValueError("Local replies require Linux peer credentials.")
        _prepare(args, parser)
        home = (args.home or resolve_lens_data_home()).expanduser()
        if args.command == "reply":
            return _send_reply_via_lens(home, args)
        path = home / "cache" / "ui-cache.sqlite3"
        # Stdlib only: agents run this with a bare system python3 -I (no pydantic).
        with closing(standalone_sqlite.open_existing(path, writes=writes)) as conn:
            if writes:
                board_lane.ensure_out_of_process_schema(conn)
            with conn:
                # Match projects.action_items._write_transaction; lock before resolving refs/number.
                conn.execute("BEGIN IMMEDIATE" if writes else "BEGIN")
                # Neither written nor read here any more: what stands here is from before.
                refuse_moved(conn)
                result = handler(conn, args, home)
                if getattr(args, "export_path", None):
                    conn.commit()
                    conn.execute("BEGIN IMMEDIATE")
                    pending = file_reviews.export_sidecar(conn,args.export_path)
                    if pending:
                        print(pending,file=sys.stderr)
        if writes and result == 0:
            board_lane.nudge_out_of_process(home)
        return result
    except lifecycle.SubjectClosed as exc:
        print(exc, file=sys.stderr)
        return 1
    except (sqlite3.Error, OSError, UnicodeError, RuntimeError, KeyError, TypeError):
        print("Could not access the Action Board discussion or reply text.", file=sys.stderr)
        return 1
    except ValueError as exc:
        print(exc, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
