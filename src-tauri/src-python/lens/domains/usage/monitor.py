"""Durable subscription quota observations and reader admission."""

from __future__ import annotations

import hashlib
import json
import math
import os
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from lens.schemas.usage import QuotaReading, UsageAccount, UsageDashboard, UsageThresholds

from .codex import read_codex
from .readers import UsageUnavailable, capture_command, read_subscription

PROVIDERS = ("claude", "codex", "agy", "opencode-go", "glm")
MIN_INTERVAL = 300
WEEK = 7 * 86400


def _native_scope(provider):
    """Identify a native source for sharing observations without reading its login."""
    if provider == "codex":
        root = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    elif provider in ("glm", "opencode-go"):
        root = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "opencode"
    else:
        return None  # Claude and agy only read passive captures in this Lens home.
    return hashlib.sha256(os.fsencode(root.resolve())).hexdigest()


def read_profile(provider, slot):
    return read_codex() if provider == "codex" else read_subscription(provider, slot=slot)


def weekly_window(reading, now):
    return min((w for w in reading.windows if w.weekly and w.percent_left is not None
                and (w.resets_at is None or w.resets_at > now)),
               key=lambda w: w.percent_left, default=None)


class UsageMonitor:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with self.transaction() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS profiles (
                provider TEXT, slot INTEGER, enabled INTEGER DEFAULT 1, retired INTEGER DEFAULT 0,
                next_at INTEGER DEFAULT 0, revision INTEGER DEFAULT 0, stale INTEGER DEFAULT 0,
                reading TEXT DEFAULT '{}', history TEXT DEFAULT '[]',
                PRIMARY KEY(provider,slot))""")
            db.execute("""CREATE TABLE IF NOT EXISTS settings (
                id INTEGER PRIMARY KEY, warn INTEGER, alert INTEGER)""")
            db.execute("INSERT OR IGNORE INTO settings VALUES (1,40,15)")
            db.executemany("INSERT OR IGNORE INTO profiles(provider,slot) VALUES (?,1)",
                           [(p,) for p in PROVIDERS])

            db.execute("""CREATE TABLE IF NOT EXISTS marks (
                provider TEXT, slot INTEGER, reset_at INTEGER, level INTEGER,
                event_id TEXT, message TEXT, retry_at INTEGER,
                PRIMARY KEY(provider,slot))""")

    @contextmanager
    def transaction(self, *, outbound=False):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            if outbound:
                # Independent Lens homes must take the same gate even for copied logins.
                root = Path.home() / ".local/state/egregore-lens/subscription-quota"
                root.mkdir(parents=True, exist_ok=True, mode=0o700)
                db.execute("ATTACH DATABASE ? AS shared", (str(root / "admission.sqlite3"),))
            with db:
                db.execute("BEGIN IMMEDIATE")
                if outbound:
                    db.execute("""CREATE TABLE IF NOT EXISTS shared.admission (
                        provider TEXT PRIMARY KEY, next_at INTEGER NOT NULL, attempt INTEGER NOT NULL,
                        scope TEXT, reading TEXT, stale INTEGER NOT NULL DEFAULT 0)""")
                yield db
        finally:
            db.close()

    def due(self, now):
        with self.transaction() as db:
            return [tuple(row) for row in db.execute(
                "SELECT provider,slot FROM profiles WHERE enabled AND NOT retired AND next_at<=?", (now,))]

    def poll(self, provider, slot, reader=read_profile, now=None):
        live_clock = now is None
        scope = _native_scope(provider)
        outbound = scope is not None
        profile = (provider, slot)
        with self.transaction(outbound=outbound) as db:
            now = time.time() if live_clock else now
            current = db.execute("""SELECT * FROM profiles WHERE provider=? AND slot=?
                AND enabled AND NOT retired AND next_at<=?""", (*profile, now)).fetchone()
            if not current:
                return False
            next_at = math.ceil(now + MIN_INTERVAL)
            if outbound:
                gate = db.execute("SELECT * FROM shared.admission WHERE provider=?", (provider,)).fetchone()
                if gate and gate["next_at"] > now:
                    db.execute("UPDATE profiles SET next_at=? WHERE provider=? AND slot=?",
                               (gate["next_at"], *profile))
                    if gate["scope"] == scope and gate["reading"]:
                        self._record(db, current, QuotaReading.model_validate_json(gate["reading"]),
                                     now, gate["stale"])
                    elif gate["stale"]:
                        db.execute("UPDATE profiles SET stale=1 WHERE provider=? AND slot=?", profile)
                    return False
                attempt = db.execute("""INSERT INTO shared.admission(provider,next_at,attempt)
                    VALUES (?,?,1) ON CONFLICT(provider) DO UPDATE SET next_at=excluded.next_at,
                    attempt=attempt+1 RETURNING attempt""", (provider, next_at)).fetchone()[0]
            db.execute("UPDATE profiles SET next_at=?,revision=revision+1 WHERE provider=? AND slot=?",
                       (next_at, *profile))
            revision = current["revision"] + 1
        try:
            reading = QuotaReading.model_validate(reader(provider, slot))
        except Exception as exc:
            delay = exc.retry_after if isinstance(exc, UsageUnavailable) else None
            if delay:
                received = time.time() if live_clock else now
                next_at = max(next_at, math.ceil(received + min(delay, 2**45)))
            with self.transaction(outbound=outbound) as db:
                # Backoff is a vendor fact even if the local profile changed mid-read.
                if outbound:
                    db.execute("""UPDATE shared.admission SET next_at=max(next_at,?),
                        stale=CASE WHEN attempt=? THEN 1 ELSE stale END WHERE provider=?""",
                               (next_at, attempt, provider))
                db.execute("""UPDATE profiles SET next_at=max(next_at,?),
                    stale=CASE WHEN revision=? THEN 1 ELSE stale END WHERE provider=? AND slot=?""",
                           (next_at, revision, *profile))
            return False
        with self.transaction(outbound=outbound) as db:
            if outbound:
                saved = db.execute("""UPDATE shared.admission SET scope=?,reading=?,stale=0
                    WHERE provider=? AND attempt=?""", (scope, reading.model_dump_json(), provider, attempt))
                if not saved.rowcount:
                    return False
            current = db.execute("SELECT * FROM profiles WHERE provider=? AND slot=? AND revision=?",
                                 (*profile, revision)).fetchone()
            if not current:
                return False
            self._record(db, current, reading, now, stale=False)
        return True

    @staticmethod
    def _record(db, current, reading, now, stale):
        if reading.auth_state != "ok":
            reading.observed_at = QuotaReading.model_validate_json(current["reading"]).observed_at
        hist = [p for p in json.loads(current["history"]) if p["at"] >= now - WEEK]
        weekly = weekly_window(reading, now)
        if reading.auth_state == "ok" and weekly and reading.observed_at and reading.observed_at >= now-WEEK:
            if not hist or reading.observed_at > hist[-1]["at"]:
                if hist and hist[-1]["at"] // 3600 == reading.observed_at // 3600:
                    hist.pop()
                hist.append({"at": reading.observed_at, "percent_left": weekly.percent_left})
        db.execute("""UPDATE profiles SET stale=?,reading=?,history=? WHERE provider=? AND slot=?""",
                   (stale, reading.model_dump_json(), json.dumps(hist[-(7 * 24 + 1):]),
                    current["provider"], current["slot"]))

    def snapshot(self):
        with self.transaction() as db:
            rows = db.execute("SELECT * FROM profiles WHERE NOT retired ORDER BY rowid").fetchall()
            settings = db.execute("SELECT warn,alert FROM settings").fetchone()
        accounts = [UsageAccount(**json.loads(row["reading"]), provider=row["provider"], slot=row["slot"],
                    enabled=bool(row["enabled"]), stale=bool(row["stale"]), next_check_at=row["next_at"] or None,
                    history=json.loads(row["history"]),
                    capture_command=(capture_command(row["provider"], slot=row["slot"])
                                     if row["provider"] in ("claude", "agy") else None)) for row in rows]
        return UsageDashboard(accounts=accounts, **dict(settings))

    def set_enabled(self, provider, slot, enabled):
        with self.transaction() as db:
            if not db.execute("""UPDATE profiles SET enabled=?, revision=revision+1
                WHERE provider=? AND slot=? AND NOT retired""", (enabled, provider, slot)).rowcount:
                raise ValueError("Unknown usage profile.")

    def set_thresholds(self, warn, alert):
        UsageThresholds(warn=warn, alert=alert)
        with self.transaction() as db:
            db.execute("UPDATE settings SET warn=?,alert=?", (warn, alert))

    def add_profile(self, provider):
        if provider not in ("claude", "agy"):
            raise ValueError("Only native capture profiles can be added.")
        with self.transaction() as db:
            slot = db.execute("SELECT max(slot)+1 FROM profiles WHERE provider=?", (provider,)).fetchone()[0]
            db.execute("INSERT INTO profiles(provider,slot) VALUES (?,?)", (provider, slot))
        return slot

    def remove_profile(self, provider, slot):
        if slot <= 1 or provider not in ("claude", "agy"):
            raise ValueError("Only additional capture profiles can be removed.")
        with self.transaction() as db:
            db.execute("""UPDATE profiles SET retired=1,enabled=0,reading='{}',history='[]',revision=revision+1
                       WHERE provider=? AND slot=?""", (provider, slot))

    def claim_alerts(self, now):
        """One durable Nexus event per weekly threshold and reset period."""
        events = []
        names = {"claude": "Claude", "codex": "Codex", "agy": "agy", "glm": "GLM",
                 "opencode-go": "OpenCode Go"}
        with self.transaction() as db:
            warn, alert = db.execute("SELECT warn,alert FROM settings").fetchone()
            for row in db.execute("SELECT * FROM profiles WHERE enabled AND NOT retired AND NOT stale"):
                reading = QuotaReading.model_validate_json(row["reading"])
                if reading.auth_state != "ok":
                    continue
                window = weekly_window(reading, now)
                if not window or not reading.observed_at:
                    continue
                if window.resets_at is None and now - reading.observed_at > MIN_INTERVAL:
                    continue
                profile = (row["provider"], row["slot"])
                mark = db.execute("SELECT * FROM marks WHERE provider=? AND slot=?", profile).fetchone()
                left, reset = window.percent_left, window.resets_at
                level = 2 if left < alert else 1 if left < warn else 0
                if mark and mark["reset_at"] == reset:
                    if reset is None and level == 0:
                        db.execute("DELETE FROM marks WHERE provider=? AND slot=?", profile)
                    if level < mark["level"]:
                        db.execute("UPDATE marks SET event_id=NULL WHERE provider=? AND slot=?", profile)
                    if level <= mark["level"]:
                        if level == mark["level"] and mark["event_id"] and mark["retry_at"] <= now:
                            events.append(dict(provider=profile[0], event_id=mark["event_id"], message=mark["message"]))
                            db.execute("UPDATE marks SET retry_at=? WHERE event_id=?",
                                       (now+MIN_INTERVAL, mark["event_id"]))
                        continue
                if not level:
                    continue
                label = names[profile[0]]
                if profile[1] > 1:
                    label += f" profile {profile[1]}"
                countdown = "reset time unavailable"
                if reset is not None:
                    hours = math.floor((reset-now)/3600 + 0.5)
                    countdown = f"{hours} hour{'s' if hours != 1 else ''} to reset"
                message = f"{label}: {math.floor(left+0.5)}% weekly left, {countdown}"
                event_id = str(uuid.uuid4())
                db.execute("INSERT OR REPLACE INTO marks VALUES (?,?,?,?,?,?,?)",
                           (*profile, reset, level, event_id, message, now+MIN_INTERVAL))
                events.append(dict(provider=profile[0], event_id=event_id, message=message))
        return events

    def acknowledge(self, event_id):
        with self.transaction() as db:
            db.execute("UPDATE marks SET event_id=NULL WHERE event_id=?", (event_id,))
