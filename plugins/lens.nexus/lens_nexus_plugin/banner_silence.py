"""T-1758: the Lens-wide banner silence record, kept by the Nexus plugin backend.

Every Lens client of this host (desktop windows and the phone, which reaches
this backend through the mobile peer) reads and writes this one record, so a
silenced status banner stays silenced on every device.

One entry per banner kind: ``{"silence": {...} | None, "updatedAt": ms}``.
``silence: None`` is a tombstone (Unsilence), kept so an older silence from a
client that was offline cannot come back. On a conflict the most recent
``updatedAt`` wins, per kind. The file is small JSON written atomically under
the plugin's storage dir.
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
from pathlib import Path
from typing import Any

KINDS = ("recording-paused", "history-outage", "live-queue")
MODES = ("until-change", "hour", "today")
FILE_NAME = "banner-silence.json"

_lock = threading.Lock()


def _valid_silence(value: Any) -> dict | None:
    if not isinstance(value, dict):
        return None
    mode, signature = value.get("mode"), value.get("signature")
    until, at = value.get("until"), value.get("silencedAt", 0)
    if mode not in MODES or not isinstance(signature, str) or len(signature) > 1024:
        return None
    if until is not None and (type(until) is not int or until < 0):
        return None
    if mode != "until-change" and until is None:
        return None
    if type(at) is not int or at < 0:
        at = 0
    return {"mode": mode, "signature": signature, "until": None if mode == "until-change" else until,
            "silencedAt": at}


def normalize(record: Any) -> dict[str, dict]:
    """Keep only well-formed entries of known kinds."""
    out: dict[str, dict] = {}
    if not isinstance(record, dict):
        return out
    for kind in KINDS:
        entry = record.get(kind)
        if not isinstance(entry, dict):
            continue
        updated = entry.get("updatedAt")
        if type(updated) is not int or updated < 0:
            continue
        raw = entry.get("silence")
        silence = _valid_silence(raw)
        if raw is not None and silence is None:
            continue
        out[kind] = {"silence": silence, "updatedAt": updated}
    return out


def merge(current: dict[str, dict], incoming: dict[str, dict]) -> dict[str, dict]:
    """Per kind, the entry with the newer ``updatedAt`` wins (ties keep current)."""
    merged = dict(current)
    for kind, entry in incoming.items():
        held = merged.get(kind)
        if held is None or entry["updatedAt"] > held["updatedAt"]:
            merged[kind] = entry
    return merged


class BannerSilenceStore:
    def __init__(self, directory: Path):
        self.path = Path(directory) / FILE_NAME

    def read(self) -> dict[str, dict]:
        # Never follow a planted link out of the plugin's storage dir.
        if self.path.is_symlink():
            return {}
        try:
            return normalize(json.loads(self.path.read_text(encoding="utf-8")))
        except (OSError, ValueError):
            return {}

    def write(self, incoming: Any) -> dict[str, dict]:
        """Merge ``incoming`` into the record and return the merged record."""
        with _lock:
            merged = merge(self.read(), normalize(incoming))
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(prefix=".banner-silence.", dir=self.path.parent)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    json.dump(merged, handle, separators=(",", ":"), sort_keys=True)
                os.replace(tmp, self.path)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
            return merged
