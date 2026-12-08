"""Nexus plugin command boundary for operator-managed loops on this machine."""
import asyncio
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool

from lens.plugin import PluginCommandError
from .loop_platform import PlatformLoops

LOOPS_CHANGED_STREAM = "nexus:fleet"


Scheduler = Literal["systemd", "in-process"]
Kind = Literal["script", "reminder", "watcher"]


class LoopModel(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class LoopDraft(LoopModel):
    name: str
    kind: Kind
    target: str | None = None
    delivery: Literal["quiet", "wake"]
    schedule: str | None
    command: str
    project: str | None = None


class RunState(LoopModel):
    id: str
    unit: str | None
    enabled: bool | None
    last_run: str | None
    next_run: str | None
    result: str | None
    attention: str | None


class ManagedLoop(LoopDraft, RunState):
    origin: Literal["managed"]
    scheduler: Scheduler
    made_by: str
    changed_at: str | None


class DiscoveredLoop(RunState):
    origin: Literal["systemd", "cron"]
    name: str
    kind: Kind
    target: str | None
    schedule: str | None


class LoopList(LoopModel):
    scheduler: Scheduler
    companion_ready: bool
    loops: list[ManagedLoop]
    candidates: list[DiscoveredLoop]


class RunEntry(LoopModel):
    at: str
    result: str
    message: str


class LoopLog(LoopModel):
    entries: list[RunEntry]


class LoopScope(LoopModel):
    gateway_url: str | None = Field(default=None, alias="gatewayUrl")
    project: str | None = None
    targets: list[str] = Field(default_factory=list)


class SaveLoop(LoopModel):
    draft: LoopDraft
    loop_id: str | None = Field(default=None, alias="loopId")


class LoopId(LoopModel):
    loop_id: str = Field(alias="loopId")


class ToggleLoop(LoopId):
    enabled: StrictBool


class LoopReceipt(LoopModel):
    id: str


async def _call(action, *args):
    # systemctl, local IPC, and sqlite locks must never block the bridge loop.
    try:
        return await asyncio.to_thread(action, *args)
    except ValueError as exc:
        # Adapter validation errors are operator-facing, with no raw CLI output.
        raise PluginCommandError(str(exc)) from None
    except OSError:
        raise PluginCommandError("Could not access the local loop scheduler or its files.") from None


class LoopCommands:
    def __init__(self, local_gateway, service=None):
        self.local_gateway = local_gateway
        self.service = service or PlatformLoops()

    async def loops_list(self, body: LoopScope) -> LoopList:
        targets = ()
        if body.project and body.targets and body.gateway_url:
            local = self.local_gateway()
            if isinstance(local, str) and local.rstrip("/") == body.gateway_url.rstrip("/"):
                targets = body.targets
        return LoopList.model_validate(await _call(self.service.snapshot, body.project, targets))

    @staticmethod
    def _emit_changed(app_handle: Any, loop_id: str | None = None) -> None:
        if app_handle is None:
            return
        emit = getattr(app_handle, "emit", None)
        if callable(emit):
            emit(LOOPS_CHANGED_STREAM, {"kind": "loops_changed", "loopId": loop_id})

    async def loops_save(self, body: SaveLoop, app_handle: Any = None) -> LoopReceipt:
        receipt = LoopReceipt.model_validate(await _call(self.service.save, body.draft.model_dump(), body.loop_id))
        self._emit_changed(app_handle, receipt.id)
        return receipt

    async def loops_set_enabled(self, body: ToggleLoop, app_handle: Any = None) -> LoopReceipt:
        receipt = LoopReceipt.model_validate(await _call(self.service.set_enabled, body.loop_id, body.enabled))
        self._emit_changed(app_handle, receipt.id)
        return receipt

    async def loops_run(self, body: LoopId, app_handle: Any = None) -> LoopReceipt:
        receipt = LoopReceipt.model_validate(await _call(self.service.run_now, body.loop_id))
        self._emit_changed(app_handle, receipt.id)
        return receipt

    async def loops_delete(self, body: LoopId, app_handle: Any = None) -> LoopReceipt:
        receipt = LoopReceipt.model_validate(await _call(self.service.delete, body.loop_id))
        self._emit_changed(app_handle, receipt.id)
        return receipt

    async def loops_history(self, body: LoopId) -> LoopLog:
        return LoopLog(entries=await _call(self.service.history, body.loop_id))
