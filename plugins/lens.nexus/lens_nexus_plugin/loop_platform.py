"""Choose a scheduler for new loops. Existing manifests keep their scheduler."""
import sys

from .nexus_loops import LoopService
from .nexus_loops_fallback import FallbackLoopService
from .loop_companion import companion_ready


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
        self.fallback = FallbackLoopService(self.linux.state_dir / "in-process")
        self.platform = platform or sys.platform

    def _native(self):
        if self.platform.startswith("linux"):
            # The manager may be degraded and still accept user units.
            probe = self.linux.adapter.runner(["systemctl", "--user", "show", "--property=Version", "--value"])
            return self.linux if probe.returncode == 0 and probe.stdout.strip() else None
        backend = {"darwin": LaunchdLoopService, "win32": WindowsTaskLoopService}.get(self.platform)
        return backend() if backend and backend.available() else None

    def snapshot(self, project=None, targets=()):
        native = self._native()
        data = self.fallback.snapshot(project, targets)
        ready = companion_ready(self.fallback.state_dir)
        for row in data["loops"]:
            if row["enabled"] and not ready and not row["attention"]:
                row["attention"] = "Nexus loops companion is offline"
        if self.platform.startswith("linux"):
            # Discovery and old manifests remain visible during a manager outage.
            linux = self.linux.snapshot(project, targets)
            data["loops"].extend(linux["loops"])
            data["candidates"] = linux["candidates"]
        data["scheduler"] = "systemd" if native else "in-process"
        data["companion_ready"] = ready
        return data

    def _owner(self, loop_id):
        if self.fallback.owns(loop_id):
            return self.fallback
        if self.platform.startswith("linux") and self.linux.owns(loop_id):
            return self.linux
        raise ValueError("Only a loop created here can be changed.")

    def save(self, draft, loop_id=None):
        owner = self._owner(loop_id) if loop_id is not None else self._native() or self.fallback
        return owner.save(draft, loop_id)

    def set_enabled(self, loop_id, enabled):
        return self._owner(loop_id).set_enabled(loop_id, enabled)

    def run_now(self, loop_id):
        owner = self._owner(loop_id)
        if owner is self.fallback and not companion_ready(owner.state_dir):
            raise ValueError("The Nexus loops companion must be running to run this loop.")
        return owner.run_now(loop_id)

    def delete(self, loop_id):
        return self._owner(loop_id).delete(loop_id)

    def history(self, loop_id):
        if self.platform.startswith("linux") and loop_id.startswith(("cron:", "systemd:")):
            return self.linux.history(loop_id)
        return self._owner(loop_id).history(loop_id)
