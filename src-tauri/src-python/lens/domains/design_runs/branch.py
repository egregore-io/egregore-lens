"""Branch from selected (C47 R4, 4.1).

A branch is a fresh direction whose first revision copies the selected revision's listed files,
never its review sidecars, and records the exact review version each board started from. Text
edits saved on those versions are carried onto the branch's own board files as their first edit,
so the branch starts from the current text. Notes stay with the original: the branch's files
are new review subjects.
"""

from __future__ import annotations

import json
import re
import shutil
import tempfile
from pathlib import Path

from lens import appspace
from lens.domains.comments import threads
from lens.domains.design_runs import manifest as runs
from lens.stores import file_reviews as files

AUTHOR = "Lens"


def _slug(name: str, taken: set[str]) -> str:
    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:40] or "direction"
    slug, n = base, 2
    while slug in taken:
        slug, n = f"{base}-{n}", n + 1
    return slug


def _latest_edits(paths: list[str]) -> dict[str, tuple[int, list]]:
    """Each board file's newest review version and its saved text edits (read-only)."""
    out: dict[str, tuple[int, list]] = {}
    with threads._comment_read() as conn:
        for path in paths:
            try:
                number, _hash, _blob, raw = files.version(conn, files.canonical(path))
            except Exception:  # noqa: BLE001 - a board never opened for review starts at revision 1
                continue
            out[path] = (number, json.loads(raw) if raw else [])
    return out


def branch(manifest_path: str, from_revision: str, name: str, expected_generation: int) -> dict:
    found = runs.locate(manifest_path)
    if found is None:
        raise runs.RunError("not_a_run", "This folder has no design run")
    root = found[0]
    current = runs.read(root, check_files=False)
    source = next((r for r in current["revisions"] if r["id"] == from_revision), None)
    if source is None:
        raise runs.RunError("unknown_parent", f"There is no revision {from_revision} to branch from")
    name = (name or "").strip()
    if not name or len(name) > 28 or "\n" in name:
        raise runs.RunError("invalid_field", "Name the direction in 1–28 characters")
    letter = _next_letter({d["letter"] for d in current["directions"]})
    taken = {d["id"] for d in current["directions"]} | {r["id"] for r in current["revisions"]} | {s["id"] for s in current["screens"]}
    direction_id = _slug(name, taken)
    revision_id = _slug(f"{letter}1", taken | {direction_id})
    prefix = f"{runs.REVISIONS_DIR}/{from_revision}/"
    entries = sorted({b["entry"] for b in source["boards"]})
    started = _latest_edits([str(root / e) for e in entries])
    review_versions = {e: started[str(root / e)][0] for e in entries if str(root / e) in started}
    with tempfile.TemporaryDirectory(prefix="lens-design-branch-") as tmp:
        staged = Path(tmp) / "src"
        for rel in source["files"]:
            dest = staged / rel[len(prefix):]
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / rel, dest)
        result = runs.publish(root, {
            "expectedGeneration": expected_generation,
            "directions": [{"id": direction_id, "letter": letter, "name": name,
                            "from": {"revision": from_revision, "reviewVersions": review_versions}}],
            "revisions": [{"id": revision_id, "label": f"{letter}1", "direction": direction_id,
                           "title": f"From {source['label']}", "parent": from_revision, "source": str(staged),
                           "boards": [{**{k: b[k] for k in ("screen", "state", "viewport")},
                                       "entry": b["entry"][len(prefix):]} for b in source["boards"]]}],
        })
    _carry_edits(root, entries, prefix, f"{runs.REVISIONS_DIR}/{revision_id}/", started)
    return {"root": str(root), "manifest": result["manifest"], "revision": revision_id}


def _carry_edits(root: Path, entries: list[str], old: str, new: str, started: dict[str, tuple[int, list]]) -> None:
    carried = [(root / (new + e[len(old):]), edits) for e in entries
               if (edits := started.get(str(root / e), (0, []))[1])]
    if not carried:
        return
    with threads._comment_write(after_move="unaffected") as conn:
        files.ensure(conn)
        for path, edits in carried:
            canonical = files.canonical(str(path))
            files.observe(conn, appspace.LENS_DATA_HOME, canonical)
            _number, _hash, blob, _raw = files.version(conn, canonical)
            files.revision(conn, canonical, blob, AUTHOR, edits, summary="Branch starts from the current text")


def _next_letter(used: set[str]) -> str:
    for i in range(26 * 27):
        letter = chr(65 + i) if i < 26 else chr(64 + i // 26) + chr(65 + i % 26)
        if letter not in used:
            return letter
    raise runs.RunError("invalid_field", "This run has no free direction letters")
