"""Portable scheduler for Nexus installations without a native scheduler adapter.

Lens writes manifests and requests. Only the daemon-lifetime worker runs serve().
SQLite serializes edits against claims and elects one worker per state directory.
"""
from __future__ import annotations

from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
import getpass
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
import sys
import time
import uuid

from .nexus_loops import (
    ID, _validate, atomic_write, authorship, note_script_revision, belongs_to_project, creator_from, merge_preserved_fields, now,
)
from .loop_programs import (
    fingerprint, program_name, program_path, remove_program, unit_command, unit_name, user_units_available,
    verified_program_sha256, write_program,
)
from .nexus_loops_runner import bus_context
from .nexus_loops_systemd import change_source, run_quietly
from .nexus_sdk_jobs import (
    can_manage_job,
    format_plain_schedule,
    next_run_for_schedule,
    require_manage_job,
)


_STATE = """
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, next_run REAL,
    requested INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
    last_run REAL, result TEXT
);
CREATE TABLE IF NOT EXISTS history (
    id INTEGER PRIMARY KEY, job TEXT NOT NULL, at REAL NOT NULL,
    result TEXT NOT NULL, message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS history_by_job ON history(job,id);
"""


def next_run(schedule: str | None, after: float, *, time_zone: str | None = None) -> float | None:
    return next_run_for_schedule(schedule, after, time_zone=time_zone)


def _stamp(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat() if value is not None else None


def _stop_process(proc, unit=None):
    # Child scripts may start grandchildren. Stop the run's entire process tree.
    if unit is not None:
        # The work runs in its own unit; the process here only waits for it.
        subprocess.run(["systemctl", "--user", "stop", "--", unit], check=False,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if os.name == "nt":
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], check=False,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    elif hasattr(os, "killpg") and hasattr(signal, "SIGKILL"):
        _kill_group(proc.pid)
    elif proc.poll() is None:
        proc.kill()
    proc.wait()
    if proc.stdin is not None:
        proc.stdin.close()


def _kill_group(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


class FallbackLoopService:
    def __init__(self, state_dir, runner=run_quietly, *, clock=time.time):
        self.state_dir = Path(state_dir)
        self.runner = runner
        self.clock = clock
        self.db = self.state_dir / "schedule.sqlite3"
        self._schedule_handle = None
        self._worker_handle = None
        try:
            from lens.plugin.data import open_relational_handle
        except ImportError:
            # Standalone systemd loops-companion runs under `python -I` outside Lens.
            open_relational_handle = None
        if open_relational_handle is not None:
            self._schedule_handle = open_relational_handle(
                owner_plugin="lens.nexus",
                slug="loops-schedule",
                tables=("jobs", "history"),
                durability="product",
                storage_class="durable",
                retention="keep",
                path_override=self.db,
            )
            self._worker_handle = open_relational_handle(
                owner_plugin="lens.nexus",
                slug="loops-worker",
                tables=("lease",),
                durability="rebuildable",
                storage_class="transport",
                retention="24h",
                path_override=self.state_dir / "worker.sqlite3",
            )

    @contextmanager
    def _transaction(self):
        if self._schedule_handle is not None:
            ctx = self._schedule_handle.connect(
                mode="rw",
                timeout=20.0,
                isolation_level="",
                journal_mode=None,
            )
        else:
            self.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            ctx = closing(sqlite3.connect(self.db, timeout=20))  # standalone-companion-only
        with ctx as db:
            db.row_factory = sqlite3.Row
            db.executescript(_STATE)
            db.execute("BEGIN IMMEDIATE")
            with db:
                yield db

    def _path(self, loop_id):
        if not isinstance(loop_id, str) or not ID.fullmatch(loop_id):
            raise ValueError("Only a loop created here can be changed.")
        return self.state_dir / f"{loop_id}.json"

    def owns(self, loop_id):
        return bool(isinstance(loop_id, str) and ID.fullmatch(loop_id) and self._path(loop_id).is_file())

    def _record(self, loop_id):
        path = self._path(loop_id)
        if path.is_symlink() or not path.is_file():
            raise ValueError("Loop manifest is unavailable.")
        record = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(record, dict) or record.get("id") != loop_id or record.get("source") != f"lens-loop-{loop_id}":
            raise ValueError("Loop identity mismatch.")
        return {**_validate(record), "id": loop_id, "source": record["source"], "bus": bus_context(record),
                "scheduler": "in-process", "changed_at": record.get("changed_at"),
                "made_by": record.get("made_by") or "Unknown",
                "created_by": record.get("created_by"), "script_revision": record.get("script_revision"),
                "program_name": program_name(record)}

    def save(self, draft, loop_id=None, *, actor=None, initial_enabled=True, creator=None):
        data = _validate(draft)
        if data["schedule"] is not None:
            data["schedule"] = format_plain_schedule(data["schedule"])
        following = next_run(data["schedule"], self.clock(), time_zone=data.get("time_zone")) if initial_enabled else None
        new = loop_id is None
        key = uuid.uuid4().hex if new else loop_id
        path = self._path(key)
        with self._transaction() as db:
            old = None if new else self._record(key)
            if old is not None:
                require_manage_job(old, actor)
                data = merge_preserved_fields(data, draft, old)
                existing_job = db.execute("SELECT enabled FROM jobs WHERE id=?", (key,)).fetchone()
                is_enabled = bool(existing_job["enabled"]) if existing_job else True
                following = next_run(data["schedule"], self.clock(), time_zone=data.get("time_zone")) if is_enabled else None
            if new and path.exists():
                raise ValueError("Loop ID already exists.")
            record = dict(**data, id=key, source=f"lens-loop-{key}", bus=bus_context(old), changed_at=now(),
                          scheduler="in-process", **authorship(old, creator or creator_from(actor)))
            record["program_name"] = program_name({**record, "program_name": (old or {}).get("program_name")})
            note_script_revision(record, old, creator or creator_from(actor))
            before_sha256: str | None = None
            if not new:
                try:
                    before_sha256 = fingerprint(self.state_dir, key)["sha256"]
                except OSError:
                    before_sha256 = None
            if new:
                change_source(record, "register", self.runner)
            try:
                db.execute("""INSERT INTO jobs(id,enabled,next_run) VALUES(?,?,?)
                    ON CONFLICT(id) DO UPDATE SET next_run=excluded.next_run,
                    requested=0, revision=revision+1""", (key, int(bool(initial_enabled)), following))
                atomic_write(path, json.dumps(record).encode())
                write_program(self.state_dir, record)
                saved_fp = fingerprint(self.state_dir, key)
                db.commit()
            except BaseException:
                if new:
                    path.unlink(missing_ok=True)
                    remove_program(self.state_dir, key)
                    change_source(record, "rm", self.runner)
                else:
                    atomic_write(path, json.dumps(old).encode())
                    write_program(self.state_dir, old)
                raise
        return {
            "id": key,
            "program_name": record["program_name"],
            "fingerprint": saved_fp,
            "before_sha256": before_sha256,
            "state_dir": str(self.state_dir),
        }

    def snapshot(self, project=None, targets=(), *, actor=None):
        rows = []
        if not self.db.is_file():
            return {"loops": rows, "candidates": []}
        targets = set(targets or ())
        with self._transaction() as db:
            for job in db.execute("SELECT * FROM jobs ORDER BY id"):
                row = self._record(job["id"])
                if not belongs_to_project(row, project, targets):
                    continue
                enabled = bool(job["enabled"])
                following = job["next_run"] if enabled and row["schedule"] else None
                attention = None
                if job["result"] == "failed":
                    attention = "Last run failed"
                elif following is not None and following < self.clock() - 60:
                    attention = "Scheduled run is overdue"
                can_manage = can_manage_job(row, actor)
                program_sha256 = verified_program_sha256(self.state_dir, row)
                row.pop("script_revision", None)
                row.pop("source")
                row.pop("bus")
                rows.append(dict(**row, origin="managed", unit=None, enabled=enabled,
                                 program_sha256=program_sha256,
                                 next_run=_stamp(following), last_run=_stamp(job["last_run"]),
                                 result=job["result"], attention=attention, can_manage=can_manage))
        return {"loops": rows, "candidates": []}

    def history(self, loop_id):
        with self._transaction() as db:
            self._record(loop_id)
            return [dict(at=_stamp(row["at"]), result=row["result"], message=row["message"])
                    for row in db.execute("SELECT * FROM history WHERE job=? ORDER BY id DESC LIMIT 20", (loop_id,))]

    def set_enabled(self, loop_id, enabled, *, actor=None):
        with self._transaction() as db:
            record = self._record(loop_id)
            require_manage_job(record, actor)
            following = next_run(record["schedule"], self.clock(), time_zone=record.get("time_zone")) if enabled else None
            db.execute("UPDATE jobs SET enabled=?,next_run=?,requested=0,revision=revision+1 WHERE id=?",
                       (bool(enabled), following, loop_id))
            record["changed_at"] = now()
            atomic_write(self._path(loop_id), json.dumps(record).encode())
        return {"id": loop_id}

    def run_now(self, loop_id, *, actor=None):
        with self._transaction() as db:
            record = self._record(loop_id)
            require_manage_job(record, actor)
            job = db.execute("SELECT enabled FROM jobs WHERE id=?", (loop_id,)).fetchone()
            if record["kind"] == "watcher" and not job["enabled"]:
                raise ValueError("Turn on the watcher to start listening.")
            restart = int(record["kind"] == "watcher")
            db.execute("UPDATE jobs SET requested=1,revision=revision+? WHERE id=?", (restart, loop_id))
        return {"id": loop_id}

    def delete(self, loop_id, *, actor=None):
        with self._transaction() as db:
            record = self._record(loop_id)
            require_manage_job(record, actor)
            change_source(record, "rm", self.runner)
            db.execute("DELETE FROM history WHERE job=?", (loop_id,))
            db.execute("DELETE FROM jobs WHERE id=?", (loop_id,))
            self._path(loop_id).unlink()
            remove_program(self.state_dir, loop_id)
        return {"id": loop_id}

    def records(self):
        """Every loop kept here, for registration and migration."""
        if not self.db.is_file():
            return []
        with self._transaction() as db:
            return [self._record(row["id"]) for row in db.execute("SELECT id FROM jobs ORDER BY id")]

    @staticmethod
    def _event(db, key, at, result, message):
        db.execute("UPDATE jobs SET result=? WHERE id=?", (result, key))
        db.execute("INSERT INTO history(job,at,result,message) VALUES(?,?,?,?)",
                   (key, at, result, message))
        db.execute("""DELETE FROM history WHERE job=? AND id NOT IN
                   (SELECT id FROM history WHERE job=? ORDER BY id DESC LIMIT 20)""", (key, key))

    def _launch(self, key):
        """Run the loop's own program, in its own unit where the system has units.

        An older loop has no program yet and gets one here. A program that exists is
        never rewritten: a change must stay visible to Nexus."""
        if os.name != "nt" and not (hasattr(os, "killpg") and hasattr(os, "getpgrp") and hasattr(signal, "SIGKILL")):
            raise ValueError("This computer cannot manage background loop processes.")
        program = program_path(self.state_dir, key)
        if not program.is_file():
            write_program(self.state_dir, self._record(key))
        argv = [sys.executable, "-I", str(program), "--parent-pipe"]
        if self.uses_units():
            # Nothing of this loop runs now. A copy left by a crash would hold the unit name.
            subprocess.run(["systemctl", "--user", "stop", "--", unit_name(key)], check=False,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            argv = unit_command(key, argv)
        kwargs = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
        return subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, **kwargs)

    @staticmethod
    def uses_units():
        return user_units_available()

    def _stop(self, key, proc):
        _stop_process(proc, unit_name(key) if self.uses_units() else None)

    def _tick(self, running):
        at = self.clock()
        with self._transaction() as db:
            jobs = {job["id"]: job for job in db.execute("SELECT * FROM jobs")}
            for key, (proc, revision) in list(running.items()):
                job = jobs.get(key)
                changed = job is None or job["revision"] != revision
                if changed:
                    self._stop(key, proc)
                elif proc.poll() is None:
                    continue
                elif os.name != "nt":
                    # A shell can exit leaving a background child in its group.
                    _kill_group(proc.pid)
                if proc.stdin is not None:
                    proc.stdin.close()
                del running[key]
                if job is not None:
                    result = "stopped" if changed else ("success" if proc.returncode == 0 else "failed")
                    msg = "Stopped" if changed else ("Completed successfully" if proc.returncode == 0 else "Run failed")
                    self._event(db, key, at, result, msg)
            for key, job in jobs.items():
                if key in running or not (job["enabled"] or job["requested"]):
                    continue
                if not job["requested"] and job["next_run"] is not None and job["next_run"] > at:
                    continue
                try:
                    record = self._record(key)
                    # Repeated early exits of an always-on command are rate limited.
                    following = next_run(record["schedule"], at, time_zone=record.get("time_zone")) if record["schedule"] else at + 15
                    proc = self._launch(key)
                except (ValueError, OSError):
                    self._event(db, key, at, "failed", "Could not start")
                    db.execute("UPDATE jobs SET next_run=?,requested=0 WHERE id=?", (at + 60, key))
                    continue
                running[key] = (proc, job["revision"])
                result = "listening" if record["kind"] == "watcher" else "running"
                self._event(db, key, at, result, "Started")
                db.execute("UPDATE jobs SET last_run=?,next_run=?,requested=0 WHERE id=?", (at, following, key))

    def serve(self, stop_event, *, poll_interval=1.0, on_ready=None):
        """Run only from the process whose lifetime is tied to the Nexus daemon."""
        self.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        running = {}
        if self._worker_handle is not None:
            owner_ctx = self._worker_handle.connect(
                mode="rw",
                timeout=0.0,
                isolation_level="",
                journal_mode=None,
            )
        else:
            owner_ctx = closing(sqlite3.connect(self.state_dir / "worker.sqlite3", timeout=0))  # standalone-companion-only
        with owner_ctx as owner:
            while not stop_event.is_set():
                try:
                    owner.execute("BEGIN IMMEDIATE")
                    break
                except sqlite3.OperationalError as error:
                    if "locked" not in str(error):
                        raise
                    stop_event.wait(poll_interval)
            if stop_event.is_set():
                return
            try:
                with self._transaction() as db:
                    # An interrupted one-shot has an unknown outcome; preserve that
                    # fact and resume ordinary scheduling. Watchers can restart now.
                    for row in db.execute("SELECT id,result FROM jobs WHERE result IN ('running','listening')").fetchall():
                        self._event(db, row["id"], self.clock(), "interrupted", "Interrupted when the background scheduler stopped")
                        if row["result"] == "listening":
                            db.execute("UPDATE jobs SET next_run=NULL WHERE id=?", (row["id"],))
                if on_ready:
                    on_ready()
                while not stop_event.is_set():
                    self._tick(running)
                    stop_event.wait(poll_interval)
            finally:
                for key, (proc, _) in running.items():
                    self._stop(key, proc)
                with self._transaction() as db:
                    for key in running:
                        row = db.execute("SELECT result FROM jobs WHERE id=?", (key,)).fetchone()
                        if row:
                            self._event(db, key, self.clock(), "interrupted", "Interrupted when the background scheduler stopped")
                            if row["result"] == "listening":
                                db.execute("UPDATE jobs SET next_run=NULL WHERE id=?", (key,))
