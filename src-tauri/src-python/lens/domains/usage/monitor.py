"""Durable subscription quota observations and reader admission."""

from __future__ import annotations

import json
import math
import re
import sqlite3
import time
import uuid
from contextlib import contextmanager, nullcontext
from pathlib import Path

from lens.schemas.usage import QuotaReading, UsageAccount, UsageDashboard, UsageThresholds

from . import credential_store
from .codex import read_codex
from .oauth import AuthorizationRejected, fresh_credential
from .vendor_quota import RedemptionRefused, consume_credit, read_quota
from .readers import UsageUnavailable, read_subscription

PROVIDERS = ("claude", "codex", "agy", "opencode-go", "glm")
LEGACY_OUTBOUND = ("codex", "opencode-go", "glm")
MIN_INTERVAL = 300
WEEK = 7 * 86400
NOTICE_STEPS = (50, 25, 10, 5)


def _notice_level(left):
    return sum(left <= step for step in NOTICE_STEPS)


def _gate_root():
    root = Path.home() / ".local/state/egregore-lens/subscription-quota"
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    return root


@contextmanager
def _provider_lock(provider, *, root=None):
    """A process-owned lock; reset spending keeps the machine-wide default."""
    from lens.plugin.data import open_relational_handle

    lock_path = (root if root is not None else _gate_root()) / f"{provider}.lock.sqlite3"
    handle = open_relational_handle(
        owner_plugin="lens.usage",
        slug=f"provider-lock-{provider[:14].lower()}",
        tables=("lock",),
        durability="rebuildable",
        storage_class="transport",
        retention="24h",
        path_override=lock_path,
    )
    db = handle.open(
        mode="rw",
        timeout=0.0,
        isolation_level="",
        journal_mode=None,
    )
    try:
        try:
            db.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError as exc:
            if exc.sqlite_errorcode != sqlite3.SQLITE_BUSY:
                raise
            yield False
        else:
            yield True
    finally:
        db.close()


def _reserve_outbound(db, provider, now, next_at):
    """With the provider lock held, reserve the attempt or return the existing embargo."""
    gate = db.execute("SELECT * FROM shared.poll_deadlines WHERE provider=?", (provider,)).fetchone()
    if gate and gate["in_flight"]:
        # A former lock owner exited without publishing its completion time.
        deadline = max(next_at, gate["next_at"])
        db.execute("UPDATE shared.poll_deadlines SET in_flight=0,next_at=? WHERE provider=?",
                   (deadline, provider))
        return deadline
    if gate and gate["next_at"] > now:
        return gate["next_at"]
    db.execute("INSERT OR REPLACE INTO shared.poll_deadlines VALUES (?,?,1)", (provider, next_at))
    return None


def read_profile(provider, slot):
    # Installed read-only CLI integrations continue to represent the primary
    # slot. Only the explicitly connected Lens credential can authorize a reset.
    if slot == 1 and provider in LEGACY_OUTBOUND:
        return read_codex() if provider == "codex" else read_subscription(provider, slot=slot)
    return QuotaReading()


def weekly_window(reading, now):
    return min((w for w in reading.windows if w.weekly and w.percent_left is not None
                and (w.resets_at is None or w.resets_at > now)),
               key=lambda w: w.percent_left, default=None)


class UsageMonitor:
    def __init__(self, path: Path):
        # Alias paths must not create a second admission budget for one store.
        self.path = path.resolve()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.transaction(outbound=True) as db:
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

            # Window identity survives changing countdowns, rounded reset times
            # and readings above the last notified threshold.
            db.execute("""CREATE TABLE IF NOT EXISTS notice_windows (
                provider TEXT, slot INTEGER, started_at INTEGER NOT NULL, reset_at INTEGER,
                PRIMARY KEY(provider,slot))""")

            columns = {r["name"] for r in db.execute("PRAGMA table_info(profiles)")}
            if "owner" not in columns:
                db.execute("ALTER TABLE profiles ADD COLUMN owner TEXT")
                db.execute("ALTER TABLE profiles ADD COLUMN last_attempt INTEGER DEFAULT 0")
            if "native_allowed" not in columns:
                db.execute("ALTER TABLE profiles ADD COLUMN native_allowed INTEGER DEFAULT 1")
            if "label" not in columns:
                db.execute("ALTER TABLE profiles ADD COLUMN label TEXT")
            db.execute("""CREATE TABLE IF NOT EXISTS reset_requests (
                request_id TEXT PRIMARY KEY, slot INTEGER NOT NULL, owner TEXT NOT NULL, outcome TEXT NOT NULL)""")

            db.execute("""CREATE TABLE IF NOT EXISTS reset_retry_ids (
                retry_id TEXT PRIMARY KEY, request_id TEXT NOT NULL)""")

            version = db.execute("PRAGMA main.user_version").fetchone()[0]
            if version == 0:
                # Earlier builds could import another home's reading or alert. Its
                # origin cannot be established. Preserve local settings and deadlines.
                db.executemany("""UPDATE profiles SET reading='{}',history='[]',stale=0,
                    revision=revision+1 WHERE provider=?""", [(p,) for p in LEGACY_OUTBOUND])
                db.executemany("DELETE FROM marks WHERE provider=?", [(p,) for p in LEGACY_OUTBOUND])
                db.executemany("DELETE FROM notice_windows WHERE provider=?", [(p,) for p in LEGACY_OUTBOUND])
            elif version == 1:
                # An older signed-out row may still own the previous login's alerts and history.
                for row in db.execute("SELECT provider,slot,reading FROM profiles").fetchall():
                    if row["provider"] in LEGACY_OUTBOUND and json.loads(row["reading"]).get("auth_state") == "not_seen":
                        self._retire_login(db, (row["provider"], row["slot"]))
            if version < 3:
                # Keep both acknowledged crossings and the exact pending event.
                # Prior levels used configurable warning/alert cutoffs.
                # A rounded legacy percentage is only an interval. Retained
                # observations/history and the frozen countdown constrain its
                # possible origin; the last retry is not a second crossing.
                for mark in db.execute("SELECT * FROM marks").fetchall():
                    percent = re.search(r"(\d+)% weekly left", mark["message"])
                    profile = (mark["provider"], mark["slot"])
                    saved = db.execute("SELECT reading,history,revision,owner,last_attempt FROM profiles WHERE provider=? AND slot=?", profile).fetchone()
                    reading = QuotaReading.model_validate_json(saved["reading"]) if saved else QuotaReading()
                    attempted = mark["retry_at"] - MIN_INTERVAL
                    started = min(attempted, reading.observed_at) if reading.observed_at is not None else attempted
                    db.execute("INSERT OR IGNORE INTO notice_windows VALUES (?,?,?,?)",
                               (*profile, started, mark["reset_at"]))
                    if percent:
                        rounded = int(percent[1])
                        evidence = json.loads(saved["history"]) if saved else []
                        exact = weekly_window(reading, attempted)
                        if reading.auth_state == "ok" and reading.observed_at is not None and exact is not None:
                            evidence.append({"at": reading.observed_at, "percent_left": exact.percent_left})
                        start = (mark["reset_at"] - WEEK) if mark["reset_at"] is not None else attempted - WEEK
                        points = sorted({(point["at"], point["percent_left"]) for point in evidence
                                         if start <= point["at"] <= attempted})
                        earliest, latest = start, attempted
                        hours = re.search(r", (\d+) hours? to reset$", mark["message"])
                        if hours and mark["reset_at"] is not None:
                            # floor((reset-issued)/3600 + .5) freezes a range
                            # for the original claim, not for later retries.
                            earliest = max(earliest, mark["reset_at"] - (int(hours[1]) + .5) * 3600)
                            latest = min(latest, mark["reset_at"] - (int(hours[1]) - .5) * 3600)
                        possible = []
                        for index, (at, left) in enumerate(points):
                            following = points[index + 1][0] if index + 1 < len(points) else float("inf")
                            if at <= latest and following > earliest and math.floor(left + .5) == rounded:
                                possible.append(_notice_level(left))
                        # One-time ambiguity policy: prefer no duplicate notice.
                        # If feasible origins disagree (or the exact sample was
                        # lost), consider the boundary covered by the existing
                        # UUID. Exact above-boundary origins leave it unconsumed.
                        ambiguous_level = _notice_level(max(0, rounded - .5))
                        level = max(possible) if possible else ambiguous_level
                        # revision 2 increments revision for every poll reservation and
                        # never decreases it. Other changes only add writes.
                        # More writes than retained observations can represent
                        # an original point erased by hourly coalescing. Do not
                        # claim the one surviving recovery proves the origin.
                        baseline = int(bool(saved and saved["owner"]))
                        if profile[1] == 1 and profile[0] in LEGACY_OUTBOUND:
                            baseline += 1  # revision 0 initial primary-row quarantine
                        complete = saved is not None and saved["revision"] <= len({point["at"] for point in evidence}) + baseline
                        if (saved is not None and reading.auth_state == "ok" and reading.observed_at is not None
                                and reading.observed_at <= earliest and saved["last_attempt"] <= earliest):
                            # The latest poll already preceded every possible
                            # issue time; older coalesced points cannot replace
                            # the original notice's known current observation.
                            complete = True
                        if not complete:
                            level = max(level, ambiguous_level)
                        db.execute("UPDATE marks SET level=? WHERE provider=? AND slot=?", (level, *profile))
                        if not level:
                            db.execute("UPDATE marks SET event_id=NULL WHERE provider=? AND slot=?", profile)
                db.execute("PRAGMA main.user_version=3")
            self._migrate_poll_deadlines(db)

    @staticmethod
    def _migrate_poll_deadlines(db):
        if db.execute("PRAGMA shared.user_version").fetchone()[0] >= 1:
            return
        # Before owner sync can reset next_at, carry a locally witnessed
        # dispatch's deadline across this store's slots. A blocked global read
        # had next_at but no last_attempt; it must not consume a new budget.
        # Older rows cannot distinguish a later conservative deadline after
        # their own dispatch, so retain that ambiguity rather than bypass it.
        rows = db.execute("""SELECT provider,max(next_at) FROM profiles
            WHERE last_attempt>0 AND next_at>last_attempt GROUP BY provider""").fetchall()
        for provider, deadline in rows:
            if provider in PROVIDERS:
                db.execute("""INSERT INTO shared.poll_deadlines VALUES (?,?,0)
                    ON CONFLICT(provider) DO UPDATE SET next_at=max(next_at,excluded.next_at)""",
                           (provider, deadline))
        db.execute("PRAGMA shared.user_version=1")

    def _poll_gate_root(self):
        # Observations and credentials are Lens-home-local. A different store
        # must not consume this one's refresh budget while leaving it stale.
        root = self.path.with_name(f".{self.path.name}.poll-admission")
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        return root

    @contextmanager
    def transaction(self, *, outbound=False, removing=False):
        from lens.plugin.data import open_relational_handle

        handle = open_relational_handle(
            owner_plugin="lens.usage",
            slug="monitor",
            tables=("profiles", "snapshots"),
            durability="product",
            storage_class="durable",
            retention="keep",
            path_override=Path(self.path),
        )
        db = handle.open(
            mode="rw",
            timeout=10.0,
            isolation_level="",
            journal_mode=None,
        )
        db.row_factory = sqlite3.Row
        try:
            if removing:
                credential_store.attach_for_removal(db)
            if outbound:
                db.execute("ATTACH DATABASE ? AS shared", (str(self._poll_gate_root() / "admission.sqlite3"),))
            with db:
                db.execute("BEGIN IMMEDIATE")
                if outbound:
                    db.execute("""CREATE TABLE IF NOT EXISTS shared.poll_deadlines (
                        provider TEXT PRIMARY KEY, next_at INTEGER NOT NULL, in_flight INTEGER NOT NULL)""")
                    # Do not import the old machine-global embargo. Existing
                    # local profile deadlines remain conservatively intact.
                yield db
        finally:
            db.close()

    def _sync_owner(self, db, profile):
        owner = credential_store.generation(*profile)
        row = db.execute("""SELECT owner,next_at,
                (native_allowed OR stale OR reading!='{}' OR history!='[]') AS prior_state
                FROM profiles WHERE provider=? AND slot=?""", profile).fetchone()
        if row:
            changed = row["owner"] != owner
            # Older Lens processes may still write status-line captures. Discard
            # ownerless projections and alert marks before any reader can use them.
            unowned_capture = owner is None and profile[0] in ("claude", "agy") and row["prior_state"]
            if changed or unowned_capture:
                self._retire_login(db, profile)
                next_at = 0 if changed else row["next_at"]
                db.execute("UPDATE profiles SET owner=?,next_at=?,native_allowed=0 WHERE provider=? AND slot=?",
                           (owner, next_at, *profile))
        return owner

    def _sync_accounts(self, db):
        for profile in db.execute("SELECT provider,slot FROM profiles WHERE NOT retired").fetchall():
            self._sync_owner(db, tuple(profile))

    def due(self, now):
        with self.transaction() as db:
            self._sync_accounts(db)
            return [tuple(row) for row in db.execute(
                "SELECT provider,slot FROM profiles WHERE enabled AND NOT retired AND next_at<=? ORDER BY last_attempt,rowid", (now,))]

    def poll(self, provider, slot, reader=read_profile, now=None):
        outbound = provider in PROVIDERS
        with (_provider_lock(provider, root=self._poll_gate_root()) if outbound else nullcontext(True)) as acquired:
            if not acquired:
                return False
            return self._poll_locked(provider, slot, reader, now, outbound)

    def _poll_locked(self, provider, slot, reader, fixed_time, outbound):
        profile = (provider, slot)
        with self.transaction(outbound=outbound) as db:
            now = time.time() if fixed_time is None else fixed_time
            owner = self._sync_owner(db, profile)
            current = db.execute("""SELECT revision,native_allowed FROM profiles WHERE provider=? AND slot=?
                AND enabled AND NOT retired AND next_at<=?""", (*profile, now)).fetchone()
            if not current:
                return False
            next_at = math.ceil(now + MIN_INTERVAL)
            native = current["native_allowed"] and slot == 1 and provider in LEGACY_OUTBOUND
            if owner is None and not native:
                self._retire_login(db, profile)
                db.execute("UPDATE profiles SET next_at=? WHERE provider=? AND slot=?", (next_at, *profile))
                return True
            if outbound:
                deadline = _reserve_outbound(db, provider, now, next_at)
                if deadline is not None:
                    db.execute("UPDATE profiles SET next_at=?,stale=1 WHERE provider=? AND slot=?",
                               (deadline, *profile))
                    return False
            db.execute("UPDATE profiles SET next_at=?,last_attempt=?,revision=revision+1 WHERE provider=? AND slot=?",
                       (next_at, now, *profile))
            revision = current["revision"] + 1
        reading = None
        delay = 0
        try:
            if reader is read_profile and owner is not None:
                credential = fresh_credential(provider, slot)
                if not credential or credential.generation != owner:
                    raise UsageUnavailable()
                reading = read_quota(provider, credential)
            else:
                reading = QuotaReading.model_validate(reader(provider, slot))
        except AuthorizationRejected:
            reading = QuotaReading(auth_state="expired")
        except UsageUnavailable as exc:
            delay = min(exc.retry_after or 0, 2**45)
        except Exception:
            pass
        if reading is not None and reading.retry_after:
            delay = max(delay, min(reading.retry_after, 2**45))
        finished = time.time() if fixed_time is None else fixed_time
        with self.transaction(outbound=outbound) as db:
            if outbound:
                # Completion follows transport dispatch, even after a slow key lookup.
                # Publish the embargo before releasing the process lock.
                next_at = max(next_at, math.ceil(finished + max(MIN_INTERVAL, delay)))
                db.execute("""UPDATE shared.poll_deadlines SET in_flight=0,next_at=max(next_at,?)
                    WHERE provider=?""", (next_at, provider))
            db.execute("UPDATE profiles SET next_at=max(next_at,?) WHERE provider=? AND slot=?",
                       (next_at, *profile))
            if self._sync_owner(db, profile) != owner:
                return False
            if outbound and reading is not None and reading.auth_state == "not_seen":
                # The provider lock fences a later login. A local monitoring toggle
                # cannot invalidate an observed logout or revive its pending alert.
                self._retire_login(db, profile)
                return True
            current = db.execute("SELECT * FROM profiles WHERE provider=? AND slot=? AND revision=?",
                                 (*profile, revision)).fetchone()
            if not current:
                return False
            if reading is None:
                db.execute("UPDATE profiles SET stale=1 WHERE provider=? AND slot=?", profile)
                return False
            self._record(db, current, reading, finished)
        return True

    @staticmethod
    def _retire_login(db, profile):
        # An empty reading projects not_seen, with no previous quota timestamp or credits.
        db.execute("""UPDATE profiles SET reading='{}',history='[]',stale=0,revision=revision+1
                      WHERE provider=? AND slot=?""", profile)
        db.execute("DELETE FROM marks WHERE provider=? AND slot=?", profile)
        db.execute("DELETE FROM notice_windows WHERE provider=? AND slot=?", profile)

    @staticmethod
    def _record(db, current, reading, now):
        if reading.auth_state != "ok":
            reading.observed_at = QuotaReading.model_validate_json(current["reading"]).observed_at
        hist = [p for p in json.loads(current["history"]) if p["at"] >= now - WEEK]
        weekly = weekly_window(reading, now)
        if reading.auth_state == "ok" and weekly and reading.observed_at and reading.observed_at >= now-WEEK:
            if not hist or reading.observed_at > hist[-1]["at"]:
                if hist and hist[-1]["at"] // 3600 == reading.observed_at // 3600:
                    hist.pop()
                hist.append({"at": reading.observed_at, "percent_left": weekly.percent_left})
        db.execute("""UPDATE profiles SET stale=0,reading=?,history=? WHERE provider=? AND slot=?""",
                   (reading.model_dump_json(), json.dumps(hist[-(7 * 24 + 1):]),
                    current["provider"], current["slot"]))

    def snapshot(self):
        with self.transaction() as db:
            self._sync_accounts(db)
            rows = db.execute("SELECT * FROM profiles WHERE NOT retired ORDER BY rowid").fetchall()
            settings = db.execute("SELECT warn,alert FROM settings").fetchone()
        accounts = [UsageAccount(**json.loads(row["reading"]), provider=row["provider"], slot=row["slot"],
                    label=row["label"], account_version=row["owner"], connected=row["owner"] is not None,
                    enabled=bool(row["enabled"]), stale=bool(row["stale"]), next_check_at=row["next_at"] or None,
                    history=json.loads(row["history"])) for row in rows]
        return UsageDashboard(accounts=accounts, **dict(settings))

    def set_enabled(self, provider, slot, enabled):
        with self.transaction() as db:
            if not db.execute("""UPDATE profiles SET enabled=?, revision=revision+1
                WHERE provider=? AND slot=? AND NOT retired""", (enabled, provider, slot)).rowcount:
                raise ValueError("Unknown usage profile.")

    def rename_profile(self, provider, slot, label):
        clean = None
        if label is not None:
            stripped = label.strip()
            if stripped:
                if len(stripped) > 64:
                    raise ValueError("Account label must be 64 characters or fewer.")
                if any(ord(ch) < 32 or ord(ch) == 127 for ch in stripped):
                    raise ValueError("Account label cannot contain control characters.")
                clean = stripped
        with self.transaction() as db:
            # Label-only edits never touch `revision`, which fences in-flight quota polls.
            if not db.execute("""UPDATE profiles SET label=?
                WHERE provider=? AND slot=? AND NOT retired""", (clean, provider, slot)).rowcount:
                raise ValueError("Unknown usage profile.")

    def set_thresholds(self, warn, alert):
        UsageThresholds(warn=warn, alert=alert)
        with self.transaction() as db:
            db.execute("UPDATE settings SET warn=?,alert=?", (warn, alert))

    def add_profile(self, provider):
        if provider not in PROVIDERS:
            raise ValueError("Unknown usage provider.")
        with self.transaction() as db:
            slot = db.execute("SELECT max(slot)+1 FROM profiles WHERE provider=?", (provider,)).fetchone()[0]
            db.execute("INSERT INTO profiles(provider,slot,native_allowed) VALUES (?,?,0)", (provider, slot))
        return slot

    def remove_profile(self, provider, slot, account_version=None, *, legacy=False):
        credential_store.check_slot(provider, slot)
        # BEGIN IMMEDIATE locks both databases. A callback replacing the login
        # either commits before the comparison or sees its attempt retired.
        with self.transaction(removing=True) as db:
            profile = (provider, slot)
            account = db.execute("SELECT generation FROM vault.credentials WHERE provider=? AND slot=?",
                                 profile).fetchone()
            current = account["generation"] if account else None
            if current != account_version:
                if legacy:
                    return
                raise ValueError("Account changed. Confirm removal again.")
            db.execute("DELETE FROM vault.credentials WHERE provider=? AND slot=?", profile)
            self._retire_login(db, profile)
            if slot == 1:
                db.execute("UPDATE profiles SET owner=NULL,native_allowed=0,label=NULL WHERE provider=? AND slot=?", profile)
            else:
                db.execute("UPDATE profiles SET retired=1,enabled=0,owner=NULL,label=NULL WHERE provider=? AND slot=?", profile)

    @contextmanager
    def active_account(self, provider, slot):
        # Serialize slot removal against enrollment, including private-store writes.
        with self.transaction() as db:
            if not db.execute("SELECT 1 FROM profiles WHERE provider=? AND slot=? AND NOT retired",
                              (provider, slot)).fetchone():
                raise ValueError("Unknown usage account.")
            yield

    def redeem(self, slot, owner, request_id):
        """Retry one durable vendor transaction against the confirmed login."""
        with _provider_lock("codex-reset") as acquired:
            if not acquired:
                return "uncertain"
            profile = ("codex", slot)
            with self.transaction() as db:
                if self._sync_owner(db, profile) != owner:
                    return "refused"
                row = db.execute("SELECT * FROM profiles WHERE provider=? AND slot=? AND enabled AND NOT retired",
                                 profile).fetchone()
                if not row:
                    return "refused"
                alias = db.execute("SELECT request_id FROM reset_retry_ids WHERE retry_id=?", (request_id,)).fetchone()
                if alias:
                    request_id = alias["request_id"]
                previous = db.execute("SELECT * FROM reset_requests WHERE request_id=?", (request_id,)).fetchone()
                if previous:
                    if previous["owner"] != owner or previous["slot"] != slot:
                        return "refused"
                    if previous["outcome"] != "pending":
                        return previous["outcome"]
                pending = db.execute("SELECT request_id FROM reset_requests WHERE owner=? AND slot=? AND outcome='pending'",
                                     (owner, slot)).fetchone()
                if pending:
                    if pending["request_id"] != request_id:
                        db.execute("INSERT INTO reset_retry_ids VALUES (?,?)", (request_id, pending["request_id"]))
                    request_id = pending["request_id"]
                else:
                    reading = QuotaReading.model_validate_json(row["reading"])
                    bank = reading.reset_credits
                    if row["stale"] or reading.auth_state != "ok" or not bank:
                        return "refused"
                    expired = sum(expiry <= time.time() for expiry in bank.expires_at)
                    applicable = bank.available_count if bank.applicable_count is None else bank.applicable_count
                    if bank.available_count <= expired or applicable <= 0:
                        return "refused"
                    db.execute("INSERT INTO reset_requests VALUES (?,?,?,'pending')", (request_id, slot, owner))

            try:
                credential = fresh_credential(*profile)
                if credential is None or credential.generation != owner:
                    return "refused"
                outcome = consume_credit(credential, request_id)
            except (RedemptionRefused, AuthorizationRejected):
                outcome = "refused"
            except Exception:
                return "uncertain"
            with self.transaction() as db:
                db.execute("UPDATE reset_requests SET outcome=? WHERE request_id=?", (outcome, request_id))
                if outcome in ("already_redeemed", "reset"):
                    db.execute("""UPDATE profiles SET stale=1,revision=revision+1 WHERE provider='codex'
                               AND slot=? AND owner=?""", (slot, owner))
            return outcome

    @staticmethod
    def _notice_period(db, profile, reset, observed_at):
        """Return whether a proven new weekly window replaces the old one.

        A future endpoint changing by one second is still the current window.
        Known windows roll only after their anchored end AND a later reset.
        An initially undated window gets a durable seven-day fallback; learning
        its real reset adopts that date without re-arming previous crossings.
        """
        period = db.execute("SELECT * FROM notice_windows WHERE provider=? AND slot=?", profile).fetchone()
        if period is None:
            legacy = db.execute("SELECT reset_at FROM marks WHERE provider=? AND slot=?", profile).fetchone()
            end = legacy["reset_at"] if legacy else reset
            db.execute("INSERT INTO notice_windows VALUES (?,?,?,?)", (*profile, observed_at, end))
            if not legacy:
                return False
            period = db.execute("SELECT * FROM notice_windows WHERE provider=? AND slot=?", profile).fetchone()
        end = period["reset_at"]
        if end is None:
            rollover = observed_at >= period["started_at"] + WEEK
            if reset is not None and not rollover:
                db.execute("UPDATE notice_windows SET reset_at=? WHERE provider=? AND slot=?", (reset, *profile))
        else:
            # A temporarily missing date cannot prove another weekly window.
            rollover = reset is not None and observed_at >= end and reset > end + MIN_INTERVAL
            if reset is not None and end < reset <= end + MIN_INTERVAL:
                db.execute("UPDATE notice_windows SET reset_at=? WHERE provider=? AND slot=?", (reset, *profile))
        if rollover:
            db.execute("UPDATE notice_windows SET started_at=?,reset_at=? WHERE provider=? AND slot=?",
                       (observed_at, reset, *profile))
        return rollover

    def claim_alerts(self, now):
        """One durable event at each fixed weekly step; retries reuse its ID."""
        events = []
        names = {"claude": "Claude", "codex": "Codex", "agy": "agy", "glm": "GLM",
                 "opencode-go": "OpenCode Go"}
        with self.transaction() as db:
            self._sync_accounts(db)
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
                left, reset = window.percent_left, window.resets_at
                new_period = self._notice_period(db, profile, reset, reading.observed_at)
                if new_period:
                    db.execute("DELETE FROM marks WHERE provider=? AND slot=?", profile)
                mark = db.execute("SELECT * FROM marks WHERE provider=? AND slot=?", profile).fetchone()
                level = _notice_level(left)
                if mark and level <= mark["level"]:
                    if mark["event_id"] and mark["retry_at"] <= now:
                        events.append(dict(provider=profile[0], event_id=mark["event_id"], message=mark["message"]))
                        db.execute("UPDATE marks SET retry_at=? WHERE event_id=?", (now+MIN_INTERVAL, mark["event_id"]))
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
