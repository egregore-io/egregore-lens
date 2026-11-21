"""Project manager (PM) designation: trusted Projects verbs (contract C41).

A project may designate one of its runtime links as its PM. Core stores a
generic reference (the link's row id and exact identity) in the
``project_manager`` table and never names a provider, a link kind or a
Gateway. Eligibility belongs to the provider: the trusted host asks it at
preflight, before dispatch, and passes the result here as a candidate with
bounded evidence. Nothing in this module calls JavaScript, the network or a
roster, and nothing awaits while the write lock is held.

Rules:

- Reads never select, promote or write. ``get`` returns the stored
  designation with a derived status (``set``, ``unset``, ``dangling``) and
  repairs nothing.
- ``auto`` is a persisted initial selection, not a live query.
  ``initialise`` stores the FIRST link, in association order
  ``(created_at, id)``, of the kinds in the host's per-call
  ``expected.eligible_kinds`` assertion, only when the supplied candidate is
  exactly that link; any other candidate leaves the PM unset (no skip to a
  later link). It applies only while the designation is initialisable: no
  row, or ``auto`` with no reference, no vacated record and a known removal
  history. A removal that vacated it, or an upgraded row whose removal
  history is unknown (``reset_required``), needs an explicit action first.
- ``set`` stores an explicit choice; ``clear`` stores ``cleared``, which
  later initialisation never overrides; ``reset_to_auto`` stores ``auto``
  with no selection, the explicit action that reopens initialisation.
- Removing the stored PM link promotes only R[0], the first remaining link
  of the captured eligible kinds on the stored source; otherwise the PM is
  unset and the removal recorded as vacated.
- Every write runs in ONE ``BEGIN IMMEDIATE`` transaction that re-checks the
  project, the candidate's exact identity and source, the expected revision
  (an absent row is revision 0) and the expected link set, which is the set
  of ids of ALL the project's runtime links (every kind, legacy rows
  included). A mismatch is refused with a ``conflict`` result carrying the
  current state, so a stale capture never overwrites a concurrent set or
  clear. Each change bumps ``revision`` by one and emits one
  ``projects_changed`` event after commit; refusals emit nothing.
- Evidence records that eligibility was observed at preflight
  (``observed_at``, and the ``source`` it was resolved under, which must be
  the link's own source). It is not a claim of liveness at commit.

These verbs are for the trusted Projects host only: they are not part of the
scoped provider door and no ``runtimeLinks.write`` declaration grants them.
"""
from __future__ import annotations

import time
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Callable

from lens.bridge_events import emit_change
from lens.domains.projects._helpers import _project_ms, _validate_project_id
from lens.domains.projects.crud import (
    _RUNTIME_LINK_ID_MAX,
    _RUNTIME_LINK_LOCATOR_MAX,
    _has_control_character,
    _runtime_link_token,
)
from lens.schemas import (
    ProjectManagerCandidate,
    ProjectManagerChangeArgs,
    ProjectManagerEvidence,
    ProjectManagerExpected,
    ProjectManagerGetArgs,
    ProjectManagerLinkRef,
    ProjectManagerPromotion,
    ProjectManagerSelectArgs,
    ProjectManagerState,
    ProjectManagerWriteResult,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    import sqlite3

    from pytauri import AppHandle

# Bounds on host input. The link set names every link of the project.
_LINK_SET_MAX = 4096
_REVISION_MAX = 2**63 - 1
_OBSERVED_AT_MAX = 2**53 - 1  # epoch milliseconds, the JavaScript safe-integer range
_ELIGIBLE_KINDS_MAX = 16

_ROW_COLUMNS = (
    "policy, link_row_id, link_kind, link_source, link_target_id, "
    "evidence_observed_at, evidence_source, revision, promoted_from_row_id, "
    "promoted_at, updated_at, vacated_from_row_id, vacated_at, removal_history_unknown"
)


# ---------------------------------------------------------------------------
# Validated input
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class _Expected:
    revision: int
    link_set: frozenset[str]
    # The trusted host's PM-eligibility assertion for this call; ``None``
    # where the verb takes none. Never persisted.
    eligible_kinds: frozenset[str] | None = None


@dataclass(frozen=True)
class _Candidate:
    link_row_id: str
    kind: str
    source: str
    target_id: str
    observed_at: int
    evidence_source: str

    @property
    def identity(self) -> tuple[str, str, str, str]:
        return (self.link_row_id, self.kind, self.source, self.target_id)


def _exact_link_id(value: Any, label: str) -> str:
    """A link row id taken exactly as given: 1-128 characters, no control
    characters and no surrounding whitespace (it is never trimmed)."""
    if (
        not isinstance(value, str)
        or not value
        or value != value.strip()
        or len(value) > _RUNTIME_LINK_ID_MAX
        or _has_control_character(value)
    ):
        raise RuntimeError(f"invalid {label}")
    return value


def _locator(value: Any, label: str) -> str:
    """The C35 locator rule, verbatim: not blank, at most 512 code points,
    no Cc control characters."""
    text = value if isinstance(value, str) else ""
    if not text.strip():
        raise RuntimeError(f"{label} cannot be empty")
    if len(text) > _RUNTIME_LINK_LOCATOR_MAX:
        raise RuntimeError(f"{label} exceeds {_RUNTIME_LINK_LOCATOR_MAX} characters")
    if _has_control_character(text):
        raise RuntimeError(f"{label} contains control characters")
    return text


def _validated_scope(value: list[str] | None) -> frozenset[str]:
    """``eligible_kinds``: 1-16 unique C35 kind tokens. Order has no meaning."""
    if value is None:
        raise RuntimeError("expected eligible_kinds is required")
    kinds = list(value)
    if not 1 <= len(kinds) <= _ELIGIBLE_KINDS_MAX:
        raise RuntimeError(f"expected eligible_kinds must list 1-{_ELIGIBLE_KINDS_MAX} kinds")
    for kind in kinds:
        _runtime_link_token(kind, "eligible_kinds entry")
    if len(set(kinds)) != len(kinds):
        raise RuntimeError("expected eligible_kinds contains duplicate kinds")
    return frozenset(kinds)


def _validated_expected(
    expected: ProjectManagerExpected, *, require_scope: bool = False
) -> _Expected:
    """Validate the capture. ``require_scope`` (initialise, set, promotion)
    requires ``eligible_kinds``; other verbs ignore it."""
    revision = expected.designation_revision
    if type(revision) is not int or not 0 <= revision <= _REVISION_MAX:
        raise RuntimeError("invalid expected designation_revision")
    ids = list(expected.link_set)
    if len(ids) > _LINK_SET_MAX:
        raise RuntimeError(f"expected link_set exceeds {_LINK_SET_MAX} entries")
    for link_id in ids:
        _exact_link_id(link_id, "link_set entry")
    if len(set(ids)) != len(ids):
        raise RuntimeError("expected link_set contains duplicate link ids")
    scope = _validated_scope(expected.eligible_kinds) if require_scope else None
    return _Expected(revision=revision, link_set=frozenset(ids), eligible_kinds=scope)


def _require_in_scope(candidate: _Candidate, expected: _Expected) -> None:
    if expected.eligible_kinds is None or candidate.kind not in expected.eligible_kinds:
        raise RuntimeError("candidate kind is not in expected eligible_kinds")


def _validated_candidate(candidate: ProjectManagerCandidate) -> _Candidate:
    link_row_id = _exact_link_id(candidate.link_row_id, "candidate link_row_id")
    kind = _runtime_link_token(candidate.kind, "candidate kind")
    source = _locator(candidate.source, "candidate source")
    target_id = _locator(candidate.target_id, "candidate target_id")
    observed_at = candidate.evidence.observed_at
    if type(observed_at) is not int or not 0 <= observed_at <= _OBSERVED_AT_MAX:
        raise RuntimeError("invalid evidence observed_at")
    evidence_source = _locator(candidate.evidence.source, "evidence source")
    return _Candidate(
        link_row_id=link_row_id,
        kind=kind,
        source=source,
        target_id=target_id,
        observed_at=observed_at,
        evidence_source=evidence_source,
    )


# ---------------------------------------------------------------------------
# Reads inside a transaction
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class _Link:
    """A runtime link row of the project, in association order."""

    id: str
    kind: str
    source: str | None
    target_id: str
    created_at: float

    @property
    def order(self) -> tuple[float, str]:
        return (self.created_at, self.id)

    @property
    def identity(self) -> tuple[str, str, str | None, str]:
        return (self.id, self.kind, self.source, self.target_id)


@dataclass(frozen=True)
class _Row:
    policy: str
    link_row_id: str | None
    link_kind: str | None
    link_source: str | None
    link_target_id: str | None
    evidence_observed_at: int | None
    evidence_source: str | None
    revision: int
    promoted_from_row_id: str | None
    promoted_at: float | None
    updated_at: float
    vacated_from_row_id: str | None = None
    vacated_at: float | None = None
    removal_history_unknown: int = 0

    @property
    def identity(self) -> tuple[str | None, str | None, str | None, str | None]:
        return (self.link_row_id, self.link_kind, self.link_source, self.link_target_id)


def _reset_required(row: _Row | None) -> bool:
    """An ``auto`` row with no reference and no vacated record that predates
    removal tracking: a reset and a vacating removal look the same, so it is
    treated conservatively as needing an explicit reset (``set`` and
    ``clear`` also leave it). Nothing is inferred from the revision."""
    return (
        row is not None
        and bool(row.removal_history_unknown)
        and row.policy == "auto"
        and row.link_row_id is None
        and row.vacated_from_row_id is None
    )


def _initialisable(row: _Row | None) -> bool:
    """The initial/default-selection opportunity: no row (never initialised)
    or ``auto`` with no reference and no vacated record written by this store
    (reset to auto). A removal that vacated the designation, an upgraded row
    whose removal history is unknown, an explicit choice, ``cleared`` and a
    stored reference are not initialisable. Failed attempts write nothing,
    so they never consume the opportunity."""
    return row is None or (
        row.policy == "auto"
        and row.link_row_id is None
        and row.vacated_from_row_id is None
        and not row.removal_history_unknown
    )


def _require_project(conn: "sqlite3.Connection", project_id: str) -> None:
    if conn.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone() is None:
        raise RuntimeError(f"project not found: {project_id}")


def _read_row(conn: "sqlite3.Connection", project_id: str) -> _Row | None:
    row = conn.execute(
        f"SELECT {_ROW_COLUMNS} FROM project_manager WHERE project_id = ?",
        (project_id,),
    ).fetchone()
    return None if row is None else _Row(*row)


def _read_links(conn: "sqlite3.Connection", project_id: str) -> list[_Link]:
    """Every runtime link of the project, in association order ``(created_at, id)``."""
    rows = conn.execute(
        """
        SELECT id, kind, source, target_id, created_at
        FROM project_runtime_links
        WHERE project_id = ?
        ORDER BY created_at, id
        """,
        (project_id,),
    ).fetchall()
    return [
        _Link(
            id=str(link_id),
            kind=str(kind),
            source=None if source is None else str(source),
            target_id=str(target_id),
            created_at=float(created_at),
        )
        for (link_id, kind, source, target_id, created_at) in rows
    ]


def _state(project_id: str, row: _Row | None, links: list[_Link]) -> ProjectManagerState:
    link_set = [link.id for link in links]
    if row is None:
        return ProjectManagerState(
            project_id=project_id,
            policy="auto",
            revision=0,
            status="unset",
            initialisable=True,
            reset_required=False,
            link_set=link_set,
        )
    ref: ProjectManagerLinkRef | None = None
    evidence: ProjectManagerEvidence | None = None
    status = "unset"
    if row.link_row_id is not None:
        ref = ProjectManagerLinkRef(
            link_row_id=row.link_row_id,
            kind=str(row.link_kind),
            source=str(row.link_source),
            target_id=str(row.link_target_id),
        )
        evidence = ProjectManagerEvidence(
            observed_at=int(row.evidence_observed_at or 0),
            source=str(row.evidence_source),
        )
        current = next((link for link in links if link.id == row.link_row_id), None)
        status = "set" if current is not None and current.identity == row.identity else "dangling"
    return ProjectManagerState(
        project_id=project_id,
        policy=row.policy,
        revision=int(row.revision),
        status=status,
        link=ref,
        evidence=evidence,
        promoted_from_row_id=row.promoted_from_row_id,
        promoted_at=None if row.promoted_at is None else _project_ms(row.promoted_at),
        updated_at=_project_ms(row.updated_at),
        vacated_from_row_id=row.vacated_from_row_id,
        vacated_at=None if row.vacated_at is None else _project_ms(row.vacated_at),
        initialisable=_initialisable(row),
        reset_required=_reset_required(row),
        link_set=link_set,
    )


# ---------------------------------------------------------------------------
# Checks and the one writer
# ---------------------------------------------------------------------------

def _expected_conflict(
    row: _Row | None, links: list[_Link], expected: _Expected
) -> tuple[str, str] | None:
    stored = row.revision if row is not None else 0
    if expected.revision != stored:
        return (
            "stale_revision",
            f"the project manager designation is at revision {stored}, not {expected.revision}",
        )
    if expected.link_set != frozenset(link.id for link in links):
        return ("stale_link_set", "the project's runtime links changed since they were captured")
    return None


def _matching_link(links: list[_Link], candidate: _Candidate) -> _Link | None:
    """The project's link row the candidate names, only when its identity and
    source match exactly and the evidence was observed under that source."""
    link = next((item for item in links if item.id == candidate.link_row_id), None)
    if link is None or link.identity != candidate.identity:
        return None
    if candidate.evidence_source != link.source:
        return None
    return link


def _first_eligible(links: list[_Link], eligible_kinds: frozenset[str]) -> _Link | None:
    """The first link of any declared eligible kind, on any source, in
    association order. The order of the declared kinds has no meaning."""
    return next((link for link in links if link.kind in eligible_kinds), None)


def _first_remaining_eligible(
    links: list[_Link], eligible_kinds: frozenset[str], source: str, removed: _Link
) -> _Link | None:
    """R[0]: the first REMAINING link of any declared eligible kind on
    ``source``, in association order, earlier rows included. Links on another
    source are never successors and do not block one."""
    return next(
        (
            link
            for link in links
            if link.id != removed.id and link.kind in eligible_kinds and link.source == source
        ),
        None,
    )


def _write(
    conn: "sqlite3.Connection",
    project_id: str,
    row: _Row | None,
    *,
    policy: str,
    candidate: _Candidate | None,
    promoted_from_row_id: str | None,
    promoted_at: float | None,
    now: float,
    vacated_from_row_id: str | None = None,
    vacated_at: float | None = None,
) -> int:
    """Store the designation; the revision moves forward by exactly one.

    Every write states the vacated record too: only a link removal without a
    valid promotion sets it, every other change clears it. Every write also
    states ``removal_history_unknown = 0``: this store now records removals,
    so a row it writes leaves the upgrade's unknown-history state."""
    revision = (row.revision if row is not None else 0) + 1
    values = (
        policy,
        candidate.link_row_id if candidate else None,
        candidate.kind if candidate else None,
        candidate.source if candidate else None,
        candidate.target_id if candidate else None,
        candidate.observed_at if candidate else None,
        candidate.evidence_source if candidate else None,
        revision,
        promoted_from_row_id,
        promoted_at,
        now,
        vacated_from_row_id,
        vacated_at,
        0,  # removal_history_unknown
    )
    if row is None:
        conn.execute(
            f"INSERT INTO project_manager (project_id, {_ROW_COLUMNS})"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (project_id, *values),
        )
    else:
        conn.execute(
            """
            UPDATE project_manager
            SET policy = ?, link_row_id = ?, link_kind = ?, link_source = ?,
                link_target_id = ?, evidence_observed_at = ?, evidence_source = ?,
                revision = ?, promoted_from_row_id = ?, promoted_at = ?, updated_at = ?,
                vacated_from_row_id = ?, vacated_at = ?, removal_history_unknown = ?
            WHERE project_id = ?
            """,
            (*values, project_id),
        )
    return revision


# ---------------------------------------------------------------------------
# Link removal (called by crud._delete_runtime_link for both write paths)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class _Promotion:
    expected: _Expected
    candidate: _Candidate


def validated_promotion(promotion: ProjectManagerPromotion | None) -> _Promotion | None:
    """Validate trusted-host promotion evidence before the delete transaction.

    Malformed evidence raises, so the delete is refused before anything is
    written: a missing or malformed ``eligible_kinds``, or a candidate whose
    kind is outside it. Well-formed evidence that does not hold in the
    transaction never refuses the delete; it leaves the project manager unset
    and vacated.
    """
    if promotion is None:
        return None
    expected = _validated_expected(promotion.expected, require_scope=True)
    candidate = _validated_candidate(promotion.candidate)
    _require_in_scope(candidate, expected)
    return _Promotion(expected=expected, candidate=candidate)


def _promotion_target(
    row: _Row, links: list[_Link], removed: _Link, promotion: _Promotion | None
) -> _Candidate | None:
    """The candidate to promote, only when every check holds in this transaction.

    The successor is R[0]: the first remaining link, in association order and
    earlier rows included, of the kinds the host captured as eligible
    (``expected.eligible_kinds``), on the STORED designation's source. The
    captured scope must cover the stored designation's kind. Automatic
    promotion preserves the stored source: evidence that matches the
    candidate's own source is necessary but not sufficient. There is no skip
    and no fallback: any other candidate means no promotion.
    """
    if promotion is None or _expected_conflict(row, links, promotion.expected) is not None:
        return None
    eligible_kinds = promotion.expected.eligible_kinds
    if not eligible_kinds or row.link_kind not in eligible_kinds:
        return None
    link = _matching_link(links, promotion.candidate)
    if link is None or link.id == removed.id:
        return None
    source = row.link_source
    if source is None or removed.source != source or link.source != source:
        return None
    first = _first_remaining_eligible(links, eligible_kinds, source, removed)
    if first is None or first.id != link.id:
        return None
    return promotion.candidate


def apply_runtime_link_removal(
    conn: "sqlite3.Connection",
    project_id: str,
    removed_link_id: str,
    promotion: _Promotion | None,
    now: float,
) -> dict[str, Any] | None:
    """Update the designation for a link that is about to be deleted.

    Runs inside the caller's ``BEGIN IMMEDIATE`` delete transaction, after the
    caller found the row (owner and not-found rules are the caller's) and
    BEFORE the row is deleted, so ``expected.link_set`` is compared with the
    links the caller saw. Only a removal of the stored reference changes
    anything (on either path): with valid promotion evidence for R[0] (see
    ``_promotion_target``) it is promoted (policy unchanged, promotion
    recorded); otherwise the reference is cleared, the policy is kept and the
    removal is recorded as ``vacated_*``, so the project manager is unset,
    never a guessed successor, and cannot initialise until an explicit reset.
    A ``cleared`` designation, an unset one and a removal of any other link
    change nothing and bump nothing. Returns the event fragment, or ``None``.
    """
    row = _read_row(conn, project_id)
    if row is None or row.policy == "cleared" or row.link_row_id != removed_link_id:
        return None
    links = _read_links(conn, project_id)
    removed = next(link for link in links if link.id == removed_link_id)
    successor = _promotion_target(row, links, removed, promotion)
    revision = _write(
        conn,
        project_id,
        row,
        policy=row.policy,
        candidate=successor,
        promoted_from_row_id=removed_link_id if successor is not None else None,
        promoted_at=now if successor is not None else None,
        now=now,
        vacated_from_row_id=None if successor is not None else removed_link_id,
        vacated_at=None if successor is not None else now,
    )
    return {"change": "promoted" if successor is not None else "unset", "revision": revision}


# ---------------------------------------------------------------------------
# Verbs
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class _Decision:
    status: str
    code: str | None = None
    message: str = ""
    change: str | None = None
    policy: str | None = None
    candidate: _Candidate | None = None


def _unchanged(code: str, message: str) -> _Decision:
    return _Decision(status="unchanged", code=code, message=message)


def _conflict(code: str, message: str) -> _Decision:
    return _Decision(status="conflict", code=code, message=message)


def _commit(change: str, policy: str, candidate: _Candidate | None = None) -> _Decision:
    return _Decision(status="committed", change=change, policy=policy, candidate=candidate)


_CANDIDATE_MISMATCH = (
    "the candidate is not a runtime link of this project with exactly that "
    "kind, source and target, observed under that source"
)


def _apply(
    app_handle: Any,
    project_id: str,
    expected: _Expected,
    decide: Callable[[_Row | None, list[_Link]], _Decision],
) -> ProjectManagerWriteResult:
    """Check and write in one ``BEGIN IMMEDIATE`` transaction; emit after commit."""
    conn = _connect_ui_cache_db()
    event: dict[str, Any] | None = None
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            _require_project(conn, project_id)
            row = _read_row(conn, project_id)
            links = _read_links(conn, project_id)
            stale = _expected_conflict(row, links, expected)
            decision = _conflict(*stale) if stale else decide(row, links)
            if decision.status == "committed":
                revision = _write(
                    conn,
                    project_id,
                    row,
                    policy=str(decision.policy),
                    candidate=decision.candidate,
                    promoted_from_row_id=None,
                    promoted_at=None,
                    now=time.time(),
                )
                row = _read_row(conn, project_id)
                event = {"change": decision.change, "revision": revision}
            state = _state(project_id, row, links)
            if event is None:
                conn.rollback()
            else:
                conn.commit()
        except BaseException:
            conn.rollback()
            raise
    finally:
        conn.close()
    if event is not None:
        emit_change(app_handle, "projects_changed", {"id": project_id, "project_manager": event})
    return ProjectManagerWriteResult(
        status=decision.status, code=decision.code, message=decision.message, state=state
    )


async def project_manager_get_impl(
    body: ProjectManagerGetArgs,
    app_handle: "AppHandle",
) -> ProjectManagerState:
    """Read the stored designation. Never selects, promotes, repairs or writes."""
    project_id = _validate_project_id(body.project_id)
    conn = _connect_ui_cache_db()
    try:
        conn.execute("BEGIN")  # one consistent snapshot; a read takes no write lock
        try:
            _require_project(conn, project_id)
            return _state(project_id, _read_row(conn, project_id), _read_links(conn, project_id))
        finally:
            conn.rollback()
    finally:
        conn.close()


async def project_manager_initialise_impl(
    body: ProjectManagerSelectArgs,
    app_handle: "AppHandle",
) -> ProjectManagerWriteResult:
    """Persist the auto selection: the first link across the declared
    eligible kinds, only while the project is initialisable."""
    project_id = _validate_project_id(body.project_id)
    expected = _validated_expected(body.expected, require_scope=True)
    candidate = None if body.candidate is None else _validated_candidate(body.candidate)
    if candidate is not None:
        _require_in_scope(candidate, expected)
    eligible_kinds = expected.eligible_kinds or frozenset()

    def decide(row: _Row | None, links: list[_Link]) -> _Decision:
        if row is not None and not _initialisable(row):
            if row.vacated_from_row_id is not None:
                reason = "a link removal left the project manager unset; choose one or reset to auto"
            elif _reset_required(row):
                reason = (
                    "this designation predates removal tracking and may have been left unset "
                    "by a link removal; choose one or reset to auto"
                )
            else:
                reason = f"initialise applies only to auto with no stored selection (policy is {row.policy})"
            return _unchanged("not_initialisable", reason)
        if candidate is None:
            return _Decision(
                status="unavailable",
                code="no_candidate",
                message="no validated candidate was supplied; the project manager stays unset",
            )
        link = _matching_link(links, candidate)
        if link is None:
            return _conflict("candidate_mismatch", _CANDIDATE_MISMATCH)
        first = _first_eligible(links, eligible_kinds)
        if first is None or first.id != link.id:
            return _Decision(
                status="unavailable",
                code="not_first_link",
                message=(
                    "the candidate is not the project's first link of the eligible "
                    "kinds in association order; the project manager stays unset"
                ),
            )
        return _commit("initialised", "auto", candidate)

    return _apply(app_handle, project_id, expected, decide)


async def project_manager_set_impl(
    body: ProjectManagerSelectArgs,
    app_handle: "AppHandle",
) -> ProjectManagerWriteResult:
    """Store an explicit choice of one of this project's links of an eligible
    kind. Allowed in every state, including after a vacating removal."""
    project_id = _validate_project_id(body.project_id)
    expected = _validated_expected(body.expected, require_scope=True)
    if body.candidate is None:
        raise RuntimeError("project manager set requires a candidate")
    candidate = _validated_candidate(body.candidate)
    _require_in_scope(candidate, expected)

    def decide(row: _Row | None, links: list[_Link]) -> _Decision:
        if _matching_link(links, candidate) is None:
            return _conflict("candidate_mismatch", _CANDIDATE_MISMATCH)
        if row is not None and row.policy == "explicit" and row.identity == candidate.identity:
            return _unchanged("already_current", "this link is already the explicit project manager")
        return _commit("set", "explicit", candidate)

    return _apply(app_handle, project_id, expected, decide)


async def project_manager_clear_impl(
    body: ProjectManagerChangeArgs,
    app_handle: "AppHandle",
) -> ProjectManagerWriteResult:
    """Store ``cleared``: no project manager, and initialisation never overrides it."""
    project_id = _validate_project_id(body.project_id)
    expected = _validated_expected(body.expected)

    def decide(row: _Row | None, links: list[_Link]) -> _Decision:
        if row is not None and row.policy == "cleared":
            return _unchanged("already_current", "the project manager is already cleared")
        return _commit("cleared", "cleared")

    return _apply(app_handle, project_id, expected, decide)


async def project_manager_reset_to_auto_impl(
    body: ProjectManagerChangeArgs,
    app_handle: "AppHandle",
) -> ProjectManagerWriteResult:
    """Store ``auto`` with no selection and no vacated record: the explicit
    action that reopens initialisation. From ``auto`` + unset + vacated this
    is a real commit that clears the record and bumps the revision."""
    project_id = _validate_project_id(body.project_id)
    expected = _validated_expected(body.expected)

    def decide(row: _Row | None, links: list[_Link]) -> _Decision:
        if _initialisable(row):
            return _unchanged("already_current", "the project manager is already auto with no selection")
        return _commit("reset_to_auto", "auto")

    return _apply(app_handle, project_id, expected, decide)
