"""Display-alias counters for Lens product records (``T-12``, ``TR-3``, ``TH-7``).

A readable reference is a display ALIAS of a record's immutable opaque
primary id, unique within this Lens data root only (another data root has
its own numbering). Each kind has a dedicated counter row that only grows.
A number is allocated inside the write transaction that inserts the record,
so concurrent writers never get the same number, and it is never recycled
after a delete. Numbers are never derived from ``COUNT``/``MAX``.
"""
from __future__ import annotations

from typing import Any

REF_COUNTERS_STEP: tuple[str, str, str] = (
    "table",
    "ref_counters",
    """
    CREATE TABLE IF NOT EXISTS ref_counters (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL CHECK (value >= 0)
    )
    """,
)


def allocate_ref_number(conn: Any, counter: str) -> int:
    """Hand out the next number for ``counter``; the caller holds the write transaction."""
    row = conn.execute("SELECT value FROM ref_counters WHERE name = ?", (counter,)).fetchone()
    value = (int(row[0]) if row else 0) + 1
    conn.execute(
        """
        INSERT INTO ref_counters (name, value) VALUES (?, ?)
        ON CONFLICT(name) DO UPDATE SET value = excluded.value
        """,
        (counter, value),
    )
    return value
