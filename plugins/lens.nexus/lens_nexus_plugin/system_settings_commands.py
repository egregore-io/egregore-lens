"""Nexus system administration commands for Settings > Nexus.

Reads real local Nexus daemon IPC state (without requiring the Gateway for
local operations) and falls back cleanly to Gateway HTTP routes when viewing a
remote Nexus. Never invents numbers or exposes capabilities the connected
Nexus does not support.
"""
from __future__ import annotations

import asyncio
import ctypes
import os
from pathlib import Path
import time
from typing import Any, Awaitable, Callable

from pydantic import BaseModel, ConfigDict, Field, StrictStr

from lens.domains.logs.nexus import count_nexus_log_warnings_today, resolve_nexus_logs_db_path
from lens.plugin import PluginCommandError
from lens.recording_root import inspect_recording_root, write_recording_root
from lens_nexus.errors import NexusError

from . import daemon_ipc as _daemon_ipc

_NEXUS_EVENT_LOG_RETENTION_DAYS = 3


class SystemStatusArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, hide_input_in_errors=True)

    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", min_length=1, max_length=512
    )
    expected_source_generation: StrictStr | None = Field(
        default=None, alias="expectedSourceGeneration", min_length=1, max_length=256
    )


class SystemDlqActionArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, hide_input_in_errors=True)

    in_flight_id: StrictStr = Field(alias="inFlightId", min_length=1, max_length=256)
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", min_length=1, max_length=512
    )
    expected_source_generation: StrictStr | None = Field(
        default=None, alias="expectedSourceGeneration", min_length=1, max_length=256
    )


class RecordingRootSetArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, hide_input_in_errors=True)

    root: StrictStr | None = Field(default=None, max_length=1024)
    expected_gateway_url: StrictStr | None = Field(
        default=None, alias="expectedGatewayUrl", min_length=1, max_length=512
    )
    expected_source_generation: StrictStr | None = Field(
        default=None, alias="expectedSourceGeneration", min_length=1, max_length=256
    )


def _default_nexus_home() -> Path:
    configured = os.environ.get("NEXUS_HOME", "").strip()
    return Path(configured).expanduser() if configured else Path.home() / ".nexus"


def _machine_total_memory_bytes() -> int | None:
    try:
        if os.name == "nt":
            class _MemoryStatusEx(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = _MemoryStatusEx()
            stat.dwLength = ctypes.sizeof(_MemoryStatusEx)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):  # type: ignore[attr-defined]
                return int(stat.ullTotalPhys)
            return None
        if hasattr(os, "sysconf"):
            pages = os.sysconf("SC_PHYS_PAGES")
            page_size = os.sysconf("SC_PAGE_SIZE")
            if isinstance(pages, int) and isinstance(page_size, int) and pages > 0 and page_size > 0:
                return int(pages * page_size)
    except Exception:
        return None
    return None


def _text(value: Any) -> str | None:
    if isinstance(value, str):
        cleaned = value.strip()
        if cleaned:
            return cleaned
    return None


def _int_ms(value: Any) -> int | None:
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return value
    return None


def _normalize_plugin_entry(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    record = raw.get("record") if isinstance(raw.get("record"), dict) else raw
    manifest = record.get("manifest") if isinstance(record.get("manifest"), dict) else {}

    plugin_id = _text(record.get("id") or raw.get("id") or manifest.get("id"))
    if not plugin_id:
        return None

    name = _text(manifest.get("name") or record.get("name") or raw.get("name")) or plugin_id
    version = _text(manifest.get("version") or record.get("version") or raw.get("version"))
    description = _text(manifest.get("description") or record.get("description") or raw.get("description")) or ""

    caps_raw = manifest.get("capabilities") or raw.get("capabilities")
    capabilities = [c.strip() for c in caps_raw if isinstance(c, str) and c.strip()] if isinstance(caps_raw, list) else []

    active = raw.get("activeInDaemon")
    if not isinstance(active, bool):
        active = raw.get("active_in_daemon")
    actual_state = (_text(raw.get("actualState") or raw.get("actual_state")) or "").lower()
    desired_state = (_text(raw.get("desiredState") or raw.get("desired_state") or record.get("state")) or "").lower()

    if isinstance(active, bool):
        running = active
    elif actual_state:
        running = actual_state in ("active", "running", "ready", "enabled")
    else:
        running = desired_state == "enabled"

    failure_reason = _text(raw.get("failureReason") or raw.get("failure_reason"))
    if not failure_reason:
        last_failure = record.get("lastFailure") or record.get("last_failure")
        if isinstance(last_failure, dict):
            failure_reason = _text(last_failure.get("message") or last_failure.get("reason") or last_failure.get("code"))
    if not failure_reason and not running and desired_state == "enabled":
        failure_reason = f"Plugin is {actual_state or 'stopped'}."

    return {
        "id": plugin_id,
        "name": name,
        "version": version,
        "description": description,
        "running": bool(running),
        "error": failure_reason,
        "capabilities": capabilities,
    }


def _normalize_dlq_entry(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    entry_id = _text(raw.get("inFlightId") or raw.get("in_flight_id") or raw.get("id"))
    if not entry_id:
        return None
    sender = _text(raw.get("sender") or raw.get("from")) or "Unknown"
    recipient = (
        _text(raw.get("recipientName") or raw.get("recipient_name"))
        or _text(raw.get("recipientAgentId") or raw.get("recipient_agent_id"))
        or _text(raw.get("to"))
        or "Agent"
    )
    body = _text(raw.get("bodyPreview") or raw.get("body_preview") or raw.get("body")) or ""
    reason = (
        _text(raw.get("errorReason") or raw.get("error_reason"))
        or _text(raw.get("errorCode") or raw.get("error_code"))
        or _text(raw.get("reason"))
        or "Could not be delivered"
    )
    at = _int_ms(raw.get("deadLetteredAt") or raw.get("dead_lettered_at") or raw.get("createdAt") or raw.get("created_at") or raw.get("at"))
    return {
        "id": entry_id,
        "from": sender,
        "to": recipient,
        "body": body,
        "reason": reason,
        "at": at,
    }


def _normalize_gateway(url: str | None) -> str:
    return (url or "").strip().rstrip("/")


class SystemSettingsCommands:
    def __init__(
        self,
        source_client_fn: Callable[..., Awaitable[Any]],
        *,
        gateway_scope_fn: Callable[[], tuple[str | None, str | None, bool]],
        nexus_home_fn: Callable[[], Path] = _default_nexus_home,
    ) -> None:
        self._source_client_fn = source_client_fn
        self._gateway_scope_fn = gateway_scope_fn
        self._nexus_home_fn = nexus_home_fn

    async def _resolve_captured_remote_client(
        self,
        expected_gateway_url: str | None,
        expected_source_generation: str | None,
    ) -> Any:
        if not expected_gateway_url or not expected_gateway_url.strip():
            raise PluginCommandError(
                "Active Nexus connection is unavailable. Reload Settings > Nexus and try again.",
                kind="stale",
            )
        client = await self._source_client_fn(
            expected_gateway_url,
            expected_source_generation=expected_source_generation,
        )
        # Re-verify that the active scope and resolved client still match the captured target
        # after awaiting client resolution so a concurrent A -> B switch dispatches zero calls on B.
        live_gateway, live_generation, live_is_local = self._check_scope(
            expected_gateway_url,
            expected_source_generation,
        )
        if live_is_local:
            raise PluginCommandError(
                "Active Nexus connection switched to local before this remote action ran. Reload Settings > Nexus and try again.",
                kind="stale",
            )
        client_gateway = getattr(client, "configured_gateway", None)
        if (
            expected_gateway_url
            and isinstance(client_gateway, str)
            and _normalize_gateway(client_gateway) != _normalize_gateway(expected_gateway_url)
        ):
            raise PluginCommandError(
                "Active Nexus connection changed before this request ran. Reload Settings > Nexus and try again.",
                kind="stale",
            )
        if expected_source_generation and expected_source_generation != (live_generation or ""):
            raise PluginCommandError(
                "Active Nexus connection changed before this request ran. Reload Settings > Nexus and try again.",
                kind="stale",
            )
        return client

    def _check_scope(
        self,
        expected_gateway_url: str | None,
        expected_source_generation: str | None,
        *,
        require_local: bool = False,
    ) -> tuple[str | None, str | None, bool]:
        gateway, generation, is_local = self._gateway_scope_fn()
        if expected_gateway_url and _normalize_gateway(expected_gateway_url) != _normalize_gateway(gateway):
            raise PluginCommandError(
                "Active Nexus connection changed before this request ran. Reload Settings > Nexus and try again.",
                kind="stale",
            )
        if expected_source_generation and expected_source_generation != (generation or ""):
            raise PluginCommandError(
                "Active Nexus connection changed before this request ran. Reload Settings > Nexus and try again.",
                kind="stale",
            )
        if require_local and not is_local:
            raise PluginCommandError(
                "This setting is only available for the local Nexus on this computer.",
                kind="forbidden",
            )
        return gateway, generation, is_local

    async def _read_plugins(
        self,
        is_local: bool,
        *,
        expected_gateway_url: str | None = None,
        expected_source_generation: str | None = None,
    ) -> tuple[bool, list[dict[str, Any]]]:
        raw_payload: Any = None
        if is_local:
            try:
                raw_payload = await _daemon_ipc.query_plugins_list(nexus_home=self._nexus_home_fn())
            except _daemon_ipc.DaemonIpcUnavailable:
                raw_payload = None
        else:
            try:
                client = await self._resolve_captured_remote_client(
                    expected_gateway_url, expected_source_generation
                )
                transport = getattr(client, "_transport", None) or getattr(client, "transport", None)
                if transport is not None and hasattr(transport, "request"):
                    raw_payload = await transport.request("GET", "/api/v1/plugins")
            except Exception:
                raw_payload = None
        if not isinstance(raw_payload, dict) or not isinstance(raw_payload.get("plugins"), list):
            return False, []
        entries = [
            entry
            for item in raw_payload["plugins"]
            if (entry := _normalize_plugin_entry(item)) is not None
        ]
        return True, entries

    async def _read_dlq(
        self,
        is_local: bool,
        *,
        expected_gateway_url: str | None = None,
        expected_source_generation: str | None = None,
    ) -> tuple[bool, list[dict[str, Any]]]:
        raw_payload: Any = None
        if is_local:
            try:
                raw_payload = await _daemon_ipc.query_dlq_list(limit=50, nexus_home=self._nexus_home_fn())
            except _daemon_ipc.DaemonIpcUnavailable:
                raw_payload = None
        else:
            try:
                client = await self._resolve_captured_remote_client(
                    expected_gateway_url, expected_source_generation
                )
                transport = getattr(client, "_transport", None) or getattr(client, "transport", None)
                if transport is not None and hasattr(transport, "request"):
                    raw_payload = await transport.request("GET", "/api/v1/dlq?limit=50")
            except Exception:
                raw_payload = None
        if not isinstance(raw_payload, dict):
            return False, []
        raw_rows = raw_payload.get("rows")
        if not isinstance(raw_rows, list):
            return False, []
        entries = [
            entry
            for item in raw_rows
            if (entry := _normalize_dlq_entry(item)) is not None
        ]
        return True, entries

    async def system_status(
        self, body: SystemStatusArgs, app_handle: Any
    ) -> dict[str, Any]:
        """Read live Nexus system status, plugins, undelivered messages, logs, and recording folder."""
        gateway, generation, is_local = self._check_scope(
            body.expected_gateway_url,
            body.expected_source_generation,
        )
        home = self._nexus_home_fn()

        plugins_ok, plugins = await self._read_plugins(
            is_local,
            expected_gateway_url=gateway,
            expected_source_generation=generation,
        )
        dlq_ok, undelivered = await self._read_dlq(
            is_local,
            expected_gateway_url=gateway,
            expected_source_generation=generation,
        )

        recordings_info: dict[str, Any] | None = None
        logs_available = False
        log_warnings_today: int | None = None
        log_retention_days: int | None = None
        machine_total_bytes: int | None = None

        if is_local:
            recordings_info = await asyncio.to_thread(inspect_recording_root, home)
            logs_db_path = home / "logs" / "logs.db" if self._nexus_home_fn is not _default_nexus_home else resolve_nexus_logs_db_path()
            logs_available = logs_db_path.is_file() and not logs_db_path.is_symlink()
            if logs_available:
                log_warnings_today = await asyncio.to_thread(count_nexus_log_warnings_today, logs_db_path)
                log_retention_days = _NEXUS_EVENT_LOG_RETENTION_DAYS
            machine_total_bytes = _machine_total_memory_bytes()

        return {
            "gatewayUrl": gateway,
            "sourceGeneration": generation,
            "isLocal": is_local,
            "capabilities": {
                "daemonControl": False,
                "startWithComputer": False,
                "updates": False,
                "checkup": is_local,
                "undelivered": dlq_ok,
                "undeliveredActions": dlq_ok and (not is_local),
                "pluginsList": plugins_ok,
                "webConsole": False,
                "logs": logs_available,
                "reportBundle": False,
                "recordingsFolder": is_local and recordings_info is not None,
                "rebuildSearchIndex": False,
            },
            "startedAt": None,
            "startWithComputer": None,
            "autoCheckUpdates": None,
            "availableUpdateVersion": None,
            "availableUpdateNotes": None,
            "lastUpdateCheckAt": None,
            "checkupCheckedAt": None,
            "checkupFindings": [],
            "undelivered": undelivered,
            "plugins": plugins,
            "webConsoleEnabled": None,
            "webConsoleUrl": None,
            "logWarningsToday": log_warnings_today,
            "logRetentionDays": log_retention_days,
            "recordingsPath": recordings_info["path"] if recordings_info else None,
            "recordingsConfigured": bool(recordings_info["configured"]) if recordings_info else False,
            "recordingsDefaultPath": recordings_info["defaultPath"] if recordings_info else None,
            "recordingsExists": bool(recordings_info["exists"]) if recordings_info else False,
            "recordingsBytes": recordings_info["bytes"] if recordings_info else None,
            "recordingsError": recordings_info["error"] if recordings_info else None,
            "searchIndexBytes": None,
            "machineTotalMemoryBytes": machine_total_bytes,
        }

    async def system_checkup(
        self, body: SystemStatusArgs, app_handle: Any
    ) -> dict[str, Any]:
        """Run a real local Nexus check-up across daemon reachability, plugins, agents, and harnesses."""
        self._check_scope(
            body.expected_gateway_url,
            body.expected_source_generation,
            require_local=True,
        )
        home = self._nexus_home_fn()
        findings: list[dict[str, Any]] = []
        checked_at = int(time.time() * 1000)

        try:
            doctor = await _daemon_ipc.query_agents_doctor(include_stopped=False, nexus_home=home)
        except _daemon_ipc.DaemonIpcUnavailable:
            return {
                "checkedAt": checked_at,
                "findings": [
                    {
                        "id": "daemon-unreachable",
                        "title": "Local Nexus is not reachable",
                        "detail": "Start Nexus on this computer or verify the connection.",
                        "actionLabel": "Check connection",
                        "actionTarget": {"kind": "connection"},
                    }
                ],
            }

        raw_agents = doctor.get("agents") if isinstance(doctor, dict) else None
        if isinstance(raw_agents, list):
            for entry in raw_agents:
                if not isinstance(entry, dict):
                    continue
                if entry.get("healthy") is False:
                    label = _text(entry.get("name")) or "An agent"
                    diag_text = None
                    diagnostics = entry.get("diagnostics")
                    if isinstance(diagnostics, list):
                        for diag in diagnostics:
                            if isinstance(diag, dict) and _text(diag.get("message")):
                                diag_text = _text(diag.get("message"))
                                break
                    findings.append(
                        {
                            "id": f"agent-doctor:{_text(entry.get('agentId')) or _text(entry.get('sessionId')) or label}",
                            "title": f"{label} needs attention",
                            "detail": diag_text or "Agent health check reported an issue.",
                            "actionLabel": None,
                            "actionTarget": None,
                        }
                    )

        plugins_ok, plugins = await self._read_plugins(True)
        if plugins_ok:
            for plugin in plugins:
                if not plugin["running"] and plugin.get("error"):
                    findings.append(
                        {
                            "id": f"plugin:{plugin['id']}",
                            "title": f"{plugin['name']} plugin is not running",
                            "detail": str(plugin["error"]),
                            "actionLabel": None,
                            "actionTarget": None,
                        }
                    )

        try:
            harnesses = await _daemon_ipc.query_harness_availability(nexus_home=home)
        except _daemon_ipc.DaemonIpcUnavailable:
            harnesses = None
        raw_harnesses = harnesses.get("harnesses") if isinstance(harnesses, dict) else None
        if isinstance(raw_harnesses, list):
            for item in raw_harnesses:
                if not isinstance(item, dict):
                    continue
                kind = _text(item.get("kind") or item.get("id"))
                installed = item.get("installed") is True or item.get("available") is True
                err = _text(item.get("error") or item.get("reason"))
                if kind and installed and err:
                    findings.append(
                        {
                            "id": f"harness:{kind}",
                            "title": f"{kind} reported a setup issue",
                            "detail": err,
                            "actionLabel": "Open harness",
                            "actionTarget": {"kind": "harness", "harness": kind},
                        }
                    )

        rec_info = await asyncio.to_thread(inspect_recording_root, home)
        if rec_info.get("error"):
            findings.append(
                {
                    "id": "recording-folder",
                    "title": "Recording folder setting in nexus.toml is invalid",
                    "detail": str(rec_info["error"]),
                    "actionLabel": None,
                    "actionTarget": None,
                }
            )

        return {"checkedAt": checked_at, "findings": findings}

    @staticmethod
    def _require_confirmed_single_row(outcome: Any, *, action_label: str) -> int:
        raw_count = outcome.get("count") if isinstance(outcome, dict) else None
        if not isinstance(raw_count, int) or isinstance(raw_count, bool):
            raise PluginCommandError(
                f"Nexus did not confirm {action_label} this undelivered message.",
                kind="upstream",
            )
        if raw_count == 0:
            raise PluginCommandError(
                "That message is no longer waiting in the undelivered queue.",
                kind="not_found",
            )
        if raw_count != 1:
            raise PluginCommandError(
                f"Unexpected row count ({raw_count}) when {action_label} this undelivered message.",
                kind="upstream",
            )
        return 1

    async def system_dlq_retry(
        self, body: SystemDlqActionArgs, app_handle: Any
    ) -> dict[str, Any]:
        """Requeue one undelivered message from the Nexus dead-letter queue."""
        gateway, generation, is_local = self._check_scope(
            body.expected_gateway_url,
            body.expected_source_generation,
        )
        if is_local:
            raise PluginCommandError(
                "Requeueing undelivered messages on the local Nexus is not supported by this Nexus daemon yet.",
                kind="unsupported",
            )

        captured_gateway = body.expected_gateway_url or gateway
        captured_generation = body.expected_source_generation or generation
        client = await self._resolve_captured_remote_client(
            captured_gateway,
            captured_generation,
        )
        try:
            outcome = await client.dlq.retry(body.in_flight_id)
        except NexusError as err:
            raise PluginCommandError(str(err) or "Could not requeue undelivered message", kind=err.kind) from err
        confirmed = self._require_confirmed_single_row(outcome, action_label="requeueing")
        return {"inFlightId": body.in_flight_id, "count": confirmed}

    async def system_dlq_dismiss(
        self, body: SystemDlqActionArgs, app_handle: Any
    ) -> dict[str, Any]:
        """Discard one undelivered message from the Nexus dead-letter queue."""
        gateway, generation, is_local = self._check_scope(
            body.expected_gateway_url,
            body.expected_source_generation,
        )
        if is_local:
            raise PluginCommandError(
                "Dismissing undelivered messages on the local Nexus is not supported by this Nexus daemon yet.",
                kind="unsupported",
            )

        captured_gateway = body.expected_gateway_url or gateway
        captured_generation = body.expected_source_generation or generation
        client = await self._resolve_captured_remote_client(
            captured_gateway,
            captured_generation,
        )
        try:
            outcome = await client.dlq.discard(body.in_flight_id)
        except NexusError as err:
            raise PluginCommandError(str(err) or "Could not dismiss undelivered message", kind=err.kind) from err
        confirmed = self._require_confirmed_single_row(outcome, action_label="dismissing")
        return {"inFlightId": body.in_flight_id, "count": confirmed}

    async def recording_root_set(
        self, body: RecordingRootSetArgs, app_handle: Any
    ) -> dict[str, Any]:
        """Update `[recording].root` in local `$NEXUS_HOME/nexus.toml` atomically."""
        self._check_scope(
            body.expected_gateway_url,
            body.expected_source_generation,
            require_local=True,
        )
        home = self._nexus_home_fn()
        try:
            updated = await asyncio.to_thread(write_recording_root, home, body.root)
        except ValueError as err:
            raise PluginCommandError(str(err), kind="invalid_input") from err
        except OSError as err:
            raise PluginCommandError(f"Could not save nexus.toml: {err}", kind="upstream") from err
        return updated
