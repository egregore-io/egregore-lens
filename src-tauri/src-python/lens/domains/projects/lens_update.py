"""Append and inspect Action Board ticket updates (T-278).

    python3 -I lens_update.py [--home DIR] [--who NAME] update T-278 "Round 2 sent to prism" --kind sent_to_review
    python3 -I lens_update.py [--home DIR] [--who NAME] update T-278 "Two regressions" --kind held --finding "Wake delay" --finding "Linux timing"
    python3 -I lens_update.py [--home DIR] list T-278

Errors are one line on stderr and a non-zero exit.
"""
from __future__ import annotations

import argparse
import os
import re
import sqlite3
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
from lens.domains.projects.action_item_updates import (
    MANUAL_UPDATE_KINDS,
    insert_update,
    list_updates_for_item,
)
from lens.stores.action_board_schema import ensure_action_board_schema

_TICKET_REF = re.compile(r"T-([1-9][0-9]*)")


def _when(ms: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ms / 1000.0))


def _lookup_ticket_id(conn: sqlite3.Connection, ref: str) -> str:
    match = _TICKET_REF.fullmatch(ref)
    if not match:
        raise ValueError(f"Name a ticket like T-12, not {ref!r}.")
    row = conn.execute(
        "SELECT id FROM action_items WHERE ref_number = ?",
        (int(match.group(1)),),
    ).fetchone()
    if row is None:
        raise ValueError(f"Unknown ticket {ref}.")
    return str(row[0])


def verb_update(conn: sqlite3.Connection, args: argparse.Namespace) -> int:
    item_id = _lookup_ticket_id(conn, args.ticket)
    created = insert_update(
        conn,
        item_id=item_id,
        kind=args.kind,
        body=args.text,
        author=args.who,
        source="cli",
        auto=False,
        findings=args.finding or None,
    )
    if created is None:
        raise ValueError("Could not record ticket update.")
    board_lane.stage_out_of_process(
        conn,
        "update",
        created.id,
        {"kind": "update", "change": "created", "itemId": item_id, "updateId": created.id},
    )
    print(f"Updated {args.ticket} ({created.kind}): {created.body}")
    return 0


def verb_list(conn: sqlite3.Connection, args: argparse.Namespace) -> int:
    item_id = _lookup_ticket_id(conn, args.ticket)
    updates = list_updates_for_item(conn, item_id)
    if not updates:
        print(f"No updates on {args.ticket}.")
        return 0
    for upd in updates:
        print("\t".join((_when(upd.createdAt), upd.kind, upd.author, upd.body)))
        for idx, finding in enumerate(upd.findings, start=1):
            print(f"  {idx}. {finding}")
    return 0


class _Parser(argparse.ArgumentParser):
    def error(self, message: str):  # type: ignore[override]
        self.exit(2, f"{self.prog}: {message}\n")


def _parse(argv: list[str] | None) -> tuple[argparse.Namespace, _Parser]:
    parser = _Parser(
        prog="lens_update.py",
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--home", type=Path, help="Lens data home")
    parser.add_argument("--who", help="author name (default: NEXUS_NAME)")
    parser.add_argument("command", choices=("update", "list"))
    parser.add_argument("ticket", help="Ticket reference, e.g. T-278")
    parser.add_argument("text", nargs="?", help="Update text (for update)")
    parser.add_argument(
        "--kind",
        choices=MANUAL_UPDATE_KINDS,
        default="note",
        help="Update kind (default: note)",
    )
    parser.add_argument(
        "--finding",
        action="append",
        default=[],
        help="Finding item (repeatable; only valid with --kind held)",
    )
    args = parser.parse_intermixed_args(argv)
    if args.command == "list":
        if args.who is not None:
            parser.error("--who is for update only")
        if args.text is not None:
            parser.error("list takes no text")
        if args.finding:
            parser.error("--finding is for update only")
    else:
        if not args.text:
            parser.error('update needs text, e.g. update T-278 "Round 2 sent to paul"')
    return args, parser


def main(argv: list[str] | None = None) -> int:
    args, _parser = _parse(argv)
    writes = args.command == "update"
    try:
        if writes:
            who = (args.who if args.who is not None else os.environ.get("NEXUS_NAME", "")).strip()
            if not who:
                raise ValueError("Provide an author name with --who or NEXUS_NAME.")
            args.who = who
        from lens.plugin.data import DataLayerError, open_relational_handle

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
            with conn:
                conn.execute("BEGIN IMMEDIATE" if writes else "BEGIN")
                rc = verb_update(conn, args) if writes else verb_list(conn, args)
        if writes and rc == 0:
            board_lane.nudge_out_of_process(home)
        return rc
    except ValueError as exc:
        print(exc, file=sys.stderr)
        return 1
    except (sqlite3.Error, DataLayerError, OSError, UnicodeError, RuntimeError) as exc:
        print(f"Could not access Action Board updates: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
