"""Nexus plugin command boundary for operator-managed loops on this machine."""
import asyncio
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool

from lens.plugin import PluginCommandError
from .loop_platform import PlatformLoops


Scheduler = Literal["systemd", "in-process"]
Kind = Literal["script", "reminder", "watcher"]
OwnerKind = Literal["person", "agent", "system"]


class LoopModel(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class LoopActor(LoopModel):
    kind: OwnerKind = "agent"
    id: str
    name: str | None = None
    privileged: StrictBool = False


class LoopDraft(LoopModel):
    name: str
    kind: Kind
    target: str | None = None
    delivery: Literal["quiet", "wake"]
    schedule: str | None
    command: str
    project: str | None = None
    owner_kind: OwnerKind | None = None
    owner_id: str | None = None
    allowed_actors: list[str] | None = None
    working_dir: str | None = None
    adopted_from: str | None = None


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
    allowed_actors: list[str] = Field(default_factory=list)
    can_manage: bool = True


class DiscoveredLoop(RunState):
    origin: Literal["systemd", "cron"]
    name: str
    kind: Kind
    target: str | None
    schedule: str | None
    owner_kind: OwnerKind | None = None
    owner_id: str | None = None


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
    actor: LoopActor | None = None


class SaveLoop(LoopModel):
    draft: LoopDraft
    loop_id: str | None = Field(default=None, alias="loopId")
    actor: LoopActor | None = None


class LoopId(LoopModel):
    loop_id: str = Field(alias="loopId")
    actor: LoopActor | None = None


class ToggleLoop(LoopId):
    enabled: StrictBool


class AdoptLoop(LoopModel):
    loop_id: str = Field(alias="loopId")
    project: str | None = None
    actor: LoopActor | None = None


class LoopReceipt(LoopModel):
    id: str


class AdoptReceipt(LoopModel):
    id: str
    adopted_from: str


async def _call(action, *args, **kwargs):
    # systemctl, local IPC, and sqlite locks must never block the bridge loop.
    try:
        return await asyncio.to_thread(action, *args, **kwargs)
    except ValueError as exc:
        # Adapter validation errors are operator-facing, with no raw CLI output.
        raise PluginCommandError(str(exc)) from None
    except OSError:
        raise PluginCommandError("Could not access the local loop scheduler or its files.") from None


def _actor_dict(actor: LoopActor | None) -> dict[str, Any] | None:
    return actor.model_dump() if actor is not None else None


class LoopCommands:
    def __init__(self, local_gateway, service=None, on_changed=None):
        self.local_gateway = local_gateway
        self.service = service or PlatformLoops()
        # T-1170 B1: loop changes go to lens.nexus/agents through the bus.
        self._on_changed = on_changed

    async def loops_list(self, body: LoopScope) -> LoopList:
        targets = ()
        if body.project and body.targets and body.gateway_url:
            local = self.local_gateway()
            if isinstance(local, str) and local.rstrip("/") == body.gateway_url.rstrip("/"):
                targets = body.targets
        actor = _actor_dict(body.actor)
        kwargs = {"actor": actor} if actor is not None else {}
        return LoopList.model_validate(await _call(self.service.snapshot, body.project, targets, **kwargs))

    def _emit_changed(self, app_handle: Any, loop_id: str | None = None) -> None:
        if self._on_changed is not None:
            self._on_changed(loop_id)

    async def loops_save(self, body: SaveLoop, app_handle: Any = None) -> LoopReceipt:
        actor = _actor_dict(body.actor)
        kwargs = {"actor": actor} if actor is not None else {}
        receipt = LoopReceipt.model_validate(await _call(self.service.save, body.draft.model_dump(), body.loop_id, **kwargs))
        self._emit_changed(app_handle, receipt.id)
        return receipt

    async def loops_set_enabled(self, body: ToggleLoop, app_handle: Any = None) -> LoopReceipt:
        actor = _actor_dict(body.actor)
        kwargs = {"actor": actor} if actor is not None else {}
        receipt = LoopReceipt.model_validate(await _call(self.service.set_enabled, body.loop_id, body.enabled, **kwargs))
        self._emit_changed(app_handle, receipt.id)
        return receipt

    async def loops_run(self, body: LoopId, app_handle: Any = None) -> LoopReceipt:
        actor = _actor_dict(body.actor)
        kwargs = {"actor": actor} if actor is not None else {}
        receipt = LoopReceipt.model_validate(await _call(self.service.run_now, body.loop_id, **kwargs))
        self._emit_changed(app_handle, receipt.id)
        return receipt

    async def loops_delete(self, body: LoopId, app_handle: Any = None) -> LoopReceipt:
        actor = _actor_dict(body.actor)
        kwargs = {"actor": actor} if actor is not None else {}
        receipt = LoopReceipt.model_validate(await _call(self.service.delete, body.loop_id, **kwargs))
        self._emit_changed(app_handle, receipt.id)
        return receipt

    async def loops_adopt(self, body: AdoptLoop, app_handle: Any = None) -> AdoptReceipt:
        actor = _actor_dict(body.actor)
        kwargs: dict[str, Any] = {}
        if body.project is not None:
            kwargs["project"] = body.project
        if actor is not None:
            kwargs["actor"] = actor
        receipt = AdoptReceipt.model_validate(await _call(self.service.adopt, body.loop_id, **kwargs))
        self._emit_changed(app_handle, receipt.id)
        return receipt

    async def loops_history(self, body: LoopId) -> LoopLog:
        return LoopLog(entries=await _call(self.service.history, body.loop_id))
