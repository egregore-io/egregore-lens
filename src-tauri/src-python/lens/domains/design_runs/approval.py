"""Approval scope for a design run revision (C47 R6, 6.1).

The ticket's typed ``documented_by`` link names one document. A run approval names one immutable
scope file: every board of the revision with its file hash and the exact review version shown.
The file name carries its own hash, so a later text edit (a new review version) or a fork (a new
revision) yields a different scope and can never borrow an existing approval.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

from lens.domains.comments import threads
from lens.domains.design_runs import manifest as runs
from lens.stores import file_reviews as files

APPROVALS = "approvals"


def _review(conn, path: str, file_hash: str) -> dict:
    # A board never opened for review is its pristine source at revision 1, whose review hash is the source
    # hash; opening it records exactly that revision 1, so a read alone never changes the scope. A text edit
    # makes revision 2 with a new hash at once.
    try:
        number, digest, _blob, _raw = files.version(conn, files.canonical(path))
        return {"reviewVersion": number, "reviewHash": digest}
    except Exception:  # noqa: BLE001 - not opened yet
        return {"reviewVersion": 1, "reviewHash": file_hash.removeprefix("sha256:")}


def scope(manifest_path: str, revision: str, *, write: bool) -> dict:
    found = runs.locate(manifest_path)
    if found is None:
        raise runs.RunError("not_a_run", "This folder has no design run")
    root = found[0]
    m = runs.read(root)
    rev = next((r for r in m["revisions"] if r["id"] == revision), None)
    if rev is None:
        raise runs.RunError("unknown_reference", f"There is no revision {revision} in this run")
    with threads._comment_read() as conn:
        boards = [
            {**{k: b[k] for k in ("screen", "state", "viewport", "entry")}, "fileHash": rev["files"][b["entry"]],
             **_review(conn, str(root / b["entry"]), rev["files"][b["entry"]])}
            for b in rev["boards"]
        ]
    body = {"schema": "lens.design-run-approval", "version": 1, "run": m["id"], "revision": rev["id"],
            "label": rev["label"], "direction": rev["direction"], "boards": boards}
    data = (json.dumps(body, sort_keys=True, ensure_ascii=False, indent=1) + "\n").encode()
    digest = hashlib.sha256(data).hexdigest()
    path = root / runs.STATE_DIR / APPROVALS / f"{rev['id']}-{digest[:16]}.json"
    if write and not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.name}.tmp")
        tmp.write_bytes(data)
        os.chmod(tmp, 0o444)
        os.replace(tmp, path)
    return {"path": str(path), "sourceHash": digest, "label": rev["label"], "revision": rev["id"],
            "boards": len(boards), "written": bool(write)}


def revision_of(scope_path: str) -> str | None:
    """The revision a scope file covers, from its immutable name."""
    name = Path(scope_path).name
    return name.rsplit("-", 1)[0] if name.endswith(".json") and "-" in name else None
