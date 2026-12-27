"""Design run manifests (C47 R).

A design run is one mock-up folder holding ``design-run.json`` plus immutable
revision folders. The manifest owns identity and lineage only: review threads,
text edits and versions stay in the file review store, approval stays on the
ticket's typed link, and previews are rebuildable projections.

Layout::

    <run>/design-run.json                 current generation
    <run>/.design-run/generation-<n>.json every generation ever published
    <run>/.design-run/lock                publish lock
    <run>/revisions/<revision id>/...     immutable content of one revision

Nothing here infers ancestry from file names. Publishing validates against
the prior generation, stages bytes, checks every reference and then advances
the manifest with one atomic rename. A failed publish leaves the previous
generation usable.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any

from lens.platform_support import lock_file, unlock_file

SCHEMA = "lens.design-run"
VERSION = 1
MANIFEST = "design-run.json"
STATE_DIR = ".design-run"
REVISIONS_DIR = "revisions"
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
HASH_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
ENTRY_SUFFIXES = (".html", ".htm")
# Screen icons are names from the fixed set Lens draws; anything else falls back.
SCREEN_ICONS = frozenset({
    "Home", "Users", "Hash", "Bell", "Wallet", "Clock", "LayoutTemplate", "Settings",
    "Search", "Inbox", "MessageSquare", "FileText", "Folder", "Calendar", "ChartBar", "User",
})
MAX_FILE = 16 * 1024 * 1024
MAX_REVISION = 64 * 1024 * 1024
MAX_SCREENS = 512
MAX_REVISIONS = 2048
MAX_TEXT = 120


class RunError(ValueError):
    """A manifest or publish request that Lens refuses. ``code`` is stable."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class RunConflict(RunError):
    """A stale generation or a changed payload for an existing revision."""


def _fail(code: str, message: str) -> None:
    raise RunError(code, message)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return "sha256:" + digest.hexdigest()


def _text(value: Any, what: str, *, required: bool = True, limit: int = MAX_TEXT) -> str | None:
    if value is None and not required:
        return None
    if not isinstance(value, str) or not value.strip() or len(value) > limit or "\n" in value:
        _fail("invalid_field", f"{what} must be one line of 1–{limit} characters")
    return value


def _id(value: Any, what: str) -> str:
    if not isinstance(value, str) or not ID_RE.match(value):
        _fail("invalid_id", f"{what} must be an ID of letters, digits, '.', '_' or '-' (got {value!r})")
    return value


def safe_relative(value: Any, what: str) -> PurePosixPath:
    """A path relative to the run root: no absolute, backslash, dot or empty segment."""
    if not isinstance(value, str) or not value or "\\" in value or "\x00" in value:
        _fail("unsafe_path", f"{what} is not a relative path")
    path = PurePosixPath(value)
    if path.is_absolute() or any(part in ("", ".", "..") or part.startswith(".") for part in path.parts):
        _fail("unsafe_path", f"{what} leaves the run folder or names a hidden file: {value}")
    if value != path.as_posix():
        _fail("unsafe_path", f"{what} is not in canonical form: {value}")
    return path


def _inside(root: Path, rel: PurePosixPath, what: str) -> Path:
    """Resolve ``rel`` under ``root`` and refuse symlinks that escape it."""
    real_root = root.resolve()
    target = (root / rel).resolve()
    if target != real_root and real_root not in target.parents:
        _fail("unsafe_path", f"{what} resolves outside the run folder")
    return target


def board_key(board: dict) -> str:
    return f"{board['screen']}/{board['state']}/{board['viewport']}"


def _unique(items: list, what: str) -> dict[str, dict]:
    seen: dict[str, dict] = {}
    for item in items:
        if not isinstance(item, dict):
            _fail("invalid_field", f"each {what} must be an object")
        key = _id(item.get("id"), f"{what} id")
        if key in seen:
            _fail("duplicate_id", f"duplicate {what} id: {key}")
        seen[key] = item
    return seen


def validate(manifest: Any, root: Path | None = None, *, check_files: bool = True, folder: bool = False) -> dict:
    """Validate a manifest. With ``root``, also check paths and content hashes.

    ``folder``: a read model derived from a plain mock-up folder (``folder.py``). Its board
    entries are the folder's own pages, so they are not under ``revisions/<id>/``; every other rule holds.
    """
    if not isinstance(manifest, dict):
        _fail("invalid_manifest", "A design run manifest is a JSON object")
    if manifest.get("schema") != SCHEMA:
        _fail("unsupported_format", "Not a Lens design run manifest")
    if manifest.get("version") != VERSION:
        _fail("unsupported_version", f"Unsupported design run version {manifest.get('version')!r}; this Lens reads version {VERSION}")
    generation = manifest.get("generation")
    if not isinstance(generation, int) or isinstance(generation, bool) or generation < 1:
        _fail("invalid_field", "generation must be a positive integer")
    _id(manifest.get("id"), "run id")
    _text(manifest.get("title"), "run title")
    ticket = manifest.get("ticket")
    if ticket is not None:
        _text(ticket, "ticket", limit=64)

    for name in ("screens", "viewports", "directions", "revisions", "order"):
        if not isinstance(manifest.get(name), list):
            _fail("invalid_field", f"{name} must be a list")
    screens = _unique(manifest["screens"], "screen")
    if not screens or len(screens) > MAX_SCREENS:
        _fail("invalid_field", f"a run has 1–{MAX_SCREENS} screens")
    for screen in screens.values():
        _text(screen.get("label"), f"screen {screen['id']} label")
        icon = screen.get("icon")
        if icon is not None and icon not in SCREEN_ICONS:
            _fail("invalid_field", f"screen {screen['id']} icon {icon!r} is not one Lens draws")
        states = screen.get("states")
        if not isinstance(states, list) or not states:
            _fail("invalid_field", f"screen {screen['id']} needs at least one state")
        for state in _unique(states, f"state of {screen['id']}").values():
            _text(state.get("label"), f"state {state['id']} label")
    viewports = _unique(manifest["viewports"], "viewport")
    if not viewports:
        _fail("invalid_field", "a run needs at least one viewport")
    for viewport in viewports.values():
        if viewport.get("kind") not in ("desktop", "phone"):
            _fail("invalid_field", f"viewport {viewport['id']} kind must be desktop or phone")
        for side in ("width", "height"):
            size = viewport.get(side)
            if not isinstance(size, int) or isinstance(size, bool) or not 200 <= size <= 4096:
                _fail("invalid_field", f"viewport {viewport['id']} {side} must be 200–4096")
    directions = _unique(manifest["directions"], "direction")
    letters: set[str] = set()
    for direction in directions.values():
        _text(direction.get("name"), f"direction {direction['id']} name")
        letter = direction.get("letter")
        if not isinstance(letter, str) or not re.fullmatch(r"[A-Z]{1,2}", letter) or letter in letters:
            _fail("invalid_field", f"direction {direction['id']} letter must be a unique A–Z code")
        letters.add(letter)
        if "color" in direction:
            # Colours come from the Lens theme, never from a run (Operator: the token wins).
            _fail("invalid_field", f"direction {direction['id']} names a colour; Lens colours directions from its theme")

    revisions = _unique(manifest["revisions"], "revision")
    if not revisions or len(revisions) > MAX_REVISIONS:
        _fail("invalid_field", f"a run has 1–{MAX_REVISIONS} revisions")
    overlap = (set(revisions) & set(directions)) | (set(revisions) & set(screens))
    if overlap:
        _fail("duplicate_id", f"duplicate id across kinds: {sorted(overlap)[0]}")
    labels: set[str] = set()
    for rev in revisions.values():
        rid = rev["id"]
        _text(rev.get("label"), f"revision {rid} label", limit=12)
        if rev["label"] in labels:
            _fail("duplicate_id", f"duplicate revision label: {rev['label']}")
        labels.add(rev["label"])
        _text(rev.get("title"), f"revision {rid} title")
        if rev.get("direction") not in directions:
            _fail("unknown_reference", f"revision {rid} names unknown direction {rev.get('direction')!r}")
        parent = rev.get("parent")
        if parent is not None and parent not in revisions:
            _fail("unknown_parent", f"revision {rid} names unknown parent {parent!r}")
        refs = rev.get("references", [])
        if not isinstance(refs, list) or any(ref not in revisions or ref == rid for ref in refs):
            _fail("unknown_reference", f"revision {rid} references an unknown revision")
        files = rev.get("files")
        if not isinstance(files, dict) or not files:
            _fail("invalid_field", f"revision {rid} lists no files")
        prefix = PurePosixPath(REVISIONS_DIR, rid)
        for rel, digest in files.items():
            path = safe_relative(rel, f"revision {rid} file")
            if not folder and (path.parent == path or prefix not in path.parents):
                _fail("unsafe_path", f"revision {rid} file {rel} is outside revisions/{rid}/")
            if not isinstance(digest, str) or not HASH_RE.match(digest):
                _fail("invalid_field", f"revision {rid} file {rel} has no sha256 hash")
        boards = rev.get("boards")
        if not isinstance(boards, list) or not boards:
            _fail("invalid_field", f"revision {rid} has no boards")
        keys: set[str] = set()
        for board in boards:
            if not isinstance(board, dict):
                _fail("invalid_field", f"revision {rid} board must be an object")
            screen = screens.get(board.get("screen"))
            if screen is None:
                _fail("unknown_reference", f"revision {rid} board names unknown screen {board.get('screen')!r}")
            if board.get("state") not in {s["id"] for s in screen["states"]}:
                _fail("unknown_reference", f"revision {rid} board names unknown state {board.get('state')!r}")
            if board.get("viewport") not in viewports:
                _fail("unknown_reference", f"revision {rid} board names unknown viewport {board.get('viewport')!r}")
            key = board_key(board)
            if key in keys:
                _fail("duplicate_id", f"revision {rid} has two boards for {key}")
            keys.add(key)
            entry = board.get("entry")
            safe_relative(entry, f"revision {rid} board entry")
            if not entry.lower().endswith(ENTRY_SUFFIXES):
                _fail("unsupported_format", f"revision {rid} board entry {entry} is not HTML")
            if entry not in files:
                _fail("unknown_reference", f"revision {rid} board entry {entry} is not one of its files")

    # One parent per revision; the parent graph must be a forest.
    for rid in revisions:
        seen = {rid}
        cursor = revisions[rid].get("parent")
        while cursor is not None:
            if cursor in seen:
                _fail("cycle", f"revision lineage has a cycle through {cursor}")
            seen.add(cursor)
            cursor = revisions[cursor].get("parent")
    for direction in directions.values():
        start = direction.get("from")
        if start is not None:
            if not isinstance(start, dict) or start.get("revision") not in revisions:
                _fail("unknown_parent", f"direction {direction['id']} branches from an unknown revision")
            versions = start.get("reviewVersions", {})
            if not isinstance(versions, dict) or any(
                not isinstance(n, int) or isinstance(n, bool) or n < 1 for n in versions.values()
            ):
                _fail("invalid_field", f"direction {direction['id']} review versions must be positive integers")
    used = {rev["direction"] for rev in revisions.values()}
    if set(directions) - used:
        _fail("invalid_field", f"direction {sorted(set(directions) - used)[0]} has no revisions")

    order = manifest["order"]
    if sorted(order) != sorted(revisions) or len(set(order)) != len(order):
        _fail("invalid_field", "order must list every revision exactly once")
    default = manifest.get("default")
    if not isinstance(default, dict) or default.get("revision") not in revisions:
        _fail("missing_default", "the default selection names no revision")
    if not any(board_key(b) == board_key(default) for b in revisions[default["revision"]]["boards"]
               if all(k in default for k in ("screen", "state", "viewport"))):
        _fail("missing_default", "the default selection names no board of its revision")

    if root is not None:
        for rev in revisions.values():
            total = 0
            for rel, digest in rev["files"].items():
                target = _inside(root, PurePosixPath(rel), f"revision {rev['id']} file {rel}")
                if not target.is_file():
                    _fail("missing_file", f"revision {rev['id']} file {rel} is missing")
                size = target.stat().st_size
                total += size
                if size > MAX_FILE or total > MAX_REVISION:
                    _fail("too_large", f"revision {rev['id']} exceeds the 16 MiB file or 64 MiB revision cap")
                if check_files and sha256_file(target) != digest:
                    _fail("changed_hash", f"revision {rev['id']} file {rel} changed after it was published")
    return manifest


def read(root: Path, *, check_files: bool = True) -> dict:
    path = root / MANIFEST
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        _fail("not_a_run", "This folder has no design run")
    if len(raw) > 8 * 1024 * 1024:
        _fail("too_large", "The design run manifest exceeds 8 MiB")
    try:
        manifest = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        _fail("invalid_manifest", f"design-run.json is not valid JSON: {error}")
    return validate(manifest, root, check_files=check_files)


def last_valid(root: Path) -> tuple[dict, str | None]:
    """The current manifest, or the newest valid generation with the reason the current one failed."""
    try:
        return read(root), None
    except RunError as error:
        reason = str(error)
    history = sorted(
        (int(p.stem.split("-")[1]), p) for p in (root / STATE_DIR).glob("generation-*.json")
        if p.stem.split("-")[1].isdigit()
    ) if (root / STATE_DIR).is_dir() else []
    for _, path in reversed(history):
        try:
            return validate(json.loads(path.read_text("utf-8")), root), reason
        except (RunError, ValueError):
            continue
    raise RunError("invalid_manifest", reason)


@contextmanager
def _locked(root: Path):
    state = root / STATE_DIR
    state.mkdir(exist_ok=True)
    with (state / "lock").open("a+") as handle:
        try:
            lock_file(handle.fileno())
        except (BlockingIOError, OSError):
            raise RunConflict("concurrent_write", "Another publish to this run is in progress. Reload the run and try again.") from None
        try:
            yield
        finally:
            try:
                unlock_file(handle.fileno())
            except OSError:
                pass


def _atomic_json(dest: Path, data: dict) -> None:
    tmp = dest.with_name(f".{dest.name}.{uuid.uuid4().hex}.tmp")
    with tmp.open("w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=1, ensure_ascii=False, sort_keys=False)
        handle.write("\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, dest)
    if os.name != "nt":
        fd = os.open(dest.parent, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def _stage_revision(root: Path, rid: str, source: Path) -> dict[str, str]:
    """Copy ``source`` into ``revisions/<rid>`` and return its hashed file list."""
    if not source.is_dir():
        _fail("missing_file", f"revision {rid} source folder {source} does not exist")
    files: list[tuple[str, Path]] = []
    total = 0
    real_source = source.resolve()
    for path in sorted(source.rglob("*")):
        rel = path.relative_to(source)
        if any(part.startswith(".") for part in rel.parts):
            continue
        if path.is_symlink():
            resolved = path.resolve()
            if real_source not in resolved.parents:
                _fail("unsafe_path", f"revision {rid} file {rel} links outside its folder")
        if not path.is_file():
            continue
        size = path.stat().st_size
        total += size
        if size > MAX_FILE or total > MAX_REVISION:
            _fail("too_large", f"revision {rid} exceeds the 16 MiB file or 64 MiB revision cap")
        files.append((rel.as_posix(), path))
    if not files:
        _fail("missing_file", f"revision {rid} source folder is empty")
    staging = root / REVISIONS_DIR / f".{rid}.staging-{uuid.uuid4().hex[:8]}"
    staging.mkdir(parents=True)
    hashed: dict[str, str] = {}
    try:
        for rel, path in files:
            dest = staging / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, dest)
            os.chmod(dest, 0o444)
            hashed[f"{REVISIONS_DIR}/{rid}/{rel}"] = sha256_file(dest)
        final = root / REVISIONS_DIR / rid
        if final.exists():
            # Left by a publish that failed before advancing the manifest: not referenced.
            _remove_tree(final)
        os.replace(staging, final)
    except BaseException:
        _remove_tree(staging)
        raise
    return hashed


def _remove_tree(path: Path) -> None:
    if not path.exists():
        return
    for child in path.rglob("*"):
        if child.is_file():
            os.chmod(child, 0o644)
    shutil.rmtree(path)


def sweep_staging(root: Path) -> None:
    """Drop staging folders and unreferenced revision folders left by an interrupted publish."""
    revisions = root / REVISIONS_DIR
    if not revisions.is_dir():
        return
    try:
        referenced = {rev["id"] for rev in read(root, check_files=False)["revisions"]}
    except RunError:
        return
    for child in revisions.iterdir():
        if child.name.startswith(".") and ".staging-" in child.name:
            _remove_tree(child)
        elif child.is_dir() and child.name not in referenced:
            _remove_tree(child)


def _same_revision(old: dict, new: dict) -> bool:
    keys = ("label", "direction", "title", "parent", "references", "files", "boards")
    return all(old.get(k, []) == new.get(k, []) for k in keys)


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def publish(root: Path, request: dict, *, source_root: Path | None = None) -> dict:
    """Create or append to a run. Returns ``{"generation", "manifest", "unchanged"}``.

    ``request``: ``expectedGeneration`` (0 for a new run), optional ``id``,
    ``title``, ``ticket``, ``screens``, ``viewports``, ``default``, and lists of
    ``directions`` and ``revisions`` to add. A revision names ``source``, a
    folder (relative to ``source_root``) whose files become ``revisions/<id>/``,
    and ``boards`` whose ``entry`` is relative to that folder.
    """
    root = Path(root)
    if not isinstance(request, dict):
        _fail("invalid_request", "A publish request is a JSON object")
    expected = request.get("expectedGeneration")
    if not isinstance(expected, int) or isinstance(expected, bool) or expected < 0:
        _fail("invalid_request", "expectedGeneration must be 0 for a new run or the generation you read")
    root.mkdir(parents=True, exist_ok=True)
    with _locked(root):
        # Only a publish holding the lock may sweep what an interrupted publish left behind.
        sweep_staging(root)
        prior = read(root, check_files=False) if (root / MANIFEST).exists() else None
        current = prior["generation"] if prior else 0
        new_revs = request.get("revisions", [])
        new_dirs = request.get("directions", [])
        if not isinstance(new_revs, list) or not isinstance(new_dirs, list):
            _fail("invalid_request", "directions and revisions must be lists")
        if prior and expected != current:
            # An identical retry of the publish that made the current generation is harmless.
            known = {rev["id"]: rev for rev in prior["revisions"]}
            if new_revs and expected == current - 1 and all(_is_retry(known, spec, source_root) for spec in new_revs):
                return {"generation": current, "manifest": prior, "unchanged": True}
            raise RunConflict("stale_generation",
                              f"The run is at generation {current}, not {expected}. Reload the run and publish again.")
        if not prior and expected != 0:
            raise RunConflict("stale_generation", "This run does not exist yet. Publish with expectedGeneration 0.")
        manifest = json.loads(json.dumps(prior)) if prior else {
            "schema": SCHEMA, "version": VERSION, "generation": 0,
            "id": request.get("id") or "run-" + uuid.uuid4().hex[:12],
            "title": request.get("title"), "ticket": request.get("ticket"),
            "screens": [], "viewports": [], "directions": [], "revisions": [], "order": [],
            "default": None,
        }
        if prior and request.get("id") not in (None, prior["id"]):
            _fail("invalid_request", "A run's id never changes")
        for field in ("title", "ticket", "screens", "viewports", "default"):
            if field in request and request[field] is not None:
                manifest[field] = request[field]
        known_dirs = {d["id"]: d for d in manifest["directions"]}
        for direction in new_dirs:
            did = direction.get("id") if isinstance(direction, dict) else None
            if did in known_dirs:
                if known_dirs[did] != direction:
                    raise RunConflict("changed_revision", f"direction {did} already exists with different content")
                continue
            manifest["directions"].append(direction)
        known = {rev["id"]: rev for rev in manifest["revisions"]}
        staged: list[str] = []
        try:
            for spec in new_revs:
                if not isinstance(spec, dict):
                    _fail("invalid_request", "each revision is an object")
                rid = _id(spec.get("id"), "revision id")
                folder = _source(spec, source_root)
                boards = spec.get("boards")
                if not isinstance(boards, list):
                    _fail("invalid_request", f"revision {rid} has no boards")
                if rid in known:
                    # Same id: identical content is a harmless retry, anything else conflicts.
                    candidate = _describe(rid, spec, boards, _hash_folder(folder, rid))
                    if not _same_revision(known[rid], candidate):
                        raise RunConflict("changed_revision",
                                          f"revision {rid} is already published with different content")
                    continue
                files = _stage_revision(root, rid, folder)
                staged.append(rid)
                revision = _describe(rid, spec, boards, files)
                revision["publishedAt"] = _now()
                manifest["revisions"].append(revision)
                manifest["order"].append(rid)
                known[rid] = revision
            if not staged and prior and not any(f in request for f in ("title", "ticket", "screens", "viewports", "default")):
                return {"generation": current, "manifest": prior, "unchanged": True}
            manifest["generation"] = current + 1
            validate(manifest, root)
            state = root / STATE_DIR
            _atomic_json(state / f"generation-{manifest['generation']}.json", manifest)
            _atomic_json(root / MANIFEST, manifest)
        except BaseException:
            for rid in staged:
                _remove_tree(root / REVISIONS_DIR / rid)
            raise
    return {"generation": manifest["generation"], "manifest": manifest, "unchanged": False}


def _source(spec: dict, source_root: Path | None) -> Path:
    source = spec.get("source")
    if not isinstance(source, str):
        _fail("invalid_request", f"revision {spec.get('id')} names no source folder")
    return (source_root / source) if source_root and not os.path.isabs(source) else Path(source)


def _is_retry(known: dict, spec: Any, source_root: Path | None) -> bool:
    if not isinstance(spec, dict) or spec.get("id") not in known or not isinstance(spec.get("boards"), list):
        return False
    rid = spec["id"]
    try:
        candidate = _describe(rid, spec, spec["boards"], _hash_folder(_source(spec, source_root), rid))
    except RunError:
        return False
    return _same_revision(known[rid], candidate)


def _hash_folder(folder: Path, rid: str) -> dict[str, str]:
    if not folder.is_dir():
        _fail("missing_file", f"revision {rid} source folder {folder} does not exist")
    return {
        f"{REVISIONS_DIR}/{rid}/{p.relative_to(folder).as_posix()}": sha256_file(p)
        for p in sorted(folder.rglob("*"))
        if p.is_file() and not any(part.startswith(".") for part in p.relative_to(folder).parts)
    }


def _describe(rid: str, spec: dict, boards: list, files: dict[str, str]) -> dict:
    described = []
    for board in boards:
        if not isinstance(board, dict):
            _fail("invalid_request", f"revision {rid} board must be an object")
        rel = safe_relative(board.get("entry"), f"revision {rid} board entry")
        described.append({
            "screen": board.get("screen"), "state": board.get("state"), "viewport": board.get("viewport"),
            "entry": f"{REVISIONS_DIR}/{rid}/{rel.as_posix()}",
        })
    revision = {
        "id": rid, "label": spec.get("label"), "direction": spec.get("direction"),
        "title": spec.get("title"), "parent": spec.get("parent"),
        "references": spec.get("references", []), "files": files, "boards": described,
    }
    return revision


def locate(path: str | Path) -> tuple[Path, str | None] | None:
    """The run a link names: its manifest, its folder, or a file inside it (with that file's run path)."""
    target = Path(path).expanduser()
    if target.name == MANIFEST:
        return (target.parent, None) if target.is_file() else None
    if target.is_dir() and (target / MANIFEST).is_file():
        return target, None
    for depth, folder in enumerate(target.parents):
        if depth > 6:
            break
        if (folder / MANIFEST).is_file():
            rel = target.relative_to(folder).as_posix()
            return folder, rel
    return None


def open_run(path: str | Path) -> dict:
    """``comments.design_run_read``: the run a link names, from its newest valid generation."""
    found = locate(path)
    if found is None:
        # a plain mock-up folder opens in the same design, derived at read time.
        from lens.domains.design_runs import folder

        derived = folder.derive(path)
        if derived is None:
            _fail("not_a_run", "This folder has no design run")
        return derived
    root, rel = found
    # Structure is checked strictly; file bytes are checked per board, so one broken board is
    # reported on that board while every other board stays usable (plan 7.2).
    try:
        manifest, warning = validate(json.loads((root / MANIFEST).read_text("utf-8"))), None
    except (RunError, ValueError, OSError):
        manifest, warning = last_valid(root)
    broken = _broken_boards(root, manifest)
    board = None
    if rel is not None:
        for rid in manifest["order"]:
            rev = next(r for r in manifest["revisions"] if r["id"] == rid)
            match = next((b for b in rev["boards"] if b["entry"] == rel), None)
            if match:
                board = {"revision": rid, "screen": match["screen"], "state": match["state"],
                         "viewport": match["viewport"]}
                break
    return {"root": str(root), "manifest": manifest, "warning": warning, "board": board, "broken": broken,
            "missing": rel if rel is not None and board is None and rel.startswith(f"{REVISIONS_DIR}/") else None}


def _broken_boards(root: Path, manifest: dict) -> dict[str, str]:
    """Board entries whose own file or any file of their revision is missing, too large or changed."""
    broken: dict[str, str] = {}
    for rev in manifest["revisions"]:
        problem = None
        for rel, digest in rev["files"].items():
            try:
                target = _inside(root, PurePosixPath(rel), rel)
                if not target.is_file():
                    problem = f"{rel.rsplit('/', 1)[-1]} is missing"
                elif target.stat().st_size > MAX_FILE:
                    problem = f"{rel.rsplit('/', 1)[-1]} is larger than 16 MiB"
                elif sha256_file(target) != digest:
                    problem = f"{rel.rsplit('/', 1)[-1]} changed after it was published"
            except RunError as error:
                problem = str(error)
            if problem:
                break
        if problem:
            for board in rev["boards"]:
                broken[board["entry"]] = problem
    return broken


def main(argv: list[str]) -> int:
    """``lens-cmd mockups publish <run folder> <request.json> [--source-root DIR]`` and ``lens-cmd mockups check <run folder>``."""
    import argparse
    import sys

    parser = argparse.ArgumentParser(prog="lens-cmd mockups", description="Publish and check design runs (C47 R).")
    verbs = parser.add_subparsers(dest="verb", required=True)
    pub = verbs.add_parser("publish", help="Create a run or append revisions atomically")
    pub.add_argument("run", type=Path)
    pub.add_argument("request", type=Path, help="JSON request; '-' reads stdin")
    pub.add_argument("--source-root", type=Path, help="Folder that revision 'source' paths are relative to "
                     "(default: the request file's folder)")
    chk = verbs.add_parser("check", help="Validate a run and its file hashes")
    chk.add_argument("run", type=Path)
    args = parser.parse_args(argv)
    try:
        if args.verb == "check":
            m = read(args.run)
            print(json.dumps({"ok": True, "id": m["id"], "generation": m["generation"],
                              "revisions": [r["label"] for r in m["revisions"]]}))
            return 0
        raw = sys.stdin.read() if str(args.request) == "-" else args.request.read_text("utf-8")
        source_root = args.source_root or (Path.cwd() if str(args.request) == "-" else args.request.resolve().parent)
        result = publish(args.run, json.loads(raw), source_root=source_root)
        print(json.dumps({"ok": True, "generation": result["generation"], "unchanged": result["unchanged"],
                          "id": result["manifest"]["id"]}))
        return 0
    except RunConflict as error:
        print(json.dumps({"ok": False, "code": error.code, "error": str(error)}), file=sys.stderr)
        return 3
    except (RunError, json.JSONDecodeError, OSError) as error:
        print(json.dumps({"ok": False, "code": getattr(error, "code", "invalid_request"), "error": str(error)}),
              file=sys.stderr)
        return 2
