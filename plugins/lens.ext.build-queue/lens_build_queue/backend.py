"""Read-only projection of bq's atomic host route and outcome records.

The caller supplies only a ticket ref. Never forward command lines, log text,
credentials, absolute paths, or raw receipts to the renderer.
"""
import asyncio
import hashlib
import json
import os
from pathlib import Path
import re
import stat
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class Query(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    ticket: str = Field(pattern=r"^T-[1-9][0-9]{0,15}$")


class Run(BaseModel):
    id: str
    label: str
    backend: str
    status: Literal["queued", "running", "passed", "failed", "cancelled", "unknown"]
    pin: str | None
    seconds: int | None
    passed: int | None
    failed: int | None


class Runs(BaseModel):
    runs: list[Run]
    truncated: bool = False


_ID = re.compile("[0-9a-f]{32}")
_LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@+#-]{0,47}")
_TICKET_RE = re.compile(r"(?<![A-Za-z0-9_])[Tt]-?(\d{1,6})(?![A-Za-z0-9_])")


def attribute_route_tickets(
    route: dict,
    *,
    active_ticket_resolver=None,
) -> tuple[list[str], str]:
    """Deterministic §10.9 build-queue attribution:
    1. explicit route ``tickets`` / ``--ticket`` (capped at 4),
    2. branch / worktree ticket ID,
    3. actor's active ticket via ``active_ticket_resolver(agent_id, ts_ms)``,
    4. unattributed (``([], "unattributed")``).
    """
    raw_tickets = route.get("tickets")
    if isinstance(raw_tickets, list) and raw_tickets:
        found: list[str] = []
        for entry in raw_tickets:
            for m in _TICKET_RE.finditer(str(entry)):
                ref = f"T-{int(m.group(1))}"
                if ref not in found:
                    found.append(ref)
        if found:
            return found[:4], "commit_or_cli"

    source = route.get("source") if isinstance(route.get("source"), dict) else {}
    branch_text = " ".join(
        str(x or "")
        for x in (
            route.get("branch"),
            route.get("worktree"),
            source.get("branch"),
            source.get("worktree"),
            route.get("label"),
        )
    )
    branch_matches = [f"T-{int(m.group(1))}" for m in _TICKET_RE.finditer(branch_text)]
    if branch_matches:
        return [branch_matches[0]], "branch_name"

    actor = route.get("actor") if isinstance(route.get("actor"), dict) else {}
    agent_id = str(actor.get("name") or route.get("owner") or "").strip()
    if agent_id and callable(active_ticket_resolver):
        created_at = route.get("createdAt")
        ts_ms = int(float(created_at) * 1000) if isinstance(created_at, (int, float)) else 0
        active = active_ticket_resolver(agent_id, ts_ms)
        if isinstance(active, str) and active.strip():
            return [active.strip().upper()], "active_ticket"

    return [], "unattributed"


def latest_chip(root: Path, ticket: str) -> dict | None:
    """Project the latest build run for ``ticket`` as a §10.9 ``linkChip`` payload."""
    result = list_runs(root, ticket)
    if not result.runs:
        return None
    run = result.runs[0]
    verdict = run.status.upper()
    parts = [f"Build {verdict}"]
    if run.passed is not None:
        total = run.passed + (run.failed or 0)
        parts.append(f"{run.passed}/{total}")
    if run.pin:
        parts.append(f"@ {run.pin[:8]}")
    return {
        "linkId": f"bq:{run.id}",
        "kind": "build_run",
        "label": " · ".join(parts),
        "version": run.pin[:8] if run.pin else None,
        "origin": "auto",
        "rule": "commit_or_cli",
        "removable": True,
        "openCommand": f"lens.ext.build-queue:open:{run.id}",
    }


def _record(root: Path, *parts: str) -> dict:
    path = root
    try:
        for part in parts:
            path = path / part
            if path.is_symlink():
                return {}
        if not stat.S_ISREG(path.stat().st_mode):
            return {}
        with path.open("rb") as stream:
            raw = stream.read(256 * 1024 + 1)
        if len(raw) <= 256 * 1024:
            value = json.loads(raw)
            if isinstance(value, dict):
                return value
    except (OSError, ValueError, RecursionError):
        pass
    return {}


def _count(value):
    return value if type(value) is int and 0 <= value <= 1_000_000_000 else None


def _duration(receipt):
    start, end = receipt.get("createdAt"), receipt.get("updatedAt")
    if all(type(x) in (float, int) and 0 < x < 1e11 for x in (start, end)) and end >= start:
        return round(end - start)
    return None


def _project(root: Path, route: dict) -> Run:
    run_id, state = route["runId"], route.get("state")
    label = route.get("label")
    source = route.get("source")
    sha = source.get("sourceSha") if isinstance(source, dict) else None
    backend, status, receipt, totals = "bq", "unknown", {}, {}
    if state in ("COLAB_SEND_ARMED", "COLAB_COMPLETE"):
        backend = "colab"
        # The route only carries jobId on completion. Use bq's deterministic
        # controller identity for an admitted job still in flight.
        actor = route.get("actor")
        request = route.get("colabRequest")
        name = actor.get("name") if isinstance(actor, dict) else None
        req_id = request.get("requestId") if isinstance(request, dict) else None
        job = route.get("jobId")
        if job is None and isinstance(name, str) and isinstance(req_id, str):
            job = hashlib.sha256((name + "\0" + req_id).encode()).hexdigest()[:32]
        if isinstance(job, str) and _ID.fullmatch(job):
            data = _record(root, "colab", "jobs", job, "job.json")
            if data.get("jobId") == job and data.get("owner") == name:
                receipt = data
                stage = data.get("state")
                if isinstance(stage, str):
                    status = {"succeeded": "passed", "failed": "failed", "queued": "queued",
                              "running": "running", "cancelled": "cancelled",
                              "capacity_unavailable": "failed"}.get(stage, "unknown")
                result = data.get("result")
                if isinstance(result, dict) and isinstance(result.get("testTotals"), dict):
                    totals = result["testTotals"]
    elif isinstance(state, str) and state.startswith("CLOUD_"):
        backend = "remote-builder"
        data = _record(root, "buildbox", "runs", run_id, "receipt.json")
        if data.get("attemptId") == run_id:
            receipt = data
            if state == "CLOUD_REQUESTED" and data.get("state") == "RUNNING":
                status = "running"
        if state == "CLOUD_COMPLETE" and type(route.get("exitCode")) is int:
            status = "passed" if route["exitCode"] == 0 else "failed"
    elif state == "REJECTED":
        status = "failed"
    return Run(
        id=run_id,
        label=label if isinstance(label, str) and _LABEL.fullmatch(label) else "Build",
        backend=backend, status=status,
        pin=sha if isinstance(sha, str) and re.fullmatch("[0-9a-f]{40,64}", sha) else None,
        seconds=_duration(receipt), passed=_count(totals.get("passed")), failed=_count(totals.get("failed")),
    )


def list_runs(root: Path, ticket: str, *, active_ticket_resolver=None) -> Runs:
    routes = root / "routes"
    if root.is_symlink() or routes.is_symlink() or not routes.is_dir():
        return Runs(runs=[])
    # Atomic route replacements update the run directory mtime. Limit work
    # and payload independently; never claim the projection is exhaustive.
    candidates = []
    with os.scandir(routes) as entries:
        for entry in entries:
            if _ID.fullmatch(entry.name) and entry.is_dir(follow_symlinks=False):
                try:
                    candidates.append((entry.stat(follow_symlinks=False).st_mtime_ns, entry.name))
                except FileNotFoundError:
                    continue
    rows = []
    for _, run_id in sorted(candidates, reverse=True)[:8192]:
        route = _record(root, "routes", run_id, "route.json")
        if route.get("runId") != run_id:
            continue
        tickets, _rule = attribute_route_tickets(route, active_ticket_resolver=active_ticket_resolver)
        if ticket not in tickets:
            continue
        rows.append(_project(root, route))
        if len(rows) > 80:
            break
    return Runs(runs=rows[:80], truncated=len(rows) > 80 or len(candidates) > 8192)


async def runs(body: Query) -> Runs:
    return await asyncio.to_thread(list_runs, Path.home() / ".local/state/build-queue", body.ticket)


async def chip(body: Query) -> dict:
    item = await asyncio.to_thread(latest_chip, Path.home() / ".local/state/build-queue", body.ticket)
    return {"chip": item}


def register(host) -> None:
    host.command(runs)
    host.command(chip)
