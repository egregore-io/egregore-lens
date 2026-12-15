"""Current project-home passage identities, independent of rebuildable search data."""
from __future__ import annotations

from collections import Counter
import json
import uuid

from lens.domains.projects.passage_blocks import Block
from lens.stores.additive_schema import ensure_steps


_TABLE = (("table", "project_passage_documents", """
    CREATE TABLE IF NOT EXISTS project_passage_documents(
        project_id TEXT NOT NULL,
        path TEXT NOT NULL,
        document_id TEXT NOT NULL UNIQUE,
        revision_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        blocks TEXT NOT NULL,
        PRIMARY KEY(project_id, path)
    )
"""),)


def _uuid() -> str:
    return str(uuid.uuid4())


def current(db, project_id: str) -> dict[str, str]:
    """Only revision pointers are needed to validate an unchanged cache."""
    ensure_steps(db, _TABLE)
    if not db.execute("SELECT 1 FROM projects WHERE id=?", (project_id,)).fetchone():
        raise ValueError("Project not found.")
    return dict(db.execute(
        "SELECT path, revision_id FROM project_passage_documents WHERE project_id=?", (project_id,),
    ))


def retire(db, project_id: str, missing: set[str]) -> None:
    """Forget active bindings only on confirmed absence, never on a partial scan."""
    if missing:
        with db:
            db.executemany("DELETE FROM project_passage_documents WHERE project_id=? AND path=?",
                           ((project_id, path) for path in missing))


def identify(db, project_id: str, path: str, sha256: str, blocks: list[Block]) -> tuple[str, str, list[str]]:
    """Keep an exact unique match, including moves. Never guess among duplicates."""
    row = db.execute(
        "SELECT document_id, revision_id, sha256, blocks FROM project_passage_documents "
        "WHERE project_id=? AND path=?", (project_id, path),
    ).fetchone()
    old = json.loads(row[3]) if row else []
    digests = [block.digest for block in blocks]
    if row and row[2] == sha256 and [key for key, _ in old] == digests:
        return row[0], row[1], [identifier for _, identifier in old]
    document = row[0] if row else _uuid()
    revision = _uuid() if not row or row[2] != sha256 else row[1]
    prior = Counter(key for key, _ in old)
    now = Counter(digests)
    unique = {key: identifier for key, identifier in old if prior[key] == now[key] == 1}
    ids = [unique.get(key) or _uuid() for key in digests]
    db.execute(
        """INSERT INTO project_passage_documents(project_id,path,document_id,revision_id,sha256,blocks)
           VALUES(?,?,?,?,?,?) ON CONFLICT(project_id,path) DO UPDATE SET
           revision_id=excluded.revision_id, sha256=excluded.sha256, blocks=excluded.blocks""",
        (project_id, path, document, revision, sha256, json.dumps(list(zip(digests, ids)))),
    )
    return document, revision, ids
