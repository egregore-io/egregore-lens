"""Linux userland adapter. Discovery never invokes a discovered command."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import stat
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from .nexus_loops_runner import bus_context, operator_environment

UNIT = re.compile(r"[A-Za-z0-9_@.:-]+\.(?:timer|service)\Z")
PROPERTIES = ("Id,LoadState,ActiveState,UnitFileState,ExecMainStartTimestamp,"
              "LastTriggerUSec,NextElapseUSecRealtime,Result,ActiveEnterTimestamp")
JOURNAL_EVENTS = {
    "7d4958e842da4a758f6c1cdc7b36dcc5": ("starting", "Service starting"),
    "39f53479d3a045ac8e11786248231fbf": ("success", "Service started"),
    "be02cf6855d2428ba40df7e9d022f03d": ("failed", "Service failed"),
    "9d1aaa27d60140bd96365438aad20286": ("stopped", "Service stopped"),
    "de5b426a63be47a7b6ac3eaac82e2f6f": ("stopping", "Service stopping"),
}


def run_quietly(argv, *, input=None, env=None):
    # None of the CLI's output (including a freshly registered token) reaches
    # the journal, an exception message, the browser, or the host logger.
    try:
        return subprocess.run(argv, input=input, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, text=True, errors="replace",
                              env={**(os.environ if env is None else env), "LC_ALL": "C", "TZ": "UTC"}, timeout=15, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(argv, 127, stdout="")


def change_source(record, op, runner=run_quietly):
    argv = ["nexus", "source", op, record["source"]]
    if runner is run_quietly:
        argv[0] = bus_context(record)["nexus_cli"]
        result = runner(argv, env=operator_environment(record))
    else:
        result = runner(argv)
    if result.returncode:
        raise ValueError("Could not update the registered Nexus source.")


def timestamp(value):
    if not value or value in ("n/a", "0", "infinity"):
        return None
    try:
        return datetime.fromisoformat(value).astimezone().isoformat()
    except ValueError:
        pass
    try:
        parsed = datetime.strptime(value[:23], "%a %Y-%m-%d %H:%M:%S")
        if value.endswith((" UTC", " GMT")):
            return parsed.replace(tzinfo=timezone.utc).isoformat()
        return parsed.astimezone().isoformat()
    except ValueError:
        return None


def _small_text(path, limit):
    try:
        if not stat.S_ISREG(path.stat().st_mode):
            return ""
        with path.open("rb") as stream:
            raw = stream.read(limit + 1)
        if len(raw) > limit or b"\0" in raw:
            return ""
        return raw.decode(errors="replace")
    except (OSError, ValueError):
        return ""


def _setting(body, key):
    matches = re.findall(r"^" + key + r"=(.*)$", body, re.M)
    return matches[-1].strip() if matches else ""


def _nexus_job(command, working_dir=""):
    """Recognize direct calls and bounded, local command wrappers without running them."""
    try:
        words = shlex.split(command)
    except ValueError:
        return False, None, False
    if not words:
        return False, None, False
    words = [w.replace("%h", str(Path.home())) for w in words]
    bodies = [command]
    working = Path(working_dir.replace("%h", str(Path.home()))).expanduser()
    for word in words[:12]:
        path = Path(word)
        if not path.is_absolute() and working.is_absolute():
            path = working / path
        if path.is_absolute():
            bodies.append(_small_text(path, 256 * 1024))
    corpus = "\n".join(bodies)
    nexus_name = re.search(r"\bnexus\b", corpus, re.I)
    bus_op = re.search(r"\b(?:notify|push|send|publish)\b", corpus)
    # Named Nexus maintenance scripts may be moved or offline during a scan.
    named = any(Path(w).stem.startswith("nexus-") and Path(w).suffix in (".sh", ".py", ".js")
                for w in words[:4])
    if not ((nexus_name and bus_op) or named):
        return False, None, False
    label = r"([A-Za-z0-9][\w.:-]{0,95})"
    target = None
    for pattern in (r"--(?:target|to)[= ]+[\"']?" + label,
                    r"--target[\"']\s*,\s*(?:default\s*=\s*)?[\"']" + label,
                    r"^TARGET\s*=\s*[\"']" + label):
        match = re.search(pattern, corpus, re.M)
        if match:
            target = match[1]
            break
    return True, target, bool(re.search(r"(?:^|/)nexus\s+notify\b", command))


class SystemdAdapter:
    def __init__(self, unit_dir=None, runner=None):
        config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
        self.unit_dir = Path(unit_dir or config / "systemd/user")
        self.runner = runner or run_quietly
        self.use_manager_paths = unit_dir is None

    def checked(self, argv, action):
        if self.runner(argv).returncode:
            raise ValueError(f"Could not {action}.")

    def control(self, *args):
        self.checked(["systemctl", "--user", *args], "apply the user service change")

    def states(self, units):
        names = sorted(set(units))
        if not names:
            return {}
        result = self.runner(["systemctl", "--user", "show", "--property=" + PROPERTIES, "--", *names])
        records = []
        for block in result.stdout.strip().split("\n\n"):
            records.append(dict(line.split("=", 1) for line in block.splitlines() if "=" in line))
        return {r["Id"]: r for r in records if r.get("Id") and r.get("LoadState") != "not-found"}

    def _roots(self):
        if self.use_manager_paths:
            paths = self.runner(["systemd-analyze", "--user", "unit-paths"])
            if paths.returncode == 0:
                roots = [Path(line) for line in paths.stdout.splitlines() if Path(line).is_absolute()]
                if roots:
                    return roots
        return [self.unit_dir]

    def discover(self):
        found = []
        services = {}
        roots = self._roots()
        units = {}
        for root in roots:
            for path in root.glob("*"):
                if UNIT.fullmatch(path.name):
                    units.setdefault(path.name, path)

        def effective_unit(path):
            base = _small_text(path, 65536)
            if not base:
                return ""  # A mask also shadows a lower-priority definition.
            overrides = {}
            for root in roots:
                for part in (root / (path.name + ".d")).glob("*.conf"):
                    overrides.setdefault(part.name, part)
            return "\n".join([base, *(_small_text(overrides[key], 65536) for key in sorted(overrides))])

        for timer in sorted(path for path in units.values() if path.suffix == ".timer"):
            body = effective_unit(timer)
            if not body:
                continue
            unit = _setting(body, "Unit") or timer.with_suffix(".service").name
            if UNIT.fullmatch(unit):
                services.setdefault(unit, []).append((timer.name, body))
        for path in sorted(path for path in units.values() if path.suffix == ".service"):
            body = effective_unit(path)
            if body.startswith("# Lens Nexus loop "):
                continue
            command = _setting(body, "ExecStart")
            matched, target, reminder = _nexus_job(command, _setting(body, "WorkingDirectory"))
            if not matched:
                continue
            for activation, timer in services.get(path.name, [(path.name, "")]):
                schedule = _setting(timer, "OnCalendar") or next(
                    (line for line in timer.splitlines() if re.match(r"On\w+Sec=", line)), None)
                kind = "reminder" if reminder else "script" if timer else "watcher"
                found.append(dict(id="systemd:" + activation, name=path.stem, origin="systemd",
                                  kind=kind, target=target, unit=activation, schedule=schedule,
                                  _service=path.name))
        cron = self.runner(["crontab", "-l"])
        for line in dict.fromkeys(cron.stdout.splitlines() if cron.returncode == 0 else []):
            value = line.strip()
            if not value or value.startswith("#"):
                continue
            parts = value.split(None, 1 if value.startswith("@") else 5)
            if len(parts) != (2 if value.startswith("@") else 6):
                continue
            command = parts[-1]
            matched, target, reminder = _nexus_job(command)
            if matched:
                digest = hashlib.sha256(value.encode()).hexdigest()[:24]
                words = shlex.split(command)
                script = next((Path(w).name for w in words if re.fullmatch(
                    r"[\w/.-]+\.(?:sh|py|js)", w)), None)
                found.append(dict(id="cron:" + digest, name=script or "Nexus cron job", origin="cron",
                                  kind="reminder" if reminder else "script", unit=None,
                                  target=target, schedule=" ".join(parts[:-1]), _service=None))
        return found

    def history(self, service):
        # MESSAGE can contain arbitrary child stdout, command lines, and secrets.
        # Request only service-manager event IDs and map them to our own labels.
        result = self.runner(["journalctl", "--user", "-u", service, "--no-pager", "-r",
                              "-n", "60", "-o", "json",
                              "--output-fields=MESSAGE_ID,__REALTIME_TIMESTAMP,USER_UNIT",
                              *["MESSAGE_ID=" + key for key in JOURNAL_EVENTS]])
        if result.returncode:
            raise ValueError("The user service journal is unavailable.")
        entries = []
        for line in result.stdout.splitlines():
            try:
                record = json.loads(line)
                event = JOURNAL_EVENTS.get(str(record.get("MESSAGE_ID", "")).lower())
                if not event or record.get("USER_UNIT", service) != service:
                    continue
                at = datetime.fromtimestamp(int(record["__REALTIME_TIMESTAMP"]) / 1e6, timezone.utc)
                entries.append(dict(at=at.isoformat(), result=event[0], message=event[1]))
            except (ValueError, TypeError, AttributeError, KeyError, OverflowError, OSError):
                continue
        return entries[:20]


def status(row, states):
    if row["origin"] == "cron":
        return dict(enabled=True, last_run=None, next_run=None, result=None, attention=None)
    activation = states.get(row["unit"], {})
    service = states.get(row["_service"], {})
    enabled = None
    if activation:
        enabled = activation.get("ActiveState") in ("active", "activating", "reloading") or (
            activation.get("UnitFileState") in ("enabled", "enabled-runtime"))
    started = timestamp(service.get("ExecMainStartTimestamp"))
    last = started or timestamp(activation.get("LastTriggerUSec"))
    following = timestamp(activation.get("NextElapseUSecRealtime")) if enabled else None
    outcome = service.get("Result")
    if outcome == "success" and not started:
        outcome = None
    if service.get("ActiveState") == "failed" or outcome not in (None, "success"):
        attention = "Last run failed"
    elif enabled and following and datetime.fromisoformat(following).timestamp() < datetime.now().timestamp() - 60:
        attention = "Scheduled run is overdue"
    elif not activation and row["origin"] == "managed":
        attention = "User unit unavailable"
    elif enabled and activation.get("ActiveState") == "inactive" and (
        row["kind"] == "watcher" or row["unit"].endswith(".timer")
    ):
        attention = "Enabled unit is inactive"
    else:
        attention = None
    if row.get("kind") == "watcher" and service.get("ActiveState") == "active":
        outcome = "listening"
    return dict(enabled=enabled, last_run=last, next_run=following, result=outcome, attention=attention)
