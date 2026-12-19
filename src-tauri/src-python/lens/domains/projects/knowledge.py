"""Release-scoped knowledge reads and guarded operator judgments. No source mutations."""
from __future__ import annotations

from contextlib import closing, contextmanager
import sqlite3
import time

from lens.domains.projects import page_coverage as coverage
from lens.domains.projects.knowledge_graph import Assessment, digest, impact, project_graph
from lens.domains.projects.page_reads import LOCAL_READER
from lens.domains.projects.page_review import _operator_host
from lens.schemas.projects import (
    ProjectCoverageRow, ProjectKnowledgeArgs, ProjectKnowledgeResult, ProjectKnowledgeReviewArgs,
)
from lens.stores import scaffold_cache
from lens.stores.additive_schema import apply_missing_in_transaction, schema_is_current


_STEPS = (
    ("table", "project_knowledge_reviews", """
        CREATE TABLE IF NOT EXISTS project_knowledge_reviews(
            seq INTEGER PRIMARY KEY, project_id TEXT NOT NULL, release TEXT NOT NULL,
            candidate_id TEXT NOT NULL, state TEXT NOT NULL, merged_into TEXT,
            prior_revision TEXT NOT NULL, reviewer TEXT NOT NULL, reviewed_at INTEGER NOT NULL,
            UNIQUE(project_id, release, candidate_id, prior_revision)
        )"""),
    ("table", "project_knowledge_aliases", """
        CREATE TABLE IF NOT EXISTS project_knowledge_aliases(
            project_id TEXT NOT NULL, release TEXT NOT NULL, old_name TEXT NOT NULL, new_name TEXT NOT NULL,
            previous_operation TEXT NOT NULL, current_operation TEXT NOT NULL, recorded_at INTEGER NOT NULL,
            PRIMARY KEY(project_id,release,old_name), UNIQUE(project_id,release,new_name)
        )"""),
)


@contextmanager
def _snapshot(project_id, *, write=False):
    from lens.plugin.data import open_relational_handle

    handle = open_relational_handle(
        owner_plugin="core",
        slug="ui-cache",
        tables=("project_knowledge_aliases",),
        durability="product",
        storage_class="durable",
        retention="keep",
        path_override=scaffold_cache.UI_CACHE_DB_PATH,
    )
    with closing(
        handle.open(
            mode="rw" if write else "ro",
            isolation_level="",
            journal_mode=None,
            create=False,
        )
    ) as db, db:
        db.create_function("coverage_binding", 3, coverage._binding, deterministic=True)
        db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        coverage._project(db, project_id)
        yield db


def _facts(db, project_id, release, current):
    # Select before testing current admission, so a superseded assessment
    # can never replace an inaccessible one for the same ticket.
    records = db.execute(f"""
        WITH selected AS (
            SELECT *, row_number() OVER (PARTITION BY feature, ticket_id ORDER BY seq DESC) AS position
            FROM ({coverage._SCOPE}) WHERE release=:release
        )
        SELECT operation_id, snapshot FROM selected
        WHERE position=1 AND admitted ORDER BY seq DESC LIMIT 513
    """, {"project_id": project_id, "release": release}).fetchall()
    admitted = []
    for operation, snapshot in records[:512]:
        row = ProjectCoverageRow.model_validate_json(snapshot)
        if any(item.kind == "reverted_by" for item in row.evidence):
            continue
        # The historical snapshot records the decision at that release.
        # Current links must also still be active on the Board.
        row.evidence = [
            item for item in row.evidence if item.kind != "decision" or db.execute(
                """SELECT 1 FROM board_items d JOIN board_aliases a ON a.item_id=d.id
                   WHERE d.type='decision' AND d.project_id=? AND a.alias_kind='legacy_decision' AND a.alias=?
                     AND (? OR EXISTS (
                         SELECT 1 FROM board_links l WHERE l.kind='decides' AND l.from_id=d.id
                         AND l.to_type='item' AND l.to_ref=? AND l.state='active'))""",
                (project_id, item.ref, not current, row.ticket_id),
            ).fetchone()
        ]
        admitted.append(Assessment(operation, row))
    return admitted, len(records) > 512


def _aliases(db, project_id, release, features):
    # Suppress an alias if either supporting ticket or repository has left scope.
    rows = db.execute(f"""
        WITH visible AS ({coverage._VISIBLE})
        SELECT a.old_name, a.new_name FROM project_knowledge_aliases a
        JOIN visible old ON old.operation_id=a.previous_operation
        JOIN visible new ON new.operation_id=a.current_operation
        WHERE a.project_id=:project_id AND new.seq <= (SELECT max(seq) FROM visible WHERE release=:release)
        ORDER BY new.seq DESC LIMIT 257
    """, {"project_id": project_id, "release": release}).fetchall()
    names = {}
    for old, new in rows[:256]:
        if old not in features and old not in names and (new in features or new in names):
            names[old] = names.get(new, new)
    return names, len(rows) > 256


def _view(db, body: ProjectKnowledgeArgs) -> ProjectKnowledgeResult:
    project_id = body.project_id
    out = ProjectKnowledgeResult(
        project_id=project_id, releases=[], release=None, features=[], feature=None, aliases=[],
        revision=digest(project_id), editable=False, links=[], candidates=[], truncated=False,
    )
    if not schema_is_current(db, coverage._STEPS):
        return out
    releases = [row[0] for row in db.execute(
        f"SELECT release FROM ({coverage._VISIBLE}) GROUP BY release ORDER BY max(seq) DESC LIMIT 257",
        {"project_id": project_id},
    )]
    out.releases = releases[:256]
    if not releases:
        return out
    release = body.release or releases[0]
    if release not in out.releases:
        raise ValueError("Select an available project release.")
    out.release = release
    latest = db.execute(
        "SELECT release FROM project_page_coverage WHERE project_id=? ORDER BY seq DESC LIMIT 1", (project_id,),
    ).fetchone()[0]
    assessments, incomplete = _facts(db, project_id, release, latest == release)
    features = sorted({item.row.feature for item in assessments})
    out.features = features[:256]
    out.truncated = incomplete or len(features) > 256 or len(releases) > 256
    if not features:
        return out

    aliases, reviews = {}, {}
    if schema_is_current(db, _STEPS):
        aliases, more = _aliases(db, project_id, release, features)
        out.truncated |= more
        for key, state, merged in db.execute(
            """SELECT candidate_id, state, merged_into FROM project_knowledge_reviews
               WHERE project_id=? AND release=? ORDER BY seq""", (project_id, release),
        ):
            reviews[key] = (state, merged)
    selected = aliases.get(body.feature, body.feature) if body.feature else features[0]
    if selected not in out.features:
        raise ValueError("Select an available feature in this release.")
    out.feature = selected
    out.aliases = sorted(alias for alias, name in aliases.items() if name == selected)
    facts, candidates, more = project_graph(project_id, release, assessments, reviews)
    links = list(impact(selected, facts, candidates))
    choices = [edge for edge in candidates.values() if edge.source == selected]
    out.links = links[:160]
    out.candidates = choices[:100]
    out.truncated |= more or len(links) > 160 or len(choices) > 100
    out.editable = release == latest and not out.truncated
    out.revision = digest(
        project_id, release, selected, aliases,
        [(item.operation, [e.ref for e in item.row.evidence if e.kind == "decision"]) for item in assessments],
        [(key, link.state, link.merged_into) for key, link in candidates.items()],
    )
    return out


def read_knowledge(body: ProjectKnowledgeArgs, app_handle: object) -> ProjectKnowledgeResult:
    if not _operator_host(app_handle):
        raise ValueError("Open the knowledge explorer in Lens.")
    with _snapshot(body.project_id) as db:
        return _view(db, body)


def _guard(view, expected_revision):
    if not view.editable or view.revision != expected_revision:
        raise ValueError("The release or its evidence changed. Refresh the current release first.")


def review_knowledge(body: ProjectKnowledgeReviewArgs, app_handle: object) -> ProjectKnowledgeResult:
    if not _operator_host(app_handle) or not body.confirmed:
        raise ValueError("Confirm this relationship review in Lens.")
    with _snapshot(body.project_id, write=True) as db:
        view = _view(db, body)
        _guard(view, body.expected_revision)
        choices = {edge.id: edge for edge in view.candidates}
        edge = choices.get(body.candidate_id)
        required = "accepted" if body.action == "retire" else "pending"
        if not edge or edge.state != required:
            raise ValueError("This candidate is unavailable for that action.")
        if body.action == "merge":
            existing = choices.get(body.merge_into)
            if not existing or existing.state != "accepted" or existing.target != edge.target:
                raise ValueError("Merge only into an accepted dependency with the same endpoints.")
        elif body.merge_into is not None:
            raise ValueError("Only a merge takes a target.")
        state = {"accept": "accepted", "reject": "rejected", "merge": "merged", "retire": "retired"}[body.action]
        apply_missing_in_transaction(db, _STEPS)
        db.execute(
            """INSERT INTO project_knowledge_reviews(project_id,release,candidate_id,state,merged_into,
               prior_revision,reviewer,reviewed_at) VALUES(?,?,?,?,?,?,?,?)""",
            (body.project_id, body.release, edge.id, state, body.merge_into,
             view.revision, LOCAL_READER, time.time_ns() // 1_000_000),
        )
        return _view(db, body)


def record_feature_rename(*, project_id: str, release: str, old_name: str, new_name: str,
                          ticket_id: str, expected_revision: str) -> None:
    """Trusted workflow receipt only. The presence of a common ticket never triggers a rename."""
    scope = ProjectKnowledgeArgs(project_id=project_id, release=release, feature=new_name)
    with _snapshot(scope.project_id, write=True) as db:
        view = _view(db, scope)
        _guard(view, expected_revision)
        if old_name in view.features or view.feature != new_name or len(view.releases) < 2:
            raise ValueError("A rename must preserve an unambiguous feature history.")
        previous, old_partial = _facts(db, project_id, view.releases[1], False)
        current, _ = _facts(db, project_id, release, True)

        def operation(items, label):
            for item in items:
                if item.row.ticket_id == ticket_id and item.row.feature == label:
                    return item.operation
            raise ValueError("Both feature labels need the same verified project ticket.")

        if old_partial:
            raise ValueError("The earlier release is incomplete.")
        before, after = operation(previous, old_name), operation(current, new_name)
        apply_missing_in_transaction(db, _STEPS)
        db.execute(
            """INSERT INTO project_knowledge_aliases(project_id,release,old_name,new_name,
               previous_operation,current_operation,recorded_at) VALUES(?,?,?,?,?,?,?)""",
            (project_id, release, old_name, new_name, before, after, time.time_ns() // 1_000_000),
        )
