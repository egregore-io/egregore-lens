"""C45 project coverage. Only the trusted assessment workflow can append facts."""
from __future__ import annotations

from contextlib import closing
import hashlib
import json
import re
import sqlite3

from lens.domains.projects import nerve_history
from lens.domains.projects._helpers import _project_internal_workspace_dir, _validate_project_id
from lens.domains.projects.docs import _IMPECCABLE_CRITIQUE_SLUG_PREFIX, _PAGE_WRITE_LOCK, ProjectPageRefused
from lens.domains.projects.folders import _is_workspace_row
from lens.schemas.projects import (
    ProjectCoverageCounts, ProjectCoverageEvidence, ProjectCoverageGuide, ProjectCoverageRow,
    ProjectPageCoverageArgs, ProjectPageCoverageResult,
)
from lens.stores import scaffold_cache
from lens.stores.additive_schema import apply_missing_in_transaction, schema_is_current

_STEPS = (
    ("table", "project_page_coverage", """
        CREATE TABLE IF NOT EXISTS project_page_coverage (
            seq INTEGER PRIMARY KEY, project_id TEXT NOT NULL,
            operation_id TEXT NOT NULL, previous_id TEXT, request_sha TEXT NOT NULL,
            release TEXT NOT NULL, feature TEXT NOT NULL, ticket_id TEXT NOT NULL,
            repository_id TEXT NOT NULL, repository_binding TEXT NOT NULL, snapshot TEXT NOT NULL,
            UNIQUE (project_id, operation_id)
        )"""),
    ("index", "project_page_coverage_lineage", """
        CREATE INDEX IF NOT EXISTS project_page_coverage_lineage
        ON project_page_coverage(project_id, release, feature, ticket_id, seq DESC)"""),
)


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _binding(path: str | None, role: str | None, metadata: str | None) -> str | None:
    """A resource can change folders without changing ID. Keep private paths out of the ledger."""
    if not path or not _is_workspace_row("repo", role or "", metadata):
        return None
    return _sha(path.encode())


def _guide_proof(project_id: str, guide: ProjectCoverageGuide, evidence: list[ProjectCoverageEvidence]) -> None:
    path = f"{guide.kind}/{guide.slug}.md"
    if nerve_history._string_reason(path) or (
        guide.kind == "reports" and guide.slug.startswith(_IMPECCABLE_CRITIQUE_SLUG_PREFIX)
    ):
        raise ValueError("Guide is outside the project's page history.")
    if guide.state == "verified" and not (
        guide.agent and guide.verification_ref and guide.blocks
    ):
        raise ValueError("A verified guide needs an agent, a verification receipt and cited passages.")
    if not guide.commit and not guide.sha256 and not guide.blocks:
        return
    if not guide.commit or not guide.sha256:
        raise ValueError("Pin the complete guide revision and digest.")
    home = _project_internal_workspace_dir(project_id)
    revision = nerve_history.diff(home, path, guide.commit, runner=nerve_history.GitRunner(home))
    if revision.content is None or _sha(revision.content.encode()) != guide.sha256:
        raise ValueError("Guide digest does not match the pinned revision.")
    # Count CRLF, LF and CR like the reader. Preserve original bytes between lines.
    lines = re.split(r"(?<=\n)|(?<=\r)(?!\n)", revision.content)
    if lines and not lines[-1]:
        lines.pop()
    seen: set[str] = set()
    for block in guide.blocks:
        if block.block_id in seen or not block.start_line <= block.end_line <= len(lines):
            raise ValueError("Invalid or repeated guide passage.")
        seen.add(block.block_id)
        passage = "".join(lines[block.start_line - 1:block.end_line])
        passage = re.sub(r"(?:\r\n|\r|\n)\Z", "", passage)
        if not passage.strip() or _sha(passage.encode()) != block.sha256:
            raise ValueError("Passage digest does not match the guide.")
        if any(item not in evidence for item in block.evidence):
            raise ValueError("Passage cites evidence outside the verified ticket.")


def _project(conn: sqlite3.Connection, project_id: str) -> None:
    if not conn.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone():
        raise ProjectPageRefused("not_a_page", "Project not found.")


def record_assessment(
    *, project_id: str, operation_id: str, ticket_id: str, repository_id: str,
    commit: str, release: str, feature: str, guides: list[dict | ProjectCoverageGuide],
    exemption_reason: str | None = None, previous_id: str | None = None,
    preflight: bool = False,
) -> str:
    """Append a full assessment or return its original operation ID on exact retry.

    No caller-supplied title, alias, source evidence or 'covered' verdict.
    Revisions and passages must be proved even when an unchanged guide is reused.
    """
    from lens.domains.projects.coverage_sources import verify_source

    project_id = _validate_project_id(project_id)
    if not operation_id.strip() or len(operation_id) > 128:
        raise ValueError("Provide a bounded assessment operation ID.")
    if exemption_reason is not None and (guides or not exemption_reason.strip()):
        raise ValueError("An exemption needs a reason and no applicable guides.")
    targets = [ProjectCoverageGuide.model_validate(g) for g in guides]
    if len({(g.audience, g.kind, g.slug) for g in targets}) != len(targets):
        raise ValueError("A guide can appear only once for each audience.")
    request = [release, feature, ticket_id, repository_id, commit, previous_id, exemption_reason,
               [g.model_dump() for g in targets]]
    fingerprint = _sha(json.dumps(request, sort_keys=True).encode())
    with _PAGE_WRITE_LOCK, closing(scaffold_cache._connect_ui_cache_db()) as conn, conn:
        # Verify against one read snapshot. WAL refuses a stale snapshot on
        # upgrade to writer, without holding the writer lock during Git reads.
        conn.execute("BEGIN")
        _project(conn, project_id)
        if schema_is_current(conn, _STEPS):
            existing = conn.execute(
                "SELECT request_sha FROM project_page_coverage WHERE project_id=? AND operation_id=?",
                (project_id, operation_id),
            ).fetchone()
            if existing:
                if existing[0] != fingerprint:
                    raise ValueError("Assessment operation changed on replay.")
                return operation_id
            last = conn.execute(
                "SELECT release FROM project_page_coverage WHERE project_id=? ORDER BY seq DESC LIMIT 1",
                (project_id,),
            ).fetchone()
            if last and last[0] != release and conn.execute(
                "SELECT 1 FROM project_page_coverage WHERE project_id=? AND release=? LIMIT 1",
                (project_id, release),
            ).fetchone():
                raise ValueError("A past release cannot be reassessed.")
            prior = conn.execute(
                "SELECT operation_id FROM project_page_coverage "
                "WHERE project_id=? AND release=? AND feature=? AND ticket_id=? ORDER BY seq DESC LIMIT 1",
                (project_id, release, feature, ticket_id),
            ).fetchone()
        else:
            prior = None
        if previous_id != (prior[0] if prior else None):
            raise ValueError("The assessment changed. Read the current revision first.")

        proof = verify_source(conn, project_id=project_id, ticket_id=ticket_id,
                              repository_id=repository_id, commit=commit)
        repo = conn.execute(
            "SELECT path,role,metadata_json FROM project_resources WHERE project_id=? AND id=? AND kind='repo'",
            (project_id, repository_id),
        ).fetchone()
        binding = _binding(*repo) if repo else None
        if not binding:
            raise ValueError("Missing repository binding.")
        evidence = list(proof["evidence"])
        if proof.get("reverted_by"):
            if targets:
                raise ValueError("A reverted merge cannot support a new guide.")
            evidence.append({"kind": "reverted_by", "ref": proof["reverted_by"]})
        state = "exempt" if exemption_reason else "unassessed"
        if targets:
            state = "covered" if all(g.state == "verified" for g in targets) else "outstanding"
        row = ProjectCoverageRow(
            ticket_id=ticket_id, ticket_ref=proof["ticket_ref"], title=proof["title"],
            release=release, feature=feature, repository_id=repository_id, commit=commit,
            state=state, reason=exemption_reason, guides=targets, evidence=evidence,
        )
        # Bound the actual escaped wire shape. A 50-row page plus both
        # 256-label facets (120 characters per label) stays below 2 MiB.
        snapshot = json.dumps(row.model_dump(), ensure_ascii=True, separators=(",", ":"))
        if len(snapshot) > 24 * 1024:
            raise ValueError("Assessment references exceed the per-ticket limit.")
        if preflight:
            return operation_id
        for guide in targets:
            _guide_proof(project_id, guide, row.evidence)
        apply_missing_in_transaction(conn, _STEPS)
        conn.execute(
            "INSERT INTO project_page_coverage "
            "(project_id, operation_id, previous_id, request_sha, release, feature, ticket_id, "
            "repository_id, repository_binding, snapshot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (project_id, operation_id, previous_id, fingerprint, release, feature, ticket_id,
             repository_id, binding, snapshot),
        )
    return operation_id


# Resolve current access separately from the immutable historical titles and
# revisions. A ticket reassignment or a removed repository must hide even facets.
_SCOPE = """
    SELECT a.*, a.repository_binding = coverage_binding(r.path, r.role, r.metadata_json) AS admitted
    FROM project_page_coverage a
    JOIN board_items t ON t.id=a.ticket_id AND t.project_id=a.project_id AND t.type='ticket'
    LEFT JOIN project_resources r ON r.id=a.repository_id AND r.project_id=a.project_id AND r.kind='repo'
    WHERE a.project_id=:project_id
"""
_VISIBLE = f"SELECT * FROM ({_SCOPE}) WHERE admitted"

# A pinned historical lookup selects the latest assessment for that specific
# revision. An unpinned lookup must never resurrect a superseded guide link.
_MATCH = """
    EXISTS (SELECT 1 FROM json_each(snapshot,'$.guides') g
            WHERE json_extract(g.value,'$.kind')=:kind AND json_extract(g.value,'$.slug')=:slug
              AND (:audience IS NULL OR json_extract(g.value,'$.audience')=:audience)
              AND (:commit_id IS NULL OR json_extract(g.value,'$.commit')=:commit_id)
              AND (:sha256 IS NULL OR json_extract(g.value,'$.sha256')=:sha256))
"""
_QUERY = f"""
    WITH scoped AS ({_SCOPE}),
    ranked AS (
        SELECT *, row_number() OVER (PARTITION BY release, feature, ticket_id ORDER BY seq DESC) AS position
        FROM scoped
        WHERE (:release IS NULL OR release=:release) AND (:feature IS NULL OR feature=:feature)
          AND (:ticket_id IS NULL OR ticket_id=:ticket_id)
          AND ((:sha256 IS NULL AND :commit_id IS NULL) OR {_MATCH})
    ),
    selected AS (
        SELECT seq, snapshot, CASE
          WHEN :audience IS NULL OR json_array_length(snapshot,'$.guides')=0 THEN json_extract(snapshot,'$.state')
          WHEN EXISTS (SELECT 1 FROM json_each(snapshot,'$.guides') g
                       WHERE json_extract(g.value,'$.audience')=:audience
                         AND json_extract(g.value,'$.state')!='verified') THEN 'outstanding'
          ELSE 'covered' END AS state
        FROM ranked WHERE position=1 AND admitted AND (:kind IS NULL OR {_MATCH})
          AND (:audience IS NULL OR json_array_length(snapshot,'$.guides')=0 OR EXISTS (
              SELECT 1 FROM json_each(snapshot,'$.guides') g WHERE json_extract(g.value,'$.audience')=:audience))
    )
"""


def read_coverage(body: ProjectPageCoverageArgs) -> ProjectPageCoverageResult:
    """Bounded revision lookup and totals from the same read-only snapshot."""
    from lens.plugin.data import open_relational_handle

    out = ProjectPageCoverageResult(project_id=body.project_id, release=body.release)
    handle = open_relational_handle(
        owner_plugin="core",
        slug="ui-cache",
        tables=("board_meta",),
        durability="product",
        storage_class="durable",
        retention="keep",
        path_override=scaffold_cache.UI_CACHE_DB_PATH,
    )
    with closing(handle.open(mode="ro", isolation_level="")) as conn:
        conn.create_function("coverage_binding", 3, _binding, deterministic=True)
        conn.execute("BEGIN")
        _project(conn, body.project_id)
        if not schema_is_current(conn, _STEPS):
            return out
        params = body.model_dump()
        params["commit_id"] = params.pop("commit")
        out.releases = [r[0] for r in conn.execute(
            f"SELECT release FROM ({_VISIBLE}) GROUP BY release ORDER BY max(seq) DESC LIMIT 256", params)]
        if not out.release and not body.kind and not body.ticket_id and out.releases:
            out.release = out.releases[0]
        params["release"] = out.release
        scope = f"SELECT * FROM ({_VISIBLE}) WHERE (:release IS NULL OR release=:release)"
        out.features = [r[0] for r in conn.execute(
            f"SELECT DISTINCT feature FROM ({scope}) ORDER BY feature LIMIT 256", params)]
        out.audiences = [r[0] for r in conn.execute(
            f"SELECT DISTINCT json_extract(g.value,'$.audience') FROM ({scope}), "
            "json_each(snapshot,'$.guides') g ORDER BY 1", params)]
        totals = dict(conn.execute(_QUERY + "SELECT state, count(*) FROM selected GROUP BY state", params))
        out.counts = ProjectCoverageCounts(merged=sum(totals.values()), **totals)
        for snapshot, state in conn.execute(
            _QUERY + "SELECT snapshot,state FROM selected WHERE :state IS NULL OR state=:state "
            "ORDER BY seq DESC LIMIT :limit OFFSET :offset", params
        ):
            row = ProjectCoverageRow.model_validate_json(snapshot)
            if body.audience:
                row.guides = [g for g in row.guides if g.audience == body.audience]
                row.state = state
            out.rows.append(row)
        count = totals.get(body.state, 0) if body.state else out.counts.merged
        out.has_more = body.offset + len(out.rows) < count
    return out
