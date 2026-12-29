"""Deterministic file-level pytest sharding and JSON report plugin for CI gating.

Stdlib-only. Loaded by scripts/test-python inside the isolated test sandbox.
Acts as a no-op unless --ci-shard-total or --ci-json-report is supplied.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest


def pytest_addoption(parser: Any) -> None:
    group = parser.getgroup("ci-shard")
    group.addoption(
        "--ci-shard-index",
        action="store",
        type=int,
        default=1,
        help="1-based shard index when --ci-shard-total > 1.",
    )
    group.addoption(
        "--ci-shard-total",
        action="store",
        type=int,
        default=1,
        help="Total number of shards for deterministic file-level splitting.",
    )
    group.addoption(
        "--ci-json-report",
        action="store",
        type=str,
        default="",
        help="Path to write structured JSON test outcomes for baseline gating.",
    )


def _missing_import(report: Any) -> str | None:
    """Match the terminal exception, never an arbitrary traceback or captured log."""
    failure = report.longrepr
    message = getattr(getattr(failure, "reprcrash", None), "message", "")
    if not message and report.when == "collect":
        # pytest wraps an import failure during collection in a CollectError.
        # Use only its final exception line, excluding captured output.
        last = str(failure).rstrip().split("\n")[-1]
        message = last[1:].strip() if last.startswith("E ") else ""
    if message == "lens.appspace.EgregoreUnavailableError: Egregore Chat runtime is not included in this Lens build.":
        chain = getattr(failure, "chain", ())
        if len(chain) < 2:
            return None
        message = getattr(chain[-2][1], "message", "")
    if message == "ImportError: cannot import name 'appspace' from 'egregore' (unknown location)":
        return "egregore"
    if message == ("lens.runtime.tests._isolation.RealRootGuardError: cannot locate "
                   "the egregore package to find its bundled models.dev snapshot"):
        return "egregore"
    if message == "RuntimeError: PACT recording stopped: ModuleNotFoundError: No module named 'pactree'":
        return "pactree"
    if re.fullmatch(r"ImportError: import error in [\w.]+: No module named 'egregore\.core'", message):
        return "egregore"
    match = re.fullmatch(r"ModuleNotFoundError: No module named '(pactree|egregore(?:\.core|\.providers)?)'", message)
    return match[1].split(".")[0] if match else None


class _CiReportRecorder:
    def __init__(self, report_path: str, shard_index: int, shard_total: int) -> None:
        self.report_path = report_path
        self.shard_index = shard_index
        self.shard_total = shard_total
        self.passed: set[str] = set()
        self.failed: set[str] = set()
        self.skipped: set[str] = set()
        self.collection_errors: set[str] = set()
        self.internal_errors: list[str] = []
        self.collected_total: int = 0
        self.missing_imports: dict[str, str | None] = {}

    def _record_failure(self, node: str, report: Any) -> None:
        # An additional setup/teardown error must never be hidden by an import.
        missing = _missing_import(report)
        if self.missing_imports.setdefault(node, missing) != missing:
            self.missing_imports[node] = None

    @pytest.hookimpl(trylast=True)
    def pytest_collection_modifyitems(self, config: Any, items: list[Any]) -> None:
        if self.shard_total > 1:
            if self.shard_index < 1 or self.shard_index > self.shard_total:
                raise ValueError(
                    f"--ci-shard-index must be within 1..{self.shard_total}, got {self.shard_index}"
                )
            files = sorted({item.nodeid.split("::", 1)[0] for item in items})
            owned_files = {
                path
                for idx, path in enumerate(files)
                if (idx % self.shard_total) == (self.shard_index - 1)
            }
            selected = [item for item in items if item.nodeid.split("::", 1)[0] in owned_files]
            deselected = [item for item in items if item.nodeid.split("::", 1)[0] not in owned_files]
            items[:] = selected
            if deselected:
                config.hook.pytest_deselected(items=deselected)
        self.collected_total = len(items)

    def pytest_collectreport(self, report: Any) -> None:
        if report.failed:
            node = str(getattr(report, "nodeid", "") or "<root>")
            self.collection_errors.add(f"collect::{node}")
            self._record_failure(f"collect::{node}", report)

    def pytest_runtest_logreport(self, report: Any) -> None:
        node = str(report.nodeid)
        if report.failed:
            self._record_failure(node, report)
            self.failed.add(node)
            self.passed.discard(node)
            self.skipped.discard(node)
        elif report.skipped and node not in self.failed:
            if report.when in ("setup", "call"):
                self.skipped.add(node)
        elif report.passed and report.when == "call" and node not in self.failed:
            self.passed.add(node)

    def pytest_internalerror(self, excrepr: Any) -> None:
        self.internal_errors.append(str(excrepr)[:500])

    def pytest_sessionfinish(self, session: Any, exitstatus: int) -> None:
        if not self.report_path:
            return
        # Collection precedes file selection. Another shard might never
        # see the same error, so report every failure observed here.
        payload = {
            "suite": "pytest",
            "shardIndex": self.shard_index,
            "shardTotal": self.shard_total,
            "collected": self.collected_total,
            "passed": sorted(self.passed),
            "skipped": sorted(self.skipped),
            "failed": sorted(self.failed),
            "collectionErrors": sorted(self.collection_errors),
            "missingImports": {k: v for k, v in self.missing_imports.items() if v},
            "internalErrors": self.internal_errors,
            "exitStatus": int(exitstatus),
        }
        out = Path(self.report_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def pytest_configure(config: Any) -> None:
    shard_total = int(config.getoption("--ci-shard-total"))
    shard_index = int(config.getoption("--ci-shard-index"))
    report_path = str(config.getoption("--ci-json-report") or "").strip()
    if shard_total < 1:
        raise pytest.UsageError(f"--ci-shard-total must be >= 1, got {shard_total}")
    if shard_index < 1 or shard_index > shard_total:
        raise pytest.UsageError(
            f"--ci-shard-index must be within 1..{shard_total}, got {shard_index}"
        )
    if shard_total > 1 or report_path:
        config.pluginmanager.register(
            _CiReportRecorder(report_path, shard_index, shard_total),
            name="lens_pytest_ci_shard_recorder",
        )
