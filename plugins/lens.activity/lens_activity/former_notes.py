"""The pairs of notes the build queue wrote before it knew this plugin.

They stay on the ticket as they are. Here each run becomes one entry again:
its two notes belong together by the run number. The forms are the ones the
manifest names in ``showsNotes``.
"""
from __future__ import annotations

import json
import re
from collections.abc import Iterable
from pathlib import Path
from typing import Any

SOURCE = "lens.ext.build-queue"
KIND = "build"

_RUN = r"run (?P<run>[0-9a-f]{8,64})"
_STARTED = re.compile(rf"Build started: (?P<label>.+) at (?P<commit>\S+) \(routing; {_RUN}\)\.")
_ENDED = re.compile(
    rf"Build finished: (?P<label>.+) \((?P<machine>[^;()]+); (?P<result>[^()]+); exit (?P<exit>-?\d+|unknown); "
    rf"duration (?P<seconds>\d+)s(?:; over 30 min)?; {_RUN}\)\. Log: (?P<log>.+)"
)


def forms() -> list[str]:
    manifest = json.loads((Path(__file__).resolve().parents[1] / "lens-plugin.json").read_text(encoding="utf-8"))
    return [form for surface in manifest["contributes"]["surfaces"] for form in surface.get("showsNotes", ())]


def _state(machine: str, result: str, code: str) -> str:
    """No free place (73) and an outcome nobody confirmed say nothing about the work itself."""
    if code in ("73", "unknown") or not result.startswith(("succeeded", "failed")):
        return "not_run"
    # On this computer 75 is only given before the command starts.
    if machine == "local" and code == "75":
        return "not_run"
    return "passed" if result.startswith("succeeded") else "failed"


def entries_of(notes: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """One entry per ticket and run, from notes that come oldest first."""
    found: dict[tuple[str, str], dict[str, Any]] = {}
    for note in notes:
        body, at = str(note["body"]), int(note["createdAt"])
        read = _STARTED.fullmatch(body) or _ENDED.fullmatch(body)
        if read is None:
            continue
        part, item_id = read.groupdict(), str(note["itemId"])
        entry = found.setdefault((item_id, part["run"]), {
            "id": f"note:{note['id']}", "itemId": item_id, "source": SOURCE, "kind": KIND, "key": part["run"],
            "label": part["label"], "by": note["author"], "byName": note["author"], "state": "running",
            "startedAt": at, "finishedAt": None, "durationS": None, "logPath": None, "commit": None, "revision": 1,
        })
        if "exit" not in part:
            entry["commit"] = part["commit"]
            # Two notes written in the same moment may come in either order.
            entry["startedAt"] = min(entry["startedAt"], at)
            continue
        state = _state(part["machine"], part["result"], part["exit"])
        if entry["finishedAt"] is not None and entry["state"] != "not_run":
            continue
        seconds = int(part["seconds"])
        if entry["commit"] is None:     # its start is not there (any more)
            entry["startedAt"] = at - seconds * 1000
        entry |= {"state": state, "finishedAt": at, "durationS": seconds, "logPath": part["log"], "revision": 2}
        found[item_id, part["run"]] = entry
    return list(found.values())
