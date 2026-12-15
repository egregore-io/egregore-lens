"""Use the registered plugin wire and private scheduler state through a manager outage."""
import asyncio
import subprocess

import pytest

from lens.plugin import PluginCommandError
from lens.runtime.command import _ipc_wrap, _kwargs_for
from lens_nexus_plugin import backend
from lens_nexus_plugin.loop_commands import LoopCommands
from lens_nexus_plugin.loop_platform import PlatformLoops
from lens_nexus_plugin.nexus_loops_systemd import SystemdAdapter
from .test_nexus_loops import ManagedMachine, reminder


def test_bridge_preserves_scheduler_ownership_and_gateway_scope(tmp_path, monkeypatch):
    machine = ManagedMachine()
    online = True

    def run(argv, **kwargs):
        if "--property=Version" in argv:
            return subprocess.CompletedProcess(argv, 0 if online else 1, "257" if online else "")
        return machine(argv, **kwargs)

    units = tmp_path / "units"
    units.mkdir()
    schedulers = PlatformLoops(tmp_path / "loops", SystemdAdapter(units, run), platform="linux")
    schedulers.fallback.runner = run
    gateway = "http://localhost:9876"
    monkeypatch.setattr(backend, "LoopCommands", lambda _, **kw: LoopCommands(lambda: gateway, schedulers, **kw))
    commands = {}

    class Host:
        def command(self, fn):
            name = f"nexus.{fn.__name__}"
            commands[name] = _ipc_wrap(name, fn)

    backend.register(Host())

    def invoke(name, **args):
        call = commands["nexus.loops_" + name]
        return asyncio.run(call(**_kwargs_for(call, args, None))).model_dump()

    # Legacy systemd-managed project job remains manageable alongside new portable SDK jobs (D-104).
    legacy = schedulers.linux.save(reminder(project="project-a", target="agent:Triage"))["id"]
    machine_wide = invoke("save", draft=reminder(project=None, target="agent:Triage"))["id"]
    linked = dict(project="project-a", targets=["agent:Triage"], gatewayUrl=gateway)
    # Machine-wide (project=None) jobs stay under All jobs, not inside a single project (T-1415).
    assert [row["id"] for row in invoke("list", **linked)["loops"]] == [legacy]
    assert {row["id"] for row in invoke("list")["loops"]} == {legacy, machine_wide}

    online = False
    fallback = invoke("save", draft=reminder(project="project-a"))["id"]
    state = invoke("list", **linked)
    assert state["scheduler"] == "in-process"
    assert {row["id"]: row["scheduler"] for row in state["loops"]} == {legacy: "systemd", fallback: "in-process"}
    assert state["companion_ready"] is False
    with pytest.raises(PluginCommandError, match="companion"):
        invoke("run", loopId=fallback)

    online = True
    invoke("save", loopId=fallback, draft=reminder(project="project-a", schedule="Daily at 3:00 AM"))
    invoke("set_enabled", loopId=fallback, enabled=False)
    state = invoke("list", **linked)
    portable = next(row for row in state["loops"] if row["id"] == fallback)
    assert state["scheduler"] == "in-process" and portable["scheduler"] == "in-process"
    assert portable["schedule"] == "Daily at 3:00 AM"
    assert portable["enabled"] is False
    assert invoke("history", loopId=fallback) == {"entries": []}
    invoke("delete", loopId=fallback)
    invoke("delete", loopId=legacy)
    invoke("delete", loopId=machine_wide)
    assert invoke("list")["loops"] == []


@pytest.mark.parametrize("platform", ["darwin", "win32"])
def test_native_stubs_route_new_loops_to_the_daemon_companion(tmp_path, platform):
    def forbid(*_args, **_kwargs):
        pytest.fail("Non-Linux scheduler selection called systemctl")

    platform_loops = PlatformLoops(tmp_path, SystemdAdapter(tmp_path / "units", forbid), platform)
    assert platform_loops.snapshot() == {
        "loops": [], "candidates": [], "scheduler": "in-process", "companion_ready": False,
    }


def test_loop_mutations_announce_loops_changed_through_the_bus(tmp_path):
    """T-1170 B1 (replaces the T-1159 nexus:fleet emit test): loop mutations
    announce loops_changed through the plugin's lane publisher, never app_handle."""
    from lens_nexus_plugin.loop_commands import LoopId, SaveLoop, ToggleLoop

    changed: list[str | None] = []
    emitted: list[tuple[str, dict]] = []

    class _Handle:
        def emit(self, event: str, payload: dict) -> None:
            emitted.append((event, payload))

    machine = ManagedMachine()

    def run(argv, **kwargs):
        if "--property=Version" in argv:
            return subprocess.CompletedProcess(argv, 0, "257")
        return machine(argv, **kwargs)

    units = tmp_path / "units"
    units.mkdir()
    service = PlatformLoops(tmp_path / "loops", SystemdAdapter(units, run), platform="linux")
    commands = LoopCommands(lambda: "http://127.0.0.1:4100", service=service, on_changed=changed.append)
    handle = _Handle()

    saved = asyncio.run(commands.loops_save(SaveLoop(draft=reminder()), handle))
    asyncio.run(commands.loops_set_enabled(ToggleLoop(loopId=saved.id, enabled=False), handle))
    asyncio.run(commands.loops_delete(LoopId(loopId=saved.id), handle))

    assert changed == [saved.id, saved.id, saved.id]
    assert emitted == []
