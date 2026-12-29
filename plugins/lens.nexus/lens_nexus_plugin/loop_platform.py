"""Choose a scheduler for loops. Per D-104, new and adopted jobs use the portable SDK scheduler."""
from datetime import datetime, timezone
import sys

from .loop_programs import program_name, program_path, write_program
from .nexus_loops import ID, LoopService
from .nexus_loops_fallback import FallbackLoopService
from .nexus_loops_systemd import run_quietly
from .loop_companion import companion_ready
from .nexus_sdk_jobs import require_manage_job


class LaunchdLoopService:
    """Reserved native adapter for per-user LaunchAgents."""
    @staticmethod
    def available():
        return False


class WindowsTaskLoopService:
    """Reserved native adapter for Windows Task Scheduler."""
    @staticmethod
    def available():
        return False


class PlatformLoops:
    def __init__(self, state_dir=None, systemd=None, platform=None):
        self.linux = LoopService(state_dir=state_dir, adapter=systemd)
        runner = systemd.runner if systemd is not None else run_quietly
        self.fallback = FallbackLoopService(self.linux.state_dir / "in-process", runner=runner)
        self.platform = platform or sys.platform

    def _native(self):
        # D-104: new and adopted jobs run on the portable Nexus SDK scheduler
        # (FallbackLoopService + daemon companion) rather than per-job systemd timers.
        return None

    def snapshot(self, project=None, targets=(), *, actor=None):
        data = self.fallback.snapshot(project, targets, actor=actor)
        ready = companion_ready(self.fallback.state_dir)
        for row in data["loops"]:
            if row["enabled"] and not ready and not row["attention"]:
                row["attention"] = "Nexus loops companion is offline"
        if self.platform.startswith("linux"):
            # Legacy managed systemd manifests and unadopted machine units remain visible.
            linux = self.linux.snapshot(project, targets, actor=actor)
            data["loops"].extend(linux["loops"])
            data["candidates"] = linux["candidates"]
        data["scheduler"] = "in-process"
        data["companion_ready"] = ready
        return data

    def _owner(self, loop_id):
        if self.fallback.owns(loop_id):
            return self.fallback
        if self.platform.startswith("linux") and self.linux.owns(loop_id):
            return self.linux
        raise ValueError("Only a loop created here can be changed.")

    def program(self, loop_id):
        """Where a loop's program lives, and its manifest."""
        owner = self._owner(loop_id)
        if owner is self.fallback:
            return owner.state_dir, owner._record(loop_id)
        record = owner._read(loop_id)
        return owner.state_dir, {**record, "program_name": program_name(record)}

    def write_missing_programs(self):
        """Give loops from before this scheme their own program. Nothing is registered."""
        written = []
        for record in self.fallback.records():
            if not program_path(self.fallback.state_dir, record["id"]).is_file():
                write_program(self.fallback.state_dir, record)
                written.append(record["id"])
        if self.platform.startswith("linux") and self.linux.state_dir.is_dir():
            for path in sorted(self.linux.state_dir.glob("*.json")):
                if ID.fullmatch(path.stem) and not program_path(self.linux.state_dir, path.stem).is_file():
                    # Saving unchanged also points the loop's unit at its own program.
                    self.linux.save(self.linux._read(path.stem), path.stem)
                    written.append(path.stem)
        return written

    def save(self, draft, loop_id=None, *, actor=None):
        owner = self._owner(loop_id) if loop_id is not None else self.fallback
        return owner.save(draft, loop_id, actor=actor)

    def set_enabled(self, loop_id, enabled, *, actor=None):
        return self._owner(loop_id).set_enabled(loop_id, enabled, actor=actor)

    def run_now(self, loop_id, *, actor=None):
        owner = self._owner(loop_id)
        if owner is self.fallback and not companion_ready(owner.state_dir):
            raise ValueError("The Nexus loops companion must be running to run this loop.")
        return owner.run_now(loop_id, actor=actor)

    def delete(self, loop_id, *, actor=None):
        return self._owner(loop_id).delete(loop_id, actor=actor)

    def adopt(self, candidate_id, *, project=None, actor=None, owner_id=None):
        if not self.platform.startswith("linux"):
            raise ValueError("Adopting discovered machine units is only supported on Linux.")
        plan = self.linux.adapter.inspect_discovered(candidate_id, project=project)
        require_manage_job(plan["draft"], actor)
        if owner_id is not None:
            plan["draft"]["owner_kind"] = "agent"
            plan["draft"]["owner_id"] = owner_id
            try:
                require_manage_job(plan["draft"], actor)
            except ValueError:
                raise ValueError("You can't adopt this job for that owner") from None
        # Keep the new SDK job disabled until the old systemd unit/cron entry is
        # retired so always-on services never collide on TCP ports and timers never double-fire.
        created = self.fallback.save(
            plan["draft"],
            actor=actor,
            initial_enabled=False,
            creator={"kind": "unknown", "id": "unknown", "name": "Unknown"},
        )
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        safe_stem = "".join(c if c.isalnum() or c in "-_" else "_" for c in str(plan.get("stem") or "unit"))[:80]
        backup_dir = self.fallback.state_dir / "retired-units" / f"{stamp}-{safe_stem}-{created['id'][:8]}"
        try:
            self.linux.adapter.retire_discovered(plan, backup_dir)
        except Exception:
            try:
                self.fallback.delete(created["id"])
            except Exception:
                pass
            raise
        if plan["enabled"]:
            self.fallback.set_enabled(created["id"], True, actor=actor)
        return {"id": created["id"], "adopted_from": candidate_id}

    def history(self, loop_id):
        if self.platform.startswith("linux") and loop_id.startswith(("cron:", "systemd:")):
            return self.linux.history(loop_id)
        return self._owner(loop_id).history(loop_id)
