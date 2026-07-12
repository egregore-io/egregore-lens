#!/usr/bin/env python3
"""Live-data gate for bounded Nexus PACT hydration and artifact caching."""

from __future__ import annotations

import argparse
import asyncio
import json
import resource
import sys
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "plugins" / "lens.nexus"))

from lens_nexus.artifact_reader import (  # noqa: E402
    session_artifact_groups_streamed,
    session_transcript_rows_streamed,
)


def _rss_bytes() -> int:
    scale = 1024 if sys.platform.startswith("linux") else 1
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * scale


async def _gate(args: argparse.Namespace) -> dict[str, object]:
    parent_rss_before = _rss_bytes()
    artifact_started = time.perf_counter()
    artifact_task = asyncio.create_task(
        session_artifact_groups_streamed(
            args.sessions_root,
            args.session,
            limit=args.artifact_limit,
        )
    )
    transcript_started = time.perf_counter()
    transcript = await asyncio.wait_for(
        session_transcript_rows_streamed(
            args.sessions_root,
            args.session,
            direction="before",
            limit=args.transcript_limit,
        ),
        timeout=args.max_transcript_seconds,
    )
    transcript_seconds = time.perf_counter() - transcript_started
    artifacts = await asyncio.wait_for(
        artifact_task,
        timeout=max(0.1, args.max_artifact_seconds - transcript_seconds),
    )
    artifact_seconds = time.perf_counter() - artifact_started

    cached_started = time.perf_counter()
    cached_artifacts = await session_artifact_groups_streamed(
        args.sessions_root,
        args.session,
        limit=args.artifact_limit,
    )
    cache_seconds = time.perf_counter() - cached_started
    parent_rss_delta = max(0, _rss_bytes() - parent_rss_before)

    if transcript.get("source") != "indexed_commit_overlay":
        raise AssertionError(f"unexpected transcript source: {transcript.get('source')}")
    if transcript.get("fallback_used") is not False:
        raise AssertionError("bounded transcript fell back to a full-tree reader")
    if not isinstance(transcript.get("events"), list):
        raise AssertionError("transcript page has no event list")
    if args.require_artifacts and int(artifacts.get("total") or 0) == 0:
        raise AssertionError("fixture/session produced no artifacts")
    if artifacts != cached_artifacts:
        raise AssertionError("same-generation artifact cache changed the projection")
    if cache_seconds > args.max_cache_seconds:
        raise AssertionError(
            f"artifact cache hit took {cache_seconds:.3f}s "
            f"(budget {args.max_cache_seconds:.3f}s)"
        )
    if parent_rss_delta > args.max_parent_rss_mb * 1024 * 1024:
        raise AssertionError(
            f"bridge RSS grew {parent_rss_delta} bytes "
            f"(budget {args.max_parent_rss_mb} MiB)"
        )

    groups = [
        (str(group.get("id")), len(group.get("artifacts") or []))
        for group in artifacts.get("groups") or []
        if isinstance(group, dict)
    ]
    return {
        "schema": "lens.nexus.pact-projection-gate.v1",
        "session": args.session,
        "transcript_seconds": round(transcript_seconds, 3),
        "artifact_seconds": round(artifact_seconds, 3),
        "cache_seconds": round(cache_seconds, 4),
        "parent_rss_delta_bytes": parent_rss_delta,
        "transcript_events": len(transcript["events"]),
        "transcript_turns": int(transcript.get("total") or 0),
        "artifact_total": int(artifacts.get("total") or 0),
        "artifact_groups": groups,
        "source": transcript["source"],
        "fallback_used": transcript["fallback_used"],
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--sessions-root", type=Path, required=True)
    parser.add_argument("--session", required=True)
    parser.add_argument("--transcript-limit", type=int, default=80)
    parser.add_argument("--artifact-limit", type=int, default=200)
    parser.add_argument("--max-transcript-seconds", type=float, default=5.0)
    parser.add_argument("--max-artifact-seconds", type=float, default=30.0)
    parser.add_argument("--max-cache-seconds", type=float, default=0.5)
    parser.add_argument("--max-parent-rss-mb", type=int, default=64)
    parser.add_argument("--require-artifacts", action="store_true")
    args = parser.parse_args()
    print(json.dumps(asyncio.run(_gate(args)), sort_keys=True))


if __name__ == "__main__":
    main()
