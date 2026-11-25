"""Build the stuck-lane test fixture from a real capture (read-only sources).

Inputs, both captured against a live Gateway without sending anything:
- a REST history page: GET /api/v1/agent-sessions/<session>/history
  ?direction=before&limit=80&agentId=<agent>&expectedSessionId=<session>
- the lane reader's stuck tail: ObserveReader(...).tail() after its observe
  stream looped on 1013 backpressure closes (only user rows, live False).

Every message text is redacted (length and kind kept); record ids, kinds,
order, tool-call ids and statuses are kept. The page is projected with the
plugin's own `project_history`, so the fixture is exactly what
`session_transcript` hands the lane.

usage: python -I stuck_lane_fixture.py <page.json> <tail.json> <out.json> <plugin-root> <src-python>
"""
from __future__ import annotations

import json
import sys

_REDACT = {"text", "content", "input", "title", "summary"}


def _redacted(value, label: str):
    if isinstance(value, str):
        return f"[{label}: {len(value)} chars]"
    return f"[{label}]"


def _redact_document(document: dict, counter: list[int]) -> None:
    data = document.get("data")
    if not isinstance(data, dict):
        return
    for key in list(data):
        if key in _REDACT and data[key] is not None:
            counter[0] += 1
            data[key] = _redacted(data[key], f"{document.get('kind')} {key} #{counter[0]}")


def main(page_path: str, tail_path: str, out_path: str, *paths: str) -> None:
    sys.path[:0] = list(paths)
    from lens_nexus_plugin.gateway_recording import project_history

    page = json.load(open(page_path, encoding="utf-8"))
    counter = [0]
    for entry in page["records"]:
        record = entry.get("record") or {}
        event = (record.get("payload") or {}).get("event") or entry.get("hook") or {}
        if isinstance(event.get("document"), dict):
            _redact_document(event["document"], counter)
    projected = project_history(page, page["binding"])
    tail = json.load(open(tail_path, encoding="utf-8"))
    for index, row in enumerate(tail):
        if isinstance(row.get("text"), str):
            row["text"] = _redacted(row["text"], f"live {row.get('role')} #{index}")
    fixture = {
        "binding": page["binding"],
        "transcript": {**projected, "recording_warning": None},
        "stuckTail": {"events": tail, "live": False, "turnActive": True},
    }
    with open(out_path, "w", encoding="utf-8") as handle:
        json.dump(fixture, handle, ensure_ascii=False, indent=1)
        handle.write("\n")


if __name__ == "__main__":
    main(*sys.argv[1:])
