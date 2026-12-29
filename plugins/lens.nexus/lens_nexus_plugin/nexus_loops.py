"""Durable loop manifests and the plugin-owned registered-source/systemd adapter."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import getpass
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import uuid

from .loop_programs import fingerprint, program_name, program_path, program_source, verified_program_sha256
from .nexus_loops_runner import bus_context
from .nexus_loops_systemd import SystemdAdapter, change_source, status
from .nexus_sdk_jobs import (
    apply_weekdays_to_schedule,
    can_manage_job,
    format_plain_schedule,
    format_systemd_on_calendar,
    normalize_allowed_actors,
    normalize_time_zone,
    normalize_weekdays,
    require_manage_job,
    resolve_owner,
)

FIELDS = ("name", "kind", "target", "delivery", "schedule", "command", "project")
ID = re.compile(r"[0-9a-f]{32}\Z")
CREDENTIAL = re.compile(
    r"(?i)-----BEGIN [^-]*PRIVATE KEY-----|\bBearer\s+[\w.+/-]{8,}|"
    r"\b(?:[\w-]*(?:token|password|secret|api[_-]?key|credential))\s*(?:=|:)\s*[\"']?(?!\$)[^\s'\"$]{4,}|"
    r"(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[\w-]{16,}|\bAKIA[A-Z0-9]{16}\b"
)


def now():
    return datetime.now(timezone.utc).isoformat()


def atomic_write(path, data):
    item = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    temp = Path(item.name)
    try:
        with item:
            item.write(data)
            item.flush()
            os.fsync(item.fileno())
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def _systemd_arg(value):
    # Unit directives are never built from an executable command or a message.
    if any(ord(c) < 32 for c in value):
        raise ValueError("Invalid installation path.")
    value = value.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%")
    return '"' + value + '"'


def _validate(draft):
    out = {}
    for key in FIELDS:
        value = draft.get(key)
        if value is not None and not isinstance(value, str):
            raise ValueError(f"Invalid {key}.")
        if isinstance(value, str):
            value = value.strip() or None
        if value and (len(value) > (8192 if key == "command" else 256)
                      or any(ord(c) < 32 and (key != "command" or c not in "\n\t") for c in value)):
            raise ValueError(f"Invalid {key}.")
        if value and CREDENTIAL.search(value):
            raise ValueError("Use a local script or an environment reference for credentials.")
        out[key] = value
    if not out["name"] or not out["command"]:
        raise ValueError("Enter a loop name and a message or command.")
    if out["kind"] not in ("script", "reminder", "watcher") or out["delivery"] not in ("quiet", "wake"):
        raise ValueError("Invalid loop kind or delivery.")
    if out["delivery"] == "wake" and not out["target"]:
        raise ValueError("Select a target for wake delivery.")
    if (out["kind"] == "watcher") != (out["schedule"] is None):
        raise ValueError("Enter a calendar schedule for a reminder or script; watchers are always on.")
    # Never let a directive continue onto an adjacent generated unit line.
    if out["schedule"] and ("\\" in out["schedule"] or "%" in out["schedule"]):
        raise ValueError("Invalid calendar schedule.")
    owner_kind, owner_id = resolve_owner(
        draft.get("owner_kind") if isinstance(draft.get("owner_kind"), str) else None,
        draft.get("owner_id") if isinstance(draft.get("owner_id"), str) else None,
        out["target"],
    )
    out["owner_kind"] = owner_kind
    out["owner_id"] = owner_id
    out["allowed_actors"] = normalize_allowed_actors(draft.get("allowed_actors"))
    for opt_key, max_len in (("working_dir", 512), ("adopted_from", 160)):
        raw = draft.get(opt_key)
        if raw is not None and not isinstance(raw, str):
            raise ValueError(f"Invalid {opt_key}.")
        val = raw.strip() or None if isinstance(raw, str) else None
        if val and (len(val) > max_len or any(ord(c) < 32 for c in val) or CREDENTIAL.search(val)):
            raise ValueError(f"Invalid {opt_key}.")
        out[opt_key] = val
    raw_tz = draft.get("time_zone") if "time_zone" in draft else draft.get("timeZone")
    out["time_zone"] = normalize_time_zone(raw_tz)
    raw_wd = draft.get("weekdays")
    out["weekdays"] = normalize_weekdays(raw_wd)
    if out["weekdays"] is not None and out["schedule"] is not None:
        out["schedule"] = apply_weekdays_to_schedule(out["schedule"], out["weekdays"])
    return out


def _same_schedule(new, old):
    """True when an edit keeps the stored schedule (compared in canonical plain-language form)."""
    def canon(value):
        if not isinstance(value, str) or not value.strip():
            return None
        try:
            return format_plain_schedule(value) or value.strip().casefold()
        except Exception:  # an unparsed schedule compares by its text
            return value.strip().casefold()
    return canon(new) == canon(old)


def merge_preserved_fields(data, draft, old):
    """Preserve adopted/owner/working_dir/access metadata across edits when omitted from draft.

    The schedule's zone and days belong to its schedule: they carry over
    only when the edit omits them AND keeps the same schedule. An explicit null clears them,
    and choosing another schedule (a preset, or daily) drops them.
    """
    if not old:
        return data
    merged = dict(data)
    if old.get("adopted_from"):
        merged["adopted_from"] = old["adopted_from"]
    if draft.get("working_dir") is None and old.get("working_dir"):
        merged["working_dir"] = old["working_dir"]
    if (
        draft.get("owner_kind") is None
        and draft.get("owner_id") is None
        and merged.get("target") == old.get("target")
        and old.get("owner_kind")
        and old.get("owner_id")
    ):
        merged["owner_kind"] = old["owner_kind"]
        merged["owner_id"] = old["owner_id"]
    if ("allowed_actors" not in draft or draft.get("allowed_actors") is None) and old.get("allowed_actors"):
        merged["allowed_actors"] = list(old["allowed_actors"])
    same_schedule = _same_schedule(merged.get("schedule"), old.get("schedule"))
    if same_schedule and ("time_zone" not in draft and "timeZone" not in draft) and old.get("time_zone"):
        merged["time_zone"] = old["time_zone"]
    if same_schedule and "weekdays" not in draft and old.get("weekdays"):
        merged["weekdays"] = list(old["weekdays"])
    return merged


def creator_from(actor):
    """Who is saving this loop. Lens's own window sends no actor: that is the operator."""
    if not actor or actor.get("kind") == "person":
        return {"kind": "person", "id": "operator", "name": None}
    return {"kind": actor["kind"], "id": actor["id"], "name": actor.get("name")}


def authorship(old, creator):
    """The real creator, kept for the life of the loop.

    A loop from before Lens recorded this stays without one; guessing would be wrong."""
    if old is not None:
        return {"created_by": old.get("created_by"), "made_by": old.get("made_by") or "Unknown"}
    label = "You" if creator["kind"] == "person" else creator.get("name") or creator["id"]
    return {"created_by": creator, "made_by": label}


def note_script_revision(record, old, editor):
    """Preserve the author and time of the script across schedule-only changes."""
    if old and program_source(old) == program_source(record):
        record["script_revision"] = old.get("script_revision")
    else:
        record["script_revision"] = {"author": editor, "at": record["changed_at"]}


def belongs_to_project(row, project, targets=()):
    """Machine-wide jobs (project=None) belong only to All jobs, never to a single project."""
    if not project:
        return True
    return row.get("project") == project


def _systemd_locking():
    try:
        import fcntl
    except ImportError:
        raise ValueError("This computer cannot manage systemd loops.") from None
    return fcntl


class LoopService:
    def __init__(self, state_dir=None, adapter=None):
        root = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
        self.state_dir = Path(state_dir or root / "nexus-loops")
        self.adapter = adapter or SystemdAdapter()

    @contextmanager
    def _mutation(self):
        fcntl = _systemd_locking()
        self.state_dir.mkdir(exist_ok=True, parents=True, mode=0o700)
        with (self.state_dir / ".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    @contextmanager
    def _view(self):
        # The first visit to an empty catalog is strictly read-only.
        if not (self.state_dir / ".lock").exists():
            yield
            return
        fcntl = _systemd_locking()
        with (self.state_dir / ".lock").open("r") as lock:
            fcntl.flock(lock, fcntl.LOCK_SH)
            yield

    def _manifest(self, loop_id):
        if not isinstance(loop_id, str) or not ID.fullmatch(loop_id):
            raise ValueError("Only a loop created here can be changed.")
        return self.state_dir / (loop_id + ".json")

    def owns(self, loop_id):
        return isinstance(loop_id, str) and bool(ID.fullmatch(loop_id)) and self._manifest(loop_id).is_file()

    def _read(self, loop_id):
        path = self._manifest(loop_id)
        if not path.is_file() or path.is_symlink():
            raise ValueError("Loop manifest is unavailable.")
        try:
            record = json.loads(path.read_text())
            # Stored filenames, unit names and source identities cannot be overridden.
            if record["id"] != loop_id or record["source"] != self._source(loop_id):
                raise ValueError
            return {**record, **_validate(record)}
        except (TypeError, KeyError, ValueError):
            raise ValueError("Loop manifest could not be read.") from None

    @staticmethod
    def _source(loop_id):
        return "lens-loop-" + loop_id

    def _units(self, record):
        base = "lens-nexus-loop-" + record["id"]
        service = base + ".service"
        activation = base + ".timer" if record["schedule"] else service
        return service, activation

    def _managed(self, record, *, actor=None):
        service, activation = self._units(record)
        program_sha256 = verified_program_sha256(self.state_dir, record)
        return {**{key: record[key] for key in FIELDS},
                "owner_kind": record["owner_kind"],
                "owner_id": record["owner_id"],
                "allowed_actors": list(record.get("allowed_actors") or ()),
                "working_dir": record.get("working_dir"),
                "adopted_from": record.get("adopted_from"),
                "can_manage": can_manage_job(record, actor),
                "id": record["id"], "made_by": record["made_by"], "created_by": record.get("created_by"),
                "program_name": program_name(record), "program_sha256": program_sha256, "origin": "managed",
                "scheduler": "systemd", "unit": activation, "changed_at": record["changed_at"], "_service": service}

    def snapshot(self, project=None, targets=(), *, actor=None):
        rows = []
        with self._view():
            for path in sorted(self.state_dir.glob("*.json")):
                if ID.fullmatch(path.stem):
                    rows.append(self._managed(self._read(path.stem), actor=actor))
        rows.extend(self.adapter.discover())
        if project:
            rows = [row for row in rows if belongs_to_project(row, project, targets)]
        units = [unit for row in rows for unit in (row["unit"], row["_service"]) if unit]
        states = self.adapter.states(units)
        # Recover failures for reloaded oneshot services whose transient systemd Result was reset.
        reloaded_services = [
            row["_service"]
            for row in rows
            if row["origin"] != "cron"
            and row.get("_service")
            and not states.get(row["_service"], {}).get("ExecMainStartTimestamp")
            and states.get(row["_service"], {}).get("ActiveState") != "failed"
            and states.get(row["_service"], {}).get("Result") in (None, "", "success")
        ]
        journal_fallback = (
            self.adapter.latest_journal_states(reloaded_services)
            if reloaded_services and hasattr(self.adapter, "latest_journal_states")
            else {}
        )
        result = dict(loops=[], candidates=[])
        for row in rows:
            svc = row["_service"]
            row.update(status(row, states, journal_fallback.get(svc) if svc else None))
            del row["_service"]
            result["loops" if row["origin"] == "managed" else "candidates"].append(row)
        return result

    def history(self, loop_id):
        if ID.fullmatch(loop_id):
            service, _ = self._units(self._read(loop_id))
            return self.adapter.history(service)
        for row in self.adapter.discover():
            if row["id"] == loop_id:
                return self.adapter.history(row["_service"]) if row["_service"] else []
        raise ValueError("Job is no longer present on this machine.")

    def _unit_files(self, record):
        service, activation = self._units(record)
        marker = self._marker(record["id"])
        program = program_path(self.state_dir, record["id"])
        # The runner and CLI must remain reachable outside Lens's process.
        python = shutil.which("python3", path=os.defpath) or os.path.realpath(sys.executable)
        argv = (python, "-I", str(program))
        path = os.environ.get("PATH") or os.defpath
        body = (marker + "[Unit]\nDescription=Lens Nexus loop " + record["id"] + "\n"
                "[Service]\nUMask=0077\nStandardOutput=null\nStandardError=null\n"
                "Environment=" + _systemd_arg("PATH=" + path) + "\nExecStart=" +
                " ".join(_systemd_arg(word).replace("$", "$$") for word in argv) + "\n")
        if activation == service:
            body += "Type=simple\nRestart=always\nRestartSec=15s\n[Install]\nWantedBy=default.target\n"
        else:
            body += "Type=oneshot\n"
        files = {self.adapter.unit_dir / service: body.encode(), program: program_source(record)}
        if activation != service:
            on_cal = format_systemd_on_calendar(record["schedule"], record.get("time_zone"))
            files[self.adapter.unit_dir / activation] = (
                marker + "[Unit]\nDescription=Schedule for Lens Nexus loop " + record["id"] +
                "\n[Timer]\nOnCalendar=" + on_cal + "\nPersistent=true\nUnit=" + service +
                "\n[Install]\nWantedBy=timers.target\n").encode()
        return files

    @staticmethod
    def _marker(loop_id):
        return f"# Lens Nexus loop {loop_id}\n"

    def _owned_files(self, record, *, require):
        service, _ = self._units(record)
        service_file = self.adapter.unit_dir / service
        paths = [service_file, service_file.with_suffix(".timer")]
        prior = {}
        program = program_path(self.state_dir, record["id"])
        if program.is_symlink():
            raise ValueError("Loop unit ownership could not be verified.")
        if program.is_file():
            prior[program] = program.read_bytes()
        for path in paths:
            if path.is_symlink():
                raise ValueError("Loop unit ownership could not be verified.")
            if path.exists():
                body = path.read_bytes()
                if not body.startswith(self._marker(record["id"]).encode()):
                    raise ValueError("Loop unit ownership could not be verified.")
                prior[path] = body
        # An older loop has no program file yet; saving it writes one.
        if require and not set(self._unit_files(record)) - {program} <= prior.keys():
            raise ValueError("A managed loop unit is missing.")
        return prior

    def _enabled(self, record):
        row = self._managed(record)
        states = self.adapter.states([row["unit"]])
        enabled = status(row, states)["enabled"]
        if enabled is None:
            raise ValueError("The user service manager is unavailable.")
        return enabled

    def _replace(self, before, after):
        for path, data in after.items():
            if data != before.get(path):
                atomic_write(path, data)
        for path in before.keys() - after.keys():
            path.unlink(missing_ok=True)

    def _enable(self, record, enabled):
        _, activation = self._units(record)
        self.adapter.control("enable" if enabled else "disable", "--now", "--", activation)
        if not enabled and activation.endswith(".timer"):
            service, _ = self._units(record)
            self.adapter.control("stop", "--", service)

    def save(self, draft, loop_id=None, *, actor=None):
        data = _validate(draft)
        if data["schedule"]:
            self.adapter.checked(["systemd-analyze", "calendar", "--", data["schedule"]], "validate the calendar schedule")
        with self._mutation():
            old = self._read(loop_id) if loop_id is not None else None
            if old is not None:
                require_manage_job(old, actor)
                data = merge_preserved_fields(data, draft, old)
            loop_id = loop_id or uuid.uuid4().hex
            record = dict(**data, id=loop_id, bus=bus_context(old), scheduler="systemd", source=self._source(loop_id), changed_at=now(),
                          **authorship(old, creator_from(actor)))
            record["program_name"] = program_name({**record, "program_name": (old or {}).get("program_name")})
            note_script_revision(record, old, creator_from(actor))
            manifest = self._manifest(loop_id)
            self.adapter.unit_dir.mkdir(parents=True, exist_ok=True)
            program_path(self.state_dir, loop_id).parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            before = self._owned_files(old or record, require=bool(old))
            if not old and (before or manifest.exists()):
                raise ValueError("Loop ID is already in use.")
            enabled = self._enabled(old) if old else True
            after = self._unit_files(record)
            if old:
                before[manifest] = manifest.read_bytes()
            after[manifest] = json.dumps(record, ensure_ascii=False, indent=2).encode()
            # Keep nexus_cli.py reachable beside the state dir and per-loop programs.
            cli_src = Path(__file__).with_name("nexus_cli.py")
            if cli_src.is_file():
                cli_code = cli_src.read_bytes()
                for target in (self.state_dir / "nexus_cli.py", program_path(self.state_dir, loop_id).parent / "nexus_cli.py"):
                    if not target.exists() or target.read_bytes() != cli_code:
                        atomic_write(target, cli_code)
            before_sha256: str | None = None
            if old is not None:
                try:
                    before_sha256 = fingerprint(self.state_dir, loop_id)["sha256"]
                except OSError:
                    before_sha256 = None
            registered = False
            try:
                if old and enabled:
                    self._enable(old, False)
                if not old:
                    change_source(record, "register", self.adapter.runner)
                    registered = True
                self._replace(before, after)
                self.adapter.control("daemon-reload")
                if enabled:
                    self._enable(record, True)
            except Exception:
                if registered or old:
                    self._rollback(before, after, record, old, enabled, registered)
                raise
            saved_fp = fingerprint(self.state_dir, loop_id)
            return {
                "id": loop_id,
                "program_name": record["program_name"],
                "fingerprint": saved_fp,
                "before_sha256": before_sha256,
                "state_dir": str(self.state_dir),
            }

    def _rollback(self, before, after, record, old, enabled, registered):
        _, activation = self._units(record)
        if (self.adapter.unit_dir / activation).exists():
            self.adapter.runner(["systemctl", "--user", "disable", "--now", "--", activation])
        self._replace({}, before)
        for path in after.keys() - before.keys():
            path.unlink(missing_ok=True)
        self.adapter.control("daemon-reload")
        if old and enabled:
            self._enable(old, True)
        if registered:
            change_source(record, "rm", self.adapter.runner)

    def set_enabled(self, loop_id, enabled, *, actor=None):
        with self._mutation():
            record = self._read(loop_id)
            require_manage_job(record, actor)
            self._owned_files(record, require=True)
            previous = self._enabled(record)
            try:
                self._enable(record, enabled)
                record["changed_at"] = now()
                atomic_write(self._manifest(loop_id), json.dumps(record, indent=2).encode())
            except Exception:
                self._enable(record, previous)
                raise
            return {"id": loop_id}

    def run_now(self, loop_id, *, actor=None):
        with self._mutation():
            record = self._read(loop_id)
            require_manage_job(record, actor)
            self._owned_files(record, require=True)
            service, _ = self._units(record)
            if record["kind"] == "watcher" and not self._enabled(record):
                raise ValueError("Turn on the watcher to start listening.")
            action = "restart" if record["kind"] == "watcher" else "start"
            self.adapter.control(action, "--no-block", "--", service)
            return {"id": loop_id}

    def delete(self, loop_id, *, actor=None):
        with self._mutation():
            record = self._read(loop_id)
            require_manage_job(record, actor)
            before = self._owned_files(record, require=True)
            manifest = self._manifest(loop_id)
            before[manifest] = manifest.read_bytes()
            enabled = self._enabled(record)
            try:
                self._enable(record, False)
                self._replace(before, {})
                self.adapter.control("daemon-reload")
                change_source(record, "rm", self.adapter.runner)
            except Exception:
                self._rollback(before, {}, record, record, enabled, False)
                raise
            return {"id": loop_id}
