"""Inspect and manage Action Board ticket associations (linked documents and
ticket-to-ticket links) from the command line.

    python3 -I lens_links.py list T-42
    python3 -I lens_links.py --home /path/to/data --who quartz add-doc T-42 /abs/path/spec.md --label Spec
    python3 -I lens_links.py --home /path/to/data --who quartz add-doc T-42 https://example.com/docs
    python3 -I lens_links.py --home /path/to/data remove-doc doc_123456789abc
    python3 -I lens_links.py --home /path/to/data --who quartz add-link T-242 blocked_by T-156
    python3 -I lens_links.py --home /path/to/data update-link lnk_123456789abc relates_to --from T-242
    python3 -I lens_links.py --home /path/to/data remove-link lnk_123456789abc

Errors are one line on stderr and a non-zero exit.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
import time
import uuid
from contextlib import closing
from pathlib import Path
from urllib.parse import urlparse

if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from lens.appspace import resolve_lens_data_home
from lens.domains.projects import board_lane
from lens.stores.action_board_schema import ensure_action_board_schema
from lens.stores.action_column_rules import ColumnsCache, item_scope

_TICKET_REF = re.compile(r"T-([1-9][0-9]*)")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")

_CANONICAL_KINDS = ("relates_to", "blocks", "duplicates", "causes")
_INVERSE_KIND = {
    "relates_to": "relates_to",
    "blocks": "blocked_by",
    "blocked_by": "blocks",
    "duplicates": "duplicated_by",
    "duplicated_by": "duplicates",
    "causes": "caused_by",
    "caused_by": "causes",
}
_TERMINAL_KINDS = frozenset(("done", "dropped"))


def _resolve_ticket(conn: sqlite3.Connection, ref: str) -> tuple[str, str]:
    match = _TICKET_REF.fullmatch(ref.strip())
    if not match:
        raise ValueError(f"Name a ticket like T-42, not {ref!r}.")
    row = conn.execute(
        "SELECT id, ref_number FROM action_items WHERE ref_number = ?",
        (int(match.group(1)),),
    ).fetchone()
    if row is None:
        raise ValueError(f"Unknown ticket {ref}.")
    return str(row[0]), f"T-{int(row[1])}"


def _canonicalize_link(src: str, tgt: str, kind: str) -> tuple[str, str, str]:
    if src == tgt:
        raise ValueError("A ticket cannot be linked to itself.")
    if kind not in _INVERSE_KIND:
        raise ValueError(f"Unknown link kind {kind!r}; choose from: {', '.join(sorted(_INVERSE_KIND))}.")
    if kind == "relates_to":
        a, b = (src, tgt) if src < tgt else (tgt, src)
        return a, b, "relates_to"
    if kind in _CANONICAL_KINDS:
        return src, tgt, kind
    return tgt, src, _INVERSE_KIND[kind]


def _validate_doc(target: str, label: str) -> tuple[str, str, str]:
    t = target.strip()
    if not t or len(t) > 4096 or _CONTROL.search(t):
        raise ValueError("Document target must be a non-empty path or URL without control characters.")
    lbl = label.strip()
    if len(lbl) > 240 or _CONTROL.search(lbl):
        raise ValueError("Label must be at most 240 characters without control characters.")
    lower = t.lower()
    if lower.startswith("http://") or lower.startswith("https://"):
        parsed = urlparse(t)
        if not parsed.netloc:
            raise ValueError("URL document target must include a host.")
        return "url", t, lbl
    if "://" in t or lower.startswith("javascript:") or lower.startswith("data:"):
        raise ValueError("URL document target must use http:// or https://.")
    if not os.path.isabs(t):
        raise ValueError("File document target must be an absolute path.")
    return "file", t, lbl


def _who(args: argparse.Namespace) -> str:
    who = (args.who if args.who is not None else os.environ.get("NEXUS_NAME", "")).strip()
    if who and (len(who) > 120 or _CONTROL.search(who)):
        raise ValueError("Invalid --who value.")
    return who


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            (name,),
        ).fetchone()
        is not None
    )


def verb_list(conn: sqlite3.Connection, args: argparse.Namespace) -> int:
    item_id, ref = _resolve_ticket(conn, args.ticket)
    docs = (
        conn.execute(
            "SELECT id, kind, target, label FROM action_item_documents WHERE item_id = ? ORDER BY created_at ASC, id ASC",
            (item_id,),
        ).fetchall()
        if _table_exists(conn, "action_item_documents")
        else []
    )
    links = (
        conn.execute(
            """
            SELECT id, source_item_id, target_item_id, kind
            FROM action_item_links
            WHERE source_item_id = ? OR target_item_id = ?
            ORDER BY created_at ASC, id ASC
            """,
            (item_id, item_id),
        ).fetchall()
        if _table_exists(conn, "action_item_links")
        else []
    )
    if not docs and not links:
        print(f"No associations on {ref}.")
        return 0
    for doc_id, kind, target, label in docs:
        name = Path(str(target)).name if kind == "file" else str(target)
        status = "ok" if (kind == "url" or os.path.isfile(str(target))) else "missing"
        print("\t".join(("doc", str(doc_id), str(kind), status, str(label or name), str(target))))
    columns = ColumnsCache(conn)
    for link_id, src_id, tgt_id, stored_kind in links:
        if str(src_id) == item_id:
            projected = str(stored_kind)
            other_id = str(tgt_id)
        else:
            projected = _INVERSE_KIND[str(stored_kind)]
            other_id = str(src_id)
        other_row = conn.execute(
            "SELECT item_json, ref_number FROM action_items WHERE id = ?",
            (other_id,),
        ).fetchone()
        if other_row is None:
            continue
        try:
            payload = json.loads(str(other_row[0] or "{}"))
        except Exception:
            payload = {}
        scope = columns.get(item_scope(payload))
        served = scope.serve(payload.get("status"))
        other_ref = f"T-{int(other_row[1])}" if other_row[1] is not None else other_id
        title = str(payload.get("title") or "Untitled action")
        print("\t".join(("link", str(link_id), projected, other_ref, served, title)))
    return 0


def verb_add_doc(conn: sqlite3.Connection, args: argparse.Namespace) -> int:
    item_id, _ref = _resolve_ticket(conn, args.ticket)
    kind, target, label = _validate_doc(args.target, args.label or "")
    who = _who(args)
    if (
        conn.execute(
            "SELECT 1 FROM action_item_documents WHERE item_id = ? AND target = ?",
            (item_id, target),
        ).fetchone()
        is not None
    ):
        raise ValueError(f"Document is already linked: {target}")
    doc_id = f"doc_{uuid.uuid4().hex[:12]}"
    conn.execute(
        """
        INSERT INTO action_item_documents (id, item_id, kind, target, label, created_at, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (doc_id, item_id, kind, target, label, time.time(), who),
    )
    board_lane.stage_out_of_process(
        conn,
        "document",
        doc_id,
        {"kind": "document", "change": "created", "itemId": item_id, "id": doc_id},
    )
    print("\t".join((doc_id, kind, target)))
    return 0


def verb_remove_doc(conn: sqlite3.Connection, args: argparse.Namespace) -> int:
    doc_id = args.doc_id.strip()
    row = conn.execute("SELECT id, item_id FROM action_item_documents WHERE id = ?", (doc_id,)).fetchone()
    if row is None:
        raise ValueError(f"Unknown linked document {doc_id}.")
    conn.execute("DELETE FROM action_item_documents WHERE id = ?", (doc_id,))
    board_lane.stage_out_of_process(
        conn,
        "document",
        doc_id,
        {"kind": "document", "change": "deleted", "itemId": str(row[1]), "id": doc_id},
        deleted=True,
    )
    print(f"Removed {doc_id}.")
    return 0


def verb_add_link(conn: sqlite3.Connection, args: argparse.Namespace) -> int:
    src_id, _src_ref = _resolve_ticket(conn, args.source)
    tgt_id, _tgt_ref = _resolve_ticket(conn, args.target)
    stored_src, stored_tgt, stored_kind = _canonicalize_link(src_id, tgt_id, args.kind)
    who = _who(args)
    lo, hi = (stored_src, stored_tgt) if stored_src < stored_tgt else (stored_tgt, stored_src)
    if (
        conn.execute(
            """
            SELECT 1 FROM action_item_links
            WHERE (source_item_id = ? AND target_item_id = ?)
               OR (source_item_id = ? AND target_item_id = ?)
            LIMIT 1
            """,
            (lo, hi, hi, lo),
        ).fetchone()
        is not None
    ):
        raise ValueError("These two tickets are already linked.")
    link_id = f"lnk_{uuid.uuid4().hex[:12]}"
    conn.execute(
        """
        INSERT INTO action_item_links (id, source_item_id, target_item_id, kind, created_at, created_by)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (link_id, stored_src, stored_tgt, stored_kind, time.time(), who),
    )
    board_lane.stage_out_of_process(
        conn,
        "link",
        link_id,
        {"kind": "link", "change": "created", "sourceItemId": stored_src, "targetItemId": stored_tgt, "id": link_id},
    )
    print("\t".join((link_id, args.kind, args.source, args.target)))
    return 0


def verb_update_link(conn: sqlite3.Connection, args: argparse.Namespace) -> int:
    link_id = args.link_id.strip()
    row = conn.execute(
        "SELECT source_item_id, target_item_id FROM action_item_links WHERE id = ?",
        (link_id,),
    ).fetchone()
    if row is None:
        raise ValueError(f"Unknown ticket link {link_id}.")
    old_src, old_tgt = str(row[0]), str(row[1])
    if args.from_ticket:
        perspective_id, _ = _resolve_ticket(conn, args.from_ticket)
    else:
        perspective_id = old_src
    if perspective_id == old_src:
        other_id = old_tgt
    elif perspective_id == old_tgt:
        other_id = old_src
    else:
        raise ValueError(f"Link {link_id} does not belong to {args.from_ticket}.")
    new_src, new_tgt, new_kind = _canonicalize_link(perspective_id, other_id, args.kind)
    conn.execute(
        "UPDATE action_item_links SET source_item_id = ?, target_item_id = ?, kind = ? WHERE id = ?",
        (new_src, new_tgt, new_kind, link_id),
    )
    board_lane.stage_out_of_process(
        conn,
        "link",
        link_id,
        {"kind": "link", "change": "updated", "sourceItemId": new_src, "targetItemId": new_tgt, "id": link_id},
    )
    print("\t".join((link_id, args.kind)))
    return 0


def verb_remove_link(conn: sqlite3.Connection, args: argparse.Namespace) -> int:
    link_id = args.link_id.strip()
    row = conn.execute(
        "SELECT id, source_item_id, target_item_id FROM action_item_links WHERE id = ?",
        (link_id,),
    ).fetchone()
    if row is None:
        raise ValueError(f"Unknown ticket link {link_id}.")
    conn.execute("DELETE FROM action_item_links WHERE id = ?", (link_id,))
    board_lane.stage_out_of_process(
        conn,
        "link",
        link_id,
        {"kind": "link", "change": "deleted", "sourceItemId": str(row[1]), "targetItemId": str(row[2]), "id": link_id},
        deleted=True,
    )
    print(f"Removed {link_id}.")
    return 0


class _Parser(argparse.ArgumentParser):
    def error(self, message: str):  # type: ignore[override]
        self.exit(2, f"{self.prog}: {message}\n")


def _parse(argv: list[str] | None) -> argparse.Namespace:
    parser = _Parser(prog="lens_links.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--home", type=Path, help="Lens data home")
    parser.add_argument("--who", help="acting agent or user (default: NEXUS_NAME)")
    sub = parser.add_subparsers(dest="command", required=True)

    p_list = sub.add_parser("list", help="list documents and related tickets for T-n")
    p_list.add_argument("ticket", help="ticket ref, e.g. T-42")

    p_add_doc = sub.add_parser("add-doc", help="link a local file path or http(s) URL to T-n")
    p_add_doc.add_argument("ticket", help="ticket ref, e.g. T-42")
    p_add_doc.add_argument("target", help="absolute file path or http(s):// URL")
    p_add_doc.add_argument("--label", default="", help="optional display label")

    p_rm_doc = sub.add_parser("remove-doc", help="remove a linked document by id")
    p_rm_doc.add_argument("doc_id", help="document link id")

    p_add_link = sub.add_parser("add-link", help="link two tickets")
    p_add_link.add_argument("source", help="source ticket ref, e.g. T-242")
    p_add_link.add_argument("kind", choices=sorted(_INVERSE_KIND), help="link kind")
    p_add_link.add_argument("target", help="target ticket ref, e.g. T-156")

    p_upd_link = sub.add_parser("update-link", help="change a ticket link's kind")
    p_upd_link.add_argument("link_id", help="ticket link id")
    p_upd_link.add_argument("kind", choices=sorted(_INVERSE_KIND), help="new link kind")
    p_upd_link.add_argument("--from", dest="from_ticket", help="ticket ref perspective (e.g. T-242)")

    p_rm_link = sub.add_parser("remove-link", help="remove a ticket link by id")
    p_rm_link.add_argument("link_id", help="ticket link id")

    return parser.parse_args(argv)


_HANDLERS = {
    "list": (verb_list, False),
    "add-doc": (verb_add_doc, True),
    "remove-doc": (verb_remove_doc, True),
    "add-link": (verb_add_link, True),
    "update-link": (verb_update_link, True),
    "remove-link": (verb_remove_link, True),
}


def main(argv: list[str] | None = None) -> int:
    args = _parse(argv)
    handler, writes = _HANDLERS[args.command]
    try:
        from lens.plugin.data import open_relational_handle

        home = (args.home or resolve_lens_data_home()).expanduser()
        path = home / "cache" / "ui-cache.sqlite3"
        handle = open_relational_handle(
            owner_plugin="core",
            slug="ui-cache",
            tables=("board_meta",),
            durability="product",
            storage_class="durable",
            retention="keep",
            path_override=path,
        )
        with closing(
            handle.open(
                mode="rw" if writes else "ro",
                timeout=10.0,
                isolation_level="",
                journal_mode=None,
                create=False,
            )
        ) as conn:
            if writes:
                ensure_action_board_schema(conn)
                board_lane.ensure_out_of_process_schema(conn)
                conn.execute("BEGIN IMMEDIATE")
                try:
                    rc = handler(conn, args)
                    conn.commit()
                except BaseException:
                    conn.rollback()
                    raise
                if rc == 0:
                    board_lane.nudge_out_of_process(home)
                return rc
            conn.execute("BEGIN")
            try:
                return handler(conn, args)
            finally:
                conn.rollback()
    except ValueError as exc:
        print(exc, file=sys.stderr)
        return 1
    except (sqlite3.Error, OSError, RuntimeError) as exc:
        print(f"Could not access Action Board associations: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
