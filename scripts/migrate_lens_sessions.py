#!/usr/bin/env python3
"""Merge Lens sessions from older data homes into the active data home.

The app lists sessions from:

    LENS_DATA_HOME/sessions

If LENS_DATA_HOME is unset, Lens uses:

    $XDG_DATA_HOME/egregore-lens
    ~/.local/share/egregore-lens

Earlier/dev builds may have used sibling stores such as
~/.local/share/egregore-lens-shadcn or ~/.local/share/egregore-lens-cli.
This script copies listable sessions out of those stores without deleting
anything or overwriting existing target sessions.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


DEFAULT_SOURCE_NAMES = (
    "egregore-lens",
    "egregore-lens-shadcn",
    "egregore-lens-cli",
)


@dataclass
class SourceSession:
    session_id: str
    source_home: Path
    session_dir: Path
    meta: dict[str, Any]


@dataclass
class Stats:
    source_homes: int = 0
    candidate_sessions: int = 0
    copied_sessions: int = 0
    skipped_existing_sessions: int = 0
    skipped_stub_sessions: int = 0
    copied_message_caches: int = 0
    skipped_existing_message_caches: int = 0
    copied_tool_call_caches: int = 0
    skipped_existing_tool_call_caches: int = 0
    copied_scaffold_dirs: int = 0
    skipped_existing_scaffold_dirs: int = 0
    copied_profiles: int = 0
    skipped_existing_profiles: int = 0
    migrated_active_profile: bool = False
    errors: list[str] = field(default_factory=list)


def resolve_path(value: str) -> Path:
    return Path(value).expanduser().resolve()


def default_target_home() -> Path:
    override = os.environ.get("LENS_DATA_HOME")
    if override:
        return resolve_path(override)
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg:
        return resolve_path(str(Path(xdg) / "egregore-lens"))
    return Path.home() / ".local" / "share" / "egregore-lens"


def default_source_homes(target_home: Path) -> list[Path]:
    homes: list[Path] = []
    xdg_home = resolve_path(os.environ.get("XDG_DATA_HOME", "~/.local/share"))
    for name in DEFAULT_SOURCE_NAMES:
        homes.append(xdg_home / name)
    homes.append(Path.home() / ".egregore-lens")

    result: list[Path] = []
    seen: set[Path] = set()
    for home in homes:
        home = home.expanduser().resolve()
        if home == target_home or home in seen:
            continue
        seen.add(home)
        result.append(home)
    return result


def data_home_from_arg(path: Path) -> Path:
    return path.parent if path.name == "sessions" else path


def read_json(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text())
    except Exception:
        return None
    return data if isinstance(data, dict) else None


def write_json(path: Path, data: dict[str, Any], apply: bool) -> None:
    if not apply:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n")


def is_listable_session(meta: dict[str, Any], include_stubs: bool) -> bool:
    if include_stubs:
        return True
    return bool(meta.get("provider"))


def discover_sessions(source_home: Path, include_stubs: bool, stats: Stats) -> list[SourceSession]:
    sessions_root = source_home / "sessions"
    if not sessions_root.is_dir():
        return []

    stats.source_homes += 1
    sessions: list[SourceSession] = []
    for meta_path in sorted(sessions_root.glob("*/meta.json")):
        session_dir = meta_path.parent
        session_id = session_dir.name
        meta = read_json(meta_path)
        if meta is None:
            stats.errors.append(f"bad meta: {meta_path}")
            continue
        stats.candidate_sessions += 1
        if not is_listable_session(meta, include_stubs):
            stats.skipped_stub_sessions += 1
            continue
        sessions.append(
            SourceSession(
                session_id=session_id,
                source_home=source_home,
                session_dir=session_dir,
                meta=meta,
            )
        )
    return sessions


def copy_tree_if_missing(src: Path, dst: Path, apply: bool) -> bool:
    if dst.exists():
        return False
    if apply:
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(src, dst, symlinks=True)
    return True


def copy_file_if_missing(src: Path, dst: Path, apply: bool) -> bool:
    if not src.is_file() or dst.exists():
        return False
    if apply:
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
    return True


def copy_session(session: SourceSession, target_home: Path, apply: bool, stats: Stats) -> None:
    target_dir = target_home / "sessions" / session.session_id
    if target_dir.exists():
        stats.skipped_existing_sessions += 1
        return
    try:
        if copy_tree_if_missing(session.session_dir, target_dir, apply):
            stats.copied_sessions += 1
    except Exception as exc:
        stats.errors.append(f"failed to copy session {session.session_id}: {exc}")


def copy_sidecars(session: SourceSession, target_home: Path, apply: bool, stats: Stats) -> None:
    sid = session.session_id

    message_src = session.source_home / "cache" / "messages" / f"{sid}.json"
    message_dst = target_home / "cache" / "messages" / f"{sid}.json"
    if message_src.is_file():
        if copy_file_if_missing(message_src, message_dst, apply):
            stats.copied_message_caches += 1
        else:
            stats.skipped_existing_message_caches += int(message_dst.exists())

    tool_src = session.source_home / "cache" / "tool-calls" / f"{sid}.json"
    tool_dst = target_home / "cache" / "tool-calls" / f"{sid}.json"
    if tool_src.is_file():
        if copy_file_if_missing(tool_src, tool_dst, apply):
            stats.copied_tool_call_caches += 1
        else:
            stats.skipped_existing_tool_call_caches += int(tool_dst.exists())

    scaffold_src = session.source_home / "scaffolds" / sid
    scaffold_dst = target_home / "scaffolds" / sid
    if scaffold_src.is_dir():
        if copy_tree_if_missing(scaffold_src, scaffold_dst, apply):
            stats.copied_scaffold_dirs += 1
        else:
            stats.skipped_existing_scaffold_dirs += int(scaffold_dst.exists())


def copy_profile(session: SourceSession, target_home: Path, apply: bool, stats: Stats) -> None:
    profile_id = session.meta.get("profile_id")
    if not isinstance(profile_id, str) or not profile_id:
        return

    profile_src = session.source_home / "profiles" / profile_id
    profile_dst = target_home / "profiles" / profile_id
    if not profile_src.is_dir():
        return
    if copy_tree_if_missing(profile_src, profile_dst, apply):
        stats.copied_profiles += 1
    else:
        stats.skipped_existing_profiles += int(profile_dst.exists())


def count_listable_sessions(data_home: Path) -> int:
    count = 0
    for meta_path in (data_home / "sessions").glob("*/meta.json"):
        meta = read_json(meta_path)
        if meta and meta.get("provider"):
            count += 1
    return count


def active_profile_id(data_home: Path) -> str:
    state = read_json(data_home / "state.json") or {}
    active_id = state.get("active_profile_id")
    return active_id if isinstance(active_id, str) and active_id else "default"


def read_profile(data_home: Path, profile_id: str) -> dict[str, Any] | None:
    return read_json(data_home / "profiles" / profile_id / "profile.json")


def sync_current_profile(data_home: Path, profile_id: str, profile: dict[str, Any], source_home: Path, apply: bool) -> None:
    if not apply:
        return
    current = dict(profile)
    current["id"] = profile_id
    current["source_profile_id"] = profile_id
    current["loaded_at"] = int(time.time() * 1000)
    write_json(data_home / "current" / "profile.json", current, apply=True)

    instructions_src = source_home / "profiles" / profile_id / "instructions.md"
    instructions_dst = data_home / "current" / "instructions.md"
    instructions_dst.parent.mkdir(parents=True, exist_ok=True)
    if instructions_src.is_file():
        shutil.copy2(instructions_src, instructions_dst)
    elif not instructions_dst.exists():
        instructions_dst.write_text("")


def active_profile_has_provider(data_home: Path) -> bool:
    profile = read_profile(data_home, active_profile_id(data_home))
    return bool(profile and profile.get("provider"))


def migrate_active_profile(target_home: Path, sources: list[Path], apply: bool, stats: Stats) -> None:
    """Point an empty target active profile at a usable source profile.

    Session migration alone can leave dev data homes with state.json pointing
    at their bootstrapped "default" profile, whose provider is intentionally
    blank. Lens can repair this lazily, but using the user's actual active
    profile is better and makes the migrated store immediately bootable.
    """

    target_active_id = active_profile_id(target_home)
    target_active_profile = read_profile(target_home, target_active_id)
    if target_active_profile and target_active_profile.get("provider"):
        current_profile = read_json(target_home / "current" / "profile.json") or {}
        if (
            current_profile.get("source_profile_id") != target_active_id
            or not current_profile.get("provider")
        ):
            sync_current_profile(
                target_home,
                target_active_id,
                target_active_profile,
                target_home,
                apply,
            )
            stats.migrated_active_profile = True
        return

    for source_home in sources:
        source_profile_id = active_profile_id(source_home)
        source_profile = read_profile(source_home, source_profile_id)
        if not source_profile or not source_profile.get("provider"):
            continue

        profile_src = source_home / "profiles" / source_profile_id
        profile_dst = target_home / "profiles" / source_profile_id
        if profile_src.is_dir():
            if copy_tree_if_missing(profile_src, profile_dst, apply):
                stats.copied_profiles += 1
            else:
                stats.skipped_existing_profiles += int(profile_dst.exists())

        write_json(target_home / "state.json", {"active_profile_id": source_profile_id}, apply)
        sync_current_profile(target_home, source_profile_id, source_profile, source_home, apply)
        stats.migrated_active_profile = True
        return


def print_summary(target_home: Path, sources: list[Path], stats: Stats, before_count: int, apply: bool) -> None:
    mode = "APPLY" if apply else "DRY RUN"
    after_count = count_listable_sessions(target_home) if apply else before_count + stats.copied_sessions

    print(f"{mode}: Lens session migration")
    print(f"target: {target_home}")
    print("sources:")
    for source in sources:
        print(f"  - {source}")
    print()
    print(f"listable sessions before: {before_count}")
    print(f"listable sessions after:  {after_count}")
    print(f"source homes scanned:     {stats.source_homes}")
    print(f"candidate sessions:       {stats.candidate_sessions}")
    print(f"copied sessions:          {stats.copied_sessions}")
    print(f"existing sessions:        {stats.skipped_existing_sessions}")
    print(f"stub sessions skipped:    {stats.skipped_stub_sessions}")
    print(f"message caches copied:    {stats.copied_message_caches}")
    print(f"tool caches copied:       {stats.copied_tool_call_caches}")
    print(f"scaffold dirs copied:     {stats.copied_scaffold_dirs}")
    print(f"profiles copied:          {stats.copied_profiles}")
    print(f"active profile migrated:  {stats.migrated_active_profile}")

    if stats.errors:
        print()
        print("errors:")
        for error in stats.errors:
            print(f"  - {error}")

    if not apply:
        print()
        print("No files were written. Re-run with --apply to perform the migration.")


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--target",
        default=None,
        help="Target Lens data home. Defaults to LENS_DATA_HOME, XDG_DATA_HOME/egregore-lens, or ~/.local/share/egregore-lens.",
    )
    parser.add_argument(
        "--source",
        action="append",
        default=None,
        help="Source Lens data home or sessions directory. May be repeated. Defaults to known older/dev data homes.",
    )
    parser.add_argument(
        "--include-stubs",
        action="store_true",
        help="Also copy sessions with no provider. Lens currently hides these, so this is usually not useful.",
    )
    parser.add_argument(
        "--no-active-profile",
        action="store_true",
        help="Do not migrate state.json to a usable source active profile when the target active profile has no provider.",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Actually copy files. Without this flag the script only prints a dry run.",
    )
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    target_home = resolve_path(args.target) if args.target else default_target_home().resolve()

    if args.source:
        sources = [data_home_from_arg(resolve_path(value)) for value in args.source]
    else:
        sources = default_source_homes(target_home)

    deduped_sources: list[Path] = []
    seen: set[Path] = set()
    for source in sources:
        source = source.resolve()
        if source == target_home or source in seen:
            continue
        seen.add(source)
        deduped_sources.append(source)

    stats = Stats()
    before_count = count_listable_sessions(target_home)
    sessions: list[SourceSession] = []
    for source_home in deduped_sources:
        sessions.extend(discover_sessions(source_home, args.include_stubs, stats))

    for session in sessions:
        copy_session(session, target_home, args.apply, stats)
        copy_sidecars(session, target_home, args.apply, stats)
        copy_profile(session, target_home, args.apply, stats)

    if not args.no_active_profile:
        migrate_active_profile(target_home, deduped_sources, args.apply, stats)

    print_summary(target_home, deduped_sources, stats, before_count, args.apply)
    return 1 if stats.errors else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
