"""The one ratified comment store migration: C39 revision 1 -> revision 2.

Contract exception (C39): exactly ``comment_entries`` and
``comment_entry_recipients`` are reconstructed once, inside one
``BEGIN IMMEDIATE`` transaction, in SQLite's documented order (create
replacement, copy, verify, drop old, rename). It runs only from a fully
recognised revision 1 state after a dependency preflight. Anything partial or unknown
is refused with no writes. There is never a reset, a fallback rebuild or
``writable_schema``, and no other table is ever rebuilt. This module is not a
generic destructive-upgrade door: the step list, the copied columns and the
checks are fixed here.

State recognition compares the COMPLETE schema of every owned table against
frozen definitions: the normalised CREATE text (SQLite tokens; whitespace and
comments dropped; identifiers unquoted and ASCII-lowercased; string literals
byte-exact; no synonym folding; ``IF NOT EXISTS`` dropped; the object-name
token compared separately), ``PRAGMA table_xinfo``, ``index_list`` and
``index_xinfo``, and the owned named indexes and triggers. Reference shapes
are computed by building the frozen definitions in an in-memory database with
the same SQLite library. Callers hold one read snapshot (or the writer lock)
for every read of one recognition.
"""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from functools import lru_cache
from typing import Any, Callable

#: Test seam for failure injection: called with a step name inside the
#: migration transaction. Production never sets it.
FAILURE_HOOK: Callable[[str, Any], None] | None = None

COPY_BATCH_ROWS = 500

REBUILT_TABLES = ("comment_entries", "comment_entry_recipients")
REPLACEMENT_NAMES = {
    "comment_entries": "_comment_entries_v2_new",
    "comment_entry_recipients": "_comment_entry_recipients_v2_new",
}
LEGACY_TABLES = (
    "comment_threads",
    "comment_thread_recipients",
    "comment_entries",
    "comment_entry_recipients",
    "comment_entry_receipts",
)
CURRENT_NEW_TABLES = ("comment_entry_admissions", "comment_reply_capabilities", "lens_store_identity")
CURRENT_TABLES = LEGACY_TABLES + CURRENT_NEW_TABLES

# ---------------------------------------------------------------------------
# Frozen revision 1: the C39 definitions exactly as main shipped them (37891824).
# ---------------------------------------------------------------------------

_LEGACY_OBJECTS: tuple[tuple[str, str, str], ...] = (
    ('table', 'comment_threads', '''
        CREATE TABLE IF NOT EXISTS comment_threads (
            id TEXT PRIMARY KEY,
            ref_number INTEGER NOT NULL UNIQUE,
            subject_kind TEXT NOT NULL,
            subject_version INTEGER NOT NULL CHECK (subject_version >= 1),
            subject_key TEXT NOT NULL,
            subject_json TEXT NOT NULL,
            project_id TEXT,
            title TEXT,
            state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
            created_at REAL NOT NULL,
            closed_at REAL,
            CHECK ((state = 'closed') = (closed_at IS NOT NULL))
        )
        '''),
    ('index', 'idx_comment_threads_subject', '''
        CREATE INDEX IF NOT EXISTS idx_comment_threads_subject
        ON comment_threads (subject_kind, subject_key, ref_number)
        '''),
    ('index', 'idx_comment_threads_project', '''
        CREATE INDEX IF NOT EXISTS idx_comment_threads_project
        ON comment_threads (project_id, ref_number)
        '''),
    ('table', 'comment_thread_recipients', '''
        CREATE TABLE IF NOT EXISTS comment_thread_recipients (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            source TEXT NOT NULL,
            target_id TEXT NOT NULL,
            added_at REAL NOT NULL,
            removed_at REAL
        )
        '''),
    ('index', 'uq_comment_thread_recipients_active', '''
        CREATE UNIQUE INDEX IF NOT EXISTS uq_comment_thread_recipients_active
        ON comment_thread_recipients (thread_id, project_id, kind, source, target_id)
        WHERE removed_at IS NULL
        '''),
    ('index', 'idx_comment_thread_recipients_thread', '''
        CREATE INDEX IF NOT EXISTS idx_comment_thread_recipients_thread
        ON comment_thread_recipients (thread_id, added_at)
        '''),
    ('trigger', 'trg_comment_thread_recipients_tombstone_only', '''
        CREATE TRIGGER IF NOT EXISTS trg_comment_thread_recipients_tombstone_only
        BEFORE UPDATE ON comment_thread_recipients
        WHEN OLD.removed_at IS NOT NULL OR NEW.removed_at IS NULL
            OR NEW.id IS NOT OLD.id OR NEW.thread_id IS NOT OLD.thread_id
            OR NEW.project_id IS NOT OLD.project_id OR NEW.kind IS NOT OLD.kind
            OR NEW.source IS NOT OLD.source OR NEW.target_id IS NOT OLD.target_id
            OR NEW.added_at IS NOT OLD.added_at
        BEGIN
            SELECT RAISE(ABORT, 'comment thread recipients change only by tombstone');
        END
        '''),
    ('table', 'comment_entries', '''
        CREATE TABLE IF NOT EXISTS comment_entries (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            number INTEGER NOT NULL CHECK (number >= 1),
            kind TEXT NOT NULL CHECK (kind IN ('note', 'ask', 'reply', 'system')),
            author_type TEXT NOT NULL CHECK (author_type IN ('user', 'agent')),
            author_id TEXT NOT NULL,
            author_label TEXT NOT NULL,
            source TEXT NOT NULL CHECK (source IN ('local_user', 'relay')),
            relay_provider_id TEXT,
            relay_message_id TEXT,
            body TEXT NOT NULL,
            created_at REAL NOT NULL,
            CHECK (source = 'relay' OR author_type = 'user'),
            CHECK (source <> 'relay'
                OR (relay_provider_id IS NOT NULL AND relay_message_id IS NOT NULL)),
            CHECK (source <> 'local_user'
                OR (relay_provider_id IS NULL AND relay_message_id IS NULL)),
            UNIQUE (thread_id, number)
        )
        '''),
    ('index', 'uq_comment_entries_relay', '''
        CREATE UNIQUE INDEX IF NOT EXISTS uq_comment_entries_relay
        ON comment_entries (relay_provider_id, relay_message_id)
        WHERE relay_message_id IS NOT NULL
        '''),
    ('trigger', 'trg_comment_entries_append_only', '''
        CREATE TRIGGER IF NOT EXISTS trg_comment_entries_append_only
        BEFORE UPDATE ON comment_entries
        BEGIN
            SELECT RAISE(ABORT, 'comments are append-only');
        END
        '''),
    ('table', 'comment_entry_recipients', '''
        CREATE TABLE IF NOT EXISTS comment_entry_recipients (
            id TEXT PRIMARY KEY,
            entry_id TEXT NOT NULL,
            thread_recipient_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            source TEXT NOT NULL,
            target_id TEXT NOT NULL,
            agent_id TEXT,
            session_id TEXT,
            admitted_at REAL NOT NULL,
            UNIQUE (entry_id, project_id, kind, source, target_id)
        )
        '''),
    ('trigger', 'trg_comment_entry_recipients_frozen', '''
        CREATE TRIGGER IF NOT EXISTS trg_comment_entry_recipients_frozen
        BEFORE UPDATE ON comment_entry_recipients
        BEGIN
            SELECT RAISE(ABORT, 'a comment recipient snapshot is frozen');
        END
        '''),
    ('table', 'comment_entry_receipts', '''
        CREATE TABLE IF NOT EXISTS comment_entry_receipts (
            id TEXT PRIMARY KEY,
            entry_recipient_id TEXT NOT NULL,
            number INTEGER NOT NULL CHECK (number >= 1),
            state TEXT NOT NULL
                CHECK (state IN ('not_sent', 'accepted_by_bus', 'failed', 'unknown')),
            provider_id TEXT,
            message_id TEXT,
            detail TEXT NOT NULL DEFAULT '',
            recorded_at REAL NOT NULL,
            CHECK (state <> 'accepted_by_bus'
                OR (provider_id IS NOT NULL AND message_id IS NOT NULL)),
            CHECK (state <> 'not_sent' OR message_id IS NULL),
            UNIQUE (entry_recipient_id, number)
        )
        '''),
    ('index', 'idx_comment_entry_receipts_message', '''
        CREATE INDEX IF NOT EXISTS idx_comment_entry_receipts_message
        ON comment_entry_receipts (provider_id, message_id)
        WHERE message_id IS NOT NULL
        '''),
    ('trigger', 'trg_comment_entry_receipts_append_only', '''
        CREATE TRIGGER IF NOT EXISTS trg_comment_entry_receipts_append_only
        BEFORE UPDATE ON comment_entry_receipts
        BEGIN
            SELECT RAISE(ABORT, 'comment receipts are append-only');
        END
        '''),
)

_LEGACY_BY_NAME = {name: sql for _kind, name, sql in _LEGACY_OBJECTS}

# ---------------------------------------------------------------------------
# revision 2: the rebuilt tables, their owned objects, and the new tables.
# ---------------------------------------------------------------------------

_CURRENT_TABLE_TEMPLATES = {
    "comment_entries": """
        CREATE TABLE IF NOT EXISTS {name} (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            number INTEGER NOT NULL CHECK (number >= 1),
            kind TEXT NOT NULL CHECK (kind IN ('note', 'ask', 'reply', 'system')),
            author_type TEXT NOT NULL CHECK (author_type IN ('user', 'agent')),
            author_id TEXT NOT NULL,
            author_label TEXT NOT NULL,
            source TEXT NOT NULL CHECK (source IN ('local_user', 'relay', 'local_reply_door')),
            relay_provider_id TEXT,
            relay_message_id TEXT,
            body TEXT NOT NULL,
            created_at REAL NOT NULL,
            metadata_json TEXT,
            reply_to_entry_id TEXT,
            reply_capability_id TEXT,
            CHECK (source <> 'local_user' OR author_type = 'user'),
            CHECK (source <> 'relay'
                OR (relay_provider_id IS NOT NULL AND relay_message_id IS NOT NULL)),
            CHECK (source = 'relay'
                OR (relay_provider_id IS NULL AND relay_message_id IS NULL)),
            CHECK (source <> 'local_reply_door' OR (kind = 'reply' AND author_type = 'agent'
                AND reply_to_entry_id IS NOT NULL AND reply_capability_id IS NOT NULL)),
            CHECK (source = 'local_reply_door'
                OR (reply_to_entry_id IS NULL AND reply_capability_id IS NULL)),
            UNIQUE (thread_id, number)
        )
        """,
    "comment_entry_recipients": """
        CREATE TABLE IF NOT EXISTS {name} (
            id TEXT PRIMARY KEY,
            entry_id TEXT NOT NULL,
            origin TEXT NOT NULL,
            thread_recipient_id TEXT,
            mention_ordinal INTEGER,
            link_id TEXT,
            project_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            source TEXT NOT NULL,
            target_id TEXT NOT NULL,
            label TEXT,
            agent_id TEXT,
            session_id TEXT,
            admitted_at REAL NOT NULL,
            admission_version INTEGER,
            CHECK (origin IN ('thread', 'mention')),
            CHECK ((origin = 'thread') = (thread_recipient_id IS NOT NULL)),
            CHECK ((origin = 'mention') = (mention_ordinal IS NOT NULL)),
            CHECK (admission_version IS NULL OR admission_version = 2),
            CHECK (admission_version IS NULL OR label IS NOT NULL),
            CHECK (origin <> 'mention' OR (link_id IS NOT NULL AND admission_version = 2)),
            CHECK (admission_version IS NOT NULL OR (origin = 'thread' AND label IS NULL
                AND link_id IS NULL AND mention_ordinal IS NULL)),
            UNIQUE (entry_id, project_id, kind, source, target_id)
        )
        """,
}

#: Owned indexes and triggers of the two rebuilt tables, created after rename.
_CURRENT_REBUILT_DEPENDENTS: tuple[tuple[str, str, str], ...] = (
    ("index", "uq_comment_entries_relay", _LEGACY_BY_NAME["uq_comment_entries_relay"]),
    (
        "index",
        "uq_comment_entries_reply_capability",
        """
        CREATE UNIQUE INDEX IF NOT EXISTS uq_comment_entries_reply_capability
        ON comment_entries (reply_capability_id)
        WHERE reply_capability_id IS NOT NULL
        """,
    ),
    ("trigger", "trg_comment_entries_append_only", _LEGACY_BY_NAME["trg_comment_entries_append_only"]),
    (
        "trigger",
        "trg_comment_entry_recipients_frozen",
        _LEGACY_BY_NAME["trg_comment_entry_recipients_frozen"],
    ),
)

_REPLY_CAPABILITY_IMMUTABLE = (
    "id", "request_id", "entry_recipient_id", "entry_id", "thread_id", "store_identity_id",
    "profile_binding", "authority_kind", "authority_account_uid", "authority_ref",
    "project_id", "kind", "source", "target_id", "link_id", "label", "digest",
    "issued_at_ms", "expires_at_ms",
)

#: Tables new in revision 2 (created additively, in the same transaction).
_CURRENT_NEW_OBJECTS: tuple[tuple[str, str, str], ...] = (
    (
        "table",
        "comment_entry_admissions",
        """
        CREATE TABLE IF NOT EXISTS comment_entry_admissions (
            entry_id TEXT PRIMARY KEY,
            admission_version INTEGER NOT NULL CHECK (admission_version = 2),
            thread_id TEXT NOT NULL,
            store_identity_id TEXT NOT NULL,
            authority_kind TEXT NOT NULL,
            authority_account_uid INTEGER NOT NULL,
            authority_ref TEXT,
            request_digest TEXT NOT NULL,
            recipient_count INTEGER NOT NULL CHECK (recipient_count BETWEEN 1 AND 32),
            admitted_at_ms INTEGER NOT NULL,
            CHECK (authority_kind <> 'host_local_user' OR authority_ref IS NULL)
        )
        """,
    ),
    (
        "trigger",
        "trg_comment_entry_admissions_frozen",
        """
        CREATE TRIGGER IF NOT EXISTS trg_comment_entry_admissions_frozen
        BEFORE UPDATE ON comment_entry_admissions
        BEGIN
            SELECT RAISE(ABORT, 'a comment admission is frozen');
        END
        """,
    ),
    (
        "table",
        "comment_reply_capabilities",
        """
        CREATE TABLE IF NOT EXISTS comment_reply_capabilities (
            id TEXT PRIMARY KEY,
            request_id TEXT NOT NULL UNIQUE,
            entry_recipient_id TEXT NOT NULL UNIQUE,
            entry_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            store_identity_id TEXT NOT NULL,
            profile_binding TEXT NOT NULL,
            authority_kind TEXT NOT NULL,
            authority_account_uid INTEGER NOT NULL,
            authority_ref TEXT,
            project_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            source TEXT NOT NULL,
            target_id TEXT NOT NULL,
            link_id TEXT,
            label TEXT NOT NULL,
            digest TEXT NOT NULL UNIQUE,
            issued_at_ms INTEGER NOT NULL,
            expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms = issued_at_ms + 86400000),
            state TEXT NOT NULL CHECK (state IN ('issued', 'consumed', 'revoked')),
            state_at_ms INTEGER,
            revoked_reason TEXT,
            reply_entry_id TEXT UNIQUE,
            submission_digest TEXT,
            CHECK (revoked_reason IS NULL OR revoked_reason IN
                ('thread_closed', 'cancelled', 'target_deleted', 'access_revoked',
                 'recipient_removed')),
            CHECK (authority_kind <> 'host_local_user' OR authority_ref IS NULL),
            CHECK (state <> 'issued' OR (state_at_ms IS NULL AND revoked_reason IS NULL
                AND reply_entry_id IS NULL AND submission_digest IS NULL)),
            CHECK (state <> 'consumed' OR (state_at_ms IS NOT NULL AND revoked_reason IS NULL
                AND reply_entry_id IS NOT NULL AND submission_digest IS NOT NULL)),
            CHECK (state <> 'revoked' OR (state_at_ms IS NOT NULL AND revoked_reason IS NOT NULL
                AND reply_entry_id IS NULL AND submission_digest IS NULL)),
            CHECK (state_at_ms IS NULL OR state_at_ms >= issued_at_ms)
        )
        """,
    ),
    (
        "index",
        "idx_comment_reply_capabilities_thread_state",
        """
        CREATE INDEX IF NOT EXISTS idx_comment_reply_capabilities_thread_state
        ON comment_reply_capabilities (thread_id, state)
        """,
    ),
    (
        "index",
        "idx_comment_reply_capabilities_target",
        """
        CREATE INDEX IF NOT EXISTS idx_comment_reply_capabilities_target
        ON comment_reply_capabilities (project_id, kind, source, target_id, state)
        """,
    ),
    (
        "index",
        "idx_comment_reply_capabilities_link",
        """
        CREATE INDEX IF NOT EXISTS idx_comment_reply_capabilities_link
        ON comment_reply_capabilities (link_id)
        """,
    ),
    (
        "index",
        "idx_comment_reply_capabilities_authority",
        """
        CREATE INDEX IF NOT EXISTS idx_comment_reply_capabilities_authority
        ON comment_reply_capabilities (authority_ref)
        """,
    ),
    (
        "trigger",
        "trg_comment_reply_capabilities_transition",
        """
        CREATE TRIGGER IF NOT EXISTS trg_comment_reply_capabilities_transition
        BEFORE UPDATE ON comment_reply_capabilities
        WHEN OLD.state <> 'issued' OR NEW.state NOT IN ('consumed', 'revoked')
            """ + "\n            ".join(
            f"OR NEW.{column} IS NOT OLD.{column}" for column in _REPLY_CAPABILITY_IMMUTABLE
        ) + """
        BEGIN
            SELECT RAISE(ABORT, 'reply capabilities change only from issued to consumed or revoked');
        END
        """,
    ),
    (
        "table",
        "lens_store_identity",
        """
        CREATE TABLE IF NOT EXISTS lens_store_identity (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            id TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL
        )
        """,
    ),
    (
        "trigger",
        "trg_lens_store_identity_immutable",
        """
        CREATE TRIGGER IF NOT EXISTS trg_lens_store_identity_immutable
        BEFORE UPDATE ON lens_store_identity
        BEGIN
            SELECT RAISE(ABORT, 'the store identity never changes');
        END
        """,
    ),
    (
        "trigger",
        "trg_lens_store_identity_permanent",
        """
        CREATE TRIGGER IF NOT EXISTS trg_lens_store_identity_permanent
        BEFORE DELETE ON lens_store_identity
        BEGIN
            SELECT RAISE(ABORT, 'the store identity is never deleted');
        END
        """,
    ),
)


def current_table_sql(table: str) -> str:
    """The canonical revision 2 CREATE statement of a rebuilt table."""
    return _CURRENT_TABLE_TEMPLATES[table].format(name=table)


def _current_objects() -> tuple[tuple[str, str, str], ...]:
    out: list[tuple[str, str, str]] = []
    rebuilt_dependents = {name for _kind, name, _sql in _CURRENT_REBUILT_DEPENDENTS}
    for kind, name, sql in _LEGACY_OBJECTS:
        if name in REBUILT_TABLES:
            out.append((kind, name, current_table_sql(name)))
            table = name
            out.extend(step for step in _CURRENT_REBUILT_DEPENDENTS if _owner_of(step) == table)
        elif name in rebuilt_dependents:
            continue
        else:
            out.append((kind, name, sql))
    out.extend(_CURRENT_NEW_OBJECTS)
    return tuple(out)


def _owner_of(step: tuple[str, str, str]) -> str:
    return "comment_entry_recipients" if "comment_entry_recipients" in step[1] else "comment_entries"


#: Every revision 2 object in creation order (the live DDL builds a fresh store from this).
CURRENT_OBJECTS: tuple[tuple[str, str, str], ...] = _current_objects()

# ---------------------------------------------------------------------------
# Tokenizer and normalisation
# ---------------------------------------------------------------------------


class _TokenizeError(ValueError):
    pass


_OPERATORS = ("->>", "->", "||", "<<", ">>", "<=", ">=", "==", "!=", "<>")
_PUNCTUATION = set("(),;.=<>+-*/%&|~")


def _ascii_lower(value: str) -> str:
    return "".join(chr(ord(ch) + 32) if "A" <= ch <= "Z" else ch for ch in value)


def _end_quote(sql: str, start: int, quote: str) -> int:
    index = start + 1
    while True:
        found = sql.find(quote, index)
        if found < 0:
            raise _TokenizeError("unterminated quote")
        if found + 1 < len(sql) and sql[found + 1] == quote:
            index = found + 2
            continue
        return found + 1


def tokens(sql: str) -> list[tuple[str, str]]:
    """SQLite tokens: whitespace/comments dropped, identifiers unquoted and
    ASCII-lowercased, string literals kept byte-exact."""
    out: list[tuple[str, str]] = []
    i, n = 0, len(sql)
    while i < n:
        ch = sql[i]
        if ch.isspace():
            i += 1
        elif sql.startswith("--", i):
            end = sql.find("\n", i)
            i = n if end < 0 else end + 1
        elif sql.startswith("/*", i):
            end = sql.find("*/", i + 2)
            if end < 0:
                raise _TokenizeError("unterminated comment")
            i = end + 2
        elif ch in "xX" and i + 1 < n and sql[i + 1] == "'":
            end = _end_quote(sql, i + 1, "'")
            out.append(("blob", _ascii_lower(sql[i + 2:end - 1])))
            i = end
        elif ch == "'":
            end = _end_quote(sql, i, "'")
            out.append(("str", sql[i + 1:end - 1].replace("''", "'")))
            i = end
        elif ch in "\"`":
            end = _end_quote(sql, i, ch)
            out.append(("id", _ascii_lower(sql[i + 1:end - 1].replace(ch * 2, ch))))
            i = end
        elif ch == "[":
            end = sql.find("]", i)
            if end < 0:
                raise _TokenizeError("unterminated bracket identifier")
            out.append(("id", _ascii_lower(sql[i + 1:end])))
            i = end + 1
        elif ch.isdigit() or (ch == "." and i + 1 < n and sql[i + 1].isdigit()):
            j = i
            while j < n and (sql[j].isalnum() or sql[j] in "._" or (sql[j] in "+-" and sql[j - 1] in "eE")):
                j += 1
            out.append(("num", sql[i:j]))
            i = j
        elif ch.isalpha() or ch == "_" or ord(ch) > 127:
            j = i
            while j < n and (sql[j].isalnum() or sql[j] in "_$" or ord(sql[j]) > 127):
                j += 1
            out.append(("id", _ascii_lower(sql[i:j])))
            i = j
        else:
            for op in _OPERATORS:
                if sql.startswith(op, i):
                    out.append(("op", op))
                    i += len(op)
                    break
            else:
                if ch not in _PUNCTUATION:
                    raise _TokenizeError(f"unexpected character {ch!r}")
                out.append(("op", ch))
                i += 1
    return out


def normalise(sql: str) -> tuple[str, tuple[tuple[str, str], ...]]:
    """(object name, token list with the name token replaced and IF NOT EXISTS dropped)."""
    toks = tokens(sql)
    i = 0
    if not toks or toks[0] != ("id", "create"):
        raise _TokenizeError("not a CREATE statement")
    i = 1
    while i < len(toks) and toks[i][1] in ("temp", "temporary", "unique"):
        i += 1
    if i >= len(toks) or toks[i][1] not in ("table", "index", "trigger", "view"):
        raise _TokenizeError("unknown CREATE kind")
    header = toks[: i + 1]
    i += 1
    if [t[1] for t in toks[i:i + 3]] == ["if", "not", "exists"]:
        i += 3
    if i + 2 < len(toks) and toks[i + 1] == ("op", "."):
        i += 2  # schema-qualified name
    if i >= len(toks) or toks[i][0] != "id":
        raise _TokenizeError("missing object name")
    return toks[i][1], tuple(header) + (("name", ""),) + tuple(toks[i + 1:])


# ---------------------------------------------------------------------------
# Shapes and recognition
# ---------------------------------------------------------------------------

#: Test seam: called with a table name between recognition reads.
RECOGNITION_READ_HOOK: Callable[[str], None] | None = None


@dataclass(frozen=True)
class TableShape:
    tokens: tuple
    columns: tuple
    indexes: frozenset
    triggers: frozenset


@dataclass(frozen=True)
class Recognition:
    state: str  # "absent" | "revision 1" | "revision 2" | "unknown"
    reason: str = ""


def _quoted(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def table_shape(conn: Any, table: str) -> TableShape | None:
    """The complete owned shape of one main-schema table, or None if absent."""
    row = conn.execute(
        "SELECT sql FROM main.sqlite_master WHERE type = 'table' AND lower(name) = ?",
        (table,),
    ).fetchone()
    if row is None:
        return None
    _name, table_tokens = normalise(str(row[0]))
    columns = tuple(
        (r[0], r[1], str(r[2]).upper(), r[3], r[4], r[5], r[6])
        for r in conn.execute(f"PRAGMA main.table_xinfo({_quoted(table)})").fetchall()
    )
    indexes = set()
    for _seq, name, unique, origin, partial in conn.execute(
        f"PRAGMA main.index_list({_quoted(table)})"
    ).fetchall():
        info = tuple(tuple(r) for r in conn.execute(f"PRAGMA main.index_xinfo({_quoted(name)})").fetchall())
        if origin == "c":
            sql = conn.execute(
                "SELECT sql FROM main.sqlite_master WHERE type = 'index' AND name = ?", (name,)
            ).fetchone()[0]
            index_name, index_tokens = normalise(str(sql))
            indexes.add((origin, unique, partial, _ascii_lower(index_name), info, index_tokens))
        else:
            indexes.add((origin, unique, partial, None, info, None))
    triggers = frozenset(
        (_ascii_lower(str(name)), normalise(str(sql))[1])
        for name, sql in conn.execute(
            "SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND lower(tbl_name) = ?",
            (table,),
        ).fetchall()
    )
    return TableShape(table_tokens, columns, frozenset(indexes), triggers)


@lru_cache(maxsize=None)
def _reference(version: str) -> dict[str, TableShape]:
    # Stdlib only: lens_thread.py imports this under a bare system python3 -I.
    from lens.stores.standalone_sqlite import open_memory

    objects = _LEGACY_OBJECTS if version == "v1" else CURRENT_OBJECTS
    tables = LEGACY_TABLES if version == "v1" else CURRENT_TABLES
    mem = open_memory()
    try:
        for _kind, _name, sql in objects:
            mem.execute(sql)
        return {table: table_shape(mem, table) for table in tables}
    finally:
        mem.close()


def _read_hook(table: str) -> None:
    if RECOGNITION_READ_HOOK is not None:
        RECOGNITION_READ_HOOK(table)


def table_state(conn: Any, table: str) -> str:
    """One table on its own, proven across main and TEMP:

    - "absent": no object of any type holds the name in main or TEMP (ASCII
      case-insensitive) and nothing in TEMP is attached to it;
    - "exact": the name is the revision 2 table with exactly its owned indexes and
      triggers (``table_shape``), and nothing in TEMP holds or shadows it.
      Exactness is about the table and its owned dependencies: an unrelated
      main trigger that merely shares the name while attached to another
      table does not change it;
    - "unknown": anything else, e.g. a view, index or trigger holding the
      name in main WITHOUT the canonical table (a non-table occupant), or a
      TEMP object holding, shadowing or watching it.
    """
    try:
        shadow = conn.execute(
            "SELECT 1 FROM temp.sqlite_master WHERE lower(name) = ? OR lower(tbl_name) = ? LIMIT 1",
            (table, table),
        ).fetchone()
        occupant = conn.execute(
            "SELECT 1 FROM main.sqlite_master WHERE lower(name) = ? LIMIT 1", (table,)
        ).fetchone()
        shape = table_shape(conn, table)
    except _TokenizeError:
        return "unknown"
    if shadow is not None:
        return "unknown"
    if occupant is None:
        return "absent"
    if shape is None:  # the name is held by another object type
        return "unknown"
    return "exact" if shape == _reference("v2")[table] else "unknown"


def recognise_state(conn: Any) -> Recognition:
    """Recognise the whole comment store. The caller holds one read snapshot
    (or the writer lock) for all of these reads."""
    present = {
        _ascii_lower(str(r[0]))
        for r in conn.execute("SELECT name FROM main.sqlite_master WHERE type = 'table'").fetchall()
    }
    leftovers = sorted(set(REPLACEMENT_NAMES.values()) & present)
    if leftovers:
        return Recognition("unknown", "leftover replacement table " + leftovers[0])
    owned = present & set(CURRENT_TABLES)
    if not owned:
        return Recognition("absent")
    temp = conn.execute(
        "SELECT name FROM temp.sqlite_master WHERE lower(tbl_name) IN (%s) LIMIT 1"
        % ", ".join("?" for _ in CURRENT_TABLES),
        CURRENT_TABLES,
    ).fetchone()
    if temp is not None:
        return Recognition("unknown", "temporary object on a comment table: " + str(temp[0])[:64])
    if owned == set(LEGACY_TABLES):
        version, tables = "v1", LEGACY_TABLES
    elif owned == set(CURRENT_TABLES):
        version, tables = "v2", CURRENT_TABLES
    else:
        return Recognition("unknown", "incomplete comment table set")
    reference = _reference(version)
    mismatched = []
    for table in tables:
        _read_hook(table)
        try:
            shape = table_shape(conn, table)
        except _TokenizeError:
            return Recognition("unknown", f"unparseable definition of {table}")
        if shape != reference[table]:
            mismatched.append(table)
    if mismatched:
        return Recognition("unknown", "unrecognised definition of " + ", ".join(mismatched))
    if version == "v2":
        (count,) = conn.execute("SELECT COUNT(*) FROM lens_store_identity").fetchone()
        if count != 1:
            return Recognition("unknown", "store identity row missing")
    return Recognition(version)


# ---------------------------------------------------------------------------
# Preflight
# ---------------------------------------------------------------------------


class Refusal(Exception):
    """Refuse: the store is left exactly as it was."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason[:200]


class VerificationFailure(Refusal):
    """A copy or result check failed; the transaction must be rolled back."""


def connection_settings_problem(conn: Any) -> str | None:
    if sqlite3.sqlite_version_info < (3, 35, 0):
        return "SQLite 3.35 or newer is required"
    for pragma in ("foreign_keys", "legacy_alter_table", "writable_schema"):
        if int(conn.execute(f"PRAGMA {pragma}").fetchone()[0]) != 0:
            return f"PRAGMA {pragma} must be off"
    schemas = {str(r[1]) for r in conn.execute("PRAGMA database_list").fetchall()}
    if schemas - {"main", "temp"}:
        return "an attached database is present"
    return None


def _names_a_target(tok_kind: str, value: str, targets: set[str]) -> bool:
    """Whether one token may name a rebuilt table, in any form SQLite accepts.

    Identifiers arrive unquoted and ASCII-lowercased (bare, "double", `back`
    and [bracket] forms). SQLite also accepts a 'single-quoted' string as a
    table name (``FROM 'comment_entries'``), so string literals count too,
    and conservatively: a literal that merely contains a target name, in any
    ASCII case, is treated as a reference. Blob literals cannot be names.
    """
    if tok_kind == "id":
        return value in targets
    if tok_kind == "str":
        lowered = _ascii_lower(value)
        return any(target in lowered for target in targets)
    return False


def _reference_problem(conn: Any) -> str | None:
    """Any object outside the two tables that names them (or their
    replacements) in any quoting form, or that cannot be tokenised. Run
    before any write: a dependent object missed here would make the
    rebuild's DROP/RENAME fail on the shared store."""
    targets = set(REBUILT_TABLES) | set(REPLACEMENT_NAMES.values())
    for schema in ("main", "temp"):
        rows = conn.execute(
            f"SELECT type, name, tbl_name, sql FROM {schema}.sqlite_master WHERE sql IS NOT NULL"
        ).fetchall()
        for kind, name, tbl_name, sql in rows:
            if _ascii_lower(str(tbl_name)) in targets:
                continue
            try:
                found = tokens(str(sql))
            except _TokenizeError:
                return f"unparseable {kind} {str(name)[:64]}"
            if any(_names_a_target(tok_kind, value, targets) for tok_kind, value in found):
                return f"{kind} {str(name)[:64]} references a rebuilt table"
        for (table,) in conn.execute(
            f"SELECT name FROM {schema}.sqlite_master WHERE type = 'table'"
        ).fetchall():
            for fk in conn.execute(f"PRAGMA {schema}.foreign_key_list({_quoted(str(table))})").fetchall():
                if _ascii_lower(str(fk[2])) in targets:
                    return f"foreign key on {str(table)[:64]} references a rebuilt table"
    return None


#: Every object revision 1 attaches to the two rebuilt tables (automatic indexes aside).
_LEGACY_ATTACHED = {
    "comment_entries": {
        ("table", "comment_entries"),
        ("index", "uq_comment_entries_relay"),
        ("trigger", "trg_comment_entries_append_only"),
    },
    "comment_entry_recipients": {
        ("table", "comment_entry_recipients"),
        ("trigger", "trg_comment_entry_recipients_frozen"),
    },
}


def preflight(conn: Any) -> None:
    problem = connection_settings_problem(conn) or _reference_problem(conn)
    if problem:
        raise Refusal(problem)
    for table, owned in _LEGACY_ATTACHED.items():
        attached = {
            (str(kind), _ascii_lower(str(name)))
            for kind, name in conn.execute(
                "SELECT type, name FROM main.sqlite_master WHERE lower(tbl_name) = ?", (table,)
            ).fetchall()
        }
        unknown = {
            item for item in attached - owned
            if not (item[0] == "index" and item[1].startswith(f"sqlite_autoindex_{table}_"))
        }
        if unknown:
            raise Refusal(f"unknown object attached to {table}")


# ---------------------------------------------------------------------------
# Migration
# ---------------------------------------------------------------------------

LEGACY_COLUMNS = {
    "comment_entries": (
        "id", "thread_id", "number", "kind", "author_type", "author_id", "author_label",
        "source", "relay_provider_id", "relay_message_id", "body", "created_at",
    ),
    "comment_entry_recipients": (
        "id", "entry_id", "thread_recipient_id", "project_id", "kind", "source", "target_id",
        "agent_id", "session_id", "admitted_at",
    ),
}
_NEW_COLUMN_DEFAULTS = {
    "comment_entries": (
        ("metadata_json", "NULL"),
        ("reply_to_entry_id", "NULL"),
        ("reply_capability_id", "NULL"),
    ),
    "comment_entry_recipients": (
        ("origin", "'thread'"),
        ("mention_ordinal", "NULL"),
        ("link_id", "NULL"),
        ("label", "NULL"),
        ("admission_version", "NULL"),
    ),
}
_ORPHAN_QUERIES = (
    "SELECT COUNT(*) FROM comment_entry_receipts r WHERE NOT EXISTS"
    " (SELECT 1 FROM comment_entry_recipients s WHERE s.id = r.entry_recipient_id)",
    "SELECT COUNT(*) FROM comment_entry_recipients s WHERE NOT EXISTS"
    " (SELECT 1 FROM comment_entries e WHERE e.id = s.entry_id)",
    "SELECT COUNT(*) FROM comment_entries e WHERE NOT EXISTS"
    " (SELECT 1 FROM comment_threads t WHERE t.id = e.thread_id)",
)


def _hook(name: str, conn: Any) -> None:
    if FAILURE_HOOK is not None:
        FAILURE_HOOK(name, conn)


def _baseline(conn: Any) -> tuple[dict[str, int], tuple[int, ...]]:
    counts = {t: int(conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]) for t in LEGACY_TABLES}
    orphans = tuple(int(conn.execute(q).fetchone()[0]) for q in _ORPHAN_QUERIES)
    return counts, orphans


def _copy_sql(table: str) -> str:
    old = LEGACY_COLUMNS[table]
    new_columns = [column for column, _default in _NEW_COLUMN_DEFAULTS[table]]
    defaults = [default for _column, default in _NEW_COLUMN_DEFAULTS[table]]
    return (
        f"INSERT INTO {REPLACEMENT_NAMES[table]} (rowid, {', '.join(old + tuple(new_columns))}) "
        f"SELECT rowid, {', '.join(old + tuple(defaults))} FROM {table} ORDER BY rowid"
    )


def _mismatch_condition(columns: tuple[str, ...]) -> str:
    parts = []
    for c in columns:
        parts.append(
            f"typeof(n.{c}) IS NOT typeof(o.{c})"
            f" OR (typeof(o.{c}) IN ('integer', 'real', 'null') AND NOT (n.{c} IS o.{c}))"
            f" OR (typeof(o.{c}) IN ('text', 'blob')"
            f" AND NOT (CAST(n.{c} AS BLOB) IS CAST(o.{c} AS BLOB)))"
        )
    return " OR ".join(f"({p})" for p in parts)


def verify_copy(conn: Any, table: str) -> None:
    """Storage-class-aware comparison of every revision 1 column, in rowid batches."""
    old, new = table, REPLACEMENT_NAMES[table]
    if conn.execute(f"SELECT COUNT(*) FROM {old}").fetchone() != conn.execute(
        f"SELECT COUNT(*) FROM {new}"
    ).fetchone():
        raise VerificationFailure(f"{table} row count differs after copy")
    condition = _mismatch_condition(LEGACY_COLUMNS[table])
    after: int | None = None
    while True:
        boundary = conn.execute(
            f"SELECT rowid FROM {old} WHERE (?1 IS NULL OR rowid > ?1) ORDER BY rowid"
            f" LIMIT 1 OFFSET {COPY_BATCH_ROWS - 1}",
            (after,),
        ).fetchone()
        if boundary is None:
            boundary = conn.execute(
                f"SELECT MAX(rowid) FROM {old} WHERE (?1 IS NULL OR rowid > ?1)", (after,)
            ).fetchone()
        upto = boundary[0] if boundary else None
        if upto is None:
            break
        bad = conn.execute(
            f"SELECT o.rowid FROM {old} o LEFT JOIN {new} n ON n.rowid = o.rowid"
            f" WHERE (?1 IS NULL OR o.rowid > ?1) AND o.rowid <= ?2"
            f" AND (n.rowid IS NULL OR {condition}) LIMIT 1",
            (after, upto),
        ).fetchone()
        if bad is not None:
            raise VerificationFailure(f"{table} differs after copy")
        after = upto
    defaults_ok = " AND ".join(
        f"{column} IS {default}" for column, default in _NEW_COLUMN_DEFAULTS[table]
    )
    (wrong,) = conn.execute(f"SELECT COUNT(*) FROM {new} WHERE NOT ({defaults_ok})").fetchone()
    if wrong:
        raise VerificationFailure(f"{table} new columns hold non-default values")


def originals_pass_quick_check(conn: Any) -> bool:
    """After a rollback: the original two tables are structurally sound."""
    for table in REBUILT_TABLES:
        row = conn.execute(f"PRAGMA quick_check({_quoted(table)})").fetchone()
        if row is None or row[0] != "ok":
            return False
    return True


def _verify_result(conn: Any, counts: dict[str, int], orphans: tuple[int, ...]) -> None:
    if recognise_state(conn).state != "v2":
        raise VerificationFailure("the migrated schema is not exact v2")
    problem = _reference_problem(conn)
    if problem:
        raise VerificationFailure(problem)
    after_counts, after_orphans = _baseline(conn)
    if after_counts != counts or after_orphans != orphans:
        raise VerificationFailure("row or reference counts changed")
    for table in REBUILT_TABLES:
        if conn.execute(f"PRAGMA foreign_key_check({_quoted(table)})").fetchone() is not None:
            raise VerificationFailure(f"foreign key check failed for {table}")
        if conn.execute(f"PRAGMA quick_check({_quoted(table)})").fetchone()[0] != "ok":
            raise VerificationFailure(f"quick_check failed for {table}")


def seed_store_identity(conn: Any) -> None:
    import secrets
    import time

    conn.execute(
        "INSERT OR IGNORE INTO lens_store_identity (singleton, id, created_at_ms) VALUES (1, ?, ?)",
        (secrets.token_hex(16), int(time.time() * 1000)),
    )


def migrate_legacy_comment_threads(conn: Any) -> None:
    """Rebuild the two tables and add the revision 2 objects. The caller holds
    ``BEGIN IMMEDIATE``, has recognised exact revision 1 under that lock, and rolls
    back on any exception."""
    preflight(conn)
    counts, orphans = _baseline(conn)
    changes_before = conn.total_changes
    for table in REBUILT_TABLES:
        conn.execute(_CURRENT_TABLE_TEMPLATES[table].format(name=REPLACEMENT_NAMES[table]))
    _hook("after_create", conn)
    for table in REBUILT_TABLES:
        conn.execute(_copy_sql(table))
    _hook("after_copy", conn)
    for table in REBUILT_TABLES:
        verify_copy(conn, table)
    copied = counts["comment_entries"] + counts["comment_entry_recipients"]
    if conn.total_changes - changes_before != copied:
        raise VerificationFailure("unexpected writes during the copy")
    _hook("verify_copy", conn)
    for table in REBUILT_TABLES:
        conn.execute(f"DROP TABLE {table}")
    _hook("after_drop", conn)
    for table in REBUILT_TABLES:
        conn.execute(f"ALTER TABLE {REPLACEMENT_NAMES[table]} RENAME TO {table}")
    _hook("after_rename", conn)
    for _kind, _name, sql in _CURRENT_REBUILT_DEPENDENTS:
        conn.execute(sql)
    _hook("after_dependents", conn)
    for _kind, _name, sql in _CURRENT_NEW_OBJECTS:
        conn.execute(sql)
    seed_store_identity(conn)
    _verify_result(conn, counts, orphans)
    _hook("verify_result", conn)
