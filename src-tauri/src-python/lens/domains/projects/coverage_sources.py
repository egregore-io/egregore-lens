"""On-demand Board receipts for the Nerve Center assessment ledger.

Read only. The caller owns the SQLite snapshot. Never discover repositories
from arbitrary Board paths or interpret a missing receipt as a Git revert.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3

from .folders import _is_workspace_row
from .repo_branches import _Git, _GitFailed, RepoBranchesError

_OID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
_TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}")
_DOCUMENT = {"document", "doc", "file", "mockup"}
_RELATIONS = {
    "documented_by": _DOCUMENT | {"url"},
    "documents": _DOCUMENT,
    "mockup": _DOCUMENT,
    "approved_mockup": _DOCUMENT,
    "evidenced_by": {"document", "evidence", "url"},
    "built_by": {"build_run"},
    "tested_by": {"test_case"},
    "shipped_in": {"release"},
    "reviewed_by": {"agent", "review_round"},
    "review_round": {"review_round"},
    "verdict": {"verdict", "review_round"},
}


def _ticket(conn: sqlite3.Connection, project_id: str, ticket_id: str) -> tuple[str, str]:
    row = conn.execute(
        """SELECT alias, title FROM board_items b JOIN board_aliases a ON a.item_id=b.id
           WHERE b.id=? AND b.project_id=? AND b.type='ticket' AND a.alias_kind='legacy_ticket'
           ORDER BY a.is_primary DESC, alias LIMIT 1""",
        (ticket_id, project_id),
    ).fetchone()
    if not row or not re.fullmatch(r"T-[1-9][0-9]*", row[0]):
        raise ValueError("Missing project ticket or ticket reference.")
    return row[0], row[1]


def _mockup_family(ref: str) -> tuple[str, str, bool]:
    # Same path/version family as approvalForTicket in mockupApproval.ts.
    parent, _, name = re.sub("/+", "/", ref.replace("\\", "/")).rpartition("/")
    versioned = re.fullmatch(r"(.+?)[-_]v[0-9]+[a-z]?\.html?", name, re.I)
    return parent, versioned[1].lower() if versioned else name, bool(versioned)


def _linked_evidence(conn: sqlite3.Connection, project_id: str, ticket_id: str) -> list[dict]:
    rows = conn.execute(
        """SELECT id, kind, to_type, to_ref, to_version, metadata_json
           FROM board_links WHERE from_id=? AND state='active'
           ORDER BY updated_at DESC, created_at DESC, id""", (ticket_id,),
    )
    evidence = []
    mockups = set()
    for link_id, relation, kind, ref, version, raw in rows:
        if kind not in _RELATIONS.get(relation, ()):
            continue
        try:
            meta = json.loads(raw)
        except (ValueError, TypeError):
            meta = {}
        if not isinstance(meta, dict):
            meta = {}
        version = version if _TOKEN.fullmatch(version or "") else None
        digest = meta.get("sourceHash") or meta.get("sha256")
        digest = digest.removeprefix("sha256:") if isinstance(digest, str) else ""
        doc_type = meta.get("docType") or meta.get("docKind") or meta.get("doc_kind") or relation
        if kind == "mockup" or doc_type == "mockup" or relation == "approved_mockup":
            family = _mockup_family(ref)
            if family in mockups:
                continue
            mockups.add(family)
            approved = meta.get("approved") is True or (relation == "approved_mockup" and "approved" not in meta)
            kind = "approved_mockup" if approved and version else "mockup"
        # File paths and private URLs stay in the Board. Link IDs are resolvable
        # in the original store and don't reveal the contents or path.
        if not _TOKEN.fullmatch(ref):
            if not _TOKEN.fullmatch(link_id):
                continue
            ref = f"link:{link_id}"
        evidence.append({"kind": kind, "ref": ref, "version": version,
                         "sha256": digest if re.fullmatch(r"[a-f0-9]{64}", digest) else None})
    decisions = conn.execute(
        """SELECT DISTINCT a.alias FROM board_links l
           JOIN board_items b ON b.id=l.from_id AND b.type='decision' AND b.project_id=?
           JOIN board_aliases a ON a.item_id=b.id AND a.alias_kind='legacy_decision'
           WHERE l.kind='decides' AND l.to_type='item' AND l.to_ref=? AND l.state='active'
           ORDER BY a.alias""", (project_id, ticket_id),
    )
    evidence.extend({"kind": "decision", "ref": ref} for (ref,) in decisions
                    if re.fullmatch(r"D-[1-9][0-9]*", ref))
    return evidence


def _repositories(conn: sqlite3.Connection, project_id: str, repository_id: str | None) -> dict[str, str]:
    rows = conn.execute(
        """SELECT id, path, role, metadata_json FROM project_resources
           WHERE project_id=? AND kind='repo' AND (? IS NULL OR id=?) ORDER BY id""",
        (project_id, repository_id, repository_id),
    )
    return {rid: path for rid, path, role, meta in rows if _is_workspace_row("repo", role, meta)}


class _Repository:
    """One C44 command budget and one pinned local main per repository."""

    def __init__(self, path: str):
        if not path or not os.path.isabs(path):
            raise ValueError("Missing repository path.")
        self.root = os.path.realpath(path)
        if not os.path.lexists(os.path.join(self.root, ".git")):
            raise ValueError("Missing repository.")
        self.git = _Git()
        top = os.fsdecode(self.read("rev-parse", "--show-toplevel").removesuffix(b"\n"))
        if os.path.realpath(top) != self.root:
            raise ValueError("Linked directory is not a repository root.")
        self.main = self.read("rev-parse", "--verify", "refs/heads/main^{commit}").decode("ascii").strip()
        if not _OID.fullmatch(self.main):
            raise ValueError("Missing main branch.")

    def read(self, *args: str) -> bytes:
        return self.git.run(self.root, "--no-replace-objects", *args)[1]

    def contains(self, commit: str) -> bool:
        if len(self.main) != len(commit):
            return False
        status, kind = self.git.run(self.root, "--no-replace-objects", "cat-file", "-t",
                                    commit, ok=(0, 128))
        if status or kind.strip() != b"commit":
            return False
        status, _ = self.git.run(self.root, "--no-replace-objects", "merge-base",
                                 "--is-ancestor", commit, self.main, ok=(0, 1))
        return status == 0

    def reverted_by(self, commit: str) -> str | None:
        # Require both a Git revert trailer AND the exact inverse tree delta.
        # Unrelated later changes, titles and deleted Board links prove nothing.
        delta = ("diff-tree", "--raw", "--no-abbrev", "--no-renames", "--no-commit-id", "-r", "-z")
        current = commit
        reverted = None
        while current != self.main:
            candidates = self.read(
                "log", "--ancestry-path", "--no-merges", "--format=%H", "--max-count=3",
                "--extended-regexp", f"--grep=^This reverts commit {current}(\\.|, reversing)$",
                f"{current}..{self.main}",
            ).decode("ascii").splitlines()
            if not candidates:
                break
            if len(candidates) > 2:
                raise ValueError("Ambiguous revert history.")
            inverse = self.read(*delta, current, current + "^1")
            matches = [oid for oid in candidates if inverse and _OID.fullmatch(oid)
                       and self.read(*delta, oid + "^1", oid) == inverse]
            if not matches:
                break
            if len(matches) != 1:
                raise ValueError("Ambiguous revert history.")
            current = matches[0]
            reverted = None if reverted else current
        return reverted


def verify_source(conn: sqlite3.Connection, *, project_id: str, ticket_id: str,
                  repository_id: str, commit: str) -> dict:
    """Verify a single canonical Board item and project resource, never a branch tip."""
    if not isinstance(commit, str) or not _OID.fullmatch(commit):
        raise ValueError("Expected a full lowercase commit ID.")
    ref, title = _ticket(conn, project_id, ticket_id)
    if not conn.execute(
        """SELECT 1 FROM board_links WHERE from_id=? AND kind='implemented_in'
           AND to_type='merge_commit' AND to_ref=? AND state='active'""", (ticket_id, commit),
    ).fetchone():
        raise ValueError("Missing active Board merge receipt.")
    path = _repositories(conn, project_id, repository_id).get(repository_id)
    if not path:
        raise ValueError("Repository is not linked to this project.")
    try:
        repo = _Repository(path)
        if not repo.contains(commit):
            raise ValueError("Commit is not on main.")
        reverted = repo.reverted_by(commit)
    except (_GitFailed, RepoBranchesError, OSError):
        raise ValueError("Could not verify the linked repository on main.") from None
    return {"ticket_ref": ref, "title": title, "reverted_by": reverted,
            "evidence": [{"kind": "commit", "ref": commit}, *_linked_evidence(conn, project_id, ticket_id)]}


def discover_coverage_sources(conn: sqlite3.Connection, *, project_id: str,
                              ticket_id: str | None = None, repository_id: str | None = None) -> list[dict]:
    """Reconcile Board receipts on demand. Never pick the first of multiple matches."""
    rows = conn.execute(
        """SELECT b.id, l.to_ref, MAX(l.state='active') FROM board_items b
           LEFT JOIN board_links l ON l.from_id=b.id AND l.kind='implemented_in'
             AND l.to_type='merge_commit'
           WHERE b.project_id=? AND b.type='ticket' AND (? IS NULL OR b.id=?)
             AND (l.id IS NOT NULL OR ? IS NOT NULL)
           GROUP BY b.id, l.to_ref ORDER BY b.id, l.to_ref LIMIT 129""",
        (project_id, ticket_id, ticket_id, ticket_id),
    ).fetchall()
    paths = _repositories(conn, project_id, repository_id)
    if len(rows) > 128 or len(paths) > 32:
        raise ValueError("Narrow coverage discovery to a ticket and repository.")
    repos: dict[str, _Repository] = {}
    results = []
    for item_id, oid, active in rows:
        valid = bool(_OID.fullmatch(oid or ""))
        row = {"ticket_id": item_id, "commit": oid if valid else None, "repository_id": None,
               "state": "missing_evidence", "evidence": []}
        results.append(row)
        if not active:
            if oid is not None:
                row["state"] = "removed_link"
            continue
        if not valid or not paths:
            continue
        try:
            ref, title = _ticket(conn, project_id, item_id)
            matches = []
            for rid, path in paths.items():
                if rid not in repos:
                    repos[rid] = _Repository(path)
                if repos[rid].contains(oid):
                    matches.append(rid)
            if len(matches) > 1:
                row["state"] = "ambiguous_repository"
            elif matches:
                rid = matches[0]
                reverted = repos[rid].reverted_by(oid)
                row.update(state="reverted" if reverted else "verified", repository_id=rid,
                           ticket_ref=ref, title=title, reverted_by=reverted,
                           evidence=[{"kind": "commit", "ref": oid}, *_linked_evidence(conn, project_id, item_id)])
        except (ValueError, _GitFailed, RepoBranchesError, OSError):
            row["reason"] = "Could not verify project ticket and repository."
    return results
