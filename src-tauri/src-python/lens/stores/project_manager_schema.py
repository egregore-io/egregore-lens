"""Project manager designation table in the Lens store (``ui-cache.sqlite3``).

NON-REBUILDABLE PRODUCT DATA, owned by Projects. One row per project records
which of the project's runtime links is its project manager (PM): the policy
(``auto``, ``explicit`` or ``cleared``), the selected link's row id and exact
identity, the host's preflight evidence, a monotonic revision and the last
promotion. Nothing can rebuild it from runtime state: never drop, rebuild,
reset or move it, and never treat the file as disposable. It lives in the same
SQLite file as ``projects`` and ``project_runtime_links`` so a link delete and
the designation change it causes are one transaction.

A project without a row reads as ``auto`` with no selection and revision 0;
nothing is backfilled for existing projects.

Migrations follow ``lens.stores.additive_schema`` (additive, one transaction,
a read-only no-op when current). Foreign keys are not enforced by this
store's connector: project and link membership is checked in code inside
each write transaction (``lens.domains.projects.project_manager``). Kept in
its own module so the table can move to another store without touching the
cache connector.
"""
from __future__ import annotations

from typing import Any

from lens.stores.additive_schema import ensure_steps

_PROJECT_MANAGER_OBJECTS: tuple[tuple[str, str, str], ...] = (
    # ``link_*`` is the stored reference: the link's row id plus the identity
    # it had when selected. ``evidence_*`` is the host's preflight evidence
    # (eligibility observed before dispatch, not liveness at commit).
    # ``promoted_*`` records the link removal that promoted this reference.
    # Times are epoch seconds like the other Lens tables, except
    # ``evidence_observed_at``, which keeps the host's epoch milliseconds.
    (
        "table",
        "project_manager",
        """
        CREATE TABLE IF NOT EXISTS project_manager (
            project_id TEXT PRIMARY KEY,
            policy TEXT NOT NULL CHECK (policy IN ('auto', 'explicit', 'cleared')),
            link_row_id TEXT,
            link_kind TEXT,
            link_source TEXT,
            link_target_id TEXT,
            evidence_observed_at INTEGER,
            evidence_source TEXT,
            revision INTEGER NOT NULL CHECK (revision >= 1),
            promoted_from_row_id TEXT,
            promoted_at REAL,
            updated_at REAL NOT NULL,
            CHECK ((link_row_id IS NULL) = (link_kind IS NULL)
                AND (link_row_id IS NULL) = (link_source IS NULL)
                AND (link_row_id IS NULL) = (link_target_id IS NULL)),
            CHECK ((evidence_observed_at IS NULL) = (link_row_id IS NULL)
                AND (evidence_source IS NULL) = (link_row_id IS NULL)),
            CHECK (policy <> 'cleared' OR link_row_id IS NULL),
            CHECK ((promoted_from_row_id IS NULL) = (promoted_at IS NULL)),
            CHECK (promoted_from_row_id IS NULL OR link_row_id IS NOT NULL)
        )
        """,
    ),
    # ``vacated_*`` records the link removal that left the designation without
    # a reference (no valid promotion). It tells "a removal left this unset",
    # which cannot initialise, apart from "never initialised or reset", which
    # can. Added as columns (not in the CREATE above) so fresh and upgraded
    # stores end with the same table definition; SQLite checks the column
    # constraints against existing rows, which hold NULL.
    (
        "column",
        "project_manager.vacated_from_row_id",
        "ALTER TABLE project_manager ADD COLUMN vacated_from_row_id TEXT"
        " CHECK (vacated_from_row_id IS NULL"
        " OR (link_row_id IS NULL AND policy <> 'cleared'))",
    ),
    (
        "column",
        "project_manager.vacated_at",
        "ALTER TABLE project_manager ADD COLUMN vacated_at REAL"
        " CHECK ((vacated_at IS NULL) = (vacated_from_row_id IS NULL))",
    ),
    # ``removal_history_unknown`` = 1: the row was written before this store
    # recorded vacating removals, so whether an ``auto`` row with no
    # reference was reset or left unset by a removal cannot be told. The
    # ADD COLUMN DEFAULT sets 1 on every pre-existing row inside the migration
    # transaction and never runs again; every application write states 0.
    # Nothing about the unknown removal is invented (``vacated_*`` stay NULL)
    # and nothing is inferred from the revision. The domain derives
    # ``reset_required`` from it for ``auto`` rows with no reference.
    (
        "column",
        "project_manager.removal_history_unknown",
        "ALTER TABLE project_manager ADD COLUMN removal_history_unknown INTEGER NOT NULL"
        " DEFAULT 1 CHECK (removal_history_unknown IN (0, 1))",
    ),
)


def ensure_project_manager_schema(conn: Any) -> None:
    """Additively create the project manager table; idempotent, race-safe."""
    ensure_steps(conn, _PROJECT_MANAGER_OBJECTS)
