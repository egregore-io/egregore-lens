"""C45 passage mode. A separate FTS cache per project, reconciled before ranking."""
from __future__ import annotations

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat

from lens import appspace
from lens.domains.projects import docs, nerve_history, passage_identity
from lens.domains.projects._helpers import _project_internal_workspace_dir, _read_project, _validate_project_id
from lens.domains.projects.page_review import _operator_host
from lens.domains.projects.passage_blocks import Block, IncompletePage, parse_blocks
from lens.project_document_watch import _directory, _sample, _signature
from lens.schemas import ProjectDocsPassageHit, ProjectDocsSearchArgs, ProjectPassageSearchResult
from lens.stores.scaffold_cache import _connect_ui_cache_db


_SCHEMA = """
CREATE TABLE IF NOT EXISTS pages(
    path TEXT PRIMARY KEY, document_id TEXT, revision_id TEXT, sha256 TEXT,
    stamp TEXT, title TEXT, section TEXT, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS blocks(
    id INTEGER PRIMARY KEY, path TEXT, block_id TEXT UNIQUE, kind TEXT,
    headings TEXT, span TEXT, parent TEXT, context_hash TEXT
);
CREATE INDEX IF NOT EXISTS blocks_by_page ON blocks(path);
CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(body, heading, labels);
"""


def cache_path(project_id: str) -> Path:
    return appspace.CACHE_ROOT / "nerve-search" / (_validate_project_id(project_id) + ".v1.sqlite3")


def _connect(project_id: str) -> sqlite3.Connection:
    from lens.plugin.data import open_relational_handle

    path = cache_path(project_id)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.parent.is_symlink() or path.is_symlink() or (path.exists() and (
        not path.is_file() or path.stat().st_nlink != 1
    )):
        raise docs.ProjectPageRefused("destination_refused", "The search cache is unavailable.")
    handle = open_relational_handle(
        owner_plugin="lens.project",
        slug="nerve-search",
        tables=("blocks", "passages"),
        durability="rebuildable",
        storage_class="cache",
        retention="14d",
        path_override=path,
    )
    db = handle.open(mode="rw", timeout=15.0, isolation_level="", journal_mode=None)
    try:
        db.row_factory = sqlite3.Row
        db.executescript(_SCHEMA)
        return db
    except Exception:
        db.close()
        raise


def _remove_blocks(db, rows):
    ids = [(row["id"],) for row in rows]
    db.executemany("DELETE FROM passages WHERE rowid=?", ids)
    db.executemany("DELETE FROM blocks WHERE id=?", ids)


def _index_blocks(db, path: str, identifiers: list[str], blocks: list[Block]) -> None:
    # The identity map reuses a block only for byte-identical content. Keep the
    # FTS row when only its source position or the enclosing section end moved.
    old = {row["block_id"]: row for row in db.execute("SELECT * FROM blocks WHERE path=?", (path,))}
    for block_id, block in zip(identifiers, blocks, strict=True):
        before = old.pop(block_id, None)
        headings = json.dumps(block.headings, ensure_ascii=False)
        context = hashlib.sha256((headings + "\0" + block.labels).encode()).hexdigest()
        span, parent = json.dumps(block.span), json.dumps(block.parent)
        if before and before["context_hash"] == context:
            if (before["span"], before["parent"]) != (span, parent):
                db.execute("UPDATE blocks SET span=?,parent=? WHERE id=?", (span, parent, before["id"]))
            continue
        if before:
            _remove_blocks(db, [before])
        rowid = db.execute(
            "INSERT INTO blocks(path,block_id,kind,headings,span,parent,context_hash) VALUES(?,?,?,?,?,?,?)",
            (path, block_id, block.kind, headings, span, parent, context),
        ).lastrowid
        db.execute("INSERT INTO passages(rowid,body,heading,labels) VALUES(?,?,?,?)",
                   (rowid, block.text, " ".join(block.headings), block.labels))
    _remove_blocks(db, old.values())


def _refresh(db, store, project_id, rel, raw, stamp, updated, old, revision):
    digest = hashlib.sha256(raw).hexdigest()
    if old and old["sha256"] == digest and old["revision_id"] == revision:
        db.execute("UPDATE pages SET stamp=?,updated_at=? WHERE path=?", (stamp, updated, rel))
        return
    header, title, blocks = parse_blocks(raw)
    with store:
        document_id, revision_id, ids = passage_identity.identify(store, project_id, rel, digest, blocks)
    kind, name = rel.split("/")
    slug = name[:-3]
    _index_blocks(db, rel, ids, blocks)
    db.execute("INSERT OR REPLACE INTO pages VALUES(?,?,?,?,?,?,?,?)", (
        rel, document_id, revision_id, digest, stamp, title or docs._project_doc_title("", slug),
        docs._page_section(kind, header, slug), updated,
    ))


def _scan(db, root: int, project_id: str) -> bool:
    """Reconcile by C45-relative name and verified stat identity. Never follow an alias."""
    cached = {row["path"]: row for row in db.execute("SELECT * FROM pages")}
    admitted = set()
    seen = set()
    partial = False
    total = 0
    with closing(_connect_ui_cache_db()) as store:
        known = passage_identity.current(store, project_id)
        for kind in sorted(docs.PROJECT_PAGE_KINDS):
            try:
                with _directory(kind, root) as folder:
                    for name in sorted(os.listdir(folder)):
                        rel = kind + "/" + name
                        if (nerve_history._string_reason(rel) or not docs.is_project_doc_page(Path(name))
                                or docs._slugify_project_doc_slug(name) != name[:-3]
                                or (kind == "reports" and name.startswith(docs._IMPECCABLE_CRITIQUE_SLUG_PREFIX))):
                            continue
                        if len(seen) >= docs._SEARCH_MAX_FILES:
                            partial = True
                            break
                        seen.add(rel)
                        try:
                            info = os.stat(name, dir_fd=folder, follow_symlinks=False)
                            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                                continue
                            if info.st_size > docs._SEARCH_FILE_BYTES or total + info.st_size > docs._SEARCH_TOTAL_BYTES:
                                partial = True
                                continue
                            total += info.st_size
                            stamp = json.dumps(_signature(info))
                            old = cached.get(rel)
                            revision = known.get(rel)
                            if not old or old["stamp"] != stamp or revision != old["revision_id"]:
                                raw = _sample(folder, name, info)
                                if raw is None:
                                    partial = True
                                    continue
                                _refresh(db, store, project_id, rel, raw, stamp, info.st_mtime_ns // 1_000_000,
                                         old, revision)
                            admitted.add(rel)
                        except (UnicodeError, IncompletePage, OSError):
                            partial = True
            except FileNotFoundError:
                continue
            except OSError:
                partial = True
        if not partial:
            passage_identity.retire(store, project_id, known.keys() - seen)
    for rel in cached.keys() - admitted:
        _remove_blocks(db, db.execute("SELECT id FROM blocks WHERE path=?", (rel,)))
        db.execute("DELETE FROM pages WHERE path=?", (rel,))
    return partial


_QUESTION_WORDS = frozenset("""
    a an the this these those that it its of in on at for to from about by into with as and or
    i me my you your we us our they their he she who whose what when which how why where
    am is are was were be been being did do does can could should would will have has had
    please tell show explain give find
""".split())
_REFERENCE = re.compile(r"(?:t|d|th|fc)-[0-9]+", re.I)


def _lexical(db, terms: list[str], count: int, *, any_term: bool = False) -> list[sqlite3.Row]:
    # The tokenizer admits only words and internal hyphens or underscores.
    # Quote each term so even FTS operators are data, never query syntax.
    literal = (" OR " if any_term else " AND ").join('"' + term + '"' for term in terms)
    return db.execute(
        """SELECT p.*, b.block_id, b.kind, b.headings, b.span, b.parent,
                  snippet(passages,0,'','','…',18) AS snippet, passages.labels,
                  bm25(passages, 2.0, 0.5, 1.0) AS score
             FROM passages JOIN blocks b ON passages.rowid=b.id JOIN pages p ON p.path=b.path
            WHERE passages MATCH ? ORDER BY score, p.path, json_extract(b.span, '$.start_line') LIMIT ?""",
        (literal, count),
    ).fetchall()


def _rank(db, query: str, count: int) -> list[sqlite3.Row]:
    """Relax a question only if the stricter search found no passage at all."""
    terms = list(dict.fromkeys(re.findall(r"[^\W_]+(?:[-_][^\W_]+)*", query)))
    if not terms:
        return []
    hits = _lexical(db, terms, count)
    if hits or len(terms) == 1 or '"' in query or "*" in query:
        return hits
    content = [term for term in terms if term.casefold() not in _QUESTION_WORDS]
    if not content:
        return []
    if content != terms:
        hits = _lexical(db, content, count)
        if hits:
            return hits
    references = [term for term in content if _REFERENCE.fullmatch(term)]
    if references:
        return _lexical(db, references, count) if references != content else []
    return _lexical(db, content, count, any_term=True) if len(content) > 1 else []


def _candidates(db, project_id, needle, limit, hybrid) -> tuple[list[sqlite3.Row], str]:
    """Candidate reads end with the transaction. Model inference never holds a writer lock."""
    if not hybrid:
        return _rank(db, needle, limit + 1), "bm25"
    from lens.domains.projects.passage_ranking import MAX_CANDIDATES, rank_passages, semantic_enabled

    if not semantic_enabled() or db.execute("SELECT count(*) FROM blocks").fetchone()[0] > MAX_CANDIDATES:
        return _rank(db, needle, limit + 1), "bm25_fallback"
    lexical = _rank(db, needle, MAX_CANDIDATES)
    rows = db.execute(
        """SELECT p.*, b.block_id, b.kind, b.headings, b.span, b.parent, f.labels,
                  substr(f.body, 1, 4096) AS snippet, f.heading
             FROM passages f JOIN blocks b ON f.rowid=b.id JOIN pages p ON p.path=b.path
            ORDER BY p.path, json_extract(b.span, '$.start_line')"""
    ).fetchall()
    db.commit()
    current = {row["block_id"]: row for row in rows}
    text = {key: "\n".join([row["snippet"], row["labels"], row["heading"]])[:4096]
            for key, row in current.items()}
    lexical_ids = [row["block_id"] for row in lexical]
    profile = hashlib.sha256(os.fsencode(appspace.CACHE_ROOT)).hexdigest()
    scope = json.dumps([profile, project_id, "project-home", "local-operator", "internal", "current"])
    ranked, mode = rank_passages(needle, lexical_ids, text, scope=scope, enabled=True)
    if mode != "hybrid":
        return lexical[:limit + 1], mode
    current.update((row["block_id"], row) for row in lexical)
    return [current[key] for key in dict.fromkeys(ranked) if key in current][:limit + 1], mode


def _hit(project_id: str, home: Path, row) -> ProjectDocsPassageHit:
    rel = row["path"]
    kind, name = rel.split("/")
    coords = json.loads(row["span"])
    text = " ".join(row["snippet"].split())
    if row["labels"]:
        text = row["labels"][:72] + " · " + text.strip(" |")
    if len(text) > docs._SNIPPET_MAX:
        text = text[:docs._SNIPPET_MAX - 1] + "…"
    return ProjectDocsPassageHit(
        project_id=project_id, kind=kind, slug=name[:-3], title=row["title"], path=str(home / rel),
        section=row["section"], updated_at=row["updated_at"], sha256=row["sha256"],
        document_id=row["document_id"], revision_id=row["revision_id"], block_id=row["block_id"],
        block_kind=row["kind"], heading_path=json.loads(row["headings"]),
        match="title" if row["kind"] == "heading" else "body", line=coords["start_line"],
        range=coords, parent_range=json.loads(row["parent"]), snippet=text,
    )


def search_passages(body: ProjectDocsSearchArgs, app_handle: object) -> ProjectPassageSearchResult:
    if not _operator_host(app_handle):
        raise docs.ProjectPageRefused("bad_field", "Open passage search in Lens.")
    project_id = _validate_project_id(body.project_id)
    if project_id != body.project_id or not _read_project(project_id):
        raise docs.ProjectPageRefused("not_a_page", "Project not found.")
    needle = " ".join(body.query.split()).lower()[:docs._SEARCH_QUERY_MAX]
    if not needle:
        raise docs.ProjectPageRefused("empty_query", "Type something to search for.")
    limit = max(1, min(body.limit or 20, docs._SEARCH_MAX_RESULTS))
    home = _project_internal_workspace_dir(project_id)
    try:
        with _directory(home.parent) as parent, _directory(home.name, parent) as root:
            with closing(_connect(project_id)) as db, db:
                db.execute("BEGIN IMMEDIATE")
                partial = _scan(db, root, project_id)
                rows, ranking = _candidates(db, project_id, needle, limit, body.ranking == "hybrid" and not partial)
    except OSError as exc:
        raise docs.ProjectPageRefused("not_a_page", "Cannot read this project home.") from exc
    if partial and body.ranking == "hybrid":
        ranking = "bm25_fallback"
    hits = []
    verified = {}
    for row in rows[:limit]:
        rel = row["path"]
        if rel not in verified:
            try:
                _, verified[rel] = nerve_history.classify_revision(home, rel)
            except (nerve_history.InspectionFailed, OSError):
                verified[rel] = None
        if not verified[rel] or verified[rel] != row["sha256"]:
            partial = True
            continue
        hits.append(_hit(project_id, home, row))
    return ProjectPassageSearchResult(project_id=project_id, query=needle, results=hits,
                                      truncated=partial or len(rows) > limit, ranking=ranking)
