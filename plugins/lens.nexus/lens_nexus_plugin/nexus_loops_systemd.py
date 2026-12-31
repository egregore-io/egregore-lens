"""Linux userland adapter. Discovery never invokes a discovered command."""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shlex
import shutil
import stat
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from .job_facts import (
    declared_condition,
    declared_text,
    message_source,
    plain_sentence,
    script_label,
    sends_messages,
    serves_web_page,
    shell_value,
)
from .nexus_loops_runner import bus_context, loop_environment
from .nexus_sdk_jobs import (
    canonical_target,
    format_plain_schedule,
    humanize_unit_name,
    resolve_owner,
)

UNIT = re.compile(r"[A-Za-z0-9_@.:-]+\.(?:timer|service)\Z")
logger = logging.getLogger(__name__)
PROPERTIES = ("Id,LoadState,ActiveState,UnitFileState,ExecMainStartTimestamp,"
              "LastTriggerUSec,NextElapseUSecRealtime,Result,ActiveEnterTimestamp,"
              "InactiveEnterTimestamp")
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
    except (OSError, subprocess.TimeoutExpired) as exc:
        # Log only program basename and error class; never argv arguments or output.
        prog = os.path.basename(str(argv[0])) if argv else "unknown"
        err_kind = type(exc).__name__
        logger.warning("[loops.subprocess.failed] prog=%s error_type=%s", prog, err_kind)
        try:
            from lens.trace_context import emit_lens_nexus_event

            emit_lens_nexus_event(
                event="loops.subprocess.failed",
                level="warn",
                component="lens.nexus.loops",
                outcome="timeout" if isinstance(exc, subprocess.TimeoutExpired) else "fail",
                summary=f"loops subprocess failed ({prog}: {err_kind})",
                data={"prog": prog, "error_type": err_kind},
            )
        except Exception:
            pass
        return subprocess.CompletedProcess(argv, 127, stdout="")


def change_source(record, op, runner=run_quietly):
    from lens import desktop_proof

    context = bus_context(record)
    if desktop_proof.is_desktop_backend():
        return desktop_proof.change_loop_source(
            Path(context["nexus_home"]), record["id"], record["source"], op,
        )
    cli = context["nexus_cli"]
    argv = [cli, "source", op, record["source"]]
    if runner is run_quietly:
        result = runner(argv, env=loop_environment(record))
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


def _answers_from_afar(path, mounts=Path("/proc/self/mounts")):
    """Whether a path lies in a folder another computer or program answers for.

    Such a folder can stop answering, and a read there then never returns. The
    mount table is read instead of the path itself, which would already wait.
    A home that lives in such a folder stays readable.
    """
    try:
        table = mounts.read_text(errors="replace").splitlines()
    except OSError:
        return False

    def mount_of(target):
        best = ("", "")
        for line in table:
            parts = line.split()
            if len(parts) < 3:
                continue
            place = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), parts[1])
            if (target == place or target.startswith(place.rstrip("/") + "/")) and len(place) >= len(best[0]):
                best = (place, parts[2])
        return best

    place, kind = mount_of(os.path.normpath(path))
    # "fuseblk" is a local disk.
    remote = kind == "fuse" or kind.startswith(("fuse.", "nfs", "smb")) or kind in ("cifs", "9p", "afs", "ceph", "autofs")
    return remote and place != mount_of(str(Path.home()))[0]


def _small_text(path, limit):
    if _answers_from_afar(path):
        return ""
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


def _program_text(command, working_dir=""):
    """Return the command with the text of its local programs, and whether one was read."""
    try:
        words = shlex.split(command)
    except ValueError:
        return command, False
    words = [w.replace("%h", str(Path.home())) for w in words]
    bodies = [command]
    working = Path(working_dir.replace("%h", str(Path.home()))).expanduser()
    for word in words[:12]:
        path = Path(word)
        if not path.is_absolute() and working.is_absolute():
            path = working / path
        if path.is_absolute():
            bodies.append(_small_text(path, 256 * 1024))
    return "\n".join(bodies), any(bodies[1:])


def _job_target(corpus):
    label = r"([A-Za-z0-9][\w.:-]{0,95})"
    for pattern in (r"--(?:target|to)[= ]+[\"']?" + label,
                    r"--target[\"']\s*,\s*(?:default\s*=\s*)?[\"']" + label,
                    r"^(?:(?:const|let|var)\s+)?TARGET\s*=\s*[\"']" + label):
        for match in re.finditer(pattern, corpus, re.M):
            target = canonical_target(match[1])
            if target:
                return target
    # A shell program that fills in several recipients has no single one to show.
    named = set(re.findall(r"--target[= ]+[\"']?((?:agent|thread):)?\$\{?(\w+)", corpus))
    if len(named) == 1:
        prefix, name = named.pop()
        value = shell_value(corpus, name)
        return canonical_target(prefix + value) if value else None
    return None


def _nexus_job(command, working_dir=""):
    """Recognize direct calls and bounded, local command wrappers without running them."""
    try:
        words = shlex.split(command)
    except ValueError:
        return False, None, False
    if not words:
        return False, None, False
    corpus, _ = _program_text(command, working_dir)
    nexus_name = re.search(r"\bnexus\b", corpus, re.I)
    bus_op = re.search(r"\b(?:notify|push|send|publish)\b", corpus)
    # Named Nexus maintenance scripts may be moved or offline during a scan.
    named = any(Path(w).stem.startswith("nexus-") and Path(w).suffix in (".sh", ".py", ".js")
                for w in words[:4])
    if not ((nexus_name and bus_op) or named):
        return False, None, False
    return True, _job_target(corpus), bool(re.search(r"(?:^|/)nexus\s+notify\b", command))


def _job_facts(command, working_dir, stem, target, reminder, service_body="", timer_body="", timed=False):
    """What the unit and its program declare; anything not written down stays None."""
    corpus, program_read = _program_text(command, working_dir)
    source, declared = message_source(corpus)
    page = serves_web_page(corpus)
    sends = sends_messages(corpus)

    def declared_line(key):
        return _setting(service_body, key) or _setting(timer_body, key)

    source_label = declared_text(declared_line("X-Job-Source"))
    # An always-on program listens when it names what it watches, or tells its
    # target under a source of its own. A web page only speaks when it is used.
    listens = None if timed else bool(source_label or (target and declared and not page))
    if listens is False and page:
        source, declared = None, True
    return dict(
        description=plain_sentence(_setting(service_body, "Description"), stem),
        source_label=source_label,
        listens=listens,
        condition=declared_condition(declared_line("X-Job-Condition")),
        script=None if reminder else script_label(command),
        tells="target" if target else "nobody" if program_read and not sends else "unknown",
        _source=source,
        _source_by_name=None if declared else stem,
    )


def adopted_program_listens(command, working_dir, target):
    """The same reading for an always-on program Nexus has taken over."""
    return _job_facts(command, working_dir or "", "", target, False)["listens"]


def _extract_reminder_message(command: str) -> str | None:
    """Extract the plain reminder text from a `nexus notify ... <message>` ExecStart line."""
    try:
        words = shlex.split(command)
    except ValueError:
        return None
    if len(words) < 3 or Path(words[0]).stem.lower() != "nexus" or words[1] != "notify":
        return None
    value_flags = {"--target", "--to", "--source", "--summary", "--priority", "--project", "-t", "-s"}
    bool_flags = {"--stdin", "--json", "--quiet", "--wake"}
    positional: list[str] = []
    idx = 2
    while idx < len(words):
        tok = words[idx]
        if tok == "--":
            positional.extend(words[idx + 1:])
            break
        if tok in bool_flags:
            if tok == "--stdin":
                return None
            idx += 1
            continue
        if any(tok.startswith(f + "=") for f in value_flags):
            idx += 1
            continue
        if tok in value_flags:
            idx += 2
            continue
        if tok.startswith("-"):
            idx += 1
            continue
        positional.append(tok)
        idx += 1
    text = " ".join(positional).strip()
    return text or None


def _expand_systemd_home(value: str) -> str:
    return value.replace("%h", str(Path.home())).strip()


def _timer_schedule(timer_body: str) -> str | None:
    if not timer_body:
        return None
    on_cal = _setting(timer_body, "OnCalendar")
    if on_cal:
        return on_cal
    for line in timer_body.splitlines():
        if re.match(r"On(?:Unit)?ActiveSec=", line):
            return line
    return next((line for line in timer_body.splitlines() if re.match(r"On\w+Sec=", line)), None)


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
                schedule = _timer_schedule(timer)
                kind = "reminder" if reminder else "script" if timer else "watcher"
                owner_kind, owner_id = resolve_owner(None, None, target)
                facts = _job_facts(command, _setting(body, "WorkingDirectory"), path.stem,
                                   target, reminder, body, timer, timed=bool(timer))
                found.append(dict(facts, id="systemd:" + activation, name=path.stem, origin="systemd",
                                  kind=kind, target=target, unit=activation, schedule=schedule,
                                  owner_kind=owner_kind, owner_id=owner_id,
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
                owner_kind, owner_id = resolve_owner(None, None, target)
                facts = _job_facts(command, "", Path(script).stem if script else "", target, reminder,
                                   timed=True)
                found.append(dict(facts, id="cron:" + digest, name=script or "Nexus cron job", origin="cron",
                                  kind="reminder" if reminder else "script", unit=None,
                                  target=target, schedule=" ".join(parts[:-1]),
                                  owner_kind=owner_kind, owner_id=owner_id,
                                  _service=None))
        # A source two programs share says nothing about either of them.
        sources = [(row["_service"] or row["id"], row["_source"]) for row in found if row["_source"]]
        for row in found:
            own = row["_service"] or row["id"]
            if any(source == row["_source"] and other != own for other, source in sources):
                row["_source"] = None
        return found

    def latest_journal_states(self, services):
        """Return latest terminal journald service-manager state for reloaded oneshot units."""
        out = {}
        for service in sorted(set(s for s in services if s)):
            result = self.runner([
                "journalctl", "--user", "-u", service, "--no-pager", "-r",
                "-n", "10", "-o", "json",
                "--output-fields=MESSAGE_ID,__REALTIME_TIMESTAMP,USER_UNIT",
                "MESSAGE_ID=39f53479d3a045ac8e11786248231fbf",
                "MESSAGE_ID=be02cf6855d2428ba40df7e9d022f03d",
            ])
            if result.returncode:
                continue
            for line in result.stdout.splitlines():
                try:
                    record = json.loads(line)
                    event = JOURNAL_EVENTS.get(str(record.get("MESSAGE_ID", "")).lower())
                    if not event or record.get("USER_UNIT", service) != service:
                        continue
                    at = datetime.fromtimestamp(int(record["__REALTIME_TIMESTAMP"]) / 1e6, timezone.utc)
                    out[service] = {"result": event[0], "at": at.isoformat()}
                    break
                except (ValueError, TypeError, AttributeError, KeyError, OverflowError, OSError):
                    continue
        return out

    def inspect_discovered(self, candidate_id: str, *, project: str | None = None):
        """Build an SDK job adoption plan for a discovered systemd or cron job."""
        if candidate_id.startswith("systemd:"):
            activation = candidate_id[len("systemd:"):]
            if not UNIT.fullmatch(activation):
                raise ValueError("Invalid discovered unit identifier.")
            roots = self._roots()
            units = {}
            for root in roots:
                for path in root.glob("*"):
                    if UNIT.fullmatch(path.name):
                        units.setdefault(path.name, path)
            act_path = units.get(activation)
            if act_path is None:
                raise ValueError("Discovered unit is no longer present on this machine.")

            def effective_unit(path):
                base = _small_text(path, 65536)
                if not base:
                    return ""
                overrides = {}
                for root in roots:
                    for part in (root / (path.name + ".d")).glob("*.conf"):
                        overrides.setdefault(part.name, part)
                return "\n".join([base, *(_small_text(overrides[k], 65536) for k in sorted(overrides))])

            timer_body = ""
            if activation.endswith(".timer"):
                timer_body = effective_unit(act_path)
                svc_name = _setting(timer_body, "Unit") or act_path.with_suffix(".service").name
                svc_path = units.get(svc_name)
                if svc_path is None:
                    raise ValueError("Backing service unit could not be found.")
            else:
                svc_name = activation
                svc_path = act_path

            svc_body = effective_unit(svc_path)
            if not svc_body or svc_body.startswith("# Lens Nexus loop "):
                raise ValueError("This unit cannot be adopted.")
            raw_command = _setting(svc_body, "ExecStart")
            raw_workdir = _setting(svc_body, "WorkingDirectory")
            matched, target, is_reminder = _nexus_job(raw_command, raw_workdir)
            if not matched:
                raise ValueError("This unit is not a recognized Nexus job.")
            raw_schedule = _timer_schedule(timer_body) if timer_body else None
            plain_schedule = format_plain_schedule(raw_schedule) if raw_schedule else None
            reminder_text = _extract_reminder_message(raw_command) if is_reminder else None
            if reminder_text and plain_schedule:
                kind = "reminder"
                command = reminder_text
                delivery = "wake" if target else "quiet"
            elif plain_schedule:
                kind = "script"
                command = _expand_systemd_home(raw_command)
                delivery = "quiet"
            else:
                kind = "watcher"
                command = _expand_systemd_home(raw_command)
                delivery = "quiet"
            working_dir = _expand_systemd_home(raw_workdir) if raw_workdir else None
            owner_kind, owner_id = resolve_owner(None, None, target)
            states = self.states([activation, svc_name])
            act_state = states.get(activation, {})
            enabled = True
            if act_state:
                enabled = act_state.get("ActiveState") in ("active", "activating", "reloading") or (
                    act_state.get("UnitFileState") in ("enabled", "enabled-runtime")
                )
            unit_paths = []
            resolved_dir = self.unit_dir.resolve()
            for candidate_path in (act_path, svc_path):
                if candidate_path not in unit_paths and not candidate_path.is_symlink():
                    try:
                        if candidate_path.resolve().is_relative_to(resolved_dir):
                            unit_paths.append(candidate_path)
                    except OSError:
                        pass
            draft = {
                "name": humanize_unit_name(svc_path.stem, target),
                "kind": kind,
                "target": target,
                "delivery": delivery,
                "schedule": plain_schedule,
                "command": command,
                "project": project,
                "owner_kind": owner_kind,
                "owner_id": owner_id,
                "allowed_actors": [],
                "working_dir": working_dir,
                "adopted_from": candidate_id,
            }
            return {
                "origin": "systemd",
                "candidate_id": candidate_id,
                "activation": activation,
                "service": svc_name,
                "stem": svc_path.stem,
                "unit_paths": unit_paths,
                "enabled": enabled,
                "draft": draft,
            }

        if candidate_id.startswith("cron:"):
            digest = candidate_id[len("cron:"):]
            cron = self.runner(["crontab", "-l"])
            if cron.returncode != 0:
                raise ValueError("Could not read crontab entries.")
            raw_lines = cron.stdout.splitlines()
            for idx, raw_line in enumerate(raw_lines):
                value = raw_line.strip()
                if not value or value.startswith("#"):
                    continue
                if hashlib.sha256(value.encode()).hexdigest()[:24] != digest:
                    continue
                parts = value.split(None, 1 if value.startswith("@") else 5)
                if len(parts) != (2 if value.startswith("@") else 6):
                    break
                command = parts[-1]
                matched, target, is_reminder = _nexus_job(command)
                if not matched:
                    break
                plain_schedule = format_plain_schedule(" ".join(parts[:-1]))
                reminder_text = _extract_reminder_message(command) if is_reminder else None
                words = shlex.split(command)
                script = next((Path(w).stem for w in words if re.fullmatch(r"[\w/.-]+\.(?:sh|py|js)", w)), None)
                owner_kind, owner_id = resolve_owner(None, None, target)
                draft = {
                    "name": humanize_unit_name(script or "nexus-cron-job", target),
                    "kind": "reminder" if reminder_text else "script",
                    "target": target,
                    "delivery": "wake" if (reminder_text and target) else "quiet",
                    "schedule": plain_schedule,
                    "command": reminder_text or command,
                    "project": project,
                    "owner_kind": owner_kind,
                    "owner_id": owner_id,
                    "allowed_actors": [],
                    "working_dir": None,
                    "adopted_from": candidate_id,
                }
                return {
                    "origin": "cron",
                    "candidate_id": candidate_id,
                    "stem": script or digest,
                    "cron_lines": raw_lines,
                    "cron_index": idx,
                    "enabled": True,
                    "draft": draft,
                }
            raise ValueError("Discovered cron job is no longer present on this machine.")

        raise ValueError("Only discovered systemd or cron jobs can be adopted.")

    def retire_discovered(self, plan: dict, backup_dir: Path) -> Path:
        """Back up and retire an adopted systemd unit or cron line cleanly."""
        backup_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        if plan["origin"] == "systemd":
            backed_up: list[tuple[Path, Path]] = []
            for src in plan["unit_paths"]:
                dst = backup_dir / src.name
                shutil.copy2(src, dst)
                backed_up.append((src, dst))
            try:
                disabled = self.runner(["systemctl", "--user", "disable", "--now", "--", plan["activation"]])
                if disabled.returncode != 0 and plan.get("enabled"):
                    raise ValueError("Could not disable the old systemd unit.")
                if plan["activation"] != plan["service"]:
                    self.runner(["systemctl", "--user", "stop", "--", plan["service"]])
                for src, _ in backed_up:
                    src.unlink(missing_ok=True)
                self.control("daemon-reload")
            except Exception:
                for src, dst in backed_up:
                    if dst.exists() and not src.exists():
                        shutil.copy2(dst, src)
                self.runner(["systemctl", "--user", "daemon-reload"])
                if plan.get("enabled"):
                    self.runner(["systemctl", "--user", "enable", "--now", "--", plan["activation"]])
                raise
            return backup_dir

        if plan["origin"] == "cron":
            original = "\n".join(plan["cron_lines"]) + ("\n" if plan["cron_lines"] else "")
            (backup_dir / "crontab.bak").write_text(original, encoding="utf-8")
            remaining = [line for i, line in enumerate(plan["cron_lines"]) if i != plan["cron_index"]]
            updated = "\n".join(remaining) + ("\n" if remaining else "")
            res = self.runner(["crontab", "-"], input=updated)
            if res.returncode != 0:
                raise ValueError("Could not update crontab while retiring adopted job.")
            return backup_dir

        raise ValueError("Unsupported discovered job origin.")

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


def status(row, states, journal_state=None):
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
    if outcome is None and service.get("ActiveState") != "failed" and isinstance(journal_state, dict):
        if journal_state.get("result") == "failed":
            outcome = "failed"
            last = last or journal_state.get("at")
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
    running = service.get("ActiveState") in ("active", "activating", "reloading") if service else None
    since = timestamp(service.get("ActiveEnterTimestamp" if running else "InactiveEnterTimestamp"))
    return dict(enabled=enabled, last_run=last, next_run=following, result=outcome, attention=attention,
                running=running, since=since)
