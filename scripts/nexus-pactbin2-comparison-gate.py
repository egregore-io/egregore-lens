#!/usr/bin/env python3
"""Read-only PACTBIN2 parity gate against the frozen Maintainer revision 1 fixture."""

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
DEFAULT_FIXTURE = ROOT / "src/testing/fixtures/pact/lenskeeper-comparison.json"
DEFAULT_BINARY = Path(
    "~/.config/superpowers/worktrees/pactree/"
    "v01-one-spine/target/release/pactree"
).expanduser()
DEFAULT_PYTHON = Path(
    "~/.config/superpowers/worktrees/pactree-py/"
    "v01-read-handle-compat/.venv/bin/python"
).expanduser()
DEFAULT_PACT = Path("/tmp/lenskeeper-pactbin2-splittable.pact")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=DEFAULT_BINARY)
    parser.add_argument("--python", type=Path, default=DEFAULT_PYTHON)
    parser.add_argument("--pact", type=Path, default=DEFAULT_PACT)
    parser.add_argument("--fixture", type=Path, default=DEFAULT_FIXTURE)
    parser.add_argument("--timeout", type=float, default=15.0)
    return parser.parse_args()


def run_json(command: list[str], timeout: float) -> dict[str, Any]:
    started = time.perf_counter()
    try:
        result = subprocess.run(
            command,
            check=False,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as error:
        return {
            "ok": False,
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 3),
            "error": f"timeout after {error.timeout}s",
        }
    elapsed_ms = round((time.perf_counter() - started) * 1000, 3)
    if result.returncode != 0:
        return {
            "ok": False,
            "elapsed_ms": elapsed_ms,
            "returncode": result.returncode,
            "error": (result.stderr or result.stdout).strip(),
        }
    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        return {
            "ok": False,
            "elapsed_ms": elapsed_ms,
            "error": f"non-JSON output: {error}",
            "stdout": result.stdout[:1000],
        }
    return {"ok": True, "elapsed_ms": elapsed_ms, "payload": payload}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def check(
    checks: list[dict[str, Any]],
    name: str,
    actual: Any,
    expected: Any,
) -> None:
    checks.append(
        {
            "name": name,
            "pass": actual == expected,
            "actual": actual,
            "expected": expected,
        }
    )


def python_probe(python: Path, pact: Path, timeout: float) -> dict[str, Any]:
    code = r'''
import json
import sys
from pactree import ContextTree, file as pact_file

path = sys.argv[1]
tree = ContextTree.from_file(path)
selectors = (".tool_call", ".tool_result", ".text_content", ".message_turn")
selected = {selector: tree.select(selector) for selector in selectors}
handle = pact_file.open_handle(path)
stream = handle.stream(limit=20)
handle.close()
print(json.dumps({
    "selector_counts": {key: len(value) for key, value in selected.items()},
    "text_content_chars": sum(
        len(str(getattr(row, "content", "") or ""))
        for row in selected[".text_content"]
    ),
    "nonempty_tool_results": sum(
        bool(getattr(row, "content", None) or getattr(row, "result", None))
        for row in selected[".tool_result"]
    ),
    "stream": {
        "schema": stream.get("schema"),
        "source": stream.get("source"),
        "fallback_used": stream.get("fallback_used"),
        "total_rows": stream.get("position", {}).get("total_rows"),
        "rows": len(stream.get("rows", [])),
    },
}))
'''
    return run_json([str(python), "-c", code, str(pact)], timeout)


def main() -> int:
    args = parse_args()
    fixture = json.loads(args.fixture.read_text(encoding="utf-8"))
    source = ROOT / fixture["source"]
    report: dict[str, Any] = {
        "schema": "lens.pactbin2-comparison-gate.v1",
        "pact": str(args.pact),
        "pact_sha256": sha256(args.pact),
        "fixture": str(args.fixture),
        "operations": {},
        "checks": [],
    }
    checks: list[dict[str, Any]] = report["checks"]
    check(checks, "source fixture SHA-256", sha256(source), fixture["source_sha256"])
    check(checks, "PACT magic", args.pact.read_bytes()[:8], b"PACTBIN2")

    binary = str(args.binary)
    operations = report["operations"]
    operations["validate"] = run_json(
        [binary, "file-validate", str(args.pact)], args.timeout
    )
    operations["view_head"] = run_json(
        [binary, "view", "head", str(args.pact), "--format", "rows"],
        args.timeout,
    )
    for selector in fixture["selector_counts"]:
        operations[f"select:{selector}"] = run_json(
            [
                binary,
                "select",
                str(args.pact),
                selector,
                "--limit",
                "5",
                "--order",
                "newest",
                "--json",
            ],
            args.timeout,
        )
    operations["python_read_handle"] = python_probe(
        args.python, args.pact, args.timeout
    )

    validate = operations["validate"]
    check(checks, "full validation command", validate["ok"], True)
    if validate["ok"]:
        check(checks, "full validation result", validate["payload"].get("ok"), True)
        manifest = validate["payload"].get("manifest", {})
        check(checks, "revision", manifest.get("commit_count"), fixture["revision"] + 1)
        check(
            checks,
            "component count",
            manifest.get("component_count"),
            fixture["component_count"],
        )

    view = operations["view_head"]
    check(checks, "bounded head stream command", view["ok"], True)
    if view["ok"]:
        payload = view["payload"]
        check(checks, "head stream schema", payload.get("schema"), "pact.stream.v1")
        check(checks, "head stream indexed", payload.get("fallback_used"), False)
        check(
            checks,
            "playback row parity",
            payload.get("position", {}).get("total_rows"),
            fixture["playback_rows"],
        )

    for selector in fixture["selector_counts"]:
        operation = operations[f"select:{selector}"]
        check(checks, f"indexed selector {selector}", operation["ok"], True)
        if operation["ok"]:
            check(
                checks,
                f"indexed selector {selector} has hits",
                bool(operation["payload"].get("hits")),
                True,
            )
            check(
                checks,
                f"indexed selector {selector} avoids fallback",
                operation["payload"].get("fallback_used"),
                False,
            )

    probe = operations["python_read_handle"]
    check(checks, "Python read-handle probe", probe["ok"], True)
    if probe["ok"]:
        payload = probe["payload"]
        check(
            checks,
            "Python selector parity",
            payload.get("selector_counts"),
            fixture["selector_counts"],
        )
        check(
            checks,
            "text-content parity",
            payload.get("text_content_chars"),
            fixture["text_content_chars"],
        )
        check(
            checks,
            "tool-result content parity",
            payload.get("nonempty_tool_results"),
            fixture["nonempty_tool_results"],
        )
        check(
            checks,
            "Python stream row parity",
            payload.get("stream", {}).get("total_rows"),
            fixture["playback_rows"],
        )
        check(
            checks,
            "Python stream avoids fallback",
            payload.get("stream", {}).get("fallback_used"),
            False,
        )

    failures = [item for item in checks if not item["pass"]]
    report["pass"] = not failures
    report["failure_count"] = len(failures)
    print(json.dumps(report, indent=2, default=lambda value: value.decode("ascii")))
    return 0 if report["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
