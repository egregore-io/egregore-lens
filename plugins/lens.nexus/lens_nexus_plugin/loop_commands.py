"""Nexus plugin command boundary for operator-managed loops on this machine."""
import asyncio
import logging
import os
import threading
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool

from lens.plugin import PluginCommandError
from . import loop_registration
from .daemon_ipc import DaemonIpcUnavailable
from .job_facts import attach_messages
from .loop_platform import PlatformLoops
from .loop_programs import fingerprint, unit_name, verified_program_sha256
from .nexus_loops_systemd import adopted_program_listens
from .nexus_sdk_jobs import is_durable_agent_id, require_manage_job
from .pending_installs import ensure_pending_installs_job
from .program_authority import OperatorKeyLocked, ProgramUnavailable
from .review_reminder_job import ensure_review_reminder_job, is_review_reminder_job_enabled

logger = logging.getLogger(__name__)
NOTIFICATIONS_TIMEOUT_S = 5.0


Scheduler = Literal["systemd", "in-process"]
Kind = Literal["script", "reminder", "watcher"]
OwnerKind = Literal["person", "agent", "system"]


class LoopModel(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True, populate_by_name=True)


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
    time_zone: str | None = Field(default=None, alias="timeZone")
    weekdays: list[str] | None = None


class RunState(LoopModel):
    id: str
    unit: str | None
    enabled: bool | None
    last_run: str | None
    next_run: str | None
    result: str | None
    attention: str | None
    # Whether its program runs right now, and since when that is so.
    running: bool | None = None
    since: str | None = None
    # An always-on program that watches something and tells what it finds; the
    # others simply run. None for a job with a schedule, or when it is not known.
    listens: bool | None = None


class LoopCreator(LoopModel):
    kind: Literal["person", "agent", "system", "unknown"]
    id: str
    name: str | None = None


class ManagedLoop(LoopDraft, RunState):
    origin: Literal["managed"]
    scheduler: Scheduler
    made_by: str
    created_by: LoopCreator | None = None
    program_name: str
    program_sha256: str | None = None
    authority: Literal["registered", "plain", "unknown"] = "unknown"
    authority_reason: str | None = None
    changed_at: str | None
    allowed_actors: list[str] = Field(default_factory=list)
    can_manage: bool = True


class JobMessage(LoopModel):
    at: str
    text: str
    arrived: bool | None = None


class DiscoveredLoop(RunState):
    origin: Literal["systemd", "cron"]
    name: str
    kind: Kind
    target: str | None
    schedule: str | None
    owner_kind: OwnerKind | None = None
    owner_id: str | None = None
    description: str | None = None
    source_label: str | None = None
    condition: str | None = None
    script: str | None = None
    # Whom it tells: its target, nobody, or somebody the program does not name.
    tells: Literal["target", "nobody", "unknown"] | None = None
    pushed_24h: int | None = None
    pushed_at: list[str] | None = None
    messages: list[JobMessage] | None = None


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


class RegisterLoop(LoopId):
    expected_sha256: str = Field(alias="expectedSha256")


class ToggleLoop(LoopId):
    enabled: StrictBool


class AdoptLoop(LoopModel):
    loop_id: str = Field(alias="loopId")
    project: str | None = None
    actor: LoopActor | None = None
    owner_id: str | None = Field(default=None, alias="ownerId")


class LoopReceipt(LoopModel):
    id: str
    authority: Literal["registered", "plain", "unknown"] = "unknown"
    authority_reason: str | None = None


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
    def __init__(
        self,
        local_gateway,
        service=None,
        on_changed=None,
        known_agent_ids=None,
        *,
        recent_notifications=None,
        seed_builtin_jobs: bool = False,
    ):
        self.local_gateway = local_gateway
        self.service = service or PlatformLoops()
        # B1: loop changes go to lens.nexus/agents through the bus.
        self._on_changed = on_changed
        self._known_agent_ids = known_agent_ids
        self._recent_notifications = recent_notifications
        self._message_sources: frozenset[str] = frozenset()
        self._seed_lock = threading.Lock()
        self._pending_installs_seeded = False
        self._review_reminder_seeded = False
        self._builtin_seeded = False
        self._seed_builtin_jobs = bool(
            seed_builtin_jobs and service is None and os.environ.get("LENS_DISABLE_BUILTIN_JOBS") != "1"
        )
        if self._seed_builtin_jobs:
            from lens.domains.board import hooks as board_hooks

            board_hooks.register_review_reminder_enabled_check(
                lambda: is_review_reminder_job_enabled(self.service)
            )
            threading.Thread(
                target=self._seed_builtin_jobs_sync,
                name="lens-nexus-seed-builtin-jobs",
                daemon=True,
            ).start()

    def _seed_builtin_jobs_sync(self) -> None:
        if not self._seed_builtin_jobs or self._builtin_seeded:
            return
        with self._seed_lock:
            if self._builtin_seeded:
                return
            try:
                self.service.write_missing_programs()
            except Exception as exc:
                logger.warning("Failed to write missing loop programs: %s", exc)
            if not self._pending_installs_seeded:
                try:
                    ensure_pending_installs_job(self.service)
                    self._pending_installs_seeded = True
                except Exception as exc:
                    logger.warning("Failed to seed built-in pending-installs job: %s", exc)
            if not self._review_reminder_seeded:
                try:
                    ensure_review_reminder_job(self.service)
                    self._review_reminder_seeded = True
                except Exception as exc:
                    logger.warning("Failed to seed built-in review-reminder job: %s", exc)
            if self._pending_installs_seeded and self._review_reminder_seeded:
                self._builtin_seeded = True

    async def loops_list(self, body: LoopScope) -> LoopList:
        if self._seed_builtin_jobs and not self._builtin_seeded:
            await asyncio.to_thread(self._seed_builtin_jobs_sync)
        targets = ()
        if body.project and body.targets and body.gateway_url:
            local = self.local_gateway()
            if isinstance(local, str) and local.rstrip("/") == body.gateway_url.rstrip("/"):
                targets = body.targets
        actor = _actor_dict(body.actor)
        kwargs = {"actor": actor} if actor is not None else {}
        data, notifications, known = await asyncio.gather(
            _call(self.service.snapshot, body.project, targets, **kwargs),
            self._read_notifications(),
            loop_registration.authorities(),
        )
        for row in data["loops"]:
            row.update(self._authority(known, row["id"]).fields())
        await asyncio.to_thread(self._read_adopted_programs, data["loops"])
        self._message_sources = attach_messages(data["candidates"], notifications)
        return LoopList.model_validate(data)

    @staticmethod
    def _authority(known, loop_id):
        """A loop Nexus has not met yet runs as a plain system program on first contact."""
        if known is None:
            return loop_registration.UNKNOWN
        return known.get(unit_name(loop_id), loop_registration.Authority("plain"))

    @staticmethod
    def _is_operator(actor: LoopActor | None) -> bool:
        """Lens's own window sends no actor."""
        return actor is None or actor.kind == "person"

    async def _register(
        self,
        loop_id: str,
        *,
        state_dir: Any = None,
        record: dict[str, Any] | None = None,
        expected_fingerprint: dict[str, str] | None = None,
    ) -> loop_registration.Authority:
        if state_dir is None or record is None:
            state_dir, record = await _call(self.service.program, loop_id)
        try:
            await loop_registration.register(
                state_dir,
                record,
                expected_fingerprint=expected_fingerprint,
            )
        except (
            loop_registration.ProgramRevisionChanged,
            OperatorKeyLocked,
            ProgramUnavailable,
            DaemonIpcUnavailable,
        ) as error:
            return loop_registration.Authority("plain", f"Not registered: {error}")
        return loop_registration.Authority("registered")

    async def _drop(
        self,
        loop_id: str,
        *,
        state_dir: Any = None,
        record: dict[str, Any] | None = None,
        expected_fingerprint: dict[str, str] | None = None,
    ) -> bool:
        if state_dir is None or record is None:
            state_dir, record = await _call(self.service.program, loop_id)
        try:
            await loop_registration.drop(
                state_dir,
                record,
                expected_fingerprint=expected_fingerprint,
            )
        except DaemonIpcUnavailable:
            # Nexus compares the program itself, so the edit still ends its authority,
            # but its state remains unknown until Nexus confirms it.
            logger.warning("Could not tell Nexus that loop %s was edited", loop_id)
            return False
        return True

    async def _state(self, loop_id: str) -> str:
        return self._authority(await loop_registration.authorities(), loop_id).state

    @staticmethod
    def _read_adopted_programs(rows: list[dict[str, Any]]) -> None:
        for row in rows:
            if row.get("adopted_from") and row.get("schedule") is None:
                row["listens"] = adopted_program_listens(row["command"], row.get("working_dir"), row.get("target"))

    def message_seen(self, event: dict[str, Any]) -> None:
        """A job has just said something: whoever shows the jobs reads them again."""
        if event.get("kind") == "message" and event.get("from") in self._message_sources:
            self._emit_changed(None)

    async def _read_notifications(self) -> list[dict[str, Any]] | None:
        """The jobs themselves stay readable when Nexus cannot say what they sent."""
        if self._recent_notifications is None:
            return None
        try:
            return await asyncio.wait_for(self._recent_notifications(), NOTIFICATIONS_TIMEOUT_S)
        except Exception as exc:
            logger.warning("Could not read what the jobs sent: %s", type(exc).__name__)
            return None

    def _emit_changed(self, app_handle: Any, loop_id: str | None = None) -> None:
        if self._on_changed is not None:
            self._on_changed(loop_id)

    async def loops_save(self, body: SaveLoop, app_handle: Any = None) -> LoopReceipt:
        actor = _actor_dict(body.actor)
        kwargs = {"actor": actor} if actor is not None else {}
        operator = self._is_operator(body.actor)
        before_fallback = await self._program_hash(body.loop_id) if body.loop_id is not None else None
        state = await self._state(body.loop_id) if body.loop_id is not None else "plain"
        saved = await _call(self.service.save, body.draft.model_dump(exclude_unset=True), body.loop_id, **kwargs)
        saved_fp = saved.get("fingerprint") if isinstance(saved.get("fingerprint"), dict) else None
        saved_state_dir = saved.get("state_dir")
        saved_record = (
            {"id": saved["id"], "program_name": saved["program_name"]}
            if isinstance(saved.get("program_name"), str)
            else None
        )
        before = saved["before_sha256"] if "before_sha256" in saved else before_fallback
        saved_sha = saved_fp["sha256"] if saved_fp is not None else await self._program_hash(saved["id"])
        authority = loop_registration.Authority("plain")
        if body.loop_id is None:
            if operator:
                authority = await self._register(
                    saved["id"],
                    state_dir=saved_state_dir,
                    record=saved_record,
                    expected_fingerprint=saved_fp,
                )
        elif saved_sha == before:
            authority = loop_registration.UNKNOWN if state == "unknown" else loop_registration.Authority(state)
        elif state != "plain":
            dropped = await self._drop(
                saved["id"],
                state_dir=saved_state_dir,
                record=saved_record,
                expected_fingerprint=saved_fp,
            )
            if not dropped:
                authority = loop_registration.UNKNOWN
            elif operator and state == "registered":
                # Editing never adds authority: it only comes back where Nexus had
                # confirmed it and the operator made this edit.
                authority = await self._register(
                    saved["id"],
                    state_dir=saved_state_dir,
                    record=saved_record,
                    expected_fingerprint=saved_fp,
                )
        self._emit_changed(app_handle, saved["id"])
        return LoopReceipt(id=saved["id"], **authority.fields())

    async def _program_hash(self, loop_id: str) -> str | None:
        state_dir, record = await _call(self.service.program, loop_id)
        try:
            return (await asyncio.to_thread(fingerprint, state_dir, record["id"]))["sha256"]
        except OSError:
            return None

    async def loops_register(self, body: RegisterLoop, app_handle: Any = None) -> LoopReceipt:
        """The operator gives one loop, pinned to the displayed revision, their authority."""
        if not self._is_operator(body.actor):
            raise PluginCommandError("Only the operator can register a loop.")
        expected_sha = body.expected_sha256.strip().lower()
        if len(expected_sha) != 64 or any(ch not in "0123456789abcdef" for ch in expected_sha):
            raise PluginCommandError("Loop revision is required to register.", kind="user")
        state_dir, record = await _call(self.service.program, body.loop_id)
        verified_sha = await asyncio.to_thread(verified_program_sha256, state_dir, record)
        if verified_sha is None:
            raise PluginCommandError(
                "Loop program on disk does not match its saved settings; save again before registering.",
                kind="user",
            )
        try:
            current_fp = await asyncio.to_thread(fingerprint, state_dir, record["id"])
        except (OSError, ValueError) as error:
            raise PluginCommandError("Loop program file is missing.") from error
        if current_fp["sha256"] != verified_sha or current_fp["sha256"] != expected_sha:
            raise PluginCommandError(
                "Loop changed since it was shown; reload and review before registering.",
                kind="user",
            )
        try:
            await loop_registration.register(
                state_dir,
                record,
                expected_fingerprint=current_fp,
            )
        except loop_registration.ProgramRevisionChanged as error:
            raise PluginCommandError(str(error), kind="user") from None
        except (OperatorKeyLocked, ProgramUnavailable, DaemonIpcUnavailable) as error:
            authority = loop_registration.Authority("plain", f"Not registered: {error}")
        else:
            authority = loop_registration.Authority("registered")
        self._emit_changed(app_handle, body.loop_id)
        return LoopReceipt(id=body.loop_id, **authority.fields())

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
        _state_dir, record = await _call(self.service.program, body.loop_id)
        # Before anything changes in Nexus: a refused delete must leave no trace there.
        await _call(require_manage_job, record, actor)
        registered = await self._state(body.loop_id) != "plain"
        if registered:
            await self._drop(body.loop_id)
        receipt = LoopReceipt.model_validate(await _call(self.service.delete, body.loop_id, **kwargs))
        # Only the operator's own delete may use their login key. After an agent's delete
        # the loop has no authority and no program, and only its name stays listed.
        if registered and self._is_operator(body.actor):
            try:
                await loop_registration.revoke(record)
            except (OperatorKeyLocked, ProgramUnavailable, DaemonIpcUnavailable):
                # It has no authority left and no program. Only its name stays listed.
                logger.info("Loop %s was deleted; its Nexus entry stays until the next sign-in", body.loop_id)
        self._emit_changed(app_handle, receipt.id)
        return receipt

    async def loops_adopt(self, body: AdoptLoop, app_handle: Any = None) -> AdoptReceipt:
        actor = _actor_dict(body.actor)
        kwargs: dict[str, Any] = {}
        if body.project is not None:
            kwargs["project"] = body.project
        if actor is not None:
            kwargs["actor"] = actor
        if body.owner_id is not None:
            cleaned_owner = body.owner_id.strip()
            if not is_durable_agent_id(cleaned_owner):
                raise PluginCommandError("Owner is not a known agent")
            if self._known_agent_ids is not None:
                known = self._known_agent_ids()
                if asyncio.iscoroutine(known):
                    known = await known
                if known is not None and cleaned_owner not in known:
                    raise PluginCommandError("Owner is not a known agent")
            kwargs["owner_id"] = cleaned_owner
        receipt = AdoptReceipt.model_validate(await _call(self.service.adopt, body.loop_id, **kwargs))
        self._emit_changed(app_handle, receipt.id)
        return receipt

    async def loops_history(self, body: LoopId) -> LoopLog:
        return LoopLog(entries=await _call(self.service.history, body.loop_id))
