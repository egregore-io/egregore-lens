#!/usr/bin/env python3
"""Compare Lens's separate PACTBIN1 and PACTBIN2 projection adapters."""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_FIXTURE = (
    ROOT / "src/testing/fixtures/pact/lenskeeper-pactbin2-projection.json"
)
DEFAULT_SOURCE_PYTHON = ROOT / ".venv/bin/python"
DEFAULT_CANDIDATE_PYTHON = Path(
    "/home/developer/.config/superpowers/worktrees/pactree-py/"
    "v01-read-handle-compat/.venv/bin/python"
)

PROBE = r'''
import hashlib
import json
import os
import shutil
import sys
from pathlib import Path

root = Path(sys.argv[1])
pact = Path(sys.argv[2])
mode = sys.argv[3]
sys.path.insert(0, str(root / "plugins/lens.nexus"))

import pactree
import pactree.components
import pactree.context.base

if mode == "pactbin2":
    from lens_nexus import pactbin2_projection as adapter
else:
    from lens_nexus.artifacts import session_artifact_groups
    from lens_nexus.session_projection import _pact_rows

runtime = root / "internal/testing/runtime" / f"projection-gate-{os.getpid()}-{mode}"
session_root = runtime / "sessions"
session_pact = session_root / "fixture" / "pact" / "session.pact"
session_pact.parent.mkdir(parents=True, exist_ok=True)
session_pact.symlink_to(pact.resolve())

try:
    if mode == "pactbin1":
        # The frozen v1 file is the semantic oracle. Read it once through the
        # legacy full-tree projection rather than turning the comparison gate
        # into a benchmark of v1's known O(tree) cursor reopen behavior.
        events = _pact_rows(pactree, pact)
        transcript_total = len(events)
        pages = 1
        fallbacks = [False]
        artifacts = session_artifact_groups(
            pactree, session_root, "fixture", limit=1000
        )
    else:
        events = []
        pages = 0
        anchor = None
        fallbacks = []
        while True:
            page = adapter.session_transcript_page(
                pactree,
                session_root,
                "fixture",
                anchor_row_id=anchor,
                direction="after",
                limit=500,
            )
            pages += 1
            events.extend(page["events"])
            fallbacks.append(bool(page.get("fallback_used")))
            if not page.get("has_after"):
                transcript_total = page["total"]
                break
            cursor = (page.get("cursors") or {}).get("after") or {}
            next_anchor = cursor.get("row_id")
            if not isinstance(next_anchor, str) or next_anchor == anchor:
                raise RuntimeError("projection cursor did not advance")
            anchor = next_anchor

        artifacts = adapter.session_artifact_groups_paged(
            pactree, session_root, "fixture", limit=1000
        )
    event_bytes = json.dumps(
        events, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")
    artifact_bytes = json.dumps(
        artifacts.get("groups") or [],
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    print(json.dumps({
        "mode": mode,
        "transcript_total": transcript_total,
        "events": len(events),
        "text_events": sum(event.get("role") != "tool" for event in events),
        "tool_events": sum(event.get("role") == "tool" for event in events),
        "event_sha256": hashlib.sha256(event_bytes).hexdigest(),
        "pages": pages,
        "fallback_used": any(fallbacks),
        "artifacts": int(artifacts.get("total") or 0),
        "artifact_sha256": hashlib.sha256(artifact_bytes).hexdigest(),
    }, ensure_ascii=False))
finally:
    shutil.rmtree(runtime, ignore_errors=True)
'''


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pact", type=Path, required=True)
    parser.add_argument("--source-python", type=Path, default=DEFAULT_SOURCE_PYTHON)
    parser.add_argument(
        "--candidate-python", type=Path, default=DEFAULT_CANDIDATE_PYTHON
    )
    parser.add_argument("--fixture", type=Path, default=DEFAULT_FIXTURE)
    parser.add_argument("--timeout", type=float, default=60.0)
    return parser.parse_args()


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run_probe(
    python: Path, pact: Path, mode: str, timeout: float
) -> dict[str, Any]:
    started = time.perf_counter()
    try:
        result = subprocess.run(
            [str(python), "-c", PROBE, str(ROOT), str(pact), mode],
            check=False,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as error:
        return {"ok": False, "error": f"timeout after {error.timeout}s"}
    elapsed_ms = round((time.perf_counter() - started) * 1000, 3)
    if result.returncode != 0:
        return {
            "ok": False,
            "elapsed_ms": elapsed_ms,
            "error": (result.stderr or result.stdout).strip(),
        }
    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        return {
            "ok": False,
            "elapsed_ms": elapsed_ms,
            "error": f"invalid probe JSON: {error}",
        }
    return {"ok": True, "elapsed_ms": elapsed_ms, "payload": payload}


def main() -> int:
    args = parse_args()
    fixture = json.loads(args.fixture.read_text(encoding="utf-8"))
    source = ROOT / fixture["source"]
    source_probe = run_probe(
        args.source_python, source, "pactbin1", args.timeout
    )
    candidate_probe = run_probe(
        args.candidate_python, args.pact, "pactbin2", args.timeout
    )
    checks: list[dict[str, Any]] = []

    def check(name: str, actual: Any, expected: Any) -> None:
        checks.append(
            {"name": name, "pass": actual == expected, "actual": actual, "expected": expected}
        )

    check("source SHA-256", sha256(source), fixture["source_sha256"])
    check("candidate SHA-256", sha256(args.pact), fixture["candidate_sha256"])
    check("candidate bytes", args.pact.stat().st_size, fixture["candidate_bytes"])
    check("source adapter probe", source_probe.get("ok"), True)
    check("candidate adapter probe", candidate_probe.get("ok"), True)
    if source_probe.get("ok") and candidate_probe.get("ok"):
        source_payload = source_probe["payload"]
        candidate_payload = candidate_probe["payload"]
        for field in (
            "transcript_total",
            "events",
            "text_events",
            "tool_events",
            "event_sha256",
            "artifacts",
            "artifact_sha256",
        ):
            check(
                f"adapter parity: {field}",
                candidate_payload.get(field),
                source_payload.get(field),
            )
        check(
            "transcript row contract",
            candidate_payload.get("transcript_total"),
            fixture["transcript_rows"],
        )
        check(
            "text event contract",
            candidate_payload.get("text_events"),
            fixture["text_events"],
        )
        check(
            "tool event contract",
            candidate_payload.get("tool_events"),
            fixture["tool_events"],
        )
        check(
            "artifact contract",
            candidate_payload.get("artifacts"),
            fixture["artifacts"],
        )
        check("source avoids fallback", source_payload.get("fallback_used"), False)
        check(
            "candidate avoids fallback",
            candidate_payload.get("fallback_used"),
            False,
        )

    failures = [item for item in checks if not item["pass"]]
    report = {
        "schema": "lens.pactbin2-projection-gate.v1",
        "source": str(source),
        "candidate": str(args.pact),
        "source_probe": source_probe,
        "candidate_probe": candidate_probe,
        "checks": checks,
        "pass": not failures,
        "failure_count": len(failures),
    }
    print(json.dumps(report, indent=2))
    return 0 if report["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
