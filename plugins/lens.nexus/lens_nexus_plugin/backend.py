"""lens.nexus backend — ``register(host)`` over the settled plugin contract.

The gateway is the ONLY network boundary: this module holds connection config
+ bearer (in plugin storage — never the renderer) and maps gateway READS onto
typed results (P1). Writes ride the gateway network MCP in P2.

Wire names are DERIVED by the host: ``nexus.status``, ``nexus.threads``, …
Configuration — NO invented defaults: gateway URL from
``LENS_NEXUS_GATEWAY_URL``, plugin storage (``gatewayUrl``/``bearer``), or the
legacy ``<config>/nexus.json``. Unconfigured/unreachable are FIRST-CLASS
states the surfaces render loudly.
"""

from __future__ import annotations

import asyncio
import base64
from collections import OrderedDict
from collections.abc import Callable, Iterable
from contextlib import asynccontextmanager, closing, contextmanager, nullcontext
from copy import deepcopy
from functools import wraps
import hashlib
import json
import logging
import os
import posixpath
import re
import sqlite3
import threading
import time
import uuid
from pathlib import Path
import tomllib
from typing import TYPE_CHECKING, Any, NoReturn
from urllib.parse import quote, unquote, urlencode
import weakref

import httpx
from pydantic import StrictBool, StrictInt

from lens_nexus.outbound_guard import (
    OperatorAddressChangedError,
    OperatorGatewayUnavailableError,
    authorization_header,
    build_httpx_request,
    classify_operator_proof,
    is_proof_valid_for,
    open_httpx_client,
    proof_of,
    send_guarded_httpx_request,
)

_REAL_ASYNC_CLIENT = httpx.AsyncClient


def _command_id_of(reply: dict[str, Any]) -> str | None:
    """Nexus's own id for a message it has answered, whichever part of the reply names it."""
    for part in ("receipt", "queueTerminal", "terminal"):
        named = reply.get(part)
        if isinstance(named, dict) and isinstance(named.get("commandId"), str) and named["commandId"]:
            return named["commandId"]
    return None


def _cached_live_unfinished_tools(
    storage_dir: Any,
    url: str,
    scoped_viewer: str,
    agent_id: str,
    session_id: str,
    host_data: Any = None,
) -> tuple[dict[str, Any], ...]:
    """What a cold start takes over from the persisted live lane copy: the unfinished tool rows,
    and the failure of the last turn while nothing has come after it."""
    if storage_dir is None or not url or not scoped_viewer or not agent_id or not session_id:
        return ()
    try:
        live_copy = lane_history.LaneHistoryStore(storage_dir, url, host_data=host_data).live_copy(
            (scoped_viewer, agent_id, session_id)
        )
    except (OSError, sqlite3.Error, ValueError, TypeError):
        logger.exception("observed unfinished tool rows read unavailable")
        return ()
    if not live_copy or len(live_copy) < 2 or not isinstance(live_copy[1], list):
        return ()
    unfinished: list[dict[str, Any]] = []
    for row in live_copy[1]:
        if not isinstance(row, dict) or row.get("role") != "tool":
            continue
        occ_id = row.get("occurrenceId")
        tool = row.get("tool")
        if (
            isinstance(occ_id, str)
            and occ_id
            and isinstance(tool, dict)
            and isinstance(tool.get("id"), str)
            and tool.get("id")
            and tool.get("status") in ("running", "unknown")
        ):
            unfinished.append(deepcopy(row))
    if live_copy[1] and isinstance(live_copy[1][-1], dict) and live_copy[1][-1].get("turnFailed"):
        unfinished.append(deepcopy(live_copy[1][-1]))
    return tuple(unfinished)


@contextmanager
def _lease_reader(reader: Any, observers: Any = None):
    """Borrow an ObserveReader across an async RPC so parked eviction cannot stop it mid-wait."""
    lease = getattr(reader, "lease", None)
    if not callable(lease):
        yield reader
        return
    with lease():
        yield reader
    if observers is not None and getattr(reader, "parked", False):
        reap = getattr(observers, "reap_parked", None)
        if callable(reap):
            reap()

from lens import desktop_proof
from lens.plugin import BackendHost, PluginCommandError
from lens.runtime.command import mobile_caller
from lens_nexus import Nexus, NexusAuth
from lens_nexus.send_timing import SendTiming, current_send, logger as send_logger
from lens_nexus.models.hook_requests import (
    AsksListArgs,
    AsksListResult,
    HookCapacity,
    HookReceipt,
    HookReply,
    HookReplyReceipt,
    HookRuleRequest,
    HookScope,
    HookSnapshot,
    HookUnwatch,
    HookWatch,
    HookWire,
)
from lens_nexus.transport.hook_requests import read_hook_response, send_hook_reply
from lens_nexus.transport.observability import configure_transport_observability


def _install_transport_observability() -> None:
    try:
        from lens.trace_context import emit_lens_nexus_event, inject_trace_header
    except Exception:
        return
    configure_transport_observability(
        inject_trace_header=inject_trace_header,
        emit_event=emit_lens_nexus_event,
    )


_install_transport_observability()
from lens_nexus_plugin.hook_rule_commands import RuleGateway, RuleId, RuleList, RuleResult, RuleToggle, apply_offer, management_scope
from lens_nexus_plugin.hook_watches import HookWatchRegistry
from lens_nexus_plugin.global_permissions import GlobalPermissions, GlobalPermissionScope, permission_denied, read_permissions
from lens_nexus_plugin.asks import LANE_ASKS, AsksLedger
from lens_nexus.errors import (
    NexusAuthError,
    NexusError,
    NexusModelConfigureRefused,
    NexusProtocolError,
    NexusUpstreamError,
    is_session_not_retained_error,
    parse_gateway_error,
)
from lens_nexus.resources.agents import (
    AGENT_NOT_FOUND_MESSAGE,
    is_agent_not_found_error,
    require_lifecycle_result,
)
from lens_nexus_plugin.submission_recovery import (
    NO_TURN_RUNNING,
    SubmissionConflict,
    SubmissionJournal,
    dismissal_viewer,
    submission_scope,
    submission_viewer,
)
from lens_nexus_plugin.channel_history import (
    CHANNEL_HISTORY_LIMIT, ChannelHistoryStore, channel_viewer, encode_cursor, is_after,
)
from lens_nexus_plugin.chat_cache import DEFAULT_CHAT_CACHE_LIMIT, LocalChatCacheStore
from lens_nexus.config import normalize_gateway_url
from lens_nexus_plugin.job_facts import read_recent_notifications
from lens_nexus_plugin.loop_commands import LoopCommands
from lens_nexus_plugin.voice_commands import VoiceCommands
from lens_nexus_plugin.model_hub import ModelHub
from lens_nexus_plugin import lane_history
from lens_nexus_plugin import read_marks as rail_marks
from lens_nexus_plugin.banner_silence import BannerSilenceStore
from lens_nexus_plugin.recording_auth import (
    LocalAuthModeCache,
    LocalOperatorUnavailable,
    RecordingAuth,
    RecordingAuthError,
    RecordingAuthScope,
    TransientAuthError,
)

_CONTROL_AUTH_RETRY_BASE_S = 1.0
_CONTROL_AUTH_RETRY_MAX_S = 30.0
#: How long Lens may miss a desktop sign-in or sign-out outside typed messages.
_LOGIN_CHECK_S = 3.0
_NO_LOGIN_SEEN = object()
from lens_nexus_plugin.local_operator_auth import LinkAdminAuth, LocalOperatorAuth

_RECOVERY_READ_BUDGET_S = 8.0
_RECOVERY_QUERY_TIMEOUT_S = 2.0


def _recovery_now() -> float:
    return asyncio.get_running_loop().time()


def _rail_now_ms() -> int:
    return int(time.time() * 1000)
from lens_nexus_plugin.runtime_watches import RuntimeWatchArgs, RuntimeUnwatchArgs, RuntimeWatchRegistry, RUNTIME_EVENT
from lens_nexus_plugin.projections.observe import (
    AGENT_LIFECYCLE_TOPIC,
    FLEET_STATUS_TOPIC,
    ObserveReader,
    ObserveRegistry,
    TopicEventReader,
    is_completed_steer_receipt,
    is_active_turn_required_rejection,
    is_steer_acceptance_timeout,
)
from lens_nexus_plugin import harnesses as harness_policies
from lens_nexus_plugin.agent_config import (
    AgentConfigStore,
    LAUNCH_CONFIG_VERSION,
    SHIPPED_HARNESS_DEFAULTS,
    select_member_account,
)
from lens_nexus_plugin.agent_access import build_agent_access_summary
from lens_nexus_plugin.agent_avatar import (
    parse_agent_avatar_safe,
    validate_agent_avatar,
)
from lens_nexus_plugin.agent_skills import (
    discover_agent_skills,
    is_local_gateway_url,
    normalize_harness,
)
from lens_nexus_plugin import daemon_ipc as _daemon_ipc
from lens_nexus.models import MessageSent
from lens_nexus_plugin.program_authority import (
    BOARD_PROGRAM,
    HUMAN_DEVICE_TOKEN_PREFIX,
    PROGRAM_TOKEN_HEADER,
    OperatorKeyLocked,
    ProgramUnavailable,
    TypedAuthor,
    local_operator_name as _local_operator_display_name,
    session_target,
)
from lens_nexus_plugin import program_authority
from lens_nexus_plugin import skill_packs
from lens_nexus_plugin import skill_shelf
from lens_nexus_plugin.custom_mcp_tools import (
    CustomMcpToolCache,
    discover_custom_mcp_tools,
    spec_fingerprint,
)
from lens_nexus_plugin.nexus_cli import NexusCliError
from lens_nexus_plugin.terminal.local_agent import LocalTerminalAgentError, read_local_terminal_agent
from lens_nexus_plugin.terminal import (
    RemoteTerminalAttach,
    RemoteTerminalHandshakeError,
    SubprocessTerminalAttach,
    local_agent_terminals_supported,
    TerminalAttach,
    read_terminal_endpoint_manifest,
)
from lens_nexus_plugin.bridge_models import (
    NexusSetGatewayUrlArgs,
    NexusCreateThreadArgs,
    NexusLoginArgs,
    NexusTerminalAttachArgs,
    NexusTerminalAttachResult,
    NexusTerminalStartArgs,
    NexusTerminalDetachArgs,
    NexusTerminalInputArgs,
    NexusTerminalResizeArgs,
    NexusLoginResult,
    NexusAgent,
    NexusAgentAccessSummaryArgs,
    NexusAgentAccessSummaryResult,
    NexusAgentAvatar,
    NexusAgentConfigLibraryArgs,
    NexusAgentConfigLibraryResult,
    NexusAgentConfigMutationResult,
    NexusAgentConfigReadArgs,
    NexusAgentConfigReadResult,
    NexusAgentConfigSetGroupsArgs,
    NexusAgentConfigSetProjectMemberArgs,
    NexusAgentConfigSetScopeArgs,
    NexusAgentArgs,
    NexusAgentDoctorArgs,
    NexusAgentDoctorEntry,
    NexusAgentDoctorResult,
    NexusAgentRuntimesArgs,
    NexusAgentShowResult,
    NexusAgentLaunchArgs,
    NexusAgentLaunchResult,
    NexusAgentLifecycleArgs,
    NexusApproveEnrollmentResult,
    NexusDeviceApproveEnrollmentArgs,
    NexusDeviceIssueEnrollmentArgs,
    NexusDeviceRefuseEnrollmentArgs,
    NexusDeviceRevokeArgs,
    NexusDevicesOverviewArgs,
    NexusDevicesOverviewResult,
    NexusDeviceUpdateGrantsArgs,
    NexusIssuedEnrollmentResult,
    NexusOwnerAuthStateArgs,
    NexusOwnerAuthStateResult,
    NexusOperatorProfileGetArgs,
    NexusOperatorProfileResult,
    NexusOperatorProfileUpdateArgs,
    NexusOwnerPasskeyRevokeArgs,
    NexusOwnerSignupChallengeArgs,
    NexusOwnerSignupChallengeResult,
    NexusOwnerSignupRegisterArgs,
    NexusOwnerSignupRegisterResult,
    NexusLinksListArgs,
    NexusLinksListResult,
    NexusLinkDetailResult,
    NexusLinkUpsertArgs,
    NexusLinkUpsertResult,
    NexusLinkActionResult,
    NexusLinkNodeArgs,
    NexusLinkInvitesListResult,
    NexusLinkInviteCreateArgs,
    NexusLinkInviteCreateResult,
    NexusLinkInvitePreviewResult,
    NexusLinkInviteRevokeArgs,
    NexusLinkAcceptPreviewArgs,
    NexusLinkAcceptArgs,
    NexusLinkVisibilitySetArgs,
    NexusLinkThreadsListResult,
    NexusLinkThreadArgs,
    NexusSessionPresenceArgs,
    NexusSessionPresenceResult,
    NexusSessionHitlStatusArgs,
    NexusSessionHitlStatusResult,
    NexusRefuseEnrollmentResult,
    NexusRemoteAccessGetArgs,
    NexusRemoteAccessSettingsResult,
    NexusRemoteAccessUpdateArgs,
    NexusOwnerPasskeyRevokeResult,
    NexusRevokeDeviceResult,
    NexusUpdateDeviceGrantsResult,
    NexusAgentLifecycleReceiptResult,
    NexusAgentLifecycleStatusArgs,
    NexusAgentLifecycleStatusResult,
    NexusAgentLifecycleSubmitArgs,
    NexusAgentMemorySettingsGetArgs,
    NexusAgentMemorySettingsResult,
    NexusAgentMemorySettingsSetArgs,
    NexusVoiceCleanupArgs,
    NexusVoiceCleanupResult,
    NexusMcpGrantAuditResult,
    NexusMcpGrantEffectiveResult,
    NexusMcpGrantGlobalMutationResult,
    NexusMcpGrantGlobalResult,
    NexusMcpGrantListResult,
    NexusMcpGrantMutationResult,
    NexusMcpGrantResetResult,
    NexusMcpGrantsAuditArgs,
    NexusMcpGrantsEffectiveArgs,
    NexusMcpGrantsGlobalArgs,
    NexusMcpGrantsListArgs,
    NexusMcpGrantsResetArgs,
    NexusMcpGrantsSetArgs,
    NexusMcpGrantsSetGlobalArgs,
    NexusAgentToolRequirementsArgs,
    NexusAgentToolRequirementsResult,
    NexusExpectedViewer,
    NexusSetAgentAvatarArgs,
    NexusSetAgentAvatarResult,
    NexusSetAgentJobRoleArgs,
    NexusSetAgentJobRoleResult,
    NexusEmptyArgs,
    NexusLocalBridgeModeArgs,
    NexusHarnessAvailabilityResult,
    NexusHarnessModelsArgs,
    NexusHarnessModelsResult,
    NexusOpenCodeKeyArgs,
    NexusOpenCodeKeyCheckResult,
    NexusOpenCodeKeyRemoveArgs,
    NexusOpenCodeKeySaveResult,
    NexusOpenCodeKeysResult,
    NexusHarnessInstallationsArgs,
    NexusHarnessInstallActionArgs,
    NexusHarnessInstallationsResult,
    NexusHarnessInstallJob,
    NexusChatCacheClearArgs,
    NexusChatCacheReadArgs,
    NexusChatCacheWriteArgs,
    NexusHistoryArgs,
    NexusObserveArgs,
    NexusObserveReleaseClientArgs,
    NexusObserveEvent,
    NexusObserveTailResult,
    NexusReadMessageArgs,
    NexusReadMessageResult,
    NexusOkResult,
    NexusDmAgentArgs,
    NexusMessageArrivedArgs,
    NexusQuotaNotificationArgs,
    NexusQuotaNotificationResult,
    NexusActiveAgent,
    NexusActiveAgentsArgs,
    NexusActiveAgentsResult,
    NexusDmAgentResult,
    NexusDmArgs,
    NexusDmHistoryArgs,
    NexusPostArgs,
    NexusCommandArgs,
    NexusCommandCatalogResult,
    NexusSessionSkillsArgs,
    NexusSkillPackArgs,
    NexusSkillPackFetched,
    NexusSkillPackFile,
    NexusSkillPackFolder,
    NexusSkillPackInside,
    NexusSkillPackPathArgs,
    NexusSkillPacksArgs,
    NexusSkillPacksResult,
    NexusSkillReadArgs,
    NexusSkillSaveArgs,
    NexusSkillShelfArgs,
    NexusSkillShelfResult,
    NexusSkillText,
    NexusAgentSkill,
    NexusSessionSkillsResult,
    NexusCompactArgs,
    NexusCompactResult,
    NexusCompactStatusArgs,
    NexusSwitchSessionModeArgs,
    NexusSwitchSessionModeResult,
    NexusSendNowArgs,
    NexusPromptArgs,
    NexusQueueMutationArgs,
    NexusNativeQueuedItem,
    NexusReconcileNativeQueuedArgs,
    NexusReconcileNativeQueuedResult,
    NexusQueueMutationResult,
    NexusQueueReceipt,
    NexusPromptOutcome,
    NexusPromptRejection,
    NexusSubmissionRecoveryResult,
    NexusSubmissionRecoveryArgs,
    NexusQueueDismissArgs,
    NexusQueueDismissResult,
    NexusDlqArgs,
    NexusDlqMutationResult,
    NexusQueueSnapshotResult,
    NexusRailSeenArgs,
    NexusRailSeenResult,
    NexusBannerSilenceResult,
    NexusBannerSilenceSetArgs,
    NexusInboxMarksArgs,
    NexusInboxMarksResult,
    NexusInboxSeenArgs,
    NexusInboxTimesArgs,
    NexusInboxTimesResult,
    NexusDmRecencyArgs,
    NexusDmRecencyResult,
    NexusRailUnreadArgs,
    NexusRailUnreadResult,
    NexusSessionModelCatalogResult,
    NexusSessionModelsArgs,
    NexusConfigureModelArgs,
    NexusConfigureOptionArgs,
    NexusConfigureModelResult,
    NexusForkSessionArgs,
    NexusRewindSessionArgs,
    NexusSessionHistoryResult,
    NexusSessionArtifactsArgs,
    NexusSessionTranscriptArgs,
    NexusInterruptArgs,
    NexusInterruptResult,
    NexusStopDiagArgs,
    NexusStopDiagResult,
    NexusSteerArgs,
    NexusSteerRefused,
    NexusSteerResult,
    NexusRegisterArgs,
    NexusDeleteThreadArgs,
    NexusRenameAgentArgs,
    NexusRenameAgentResult,
    NexusRenameThreadArgs,
    NexusHistoryEntry,
    NexusHistoryResult,
    NexusMember,
    NexusMembersArgs,
    NexusMembersResult,
    NexusRuntime,
    NexusRuntimesArgs,
    NexusRuntimesResult,
    NexusSearchArgs,
    NexusSearchResult,
    NexusStatusResult,
    NexusThread,
    NexusThreadDescriptionArgs,
    NexusThreadMemberArgs,
    NexusThreadMetadataArgs,
    NexusThreadMetadataResult,
    NexusThreadHistoryArgs,
    NexusThreadHistoryCachedArgs,
    NexusThreadsArgs,
    NexusChannelRosterArgs,
    NexusThreadsResult,
)
from .key_text import without_keys
from .stop_diagnostics import emit_stop_diag

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


def _timed_send(send):
    """Trace the existing outcome; an unknown admission never implies refusal."""
    @wraps(send)
    async def timed(self, body, app_handle):
        if not send_logger.isEnabledFor(logging.INFO):
            return await send(self, body, app_handle)
        timing = SendTiming(send.__name__, getattr(body, "client_message_id", None)
                            or getattr(body, "idempotency_key", None))
        token = current_send.set(timing)
        timing.emit("start")
        try:
            result = await send(self, body, app_handle)
        except BaseException:
            timing.emit("unknown")
            raise
        finally:
            current_send.reset(token)
        if isinstance(result, NexusDmAgentResult):
            timing.receipt(result.message_id)
            timing.emit({"accepted": "accepted", "refused": "rejected"}.get(result.status, "unknown"))
        elif isinstance(result, NexusPromptOutcome):
            receipt = result.receipt or result.terminal or result.queue_terminal
            stage = "unknown"
            if result.disposition == "acknowledged" and receipt:
                stage = receipt.state if receipt.state in ("failed", "cancelled") else "accepted"
            timing.emit(stage, receipt.command_id if receipt else None)
        elif isinstance(result, NexusPromptRejection):
            timing.emit("rejected")
        elif isinstance(result, NexusSteerResult):
            timing.emit("accepted" if result.accepted else "rejected")
        else:
            timing.emit("accepted" if isinstance(result, NexusOkResult) and result.ok else "unknown")
        return result
    return timed


def _retry_suppressed():
    if timing := current_send.get():
        timing.emit("retry_suppressed")


def _member_has_nature(member: NexusMember, nature: str) -> bool:
    return member.kind == nature or bool(
        member.kind and member.kind.endswith(f".{nature}")
    )


_TIMEOUT_S = 5.0
# login start waits for the vendor CLI to print its sign-in URL or
# device code (the Gateway allows up to 12s), so it gets a longer budget.
_LOGIN_START_PATH = "/api/v1/accounts/login/start"
_LOGIN_START_TIMEOUT_S = 30.0
# Composer dictation cleanup: the Gateway hard-times out at 3s; Lens gives up at 4s.
_VOICE_CLEANUP_PATH = "/api/v1/voice/cleanup"
_VOICE_CLEANUP_TIMEOUT_S = 4.0
# Nexus asks the key's maker (up to 10s) and runs OpenCode a few times. Stay under
# the bridge's own 30s, so the answer is always Lens's sentence.
_OPENCODE_KEY_TIMEOUT_S = 28.0
_OPENCODE_KEYS_READ_TIMEOUT_S = 20.0
_LAUNCH_TIMEOUT_S = 15.0
# admin.spawn waits for a cold harness and the first prompt for up to 90s.
_AGENT_LAUNCH_HTTP_TIMEOUT_S = 100.0
_REMOTE_PEER_RPC_TIMEOUT_S = 20.0
_REMOTE_COMPACT_TIMEOUT_S = _REMOTE_PEER_RPC_TIMEOUT_S
_COMMAND_POLL_INTERVAL_S = 0.05
_STEER_TIMEOUT_S = 35.0
_SESSION_COMMAND_TIMEOUT_S = 15.0
_COMPACT_COMMAND_TIMEOUT_S = 125.0
_COMPACT_DISPOSITION_TTL_S = 300.0
_COMPACT_PENDING_LIMIT = 128
_COMPACT_DISPOSITION_LIMIT = 256
_COMPACT_UNCERTAIN_CODES = frozenset({
    "timeout",
    "gateway_timeout",
    "timed_out",
    "uncertain",
    "504",
    "-32011",
})
_COMPACT_UNCERTAIN_MARKERS = (
    "timed out",
    "timeout",
    "gateway_timeout",
    "504",
    "uncertain",
    "unconfirmed",
    "-32011",
    "delivery outcome is unknown",
    "command intent disappeared",
    "broken pipe",
    "epipe",
    "disconnected",
    "connection closed",
    "socket hang up",
    "econnreset",
)
_COMPACT_AFFIRMATIVE_REFUSAL_CODES = frozenset({
    "unknown_command",
    "invalid_args",
    "unauthorized",
    "forbidden",
    "unsupported",
    "not_supported",
    "session_not_found",
    "bad_request",
    "headed_pre_entry_deferred",
    "refused",
    "rejected",
})
_COMPACT_AFFIRMATIVE_REFUSAL_MARKERS = (
    "headed_pre_entry_deferred",
    "unknown_command",
    "unknown command",
    "invalid_args",
    "invalid args",
    "unauthorized",
    "forbidden",
    "unsupported",
    "not_supported",
    "not supported",
    "does not support",
    "session_not_found",
    "session not found",
    "no active runtime",
    "no active session",
    "bad_request",
    "bad request",
    "not enough messages",
    "nothing to compact",
    "cannot compact",
    "can't compact",
    "command rejected before execution",
)
_LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1", "[::1]")


_LOCAL_BRIDGE = "bridge://local"
_LOCAL_GATEWAY_OFF = "Start the local Gateway to use this feature."


def _local_gateway_address() -> str | None:
    """A loopback port alone can be a tunnel to a different computer."""
    from lens_nexus_plugin.recording_auth import is_proven_local_gateway

    record = _gateway_discovery()
    url = record.get("url")
    if isinstance(url, str) and is_proven_local_gateway(url, record, pid_alive=_pid_alive):
        return url.rstrip("/")
    return None


def _same_nexus(left: str | None, right: str | None) -> bool:
    if not left or not right:
        return False
    a, b = left.rstrip("/"), right.rstrip("/")
    if a == b:
        return True
    if _LOCAL_BRIDGE not in (a, b):
        return False
    return (b if a == _LOCAL_BRIDGE else a) == _local_gateway_address()


def _require_local_gateway(selector: str | None) -> None:
    if selector and selector.rstrip("/") == _LOCAL_BRIDGE and not _local_gateway_address():
        raise PluginCommandError(_LOCAL_GATEWAY_OFF, kind="unavailable")


def _assert_loopback(url: str) -> None:
    """The manifest declares network:localhost ONLY — a remote gateway needs
    network:internet declared instead (reviewer's audit: make the declared
    capability actually bound what the code can reach)."""
    host = httpx.URL(url).host
    if host not in _LOOPBACK_HOSTS:
        raise PluginCommandError(
            f"gateway URL {url} is not loopback, but lens.nexus declares only"
            " network:localhost — use a local gateway or declare"
            " network:internet",
            kind="config",
        )


def _gateway_discovery_path() -> Path:
    """The canonical discovery record in the active Nexus home."""
    return _nexus_home() / "gateway.json"


def _gateway_discovery() -> dict[str, Any]:
    path = _gateway_discovery_path()
    try:
        record = json.loads(path.read_text())
    except FileNotFoundError:
        return {}
    except (OSError, json.JSONDecodeError) as err:
        logger.error("gateway.json unreadable at %s: %s", path, err)
        return {}
    return record if isinstance(record, dict) else {}


# -- gateway resolution contract (C6, ratified) --------------------
# docs/contracts/gateway-resolution.md — env (unprobed) → live manual storage
# → discovery in $NEXUS_HOME (pid-alive + healthy) → legacy (health-gated).
# Never adopt a gateway failing /capabilities; nothing healthy = fail loud
# naming every candidate tried.

_HEALTH_PATH = "/api/v1/health"
# 2.0s bit the operator during use under SwiftShader the renderer starved the
# whole process for >2s, one false ConnectTimeout poisoned the cache, and
# every command in the window failed "no healthy nexus gateway" while the
# gateway answered in ~2ms. A loopback gateway either answers in milliseconds
# or refuses instantly — a long timeout costs nothing when healthy.
_HEALTH_TIMEOUT_S = 10.0
_HEALTH_TTL_S = 10.0
# A failed probe is cached far shorter than a healthy one so a single false
# negative can't blank out commands for a full TTL window.
_HEALTH_FAIL_TTL_S = 2.0
_HEALTH_CACHE_LIMIT = 64
_health_cache: dict[str, tuple[float, bool]] = {}
_health_consecutive_timeouts: dict[str, int] = {}
_health_inflight: dict[str, asyncio.Task[bool]] = {}


def _pid_alive(pid: int) -> bool:
    try:
        target = int(pid)
    except (ValueError, TypeError):
        return False
    if target <= 0:
        return False
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        ERROR_ACCESS_DENIED = 5
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel32.GetExitCodeProcess.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, target)
        if not handle:
            return ctypes.get_last_error() == ERROR_ACCESS_DENIED
        try:
            exit_code = wintypes.DWORD(0)
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return False
            return exit_code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(target, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


async def _probe_gateway_health(url: str) -> bool:
    """One cached GET on capabilities. TTL keeps this to ~one probe per URL
    per ten seconds, not one per invoke (contract §2)."""
    now = time.monotonic()
    cached = _health_cache.get(url)
    if cached is not None:
        ttl = _HEALTH_TTL_S if cached[1] else _HEALTH_FAIL_TTL_S
        if now - cached[0] < ttl:
            return cached[1]
    task = _health_inflight.get(url)
    if task is None or task.get_loop() is not asyncio.get_running_loop():
        task = asyncio.create_task(_run_gateway_health_probe(url))
        _health_inflight[url] = task
    try:
        return await asyncio.shield(task)
    finally:
        if _health_inflight.get(url) is task and task.done():
            _health_inflight.pop(url, None)


def _validate_gateway_probe_url(url: object) -> str | None:
    """Validate a Gateway address before issuing any health request.

    `lens.nexus` declares only `network:localhost`, so the health probe requires
    a clean loopback http:// or https:// origin (localhost, 127.0.0.1, ::1) with
    optional valid port (1..=65535), no embedded credentials, no query/fragment,
    and no path.
    """
    if not isinstance(url, str):
        return None
    trimmed = url.strip()
    if (
        not trimmed
        or len(trimmed) > 2048
        or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in trimmed)
        or "#" in trimmed
        or "?" in trimmed
    ):
        return None
    try:
        parsed = httpx.URL(trimmed)
    except (TypeError, ValueError, httpx.InvalidURL):
        return None
    if (
        parsed.scheme not in ("http", "https")
        or parsed.host not in _LOOPBACK_HOSTS
        or parsed.userinfo
        or parsed.query
        or parsed.fragment
        or parsed.raw_path not in (b"", b"/")
        or parsed.port == 0
    ):
        return None
    return trimmed.rstrip("/")


async def _run_gateway_health_probe(url: str) -> bool:
    validated = _validate_gateway_probe_url(url)
    if validated is None:
        return False
    timed_out = False
    try:
        async with open_httpx_client(
            url=validated,
            client_cls=httpx.AsyncClient,
            timeout=_HEALTH_TIMEOUT_S,
            trust_env=False,
            follow_redirects=False,
        ) as client:
            response = await client.get(validated + _HEALTH_PATH)
        healthy = 200 <= response.status_code < 300
    except httpx.TimeoutException:
        timed_out = True
        healthy = False
    except httpx.HTTPError:
        healthy = False
    now = time.monotonic()
    if healthy:
        _health_consecutive_timeouts.pop(url, None)
    elif timed_out:
        prev = _health_cache.get(url)
        prior_timeouts = _health_consecutive_timeouts.get(url, 0)
        _health_consecutive_timeouts[url] = prior_timeouts + 1
        if prev is not None and prev[1] and prior_timeouts == 0:
            # One slow health answer on an already-healthy Gateway must not take
            # the screen offline; keep the existing connection until a real drop
            # or a second consecutive timeout confirms it is gone.
            logger.warning(
                "Gateway health probe slow (timed out) for %s; keeping existing connection",
                url,
            )
            healthy = True
    else:
        _health_consecutive_timeouts.pop(url, None)
    _health_cache[url] = (now, healthy)
    if len(_health_cache) > _HEALTH_CACHE_LIMIT:
        for stale_url, (checked_at, was_healthy) in list(_health_cache.items()):
            ttl = _HEALTH_TTL_S if was_healthy else _HEALTH_FAIL_TTL_S
            if stale_url != url and (now - checked_at) >= ttl:
                _health_cache.pop(stale_url, None)
                _health_consecutive_timeouts.pop(stale_url, None)
        while len(_health_cache) > _HEALTH_CACHE_LIMIT:
            oldest_url = next(iter(_health_cache))
            _health_cache.pop(oldest_url, None)
            _health_consecutive_timeouts.pop(oldest_url, None)
    return healthy


def _invalidate_gateway_health(url: str) -> None:
    """Bust the cache after an upstream failure so the NEXT call re-resolves
    through the candidate chain (contract §2: failure invalidates)."""
    _health_cache.pop(url, None)
    _health_consecutive_timeouts.pop(url, None)


class _SteerMetNoTurn(PluginCommandError):
    """Nexus answered the redirect in words that no turn was running. Its record decides."""


class _GatewayOffline(PluginCommandError):
    """A failed transport or health check tied to a known candidate URL."""

    def __init__(self, message: str, url: str, *, kind: str):
        super().__init__(message, kind=kind)
        self.offline_gateway_url = url


async def resolve_gateway_url(
    *,
    env_url: str | None,
    stored_url: str | None,
    discovery: dict[str, Any],
    legacy_url: str | None,
    previous_selection: tuple[str, str] | None = None,
    previous_discovery_url: str | None = None,
    live_url: str | None = None,
    probe=_probe_gateway_health,
    pid_alive=_pid_alive,
) -> tuple[str, str]:
    """Pure resolution per the contract: returns (url, source);
    probe/pid_alive injectable for tests."""
    tried: list[tuple[str, str, str]] = []
    live_norm = live_url.rstrip("/") if live_url else None

    async def _is_healthy(candidate: str) -> bool:
        if live_norm and candidate.rstrip("/") == live_norm:
            return True
        return await probe(candidate)

    # Manual override (operator affordance): a user-stored URL is an EXPLICIT
    # choice and ALWAYS outranks launch env, auto-discovery, and legacy config.
    # Launch env (LENS_NEXUS_GATEWAY_URL) is a first-run default only and is
    # never re-applied over a stored choice. It only persists after a
    # successful health probe at save time, and Auto-detect clears it; an
    # unhealthy stored URL still falls through to discovery so a dead manual
    # target cannot brick the plugin.
    if stored_url:
        if await _is_healthy(stored_url):
            return stored_url, "storage"
        tried.append((stored_url, "storage", "failed health"))
    elif env_url:
        return env_url, "env"
    discovery_url = discovery.get("url") if isinstance(discovery, dict) else None
    if discovery_url:
        pid = discovery.get("pid")
        if pid is not None and not pid_alive(pid):
            tried.append((discovery_url, "discovery", "stale — pid not alive"))
        elif await _is_healthy(discovery_url):
            return discovery_url, "discovery"
        else:
            tried.append((discovery_url, "discovery", "failed health"))
    for candidate, source in ((legacy_url, "legacy"),):
        if not candidate:
            continue
        if await _is_healthy(candidate):
            return candidate, source
        tried.append((candidate, source, "failed health"))
    if not tried:
        message = (
            "nexus gateway not configured — set LENS_NEXUS_GATEWAY_URL, run"
            " `nexus gateway start` (discovery at $NEXUS_HOME/gateway.json),"
            " or store"
            " gatewayUrl in the plugin settings"
        )
        # During a Gateway restart on single-source auto-discovery,
        # gateway.json can be briefly absent while the replacement starts.
        if (
            previous_discovery_url
            and not stored_url
            and not env_url
            and not legacy_url
        ):
            raise _GatewayOffline(message, previous_discovery_url, kind="config")
        raise PluginCommandError(message, kind="config")
    detail = "; ".join(f"{source}: {url} ({why})" for url, source, why in tried)
    message = f"no healthy nexus gateway — candidates tried: {detail}"
    # A dead fallback must not erase a warm viewer's known selection. The
    # caller supplies it only for the same configuration and discovery record.
    if previous_selection and (*previous_selection, "failed health") in tried:
        raise _GatewayOffline(message, previous_selection[0], kind="config")
    # During a Gateway restart on single-source auto-discovery, the old
    # Gateway PID exits ("stale — pid not alive") or a replacement PID/instanceId
    # at the same URL is still starting ("failed health") before passing /health.
    if (
        previous_discovery_url
        and not stored_url
        and not env_url
        and not legacy_url
        and len(tried) == 1
        and tried[0][0] == previous_discovery_url
        and tried[0][1] == "discovery"
    ):
        raise _GatewayOffline(message, previous_discovery_url, kind="config")
    urls = {url for url, _, _ in tried}
    if len(urls) == 1 and all(
        reason in ("failed health", "stale — pid not alive") for _, _, reason in tried
    ):
        raise _GatewayOffline(message, urls.pop(), kind="config")
    raise PluginCommandError(message, kind="config")


def _legacy_config_path() -> Path:
    override = os.environ.get("LENS_CONFIG_DIR")
    root = Path(override).expanduser() if override else (
        Path.home() / ".config" / "egregore-lens"
    )
    return root / "nexus.json"


def _nexus_home() -> Path:
    configured = os.environ.get("NEXUS_HOME")
    return Path(configured).expanduser() if configured else Path.home() / ".nexus"


#: Frontend `ctx.events.on("terminal", ...)` receives payloads emitted here.
TERMINAL_EVENT = "nexus:terminal"

#: Every subscribed reserved `sys.*` developer event is routed onto the
#: plugin's bus lanes (B1, lanes.py). The subscription list is
#: `_BUS_TOPICS`; adding a topic is a one-line append.
from lens_nexus_plugin.lanes import route_fleet_event, route_session_mutation

#: Bounded, target-scoped live conversation mutations. Durable recording
#: progress is read through Gateway history; live projection is separate.
SESSION_STREAM_EVENT = "nexus:session-stream"

#: Dedicated quiet channel for structured Action Board ticket updates.
#: Never uses operator DMs; suppressed from unread marks, notifications, and inbox.
TICKET_UPDATES_CHANNEL = "ticket-updates"
TICKET_UPDATES_TOPIC = f"sys.message.thread.{TICKET_UPDATES_CHANNEL}"
_TICKET_UPDATES_SYNC_LIMIT = 50

#: Reserved topics the plugin subscribes to. sys.fleet.status carries
#: agent_lifecycle events (rail presence); sys.agent.lifecycle delivers
#: command/projection lifecycle progress pushes;
#: sys.message.thread.ticket-updates delivers quiet Action Board updates.
_BUS_TOPICS = (FLEET_STATUS_TOPIC, AGENT_LIFECYCLE_TOPIC, TICKET_UPDATES_TOPIC, "sys.harness.installation")


def _is_ticket_updates_event(event: Any) -> bool:
    """True iff ``event`` belongs strictly to the quiet ``ticket-updates`` channel."""
    if not isinstance(event, dict) or event.get("dm"):
        return False
    topic = event.get("topic")
    thread = event.get("thread")
    if topic is not None:
        if topic != TICKET_UPDATES_TOPIC:
            return False
        if thread is not None and thread != TICKET_UPDATES_CHANNEL:
            return False
        return True
    return thread == TICKET_UPDATES_CHANNEL


class _IntegrationTransport:
    """Adapt existing plugin auth/provenance policy to portable resources.

    ``captured`` (the sibling a source-fenced route uses, see
    ``NexusBackend._source_client``): every request carries the captured
    Gateway and auth into the existing outgoing-request check, so a later
    resolution to another URL or credential refuses before sending, and every
    read re-checks after its body is read that the source is still the one
    captured, discarding the result otherwise. Writes are checked before
    dispatch only; an uncertain write is reported, never retried."""

    def __init__(
        self,
        backend: "NexusBackend",
        gateway: str,
        auth: NexusAuth,
        *,
        captured: bool = False,
        expected_source_generation: str | None = None,
        dispatch_guard: Callable[[], None] | None = None,
    ) -> None:
        self._backend = backend
        self.gateway = gateway
        self._auth = auth
        self._captured = captured
        self._expected_source_generation = expected_source_generation
        self._dispatch_guard = dispatch_guard
        scope = getattr(backend, "_control_scope", None)
        self._control_scope = scope if scope and auth.bearer and backend._control_auth.bearer(scope) == auth.bearer else None

    def _check_source_generation(self, stage: str = "before dispatch") -> None:
        if (
            self._expected_source_generation is not None
            and self._expected_source_generation != self._backend._session_source_generation
        ):
            raise PluginCommandError(
                f"Gateway source generation changed {stage}", kind="upstream"
            )

    async def _check_control_auth(self) -> None:
        if self._control_scope is not None:
            await self._backend._check_control_scope(self._control_scope, self._auth.bearer)

    def _scope_kwargs(self) -> dict[str, Any]:
        return (
            {"captured_scope": (self.gateway, self._auth)}
            if self._captured or self._control_scope else {}
        )

    @property
    def write_authenticated(self) -> bool:
        return self._backend._write_authenticated(self.gateway)

    async def get(
        self,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        anonymous: bool = False,
    ) -> Any:
        await self._check_control_auth()
        self._check_source_generation("before dispatch")
        generation_kwargs = (
            {"expected_source_generation": self._expected_source_generation}
            if self._expected_source_generation is not None
            else {}
        )
        if self._captured:
            payload = await self._backend._get(
                path, params=params, anonymous=anonymous,
                captured_scope=(self.gateway, self._auth),
                **generation_kwargs,
            )
            await self._backend._check_captured_source(self.gateway, self._auth)
            self._check_source_generation("during read")
            return payload
        parts = path.split("/")
        exact_session_models = (
            len(parts) == 6
            and parts[:4] == ["", "api", "v1", "sessions"]
            and bool(parts[4])
            and parts[5] == "models"
        )
        if exact_session_models or (path == "/api/conversation/prompt" and params and (
            "expectedSessionId" in params or "eventsAfter" in params
        )):
            return await self._backend._get(
                path, params=params, anonymous=anonymous,
                captured_scope=(self.gateway, self._auth),
                **generation_kwargs,
            )
        return await self._backend._get(
            path, params=params, anonymous=anonymous,
            **({"captured_scope": (self.gateway, self._auth)} if self._control_scope else {}),
            **generation_kwargs,
        )

    def _effective_dispatch_guard(self) -> Callable[[], None] | None:
        if self._expected_source_generation is None and self._dispatch_guard is None:
            return None

        def _guard() -> None:
            self._check_source_generation("before dispatch")
            if self._dispatch_guard is not None:
                self._dispatch_guard()

        return _guard

    async def post(
        self,
        path: str,
        payload: dict[str, Any],
        *,
        headers: dict[str, str] | None = None,
        expected_status: int | tuple[int, ...] | None = None,
        timeout_s: float | None = None,
    ) -> Any:
        await self._check_control_auth()
        self._check_source_generation("before dispatch")
        effective_timeout = (
            timeout_s
            if timeout_s is not None
            else (_REMOTE_PEER_RPC_TIMEOUT_S if payload.get("node") else None)
        )
        return await self._backend._post_json(
            path,
            payload,
            timeout_s=effective_timeout,
            headers=headers,
            expected_status=expected_status,
            dispatch_guard=self._effective_dispatch_guard(),
            **self._scope_kwargs(),
        )

    async def patch(self, path: str, payload: dict[str, Any]) -> Any:
        await self._check_control_auth()
        self._check_source_generation("before dispatch")
        return await self._backend._patch_json(path, payload, **self._scope_kwargs())

    async def delete(
        self, path: str, *, params: dict[str, Any] | None = None
    ) -> Any:
        await self._check_control_auth()
        self._check_source_generation("before dispatch")
        return await self._backend._delete_json(
            path,
            params,
            dispatch_guard=self._effective_dispatch_guard(),
            **self._scope_kwargs(),
        )


_LINK_ADMIN_ALLOWED_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE"})


_ACCOUNT_ADMIN_PATCH_RE = re.compile(
    r"^/api/v1/(?:"
    r"accounts/[A-Za-z0-9][A-Za-z0-9_-]*/(?:label|proxy)"
    r"|identities/[A-Za-z0-9][A-Za-z0-9_-]*/proxy"
    r")$"
)
# an operator sign-in's status is read over the admin transport.
_ACCOUNT_ADMIN_GET_RE = re.compile(
    r"^/api/v1/accounts/login/[A-Za-z0-9][A-Za-z0-9_-]*$"
)
_ACCOUNT_ADMIN_POST_RE = re.compile(
    r"^/api/v1/(?:"
    r"accounts/[A-Za-z0-9][A-Za-z0-9_-]*/(?:pause|resume|refresh-usage)"
    r"|accounts/login/start"
    r"|accounts/login/[A-Za-z0-9][A-Za-z0-9_-]*/cancel"
    r"|identities/[A-Za-z0-9][A-Za-z0-9_-]*/accounts/attach"
    r")$"
)
_VOICE_CLEANUP_RE = re.compile(r"/api/v1/voice/cleanup")
_ACCOUNT_ADMIN_DELETE_RE = re.compile(
    r"^/api/v1/(?:"
    r"identities/[A-Za-z0-9][A-Za-z0-9_-]*/accounts/[A-Za-z0-9][A-Za-z0-9_-]*"
    r"|accounts/(?!(?:login|opencode)$)[A-Za-z0-9][A-Za-z0-9_-]*"
    r")$"
)
_OPENCODE_KEYS_PATH = "/api/v1/accounts/opencode/keys"
_OPENCODE_KEY_RE = re.compile(_OPENCODE_KEYS_PATH + r"/[a-z0-9][a-z0-9_-]*")


_MCP_GRANTS_ADMIN_GET_PATHS = frozenset(
    {
        "/api/v1/mcp/grants",
        "/api/v1/mcp/grants/effective",
        "/api/v1/mcp/grants/audit",
        "/api/v1/mcp/grants/global",
    }
)
_MCP_GRANTS_ADMIN_POST_PATHS = frozenset(
    {
        "/api/v1/mcp/grants/grant",
        "/api/v1/mcp/grants/revoke",
        "/api/v1/mcp/grants/reset",
        "/api/v1/mcp/grants/global",
    }
)


def _is_owner_path(normalized: str) -> bool:
    return (
        normalized == "/api/v1/links"
        or normalized.startswith("/api/v1/links/")
        or normalized == "/api/v1/devices"
        or normalized.startswith("/api/v1/devices/")
        or normalized == "/api/v1/admin/settings/remote-access"
    )


def _is_link_admin_path(normalized: str, method: str = "GET") -> bool:
    if (
        _is_owner_path(normalized)
        or normalized == "/api/v1/admin/settings/agent-memory"
        or normalized == "/api/v1/device-auth/info"
        or normalized == "/api/login"
    ):
        return True
    if method == "GET" and normalized in _MCP_GRANTS_ADMIN_GET_PATHS:
        return True
    if method == "POST" and normalized in _MCP_GRANTS_ADMIN_POST_PATHS:
        return True
    if method == "GET" and _ACCOUNT_ADMIN_GET_RE.fullmatch(normalized):
        return True
    if method == "PATCH" and _ACCOUNT_ADMIN_PATCH_RE.fullmatch(normalized):
        return True
    if method == "POST" and _ACCOUNT_ADMIN_POST_RE.fullmatch(normalized):
        return True
    if method == "POST" and _VOICE_CLEANUP_RE.fullmatch(normalized):
        return True
    if method == "DELETE" and _ACCOUNT_ADMIN_DELETE_RE.fullmatch(normalized):
        return True
    if method == "POST" and normalized == f"{_OPENCODE_KEYS_PATH}/check":
        return True
    if method in ("PUT", "DELETE") and _OPENCODE_KEY_RE.fullmatch(normalized):
        return True
    return False


def _validate_link_admin_request(
    method: str, path: str, outgoing_url: httpx.URL | None = None
) -> None:
    if not isinstance(method, str) or method not in _LINK_ADMIN_ALLOWED_METHODS:
        raise PluginCommandError(
            "Gateway link transport refused disallowed HTTP method", kind="user"
        )
    if not isinstance(path, str) or not path.startswith("/") or path.startswith("//"):
        raise PluginCommandError(
            "Gateway link transport refused non-relative path", kind="user"
        )
    if "\\" in path or "?" in path or "#" in path:
        raise PluginCommandError(
            "Gateway link transport refused malformed path", kind="user"
        )
    if "%2e" in path.lower():
        raise PluginCommandError(
            "Gateway link transport refused encoded path traversal", kind="user"
        )
    if any(seg in (".", "..") for seg in path.split("/")):
        raise PluginCommandError(
            "Gateway link transport refused path traversal", kind="user"
        )
    decoded_lower = unquote(path).lower()
    if "\\" in decoded_lower or any(seg in (".", "..") for seg in decoded_lower.split("/")):
        raise PluginCommandError(
            "Gateway link transport refused encoded path traversal", kind="user"
        )
    normalized = posixpath.normpath(path)
    if not _is_link_admin_path(normalized, method):
        raise PluginCommandError(
            "Gateway link transport restricted to /api/v1/links, /api/v1/devices, /api/v1/admin/settings/remote-access, /api/v1/admin/settings/agent-memory, and account mutations",
            kind="user",
        )
    if outgoing_url is not None:
        final_raw_path = outgoing_url.raw_path.decode("ascii", errors="strict")
        if "\\" in final_raw_path or "%2e" in final_raw_path.lower():
            raise PluginCommandError(
                "Gateway link transport refused encoded path traversal", kind="user"
            )
        final_decoded = unquote(outgoing_url.path)
        if "\\" in final_decoded or any(
            seg in (".", "..") for seg in final_decoded.split("/")
        ):
            raise PluginCommandError(
                "Gateway link transport refused path traversal", kind="user"
            )
        final_norm = posixpath.normpath(outgoing_url.path)
        if not _is_link_admin_path(final_norm, method):
            raise PluginCommandError(
                "Gateway link transport restricted to /api/v1/links, /api/v1/devices, /api/v1/admin/settings/remote-access, /api/v1/admin/settings/agent-memory, and account mutations",
                kind="user",
            )


class _LinkAdminTransport:
    """Dedicated HTTP transport for `/api/v1/links*` (LinkAdminAuth or explicit credentials)."""

    def __init__(
        self,
        backend: "NexusBackend",
        gateway: str,
        scope: RecordingAuthScope | None,
        bearer: str | None,
        generation: str,
        *,
        explicit_auth: NexusAuth | None = None,
        desktop_owner: bool = False,
    ) -> None:
        self._backend = backend
        self._gateway = gateway
        self.gateway = gateway
        self._scope = scope
        self._bearer = bearer
        self._generation = generation
        self._explicit_auth = explicit_auth
        self._desktop_owner = desktop_owner

    @property
    def write_authenticated(self) -> bool:
        if self._explicit_auth is not None:
            return self._backend._write_authenticated(self._gateway)
        return self._desktop_owner or bool(self._bearer)

    def _check_scope_sync(self) -> None:
        if getattr(self._backend, "_login_in_progress", 0) > 0:
            raise PluginCommandError(
                "Sign-in is in progress; gateway link action cancelled", kind="user"
            )
        env_err = self._backend._env_bearer_error(self._gateway)
        if env_err is not None:
            raise PluginCommandError(env_err, kind="auth")
        if self._backend._session_source_generation != self._generation:
            raise PluginCommandError("Gateway link scope changed before dispatch", kind="user")
        if self._explicit_auth is not None:
            if not self._backend._has_explicit_credentials(self._gateway):
                raise PluginCommandError("Gateway link scope changed before dispatch", kind="user")
            cookie, csrf = self._backend._scoped_pair(self._gateway)
            if (
                self._backend._scoped_bearer(self._gateway),
                cookie,
                csrf,
            ) != (
                self._explicit_auth.bearer,
                self._explicit_auth.human_cookie,
                self._explicit_auth.csrf_token,
            ):
                raise PluginCommandError("Gateway link scope changed before dispatch", kind="user")
            return
        if not self._backend._is_proven_local_gateway(self._gateway):
            self._backend._link_auth.invalidate()
            self._backend._link_scope = None
            raise PluginCommandError("Gateway link scope changed before dispatch", kind="user")
        if (
            self._backend._has_explicit_credentials(self._gateway)
            or getattr(self._backend, "_link_scope", None) != self._scope
            or (
                self._bearer is not None
                and self._backend._link_auth.bearer(self._scope) != self._bearer
            )
        ):
            raise PluginCommandError("Gateway link scope changed before dispatch", kind="user")

    async def _check_scope(self) -> None:
        self._check_scope_sync()
        if self._explicit_auth is not None:
            url, _source = await self._backend._resolve_gateway()
            if url != self._gateway:
                raise PluginCommandError("Gateway link scope changed before dispatch", kind="user")
        else:
            if await self._backend._recording_auth_scope() != self._scope:
                raise PluginCommandError("Gateway link scope changed before dispatch", kind="user")
        self._check_scope_sync()

    def _headers(self) -> dict[str, str]:
        if self._explicit_auth is not None:
            return self._explicit_auth.headers_for(self._gateway)
        return {"Authorization": authorization_header(self._bearer)} if self._bearer is not None else {}

    def _verify_outgoing_request(
        self, request: httpx.Request, path: str, expected_headers: httpx.Headers
    ) -> None:
        _validate_link_admin_request(request.method, path, request.url)
        if request.url.copy_with(path="/", query=None, fragment=None) != httpx.URL(
            self._gateway.rstrip("/") + "/"
        ) or any(
            request.headers.get(key) != expected_headers.get(key)
            for key in ("authorization", "cookie", "x-nexus-csrf")
        ):
            raise PluginCommandError("Gateway link HTTP scope changed before dispatch", kind="user")

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
        timeout_s: float | None = None,
        accept_status: tuple[int, ...] = (),
    ) -> Any:
        _validate_link_admin_request(method, path)
        await self._check_scope()
        if self._desktop_owner:
            if not _is_owner_path(path):
                raise PluginCommandError("Unsupported desktop owner request", kind="user")
            origin = self._gateway.rstrip("/")
            # Built through the outbound guard's constructor: this Request is never
            # dispatched by httpx — its raw path and body are signed and sent over
            # the local daemon IPC owner channel below (loopback Gateway only).
            request = build_httpx_request(
                method, origin + path, params=params or None, json=json_body
            )
            self._verify_outgoing_request(request, path, httpx.Headers())
            try:
                status, content = await _daemon_ipc.gateway_owner_request(
                    method, origin, request.url.raw_path.decode("ascii"), request.content,
                    nexus_home=_nexus_home(), before_write=self._check_scope_sync,
                )
            except _daemon_ipc.DaemonIpcUnavailable:
                raise PluginCommandError("Nexus could not confirm the Gateway owner request", kind="unavailable") from None
            await self._check_scope()
            return self._result(httpx.Response(status, content=content), path, accept_status)
        if self._explicit_auth is not None and method in ("POST", "PUT", "PATCH", "DELETE"):
            self._backend._require_csrf_for_cookie_writes(self._gateway)
        headers = self._headers()
        try:
            from lens.trace_context import inject_trace_header

            headers = inject_trace_header(headers)
        except Exception:
            pass
        expected_headers = httpx.Headers(headers)

        async def _on_request(request: httpx.Request) -> None:
            self._check_scope_sync()
            self._verify_outgoing_request(request, path, expected_headers)

        try:
            async with open_httpx_client(
                base_url=self._gateway,
                headers=headers,
                client_cls=httpx.AsyncClient,
                timeout=(
                    timeout_s
                    if timeout_s is not None
                    else _LOGIN_START_TIMEOUT_S
                    if path == _LOGIN_START_PATH
                    else _VOICE_CLEANUP_TIMEOUT_S
                    if path == _VOICE_CLEANUP_PATH
                    else _TIMEOUT_S
                ),
                trust_env=False,
                follow_redirects=False,
                event_hooks={"request": [_on_request]},
            ) as client:
                await self._check_scope()
                outgoing = client.build_request(
                    method, path, params=params or None, json=json_body
                )
                self._verify_outgoing_request(outgoing, path, expected_headers)
                await self._check_scope()
                self._check_scope_sync()
                response = await send_guarded_httpx_request(
                    client, outgoing, auth=None, follow_redirects=False
                )
                await response.aread()
        except httpx.HTTPError as err:
            _invalidate_gateway_health(self._gateway)
            raise NexusUpstreamError(
                f"nexus gateway unreachable at {self._gateway}: {err}",
                path=path,
            ) from err
        await self._check_scope()
        return self._result(response, path, accept_status)

    def _result(self, response: httpx.Response, path: str, accept_status: tuple[int, ...]) -> Any:
        if response.status_code == 401 and self._explicit_auth is None:
            if self._bearer is not None:
                self._backend._reject_link_auth(response.status_code)
            raise NexusUpstreamError(
                "Gateway link admin authentication unavailable: HTTP 401",
                status_code=401,
                path=path,
            )
        if response.status_code >= 400 and response.status_code not in accept_status:
            detail = parse_gateway_error(response.text)
            raise NexusUpstreamError(
                f"nexus gateway {response.status_code} on {path}: {without_keys(response.text)[:200]}",
                status_code=response.status_code,
                path=path,
                error_code=detail.code,
                error_message=without_keys(detail.message) if detail.message else detail.message,
                error_name=detail.name,
                thread_id=detail.thread_id,
            )
        if not response.content:
            return {}
        try:
            return response.json()
        except ValueError as err:
            raise NexusUpstreamError(
                f"nexus gateway returned invalid JSON on {path}",
                path=path,
            ) from err

    async def get(
        self,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        anonymous: bool = False,
    ) -> Any:
        return await self._request("GET", path, params=params)

    async def post(self, path: str, payload: dict[str, Any]) -> Any:
        return await self._request("POST", path, json_body=payload)

    async def patch(self, path: str, payload: dict[str, Any]) -> Any:
        return await self._request("PATCH", path, json_body=payload)

    async def put(self, path: str, payload: dict[str, Any]) -> Any:
        return await self._request("PUT", path, json_body=payload)

    async def delete(
        self,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        payload: dict[str, Any] | None = None,
        timeout_s: float | None = None,
        accept_status: tuple[int, ...] = (),
    ) -> Any:
        return await self._request(
            "DELETE", path, params=params, json_body=payload, timeout_s=timeout_s, accept_status=accept_status
        )


class AgentAutoApproveToggle(HookScope):
    enabled: StrictBool
    revision: StrictInt


class AgentAutoApproveState(HookWire):
    enabled: bool
    revision: int


def gateway_auto_approve_enabled(result: object) -> bool | None:
    """The flag from GET/PUT /api/v1/agents/{id}/permissions/auto-approve.

    The Gateway answers ``{"ok": true, "agentId": ..., "autoApprovePermissions": bool}``.
    """
    value = result.get("autoApprovePermissions") if isinstance(result, dict) else None
    return value if isinstance(value, bool) else None


class NexusBackend:

    #: Told about every bus event, so the Jobs list follows what a job sends.
    _message_seen: Callable[[dict[str, Any]], None] | None = None
    def __init__(self, host: BackendHost):
        from . import local_install
        self._local_installer = local_install.LocalInstaller() if local_install.supported() else None
        self._host = host
        # Local bridge mode is strictly opt-in from renderer feature switches so
        # switches-off boots preserve the existing Gateway-only contract.
        self._local_bridge_mode: bool = False
        self._agents_subscribed = False
        # Gateway owns recording. Lens observes live state and reads history;
        # missing SDK/configuration never grants local storage authority.
        self._observers = ObserveRegistry()
        self._runtime_watches = RuntimeWatchRegistry()
        self._hook_watches = HookWatchRegistry()
        self._auto_approve_app = None
        self._portable_control_proof = None
        # One in-flight send_now per exact lane, tagged with the session source generation it was
        # admitted under: a caller under a newer source never joins (or inherits) an older task.
        self._send_now_inflight: dict[tuple[str, str, str], tuple[str, asyncio.Task[NexusOkResult]]] = {}
        self._compact_pending: dict[str, dict[str, Any]] = {}
        self._compact_dispositions: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._compact_disposition_lock = threading.Lock()
        self._compact_pending_expiry_s: float = (
            _SESSION_COMMAND_TIMEOUT_S + _COMPACT_COMMAND_TIMEOUT_S + 5.0
        )
        # Live terminal attaches, keyed by generated attachId.
        self._terminals: dict[str, TerminalAttach] = {}
        # Process-wide reserved-topic subscriber (the generic bus lane);
        # started on the first members read (gateway known + rail exists).
        self._fleet: TopicEventReader | None = None
        # The authority (headers) the current reader was started with: reuse
        # needs the same URL, topics AND credentials.
        self._fleet_headers: dict[str, str] | None = None
        # Ambient topics follow whichever Gateway the reader runs on (legacy
        # unbound lanes). Captured topics (topic, Gateway) are subscribed only
        # on their own Gateway, so an ambient members refresh never replays a
        # linked thread's name-topic on another Gateway.
        self._bus_topics: tuple[str, ...] = _BUS_TOPICS
        self._source_topics: tuple[tuple[str, str], ...] = ()
        self._portable_clients: dict[
            tuple[str, str | None, str | None, str | None], Nexus
        ] = {}
        self._http_pool: dict[tuple[Any, ...], httpx.AsyncClient] = {}
        self._http_pool_loops: dict[int, weakref.ref[asyncio.AbstractEventLoop]] = {}
        self._http_pool_loop_ids: dict[int, int] = {}
        self._portable_scope = None
        self._session_source_generation = self._observers.source_generation
        self._question_notes: set[asyncio.Task[Any]] = set()
        self._local_auth_modes = LocalAuthModeCache()
        self._recording_auth = RecordingAuth(
            local_gateway_check=self._is_proven_local_gateway,
            auth_mode_cache=self._local_auth_modes,
        )
        self._control_auth = LocalOperatorAuth(
            local_gateway_check=self._is_proven_local_gateway,
            auth_mode_cache=self._local_auth_modes,
        )
        self._control_scope = None
        self._control_auth_error = None
        self._control_auth_stopped = False
        self._control_auth_loop: asyncio.AbstractEventLoop | None = None
        self._control_auth_refresh_inflight = False
        self._control_auth_refresh_lock = threading.Lock()
        self._control_auth_proactive_timer: asyncio.TimerHandle | None = None
        self._last_control_bearer: tuple[RecordingAuthScope, str] | None = None
        self._last_control_proof = None
        self._observers.set_on_auth_error(self._schedule_local_operator_auth_refresh)
        self._control_auth_retry_failures = 0
        self._control_auth_retry_after = 0.0
        self._control_auth_retry_epoch = 0
        self._control_auth_last_boot_id: str | None = None
        self._control_auth_backoff_boot_id: str | None = None
        self._control_auth_rejected_bearer: tuple[RecordingAuthScope, str] | None = None
        self._gateway_unready_for_auth = False
        self._link_auth = LinkAdminAuth(
            login_in_progress=lambda: getattr(self, "_login_in_progress", 0) > 0,
            local_gateway_check=self._is_proven_local_gateway,
            auth_mode_cache=self._local_auth_modes,
        )
        self._link_scope = None
        self._link_auth_error = None
        self._link_auth_stopped = False
        # Rail unread answers by (viewer, conversation): reused while the
        # channel's latest time and the stored anchor are unchanged. Bounded.
        self._rail_cache: OrderedDict[tuple[str, str], tuple[str, dict]] = OrderedDict()
        # Single-flight coalescer for concurrent GET /api/v1/threads calls on the
        # exact same (gateway, auth, generation) scope.
        self._threads_list_inflight: dict[tuple[Any, ...], asyncio.Task[Any]] = {}
        # Event-invalidated per-scope cache for GET /api/v1/agents/:id/metadata
        # affordances: eliminates the 24x metadata fanout on every members read.
        self._affordance_cache: OrderedDict[tuple[str, str, str], tuple[float, dict[str, Any]]] = OrderedDict()
        self._affordance_inflight: dict[tuple[str, str, str], asyncio.Task[dict[str, Any]]] = {}
        self._affordance_global_gen: int = 0
        self._affordance_ref_gen: dict[str, int] = {}
        self._affordance_cache_ttl_s: float = 300.0
        self._affordance_cache_max: int = 512
        # Event-invalidated, generation-fenced, single-flight caches for
        # GET /api/v1/members and GET /api/v1/runtimes: active only
        # while the Gateway /api/v1/members/events push stream is live.
        self._roster_cache_lock = threading.Lock()
        self._members_cache: OrderedDict[tuple[str, str], tuple[float, NexusMembersResult]] = OrderedDict()
        self._members_inflight: dict[tuple[str, str], asyncio.Task[NexusMembersResult]] = {}
        self._members_cache_gen: int = 0
        self._members_cache_ttl_s: float = 15.0
        self._runtimes_cache: OrderedDict[tuple[str, str], tuple[float, NexusRuntimesResult]] = OrderedDict()
        self._runtimes_inflight: dict[tuple[str, str], asyncio.Task[NexusRuntimesResult]] = {}
        self._runtimes_cache_gen: int = 0
        self._runtimes_cache_ttl_s: float = 15.0
        # Per-scope TTL + single-flight cache for live MCP Hub provider probes (
        # bridge latency tail: prevents 3.1s agent_config_library stalls on repeated opens).
        self._hub_providers_cache: OrderedDict[tuple[str, str, str], tuple[float, float, dict[str, dict[str, Any]], bool]] = OrderedDict()
        self._hub_providers_inflight: dict[tuple[str, str, str], asyncio.Task[tuple[dict[str, dict[str, Any]], bool]]] = {}
        self._hub_providers_gen: int = 0
        self._accounts_mgr: Any = None
        self._live_writer_id = uuid.uuid4().hex
        self._live_write_epoch = 0
        self._login_in_progress = 0
        self._operator_lifecycle_auth_cache: dict[
            tuple[str, str | None, str | None, str | None, str | None], bool
        ] = {}
        self._lane_mirror_tasks: dict[tuple[str, str, str], asyncio.Task[None]] = {}

    def _schedule_lane_mirror(
        self,
        lane: tuple[str, str, str],
        work,
        *,
        error_message: str = "lane copy mirror failed (non-authoritative)",
    ) -> None:
        """Mirror a validated PACT page into disposable SQLite off the hot return path."""
        tasks = getattr(self, "_lane_mirror_tasks", None)
        if tasks is None:
            tasks = self._lane_mirror_tasks = {}
        previous = tasks.get(lane)

        async def _runner() -> None:
            if previous is not None and not previous.done():
                try:
                    await previous
                except asyncio.CancelledError:
                    pass
                except Exception:
                    pass
            try:
                await work()
            except asyncio.CancelledError:
                raise
            except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
                logger.exception(error_message)

        task = asyncio.create_task(_runner())
        tasks[lane] = task

        def _cleanup(done: asyncio.Task[None]) -> None:
            if tasks.get(lane) is done:
                tasks.pop(lane, None)

        task.add_done_callback(_cleanup)

    async def flush_lane_mirrors(self, lane: tuple[str, str, str] | None = None) -> None:
        """Await pending background SQLite backup mirrors (used on shutdown and backup cache reads)."""
        tasks = getattr(self, "_lane_mirror_tasks", None)
        if not tasks:
            return
        if lane is not None:
            task = tasks.get(lane)
            if task is not None and not task.done():
                await asyncio.gather(task, return_exceptions=True)
            return
        pending = [task for task in list(tasks.values()) if not task.done()]
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    def _invalidate_hook_watches(self, *, renewal=None) -> None:
        if not hasattr(self, "_hook_watches"):
            return
        revision = (self._hook_watches.invalidate_all() if renewal is None
                    else self._hook_watches.invalidate_all(renewal=renewal))
        app = getattr(self, "_auto_approve_app", None)
        if revision is not None and app is not None:
            try:
                app.emit("nexus:hook-requests", {"kind": "auto-approve-reset", "revision": revision})
            except Exception:
                logger.warning("Could not notify Lens of permission auto-approve reset")

    def _invalidate_session_sources(self, *, retire_control: bool = True) -> None:
        # Invalidate before replacement: callbacks and reads from a previous
        # incarnation must never acquire the replacement's authority.
        cache = getattr(self, "_operator_lifecycle_auth_cache", None)
        if isinstance(cache, dict):
            cache.clear()
        self._invalidate_hook_watches()
        self._portable_control_proof = None
        if hasattr(self, "_runtime_watches"):
            self._runtime_watches.invalidate_all()
        for client in getattr(self, "_portable_clients", {}).values():
            client.sessions.invalidate()
        self._portable_clients = {}
        retiring_streams = getattr(self, "_retiring_session_streams", None)
        if retiring_streams:
            for stream in tuple(retiring_streams):
                stream.invalidate()
            retiring_streams.clear()
        self._portable_scope = None
        self._clear_http_pool()
        if retire_control and hasattr(self, "_recording_auth"):
            self._recording_auth.invalidate()
        if retire_control and hasattr(self, "_control_auth"):
            self._cancel_proactive_control_auth_refresh()
            self._control_auth.invalidate()
            self._control_scope = None
            self._control_auth_error = None
            self._control_auth_stopped = False
            self._last_control_bearer = None
            self._last_control_proof = None
            self._control_auth_rejected_bearer = None
            self._control_auth_last_boot_id = None
            self._gateway_unready_for_auth = False
            self._reset_control_auth_retry()
        if retire_control and hasattr(self, "_link_auth"):
            self._link_auth.invalidate()
            self._link_scope = None
            self._link_auth_error = None
            self._link_auth_stopped = False
        if retire_control:
            self._last_gateway_selection = None
            self._last_discovery_only_gateway = None
            self._last_proved_viewer = None
            self._session_source_generation = uuid.uuid4().hex
        self._invalidate_affordance_cache(reason="source_invalidated")
        self._invalidate_roster_cache(reason="source_invalidated")
        self._invalidate_hub_providers_cache(reason="source_invalidated")
        accounts_mgr = getattr(self, "_accounts_mgr", None)
        if accounts_mgr is not None and hasattr(accounts_mgr, "invalidate_cache"):
            accounts_mgr.invalidate_cache("source_invalidated")
        self._observers.invalidate_source(self._session_source_generation)

    def _push_local_operator_stream_headers(self, url: str, bearer: str) -> None:
        """Push rotated local-operator bearer headers to active stream readers."""
        proof_state = self._local_gateway_proof_state(url)
        if self._env_bearer_error(url) is not None or proof_state == "drifted":
            if self._fleet is not None and self._fleet.base_url.rstrip("/") == url.rstrip("/"):
                self._fleet.stop()
                self._fleet = None
                self._fleet_headers = None
            return
        if proof_state != "proven":
            return
        headers = self._fleet_headers_for(bearer, None)
        self._observers.refresh_headers(url, headers)
        if (
            self._fleet is not None
            and self._fleet.base_url.rstrip("/") == url.rstrip("/")
        ):
            updater = getattr(self._fleet, "update_headers", None)
            if callable(updater):
                updater(headers)
            elif hasattr(self._fleet, "_headers"):
                self._fleet._headers = dict(headers)
            self._fleet_headers = dict(headers)

    def _local_operator_continuity(self, scope, bearer):
        continuity = getattr(self._control_auth, "continuity", None) if scope is not None else None
        return continuity(scope, bearer) if callable(continuity) else None

    def _rotate_local_operator_clients(self, url: str, bearer: str, *, renewal=None) -> None:
        """Rotate short-lived local-operator bearer credentials on the same
        authority without silently tearing down active ObserveReaders or leaving
        TopicEventReader on the revoked token."""
        cache = getattr(self, "_operator_lifecycle_auth_cache", None)
        if isinstance(cache, dict):
            cache.clear()
        self._invalidate_hook_watches(renewal=renewal)
        self._portable_control_proof = None
        if hasattr(self, "_runtime_watches"):
            self._runtime_watches.invalidate_all()
        retiring_streams = getattr(self, "_retiring_session_streams", None)
        if retiring_streams is None:
            retiring_streams = set()
            self._retiring_session_streams = retiring_streams
        for client in getattr(self, "_portable_clients", {}).values():
            retire = getattr(client.sessions, "retire_for_auth_rotation", None)
            if callable(retire):
                for stream in retire(new_bearer=bearer):
                    retiring_streams.add(stream)
            else:
                client.sessions.invalidate()
        retiring_streams.difference_update(
            {stream for stream in tuple(retiring_streams) if getattr(stream, "closed", True)}
        )
        self._portable_clients = {}
        self._portable_scope = None
        self._clear_http_pool()
        self._push_local_operator_stream_headers(url, bearer)

    def _schedule_local_operator_auth_refresh(
        self,
        base_url: str,
        rejected_bearer: str | None,
        source_generation: str,
    ) -> None:
        """Schedule a deduplicated local-operator bearer refresh after a fatal WS auth drop."""
        if (
            not rejected_bearer
            or source_generation != self._session_source_generation
            or self._has_explicit_credentials()
            or self._control_auth_stopped
        ):
            return
        scope = self._control_scope
        if scope is None or scope.gateway.rstrip("/") != base_url.rstrip("/"):
            return
        loop = getattr(self, "_control_auth_loop", None)
        if loop is None or loop.is_closed():
            return
        with self._control_auth_refresh_lock:
            if self._control_auth_refresh_inflight:
                return
            self._control_auth_refresh_inflight = True
        try:
            asyncio.run_coroutine_threadsafe(
                self._refresh_local_operator_auth_after_reject(
                    base_url, rejected_bearer, source_generation
                ),
                loop,
            )
        except RuntimeError:
            with self._control_auth_refresh_lock:
                self._control_auth_refresh_inflight = False

    @staticmethod
    def _emit_bearer_refresh_log(
        *,
        trigger: str,
        outcome: str,
        summary: str,
        gateway: str | None = None,
        error: str | None = None,
    ) -> None:
        try:
            from lens.trace_context import LENS_NEXUS_CHAT_COMPONENT, emit_lens_nexus_event
            data: dict[str, Any] = {"trigger": trigger}
            if gateway:
                data["gateway"] = gateway
            if error:
                data["error"] = error
            emit_lens_nexus_event(
                event="chat.auth.bearer_refresh",
                summary=summary,
                level="info" if outcome == "ok" else "warn",
                component=LENS_NEXUS_CHAT_COMPONENT,
                outcome=outcome,
                data=data,
            )
        except Exception:  # noqa: BLE001
            pass

    async def _refresh_local_operator_auth_after_reject(
        self,
        base_url: str,
        rejected_bearer: str,
        source_generation: str,
    ) -> None:
        try:
            if (
                source_generation != self._session_source_generation
                or self._has_explicit_credentials()
                or self._control_auth_stopped
            ):
                return
            scope = self._control_scope
            if scope is None or scope.gateway.rstrip("/") != base_url.rstrip("/"):
                return
            _invalidate_gateway_health(base_url)
            current_scope = await self._recording_auth_scope()
            if (
                current_scope != scope
                or source_generation != self._session_source_generation
                or self._has_explicit_credentials()
            ):
                return
            current_bearer = self._control_auth.bearer(scope)
            if current_bearer:
                if current_bearer != rejected_bearer:
                    self._push_local_operator_stream_headers(scope.gateway, current_bearer)
                    return
            else:
                last = getattr(self, "_last_control_bearer", None)
                rejected_last = getattr(self, "_control_auth_rejected_bearer", None)
                matches_last = last is not None and last[0] == scope and last[1] == rejected_bearer
                matches_rejected = (
                    rejected_last is not None
                    and rejected_last[0] == scope
                    and rejected_last[1] == rejected_bearer
                )
                if not matches_last and not matches_rejected:
                    return
            await self._ensure_local_operator_auth(
                (scope.gateway, scope.source), force_refresh=True
            )
            self._emit_bearer_refresh_log(
                trigger="auth_error",
                outcome="ok",
                summary="local-operator bearer refreshed (after_auth_error)",
                gateway=scope.gateway,
            )
        except Exception as err:  # noqa: BLE001 — background observer recovery must not crash loop
            self._emit_bearer_refresh_log(
                trigger="auth_error",
                outcome="fail",
                summary="local-operator bearer refresh failed (after_auth_error)",
                gateway=scope.gateway if "scope" in locals() and scope is not None else None,
                error=str(err),
            )
            logger.debug("background local-operator auth refresh failed", exc_info=True)
        finally:
            with self._control_auth_refresh_lock:
                self._control_auth_refresh_inflight = False

    def _cancel_proactive_control_auth_refresh(self) -> None:
        timer = getattr(self, "_control_auth_proactive_timer", None)
        self._control_auth_proactive_timer = None
        if timer is not None:
            try:
                timer.cancel()
            except Exception:  # noqa: BLE001
                pass

    def _has_active_local_operator_streams(self, gateway: str) -> bool:
        target = gateway.rstrip("/")
        observers = getattr(self, "_observers", None)
        readers = getattr(observers, "_readers", None)
        if isinstance(readers, dict):
            for reader in list(readers.values()):
                if str(getattr(reader, "_base_url", "")).rstrip("/") == target:
                    return True
        fleet = getattr(self, "_fleet", None)
        if fleet is not None and str(getattr(fleet, "base_url", "")).rstrip("/") == target:
            return True
        return False

    def _schedule_proactive_control_auth_refresh(
        self,
        scope: RecordingAuthScope,
        *,
        lead_ms: int = 120_000,
    ) -> None:
        """Schedule a single proactive bearer rotation before expiry so active
        ObserveReaders refresh in-band instead of dropping with 401."""
        self._cancel_proactive_control_auth_refresh()
        if (
            self._has_explicit_credentials()
            or self._control_auth_stopped
            or self._control_scope != scope
        ):
            return
        expires_at = self._control_auth.expires_at(scope)
        if expires_at is None:
            return
        loop = getattr(self, "_control_auth_loop", None)
        if loop is None or loop.is_closed() or not loop.is_running():
            return
        remaining_ms = expires_at - self._control_auth._now_ms() - lead_ms
        delay_s = max(1.0, remaining_ms / 1000.0)
        generation = self._session_source_generation

        def _arm() -> None:
            self._cancel_proactive_control_auth_refresh()
            if (
                generation != self._session_source_generation
                or self._has_explicit_credentials()
                or self._control_auth_stopped
                or self._control_scope != scope
            ):
                return
            try:
                self._control_auth_proactive_timer = loop.call_later(
                    delay_s,
                    self._on_proactive_control_auth_timer,
                    scope,
                    generation,
                )
            except RuntimeError:
                self._control_auth_proactive_timer = None

        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            _arm()
        else:
            try:
                loop.call_soon_threadsafe(_arm)
            except RuntimeError:
                self._control_auth_proactive_timer = None

    def _on_proactive_control_auth_timer(
        self,
        scope: RecordingAuthScope,
        source_generation: str,
    ) -> None:
        self._control_auth_proactive_timer = None
        if (
            source_generation != self._session_source_generation
            or self._has_explicit_credentials()
            or self._control_auth_stopped
            or self._control_scope != scope
        ):
            return
        if not self._has_active_local_operator_streams(scope.gateway):
            return
        with self._control_auth_refresh_lock:
            if self._control_auth_refresh_inflight:
                return
            self._control_auth_refresh_inflight = True
        try:
            asyncio.create_task(
                self._proactive_refresh_local_operator_auth(scope, source_generation)
            )
        except RuntimeError:
            with self._control_auth_refresh_lock:
                self._control_auth_refresh_inflight = False

    async def _proactive_refresh_local_operator_auth(
        self,
        scope: RecordingAuthScope,
        source_generation: str,
    ) -> None:
        try:
            if (
                source_generation != self._session_source_generation
                or self._has_explicit_credentials()
                or self._control_auth_stopped
                or self._control_scope != scope
            ):
                return
            current_scope = await self._recording_auth_scope()
            if (
                current_scope != scope
                or source_generation != self._session_source_generation
                or self._has_explicit_credentials()
            ):
                return
            await self._ensure_local_operator_auth(
                (scope.gateway, scope.source), force_refresh=True
            )
            self._emit_bearer_refresh_log(
                trigger="proactive",
                outcome="ok",
                summary="local-operator bearer refreshed (proactive)",
                gateway=scope.gateway,
            )
        except Exception as err:  # noqa: BLE001 — background refresh must not crash loop
            self._emit_bearer_refresh_log(
                trigger="proactive",
                outcome="fail",
                summary="local-operator bearer refresh failed (proactive)",
                gateway=scope.gateway,
                error=str(err),
            )
            logger.debug("proactive local-operator auth refresh failed", exc_info=True)
        finally:
            with self._control_auth_refresh_lock:
                self._control_auth_refresh_inflight = False

    def close(self) -> None:
        """Cancel all pending compact timers/bookkeeping and stop observers."""
        if installer := getattr(self, "_local_installer", None):
            installer.close()
        self._cancel_proactive_control_auth_refresh()
        for cid in list(getattr(self, "_compact_pending", ())):
            self._pop_compact_pending(cid)
        observers = getattr(self, "_observers", None)
        if observers is not None and hasattr(observers, "stop_all"):
            observers.stop_all()

    async def shutdown(self) -> None:
        # First, and not for long: what only Lens knows. Nothing new is taken in from here on, and
        # what was taken in is saved while its readers are still there.
        self._observers.set_on_mutation(None)
        with self._live_saves_lock:
            self._live_saves_closed = True
        await asyncio.to_thread(self._finish_live_saves)
        await self.flush_lane_mirrors()
        self.close()
        if provider := getattr(self, "_speech_provider", None):
            await provider.shutdown()

    async def _nexus(self) -> Nexus:
        """One portable client per resolved Gateway/auth scope."""
        url, _source = await self._resolve_gateway()
        _assert_loopback(url)
        env_err = self._env_bearer_error(url)
        if env_err is not None:
            raise PluginCommandError(env_err, kind="auth")
        await self._ensure_local_operator_auth((url, _source))
        bearer = self._scoped_bearer(url)
        cookie, csrf = self._scoped_pair(url)
        key = (url, bearer, cookie, csrf)
        prev_scope = getattr(self, "_portable_scope", None)
        previous_proof = getattr(self, "_portable_control_proof", None)
        control_scope = getattr(self, "_control_scope", None)
        proof = (self._local_operator_continuity(control_scope, bearer)
                 if cookie is None and csrf is None else None)
        if prev_scope is not None and (prev_scope != key or previous_proof != proof):
            same_control_rotation = (
                self._control_scope is not None
                and prev_scope[0] == url
                and bearer is not None
                and cookie is None
                and csrf is None
            )
            transient_local_unavailable = (
                self._control_scope is not None
                and prev_scope[0] == url
                and bearer is None
                and cookie is None
                and csrf is None
                and self._local_gateway_proof_state(url) == "unavailable"
            )
            if same_control_rotation:
                renewal = None
                if (proof is not None and previous_proof == proof
                        and prev_scope[1] is not None and prev_scope[1] != bearer
                        and prev_scope[2:] == (None, None)):
                    renewal = (NexusAuth(gateway=url, bearer=prev_scope[1]),
                               NexusAuth(gateway=url, bearer=bearer))
                self._rotate_local_operator_clients(url, bearer, renewal=renewal)
            elif transient_local_unavailable:
                # Local Gateway is temporarily absent/restarting: return an unauthenticated
                # client without tearing down active streams or retiring _control_scope.
                auth = NexusAuth(bearer=None, human_cookie=None, csrf_token=None, gateway=url)
                client = Nexus(
                    gateway=url,
                    auth=auth,
                    http_transport=_IntegrationTransport(self, url, auth),
                )
                client.sessions.source_generation = self._session_source_generation
                return client
            else:
                # Authority or explicit credential change invalidates all session sources.
                self._invalidate_session_sources(retire_control=self._control_scope is None)
        self._portable_scope = key
        self._portable_control_proof = proof
        clients = getattr(self, "_portable_clients", None)
        if clients is None:
            clients = self._portable_clients = {}
        client = clients.get(key)
        if client is None:
            auth = NexusAuth(bearer=bearer, human_cookie=cookie, csrf_token=csrf, gateway=url)
            client = Nexus(
                gateway=url,
                auth=auth,
                http_transport=_IntegrationTransport(self, url, auth),
            )
            client.sessions.source_generation = self._session_source_generation
            clients[key] = client
        return client

    async def _source_client(
        self,
        expected_gateway_url: str | None,
        *,
        expected_source_generation: str | None = None,
    ) -> Nexus:
        """One resolution per route. Omitted selector: the legacy ambient
        client, unchanged. With a selector: compare it once against the one
        resolved client (trailing slashes as in the session routes), then
        return a sibling client on a CAPTURED transport: every request is
        checked against that Gateway and auth before dispatch, and every read
        re-checks currency after its body is read. Nothing is subscribed,
        read or written before the comparison."""
        if expected_gateway_url is None:
            portable = await self._nexus()
            if (
                expected_source_generation is not None
                and expected_source_generation != self._session_source_generation
            ):
                raise PluginCommandError("Gateway source generation changed before dispatch", kind="stale")
            return portable
        client, _gateway, _auth = await self._captured_source(
            expected_gateway_url,
            expected_source_generation=expected_source_generation,
        )
        return client

    async def _captured_source(
        self,
        expected_gateway_url: str,
        *,
        mismatch: str = "thread gateway no longer matches the captured gateway",
        expected_source_generation: str | None = None,
    ) -> tuple[Nexus, str, NexusAuth]:
        """`_source_client` with a selector, also returning the captured
        Gateway URL and auth for callers that subscribe on that source."""
        _require_local_gateway(expected_gateway_url)
        portable = await self._nexus()
        if (
            expected_source_generation is not None
            and expected_source_generation != self._session_source_generation
        ):
            raise PluginCommandError("Gateway source generation changed before read", kind="upstream")
        # `_nexus()` set the key of the client it returned synchronously, with
        # no await since: (resolved URL as the HTTP client will use it, bearer,
        # cookie, csrf).
        scope = getattr(self, "_portable_scope", None)
        gateway = portable.configured_gateway
        if (
            not scope or not isinstance(gateway, str) or not gateway
            or not _same_nexus(expected_gateway_url, gateway)
        ):
            raise PluginCommandError(mismatch, kind="user")
        url, bearer, cookie, csrf = scope
        auth = NexusAuth(bearer=bearer, human_cookie=cookie, csrf_token=csrf, gateway=url)
        client = Nexus(
            gateway=url,
            auth=auth,
            http_transport=_IntegrationTransport(
                self,
                url,
                auth,
                captured=True,
                expected_source_generation=expected_source_generation,
            ),
        )
        return client, url, auth

    async def _check_captured_source(self, gateway: str, auth: NexusAuth) -> None:
        """Post-read currency: the source still resolves to the captured
        Gateway with the captured credentials, or the result is discarded."""
        url, _source = await self._resolve_gateway()
        cookie, csrf = self._scoped_pair(url)
        if url != gateway or (self._scoped_bearer(url), cookie, csrf) != (
            auth.bearer, auth.human_cookie, auth.csrf_token
        ):
            raise PluginCommandError(
                "Gateway source scope changed; discard stale read", kind="user"
            )

    def _topics_for(self, url: str) -> tuple[str, ...]:
        """The reader topics for `url`: every ambient topic, then the captured
        topics recorded for exactly this Gateway."""
        captured = tuple(
            topic for topic, gateway in self._source_topics
            if gateway == url and topic not in self._bus_topics
        )
        return (*self._bus_topics, *captured)

    @staticmethod
    def _fleet_headers_for(bearer: str | None, cookie: str | None) -> dict[str, str]:
        headers: dict[str, str] = {}
        if bearer:
            headers["Authorization"] = authorization_header(bearer)
        if cookie:
            headers["Cookie"] = f"nexus_human={cookie}"
        return headers

    def _ensure_fleet_reader(
        self,
        url: str,
        app_handle: "AppHandle",
        topics: tuple[str, ...] | None = None,
        auth: NexusAuth | None = None,
    ) -> None:
        """Start (or restart after a gateway move) the bus-topic reader.

        Best-effort: the push lane is an enhancement over the REST snapshot,
        never a reason to fail the members read itself. `auth` is the
        captured authority of a source-fenced caller; otherwise the scoped
        credentials for `url` are read here. A reader is reused only for the
        same URL, topics and credentials.
        """
        desired_topics = topics or self._topics_for(url)
        discovered_local = _local_gateway_address()
        stored_override = (
            self._usable_str(self._host.storage.get("gatewayUrl"))
            if hasattr(self, "_host") and getattr(self._host, "storage", None) is not None
            else None
        )
        is_discovered_local_gw = (
            getattr(self, "_local_bridge_mode", False)
            and not self._is_remote_gateway_override()
            and isinstance(discovered_local, str)
            and bool(discovered_local.strip())
            and _same_nexus(url, discovered_local)
            and (stored_override is None or _same_nexus(stored_override, discovered_local))
        )
        if self._uses_bridge(url) or is_discovered_local_gw:
            if self._fleet is not None:
                self._fleet.stop()
                self._fleet = None
                self._fleet_headers = None
            return
        if self._env_bearer_error(url) is not None:
            if self._fleet is not None:
                self._fleet.stop()
                self._fleet = None
                self._fleet_headers = None
            return
        if auth is None:
            cookie, csrf = self._scoped_pair(url)
            auth = NexusAuth(bearer=self._scoped_bearer(url), human_cookie=cookie,
                             csrf_token=csrf, gateway=url)
        elif auth.bearer:
            bearer_proof = proof_of(auth.bearer)
            proof_state = (
                classify_operator_proof(bearer_proof, url)
                if bearer_proof is not None
                else "valid"
            )
            local_state = self._local_gateway_proof_state(url)
            is_local_control = (
                getattr(self, "_control_scope", None) is not None
                and self._control_scope.gateway == url
                and self._configured_bearer(url) is None
            )
            if proof_state == "drifted" or (is_local_control and local_state == "drifted"):
                self._retire_drifted_local_operator_auth(url)
                return
            if proof_state == "unavailable" or (is_local_control and local_state == "unavailable"):
                return
        headers = self._fleet_headers_for(auth.bearer, auth.human_cookie)
        if (
            self._fleet is not None
            and self._fleet.base_url == url
            and getattr(self, "_fleet_reader_source_generation", None) == self._session_source_generation
        ):
            current_topics = tuple(getattr(self._fleet, "topics", ()))
            can_reuse_topics = current_topics == desired_topics or (
                set(current_topics).issubset(desired_topics)
                and callable(getattr(self._fleet, "add_topics", None))
            )
            if can_reuse_topics:
                if current_topics != desired_topics:
                    new_topics = tuple(t for t in desired_topics if t not in current_topics)
                    self._fleet.add_topics(new_topics)
                if self._fleet_headers != headers:
                    # rotate credentials in place on the live TopicEventReader
                    # instead of tearing it down (which resets afterSeq to 0, replays
                    # full message history, and aborts /api/v1/members/events).
                    update_headers = getattr(self._fleet, "update_headers", None)
                    if callable(update_headers):
                        update_headers(dict(headers))
                        self._fleet_headers = dict(headers)
                    else:
                        # Fallback for test doubles without update_headers.
                        self._fleet.stop()
                        self._fleet = None
                if self._fleet is not None:
                    if getattr(self._fleet, "push_unsupported", False):
                        self._route_fleet(
                            url,
                            {
                                "kind": "gateway_push_capability",
                                "gatewayUrl": url,
                                "topic": AGENT_LIFECYCLE_TOPIC,
                                "supported": False,
                                "error": getattr(self._fleet, "push_unsupported_error", None)
                                or "sys.agent.lifecycle unsupported",
                            },
                        )
                    return
        prev_after_seq: dict[str, int] | None = None
        prev_stream_epoch: str | None = None
        if self._fleet is not None:
            if (
                self._fleet.base_url == url
                and getattr(self, "_fleet_reader_source_generation", None) == self._session_source_generation
            ):
                snapshot_cursors = getattr(self._fleet, "snapshot_cursors", None)
                if callable(snapshot_cursors):
                    prev_after_seq, prev_stream_epoch = snapshot_cursors()
            self._fleet.stop()

        reader_token = object()
        self._fleet_reader_token = reader_token
        source_generation = self._session_source_generation
        self._fleet_reader_source_generation = source_generation

        async def emit(event: dict[str, Any]) -> None:
            # A stopped/replaced stream can finish after a Gateway or auth move.
            if (getattr(self, "_fleet_reader_token", None) is not reader_token
                    or self._session_source_generation != source_generation):
                return
            if _is_ticket_updates_event(event):
                await self._handle_ticket_updates_event(url, event, app_handle)
                return
            # keep the per-agent metadata affordance cache and event-backed
            # members/runtimes caches consistent with Gateway events.
            ev_kind = event.get("kind")
            if ev_kind == "roster_changed":
                ev_keys = event.get("keys") or ()
                is_resync = bool(event.get("resync"))
                specific_meta_refs = [
                    k[len("agent-metadata:"):].strip()
                    for k in ev_keys
                    if isinstance(k, str)
                    and k.startswith("agent-metadata:")
                    and k[len("agent-metadata:"):].strip()
                ]
                if is_resync or ("agent-metadata" in ev_keys and not specific_meta_refs):
                    self._invalidate_affordance_cache(gateway=url, reason="roster_changed")
                elif specific_meta_refs:
                    for meta_ref in specific_meta_refs:
                        self._invalidate_affordance_cache(
                            gateway=url,
                            agent_ref=meta_ref,
                            reason="roster_changed:agent-metadata",
                        )
                members_changed = (
                    is_resync
                    or "fleet-roster" in ev_keys
                    or "agent-metadata" in ev_keys
                    or "permissions" in ev_keys
                    or bool(specific_meta_refs)
                )
                runtimes_changed = is_resync or "runtimes" in ev_keys
                if members_changed or runtimes_changed:
                    self._invalidate_roster_cache(
                        gateway=url,
                        members=members_changed,
                        runtimes=runtimes_changed,
                        reason="resync" if is_resync else "roster_changed",
                    )
                if (
                    is_resync
                    or "permissions" in ev_keys
                    or "mcp-grants" in ev_keys
                    or "mcp-tools" in ev_keys
                ):
                    self._invalidate_hub_providers_cache(reason="roster_changed")
                if is_resync or "account-roster" in ev_keys or "accounts" in ev_keys:
                    accounts_mgr = getattr(self, "_accounts_mgr", None)
                    if accounts_mgr is not None and hasattr(accounts_mgr, "invalidate_cache"):
                        accounts_mgr.invalidate_cache(
                            reason="resync" if is_resync else "roster_changed:account-roster"
                        )
            elif ev_kind == "mcp_hub_changed":
                self._invalidate_hub_providers_cache(reason="mcp_hub.changed")
            elif ev_kind == "agent_lifecycle":
                self._invalidate_roster_cache(
                    gateway=url,
                    members=True,
                    runtimes=True,
                    reason=f"lifecycle:{event.get('lifecycle')}",
                )
                if event.get("lifecycle") in ("spawned", "removed", "rename"):
                    ev_data = event.get("data") if isinstance(event.get("data"), dict) else {}
                    ref = event.get("agentId") or ev_data.get("agentId") or event.get("sessionId")
                    if isinstance(ref, str) and ref.strip():
                        self._invalidate_affordance_cache(gateway=url, agent_ref=ref.strip(), reason=f"lifecycle:{event.get('lifecycle')}")
                    else:
                        self._invalidate_affordance_cache(gateway=url, reason=f"lifecycle:{event.get('lifecycle')}")
            # B1: into the plugin's own lanes on the Lens bus.
            self._route_fleet(url, event)

        coverage = {"members_covered": True} if self._covers_member_events(url) else {}
        if prev_after_seq or prev_stream_epoch:
            self._fleet = TopicEventReader(
                url,
                dict(headers),
                desired_topics,
                emit,
                initial_after_seq=prev_after_seq,
                initial_stream_epoch=prev_stream_epoch,
                **coverage,
            )
        else:
            self._fleet = TopicEventReader(url, dict(headers), desired_topics, emit, **coverage)
        set_fleet_auth_error = getattr(self._fleet, "set_on_auth_error", None)
        if callable(set_fleet_auth_error):
            def on_fleet_auth_error(rejected_bearer: str | None) -> None:
                if (
                    getattr(self, "_fleet_reader_token", None) is not reader_token
                    or self._session_source_generation != source_generation
                ):
                    return
                self._schedule_local_operator_auth_refresh(
                    url, rejected_bearer, source_generation
                )
            set_fleet_auth_error(on_fleet_auth_error)
        self._fleet_headers = dict(headers)

    async def _maybe_ingest_bus_ticket_update(
        self,
        *,
        gateway: str,
        channel: str,
        sender_id: str | None,
        message_id: str | None,
        body: str | None,
        app_handle: "AppHandle",
    ) -> bool:
        """Ingest a structured ``ticket-update`` bus message via the host door.

        Only accepts messages from the dedicated ``ticket-updates`` channel.
        Author attribution uses ONLY the proved bus sender metadata, never any
        field inside the JSON body. Fails closed and never raises into the bus
        listener.
        """
        if channel != TICKET_UPDATES_CHANNEL:
            return False
        if not isinstance(body, str) or '"ticket-update"' not in body:
            return False
        if not isinstance(sender_id, str) or not sender_id.strip():
            return False
        if not isinstance(message_id, str) or not message_id.strip():
            return False
        receive = getattr(self._host, "receive_project_message", None)
        if not callable(receive):
            return False
        try:
            return bool(
                await receive(
                    "nexus",
                    kind="nexus-agent",
                    source=gateway,
                    sender_id=sender_id.strip(),
                    message_id=message_id.strip(),
                    body=body,
                    app_handle=app_handle,
                    channel=channel,
                )
            )
        except Exception:  # noqa: BLE001 — never crash the bus listener
            logger.exception("ticket-update bus ingestion failed for message %s", message_id)
            return False

    async def _sync_ticket_updates_channel(
        self, gateway: str, app_handle: "AppHandle"
    ) -> None:
        """Fetch the newest bounded page of ``ticket-updates`` on ``gateway`` and ingest."""
        try:
            client, resolved_gateway, _auth = await self._captured_source(
                gateway, mismatch="ticket-updates gateway no longer matches"
            )
            page = await client.threads.history(
                TICKET_UPDATES_CHANNEL, limit=_TICKET_UPDATES_SYNC_LIMIT
            )
            result = NexusHistoryResult.model_validate(
                page.model_dump(by_alias=True)
            )
            await self._maybe_ingest_history_ticket_updates(
                resolved_gateway, TICKET_UPDATES_CHANNEL, result, app_handle
            )
        except Exception:  # noqa: BLE001 — never crash the bus listener
            logger.exception("ticket-updates channel sync failed on %s", gateway)

    async def _handle_ticket_updates_event(
        self, gateway: str, event: dict[str, Any], app_handle: "AppHandle"
    ) -> bool:
        if not _is_ticket_updates_event(event):
            return False
        body = event.get("body")
        if isinstance(body, str):
            sender = event.get("from") or event.get("sender") or event.get("senderId")
            message_id = event.get("messageId") or event.get("id")
            return await self._maybe_ingest_bus_ticket_update(
                gateway=gateway,
                channel=TICKET_UPDATES_CHANNEL,
                sender_id=sender if isinstance(sender, str) else None,
                message_id=message_id if isinstance(message_id, str) else None,
                body=body,
                app_handle=app_handle,
            )
        if event.get("kind") == "message":
            await self._sync_ticket_updates_channel(gateway, app_handle)
        return False

    async def _maybe_ingest_history_ticket_updates(
        self, gateway: str, channel: str, result: NexusHistoryResult, app_handle: "AppHandle"
    ) -> None:
        if channel != TICKET_UPDATES_CHANNEL:
            return
        for entry in result.entries:
            if '"ticket-update"' in entry.body and entry.message_id:
                await self._maybe_ingest_bus_ticket_update(
                    gateway=gateway,
                    channel=channel,
                    sender_id=entry.from_,
                    message_id=entry.message_id,
                    body=entry.body,
                    app_handle=app_handle,
                )

    async def _ensure_conversation_topic(
        self, topic: str, app_handle: "AppHandle"
    ) -> None:
        """Mount-time subscription for one thread/DM metadata lane (ambient:
        follows whichever Gateway resolves)."""
        if topic not in self._bus_topics:
            self._bus_topics = (*self._bus_topics, topic)
        url, _source = await self._resolve_gateway()
        _assert_loopback(url)
        self._ensure_fleet_reader(url, app_handle, self._topics_for(url))

    def _ensure_captured_topic(
        self, topic: str, gateway: str, auth: NexusAuth, app_handle: "AppHandle"
    ) -> None:
        """Subscription for a source-fenced lane, called only AFTER its
        selector was checked: the topic is recorded for `gateway` alone and the
        reader runs on the captured URL and auth, with no second resolution."""
        self._ensure_captured_topics((topic,), gateway, auth, app_handle)

    def _ensure_captured_topics(
        self, topics: tuple[str, ...] | list[str], gateway: str, auth: NexusAuth, app_handle: "AppHandle"
    ) -> None:
        """Register one or more source-fenced topics on `gateway` and start or
        refresh the shared fleet reader at most once for the whole batch."""
        if not topics:
            return
        _assert_loopback(gateway)
        existing = set(self._source_topics)
        added = [
            (topic, gateway)
            for topic in topics
            if (topic, gateway) not in existing and not existing.add((topic, gateway))
        ]
        if added:
            self._source_topics = (*self._source_topics, *added)
        self._ensure_fleet_reader(
            gateway, app_handle, self._topics_for(gateway), auth,
        )

    @staticmethod
    def _usable_str(value: Any) -> str | None:
        return value if isinstance(value, str) and bool(value.strip()) else None

    @staticmethod
    def _read_legacy_config_dict() -> dict[str, Any]:
        legacy_path = _legacy_config_path()
        if not legacy_path.is_file():
            return {}
        try:
            parsed = json.loads(legacy_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as err:
            logger.error("nexus.json unreadable at %s: %s", legacy_path, err)
            return {}
        if not isinstance(parsed, dict):
            logger.error("nexus.json invalid root type at %s: %s", legacy_path, type(parsed).__name__)
            return {}
        return parsed

    # -- config ---------------------------------------------------------------
    async def _resolve_gateway(self) -> tuple[str, str]:
        """Contract C6: read every configured candidate, then resolve."""
        storage = self._host.storage
        discovered = _gateway_discovery()
        legacy = self._read_legacy_config_dict()
        stored_url = self._usable_str(storage.get("gatewayUrl"))
        gateway_choice = self._usable_str(storage.get("gatewayChoice"))
        raw_env_url = self._usable_str(os.environ.get("LENS_NEXUS_GATEWAY_URL"))
        # Launch env is a first-run default only: once the user has saved a
        # Gateway URL or explicitly switched to Auto-detect, env never wins
        # or re-applies over their choice.
        env_url = (
            None
            if (stored_url or gateway_choice in ("manual", "auto"))
            else raw_env_url
        )
        legacy_url = self._usable_str(legacy.get("gatewayUrl"))
        config = (env_url, stored_url, discovered.get("url"), discovered.get("pid"),
                  discovered.get("instanceId"), legacy_url)
        self._remember_local_terminal_gateway(discovered)
        prior = getattr(self, "_last_gateway_selection", None)
        if prior and prior[0] != config:
            self._last_gateway_selection = prior = None
        discovery_only_prior = (
            getattr(self, "_last_discovery_only_gateway", None)
            if (not stored_url and not env_url and not legacy_url)
            else None
        )
        fleet = getattr(self, "_fleet", None)
        live_url = fleet.base_url if (fleet is not None and getattr(fleet, "live", False)) else None
        resolve_kwargs: dict[str, Any] = {
            "env_url": env_url,
            "stored_url": stored_url,
            "discovery": discovered,
            "legacy_url": legacy_url,
            "previous_selection": prior[1] if prior else None,
            "live_url": live_url,
        }
        if discovery_only_prior is not None:
            resolve_kwargs["previous_discovery_url"] = discovery_only_prior
        resolved = await resolve_gateway_url(**resolve_kwargs)
        self._last_gateway_selection = (config, resolved)
        if resolved[1] == "discovery" and not stored_url and not env_url and not legacy_url:
            self._last_discovery_only_gateway = resolved[0]
        else:
            self._last_discovery_only_gateway = None
        return resolved

    def _storage(self):
        return getattr(getattr(self, "_host", None), "storage", None)

    def _is_proven_local_gateway(self, url: str) -> bool:
        from lens_nexus_plugin.recording_auth import is_proven_local_gateway

        return is_proven_local_gateway(url, _gateway_discovery(), pid_alive=_pid_alive)

    def _local_gateway_proof_state(self, url: str) -> str:
        """Classify `url` against local daemon discovery:
        - 'proven': matches live discovered loopback Gateway (same origin, live PID).
        - 'unavailable': valid loopback URL, but discovery is temporarily absent or PID exited.
        - 'drifted': invalid loopback URL, or discovery names a different live Gateway origin.
        """
        from lens_nexus_plugin.recording_auth import canonical_local_gateway_origin

        target = canonical_local_gateway_origin(url)
        if target is None:
            return "drifted"
        discovery = _gateway_discovery()
        if not isinstance(discovery, dict):
            return "unavailable"
        discovered = canonical_local_gateway_origin(discovery.get("url"))
        if discovered is None:
            return "unavailable"
        pid = discovery.get("pid")
        if pid is not None and not _pid_alive(pid):
            return "unavailable"
        return "proven" if target == discovered else "drifted"

    def _unbound_env_bearer_error(self) -> str | None:
        """True error when LENS_NEXUS_BEARER is present in env but empty or missing
        LENS_NEXUS_GATEWAY_URL. Rejected immediately before any saved, legacy, or
        operator credential fallback on HTTP and WS."""
        if "LENS_NEXUS_BEARER" not in os.environ:
            return None
        bearer = self._usable_str(os.environ.get("LENS_NEXUS_BEARER"))
        if not bearer:
            return (
                "LENS_NEXUS_BEARER is empty. Set LENS_NEXUS_BEARER and "
                "LENS_NEXUS_GATEWAY_URL, or unset LENS_NEXUS_BEARER."
            )
        env_url = self._usable_str(os.environ.get("LENS_NEXUS_GATEWAY_URL"))
        if not env_url:
            return (
                "LENS_NEXUS_BEARER is set without LENS_NEXUS_GATEWAY_URL. "
                "Set LENS_NEXUS_GATEWAY_URL to the Gateway address, or unset LENS_NEXUS_BEARER."
            )
        return None

    def _env_bearer_error(self, url: str | None = None) -> str | None:
        """Strict environment credential validation without exception: as soon as
        LENS_NEXUS_BEARER is present in os.environ, it is the sole credential source.
        If it is empty, missing LENS_NEXUS_GATEWAY_URL, or bound to a different
        Gateway than `url`, reject before any saved, legacy, or operator fallback."""
        unbound = self._unbound_env_bearer_error()
        if unbound is not None:
            return unbound
        if "LENS_NEXUS_BEARER" not in os.environ:
            return None
        env_url = self._usable_str(os.environ.get("LENS_NEXUS_GATEWAY_URL"))
        if (
            url is not None
            and env_url is not None
            and env_url.rstrip("/") != url.rstrip("/")
        ):
            return (
                f"LENS_NEXUS_BEARER is bound to LENS_NEXUS_GATEWAY_URL ({env_url}), "
                f"not {url}. Set LENS_NEXUS_GATEWAY_URL to match, or unset LENS_NEXUS_BEARER."
            )
        return None

    def _using_env_bearer(self, url: str) -> bool:
        if "LENS_NEXUS_BEARER" not in os.environ:
            return False
        bearer = self._usable_str(os.environ.get("LENS_NEXUS_BEARER"))
        env_url = self._usable_str(os.environ.get("LENS_NEXUS_GATEWAY_URL"))
        return bool(bearer and env_url and env_url.rstrip("/") == url.rstrip("/"))

    def _configured_bearer(self, url: str) -> str | None:
        """The bearer ONLY if its provenance binds it to the gateway at
        `url` (Maintainer, dm m_d893c97e): when LENS_NEXUS_BEARER is set in
        the environment it is the sole credential source (fail closed on
        empty/unbound/mismatch with no saved or legacy fallback). Otherwise a
        stored bearer belongs to its stored bearerGatewayUrl and a legacy-config
        bearer to the legacy gatewayUrl."""
        if "LENS_NEXUS_BEARER" in os.environ:
            if self._env_bearer_error(url) is not None:
                return None
            return self._usable_str(os.environ.get("LENS_NEXUS_BEARER"))
        rejected = getattr(self, "_rejected_explicit_auth_urls", None)
        if rejected and url in rejected:
            return None
        storage = self._storage()
        stored = self._usable_str(storage.get("bearer")) if storage is not None else None
        if stored:
            bound = self._usable_str(storage.get("bearerGatewayUrl"))
            if bound == url:
                return stored
        legacy = self._read_legacy_config_dict()
        legacy_bearer = self._usable_str(legacy.get("bearer"))
        if legacy_bearer and self._usable_str(legacy.get("gatewayUrl")) == url:
            return legacy_bearer
        return None

    def _retire_drifted_local_operator_auth(self, url: str) -> None:
        """Discard kept operator credentials across all lanes and stop active streams bound to `url`."""
        cancel_refresh = getattr(self, "_cancel_proactive_control_auth_refresh", None)
        if callable(cancel_refresh):
            cancel_refresh()
        control_auth = getattr(self, "_control_auth", None)
        if control_auth is not None:
            control_auth.invalidate()
        self._control_scope = None
        self._last_control_bearer = None
        self._last_control_proof = None
        link_auth = getattr(self, "_link_auth", None)
        if link_auth is not None:
            link_auth.invalidate()
        self._link_scope = None
        recording_auth = getattr(self, "_recording_auth", None)
        if recording_auth is not None:
            recording_auth.invalidate()
        fleet = getattr(self, "_fleet", None)
        if fleet is not None and getattr(fleet, "base_url", "").rstrip("/") == url.rstrip("/"):
            fleet.stop()
            self._fleet = None
            self._fleet_headers = None
        observers = getattr(self, "_observers", None)
        if observers is not None and hasattr(observers, "invalidate_source"):
            self._session_source_generation = uuid.uuid4().hex
            observers.invalidate_source(self._session_source_generation)

    def _scoped_bearer(self, url: str) -> str | None:
        if self._env_bearer_error(url) is not None:
            if getattr(self, "_control_scope", None) is not None:
                self._retire_drifted_local_operator_auth(url)
            return None
        configured = self._configured_bearer(url)
        scope = getattr(self, "_control_scope", None)
        if configured or scope is None or scope.gateway != url:
            return configured
        proof_state = self._local_gateway_proof_state(url)
        if proof_state == "drifted":
            # Daemon discovery moved away from this address: discard kept operator credentials
            # and stop active streams bound to the old address.
            self._retire_drifted_local_operator_auth(url)
            return None
        if proof_state != "proven":
            # Local Gateway is temporarily absent/restarting: withhold operator credentials
            # without permanently tearing down reconnecting streams.
            return None
        # Synchronous readiness never treats expired or replaced authority as live.
        if (
            self._env_bearer_error(url) is not None
            or self._has_explicit_credentials(url)
            or scope.generation != self._session_source_generation
        ):
            return None
        return self._control_auth.bearer(scope)

    def _is_user_chosen_other_gateway(self, url: str, source: str | None = None) -> bool:
        """True when `url` is NOT the local daemon's discovered Gateway."""
        if not url:
            return False
        return not self._is_proven_local_gateway(url)

    def _has_stored_or_legacy_material(self) -> bool:
        storage = self._storage()
        if storage is not None and any(
            storage.get(key) is not None for key in ("bearer", "humanCookie", "csrfToken")
        ):
            return True
        legacy_path = _legacy_config_path()
        if legacy_path.is_file():
            try:
                legacy = json.loads(legacy_path.read_text())
                if not isinstance(legacy, dict) or legacy.get("bearer") is not None:
                    return True
            except (OSError, ValueError, UnicodeError):
                return True
        return False

    def _has_explicit_credentials(self, url: str | None = None) -> bool:
        """True when environment credentials are set (strictly, even if empty/misbound),
        when complete usable credentials match the active Gateway, or when stored/legacy
        material is present on any Gateway that is NOT the proven local discovered Gateway.

        Stored and legacy leftovers (half cookies, foreign Gateway credentials, blank/malformed
        values, unreadable nexus.json) are ignored ONLY on the proven local discovered Gateway.
        """
        target_url = url
        if target_url is None:
            prior = getattr(self, "_last_gateway_selection", None)
            if prior and isinstance(prior[1], tuple) and prior[1]:
                target_url = prior[1][0]
            else:
                scope = getattr(self, "_control_scope", None)
                if scope is not None:
                    target_url = scope.gateway

        if "LENS_NEXUS_BEARER" in os.environ:
            return True

        rejected = getattr(self, "_rejected_explicit_auth_urls", None)
        if target_url is not None and rejected and target_url in rejected:
            return False

        proven_local = (
            self._is_proven_local_gateway(target_url)
            if isinstance(target_url, str) and target_url
            else False
        )
        if not proven_local:
            return self._has_stored_or_legacy_material()

        storage = self._storage()
        if storage is not None:
            stored_bearer = self._usable_str(storage.get("bearer"))
            bearer_url = self._usable_str(storage.get("bearerGatewayUrl"))
            if stored_bearer and bearer_url and bearer_url == target_url:
                return True

            cookie = self._usable_str(storage.get("humanCookie"))
            csrf = self._usable_str(storage.get("csrfToken"))
            auth_url = self._usable_str(storage.get("authGatewayUrl"))
            if cookie and csrf and auth_url and auth_url == target_url:
                return True

        legacy = self._read_legacy_config_dict()
        legacy_bearer = self._usable_str(legacy.get("bearer"))
        legacy_url = self._usable_str(legacy.get("gatewayUrl"))
        if legacy_bearer and legacy_url and legacy_url == target_url:
            return True
        return False

    def _retire_rejected_local_explicit_credentials(
        self, url: str, source: str | None = None
    ) -> bool:
        """When the proven local Gateway refuses a saved sign-in (HTTP 401 / expired), retire
        that stale local sign-in so normal local operator access takes over automatically.
        Never replaces LENS_NEXUS_BEARER and never replaces credentials for another Gateway."""
        if self._using_env_bearer(url) or self._env_bearer_error(url) is not None:
            return False
        if not self._is_proven_local_gateway(url):
            return False
        storage = self._storage()
        if storage is not None:
            if storage.get("authGatewayUrl") == url:
                storage.set("humanCookie", None)
                storage.set("csrfToken", None)
                storage.set("authGatewayUrl", None)
            if storage.get("bearerGatewayUrl") == url:
                storage.set("bearer", None)
                storage.set("bearerGatewayUrl", None)
        rejected = getattr(self, "_rejected_explicit_auth_urls", None)
        if not isinstance(rejected, set):
            rejected = set()
            self._rejected_explicit_auth_urls = rejected
        rejected.add(url)
        cache = getattr(self, "_operator_lifecycle_auth_cache", None)
        if isinstance(cache, dict):
            cache.clear()
        self._invalidate_session_sources(retire_control=False)
        return True

    def _reset_control_auth_retry(self) -> None:
        self._control_auth_retry_failures = 0
        self._control_auth_retry_after = 0.0
        self._control_auth_backoff_boot_id = None
        self._control_auth_retry_epoch = getattr(self, "_control_auth_retry_epoch", 0) + 1

    def _defer_control_auth_retry(
        self,
        detail: str | None,
        *,
        attempt_epoch: int | None = None,
        boot_id: str | None = None,
    ) -> tuple[int, float] | None:
        current_epoch = getattr(self, "_control_auth_retry_epoch", 0)
        if attempt_epoch is not None and current_epoch != attempt_epoch:
            return None
        self._control_auth_retry_epoch = current_epoch + 1
        failures = getattr(self, "_control_auth_retry_failures", 0) + 1
        delay = min(
            _CONTROL_AUTH_RETRY_BASE_S * (2 ** min(failures - 1, 30)),
            _CONTROL_AUTH_RETRY_MAX_S,
        )
        self._control_auth_retry_failures = failures
        self._control_auth_retry_after = self._control_auth._monotonic() + delay
        self._control_auth_backoff_boot_id = boot_id
        self._control_auth_error = detail
        return failures, delay

    async def _follow_login(self, *, now: bool = False) -> None:
        """Renew Lens's credentials when the operator signed in, out, or in again.

        Without this the first action after every sign-in would be refused. Nexus is
        asked at most every few seconds, and always before a typed message."""
        if getattr(self, "_control_scope", None) is None or self._has_explicit_credentials():
            return
        clock = time.monotonic()
        if not now and clock < getattr(self, "_login_checked_until", 0.0):
            return
        self._login_checked_until = clock + _LOGIN_CHECK_S
        try:
            epoch = await program_authority.login_epoch()
        except ProgramUnavailable:
            return  # The credential path reports this, with back-off.
        known = getattr(self, "_control_login_epoch", _NO_LOGIN_SEEN)
        self._control_login_epoch = epoch
        if known is not _NO_LOGIN_SEEN and known != epoch:
            self._control_auth.invalidate()
            self._link_auth.invalidate()
            self._reset_control_auth_retry()

    def _is_local_gateway_absent_in_bridge(self, url: str | None = None) -> bool:
        """True when local bridge mode is active and no proven live local Gateway
        is discovered, so Python must never mint tokens or hit local HTTP."""
        if self._is_remote_gateway_override():
            return False
        clean = url.strip() if isinstance(url, str) else ""
        if clean == _LOCAL_BRIDGE:
            return _local_gateway_address() is None
        if not getattr(self, "_local_bridge_mode", False):
            return False
        if clean and not is_local_gateway_url(clean):
            return False
        return _local_gateway_address() is None

    async def _ensure_local_operator_auth(
        self,
        expected_source: tuple[str, str] | None = None,
        *,
        force_refresh: bool = False,
    ) -> None:
        from lens_nexus_plugin import daemon_ipc

        existing_loop = getattr(self, "_control_auth_loop", None)
        if existing_loop is None or existing_loop.is_closed() or not existing_loop.is_running():
            try:
                self._control_auth_loop = asyncio.get_running_loop()
            except RuntimeError:
                pass
        target_url = expected_source[0] if expected_source is not None else None
        target_src = expected_source[1] if expected_source is not None else None
        if self._is_local_gateway_absent_in_bridge(target_url):
            self._cancel_proactive_control_auth_refresh()
            self._reset_control_auth_retry()
            return
        env_err = self._env_bearer_error(target_url)
        if env_err is not None or self._has_explicit_credentials(target_url):
            self._cancel_proactive_control_auth_refresh()
            if self._control_scope is not None:
                self._control_auth.invalidate()
                self._control_scope = None
                self._control_auth_stopped = False
                self._last_control_bearer = None
                self._last_control_proof = None
                self._control_auth_rejected_bearer = None
                self._control_auth_last_boot_id = None
                self._reset_control_auth_retry()
            self._control_auth_error = env_err
            return
        if target_url is not None:
            target_state = self._local_gateway_proof_state(target_url)
            if target_state == "drifted":
                if self._control_scope is not None:
                    self._cancel_proactive_control_auth_refresh()
                    self._control_auth.invalidate()
                    self._control_scope = None
                    self._last_control_bearer = None
                    self._last_control_proof = None
                return
            if target_state != "proven":
                self._gateway_unready_for_auth = True
                return
        if target_src is not None and target_src not in ("env", "storage", "discovery", "legacy"):
            return
        scope = await self._recording_auth_scope()
        if self._is_local_gateway_absent_in_bridge(scope.gateway):
            self._cancel_proactive_control_auth_refresh()
            self._reset_control_auth_retry()
            return
        if expected_source is not None and expected_source != (scope.gateway, scope.source):
            raise PluginCommandError("Gateway control scope changed before authentication", kind="user")
        env_err = self._env_bearer_error(scope.gateway)
        if env_err is not None:
            self._control_auth_error = env_err
            return
        scope_state = self._local_gateway_proof_state(scope.gateway)
        if scope_state == "drifted":
            if self._control_scope is not None:
                self._cancel_proactive_control_auth_refresh()
                self._control_auth.invalidate()
                self._control_scope = None
                self._last_control_bearer = None
                self._last_control_proof = None
            return
        if scope_state != "proven":
            self._gateway_unready_for_auth = True
            return
        if self._has_explicit_credentials(scope.gateway):
            return
        if scope.source not in ("env", "storage", "discovery", "legacy"):
            return
        if self._control_scope is not None and self._control_scope != scope:
            self._invalidate_session_sources()
            scope = await self._recording_auth_scope()
        self._control_scope = scope
        if self._control_auth_stopped:
            return
        await self._follow_login()
        current_boot_id = daemon_ipc.peek_daemon_boot_id()
        last_boot_id = getattr(self, "_control_auth_last_boot_id", None)
        backoff_boot_id = getattr(self, "_control_auth_backoff_boot_id", None)
        if current_boot_id is not None:
            for owner in (
                getattr(self, "_control_auth", None),
                getattr(self, "_recording_auth", None),
                getattr(self, "_link_auth", None),
            ):
                note_boot = getattr(owner, "note_daemon_boot_changed", None)
                if callable(note_boot):
                    note_boot(current_boot_id)
        if current_boot_id is not None and (
            (last_boot_id is not None and current_boot_id != last_boot_id)
            or (backoff_boot_id is not None and current_boot_id != backoff_boot_id)
        ):
            # Daemon restarted with a new boot ID: drop the old credentials
            # and clear backoff immediately so the first request after ready succeeds.
            self._reset_control_auth_retry()
            if last_boot_id is not None and current_boot_id != last_boot_id:
                self._control_auth.invalidate()
                self._control_auth_last_boot_id = None
        if force_refresh and getattr(self, "_control_auth_retry_after", 0.0) > 0.0:
            self._reset_control_auth_retry()
        retry_after = getattr(self, "_control_auth_retry_after", 0.0)
        if retry_after > 0.0 and self._control_auth._monotonic() < retry_after:
            return
        last = getattr(self, "_last_control_bearer", None)
        prev_bearer = (
            last[1]
            if last is not None and last[0] == scope
            else self._control_auth.bearer(scope)
        )
        async def is_current():
            return (
                not self._is_local_gateway_absent_in_bridge(scope.gateway)
                and self._env_bearer_error(scope.gateway) is None
                and self._is_proven_local_gateway(scope.gateway)
                and not self._has_explicit_credentials(scope.gateway)
                and scope == await self._recording_auth_scope()
            )
        attempt_epoch = getattr(self, "_control_auth_retry_epoch", 0)
        try:
            await self._control_auth.acquire(
                scope, is_current, force_refresh=force_refresh
            )
        except asyncio.CancelledError:
            # A refresh secret may already have left the process. Cancellation
            # cannot authorize a new unsigned family, nor retire a newer owner.
            if await is_current():
                self._control_auth_stopped = True
                self._reset_control_auth_retry()
                self._control_auth_error = "Gateway control authentication cancelled; sign in again"
                logger.warning("local-operator control auth cancelled; stopping retries")
            raise
        except RecordingAuthError as error:
            if not await is_current():
                proof_state = self._local_gateway_proof_state(scope.gateway)
                if (
                    proof_state == "unavailable"
                    and self._env_bearer_error(scope.gateway) is None
                    and isinstance(error, (LocalOperatorUnavailable, TransientAuthError))
                ):
                    self._gateway_unready_for_auth = True
                    return
                if (
                    proof_state == "drifted"
                    or self._env_bearer_error(scope.gateway) is not None
                ):
                    self._cancel_proactive_control_auth_refresh()
                    self._control_auth.invalidate()
                    self._control_scope = None
                    self._last_control_bearer = None
                    self._last_control_proof = None
                raise
            detail = str(error).replace("recording", "control")
            self._control_auth_reason = detail.partition("unavailable: ")[2] or detail
            if isinstance(error, (LocalOperatorUnavailable, TransientAuthError)):
                deferred = self._defer_control_auth_retry(
                    None if isinstance(error, LocalOperatorUnavailable) else detail,
                    attempt_epoch=attempt_epoch,
                    boot_id=current_boot_id,
                )
                if deferred is None:
                    return
                failures, delay = deferred
                logger.warning(
                    "local-operator control auth bootstrap failed (attempt %d, retry in %.1fs): %s",
                    failures,
                    delay,
                    detail,
                )
                return
            self._control_auth_stopped = True
            self._reset_control_auth_retry()
            self._control_auth_error = detail
            logger.warning("local-operator control auth stopped: %s", detail)
            return
        if getattr(self, "_control_auth_retry_failures", 0) > 0:
            logger.info(
                "local-operator control auth recovered after %d transient failure(s)",
                self._control_auth_retry_failures,
            )
        self._reset_control_auth_retry()
        self._control_auth_error = None
        self._control_auth_rejected_bearer = None
        self._gateway_unready_for_auth = False
        self._control_auth_reason = None
        self._control_auth_last_boot_id = current_boot_id or daemon_ipc.peek_daemon_boot_id()
        new_bearer = self._control_auth.bearer(scope)
        if new_bearer and await is_current():
            current_last = getattr(self, "_last_control_bearer", None)
            rotated_from = (
                current_last[1]
                if current_last is not None and current_last[0] == scope
                else prev_bearer
            )
            proof = self._local_operator_continuity(scope, new_bearer)
            previous_proof = (getattr(self, "_last_control_proof", None)
                              if current_last is not None and current_last[0] == scope else None)
            self._last_control_bearer = (scope, new_bearer)
            self._last_control_proof = proof
            if rotated_from and (rotated_from != new_bearer or previous_proof != proof):
                renewal = None
                if proof is not None and proof == previous_proof and rotated_from != new_bearer:
                    renewal = (NexusAuth(gateway=scope.gateway, bearer=rotated_from),
                               NexusAuth(gateway=scope.gateway, bearer=new_bearer))
                self._rotate_local_operator_clients(scope.gateway, new_bearer, renewal=renewal)
            elif self._has_active_local_operator_streams(scope.gateway):
                self._push_local_operator_stream_headers(scope.gateway, new_bearer)
            self._schedule_proactive_control_auth_refresh(scope)

    async def _check_control_scope(self, scope: RecordingAuthScope, bearer: str) -> None:
        env_err = self._env_bearer_error(scope.gateway)
        if env_err is not None:
            self._control_auth.invalidate()
            self._control_scope = None
            self._last_control_bearer = None
            self._last_control_proof = None
            raise PluginCommandError(env_err, kind="auth")
        if not self._is_proven_local_gateway(scope.gateway):
            self._control_auth.invalidate()
            self._control_scope = None
            self._last_control_bearer = None
            self._last_control_proof = None
            raise PluginCommandError("Gateway control scope changed before dispatch", kind="user")
        if (self._has_explicit_credentials(scope.gateway) or scope != self._control_scope
                or scope != await self._recording_auth_scope()
                or self._control_auth.bearer(scope) != bearer):
            raise PluginCommandError("Gateway control scope changed before dispatch", kind="user")

    def _reject_control_auth(self, status: int) -> None:
        from lens_nexus_plugin import daemon_ipc

        self._cancel_proactive_control_auth_refresh()
        self._control_auth.invalidate()
        self._control_auth_rejected_bearer = getattr(self, "_last_control_bearer", None)
        self._last_control_bearer = None
        self._last_control_proof = None
        self._invalidate_session_sources(retire_control=False)
        detail = f"Gateway control authentication unavailable: HTTP {status}"
        if status in (401, 503):
            # A transient 401/503 (e.g. daemon/Gateway restart, migrating startup,
            # or transient DB contention) must never permanently latch
            # _control_auth_stopped: retire the stale bearer, back off briefly,
            # and re-acquire automatically when ready.
            self._control_auth_stopped = False
            deferred = self._defer_control_auth_retry(
                detail,
                boot_id=daemon_ipc.peek_daemon_boot_id(),
            )
            delay = deferred[1] if deferred is not None else _CONTROL_AUTH_RETRY_BASE_S
            logger.warning(
                "local-operator control auth rejected: HTTP %s (will re-acquire in %.1fs or on ready)",
                status,
                delay,
            )
            return
        self._control_auth_stopped = True
        self._reset_control_auth_retry()
        self._control_auth_error = detail
        logger.warning("local-operator control auth rejected: HTTP %s", status)

    def _emit_backend_log(
        self,
        *,
        event: str,
        summary: str,
        level: str = "warn",
        outcome: str = "fail",
        data: dict[str, Any] | None = None,
    ) -> None:
        try:
            from lens.trace_context import emit_lens_nexus_event

            emit_lens_nexus_event(
                event=event,
                level=level,
                component="lens.nexus.backend",
                outcome=outcome,
                summary=summary,
                data=data,
            )
        except Exception:
            pass

    def _reject_link_auth(self, status: int) -> None:
        self._link_auth.invalidate()
        if status in (401, 503):
            self._link_auth_stopped = False
            self._link_auth_error = None
            logger.warning("local-operator link auth rejected: HTTP %s (will re-acquire on next call)", status)
            return
        self._link_auth_stopped = True
        self._link_auth_error = f"Gateway link admin authentication unavailable: HTTP {status}"
        logger.error("[auth.link_admin.stopped] local-operator link auth rejected: HTTP %s", status)
        self._emit_backend_log(
            event="auth.link_admin.stopped",
            level="error",
            summary=f"link admin auth stopped after HTTP {status}",
            data={"status": status},
        )

    def _check_link_login_in_progress(self) -> None:
        if getattr(self, "_login_in_progress", 0) > 0:
            raise PluginCommandError(
                "Sign-in is in progress; gateway link action cancelled",
                kind="user",
            )

    async def _link_client(self, expected_gateway_url: str | None, *, owner: bool = False) -> Nexus:
        """Dedicated client for `/api/v1/links*`: uses explicit credentials when configured,
        otherwise local-operator `LinkAdminAuth` (`admin:*`) isolated from `_control_auth`."""
        self._check_link_login_in_progress()
        if self._is_local_gateway_absent_in_bridge(expected_gateway_url):
            raise PluginCommandError(
                "Start the local Gateway to manage paired devices and link other computers or phones.",
                kind="unavailable",
            )
        if "_source_client" in self.__dict__ or not hasattr(self, "_host"):
            generation = getattr(self, "_session_source_generation", None)
            client = await self._source_client(expected_gateway_url)
            self._check_link_login_in_progress()
            if getattr(self, "_session_source_generation", None) != generation:
                raise PluginCommandError("Gateway link scope changed before authentication", kind="user")
            return client

        _require_local_gateway(expected_gateway_url)
        generation = self._session_source_generation
        url, source = await self._resolve_gateway()
        self._check_link_login_in_progress()
        if self._is_local_gateway_absent_in_bridge(url):
            raise PluginCommandError(
                "Start the local Gateway to manage paired devices and link other computers or phones.",
                kind="unavailable",
            )
        if self._session_source_generation != generation:
            raise PluginCommandError("Gateway link scope changed before authentication", kind="user")
        _assert_loopback(url)
        if expected_gateway_url is not None and not _same_nexus(expected_gateway_url, url):
            raise PluginCommandError("link gateway no longer matches the captured gateway", kind="user")

        env_err = self._env_bearer_error(url)
        if env_err is not None:
            raise PluginCommandError(env_err, kind="auth")
        if self._has_explicit_credentials(url):
            if hasattr(self, "_link_auth") and getattr(self, "_link_scope", None) is not None:
                self._link_auth.invalidate()
                self._link_scope = None
                self._link_auth_error = None
                self._link_auth_stopped = False
            await self._ensure_local_operator_auth((url, source))
            self._check_link_login_in_progress()
            if (
                self._session_source_generation != generation
                or not self._has_explicit_credentials(url)
            ):
                raise PluginCommandError("Gateway link scope changed before authentication", kind="user")
            cookie, csrf = self._scoped_pair(url)
            auth = NexusAuth(
                bearer=self._scoped_bearer(url),
                human_cookie=cookie,
                csrf_token=csrf,
                gateway=url,
            )
            return Nexus(
                gateway=url,
                auth=auth,
                http_transport=_LinkAdminTransport(
                    self, url, None, None, generation, explicit_auth=auth
                ),
            )

        scope = await self._recording_auth_scope()
        self._check_link_login_in_progress()
        if self._session_source_generation != generation or scope.generation != generation:
            raise PluginCommandError("Gateway link scope changed before authentication", kind="user")
        if (url, source) != (scope.gateway, scope.source):
            raise PluginCommandError("Gateway link scope changed before authentication", kind="user")
        if getattr(self, "_link_scope", None) is not None and self._link_scope != scope:
            self._link_auth.invalidate()
            self._link_scope = None
            self._link_auth_error = None
            self._link_auth_stopped = False
        self._link_scope = scope

        if owner and desktop_proof.is_desktop_backend():
            if not self._is_proven_local_gateway(url):
                raise PluginCommandError("Cannot verify the local Gateway for this request", kind="auth")
            return Nexus(
                gateway=url,
                auth=NexusAuth(gateway=url),
                http_transport=_LinkAdminTransport(self, url, scope, None, generation, desktop_owner=True),
            )

        bearer: str | None = None
        if scope.source in ("env", "storage", "discovery", "legacy") and self._is_proven_local_gateway(scope.gateway):
            if not getattr(self, "_link_auth_stopped", False):
                async def is_current():
                    return (
                        not self._is_local_gateway_absent_in_bridge(scope.gateway)
                        and getattr(self, "_login_in_progress", 0) == 0
                        and self._env_bearer_error(scope.gateway) is None
                        and self._is_proven_local_gateway(scope.gateway)
                        and not self._has_explicit_credentials(scope.gateway)
                        and self._session_source_generation == generation
                        and scope == await self._recording_auth_scope()
                    )
                try:
                    await self._link_auth.acquire(scope, is_current)
                except asyncio.CancelledError:
                    if await is_current():
                        self._link_auth_stopped = True
                        self._link_auth_error = "Gateway link authentication cancelled; sign in again"
                        logger.error("[auth.link_admin.stopped] link admin auth cancelled")
                        self._emit_backend_log(
                            event="auth.link_admin.stopped",
                            level="error",
                            summary="link admin auth cancelled",
                            data={"reason": "cancelled"},
                        )
                    raise
                except (LocalOperatorUnavailable, TransientAuthError) as error:
                    self._check_link_login_in_progress()
                    if self._session_source_generation != generation:
                        raise PluginCommandError("Gateway link scope changed before authentication", kind="user") from None
                    # Transient daemon IPC / 503 failure must never permanently latch
                    # _link_auth_stopped; leave stopped=False so next call recovers.
                    self._link_auth_error = (
                        None
                        if isinstance(error, LocalOperatorUnavailable)
                        else str(error).replace("recording", "link admin")
                    )
                    logger.warning("local-operator link auth temporarily unavailable: %s", error)
                except RecordingAuthError as error:
                    self._check_link_login_in_progress()
                    if not await is_current():
                        raise PluginCommandError("Gateway link scope changed before authentication", kind="user") from None
                    self._link_auth_stopped = True
                    self._link_auth_error = str(error).replace("recording", "link admin")
                    logger.error("[auth.link_admin.stopped] link admin auth failed: %s", self._link_auth_error)
                    self._emit_backend_log(
                        event="auth.link_admin.stopped",
                        level="error",
                        summary=f"link admin auth stopped: {self._link_auth_error}",
                        data={"reason": "auth_error"},
                    )
                else:
                    self._link_auth_error = None

            self._check_link_login_in_progress()
            if self._session_source_generation != generation:
                raise PluginCommandError("Gateway link scope changed before authentication", kind="user")
            if getattr(self, "_link_auth_error", None):
                raise PluginCommandError(self._link_auth_error, kind="auth")

            bearer = self._link_auth.bearer(scope)
            if bearer and (
                scope.generation != self._session_source_generation
                or self._env_bearer_error(scope.gateway) is not None
                or not self._is_proven_local_gateway(scope.gateway)
                or self._has_explicit_credentials(scope.gateway)
                or getattr(self, "_login_in_progress", 0) > 0
            ):
                raise PluginCommandError("Gateway link scope changed before authentication", kind="user")

        auth = NexusAuth(bearer=bearer, gateway=url)
        return Nexus(
            gateway=url,
            auth=auth,
            http_transport=_LinkAdminTransport(self, url, scope, bearer, generation),
        )

    async def _resolve_client_snapshot(
        self,
    ) -> tuple[str, dict[str, str], str | None, tuple[str, str] | None, str]:
        generation = self._session_source_generation
        url, source = await self._resolve_gateway()
        logger.debug("nexus gateway resolved: %s (source=%s)", url, source)
        _assert_loopback(url)
        env_err = self._env_bearer_error(url)
        if env_err is not None:
            raise PluginCommandError(env_err, kind="auth")
        await self._ensure_local_operator_auth((url, source))
        headers: dict[str, str] = {}
        bearer = self._scoped_bearer(url)
        if bearer:
            headers["Authorization"] = authorization_header(bearer)
        # The web-console session cookie (from nexus.login) carries the
        # HUMAN identity: attributed posts + the Principal that command
        # intents (session prompt-inject) REQUIRE. Gateway-scoped: a pair
        # minted by a different gateway never attaches here.
        cookie_token, csrf_token = self._scoped_pair(url)
        if cookie_token:
            if csrf_token:
                # Double-submit pair: the nexus_csrf cookie rides alongside
                # nexus_human, and x-nexus-csrf must MATCH it — the gateway
                # rejects cookie-authed mutations that miss either half.
                headers["Cookie"] = (
                    f"nexus_human={cookie_token}; nexus_csrf={csrf_token}"
                )
                headers["x-nexus-csrf"] = csrf_token
            elif not bearer:
                # Cookie-only read lane; mutations fail loud first via
                # _require_csrf_for_cookie_writes.
                headers["Cookie"] = f"nexus_human={cookie_token}"
            # else: local-operator lane — presenting a stale nexus_human
            # without its CSRF twin would select the browser-cookie lane
            # server-side and get rejected; the bearer alone is the identity.
        scope = self._control_scope
        return url, headers, bearer, scope, generation

    def _build_async_client(
        self,
        url: str,
        headers: dict[str, str],
        bearer: str | None,
        scope: tuple[str, str] | None,
    ) -> httpx.AsyncClient:
        hooks = {}
        if scope is not None and bearer:
            async def check_request(request):
                await self._check_control_scope(scope, bearer)
                if (request.url.copy_with(path="/", query=None, fragment=None) != httpx.URL(url + "/")
                        or request.headers.get("authorization") not in (None, "Bearer " + bearer)):
                    raise PluginCommandError("Gateway control HTTP scope changed before dispatch", kind="user")
            async def check_response(response):
                await self._check_control_scope(scope, bearer)
                sent_auth = (
                    response.request.headers.get("authorization")
                    if response.request is not None
                    else None
                )
                if response.status_code == 503:
                    # Transient Gateway unavailability (migrating or auth store timeout)
                    # must never reject or permanently stop local-operator auth.
                    self._gateway_unready_for_auth = True
                if response.status_code == 401:
                    if sent_auth != "Bearer " + bearer:
                        await response.aread()
                        await self._check_control_scope(scope, bearer)
                        return
                    self._reject_control_auth(response.status_code)
                    refused = PluginCommandError(
                        f"Gateway control request unavailable: HTTP {response.status_code}", kind="user")
                    # The Gateway did not act on it, so callers can say nothing was sent.
                    refused.status_code = response.status_code
                    raise refused
                if response.status_code == 403:
                    # a 403 can be the Gateway's (or a linked peer's)
                    # typed refusal. Keep its code and message so callers show
                    # the real reason instead of a bare status.
                    await response.aread()
                    await self._check_control_scope(scope, bearer)
                    if sent_auth != "Bearer " + bearer:
                        return
                    if re.fullmatch(r"/api/v1/(permissions|agents/[^/]+/permissions/auto-approve)", response.request.url.path):
                        raise permission_denied()
                    if (
                        response.request is not None
                        and response.request.url.path.startswith("/api/v1/links")
                    ):
                        raise _control_refusal(
                            "Gateway link administration unavailable", response, kind="auth")
                    # A route-scope denial does not revoke an otherwise valid
                    # credential (administrative scopes are deliberately absent).
                    raise _control_refusal(
                        "Gateway control request unavailable", response, kind="user")
                # Headers alone are not acceptance: the body can suspend while
                # source/auth changes. Buffer before the final ownership check.
                await response.aread()
                await self._check_control_scope(scope, bearer)
            hooks = {"request": [check_request], "response": [check_response]}
        return open_httpx_client(
            base_url=url,
            headers=headers,
            client_cls=httpx.AsyncClient,
            timeout=_TIMEOUT_S,
            on_drift=lambda: self._retire_drifted_local_operator_auth(url),
            **({"event_hooks": hooks, "trust_env": False, "follow_redirects": False} if hooks else {}),
        )

    async def _client(self) -> tuple[httpx.AsyncClient, str]:
        url, headers, bearer, scope, _generation = await self._resolve_client_snapshot()
        return self._build_async_client(url, headers, bearer, scope), url

    async def _pooled_client(self) -> tuple[httpx.AsyncClient, str]:
        """Reuse one keep-alive AsyncClient per exact immutable (loop, generation, url, headers, control_scope)."""
        url, headers, bearer, scope, generation = await self._resolve_client_snapshot()
        if self._session_source_generation != generation:
            raise PluginCommandError("Gateway HTTP source changed during client resolution", kind="user")
        if scope is not None and bearer and (
            self._control_scope != scope or self._scoped_bearer(url) != bearer
        ):
            raise PluginCommandError("Gateway control HTTP scope changed during client resolution", kind="user")
        running_loop = asyncio.get_running_loop()
        loop_id = id(running_loop)
        pool_key = (
            loop_id,
            generation,
            url,
            tuple(sorted(headers.items())),
            scope if (scope is not None and bearer) else None,
        )
        pool = getattr(self, "_http_pool", None)
        if pool is None:
            pool = self._http_pool = {}
        self._prune_dead_loop_clients()
        cached = pool.get(pool_key)
        if cached is not None and not cached.is_closed:
            if str(cached.base_url).rstrip("/") == url.rstrip("/"):
                return cached, url
            pool.pop(pool_key, None)
        client = self._build_async_client(url, headers, bearer, scope)
        if self._session_source_generation != generation or (
            scope is not None and bearer and (
                self._control_scope != scope or self._scoped_bearer(url) != bearer
            )
        ):
            await client.aclose()
            raise PluginCommandError("Gateway HTTP source changed before pool publication", kind="user")
        if len(pool) >= 8:
            oldest_key = next(iter(pool))
            evicted = pool.pop(oldest_key, None)
            if evicted is not None:
                self._retire_pooled_client(evicted, pool_loop_id=oldest_key[0] if oldest_key else None)
        pool[pool_key] = client
        loops = getattr(self, "_http_pool_loops", None)
        if loops is None:
            loops = self._http_pool_loops = {}
        loops[id(client)] = weakref.ref(running_loop)
        loop_ids = getattr(self, "_http_pool_loop_ids", None)
        if loop_ids is None:
            loop_ids = self._http_pool_loop_ids = {}
        loop_ids[id(client)] = loop_id
        return client, url

    def _prune_dead_loop_clients(self) -> None:
        """Drop pool entries whose owning event loop has closed or been collected."""
        pool = getattr(self, "_http_pool", None)
        if not pool:
            return
        loops = getattr(self, "_http_pool_loops", None)
        if not loops:
            return
        inflight = getattr(self, "_http_pool_inflight", None)
        retired = getattr(self, "_http_pool_retired", None)
        loop_ids = getattr(self, "_http_pool_loop_ids", None)
        for key, client in list(pool.items()):
            cid = id(client)
            owner_ref = loops.get(cid)
            if owner_ref is None:
                continue
            owner_loop = owner_ref()
            if owner_loop is None or owner_loop.is_closed():
                pool.pop(key, None)
                loops.pop(cid, None)
                if loop_ids is not None:
                    loop_ids.pop(cid, None)
                if inflight is not None:
                    inflight.pop(cid, None)
                if retired is not None:
                    retired.discard(cid)

    def _schedule_pooled_client_close(
        self, client: httpx.AsyncClient, *, pool_loop_id: int | None = None
    ) -> None:
        """Schedule ``client.aclose()`` only on the client's own live event loop."""
        if client.is_closed:
            return
        cid = id(client)
        loops = getattr(self, "_http_pool_loops", None)
        owner_ref = loops.pop(cid, None) if loops is not None else None
        loop_ids = getattr(self, "_http_pool_loop_ids", None)
        recorded_loop_id = loop_ids.pop(cid, None) if loop_ids is not None else None
        effective_loop_id = recorded_loop_id if recorded_loop_id is not None else pool_loop_id

        if owner_ref is not None:
            owner_loop = owner_ref()
            if owner_loop is None or owner_loop.is_closed():
                return
            try:
                running = asyncio.get_running_loop()
            except RuntimeError:
                running = None
            if running is owner_loop:
                owner_loop.create_task(client.aclose())
            elif owner_loop.is_running():
                try:
                    owner_loop.call_soon_threadsafe(owner_loop.create_task, client.aclose())
                except RuntimeError:
                    pass
            return

        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            return
        if running.is_closed():
            return
        if effective_loop_id is not None and effective_loop_id != id(running):
            return
        running.create_task(client.aclose())

    def _acquire_pooled_client_lease(self, client: httpx.AsyncClient) -> None:
        inflight = getattr(self, "_http_pool_inflight", None)
        if inflight is None:
            inflight = self._http_pool_inflight = {}
        cid = id(client)
        inflight[cid] = inflight.get(cid, 0) + 1

    def _release_pooled_client_lease(self, client: httpx.AsyncClient) -> None:
        inflight = getattr(self, "_http_pool_inflight", None)
        if not inflight:
            return
        cid = id(client)
        remaining = inflight.get(cid, 0) - 1
        if remaining > 0:
            inflight[cid] = remaining
            return
        inflight.pop(cid, None)
        retired = getattr(self, "_http_pool_retired", None)
        if retired is not None and cid in retired:
            retired.discard(cid)
            self._schedule_pooled_client_close(client)

    def _retire_pooled_client(
        self, client: httpx.AsyncClient, *, pool_loop_id: int | None = None
    ) -> None:
        """Close an evicted/cleared pooled client once any active borrower releases it."""
        if client.is_closed:
            return
        inflight = getattr(self, "_http_pool_inflight", None)
        cid = id(client)
        if inflight and inflight.get(cid, 0) > 0:
            retired = getattr(self, "_http_pool_retired", None)
            if retired is None:
                retired = self._http_pool_retired = set()
            retired.add(cid)
            return
        self._schedule_pooled_client_close(client, pool_loop_id=pool_loop_id)

    def _evict_pooled_client(self, client: httpx.AsyncClient) -> None:
        """Drop only this failed pooled client entry without closing unrelated in-flight clients."""
        pool = getattr(self, "_http_pool", None)
        if not pool:
            return
        for key, entry in list(pool.items()):
            if entry is client:
                pool.pop(key, None)
                self._retire_pooled_client(entry, pool_loop_id=key[0] if key else None)

    def _clear_http_pool(self) -> None:
        pool = getattr(self, "_http_pool", None)
        if not pool:
            return
        items = list(pool.items())
        pool.clear()
        for key, client in items:
            self._retire_pooled_client(client, pool_loop_id=key[0] if key else None)

    async def _get(
        self,
        path: str,
        params: dict[str, Any] | None = None,
        anonymous: bool = False,
        captured_scope: tuple[str, NexusAuth] | None = None,
        expected_source_generation: str | None = None,
        timeout_s: float | None = None,
    ) -> Any:
        def _check_source_generation(stage: str = "before dispatch") -> None:
            if (
                expected_source_generation is not None
                and expected_source_generation != self._session_source_generation
            ):
                raise PluginCommandError(
                    f"Gateway source generation changed {stage}", kind="upstream"
                )

        _check_source_generation("before dispatch")
        pooled = (
            not anonymous
            and httpx.AsyncClient is _REAL_ASYNC_CLIENT
            and "_client" not in self.__dict__
        )
        if pooled:
            client, url = await self._pooled_client()
            _check_source_generation("before dispatch")
        else:
            client, url = await self._client()
        if anonymous:
            # ?me= override is only honored for UNAUTHED callers (the authed
            # caller name silently wins — #78): strip identity for view-as reads,
            # the CSRF token too (it names the signed-in human's session, and a
            # fenced read expects exactly the anonymous headers: none).
            client.headers.pop("Authorization", None)
            client.headers.pop("Cookie", None)
            client.headers.pop("x-nexus-csrf", None)
        # ACTUAL auth of the outgoing request — recorded truthfully in lab
        # provenance so anonymous/view-as reads can never masquerade as
        # canonical evidence (Maintainer m_9e074404 point 3).
        authed = (not anonymous) and bool(
            client.headers.get("Authorization") or client.headers.get("Cookie")
        )
        async def _dispatch(http_client: httpx.AsyncClient) -> httpx.Response:
            _check_source_generation("before dispatch")
            trace_hdrs: dict[str, str] = {}
            try:
                from lens.trace_context import inject_trace_header

                trace_hdrs = inject_trace_header({})
            except Exception:
                trace_hdrs = {}
            if captured_scope is not None:
                gateway, auth = captured_scope
                outgoing = http_client.build_request(
                    "GET",
                    path,
                    params=params or {},
                    **({"headers": trace_hdrs} if trace_hdrs else {}),
                )
                expected_url = httpx.URL(gateway.rstrip("/") + path).copy_merge_params(params or {})
                expected_headers = httpx.Headers(auth.headers_for(gateway, anonymous=anonymous))
                if outgoing.url != expected_url or any(
                    outgoing.headers.get(key) != expected_headers.get(key)
                    for key in ("authorization", "cookie", "x-nexus-csrf")
                ):
                    raise PluginCommandError("queue read HTTP scope changed after client construction", kind="upstream")
                # Recheck right before the wire send with no awaits remaining.
                _check_source_generation("before dispatch")
                # Send the inspected immutable request, without a second ambient header/URL build.
                return await send_guarded_httpx_request(
                    http_client, outgoing, auth=None, follow_redirects=False
                )
            return await http_client.get(
                path,
                params=params or {},
                **({"headers": trace_hdrs} if trace_hdrs else {}),
                **({"timeout": timeout_s} if timeout_s is not None else {}),
            )
        try:
            if pooled:
                self._acquire_pooled_client_lease(client)
                try:
                    response = await _dispatch(client)
                finally:
                    self._release_pooled_client_lease(client)
            else:
                async with client:
                    response = await _dispatch(client)
        except httpx.HTTPError as err:
            if pooled:
                self._evict_pooled_client(client)
            _invalidate_gateway_health(url)  # contract §2: failure invalidates
            raise _GatewayOffline(
                f"nexus gateway unreachable at {url}: {err}", url, kind="upstream"
            ) from err
        _check_source_generation("during read")
        if response.status_code >= 400:
            if response.status_code >= 500:
                message = f"nexus gateway {response.status_code} on {path}: {without_keys(response.text)[:200]}"
                raise _GatewayOffline(message, url, kind="upstream")
            raise _gateway_http_error(path, response)
        payload = response.json()
        # Centralized, allowlisted, lab-gated — the ONLY recorder call site.
        self._record_rest_provenance(path, payload, authenticated=authed)
        return payload

    # Evidence allowlist (Maintainer m_9e074404): exactly the reads the ocular
    # driver consumes instead of anonymous gateway fetches. Nothing else
    # ever records.
    _REST_PROVENANCE_EXACT = ("/api/v1/whoami", "/api/v1/members", "/api/v1/threads")

    @classmethod
    def _rest_provenance_allowed(cls, path: str) -> bool:
        if path in cls._REST_PROVENANCE_EXACT:
            return True
        return path.startswith(("/api/v1/threads/", "/api/v1/dms/")) and path.endswith(
            "/history"
        )

    def _record_rest_provenance(
        self, path: str, payload: Any, *, authenticated: bool
    ) -> None:
        """Lab-only REST read evidence — $NEXUS_LAB_ROOT/lab/rest-provenance.jsonl.

        Same contract as ObserveReader._record_provenance: gated on the
        packed lab env, bounded, swallowed, WRITE-ONLY (nothing in the
        product ever reads it back). Rows carry the run binding + the
        actual request auth so the driver can refuse foreign or
        anonymous rows for canonical evidence.
        """
        try:
            lab_root = os.environ.get("NEXUS_LAB_ROOT")
            if not lab_root or not self._rest_provenance_allowed(path):
                return
            # Run-binding hard gate (Maintainer re-verdict m_aa26bfb5): writes
            # require a nonempty run id + valid 64-hex readiness sha,
            # checked BEFORE count/write so foreign/unbound traffic can
            # never exhaust the budget.
            run_id = os.environ.get("NEXUS_V015_RUN_ID")
            readiness = os.environ.get("NEXUS_V015_READINESS_LEDGER_SHA256")
            if not run_id or not readiness:
                return
            if len(readiness) != 64 or any(
                c not in "0123456789abcdef" for c in readiness
            ):
                return
            count = getattr(self, "_rest_provenance_count", 0)
            if count >= 512:
                return
            record = {
                "ts": int(time.time() * 1000),
                "path": path,
                "payload": payload,
                "authenticated": bool(authenticated),
                "runId": run_id,
                "readinessSha256": readiness,
            }
            directory = os.path.join(lab_root, "lab")
            os.makedirs(directory, exist_ok=True)
            with open(
                os.path.join(directory, "rest-provenance.jsonl"),
                "a",
                encoding="utf-8",
            ) as fh:
                fh.write(json.dumps(record) + "\n")
            self._rest_provenance_count = count + 1
        except Exception:  # noqa: BLE001 — evidence must never break the read
            pass

    @staticmethod
    def _identity_policy_for_name(name: str | None) -> str:
        if not name:
            return "implicit"
        if name.startswith("a_"):
            return "explicitAgentId"
        return "explicitName"

    async def _launch_via_cli_parity_ingress(
        self, spawn_request: dict[str, object | None], *,
        captured_scope: tuple[str, NexusAuth] | None = None,
    ) -> dict:
        # The selected Gateway is the sole network command boundary. Writing
        # command_intents through nexus.toml's db_url made the visible Lens
        # button depend on a separately exposed sqld HTTP port (live failure:
        # configured 127.0.0.1:4141 was absent while Gateway :4100 was healthy).
        # POST /api/v1/agents is the authenticated admin.spawn route and keeps
        # caller identity, CSRF, command submission, and daemon ownership in
        # one authority chain.
        # These are launch fields, not a follow-up prompt or a local mode
        # fallback. Let the Gateway validate them and preserve daemon ownership.
        gateway_request = {
            key: value
            for key, value in (
                ("kind", spawn_request.get("kind")),
                ("name", spawn_request.get("name")),
                ("cwd", spawn_request.get("cwd")),
                ("headless", spawn_request.get("headless")),
                ("initialPrompt", spawn_request.get("initialPrompt")),
                ("node", spawn_request.get("node")),
                ("model", spawn_request.get("model")),
                ("effort", spawn_request.get("effort")),
                ("launchConfig", spawn_request.get("launchConfig")),
            )
            if value is not None
        }
        if spawn_request.get("returnWhenStarting") is True:
            gateway_request["returnWhenStarting"] = True
        payload = await self._post_json(
            "/api/v1/agents",
            gateway_request,
            **({"captured_scope": captured_scope} if captured_scope is not None else {}),
            timeout_s=_AGENT_LAUNCH_HTTP_TIMEOUT_S,
        )
        if not isinstance(payload, dict):
            raise PluginCommandError(
                "Nexus Gateway returned an invalid agent launch response",
                kind="upstream",
            )
        return payload

    # -- commands (wire = nexus.<fn name>, derived by the host) ---------------
    def _scoped_pair(self, url: str) -> tuple[str | None, str | None]:
        """The cookie pair ONLY if it was minted by the gateway at `url`.
        Credentials are gateway-scoped: login stamps authGatewayUrl, and the
        pair never rides a request/WS to any OTHER effective URL — including
        manual->auto switches and unhealthy-stored->discovery fall-throughs
        where the effective URL changes with no storage write. A pre-scoping
        legacy pair (no stamp) cannot prove its minting gateway and is
        fail-closed: one re-login re-arms it (Maintainer, dm m_92fba26d)."""
        if "LENS_NEXUS_BEARER" in os.environ:
            return None, None
        storage = self._storage()
        if storage is None or self._usable_str(storage.get("authGatewayUrl")) != url:
            return None, None
        return (
            self._usable_str(storage.get("humanCookie")),
            self._usable_str(storage.get("csrfToken")),
        )

    def _write_authenticated(self, url: str) -> bool:
        """True when the backend holds material that can author writes against
        the gateway at `url`: the full pair MINTED BY that gateway, or a
        bearer. A half-pair (stale cookie, no CSRF twin) is NOT send-ready.
        This — never the renderer's identity echo — is the sign-in signal:
        the gateway's member list can legitimately show the same human while
        this backend still has no minted credentials for it (Operator's candidate
        repro, thread m_dce1533b)."""
        cookie, csrf = self._scoped_pair(url)
        return bool((cookie and csrf) or self._scoped_bearer(url))

    @staticmethod
    def _is_verified_human_lifecycle_whoami(payload: object) -> bool:
        """True only when /api/v1/whoami proves a human Admin principal with
        absent agentId and `agent:lifecycle` or covering `admin:*` scope
        (Nexus d0f0e67c: accepts canonical dotted entityKind such as
        `local.human` / `external.human` / `trusted.human` consistent with
        `locality`; never infers human, never accepts an agent credential with
        admin tier, and never relies on `writeAuthenticated` alone)."""
        if not isinstance(payload, dict):
            return False
        if payload.get("kind") != "human":
            return False
        locality = payload.get("locality")
        valid_localities = ("local", "external", "trusted")
        if locality is not None:
            if not isinstance(locality, str) or locality not in valid_localities:
                return False
        entity_kind = payload.get("entityKind")
        if entity_kind is not None:
            if not isinstance(entity_kind, str):
                return False
            allowed_entity_kinds = (
                {f"{locality}.human"}
                if locality is not None
                else {"human", *(f"{loc}.human" for loc in valid_localities)}
            )
            if entity_kind not in allowed_entity_kinds:
                return False
        if payload.get("tier") != "admin":
            return False
        if payload.get("agentId") is not None:
            return False
        scopes = payload.get("scopes")
        if not isinstance(scopes, list) or not all(isinstance(item, str) for item in scopes):
            return False
        return "agent:lifecycle" in scopes or "admin:*" in scopes

    def _operator_lifecycle_cache_key(
        self, url: str, *, auth: NexusAuth | None = None
    ) -> tuple[str, str | None, str | None, str | None, str | None]:
        if auth is not None:
            bearer, cookie, csrf = auth.bearer, auth.human_cookie, auth.csrf_token
        else:
            bearer = self._scoped_bearer(url)
            cookie, csrf = self._scoped_pair(url)
        return (
            url.rstrip("/"),
            getattr(self, "_session_source_generation", None),
            bearer,
            cookie,
            csrf,
        )

    def _is_local_operator_control_authorized(
        self, url: str, *, auth: NexusAuth | None = None
    ) -> bool:
        scope = getattr(self, "_control_scope", None)
        control_auth = getattr(self, "_control_auth", None)
        if scope is None or control_auth is None:
            return False
        if scope.gateway.rstrip("/") != url.rstrip("/"):
            return False
        minted = control_auth.bearer(scope)
        active_bearer = auth.bearer if auth is not None else self._scoped_bearer(url)
        return bool(minted and active_bearer and minted == active_bearer)

    async def _resolve_operator_lifecycle_authority(
        self,
        url: str,
        *,
        captured_scope: tuple[str, NexusAuth] | None = None,
    ) -> bool:
        if getattr(self, "_login_in_progress", 0) > 0:
            return False
        auth = captured_scope[1] if captured_scope is not None else None
        if not self._write_authenticated(url):
            return False
        if self._is_local_operator_control_authorized(url, auth=auth):
            return True
        cache = getattr(self, "_operator_lifecycle_auth_cache", None)
        if not isinstance(cache, dict):
            cache = {}
            self._operator_lifecycle_auth_cache = cache
        key = self._operator_lifecycle_cache_key(url, auth=auth)
        cached = cache.get(key)
        if cached is not None:
            return cached
        probe_scope = captured_scope
        if probe_scope is None:
            bearer = self._scoped_bearer(url)
            cookie, csrf = self._scoped_pair(url)
            probe_scope = (
                url,
                NexusAuth(
                    bearer=bearer,
                    human_cookie=cookie,
                    csrf_token=csrf,
                    gateway=url,
                ),
            )
        try:
            self._last_whoami_rejected_key = None
            whoami = await self._get(
                "/api/v1/whoami",
                captured_scope=probe_scope,
            )
        except Exception as exc:  # noqa: BLE001 — fail closed when principal cannot be proved
            status_code = getattr(exc, "status_code", None)
            if status_code is None:
                resp = getattr(exc, "response", None)
                status_code = getattr(resp, "status_code", None)
            if (
                status_code == 401
                and getattr(self, "_login_in_progress", 0) == 0
                and self._operator_lifecycle_cache_key(url, auth=auth) == key
            ):
                self._last_whoami_rejected_key = key
            logger.warning(
                "[auth.lifecycle_authority.denied] whoami probe failed closed (%s): %s",
                type(exc).__name__,
                exc,
            )
            self._emit_backend_log(
                event="auth.lifecycle_authority.denied",
                level="warn",
                summary=f"operator lifecycle authority whoami probe failed ({type(exc).__name__})",
                data={"error_type": type(exc).__name__},
            )
            return False
        if (
            getattr(self, "_login_in_progress", 0) > 0
            or self._operator_lifecycle_cache_key(url, auth=auth) != key
        ):
            return False
        authorized = self._is_verified_human_lifecycle_whoami(whoami)
        cache[key] = authorized
        return authorized

    def _is_remote_gateway_override(self) -> bool:
        if mobile_caller.get():
            return False
        try:
            choice = self._host.storage.get("gatewayChoice")
            url = self._host.storage.get("gatewayUrl")
        except Exception:
            return False
        if choice == "manual" and isinstance(url, str) and url.strip():
            clean = url.strip()
            return not _same_nexus(clean, _LOCAL_BRIDGE)
        return False

    @property
    def _local_bridge_mode(self) -> bool:
        # The verified phone has its own local chat stream, independent of desktop preferences.
        return mobile_caller.get() or self._desktop_bridge_mode

    @_local_bridge_mode.setter
    def _local_bridge_mode(self, enabled: bool) -> None:
        self._desktop_bridge_mode = enabled

    async def set_local_bridge_mode(
        self, body: NexusLocalBridgeModeArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Toggle opt-in local daemon-IPC resolution for Python status/members callers."""
        if mobile_caller.get():
            return NexusOkResult(ok=True)
        self._local_bridge_mode = bool(body.enabled)
        if self._local_bridge_mode and _local_gateway_address() is None:
            self._cancel_proactive_control_auth_refresh()
            self._reset_control_auth_retry()
        self._agents_subscribed = body.enabled and body.agents_subscribed
        reader = self._fleet
        if reader is not None and hasattr(reader, "set_member_coverage"):
            reader.set_member_coverage(self._covers_member_events(reader.base_url))
        return NexusOkResult(ok=True)

    def _uses_bridge(self, selector: str | None) -> bool:
        if mobile_caller.get():
            if selector and not _same_nexus(selector, _LOCAL_BRIDGE):
                raise PluginCommandError("This phone can only open local chats", kind="user")
            return True
        return selector == _LOCAL_BRIDGE or (
            getattr(self, "_local_bridge_mode", False)
            and not self._is_remote_gateway_override()
            and (not selector or _same_nexus(selector, _LOCAL_BRIDGE))
        )

    async def _status_from_local_bridge(self) -> NexusStatusResult:
        try:
            whoami = await _daemon_ipc.query_whoami()
        except _daemon_ipc.DaemonIpcUnavailable as err:
            return NexusStatusResult(
                configured=True,
                connected=False,
                gatewayUrl=_LOCAL_BRIDGE,
                localGatewayUrl=_local_gateway_address(),
                recordingMode="bridge",
                error=str(err),
                writeAuthenticated=False,
            )
        raw_name = whoami.get("localOperatorName") or whoami.get("name")
        raw_project = whoami.get("localOperatorProject") or whoami.get("project")
        op_name = raw_name if isinstance(raw_name, str) else None
        op_project = raw_project if isinstance(raw_project, str) else None
        return NexusStatusResult(
            configured=True,
            connected=True,
            gatewayUrl=_LOCAL_BRIDGE,
            localGatewayUrl=_local_gateway_address(),
            recordingMode="bridge",
            writeAuthenticated=True,
            agentLifecycleAuthorized=True,
            localOperatorName=op_name.strip() if op_name and op_name.strip() else None,
            localOperatorProject=op_project.strip() if op_project and op_project.strip() else None,
            sourceGeneration=getattr(self, "_session_source_generation", None),
        )

    def _sdk_roster(self, app_handle: Any, selector: str | None = None) -> bool:
        if self._uses_bridge(selector):
            return True
        if not callable(getattr(app_handle, "agent_list", None)):
            return False
        selected = selector or self._configured_gateway()
        if self._is_remote_gateway_override():
            return False
        if not selected or _same_nexus(selected, _LOCAL_BRIDGE):
            return True
        if is_local_gateway_url(selected):
            raise PluginCommandError("Cannot verify local roster source", kind="unavailable")
        return False

    def _covers_member_events(self, url: str) -> bool:
        return not mobile_caller.get() and self._agents_subscribed and not self._is_remote_gateway_override() and _same_nexus(url, _LOCAL_BRIDGE)

    async def _local_members(self, app_handle: Any) -> NexusMembersResult:
        source = (self._session_source_generation, self._configured_gateway(), self._local_bridge_mode)
        try:
            payload = await app_handle.agent_list()
        except (AttributeError, RuntimeError, TimeoutError) as err:
            raise PluginCommandError("Local agent list unavailable", kind="unavailable") from err
        if source != (self._session_source_generation, self._configured_gateway(), self._local_bridge_mode):
            raise PluginCommandError("Agent source changed", kind="unavailable")
        raw_agents = payload.get("agents")
        if not isinstance(raw_agents, list):
            raise PluginCommandError("Invalid agent list", kind="unavailable")
        members: list[NexusMember] = []
        for row in raw_agents:
            if not isinstance(row, dict):
                continue
            agent_id = str(row.get("agentId") or "").strip() or None
            name = str(row.get("name") or "").strip() or (agent_id or "")
            if not name:
                continue
            session_id = str(row.get("sessionId") or "").strip()
            kind = str(row.get("kind") or "").strip() or "agent"
            harness = row.get("harness")
            agent_field = (
                harness.strip()
                if isinstance(harness, str) and harness.strip()
                else ("human" if kind.lower() == "human" else "other")
            )
            node_raw = row.get("node")
            node = node_raw.strip() if isinstance(node_raw, str) and node_raw.strip() else None
            remote_name_raw = row.get("remoteName")
            remote_name = (
                remote_name_raw.strip()
                if isinstance(remote_name_raw, str) and remote_name_raw.strip()
                else None
            )
            is_remote = row.get("computer") == "linked" or node is not None
            member_payload: dict[str, Any] = {
                "agentId": agent_id,
                "identity": str(row.get("identity") or "").strip() or name,
                "kind": kind,
                "tier": row.get("tier") if isinstance(row.get("tier"), str) else None,
                "name": name,
                "sessionId": session_id,
                "agent": agent_field,
                "role": row.get("role") if isinstance(row.get("role"), str) else None,
                "project": row.get("project") if isinstance(row.get("project"), str) else None,
                "jobRole": row.get("jobRole") if isinstance(row.get("jobRole"), str) else None,
                "presence": str(row.get("presence") or "offline").strip().lower() or "offline",
                "currentWork": (
                    row.get("currentWork") if isinstance(row.get("currentWork"), str) else None
                ),
                "remote": is_remote,
            }
            if node is not None:
                member_payload["node"] = node
            if remote_name is not None:
                member_payload["remoteName"] = remote_name
            if "subagents" in row and row.get("subagents") is not None:
                member_payload["subagents"] = row.get("subagents")
            if isinstance(row.get("turnActive"), bool):
                member_payload["turnActive"] = row["turnActive"]
            bg_tasks = row.get("backgroundTasks")
            if isinstance(bg_tasks, int) and not isinstance(bg_tasks, bool):
                member_payload["backgroundTasks"] = bg_tasks
            members.append(NexusMember.model_validate(member_payload))
        from lens_nexus_plugin.recording_auth import current_local_gateway_origin

        return NexusMembersResult(members=members, localGatewayOrigin=current_local_gateway_origin())

    def _is_warm_local_restart_awaiting_proof(self, url: str) -> bool:
        """True when a warm local-operator viewer is bound to `url` with no active
        explicit credentials, and local discovery is temporarily absent/restarting."""
        scope = getattr(self, "_control_scope", None)
        if scope is None or scope.gateway.rstrip("/") != url.rstrip("/"):
            return False
        if self._env_bearer_error(url) is not None:
            return False
        if self._configured_bearer(url) is not None or self._scoped_pair(url) != (None, None):
            return False
        return self._local_gateway_proof_state(url) == "unavailable"

    async def status(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusStatusResult:
        if getattr(self, "_local_bridge_mode", False) and not self._is_remote_gateway_override():
            return await self._status_from_local_bridge()
        was_unready = bool(getattr(self, "_gateway_unready_for_auth", False))
        if was_unready:
            # Clear cached negative health probes so status() detects a restarted
            # Gateway immediately instead of waiting for _HEALTH_FAIL_TTL_S.
            for cached_url, (_ts, was_healthy) in list(_health_cache.items()):
                if not was_healthy:
                    _invalidate_gateway_health(cached_url)
        try:
            url, _source = await self._resolve_gateway()
            if self._is_warm_local_restart_awaiting_proof(url):
                # Saved/legacy loopback health can recover before gateway.json is
                # published with the replacement PID. Keep this warm local restart
                # offline so the UI holds its proved roster and drafts until
                # discovery and operator proof return.
                self._gateway_unready_for_auth = True
                return NexusStatusResult(
                    configured=False,
                    connected=False,
                    error="Local Nexus Gateway is restarting; waiting for discovery",
                    offlineGatewayUrl=url,
                    writeAuthenticated=False,
                )
            portable = await (await self._nexus()).status()
        except PluginCommandError as err:
            self._gateway_unready_for_auth = True
            return NexusStatusResult(
                configured=False, connected=False,
                error=str(err),
                offlineGatewayUrl=err.offline_gateway_url if isinstance(err, _GatewayOffline) else None,
                writeAuthenticated=False,
            )
        if not portable.connected:
            self._gateway_unready_for_auth = True
        elif self._is_warm_local_restart_awaiting_proof(url):
            self._gateway_unready_for_auth = True
            return NexusStatusResult(
                configured=False,
                connected=False,
                error="Local Nexus Gateway is restarting; waiting for discovery",
                offlineGatewayUrl=url,
                writeAuthenticated=False,
            )
        elif was_unready:
            # Gateway just transitioned from offline/migrating/unready to ready:
            # immediately clear any transient auth backoff and re-acquire local-operator auth.
            if (
                not self._has_explicit_credentials(url)
                and not self._control_auth_stopped
                and not self._write_authenticated(url)
            ):
                self._reset_control_auth_retry()
                await self._ensure_local_operator_auth((url, _source))
            if (
                getattr(self, "_control_scope", None) is not None
                and self._control_scope.gateway.rstrip("/") == url.rstrip("/")
                and self._env_bearer_error(url) is None
                and self._configured_bearer(url) is None
                and self._scoped_pair(url) == (None, None)
                and not self._control_auth_stopped
                and not self._write_authenticated(url)
            ):
                # Health and discovery returned, but operator proof is not yet
                # established after the restart: stay offline until proof returns.
                self._gateway_unready_for_auth = True
                return NexusStatusResult(
                    configured=False,
                    connected=False,
                    error="Local Nexus Gateway is restarting; waiting for operator proof",
                    offlineGatewayUrl=url,
                    writeAuthenticated=False,
                )
            self._gateway_unready_for_auth = False
        explicit_before = self._has_explicit_credentials(url)
        explicit_key_before = self._operator_lifecycle_cache_key(url) if explicit_before else None
        write_auth = self._write_authenticated(url)
        env_bearer_err = self._env_bearer_error(url)
        explicit_signin_error: str | None = env_bearer_err
        if env_bearer_err is not None:
            write_auth = False
        lifecycle_authorized = (
            await self._resolve_operator_lifecycle_authority(url)
            if portable.connected and write_auth
            else False
        )
        if (
            portable.connected
            and env_bearer_err is None
            and explicit_before
            and explicit_key_before is not None
            and not lifecycle_authorized
            and getattr(self, "_login_in_progress", 0) == 0
            and getattr(self, "_last_whoami_rejected_key", None) == explicit_key_before
            and self._operator_lifecycle_cache_key(url) == explicit_key_before
        ):
            # Exact current saved credential for `url` was refused by `/api/v1/whoami` (HTTP 401).
            # On the proven local Gateway, retire stored credentials and fall back to local operator
            # access. Never retire LENS_NEXUS_BEARER and never replace sign-in on another Gateway.
            self._last_whoami_rejected_key = None
            if self._retire_rejected_local_explicit_credentials(url, _source):
                self._reset_control_auth_retry()
                await self._ensure_local_operator_auth((url, _source))
                write_auth = self._write_authenticated(url)
                lifecycle_authorized = (
                    await self._resolve_operator_lifecycle_authority(url)
                    if write_auth
                    else False
                )
            elif self._using_env_bearer(url):
                write_auth = False
                explicit_signin_error = (
                    "LENS_NEXUS_BEARER was refused by the Gateway. Set a valid "
                    "LENS_NEXUS_BEARER for LENS_NEXUS_GATEWAY_URL, or unset LENS_NEXUS_BEARER."
                )
            else:
                write_auth = False
                explicit_signin_error = "Sign in to this Gateway to continue."
        elif (
            portable.connected
            and explicit_signin_error is None
            and not write_auth
            and not self._is_proven_local_gateway(url)
            and (_source == "storage" or explicit_before)
        ):
            explicit_signin_error = "Sign in to this Gateway to continue."
        control_scope = getattr(self, "_control_scope", None)
        identity = (self._control_auth.identity(control_scope)
                    if portable.connected and control_scope and self._scoped_bearer(url) else None)
        fleet = getattr(self, "_fleet", None)
        push_unsupported = bool(
            portable.connected
            and fleet is not None
            and getattr(fleet, "base_url", None) == url
            and getattr(fleet, "push_unsupported", False)
        )
        push_unsupported_error = (
            getattr(fleet, "push_unsupported_error", None)
            if push_unsupported
            else None
        )
        return NexusStatusResult.model_validate(
            {**portable.model_dump(by_alias=True), "recordingMode": "gateway",
             "error": explicit_signin_error or portable.error or getattr(self, "_control_auth_error", None),
             "writeAuthenticated": write_auth,
             "agentLifecycleAuthorized": lifecycle_authorized,
             "localOperatorName": identity[0] if identity else None,
             "localOperatorProject": identity[1] if identity else None,
             "sourceGeneration": (
                 getattr(self, "_session_source_generation", None)
                 if portable.connected
                 else None
             ),
             "gatewayPushUnsupported": push_unsupported,
             "gatewayPushUnsupportedError": push_unsupported_error}
        )

    async def set_gateway_url(
        self, body: NexusSetGatewayUrlArgs, app_handle: "AppHandle"
    ) -> dict[str, Any]:
        """Manual gateway override (operator affordance, Operator): auto-detect
        stays the default; a manually entered URL is health-probed BEFORE it
        persists so a typo can never wedge the stored candidate, and url=None
        clears back to auto-detect. Supports future peer-to-peer gateways on
        other machines where home-dir discovery is impossible.
        wire: set_gateway_url"""
        url = body.url.strip() if isinstance(body.url, str) else None
        if not url:
            self._host.storage.set("gatewayUrl", None)
            self._host.storage.set("gatewayChoice", "auto")
            self._last_gateway_selection = None
            self._last_discovery_only_gateway = None
            self._last_proved_viewer = None
            return {"ok": True, "url": None, "source": "auto"}
        validated = _validate_gateway_probe_url(url)
        if validated is None:
            raise PluginCommandError(
                "gateway URL must be a valid loopback http:// or https:// address with no credentials, path, or query",
                kind="user",
            )
        url = validated
        _invalidate_gateway_health(url)
        if not await _probe_gateway_health(url):
            raise PluginCommandError(
                f"gateway at {url} failed the health probe — URL not saved",
                kind="user",
            )
        self._host.storage.set("gatewayUrl", url)
        self._host.storage.set("gatewayChoice", "manual")
        self._last_gateway_selection = None
        self._last_discovery_only_gateway = None
        self._last_proved_viewer = None
        return {"ok": True, "url": url, "source": "storage"}

    @asynccontextmanager
    async def _roster_source(self, body: NexusThreadsArgs | NexusMembersArgs | NexusRuntimesArgs):
        gateway = getattr(body, "expected_gateway_url", None)
        if not gateway:
            yield await self._nexus(), None
            return

        client, url, auth = await self._captured_source(gateway)
        viewer = getattr(body, "expected_viewer", None)
        generation = self._session_source_generation

        def check_viewer():
            if viewer is None:
                return
            identity = (viewer.local_operator_name, viewer.local_operator_project)
            if (not auth.bearer or self._scoped_bearer(url) != auth.bearer
                    or generation != self._session_source_generation or self._channel_history_identity(url) != identity):
                raise PluginCommandError("Gateway viewer changed; discard recovery roster", kind="user")

        check_viewer()
        try:
            yield client, (url, auth)
        finally:
            # A denial retires the held viewer even if the HTTP read failed.
            check_viewer()

    async def _list_threads_coalesced(
        self,
        client: NexusClient,
        scope_key: tuple[Any, ...] | None,
    ):
        """Coalesce concurrent GET /api/v1/threads reads for one captured scope."""
        if scope_key is None:
            return await client.threads.list()
        inflight = getattr(self, "_threads_list_inflight", None)
        if inflight is None:
            inflight = {}
            self._threads_list_inflight = inflight
        existing = inflight.get(scope_key)
        if existing is not None and not existing.done():
            return await asyncio.shield(existing)
        task = asyncio.create_task(client.threads.list())
        inflight[scope_key] = task
        try:
            return await asyncio.shield(task)
        finally:
            if inflight.get(scope_key) is task:
                inflight.pop(scope_key, None)

    def _ensure_local_bridge_read_source(
        self,
        *,
        start_gen: str | None = None,
        expected_viewer: Any = None,
    ) -> str:
        if not getattr(self, "_local_bridge_mode", False) or self._is_remote_gateway_override():
            raise PluginCommandError("Local bridge is not active for this source", kind="unavailable")
        if expected_viewer is not None:
            raise PluginCommandError("Viewer-pinned roster recovery is not supported on bridge://local", kind="user")
        current_gen = getattr(self, "_session_source_generation", "")
        if not isinstance(current_gen, str):
            current_gen = str(current_gen)
        if start_gen is not None and current_gen != start_gen:
            raise PluginCommandError("Local bridge source changed; discard stale read", kind="user")
        return current_gen

    def _recheck_local_bridge_send_source(self, start_gen: str) -> None:
        if getattr(self, "_login_in_progress", 0) > 0:
            raise PluginCommandError("Sign-in is in progress; nothing was sent", kind="unavailable")
        self._ensure_local_bridge_read_source(start_gen=start_gen)

    async def _verify_local_bridge_operator_proof(
        self, target: dict[str, Any], message: str, *, action: str = "human_send"
    ) -> None:
        """Require login-session operator proof before any local-bridge typed message."""
        try:
            await asyncio.to_thread(program_authority.operator_proof, target, message, action)
            return
        except (OperatorKeyLocked, ProgramUnavailable) as error:
            probe = await program_authority.probe_program_auth()
            if probe.mode == "operator_fallback":
                if program_authority.current_local_operator(probe):
                    return
                raise PluginCommandError("Nexus restarted; retry sending", kind="unavailable") from None
            if probe.mode == "enforced_refused" and probe.user_message:
                raise PluginCommandError(probe.user_message, kind="auth") from None
            raise PluginCommandError(str(error), kind="auth") from None

    async def threads(
        self, body: NexusThreadsArgs, app_handle: "AppHandle"
    ) -> NexusThreadsResult:
        """The thread list. With `expectedGatewayUrl`, only that Gateway's."""
        expected_gw = (getattr(body, "expected_gateway_url", None) or "").strip()
        if self._uses_bridge(expected_gw):
            start_gen = self._ensure_local_bridge_read_source(
                expected_viewer=getattr(body, "expected_viewer", None),
            )
            try:
                payload = await _daemon_ipc.query_channels_list()
            except _daemon_ipc.DaemonIpcUnavailable as err:
                raise PluginCommandError(str(err), kind="unavailable") from None
            self._ensure_local_bridge_read_source(start_gen=start_gen)
            raw_threads = payload.get("threads") if isinstance(payload, dict) else None
            if not isinstance(raw_threads, list):
                raise PluginCommandError("Invalid Nexus threads response", kind="upstream")
            try:
                return NexusThreadsResult.model_validate({"threads": raw_threads})
            except ValueError as error:
                raise PluginCommandError("Invalid Nexus threads response", kind="upstream") from error
        async with self._roster_source(body) as (client, captured):
            scope_key = (
                (captured[0], captured[1].bearer, captured[1].human_cookie, captured[1].csrf_token, self._session_source_generation)
                if captured is not None
                else None
            )
            page = await self._list_threads_coalesced(client, scope_key)
        return NexusThreadsResult.model_validate(
            page.model_dump(by_alias=True)
        )

    def _channel_history_identity(self, gateway: str) -> tuple[str, str] | None:
        """The proved local operator name/project used for private display copies."""
        scope = getattr(self, "_control_scope", None)
        if (
            self._has_explicit_credentials()
            or scope is None
            or scope.gateway != gateway
            or scope.generation != self._session_source_generation
        ):
            return None
        identity = self._control_auth.identity(scope)
        if identity is not None:
            self._last_proved_viewer = (normalize_gateway_url(gateway), identity[0], identity[1])
        return identity

    def _host_data(self) -> Any:
        return getattr(self._host, "data", None)

    def _chat_cache_store(self) -> LocalChatCacheStore:
        return LocalChatCacheStore(self._host.storage_dir, host_data=self._host_data())

    async def chat_cache_read(
        self, body: NexusChatCacheReadArgs, app_handle: "AppHandle"
    ) -> dict[str, Any] | None:
        """Read Lens's derived local chat cache without contacting the Gateway."""
        gateway = body.expected_gateway_url.strip()
        if not gateway:
            return None
        normalized_gw = normalize_gateway_url(gateway)
        store = self._chat_cache_store()
        limit = body.limit or DEFAULT_CHAT_CACHE_LIMIT

        # 1. Live proved viewer takes precedence; never cross viewers.
        live_identity = self._channel_history_identity(gateway)
        if live_identity is not None:
            if (
                body.expected_operator_name is not None
                and body.expected_operator_name.strip() != live_identity[0]
            ) or (
                body.expected_operator_project is not None
                and body.expected_operator_project.strip() != live_identity[1]
            ):
                return None
            return await asyncio.to_thread(
                store.read,
                gateway_url=normalized_gw,
                operator_name=live_identity[0],
                operator_project=live_identity[1],
                kind=body.kind,
                conversation_key=body.conversation_key,
                limit=limit,
            )

        # 2. Gateway offline/restarting: allow reading for the last proved viewer
        # on this exact Gateway URL.
        last_proved = getattr(self, "_last_proved_viewer", None)
        if last_proved is not None:
            if last_proved[0] != normalized_gw:
                return None
            if (
                body.expected_operator_name is not None
                and body.expected_operator_name.strip() != last_proved[1]
            ) or (
                body.expected_operator_project is not None
                and body.expected_operator_project.strip() != last_proved[2]
            ):
                return None
            return await asyncio.to_thread(
                store.read,
                gateway_url=normalized_gw,
                operator_name=last_proved[1],
                operator_project=last_proved[2],
                kind=body.kind,
                conversation_key=body.conversation_key,
                limit=limit,
            )

        # 3. Cold open before live status resolves: explicit viewer match or
        # unambiguous single-viewer lookup on this local Lens data home.
        if body.expected_operator_name and body.expected_operator_project:
            return await asyncio.to_thread(
                store.read,
                gateway_url=normalized_gw,
                operator_name=body.expected_operator_name.strip(),
                operator_project=body.expected_operator_project.strip(),
                kind=body.kind,
                conversation_key=body.conversation_key,
                limit=limit,
            )
        return await asyncio.to_thread(
            store.read_unambiguous_gateway,
            gateway_url=normalized_gw,
            kind=body.kind,
            conversation_key=body.conversation_key,
            limit=limit,
        )

    async def chat_cache_write(
        self, body: NexusChatCacheWriteArgs, app_handle: "AppHandle"
    ) -> dict[str, Any]:
        """Update Lens's derived local chat cache for the currently proved viewer."""
        gateway = body.expected_gateway_url.strip()
        identity = self._channel_history_identity(gateway)
        if identity is None:
            return {"ok": False, "storedCount": 0, "reason": "unproved_viewer"}
        store = self._chat_cache_store()
        try:
            return await asyncio.to_thread(
                store.write,
                gateway_url=normalize_gateway_url(gateway),
                operator_name=identity[0],
                operator_project=identity[1],
                kind=body.kind,
                conversation_key=body.conversation_key,
                target=body.target,
                messages=body.messages,
                mode=body.mode,
                agent_id=body.agent_id,
                session_id=body.session_id,
                limit=body.limit or DEFAULT_CHAT_CACHE_LIMIT,
            )
        except Exception:  # noqa: BLE001 — derived cache writes never break live chat
            logger.exception("local chat cache write failed for %s:%s", body.kind, body.conversation_key)
            return {"ok": False, "storedCount": 0, "reason": "cache_write_failed"}

    async def chat_cache_clear(
        self, body: NexusChatCacheClearArgs, app_handle: "AppHandle"
    ) -> dict[str, Any]:
        """Clear Lens's derived local chat cache (rebuildable and safe to clear)."""
        store = self._chat_cache_store()
        gateway = body.expected_gateway_url.strip() if body.expected_gateway_url else None
        if gateway:
            identity = self._channel_history_identity(gateway)
            if identity is None:
                last_proved = getattr(self, "_last_proved_viewer", None)
                if last_proved is not None and last_proved[0] == normalize_gateway_url(gateway):
                    identity = (last_proved[1], last_proved[2])
            if identity is None:
                return {"ok": True, "cleared": 0}
            return await asyncio.to_thread(
                store.clear,
                gateway_url=normalize_gateway_url(gateway),
                operator_name=identity[0],
                operator_project=identity[1],
                kind=body.kind,
                conversation_key=body.conversation_key,
            )
        return await asyncio.to_thread(store.clear)

    def _channel_history_viewer(self, gateway: str) -> str | None:
        identity = self._channel_history_identity(gateway)
        return channel_viewer(gateway, *identity) if identity is not None else None

    def _channel_history_current(
        self, gateway: str, auth: NexusAuth, generation: str, viewer: str
    ):
        """The in-transaction check for a kept-copy write: the same Gateway
        and credentials, source generation and proved operator as the read."""
        def current() -> bool:
            if generation != self._session_source_generation:
                return False
            portable = getattr(self, "_portable_scope", None)
            if portable != (gateway, auth.bearer, auth.human_cookie, auth.csrf_token):
                return False
            return self._channel_history_viewer(gateway) == viewer
        return current

    def _kept_newest_page(
        self, gateway: str, name: str, last_at: int | None, limit: int
    ) -> list[dict[str, Any]] | None:
        """The newest ``limit`` messages of Lens's kept copy of a channel, only
        when the copy already holds the channel list's latest message (an
        open channel's copy is kept up to date as messages arrive); else None
        and the caller reads the Gateway."""
        viewer = self._channel_history_viewer(gateway)
        if viewer is None or not isinstance(last_at, int):
            return None
        try:
            rows = ChannelHistoryStore(self._host.storage_dir, host_data=self._host_data()).read(viewer, name, limit=limit)
        except Exception:  # noqa: BLE001 — an unreadable copy is no copy
            return None
        if not rows or max(int(row.get("when", 0)) for row in rows) < last_at:
            return None
        return rows

    async def thread_history_cached(
        self, body: NexusThreadHistoryCachedArgs, app_handle: "AppHandle"
    ) -> NexusHistoryResult:
        """Lens's kept copy of a channel on the captured Gateway, for the
        proved operator. Never contacts the Gateway; empty when the
        operator is unproved or nothing is kept."""
        _client, gateway, auth = await self._captured_source(body.expected_gateway_url)
        generation = self._session_source_generation
        viewer = self._channel_history_viewer(gateway)
        if viewer is None:
            return NexusHistoryResult(entries=[])
        is_current = self._channel_history_current(gateway, auth, generation, viewer)
        if not is_current():
            return NexusHistoryResult(entries=[])
        limit = body.limit or CHANNEL_HISTORY_LIMIT
        try:
            rows = await asyncio.to_thread(
                ChannelHistoryStore(self._host.storage_dir, host_data=self._host_data()).read, viewer, body.name, limit=limit
            )
        except Exception:  # noqa: BLE001 — an unreadable copy is no copy
            logger.exception("channel history copy read failed for %s", body.name)
            return NexusHistoryResult(entries=[])
        if not is_current():
            return NexusHistoryResult(entries=[])
        return NexusHistoryResult.model_validate({"entries": rows})

    async def _captured_thread(self, name: str, expected_gateway_url: str, app_handle: "AppHandle"):
        """The captured client for a channel read, with its push topic
        subscribed on that Gateway (the push says when to ask for more)."""
        client, gateway, auth = await self._captured_source(expected_gateway_url)
        try:
            self._ensure_captured_topic(f"sys.message.thread.{name}", gateway, auth, app_handle)
        except Exception:  # noqa: BLE001 — bounded read still serves history
            logger.exception("thread push subscription failed for %s", name)
        return client, gateway, auth

    async def _thread_history_sync(
        self, body: NexusThreadHistoryArgs, app_handle: "AppHandle"
    ) -> NexusHistoryResult:
        """Bring Lens's copy of a channel up to date.

        With an ``anchor`` (the newest message the renderer holds) only what
        is NEWER is asked for, by the Gateway's exact forward cursor, and is
        answered as ``append``. The answer is a whole newest window
        (``replace``) only when the incremental answer cannot be appended: the
        anchor is gone upstream (the Gateway answers its newest page instead),
        or a full page came back (more may be missing between). Without an
        anchor, or with ``verify`` (a once-per-run check that reconciles edits
        and removals), the newest window is read and reconciled. For the
        proved operator the result is also kept in ``channel-history.sqlite3``
        keyed by Gateway and operator."""
        assert body.expected_gateway_url is not None
        client, gateway, auth = await self._captured_thread(
            body.name, body.expected_gateway_url, app_handle)
        generation = self._session_source_generation
        viewer = self._channel_history_viewer(gateway)
        limit = max(1, min(int(body.limit or CHANNEL_HISTORY_LIMIT), CHANNEL_HISTORY_LIMIT))
        anchor = body.anchor
        mode = "replace"
        entries: list[dict[str, Any]]
        if anchor is not None and not body.verify:
            page = await client.threads.history(
                body.name, limit=limit, after=encode_cursor(anchor.when, anchor.message_id))
            entries = [entry.model_dump(by_alias=True) for entry in page.entries]
            if all(is_after(entry, anchor.when, anchor.message_id) for entry in entries):
                if len(entries) < limit:
                    mode = "append"
                else:
                    # A full page newer than the anchor: the newest window
                    # may be newer still and is read whole instead.
                    page = await client.threads.history(body.name, limit=limit)
                    entries = [entry.model_dump(by_alias=True) for entry in page.entries]
            # else: the anchor is gone upstream and the Gateway answered its
            # newest page, which replaces the copy.
        else:
            page = await client.threads.history(body.name, limit=limit)
            entries = [entry.model_dump(by_alias=True) for entry in page.entries]
        stored = False
        if viewer is not None:
            current = self._channel_history_current(gateway, auth, generation, viewer)
            if current():
                try:
                    store = ChannelHistoryStore(self._host.storage_dir, host_data=self._host_data())
                    stored = (
                        await asyncio.to_thread(store.merge_after, viewer, body.name, entries, current=current)
                        if mode == "append"
                        else await asyncio.to_thread(store.reconcile_window, viewer, body.name, entries, limit=limit, current=current)
                    )
                except Exception:  # noqa: BLE001 — keeping a copy never fails the read
                    logger.exception("channel history copy write failed for %s", body.name)
            if not current():
                raise PluginCommandError("Gateway source changed while persisting thread history", kind="upstream")
        result = NexusHistoryResult.model_validate({
            "gatewayUrl": gateway, "mode": mode, "entries": entries, "stored": stored,
        })
        if body.name == TICKET_UPDATES_CHANNEL:
            await self._maybe_ingest_history_ticket_updates(
                gateway, body.name, result, app_handle
            )
        return result

    async def _thread_history_before(
        self, body: NexusThreadHistoryArgs, app_handle: "AppHandle"
    ) -> NexusHistoryResult:
        """One older page of a channel, before the oldest message shown
        (scrolling back). Not kept: the copy is bounded to the newest window."""
        assert body.expected_gateway_url is not None and body.before_anchor is not None
        anchor = body.before_anchor
        client, gateway, _auth = await self._captured_thread(
            body.name, body.expected_gateway_url, app_handle)
        limit = max(1, min(int(body.limit or 50), CHANNEL_HISTORY_LIMIT))
        page = await client.threads.history(
            body.name, limit=limit, before=encode_cursor(anchor.when, anchor.message_id))
        entries = [entry.model_dump(by_alias=True) for entry in page.entries]
        older = [entry for entry in entries
                 if not is_after(entry, anchor.when, anchor.message_id)
                 and entry.get("messageId") != anchor.message_id]
        return NexusHistoryResult.model_validate({
            "gatewayUrl": gateway, "entries": older, "hasBefore": len(entries) >= limit,
        })

    async def thread_history(
        self, body: NexusThreadHistoryArgs, app_handle: "AppHandle"
    ) -> NexusHistoryResult:
        """Thread history by name. With `expectedGatewayUrl` (a linked thread)
        the selector is checked BEFORE the push topic is touched; the topic is
        then recorded for that Gateway only and the reader uses the captured
        URL and auth, and the read itself is fenced (`_source_client`).
        Without it: the legacy ambient path, unchanged.

        Lens's kept channel, on a captured Gateway only: ``keep``
        brings the copy up to date (`_thread_history_sync`: only what is newer
        than ``anchor``), ``beforeAnchor`` reads one older page."""
        if body.expected_gateway_url is not None and body.before_anchor is not None:
            return await self._thread_history_before(body, app_handle)
        if body.expected_gateway_url is not None and body.keep:
            return await self._thread_history_sync(body, app_handle)
        topic = f"sys.message.thread.{body.name}"
        expected_gw = (body.expected_gateway_url or "").strip()
        if self._uses_bridge(expected_gw):
            raise PluginCommandError(
                "Local DM history uses the Nexus SDK, not the Gateway",
                kind="user",
            )
        if body.expected_gateway_url is None:
            try:
                await self._ensure_conversation_topic(topic, app_handle)
            except Exception:  # noqa: BLE001 — bounded read still serves history
                logger.exception("thread push subscription failed for %s", body.name)
            client = await self._nexus()
        else:
            client, gateway, auth = await self._captured_source(body.expected_gateway_url)
            try:
                self._ensure_captured_topic(topic, gateway, auth, app_handle)
            except Exception:  # noqa: BLE001 — bounded read still serves history
                logger.exception("thread push subscription failed for %s", body.name)
        page = await client.threads.history(body.name, limit=body.limit)
        result = NexusHistoryResult.model_validate(
            page.model_dump(by_alias=True)
        )
        gateway_url = body.expected_gateway_url or getattr(self._fleet, "base_url", "") or ""
        if gateway_url and body.name == TICKET_UPDATES_CHANNEL:
            await self._maybe_ingest_history_ticket_updates(
                gateway_url, body.name, result, app_handle
            )
        return result

    async def dm_history(
        self, body: NexusDmHistoryArgs, app_handle: "AppHandle"
    ) -> NexusHistoryResult:
        """Full two-way DM lane with one peer — feeds the SYNTHETIC DM
        THREAD (a DM conversation renders like a channel).
        wire: nexus.dm_history → GET /api/v1/dms/:name/history

        With `expectedGatewayUrl` (a DM whose list items may be answered) the
        selector is checked BEFORE the push topic is touched; the topic is then
        recorded for that Gateway only, and the read goes through the captured
        client and is fenced, as a bound thread read is. Without it: the
        legacy ambient path, unchanged."""
        expected_gw = (body.expected_gateway_url or "").strip()
        if self._uses_bridge(expected_gw):
            raise PluginCommandError(
                "Local DM history uses the Nexus SDK, not the Gateway",
                kind="user",
            )
        if body.expected_gateway_url is None:
            topic = f"sys.dm.{body.me or _local_operator_display_name()}"
            try:
                await self._ensure_conversation_topic(topic, app_handle)
            except Exception:  # noqa: BLE001 — bounded read still serves history
                logger.exception("dm push subscription failed for %s", body.name)
            client = await self._nexus()
        else:
            client, gateway, auth = await self._captured_source(
                body.expected_gateway_url,
                mismatch="dm gateway no longer matches the captured gateway",
            )
            viewer_name = body.me
            if viewer_name is None:
                identity = self._channel_history_identity(gateway)
                viewer_name = (
                    identity[0]
                    if identity and identity[0]
                    else _local_operator_display_name()
                )
            topic = f"sys.dm.{viewer_name}"
            try:
                self._ensure_captured_topic(topic, gateway, auth, app_handle)
            except Exception:  # noqa: BLE001 — bounded read still serves history
                logger.exception("dm push subscription failed for %s", body.name)
        page = await client.messages.dm_history(
            body.name, me=body.me, limit=body.limit
        )
        return NexusHistoryResult.model_validate(
            page.model_dump(by_alias=True)
        )

    @_timed_send
    async def dm(
        self, body: NexusDmArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """DM a peer as the operator.  wire: nexus.dm →
        POST /api/v1/messages {to: {verb: "dm", name}, body}

        With `expectedGatewayUrl` (answers to a DM's list items) the send is
        fenced to that Gateway through its captured client, or refused with
        nothing sent; an uncertain outcome is reported, never retried."""
        # Before credentials are captured: a new login replaces them.
        await self._follow_login(now=True)
        sent_at_ms = int(time.time() * 1000)
        expected_gw = (body.expected_gateway_url or "").strip()
        if self._uses_bridge(expected_gw):
            if getattr(self, "_login_in_progress", 0) > 0:
                raise PluginCommandError("Sign-in is in progress; nothing was sent", kind="unavailable")
            start_gen = self._ensure_local_bridge_read_source()
            await self._verify_local_bridge_operator_proof(
                {"verb": "dm", "name": body.name}, body.message, action="human_send"
            )
            self._recheck_local_bridge_send_source(start_gen)
            voice_meta = body.voice_options().get("metadata")
            try:
                await _daemon_ipc.send_message_post(
                    {"verb": "dm", "name": body.name},
                    body.message,
                    metadata=voice_meta if isinstance(voice_meta, dict) else None,
                    before_write=lambda: self._recheck_local_bridge_send_source(start_gen),
                )
            except _daemon_ipc.DaemonIpcUnavailable as err:
                raise PluginCommandError(str(err), kind="unavailable") from None
            except _daemon_ipc.DaemonIpcCommandRefused as err:
                raise PluginCommandError(str(err), kind="user") from None
            except _daemon_ipc.DaemonIpcCommandUncertain as err:
                raise PluginCommandError(str(err), kind="upstream") from None
            source_still_current = True
            try:
                self._ensure_local_bridge_read_source(start_gen=start_gen)
            except PluginCommandError:
                source_still_current = False
            if source_still_current:
                self._note_message_for_questions(
                    app_handle, body.message, gateway="bridge://local", sent_at_ms=sent_at_ms, agent_name=body.name
                )
            return NexusOkResult()
        expected_gw = (body.expected_gateway_url or "").strip()
        if self._uses_bridge(expected_gw):
            raise PluginCommandError(
                "Local DM history uses the Nexus SDK, not the Gateway",
                kind="user",
            )
        if body.expected_gateway_url is None:
            client = await self._nexus()
            gateway = client.configured_gateway
        else:
            client, gateway, _auth = await self._captured_source(
                body.expected_gateway_url,
                mismatch="dm gateway no longer matches the captured gateway",
            )
        await client.messages.dm(body.name, body.message, **body.voice_options())
        self._note_message_for_questions(
            app_handle, body.message, gateway=gateway, sent_at_ms=sent_at_ms, agent_name=body.name
        )
        return NexusOkResult()

    def _note_message_for_questions(
        self,
        app_handle: Any,
        message: str,
        *,
        gateway: str | None,
        sent_at_ms: int,
        agent_id: str | None = None,
        agent_name: str | None = None,
        session_id: str | None = None,
        about_something_else: bool = False,
    ) -> None:
        """What a message that has arrived means for the agent's open questions.

        ``gateway`` and ``sent_at_ms`` are those of this very message: the plugin may be
        connected elsewhere by now, and a question asked meanwhile was not answered by it.
        Never holds up or fails the send."""
        try:
            from lens.domains.projects.needs_you import needs_you_note_message_impl
            from lens.schemas import NeedsYouNoteMessageArgs

            task = asyncio.create_task(needs_you_note_message_impl(
                NeedsYouNoteMessageArgs(
                    agent_id=agent_id,
                    agent_name=agent_name,
                    session_id=session_id,
                    gateway_url=gateway,
                    sent_at_ms=sent_at_ms,
                    message=message,
                    about_something_else=about_something_else,
                ),
                app_handle,
            ))
        except Exception:
            logger.debug("a message was not noted for open questions", exc_info=True)
            return
        self._question_notes.add(task)
        task.add_done_callback(self._question_note_done)

    async def message_arrived(
        self, body: NexusMessageArrivedArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """A message the window sent straight to the local Nexus, past this backend."""
        self._note_message_for_questions(
            app_handle, body.message, gateway=body.gateway_url, sent_at_ms=body.sent_at_ms,
            agent_id=body.agent_id, agent_name=body.name, session_id=body.session_id,
            about_something_else=not body.from_chat,
        )
        return NexusOkResult()

    def _question_note_done(self, task: "asyncio.Task[Any]") -> None:
        self._question_notes.discard(task)
        if not task.cancelled() and task.exception() is not None:
            logger.debug("a message was not noted for open questions", exc_info=task.exception())

    async def notify_quota(
        self, body: NexusQuotaNotificationArgs, app_handle: "AppHandle",
    ) -> NexusQuotaNotificationResult:
        """Publish a weekly crossing once per active agent on the same local Gateway."""
        harness = "opencode" if body.provider in ("glm", "opencode-go") else body.provider
        try:
            gateway, _ = await self._resolve_gateway()
            if self._sdk_roster(app_handle, gateway):
                roster = await self._local_members(app_handle)
            else:
                client, _, _ = await self._captured_source(gateway)
                roster = await client.members.list()
        except (PluginCommandError, NexusError, ValueError):
            return NexusQuotaNotificationResult(delivered=False)
        targets = sorted({
            member.agent_id for member in roster.members
            if member.agent_id and member.kind and member.kind.rsplit(".", 1)[-1] == "agent"
            and member.agent == harness
            and member.presence in ("online", "busy")
        })
        delivered = bool(targets)
        for target in targets:
            # The daemon owns deduplication even if our acknowledgement was lost.
            key = uuid.uuid5(uuid.NAMESPACE_URL, json.dumps([body.provider, body.event_id, target]))
            try:
                await self._notify_as_program(
                    gateway, target, body.message,
                    source="lens.usage", idempotency_key=f"lens-usage:{key}",
                )
            except (PluginCommandError, NexusError, ValueError):
                delivered = False
        return NexusQuotaNotificationResult(delivered=delivered)

    async def list_active_agents(
        self, body: NexusActiveAgentsArgs, app_handle: "AppHandle",
    ) -> NexusActiveAgentsResult:
        """Read-only list of active (non-offline) agents for a harness provider."""
        harness = "opencode" if body.provider in ("glm", "opencode-go") else body.provider
        try:
            if self._sdk_roster(app_handle):
                roster = await self._local_members(app_handle)
            else:
                gateway, _ = await self._resolve_gateway()
                client, _, _ = await self._captured_source(gateway)
                roster = await client.members.list()
            if not isinstance(getattr(roster, "members", None), list):
                raise NexusProtocolError("Nexus Gateway returned an invalid members roster")
        except Exception:  # noqa: BLE001 — preserve explicit unavailable state when gateway unreachable
            return NexusActiveAgentsResult(
                status="unavailable",
                reason="gateway_unavailable",
                agents=[],
            )
        seen: set[str] = set()
        agents: list[NexusActiveAgent] = []
        for member in roster.members:
            if not (member.kind and member.kind.rsplit(".", 1)[-1] == "agent"):
                continue
            if member.agent != harness:
                continue
            presence = (getattr(member, "presence", None) or "").strip().lower()
            if presence in ("", "offline", "stopped", "unknown"):
                continue
            dedupe_key = member.agent_id or member.session_id or member.name
            if dedupe_key:
                if dedupe_key in seen:
                    continue
                seen.add(dedupe_key)
            agents.append(
                NexusActiveAgent(
                    name=member.name or member.agent_id or "",
                    agentId=member.agent_id or "",
                    sessionId=member.session_id or "",
                    presence=presence,
                    project=str(getattr(member, "project", None) or ""),
                )
            )
        agents.sort(key=lambda item: (item.name.lower(), item.name, item.agent_id))
        return NexusActiveAgentsResult(status="available", agents=agents)

    async def active_agents_inventory(
        self, provider: str, app_handle: "AppHandle",
    ) -> NexusActiveAgentsResult:
        """Core active-agent inventory seat contributor."""
        return await self.list_active_agents(NexusActiveAgentsArgs(provider=provider), app_handle)

    @_timed_send
    async def dm_agent(
        self, body: NexusDmAgentArgs, app_handle: "AppHandle"
    ) -> NexusDmAgentResult:
        """DM one agent by its stable id as the operator, with a receipt.

        wire: nexus.dm_agent -> POST /api/v1/messages {to: {verb: "dm",
        agentId, name?}, body, idempotencyKey}. For a Lens comment delivery
        (C40): the same operator send path as ``dm``, addressed by the linked
        agent's durable id, sent only while connected to the link's captured
        Gateway, and answered with a typed outcome instead of an error:
        ``accepted`` (the Gateway's message id), ``refused`` (nothing was
        sent) or ``unknown`` (it may have been sent; the idempotency key makes
        a retry safe)."""
        if getattr(self, "_login_in_progress", 0) > 0:
            return _dm_refused("Sign-in is in progress; nothing was sent")
        if body.name is not None and "@" in body.name:
            local_name, _, suffix = body.name.rpartition("@")
            clean_suffix = suffix.strip().lower()
            if not local_name.strip() or not clean_suffix:
                return _dm_refused("recipient name is malformed; nothing was sent")
            if body.node is not None and clean_suffix != body.node:
                return _dm_refused("recipient node does not match qualified name; nothing was sent")
        expected_gw = (body.expected_gateway_url or "").strip()
        if self._uses_bridge(expected_gw):
            if not getattr(self, "_local_bridge_mode", False) or self._is_remote_gateway_override():
                return _dm_refused("local bridge is not active for this source; nothing was sent")
            if body.node is not None:
                return _dm_refused("remote peer lanes are not reachable over the local bridge; nothing was sent")
            try:
                start_gen = self._ensure_local_bridge_read_source()
                await self._verify_local_bridge_operator_proof(
                    {"verb": "dm", "agentId": body.agent_id}, body.message, action="human_send"
                )
                self._recheck_local_bridge_send_source(start_gen)
            except PluginCommandError as error:
                return _dm_refused(f"{error}; nothing was sent")
            sent_at_ms = int(time.time() * 1000)
            voice_meta = body.voice_options().get("metadata")
            try:
                message_id = await _daemon_ipc.send_dm_agent(
                    body.agent_id,
                    body.message,
                    idempotency_key=body.idempotency_key,
                    metadata=voice_meta if isinstance(voice_meta, dict) else None,
                    before_write=lambda: self._recheck_local_bridge_send_source(start_gen),
                )
            except PluginCommandError as error:
                return _dm_refused(f"{error}; nothing was sent")
            except (_daemon_ipc.DaemonIpcUnavailable, _daemon_ipc.DaemonIpcCommandRefused) as error:
                return _dm_refused(f"{error}; nothing was sent")
            except _daemon_ipc.DaemonIpcCommandUncertain:
                return NexusDmAgentResult(
                    status="unknown",
                    reason=(
                        "Couldn't confirm delivery: Nexus did not confirm the message; "
                        "it may have been sent. Check before resending."
                    ),
                )
            self._note_message_for_questions(
                app_handle, body.message, gateway="bridge://local", sent_at_ms=sent_at_ms,
                agent_id=body.agent_id, agent_name=body.name,
                about_something_else=not body.from_chat,
            )
            return NexusDmAgentResult(status="accepted", messageId=message_id)
        # Before credentials are captured: a new login replaces them.
        await self._follow_login(now=True)
        try:
            client, _, _ = await self._captured_source(
                body.expected_gateway_url, mismatch="the agent is linked on another Gateway"
            )
        except PluginCommandError as error:
            return _dm_refused(f"{error}; nothing was sent")
        except Exception:  # noqa: BLE001 - not connected: nothing was sent
            return _dm_refused("Nexus is not connected; nothing was sent")
        if getattr(self, "_login_in_progress", 0) > 0:
            return _dm_refused("Sign-in is in progress; nothing was sent")
        sent_at_ms = int(time.time() * 1000)
        try:
            sent = await client.messages.dm_agent(
                body.agent_id,
                body.message,
                name=body.name,
                idempotency_key=body.idempotency_key,
                **body.voice_options(),
            )
        except (PluginCommandError, NexusUpstreamError) as error:
            return _dm_outcome_for_error(error)
        except NexusAuthError as error:
            return _dm_refused(f"{error}; nothing was sent")
        except NexusProtocolError:
            return NexusDmAgentResult(
                status="unknown",
                reason=(
                    "Couldn't confirm delivery: Nexus answered with no message id; "
                    "it may have been sent. Check before resending."
                ),
            )
        except Exception:  # noqa: BLE001 - the outcome is not known
            return NexusDmAgentResult(
                status="unknown",
                reason=(
                    "Couldn't confirm delivery: Nexus did not confirm the message; "
                    "it may have been sent. Check before resending."
                ),
            )
        self._note_message_for_questions(
            app_handle, body.message, gateway=body.expected_gateway_url, sent_at_ms=sent_at_ms,
            agent_id=body.agent_id, agent_name=body.name,
            about_something_else=not body.from_chat,
        )
        return NexusDmAgentResult(
            status="accepted",
            messageId=sent.message_id,
            queued=sent.queued,
            deliveryStatus=sent.delivery_status,
            waitingReason=sent.waiting_reason,
        )

    async def harness_availability(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusHarnessAvailabilityResult | None:
        if (
            getattr(self, "_local_bridge_mode", False)
            and not self._is_remote_gateway_override()
        ):
            raise PluginCommandError(
                "Local program availability reads use the Nexus SDK directly.",
                kind="unavailable",
            )
        # The Gateway owns the five-second probe cache. Never reuse it across sign-ins.
        path = "/api/v1/harnesses/availability"
        try:
            payload = await self._get(path, expected_source_generation=self._session_source_generation)
            return NexusHarnessAvailabilityResult.model_validate(payload)
        except PluginCommandError as error:
            if getattr(error, "status_code", None) == 404 and getattr(error, "gateway_path", None) == path:
                return None  # Older Gateway without this route.
            raise
        except ValueError as error:
            raise PluginCommandError("Invalid Nexus harness availability response", kind="upstream") from error

    async def harness_models(
        self, body: NexusHarnessModelsArgs, app_handle: "AppHandle"
    ) -> NexusHarnessModelsResult | None:
        if (
            getattr(self, "_local_bridge_mode", False)
            and not self._is_remote_gateway_override()
        ):
            raise PluginCommandError(
                "Local program model reads use the Nexus SDK directly.",
                kind="unavailable",
            )
        # Answered from the Gateway's cache; it reads the program in the background.
        path = f"/api/v1/harnesses/{body.kind}/models"
        try:
            payload = await self._get(
                path, {"refresh": "1"} if body.refresh else None,
                expected_source_generation=self._session_source_generation,
            )
            return NexusHarnessModelsResult.model_validate(payload)
        except PluginCommandError as error:
            if getattr(error, "status_code", None) == 404 and getattr(error, "gateway_path", None) == path:
                return None  # Older Gateway: it cannot take a model at launch either.
            raise
        except ValueError as error:
            raise PluginCommandError("Invalid Nexus model list response", kind="upstream") from error

    async def opencode_keys(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusOpenCodeKeysResult | None:
        """The makers OpenCode has a key from; None on an older Nexus, which takes no keys."""
        generation = self._session_source_generation
        try:
            payload = await self._get(
                _OPENCODE_KEYS_PATH,
                expected_source_generation=generation,
                timeout_s=_OPENCODE_KEYS_READ_TIMEOUT_S,
            )
        except PluginCommandError as error:
            if getattr(error, "gateway_path", None) == _OPENCODE_KEYS_PATH:
                if error.status_code == 404:
                    return None
                if _opencode_missing(error):
                    return NexusOpenCodeKeysResult(sourceGeneration=generation, installed=False, providers=[])
            raise _opencode_key_error(error, "Lens could not read the OpenCode keys.") from None
        except ValueError:
            raise PluginCommandError("Lens could not read the OpenCode keys.", kind="upstream") from None
        try:
            return NexusOpenCodeKeysResult.model_validate({
                "sourceGeneration": generation,
                "installed": True,
                "providers": payload.get("providers") if isinstance(payload, dict) else None,
            })
        except ValueError:
            raise PluginCommandError("Lens could not read the OpenCode keys.", kind="upstream") from None

    async def _opencode_key_request(
        self,
        method: str,
        path: str,
        body: NexusOpenCodeKeyArgs | NexusOpenCodeKeyRemoveArgs,
        failure: str,
        *,
        payload: dict[str, Any] | None = None,
        params: dict[str, Any] | None = None,
        accept_status: tuple[int, ...] = (),
    ) -> Any:
        """One change for the person at this computer. No error says what was sent or answered."""
        if body.expected_source_generation != self._session_source_generation:
            raise PluginCommandError("The connection to Nexus changed. Try again.", kind="user")
        problem: Exception | None = None
        for _ in range(2):
            try:
                transport = await (await self._link_client(None))._transport()
                if body.expected_source_generation != self._session_source_generation:
                    break
                return await transport._request(
                    method, path, params=params, json_body=payload,
                    timeout_s=_OPENCODE_KEY_TIMEOUT_S, accept_status=accept_status,
                )
            except (PluginCommandError, NexusError, ValueError) as error:
                problem = error
            if getattr(problem, "status_code", None) != 401:
                break  # Only an expired operator token is worth a second, fresh one.
        raise _opencode_key_error(problem, failure)

    async def opencode_key_check(
        self, body: NexusOpenCodeKeyArgs, app_handle: "AppHandle"
    ) -> NexusOpenCodeKeyCheckResult:
        failure = "Lens could not check the key. Try again."
        reply = await self._opencode_key_request(
            "POST", f"{_OPENCODE_KEYS_PATH}/check", body, failure,
            payload={"providerId": body.provider_id, "apiKey": body.api_key.get_secret_value()},
        )
        try:
            result = NexusOpenCodeKeyCheckResult.model_validate(reply)
        except ValueError:
            result = None
        if result is None or result.provider_id != body.provider_id:
            raise PluginCommandError(failure, kind="upstream")
        return result

    async def opencode_key_save(
        self, body: NexusOpenCodeKeyArgs, app_handle: "AppHandle"
    ) -> NexusOpenCodeKeySaveResult:
        """Nexus asks the maker first and keeps only a key that works."""
        failure = "Lens could not confirm that the key was saved."
        reply = await self._opencode_key_request(
            "PUT", f"{_OPENCODE_KEYS_PATH}/{body.provider_id}", body, failure,
            payload={"apiKey": body.api_key.get_secret_value()}, accept_status=(422,),
        )
        try:
            check = NexusOpenCodeKeyCheckResult.model_validate(reply["check"])
            result = NexusOpenCodeKeySaveResult(saved=reply["saved"], verdict=check.verdict)
        except (KeyError, TypeError, ValueError):
            check = result = None
        if check is None or check.provider_id != body.provider_id or result.saved != (result.verdict == "works"):
            raise PluginCommandError(failure, kind="upstream")
        return result

    async def opencode_key_remove(
        self, body: NexusOpenCodeKeyRemoveArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Removes one key. Without `includeOAuth` Nexus refuses to end a sign-in."""
        failure = "Lens could not confirm that the key was removed."
        reply = await self._opencode_key_request(
            "DELETE", f"{_OPENCODE_KEYS_PATH}/{body.provider_id}", body, failure,
            params={"credentialId": body.credential_id},
        )
        if not isinstance(reply, dict) or reply.get("removed") is not True:
            raise PluginCommandError(failure, kind="upstream")
        return NexusOkResult(ok=True)

    async def _installation_source(
        self, body: NexusHarnessInstallationsArgs
    ) -> tuple[tuple[str, NexusAuth | None], Callable[[], None]]:
        if (
            self._local_installer
            and getattr(self, "_local_bridge_mode", False)
            and not self._is_remote_gateway_override()
            and body.expected_gateway_url.rstrip("/") == _LOCAL_BRIDGE
        ):
            def bridge_guard() -> None:
                if (
                    not getattr(self, "_local_bridge_mode", False)
                    or self._is_remote_gateway_override()
                    or self._login_in_progress
                    or body.expected_source_generation != self._session_source_generation
                ):
                    raise PluginCommandError("This action requires the current local operator.", kind="user")

            bridge_guard()
            return (_LOCAL_BRIDGE, None), bridge_guard
        _, url, auth = await self._captured_source(
            body.expected_gateway_url,
            expected_source_generation=body.expected_source_generation,
            mismatch="The Gateway changed. Check the selected computer.",
        )
        _assert_loopback(url)

        def guard() -> None:
            if (
                self._login_in_progress
                or body.expected_source_generation != self._session_source_generation
                or not self._is_local_operator_control_authorized(url, auth=auth)
            ):
                raise PluginCommandError("This action requires the current local operator.", kind="user")

        guard()
        return (url, auth), guard

    async def harness_installations(
        self, body: NexusHarnessInstallationsArgs, app_handle: "AppHandle"
    ) -> NexusHarnessInstallationsResult | None:
        scope, guard = await self._installation_source(body)
        if self._local_installer:
            return self._local_installer.inventory((scope[0], body.expected_source_generation))
        path = "/api/v1/harnesses/installations"
        try:
            payload = await self._get(
                path, captured_scope=scope, expected_source_generation=body.expected_source_generation,
            )
        except PluginCommandError as error:
            if getattr(error, "status_code", None) != 404 or getattr(error, "gateway_path", None) != path:
                # The Gateway error body may contain a sign-in URL or device code.
                raise PluginCommandError("Could not read program installations.", kind="upstream") from None
            await self._check_captured_source(*scope)
            guard()
            return None
        except ValueError:
            raise PluginCommandError("Invalid installation status.", kind="upstream") from None
        await self._check_captured_source(*scope)
        guard()
        try:
            return NexusHarnessInstallationsResult.model_validate(payload)
        except ValueError:
            raise PluginCommandError("Invalid installation status.", kind="upstream") from None

    async def harness_install_action(
        self, body: NexusHarnessInstallActionArgs, app_handle: "AppHandle"
    ) -> NexusHarnessInstallJob:
        scope, guard = await self._installation_source(body)
        if self._local_installer:
            if scope[1] is not None:
                await self._check_captured_source(*scope)
            guard()
            try:
                return await self._local_installer.action(body, (scope[0], body.expected_source_generation))
            except ValueError:
                raise PluginCommandError("Could not confirm the installation step.", kind="user") from None
        path = f"/api/v1/harnesses/installations/{body.kind}/{body.action}"
        payload = body.model_dump(include={"job_id", "code"}, exclude_none=True)
        try:
            reply = await self._post_json(path, payload, captured_scope=scope, dispatch_guard=guard)
        except (PluginCommandError, ValueError):
            # Never surface an echoed code, and never replay a mutation with a lost answer.
            raise PluginCommandError("Could not confirm the installation step.", kind="upstream") from None
        await self._check_captured_source(*scope)
        guard()
        try:
            job = NexusHarnessInstallJob.model_validate(reply)
        except ValueError:
            raise PluginCommandError("Invalid installation result.", kind="upstream") from None
        if job.kind != body.kind or (body.job_id is not None and job.job_id != body.job_id):
            raise PluginCommandError("The installation job changed.", kind="upstream")
        return job

    async def members(
        self, body: NexusMembersArgs, app_handle: "AppHandle"
    ) -> NexusMembersResult:
        expected_gw = getattr(body, "expected_gateway_url", None)
        if self._sdk_roster(app_handle, expected_gw):
            if getattr(body, "expected_viewer", None) is not None:
                if mobile_caller.get():
                    raise PluginCommandError("A Gateway viewer cannot select a local chat", kind="user")
                async with self._roster_source(body):
                    return await self._local_members(app_handle)
            return await self._local_members(app_handle)
        async with self._roster_source(body) as (client, captured):
            scope_key = self._roster_cache_scope_key(
                captured, fallback_url=getattr(client, "configured_gateway", None)
            )
            scope_url = scope_key[0]
            ttl_s = float(getattr(self, "_members_cache_ttl_s", 15.0))
            cache_lock = self._get_roster_cache_lock()
            cached_hit: NexusMembersResult | None = None
            existing: asyncio.Task[NexusMembersResult] | None = None
            with cache_lock:
                push_live = bool(scope_url) and self._fleet_push_live_for(scope_url)
                members_cache = getattr(self, "_members_cache", None)
                if push_live and isinstance(members_cache, OrderedDict) and ttl_s > 0.0:
                    cached = members_cache.get(scope_key)
                    if cached is not None:
                        cached_at, cached_result = cached
                        if (time.monotonic() - cached_at) < ttl_s:
                            members_cache.move_to_end(scope_key)
                            cached_hit = cached_result
                        else:
                            members_cache.pop(scope_key, None)
                if cached_hit is None:
                    inflight = getattr(self, "_members_inflight", None)
                    if not isinstance(inflight, dict):
                        inflight = self._members_inflight = {}
                    cand = inflight.get(scope_key) if scope_url else None
                    if cand is not None and not cand.done():
                        existing = cand
                    else:
                        start_gen = int(getattr(self, "_members_cache_gen", 0))
            if cached_hit is not None:
                return cached_hit.model_copy(deep=True)
            if existing is not None:
                result = await asyncio.shield(existing)
                return result.model_copy(deep=True)

            async def _fetch_members() -> NexusMembersResult:
                cache_stats = {"hits": 0, "misses": 0}
                portable = await client.members.list()
                members = [
                    NexusMember.model_validate(row)
                    for row in portable.model_dump(by_alias=True)["members"]
                ]
                await asyncio.gather(
                    *(
                        self._enrich_member_affordances(member, captured, stats=cache_stats)
                        for member in members
                    )
                )
                if captured:
                    # Enrichment can outlive the list request's own transport check.
                    await self._check_captured_source(*captured)
                if cache_stats["hits"] or cache_stats["misses"]:
                    try:
                        from lens.trace_context import emit_lens_nexus_event

                        emit_lens_nexus_event(
                            component="lens.nexus.backend",
                            event="nexus.members.affordance_cache",
                            level="debug",
                            outcome="ok",
                            summary=f"members affordance enrichment hits={cache_stats['hits']} misses={cache_stats['misses']}",
                            data={
                                "member_count": len(members),
                                "cache_hits": cache_stats["hits"],
                                "cache_misses": cache_stats["misses"],
                            },
                        )
                    except Exception:
                        pass
                for member in members:
                    # NEVER fabricate an agent id from the session id: a durable a_*
                    # id keeps the FIRST session's suffix, so a_<currentSession> is
                    # wrong for any re-registered agent — the daemon hard-rejects
                    # prompts carrying it ("agent id does not exist"; bit the operator during use
                    # "hello moderator"). The gateway now returns the real
                    # sessions.agent_id; when it's absent, leave it absent.
                    # Nameless (staged) agents arrive as name:"" — surface the REAL
                    # a_* handle as the name so rows render and clicks resolve
                    # (gateway prompt + daemon AgentRef both address a_*).
                    if not member.name and member.agent_id:
                        member.name = member.agent_id
                    if member.agent is None:
                        member.agent = (
                            "human" if _member_has_nature(member, "human") else "other"
                        )
                return NexusMembersResult(members=members)

            if scope_url:
                task = asyncio.create_task(_fetch_members())
                with cache_lock:
                    inflight = getattr(self, "_members_inflight", None)
                    if isinstance(inflight, dict):
                        inflight[scope_key] = task
                try:
                    result = await asyncio.shield(task)
                finally:
                    with cache_lock:
                        inflight = getattr(self, "_members_inflight", None)
                        if isinstance(inflight, dict) and inflight.get(scope_key) is task:
                            inflight.pop(scope_key, None)
            else:
                result = await _fetch_members()

            if scope_url and ttl_s > 0.0:
                snapshot = result.model_copy(deep=True)
                with cache_lock:
                    members_cache = getattr(self, "_members_cache", None)
                    if (
                        isinstance(members_cache, OrderedDict)
                        and self._fleet_push_live_for(scope_url)
                        and int(getattr(self, "_members_cache_gen", 0)) == start_gen
                    ):
                        members_cache[scope_key] = (time.monotonic(), snapshot)
                        members_cache.move_to_end(scope_key)
                        while len(members_cache) > 16:
                            members_cache.popitem(last=False)
        try:
            if captured:
                self._ensure_fleet_reader(captured[0], app_handle, auth=captured[1])
            else:
                url, _source = await self._resolve_gateway()
                _assert_loopback(url)
                self._ensure_fleet_reader(url, app_handle)
        except Exception:  # push is best effort after roster verification
            logger.exception("fleet status reader start failed")
        return result

    async def channel_roster(
        self, body: NexusChannelRosterArgs, app_handle: "AppHandle"
    ) -> NexusMembersResult:
        """One Gateway's roster, read only from that Gateway: the client
        captured for `expectedGatewayUrl` serves the request (compared once
        against the resolved client, every request checked against that
        Gateway and auth, the result discarded if the source moved during the
        read). Nothing is subscribed and nothing is re-resolved ambiently;
        the rows are the Gateway's own, with no Lens affordances joined and
        no defaults filled in. Lens uses it to prove that a channel sender is
        an agent on the same Gateway the channel was read from. The ordinary
        `members` route is unchanged."""
        client, _gateway, _auth = await self._captured_source(
            body.expected_gateway_url,
            mismatch="roster gateway no longer matches the captured gateway",
        )
        if self._sdk_roster(app_handle, body.expected_gateway_url):
            if not _same_nexus(body.expected_gateway_url, _LOCAL_BRIDGE):
                raise PluginCommandError("Cannot verify local roster source", kind="unavailable")
            return await self._local_members(app_handle)
        page = await client.members.list()
        return NexusMembersResult.model_validate(page.model_dump(by_alias=True))

    def _roster_cache_scope_key(
        self, captured=None, *, fallback_url: str | None = None
    ) -> tuple[str, str]:
        gen = str(getattr(self, "_session_source_generation", ""))
        if captured is not None:
            raw_url, auth = captured
            url = str(raw_url or "").rstrip("/")
            bearer = getattr(auth, "bearer", None) or ""
            cookie = getattr(auth, "human_cookie", None) or ""
            digest = hashlib.sha256(f"{bearer}\0{cookie}".encode("utf-8")).hexdigest()[:12] if (bearer or cookie) else "anon"
            return (url, f"{gen}:{digest}")
        scope = getattr(self, "_portable_scope", None)
        if isinstance(scope, tuple) and len(scope) >= 3 and scope[0]:
            url = str(scope[0]).rstrip("/")
            bearer = str(scope[1] or "")
            cookie = str(scope[2] or "")
            digest = hashlib.sha256(f"{bearer}\0{cookie}".encode("utf-8")).hexdigest()[:12] if (bearer or cookie) else "anon"
            return (url, f"{gen}:{digest}")
        url = str(fallback_url or "").rstrip("/")
        return (url, f"{gen}:anon")

    def _fleet_push_live_for(self, url: str) -> bool:
        fleet = getattr(self, "_fleet", None)
        if fleet is None:
            return False
        if str(getattr(fleet, "base_url", "") or "").rstrip("/") != url.rstrip("/"):
            return False
        if getattr(fleet, "push_unsupported", False):
            return False
        if getattr(self, "_fleet_reader_source_generation", None) != self._session_source_generation:
            return False
        return bool(
            getattr(fleet, "live", False)
            and getattr(fleet, "member_events_live", False)
        )

    def _get_roster_cache_lock(self) -> threading.Lock:
        lock = getattr(self, "_roster_cache_lock", None)
        if lock is None:
            lock = threading.Lock()
            self._roster_cache_lock = lock
        return lock

    def _invalidate_roster_cache(
        self,
        *,
        gateway: str | None = None,
        members: bool = True,
        runtimes: bool = True,
        reason: str = "",
    ) -> None:
        norm_gw = gateway.rstrip("/") if isinstance(gateway, str) and gateway else None
        with self._get_roster_cache_lock():
            if members:
                self._members_cache_gen = int(getattr(self, "_members_cache_gen", 0)) + 1
                for store_name in ("_members_cache", "_members_inflight"):
                    store = getattr(self, store_name, None)
                    if isinstance(store, dict):
                        for key in list(store.keys()):
                            if norm_gw is not None and key[0] and key[0] != norm_gw:
                                continue
                            store.pop(key, None)
            if runtimes:
                self._runtimes_cache_gen = int(getattr(self, "_runtimes_cache_gen", 0)) + 1
                for store_name in ("_runtimes_cache", "_runtimes_inflight"):
                    store = getattr(self, store_name, None)
                    if isinstance(store, dict):
                        for key in list(store.keys()):
                            if norm_gw is not None and key[0] and key[0] != norm_gw:
                                continue
                            store.pop(key, None)

    def _affordance_cache_key(self, agent_ref: str, captured=None) -> tuple[str, str, str]:
        url, scope = self._roster_cache_scope_key(captured)
        return (url, scope, agent_ref)

    def _affordance_gen_for(self, agent_ref: str) -> tuple[int, int]:
        global_gen = int(getattr(self, "_affordance_global_gen", 0))
        ref_gens = getattr(self, "_affordance_ref_gen", None)
        ref_gen = int(ref_gens.get(agent_ref, 0)) if isinstance(ref_gens, dict) else 0
        return (global_gen, ref_gen)

    def _invalidate_hub_providers_cache(self, *, reason: str = "") -> None:
        self._hub_providers_gen = int(getattr(self, "_hub_providers_gen", 0)) + 1
        hub_cache = getattr(self, "_hub_providers_cache", None)
        hub_inflight = getattr(self, "_hub_providers_inflight", None)
        if isinstance(hub_cache, OrderedDict):
            hub_cache.clear()
        if isinstance(hub_inflight, dict):
            hub_inflight.clear()

    def _invalidate_affordance_cache(
        self,
        *,
        gateway: str | None = None,
        agent_ref: str | None = None,
        reason: str = "",
    ) -> int:
        # Always advance generation and detach matching in-flight reads so a
        # pending fetch across a mutation cannot repopulate stale metadata.
        if agent_ref is None:
            self._affordance_global_gen = int(getattr(self, "_affordance_global_gen", 0)) + 1
        else:
            ref_gens = getattr(self, "_affordance_ref_gen", None)
            if not isinstance(ref_gens, dict):
                ref_gens = self._affordance_ref_gen = {}
            ref_gens[agent_ref] = int(ref_gens.get(agent_ref, 0)) + 1
            if len(ref_gens) > 2048:
                # Compact bounded per-ref map by rolling into the global generation.
                self._affordance_global_gen = int(getattr(self, "_affordance_global_gen", 0)) + 1
                ref_gens.clear()

        cache = getattr(self, "_affordance_cache", None)
        inflight = getattr(self, "_affordance_inflight", None)
        norm_gw = gateway.rstrip("/") if isinstance(gateway, str) and gateway else None
        removed = 0
        if isinstance(cache, OrderedDict):
            for key in list(cache.keys()):
                k_gw, _k_scope, k_ref = key
                if norm_gw is not None and k_gw and k_gw != norm_gw:
                    continue
                if agent_ref is not None and k_ref != agent_ref:
                    continue
                cache.pop(key, None)
                removed += 1
        detached = 0
        if isinstance(inflight, dict):
            for key in list(inflight.keys()):
                k_gw, _k_scope, k_ref = key
                if norm_gw is not None and k_gw and k_gw != norm_gw:
                    continue
                if agent_ref is not None and k_ref != agent_ref:
                    continue
                inflight.pop(key, None)
                detached += 1
        if removed or detached:
            self._invalidate_roster_cache(
                gateway=gateway,
                members=True,
                runtimes=False,
                reason=reason or "affordance_invalidated",
            )
            try:
                from lens.trace_context import emit_lens_nexus_event

                emit_lens_nexus_event(
                    component="lens.nexus.backend",
                    event="nexus.members.affordance_cache_invalidated",
                    level="debug",
                    outcome="ok",
                    summary=f"Invalidated {removed} cached agent affordances ({reason or 'mutation'})",
                    data={
                        "removed": removed,
                        "detached_inflight": detached,
                        "reason": reason,
                        "agent_ref": agent_ref,
                    },
                )
            except Exception:
                pass
        return removed

    async def _fetch_lens_agent_affordances_uncached(
        self, agent_ref: str, captured=None
    ) -> dict[str, Any]:
        if (
            captured is None
            and getattr(self, "_local_bridge_mode", False)
            and not self._is_remote_gateway_override()
        ):
            payload = await _daemon_ipc.query_agent_metadata(agent_ref)
        else:
            payload = await self._get(
                f"/api/v1/agents/{quote(agent_ref, safe='')}/metadata",
                **({"captured_scope": captured} if captured else {}),
            )
        metadata = payload.get("metadata", {}) if isinstance(payload, dict) else {}
        if not isinstance(metadata, dict):
            return {}
        out: dict[str, Any] = {}
        lens = metadata.get("lens")
        if isinstance(lens, dict):
            for key in ("project", "role"):
                value = lens.get(key)
                if isinstance(value, str) and value.strip():
                    out[key] = value.strip()
        # Neutral role key shared with Gateway MCP ACL.
        top_role = metadata.get("role")
        if isinstance(top_role, str) and top_role.strip():
            out["jobRole"] = top_role.strip()
        # Optional static Nexus identity avatar metadata (D-118a).
        parsed_avatar = parse_agent_avatar_safe(metadata.get("avatar"))
        if parsed_avatar is not None:
            out["avatar"] = parsed_avatar
        return out

    async def _lens_agent_affordances(
        self,
        agent_ref: str,
        captured=None,
        *,
        bypass_cache: bool = False,
        stats: dict[str, int] | None = None,
    ) -> dict[str, Any]:
        cache = getattr(self, "_affordance_cache", None)
        inflight = getattr(self, "_affordance_inflight", None)
        ttl_s = float(getattr(self, "_affordance_cache_ttl_s", 300.0))
        max_entries = int(getattr(self, "_affordance_cache_max", 512))
        key = self._affordance_cache_key(agent_ref, captured)

        if not bypass_cache and isinstance(cache, OrderedDict) and ttl_s > 0:
            cached = cache.get(key)
            if cached is not None:
                cached_at, cached_val = cached
                if (time.monotonic() - cached_at) < ttl_s:
                    cache.move_to_end(key)
                    if stats is not None:
                        stats["hits"] += 1
                    return deepcopy(cached_val)
                cache.pop(key, None)

        if stats is not None:
            stats["misses"] += 1

        if not bypass_cache and isinstance(inflight, dict):
            existing = inflight.get(key)
            if existing is not None and not existing.done():
                return deepcopy(await existing)

        load_gen = self._affordance_gen_for(agent_ref)

        async def _load() -> dict[str, Any]:
            result = await self._fetch_lens_agent_affordances_uncached(agent_ref, captured)
            if isinstance(cache, OrderedDict) and ttl_s > 0:
                if self._affordance_gen_for(agent_ref) == load_gen:
                    cache[key] = (time.monotonic(), deepcopy(result))
                    cache.move_to_end(key)
                    while len(cache) > max_entries:
                        cache.popitem(last=False)
                else:
                    try:
                        from lens.trace_context import emit_lens_nexus_event

                        emit_lens_nexus_event(
                            component="lens.nexus.backend",
                            event="nexus.members.affordance_cache_stale_drop",
                            level="debug",
                            outcome="skip",
                            summary=f"Dropped stale in-flight affordance result for {agent_ref} after invalidation",
                            data={"agent_ref": agent_ref},
                        )
                    except Exception:
                        pass
            return result

        if isinstance(inflight, dict) and not bypass_cache:
            task = asyncio.create_task(_load())
            inflight[key] = task
            try:
                return deepcopy(await task)
            finally:
                if inflight.get(key) is task:
                    inflight.pop(key, None)
        return deepcopy(await _load())

    async def _patch_lens_agent_affordances(
        self, agent_ref: str, values: dict[str, str | None], captured=None
    ) -> None:
        lens_patch: dict[str, str | None] = {}
        for key, value in values.items():
            clean = value.strip() if isinstance(value, str) else ""
            lens_patch[key] = clean or None
        if not lens_patch:
            return
        if (
            captured is None
            and getattr(self, "_local_bridge_mode", False)
            and not self._is_remote_gateway_override()
        ):
            # Agent metadata.set applies RFC 7396 merge patch: send lens_patch directly
            # (including nulls for deletions) so sibling keys and concurrent edits survive.
            await _daemon_ipc.set_agent_metadata(agent_ref, {"lens": lens_patch})
            self._invalidate_affordance_cache(agent_ref=agent_ref, reason="patch_lens_affordances")
            return
        await self._patch_json(
            f"/api/v1/agents/{quote(agent_ref, safe='')}/metadata",
            {"metadata": {"lens": lens_patch}},
            **({"captured_scope": captured} if captured is not None else {}),
        )
        self._invalidate_affordance_cache(agent_ref=agent_ref, reason="patch_lens_affordances")

    async def _enrich_member_affordances(
        self,
        member: NexusMember,
        captured=None,
        *,
        stats: dict[str, int] | None = None,
    ) -> None:
        if member.remote:
            return
        if not _member_has_nature(member, "agent"):
            return
        agent_ref = member.agent_id or member.name
        if not agent_ref:
            return
        try:
            # Support test doubles that replace _lens_agent_affordances with a 2-arg AsyncMock.
            if stats is not None and getattr(self._lens_agent_affordances, "__func__", None) is NexusBackend._lens_agent_affordances:
                affordances = await self._lens_agent_affordances(agent_ref, captured, stats=stats)
            else:
                affordances = await self._lens_agent_affordances(agent_ref, captured)
        except Exception:  # noqa: BLE001 — labels never suppress the roster
            logger.exception("agent metadata read failed for %s", agent_ref)
            return
        member.project = affordances.get("project")
        member.role = affordances.get("role")
        member.job_role = affordances.get("jobRole")
        raw_avatar = affordances.get("avatar")
        member.avatar = (
            NexusAgentAvatar.model_validate(raw_avatar)
            if isinstance(raw_avatar, dict)
            else None
        )

    async def agent_show(
        self, body: NexusAgentArgs, app_handle: "AppHandle"
    ) -> NexusAgentShowResult:
        local_start_gen: str | None = None
        if (
            getattr(self, "_local_bridge_mode", False)
            and not self._is_remote_gateway_override()
        ):
            local_start_gen = self._ensure_local_bridge_read_source()
            try:
                raw_payload = await _daemon_ipc.query_agent_show(body.agent_id)
            except _daemon_ipc.DaemonIpcUnavailable as err:
                raise PluginCommandError(str(err), kind="unavailable") from None
            self._ensure_local_bridge_read_source(start_gen=local_start_gen)
            raw_agent = raw_payload.get("agent") if isinstance(raw_payload, dict) else None
            if not isinstance(raw_agent, dict):
                raise PluginCommandError("Local Nexus daemon returned an invalid agent payload", kind="upstream")
            raw_runtimes = raw_payload.get("runtimes")
            if raw_runtimes is not None and not isinstance(raw_runtimes, list):
                raise PluginCommandError("Local Nexus daemon returned an invalid runtimes payload", kind="upstream")
            payload = {
                "agent": raw_agent,
                "runtimes": raw_runtimes if isinstance(raw_runtimes, list) else [],
            }
        else:
            portable = await (await self._nexus()).agents.show(body.agent_id)
            payload = portable.model_dump(by_alias=True)
        is_remote = payload.get("agent", {}).get("remote") is True
        if is_remote:
            lens_metadata = {}
        else:
            try:
                if getattr(self._lens_agent_affordances, "__func__", None) is NexusBackend._lens_agent_affordances:
                    lens_metadata = await self._lens_agent_affordances(body.agent_id, bypass_cache=True)
                else:
                    lens_metadata = await self._lens_agent_affordances(body.agent_id)
            except _daemon_ipc.DaemonIpcUnavailable as err:
                if local_start_gen is not None:
                    raise PluginCommandError(str(err), kind="unavailable") from None
                raise
            if local_start_gen is not None:
                self._ensure_local_bridge_read_source(start_gen=local_start_gen)
        agent_payload = {
            **payload["agent"],
            "project": lens_metadata.get("project"),
            "role": lens_metadata.get("role"),
            "jobRole": lens_metadata.get("jobRole"),
            **(
                {"avatar": lens_metadata["avatar"]}
                if isinstance(lens_metadata.get("avatar"), dict)
                else {}
            ),
        }
        runtimes = payload["runtimes"]
        try:
            return NexusAgentShowResult(
                agent=NexusAgent.model_validate(agent_payload),
                runtimes=[NexusRuntime.model_validate(row) for row in runtimes],
            )
        except ValueError as error:
            if local_start_gen is not None:
                raise PluginCommandError("Local Nexus daemon returned an invalid agent payload", kind="upstream") from error
            raise

    async def agent_runtimes(
        self, body: NexusAgentRuntimesArgs, app_handle: "AppHandle"
    ) -> NexusRuntimesResult:
        expected_gw = (body.expected_gateway_url or "").strip()
        if self._uses_bridge(expected_gw):
            start_gen = self._ensure_local_bridge_read_source()
            try:
                payload = await _daemon_ipc.query_agent_runtimes(agent_id=body.agent_id)
            except _daemon_ipc.DaemonIpcUnavailable as err:
                raise PluginCommandError(str(err), kind="unavailable") from None
            self._ensure_local_bridge_read_source(start_gen=start_gen)
            raw_runtimes = payload.get("runtimes") if isinstance(payload, dict) else None
            if not isinstance(raw_runtimes, list):
                raise PluginCommandError("Invalid Nexus runtimes response", kind="upstream")
            try:
                return NexusRuntimesResult.model_validate({"runtimes": raw_runtimes})
            except ValueError as error:
                raise PluginCommandError("Invalid Nexus runtimes response", kind="upstream") from error
        if body.expected_gateway_url:
            client = await self._source_client(body.expected_gateway_url)
            agent = await client.agents.show(body.agent_id)
            return NexusRuntimesResult(runtimes=[
                NexusRuntime.model_validate(row.model_dump(by_alias=True)) for row in agent.runtimes
            ])
        # Legacy route takes a name hint.
        page = await (await self._nexus()).agents.runtimes(body.agent_id)
        return NexusRuntimesResult.model_validate(
            page.model_dump(by_alias=True)
        )

    async def agent_doctor(
        self, body: NexusAgentDoctorArgs, app_handle: "AppHandle"
    ) -> NexusAgentDoctorResult:
        """Read live `agent.doctor` state from the local Nexus daemon IPC."""
        gateway_url = body.expected_gateway_url
        if not gateway_url:
            try:
                gateway_url, _ = await self._resolve_gateway()
            except Exception:
                gateway_url = None
        if gateway_url and not is_local_gateway_url(gateway_url):
            return NexusAgentDoctorResult(available=False, reason="remote_gateway")
        selector = (
            (body.session_id or "").strip()
            or (body.agent_id or "").strip()
            or (body.name or "").strip()
            or None
        )
        try:
            payload = await _daemon_ipc.query_agents_doctor(
                name=selector,
                include_stopped=body.include_stopped,
            )
        except _daemon_ipc.DaemonIpcUnavailable:
            return NexusAgentDoctorResult(
                available=False, reason="daemon_ipc_unavailable"
            )
        raw_agents = payload.get("agents")
        entries: list[NexusAgentDoctorEntry] = []
        if isinstance(raw_agents, list):
            for item in raw_agents:
                if isinstance(item, dict):
                    entries.append(NexusAgentDoctorEntry.model_validate(item))
        matched: NexusAgentDoctorEntry | None = None
        wanted_session = (body.session_id or "").strip()
        wanted_agent = (body.agent_id or "").strip()
        if wanted_session:
            matched = next(
                (e for e in entries if e.session_id == wanted_session), None
            )
        elif wanted_agent:
            matched = next((e for e in entries if e.agent_id == wanted_agent), None)
        elif len(entries) == 1:
            matched = entries[0]
        checked_at = payload.get("checkedAtMs")
        checked_at_ms = (
            checked_at
            if isinstance(checked_at, int) and not isinstance(checked_at, bool)
            else None
        )
        overall_healthy = (
            matched.healthy
            if matched is not None
            else (
                payload.get("healthy")
                if isinstance(payload.get("healthy"), bool)
                else None
            )
        )
        return NexusAgentDoctorResult(
            available=True,
            checked_at_ms=checked_at_ms,
            healthy=overall_healthy,
            agent=matched,
            agents=entries,
        )

    async def _hook_source(self, body):
        self._host.require_capability("events:hook-requests")
        _, gateway, auth = await self._captured_source(body.gateway_url, mismatch="Hook request Gateway changed")
        if not auth.write_authenticated_for(gateway):
            raise PluginCommandError("Sign in to see this lane's requests", kind="user")
        return gateway, auth

    def _asks_ledger(self) -> AsksLedger | None:
        """B2: the asks table (and lens.nexus/asks), opened on first use.

        Serialized with a per-backend lock so off-loop callers (``asks_list``,
        ``hook_requests_watch``) never double-open the ledger.
        """
        ledger = getattr(self, "_asks", None)
        if ledger is not None:
            return ledger
        lock = getattr(self, "_asks_lock", None)
        if lock is None:
            lock = threading.Lock()
            self._asks_lock = lock
        with lock:
            ledger = getattr(self, "_asks", None)
            if ledger is not None:
                return ledger
            try:
                ledger = AsksLedger(
                    self._host.storage_dir / "asks.sqlite3",
                    getattr(self._host, "lanes", None),
                    host_data=self._host_data(),
                )
                ledger.prune()
            except Exception:
                logger.exception("asks ledger unavailable; hook requests still work without it")
                return None
            self._asks = ledger
            self._hook_watches.asks = ledger
            return ledger

    async def asks_list(self, body: AsksListArgs, app_handle: "AppHandle") -> AsksListResult:
        """First load or resume of the asks table (plan section 7).

        Runs synchronous SQLite initialization, pruning, and reads off the
        asyncio event loop via ``asyncio.to_thread``.
        """
        self._host.require_capability("events:hook-requests")

        def _load_and_list() -> dict[str, Any] | None:
            ledger = self._asks_ledger()
            if ledger is None:
                return None
            return ledger.list(body.after_seq)

        payload = await asyncio.to_thread(_load_and_list)
        if payload is None:
            return AsksListResult(head_seq=0, records=[], tombstones=[], full_reload=False)
        return AsksListResult.model_validate(payload)

    async def hook_requests_capacity(self, body: HookCapacity, app_handle: "AppHandle") -> NexusOkResult:
        """The renderer left lanes unwatched at the 64-watch cap: say so, never silently."""
        self._host.require_capability("events:hook-requests")
        capped = [lane.model_dump(by_alias=True, exclude_none=True) for lane in body.capped]
        if capped:
            logger.warning("hook requests: %d lane(s) not watched at the 64-watch cap on %s (watching %d)",
                           len(capped), body.gateway_url, body.watched)
        else:
            logger.info("hook requests: back under the 64-watch cap on %s (watching %d)", body.gateway_url, body.watched)
        lanes = getattr(self._host, "lanes", None)
        if lanes is not None:
            try:
                lanes.set_now("lens.nexus/link", "hook-watch.capacity", f"hook-watch|{body.gateway_url}",
                              {"gatewayUrl": body.gateway_url, "watched": body.watched,
                               "cappedCount": len(capped), "capped": capped})
            except Exception:
                logger.exception("could not set the hook-watch capacity on lens.nexus/link")
        return NexusOkResult()

    async def hook_requests_watch(self, body: HookWatch, app_handle: "AppHandle") -> NexusOkResult:
        gateway, auth = await self._hook_source(body)
        await asyncio.to_thread(self._asks_ledger)

        self._hook_watches.start(body, gateway, auth, lambda event: app_handle.emit("nexus:hook-requests", event))
        return NexusOkResult()

    async def hook_requests_unwatch(self, body: HookUnwatch, app_handle: "AppHandle") -> NexusOkResult:
        self._host.require_capability("events:hook-requests")
        self._hook_watches.stop(body.watch_id)
        return NexusOkResult()

    async def hook_requests_global(self, body: GlobalPermissionScope, app_handle: "AppHandle") -> GlobalPermissions:
        gateway, auth = await self._hook_source(body)
        seq = self._hook_watches.begin_permissions()
        client, url = await self._client()
        async with client:
            self._check_captured_http_auth(client, url, (gateway, auth))
            try:
                items = await read_permissions(client)
            except NexusProtocolError as error:
                raise PluginCommandError(str(error), kind="upstream") from None
        await self._check_captured_source(gateway, auth)
        return self._hook_watches.project_permissions(seq, gateway, auth, items)

    async def _hook_http(self, body: HookScope, *, reply: HookReply | None = None):
        gateway, auth = await self._hook_source(body)
        client, url = await self._client()
        claim = None
        try:
            async with client:
                self._check_captured_http_auth(client, url, (gateway, auth))
                if reply is not None:
                    self._require_portable_session_write_auth(gateway)
                    settled, claim = self._hook_watches.claim_reply(reply, gateway, auth)
                    if settled is not None:
                        return HookReplyReceipt.from_receipt(settled, first_winner=False)
                try:
                    if reply is not None:
                        if reply.watch_id.startswith("global."):
                            fresh = await read_permissions(client)
                            await self._check_captured_source(gateway, auth)
                            self._check_captured_http_auth(client, url, (gateway, auth))
                            self._hook_watches.confirm_permission(reply, gateway, auth, fresh)
                        evidence = await send_hook_reply(client, reply)
                        result = HookReplyReceipt.from_receipt(
                            evidence.receipt,
                            first_winner=evidence.first_winner,
                        )
                    else:
                        result = await read_hook_response(client, body, None)
                except NexusProtocolError as error:
                    raise PluginCommandError(str(error), kind="upstream") from None
            await self._check_captured_source(gateway, auth)
            if reply is not None and isinstance(result, HookReceipt) and (
                reply.watch_id.startswith("global.") or result.state == "delivery_unknown"
            ):
                self._hook_watches.record_receipt(reply, gateway, auth, result)
            return result
        finally:
            self._hook_watches.release_reply(claim)

    async def agent_auto_approve_get(self, body: HookScope, app_handle: "AppHandle") -> AgentAutoApproveState:
        if app_handle is not None:
            self._auto_approve_app = app_handle
        return await self._agent_auto_approve(body)

    async def agent_auto_approve_set(self, body: AgentAutoApproveToggle, app_handle: "AppHandle") -> AgentAutoApproveState:
        return await self._agent_auto_approve(body)

    def _auto_approve_uses_local_daemon(self, gateway_url: str | None) -> bool:
        """True when auto-approve targets this computer's local Nexus daemon IPC."""
        raw = (gateway_url or "").strip()
        remote_override = self._is_remote_gateway_override()
        try:
            configured = (self._configured_gateway() or "").strip()
        except Exception:
            configured = ""
        configured_remote = bool(configured) and not is_local_gateway_url(configured)
        if remote_override or configured_remote:
            if not raw or raw == "bridge://local" or is_local_gateway_url(raw):
                raise PluginCommandError("Hook request Gateway changed", kind="user")
            return False
        if raw == "bridge://local":
            return True
        if (
            raw
            and configured
            and configured != "bridge://local"
            and not _same_nexus(raw, configured)
        ):
            raise PluginCommandError("Hook request Gateway changed", kind="user")
        if getattr(self, "_local_bridge_mode", False) and (not raw or is_local_gateway_url(raw)):
            return True
        return False

    async def _agent_auto_approve(self, body: HookScope) -> AgentAutoApproveState:
        # This endpoint is local to the chosen Nexus authority; never mutate a local
        # namesake when the selected lane belongs to a different node.
        if body.node is not None or body.agent_id in (".", "..") or "/" in body.agent_id:
            raise PluginCommandError("Auto-approve needs a local agent", kind="user")
        self._host.require_capability("events:hook-requests")
        revision = self._hook_watches.auto_approve_revision()
        write = isinstance(body, AgentAutoApproveToggle)

        def check_revision():
            if revision != self._hook_watches.auto_approve_revision() or (write and body.revision != revision):
                raise PluginCommandError("Auto-approve authority changed", kind="user")

        check_revision()
        if self._auto_approve_uses_local_daemon(body.gateway_url):
            try:
                if write:
                    enabled = await _daemon_ipc.set_agent_auto_approve(body.agent_id, body.enabled)
                else:
                    enabled = await _daemon_ipc.query_agent_auto_approve(body.agent_id)
            except _daemon_ipc.DaemonIpcUnavailable:
                raise PluginCommandError("Local Nexus daemon auto-approve policy unavailable", kind="upstream") from None
            if not self._auto_approve_uses_local_daemon(body.gateway_url):
                raise PluginCommandError("Hook request Gateway changed", kind="user")
            check_revision()
            return AgentAutoApproveState(enabled=enabled, revision=revision)

        gateway, auth = await self._hook_source(body)
        path = f"/api/v1/agents/{quote(body.agent_id, safe='')}/permissions/auto-approve"
        check_revision()
        client, url = await self._client()
        try:
            async with client:
                await self._check_captured_source(gateway, auth)
                self._check_captured_http_auth(client, url, (gateway, auth))
                check_revision()
                if write:
                    self._require_portable_session_write_auth(gateway)
                    response = await client.put(path, json={"enabled": body.enabled}, follow_redirects=False)
                else:
                    response = await client.get(path, follow_redirects=False)
            await self._check_captured_source(gateway, auth)
            check_revision()
            if response.status_code == 403:
                raise permission_denied()
            if response.status_code != 200 or len(response.content) > 65536:
                raise ValueError
            result = response.json()
            enabled = gateway_auto_approve_enabled(result)
            if (enabled is None or result.get("ok", True) is not True
                    or result.get("agentId", body.agent_id) != body.agent_id):
                raise ValueError
        except (httpx.HTTPError, ValueError, RecursionError):
            raise PluginCommandError("Gateway auto-approve policy unavailable", kind="upstream") from None
        return AgentAutoApproveState(enabled=enabled, revision=revision)

    async def hook_requests_snapshot(self, body: HookScope, app_handle: "AppHandle") -> HookSnapshot:
        return await self._hook_http(body)

    async def hook_request_reply(self, body: HookReply, app_handle: "AppHandle") -> HookReplyReceipt:
        return await self._hook_http(body, reply=body)

    async def hook_request_try_rule(self, body: HookRuleRequest, app_handle: "AppHandle") -> RuleResult:
        return await apply_offer(self, body, always=False)

    async def hook_request_always_allow(self, body: HookRuleRequest, app_handle: "AppHandle") -> RuleResult:
        return await apply_offer(self, body, always=True)

    async def approval_rules_list(self, body: RuleGateway, app_handle: "AppHandle") -> RuleList:
        store, viewer = await management_scope(self, body)
        if store is None:
            return RuleList(available=False, rules=[], receipts=[])
        return RuleList(available=True, rules=store.list_rules(viewer), receipts=store.list_receipts(viewer))

    async def approval_rule_set_enabled(self, body: RuleToggle, app_handle: "AppHandle") -> NexusOkResult:
        store, viewer = await management_scope(self, body)
        if store is None or not store.set_enabled(viewer, body.rule_id, body.enabled):
            raise PluginCommandError("Approval rule unavailable for this operator", kind="user")
        return NexusOkResult()

    async def approval_rule_delete(self, body: RuleId, app_handle: "AppHandle") -> NexusOkResult:
        store, viewer = await management_scope(self, body)
        if store is None or not store.delete(viewer, body.rule_id):
            raise PluginCommandError("Approval rule unavailable for this operator", kind="user")
        return NexusOkResult()

    async def runtime_watch(self, body: RuntimeWatchArgs, app_handle: "AppHandle") -> NexusOkResult:
        self._host.require_capability("events:runtime-snapshot")
        client = await self._nexus()
        gateway = client.configured_gateway
        if not gateway or not _same_nexus(body.gateway_url, gateway):
            raise PluginCommandError("runtime watch Gateway no longer matches captured Gateway", kind="user")
        def emit_runtime_event(event: dict[str, Any]) -> None:
            frame = event.get("frame") if isinstance(event, dict) and event.get("kind") == "frame" else None
            if isinstance(frame, dict) and frame.get("t") == "runtime.snapshot":
                runtimes = frame.get("runtimes")
                lookup = getattr(getattr(self, "_observers", None), "lookup", None)
                if isinstance(runtimes, list) and callable(lookup):
                    for row in runtimes:
                        if not isinstance(row, dict):
                            continue
                        row_agent = row.get("agentId") or body.agent_id
                        row_session = row.get("runtimeId")
                        if not isinstance(row_agent, str) or not isinstance(row_session, str) or not row_session:
                            continue
                        stopped = (
                            row.get("active") is False
                            or row.get("stoppedAt") is not None
                            or row.get("presence") in ("offline", "stopped")
                        )
                        if not stopped:
                            continue
                        row_node = row.get("node") if isinstance(row.get("node"), str) and row.get("node").strip() else None
                        reader = lookup(gateway, row_agent, row_session, row_node) if row_node else lookup(gateway, row_agent, row_session)
                        revoke = getattr(reader, "revoke_native_queue", None)
                        if callable(revoke):
                            revoke(row_session)
            app_handle.emit(RUNTIME_EVENT, event)
        self._runtime_watches.start(body.watch_id, gateway, body.agent_id, client.auth, emit_runtime_event)
        return NexusOkResult()

    async def runtime_unwatch(self, body: RuntimeUnwatchArgs, app_handle: "AppHandle") -> NexusOkResult:
        self._host.require_capability("events:runtime-snapshot")
        self._runtime_watches.stop(body.watch_id)
        return NexusOkResult()

    async def _gateway_supports_return_when_starting(
        self,
        *,
        captured_scope: tuple[str, NexusAuth] | None = None,
    ) -> bool:
        try:
            capabilities = await self._get(
                "/api/v1/capabilities",
                **(
                    {"captured_scope": captured_scope}
                    if captured_scope is not None
                    else {}
                ),
            )
        except Exception:  # noqa: BLE001 — fail closed so older gateways never get HTTP 400
            return False
        if not isinstance(capabilities, dict):
            return False
        features = capabilities.get("features")
        return (
            isinstance(features, dict)
            and features.get("returnWhenStarting") is True
        )

    async def agent_launch(
        self, body: NexusAgentLaunchArgs, app_handle: "AppHandle"
    ) -> NexusAgentLaunchResult:
        # Nexus carries launch identity/runtime only. Lens-owned project and
        # display-role affordances are written through the opaque metadata
        # route after a successful launch.
        spawn_request: dict[str, object | None] = {
            "kind": body.kind,
            "name": body.name,
            "identityPolicy": self._identity_policy_for_name(body.name),
            "cwd": body.cwd,
            # Nexus refuses an empty text. Without a first message there is none.
            "initialPrompt": body.initial_prompt if (body.initial_prompt or "").strip() else None,
            "resume": None,
            "harnessArgs": [],
            "headless": body.headless,
            **({"node": body.node} if body.node else {}),
            **({"model": body.model} if body.model else {}),
            **({"effort": body.effort} if body.effort else {}),
            # Always the raw pty arm — NO per-harness backend shims. Headed
            # hermes currently errors here ("requires the tmux gateway
            # bridge"): that is a DAEMON bug (hermes was supposed to be
            # decoupled from tmux —, report filed); Lens
            # surfaces it loudly rather than papering over it.
            "backend": "pty",
        }
        validated_group_ids: list[str] | None = None
        store = self._agent_config_store()
        prelaunch_agent_id: str | None = None
        if body.agent_id and body.agent_id.strip():
            prelaunch_agent_id = body.agent_id.strip()
        elif body.name and body.name.strip() and store is not None:
            candidate_id = body.name.strip()
            snap = store.snapshot()
            if (
                f"agent:{candidate_id}" in snap.get("scopes", {})
                or candidate_id in snap.get("agentRoles", {})
                or candidate_id in snap.get("agentProjects", {})
                or candidate_id in snap.get("agentDefaultProject", {})
                or any(
                    candidate_id in members
                    for members in (snap.get("projectMembers") or {}).values()
                    if isinstance(members, dict)
                )
            ):
                prelaunch_agent_id = candidate_id
        # A first-chat label must never select a role's launch settings,
        # tools or grants, or write a durable role assignment.
        config_role = None if body.display_role_only else body.role
        canonical_launch_project = (
            (body.project_id or "").strip()
            or self._resolve_canonical_project_id(body.project)
        )
        resolved_launch_project = canonical_launch_project
        if not resolved_launch_project and prelaunch_agent_id and store is not None:
            snap = store.snapshot()
            resolved_launch_project = snap.get("agentDefaultProject", {}).get(
                prelaunch_agent_id
            ) or snap.get("agentProjects", {}).get(prelaunch_agent_id)
            if resolved_launch_project:
                resolved_launch_project = (
                    self._resolve_canonical_project_id(resolved_launch_project)
                    or resolved_launch_project
                )
        if not resolved_launch_project:
            resolved_launch_project = self._resolve_canonical_project_id(
                self._host.storage.get("project")
            )
        setup = body.setup.scope_patch() if body.setup is not None else {}
        try:
            if setup:
                store = self._require_agent_config_store()
            if body.group_ids:
                validated_group_ids = self._require_agent_config_store().validate_group_ids(
                    body.group_ids
                )
            launch_config = self.resolve_agent_launch_config(
                harness=body.kind,
                project=resolved_launch_project,
                role=config_role,
                group_ids=validated_group_ids,
                agent_id=prelaunch_agent_id,
                **({"agent_layer": setup} if setup else {}),
            )
        except ValueError as error:
            raise PluginCommandError(str(error), kind="user") from error
        if launch_config is not None:
            spawn_request["launchConfig"] = launch_config
        # A reviewed project launch stays on the same source through the
        # metadata write, even when the selected Gateway changes mid-flight.
        captured = None
        if body.expected_gateway_url:
            _, url, auth = await self._captured_source(
                body.expected_gateway_url,
                expected_source_generation=body.expected_source_generation,
                mismatch="The Gateway changed. Review the launch again.",
            )
            captured = (url, auth)
        if (
            body.return_when_starting is True
            and body.headless is True
            and await self._gateway_supports_return_when_starting(
                captured_scope=captured
            )
        ):
            spawn_request["returnWhenStarting"] = True
        payload = await self._launch_via_cli_parity_ingress(
            spawn_request, **({"captured_scope": captured} if captured else {})
        )
        session_id = payload.get("sessionId")
        if not session_id:
            raise PluginCommandError(
                "daemon launch response missing sessionId", kind="upstream"
            )
        # SpawnResponse carries only sessionId. A nameless launch is a staged
        # a_<session> identity (daemon "stage unnamed launches"); return that
        # addressable handle — the gateway prompt route and daemon AgentRef
        # both resolve a_* — never the bare session id.
        name = payload.get("name") or body.name or f"a_{session_id}"
        store = self._agent_config_store()
        minted_agent_id = payload.get("agentId") or f"a_{session_id}"
        if store is not None and isinstance(minted_agent_id, str) and minted_agent_id:
            if validated_group_ids:
                try:
                    store.assign_agent_groups(minted_agent_id, validated_group_ids)
                except (ValueError, AttributeError):
                    logger.exception(
                        "agent config group assignment failed for %s (launch OK)",
                        minted_agent_id,
                    )
            if setup:
                # A restart resolves the settings anew, so they have to be the agent's own.
                try:
                    store.set_scope(f"agent:{minted_agent_id}", **setup)
                except (ValueError, AttributeError):
                    logger.exception(
                        "the chosen agent settings were not kept for %s (launch OK)",
                        minted_agent_id,
                    )
            if canonical_launch_project:
                try:
                    store.set_project_member(
                        canonical_launch_project,
                        minted_agent_id,
                        role_id=config_role,
                        # Add new members normally, preserving an existing
                        # membership, default project and any stored role.
                        set_default_project=not body.display_role_only,
                        expected_member_present=False if body.display_role_only else None,
                    )
                except (ValueError, AttributeError):
                    logger.debug(
                        "agent config project member persistence skipped for %s (launch OK)",
                        minted_agent_id,
                    )
            elif config_role:
                try:
                    store.assign_agent_role(
                        minted_agent_id,
                        config_role,
                    )
                except (ValueError, AttributeError):
                    logger.debug(
                        "agent config role assignment skipped for %s (launch OK)",
                        minted_agent_id,
                    )
        lens_tags = {
            key: value
            for key, value in (("project", body.project), ("role", body.role))
            if value
        }
        if lens_tags:
            # Lens project AND role are METADATA (nexus has
            # no first-class projects; roles are also metadata). Daemon
            # Gateway metadata.set route: opaque JSON, authenticated and
            # attributed through the same selected Gateway as the launch.
            # Best-effort: a failed tag must not orphan a successful launch —
            # but it fails LOUD in the log, never silently.
            try:
                await self._patch_lens_agent_affordances(
                    name, lens_tags, **({"captured": captured} if captured else {})
                )
            except Exception:  # noqa: BLE001
                logger.exception(
                    "lens metadata tag failed for %s (launch OK)", name
                )
        returned_agent_id = (
            payload.get("agentId")
            if isinstance(payload.get("agentId"), str) and payload.get("agentId")
            else None
        )
        returned_state = (
            payload.get("state")
            if isinstance(payload.get("state"), str) and payload.get("state")
            else None
        )
        return NexusAgentLaunchResult(
            name=name,
            sessionId=session_id,
            agentId=returned_agent_id,
            state=returned_state,
        )

    async def runtimes(
        self, body: NexusRuntimesArgs, app_handle: "AppHandle"
    ) -> NexusRuntimesResult:
        """Active fleet runtime rows. With `expectedGatewayUrl`, only that Gateway's."""
        expected_gw = (getattr(body, "expected_gateway_url", None) or "").strip()
        if self._uses_bridge(expected_gw):
            start_gen = self._ensure_local_bridge_read_source(
                expected_viewer=getattr(body, "expected_viewer", None),
            )
            ended_for = getattr(body, "ended_for_agent", None)
            try:
                payload = await _daemon_ipc.query_agent_runtimes(
                    agent_id=ended_for if ended_for else None,
                    include_stopped=bool(ended_for),
                )
            except _daemon_ipc.DaemonIpcUnavailable as err:
                raise PluginCommandError(str(err), kind="unavailable") from None
            self._ensure_local_bridge_read_source(start_gen=start_gen)
            raw_runtimes = payload.get("runtimes") if isinstance(payload, dict) else None
            if not isinstance(raw_runtimes, list):
                raise PluginCommandError("Invalid Nexus runtimes response", kind="upstream")
            try:
                return NexusRuntimesResult.model_validate({"runtimes": raw_runtimes})
            except ValueError as error:
                raise PluginCommandError("Invalid Nexus runtimes response", kind="upstream") from error
        async with self._roster_source(body) as (client, captured):
            ended_for = getattr(body, "ended_for_agent", None)
            if ended_for:
                # One agent's history, read when asked. It never enters the fleet
                # cache: everything reading that expects running sessions only.
                page = await client.agents.runtimes(ended_for, include_stopped=True)
                return NexusRuntimesResult.model_validate(page.model_dump(by_alias=True))
            scope_key = self._roster_cache_scope_key(
                captured, fallback_url=getattr(client, "configured_gateway", None)
            )
            scope_url = scope_key[0]
            ttl_s = float(getattr(self, "_runtimes_cache_ttl_s", 15.0))
            cache_lock = self._get_roster_cache_lock()
            cached_hit: NexusRuntimesResult | None = None
            existing: asyncio.Task[NexusRuntimesResult] | None = None
            with cache_lock:
                push_live = bool(scope_url) and self._fleet_push_live_for(scope_url)
                runtimes_cache = getattr(self, "_runtimes_cache", None)
                if push_live and isinstance(runtimes_cache, OrderedDict) and ttl_s > 0.0:
                    cached = runtimes_cache.get(scope_key)
                    if cached is not None:
                        cached_at, cached_result = cached
                        if (time.monotonic() - cached_at) < ttl_s:
                            runtimes_cache.move_to_end(scope_key)
                            cached_hit = cached_result
                        else:
                            runtimes_cache.pop(scope_key, None)
                if cached_hit is None:
                    inflight = getattr(self, "_runtimes_inflight", None)
                    if not isinstance(inflight, dict):
                        inflight = self._runtimes_inflight = {}
                    cand = inflight.get(scope_key) if scope_url else None
                    if cand is not None and not cand.done():
                        existing = cand
                    else:
                        start_gen = int(getattr(self, "_runtimes_cache_gen", 0))
            if cached_hit is not None:
                return cached_hit.model_copy(deep=True)
            if existing is not None:
                result = await asyncio.shield(existing)
                return result.model_copy(deep=True)

            async def _fetch_runtimes() -> NexusRuntimesResult:
                page = await client.agents.runtimes()
                return NexusRuntimesResult.model_validate(
                    page.model_dump(by_alias=True)
                )

            if scope_url:
                task = asyncio.create_task(_fetch_runtimes())
                with cache_lock:
                    inflight = getattr(self, "_runtimes_inflight", None)
                    if isinstance(inflight, dict):
                        inflight[scope_key] = task
                try:
                    result = await asyncio.shield(task)
                finally:
                    with cache_lock:
                        inflight = getattr(self, "_runtimes_inflight", None)
                        if isinstance(inflight, dict) and inflight.get(scope_key) is task:
                            inflight.pop(scope_key, None)
            else:
                result = await _fetch_runtimes()

            if scope_url and ttl_s > 0.0:
                snapshot = result.model_copy(deep=True)
                with cache_lock:
                    runtimes_cache = getattr(self, "_runtimes_cache", None)
                    if (
                        isinstance(runtimes_cache, OrderedDict)
                        and self._fleet_push_live_for(scope_url)
                        and int(getattr(self, "_runtimes_cache_gen", 0)) == start_gen
                    ):
                        runtimes_cache[scope_key] = (time.monotonic(), snapshot)
                        runtimes_cache.move_to_end(scope_key)
                        while len(runtimes_cache) > 16:
                            runtimes_cache.popitem(last=False)
        return result

    async def read_message(
        self, body: NexusReadMessageArgs, app_handle: "AppHandle"
    ) -> NexusReadMessageResult | None:
        """Resolve one bus message by id — feeds the nexus tool-chip
        envelope (who sent it, via what lane, the full body).
        wire: nexus.read_message → GET /api/v1/messages/:id"""
        if (
            body.expected_source_generation is not None
            and body.expected_source_generation != self._session_source_generation
        ):
            raise PluginCommandError("Gateway source generation changed before read", kind="upstream")
        expected_gw = (body.expected_gateway_url or "").strip()
        if self._uses_bridge(expected_gw):
            raise PluginCommandError(
                "Local message reads use the Nexus SDK, not the Gateway",
                kind="user",
            )
        if body.expected_gateway_url:
            client, _gateway, _auth = await self._captured_source(
                body.expected_gateway_url,
                expected_source_generation=body.expected_source_generation,
            )
        else:
            client = await self._nexus()
            if body.expected_source_generation is not None and isinstance(client, Nexus):
                scope = getattr(self, "_portable_scope", None)
                if scope is not None and scope[0] == client.configured_gateway:
                    url, bearer, cookie, csrf = scope
                    auth = NexusAuth(bearer=bearer, human_cookie=cookie, csrf_token=csrf, gateway=url)
                    client = Nexus(
                        gateway=url,
                        auth=auth,
                        http_transport=_IntegrationTransport(
                            self,
                            url,
                            auth,
                            expected_source_generation=body.expected_source_generation,
                        ),
                    )
        if (
            body.expected_source_generation is not None
            and body.expected_source_generation != self._session_source_generation
        ):
            raise PluginCommandError("Gateway source generation changed before read", kind="upstream")
        try:
            message = await client.messages.read(body.id)
        except Exception as err:
            if getattr(err, "status_code", None) == 404:
                return None
            raise
        if (
            body.expected_source_generation is not None
            and body.expected_source_generation != self._session_source_generation
        ):
            raise PluginCommandError("Gateway source generation changed during read", kind="upstream")
        return NexusReadMessageResult.model_validate(
            message.model_dump(by_alias=True)
        )

    async def search(
        self, body: NexusSearchArgs, app_handle: "AppHandle"
    ) -> NexusSearchResult:
        if (
            getattr(self, "_local_bridge_mode", False)
            and not self._is_remote_gateway_override()
        ):
            raise PluginCommandError(
                "Local message search uses the Nexus SDK, not the Gateway",
                kind="user",
            )
        page = await (await self._nexus()).messages.search(
            body.query, limit=body.limit
        )
        return NexusSearchResult.model_validate(page.model_dump(by_alias=True))


    # -- writes (P2): the gateway network MCP + session prompt + identity ------
    def _require_csrf_for_cookie_writes(self, url: str) -> None:
        """Write precondition: a mutation may only leave this process with a
        credential MINTED BY the gateway at `url` — the scoped bearer, or
        the scoped nexus_human + nexus_csrf pair (double-submit). Anything
        else (foreign pair, unbound bearer, no auth at all) can only die or
        mis-attribute server-side — fail loud here with a typed error and
        ZERO requests instead (Maintainer, dm m_2df3aeb6). Reads may stay
        unauthenticated; writes may not."""
        if self._scoped_bearer(url):
            return
        cookie, csrf = self._scoped_pair(url)
        if cookie and csrf:
            return
        if cookie:
            raise PluginCommandError(
                "signed-in session is missing its CSRF token — complete the "
                "Nexus sign-in again to refresh the nexus_human + nexus_csrf "
                "pair.",
                kind="user",
            )
        if self._host.storage.get("humanCookie"):
            raise PluginCommandError(
                "Sign in to this gateway — the stored Nexus sign-in belongs "
                "to a different gateway. Complete the sign-in here, then "
                "try again.",
                kind="user",
            )
        raise PluginCommandError(self._no_credentials_words(), kind="user")

    def _no_credentials_words(self) -> str:
        """Why nothing can be sent. The local desktop needs no sign-in in Lens."""
        if self._has_explicit_credentials():
            return ("Sign in to use this gateway — no write credentials are stored "
                    "for it. Complete the Nexus sign-in, then try again.")
        reason = getattr(self, "_control_auth_reason", None)
        return "Lens is not connected to Nexus yet" + (f": {reason}" if reason else "")

    def _signed_in_human(self, gateway: str) -> bool:
        """True only for a person's own credential: a full session, or their device token.

        Any other configured bearer may belong to a program or an agent, so typed
        text sent with it still needs the operator's login proof."""
        cookie, csrf = self._scoped_pair(gateway)
        bearer = self._configured_bearer(gateway)
        return bool((cookie and csrf) or (bearer and bearer.startswith(HUMAN_DEVICE_TOKEN_PREFIX)))

    async def _typed_author(
        self, gateway: str, target: dict[str, Any], message: str, *, action: str = "human_send",
    ) -> TypedAuthor:
        """Prove who typed ``message`` before anything is recorded or sent."""
        generation = self._session_source_generation
        try:
            author = await program_authority.typed_author(
                gateway, target, message, signed_in=self._signed_in_human(gateway), action=action)
        except (OperatorKeyLocked, ProgramUnavailable) as error:
            raise PluginCommandError(str(error), kind="auth") from None
        await self._require_same_source(gateway, generation)
        return author

    async def _require_same_source(self, gateway: str, generation: str) -> None:
        current, _source = await self._resolve_gateway()
        if (current.rstrip("/") != gateway.rstrip("/")
                or generation != self._session_source_generation):
            raise PluginCommandError(
                "Gateway changed before dispatch; nothing was sent", kind="user")

    async def _notify_as_program(
        self, gateway: str, agent_id: str, message: str, *,
        source: str, idempotency_key: str, child: str | None = None,
    ) -> MessageSent:
        """Keep the notification source and idempotency key on either local auth mode."""
        generation = self._session_source_generation
        if self._is_proven_local_gateway(gateway):
            probe = await program_authority.probe_program_auth()
            if probe.mode == "operator_fallback":
                client, _, _ = await self._captured_source(
                    gateway, expected_source_generation=generation,
                )
                await self._require_same_source(gateway, generation)
                if (not self._is_proven_local_gateway(gateway) or getattr(self, "_login_in_progress", 0)
                        or not program_authority.current_local_operator(probe)):
                    raise PluginCommandError("Nexus changed before notification", kind="auth")
                self._require_csrf_for_cookie_writes(gateway)
                return await client.messages.notify_agent(
                    agent_id, message, source=source, idempotency_key=idempotency_key,
                )
            if probe.mode != "program":
                raise PluginCommandError(probe.user_message or probe.reason, kind="auth")
        path = "/api/v1/notifications"
        payload = {
            "target": {"kind": "agent", "agentId": agent_id}, "body": message,
            "source": source, "idempotencyKey": idempotency_key,
        }
        denied: str | None = None
        while True:
            try:
                token = await program_authority.program_token(gateway, child, denied=denied)
            except ProgramUnavailable as error:
                raise PluginCommandError(str(error), kind="auth") from None
            await self._require_same_source(gateway, generation)
            try:
                async with open_httpx_client(
                    url=gateway,
                    base_url=gateway,
                    timeout=_TIMEOUT_S,
                    trust_env=False,
                    follow_redirects=False,
                    client_cls=httpx.AsyncClient,
                ) as client:
                    response = await client.post(
                        path, json=payload, headers={PROGRAM_TOKEN_HEADER: token})
            except httpx.HTTPError as error:
                _invalidate_gateway_health(gateway)
                raise PluginCommandError(
                    f"nexus gateway unreachable at {gateway}: {error}", kind="upstream",
                ) from error
            if response.status_code == 401 and denied is None:
                denied = token
                continue
            break
        if response.status_code >= 400:
            raise _gateway_http_error(path, response)
        try:
            answer = response.json()
            if not str(answer["messageId"]).strip():
                raise ValueError("empty message id")
            return MessageSent.model_validate(answer)
        except (KeyError, TypeError, ValueError):
            raise NexusProtocolError(
                "the Gateway acknowledged the notification without a message id") from None

    @staticmethod
    def _check_captured_http_auth(client, url, captured_scope) -> None:
        if captured_scope is None:
            return
        gateway, auth = captured_scope
        expected = httpx.Headers(auth.headers_for(gateway))
        if url != gateway or any(client.headers.get(key) != expected.get(key)
                                 for key in ("authorization", "cookie", "x-nexus-csrf")):
            raise PluginCommandError("Gateway control HTTP scope changed before dispatch", kind="user")

    async def _post_json(
        self,
        path: str,
        payload: dict[str, Any],
        *,
        timeout_s: float | None = None,
        captured_scope: tuple[str, NexusAuth] | None = None,
        headers: dict[str, str] | None = None,
        expected_status: int | tuple[int, ...] | None = None,
        dispatch_guard: Callable[[], None] | None = None,
    ) -> Any:
        if path == "/api/v1/messages":
            await self._follow_login(now=True)
        client, url = await self._client()
        # A captured scope is checked first: a request that resolved to another
        # Gateway or credential is refused as a scope change, not as sign-in.
        self._check_captured_http_auth(client, url, captured_scope)
        if dispatch_guard is not None:
            dispatch_guard()
        self._require_csrf_for_cookie_writes(url)
        if path == "/api/v1/messages":
            author = await self._typed_author(url, payload["to"], payload["body"])
            headers = {**(headers or {}), **author.headers()}
        hooks = getattr(client, "event_hooks", None)
        request_hooks: list[Any] | None = None
        guard_hook: Any = None
        if (
            dispatch_guard is not None
            and isinstance(hooks, dict)
            and isinstance(hooks.get("request"), list)
        ):
            async def _guard_request(_request: httpx.Request) -> None:
                self._check_captured_http_auth(client, url, captured_scope)
                dispatch_guard()

            request_hooks = hooks["request"]
            guard_hook = _guard_request
            request_hooks.append(guard_hook)
        try:
            async with client:
                self._check_captured_http_auth(client, url, captured_scope)
                if dispatch_guard is not None:
                    dispatch_guard()
                timing = current_send.get() if path == "/api/v1/messages" else None
                if timing:
                    timing.emit("submit")
                req_headers = dict(headers) if headers else {}
                try:
                    from lens.trace_context import inject_trace_header

                    req_headers = inject_trace_header(req_headers)
                except Exception:
                    pass
                response = await client.post(
                    path,
                    json=payload,
                    **({"headers": req_headers} if req_headers else {}),
                    **({"timeout": timeout_s} if timeout_s is not None else {}),
                )
        except httpx.HTTPError as err:
            _invalidate_gateway_health(url)  # contract §2: failure invalidates
            raise PluginCommandError(
                f"nexus gateway unreachable at {url}: {err}", kind="upstream"
            ) from err
        finally:
            if request_hooks is not None and guard_hook in request_hooks:
                request_hooks.remove(guard_hook)
        if response.status_code >= 400:
            raise _gateway_http_error(path, response)
        if expected_status is not None:
            allowed = (
                (expected_status,)
                if isinstance(expected_status, int)
                else expected_status
            )
            if response.status_code not in allowed:
                raise PluginCommandError(
                    f"nexus gateway returned unexpected status {response.status_code} on {path}",
                    kind="upstream",
                )
        answer = response.json() if response.content else {}
        if timing and isinstance(answer, dict):
            timing.receipt(answer.get("messageId"))
        return answer

    async def _patch_json(self, path: str, payload: dict[str, Any], *, captured_scope=None) -> Any:
        client, url = await self._client()
        # A captured scope is checked first: a request that resolved to another
        # Gateway or credential is refused as a scope change, not as sign-in.
        self._check_captured_http_auth(client, url, captured_scope)
        self._require_csrf_for_cookie_writes(url)
        try:
            async with client:
                self._check_captured_http_auth(client, url, captured_scope)
                req_headers: dict[str, str] = {}
                try:
                    from lens.trace_context import inject_trace_header

                    req_headers = inject_trace_header({})
                except Exception:
                    pass
                response = await client.patch(
                    path,
                    json=payload,
                    **({"headers": req_headers} if req_headers else {}),
                )
        except httpx.HTTPError as err:
            _invalidate_gateway_health(url)  # contract §2: failure invalidates
            raise PluginCommandError(
                f"nexus gateway unreachable at {url}: {err}", kind="upstream"
            ) from err
        if response.status_code >= 400:
            raise _gateway_http_error(path, response)
        return response.json() if response.content else {}

    async def _put_json(
        self,
        path: str,
        payload: dict[str, Any],
        *,
        captured_scope: tuple[str, NexusAuth] | None = None,
        dispatch_guard: Callable[[], None] | None = None,
    ) -> Any:
        client, url = await self._client()
        self._check_captured_http_auth(client, url, captured_scope)
        if dispatch_guard is not None:
            dispatch_guard()
        self._require_csrf_for_cookie_writes(url)
        hooks = getattr(client, "event_hooks", None)
        request_hooks: list[Any] | None = None
        guard_hook: Any = None
        if (
            dispatch_guard is not None
            and isinstance(hooks, dict)
            and isinstance(hooks.get("request"), list)
        ):
            async def _guard_request(_request: httpx.Request) -> None:
                self._check_captured_http_auth(client, url, captured_scope)
                dispatch_guard()

            request_hooks = hooks["request"]
            guard_hook = _guard_request
            request_hooks.append(guard_hook)
        try:
            async with client:
                self._check_captured_http_auth(client, url, captured_scope)
                if dispatch_guard is not None:
                    dispatch_guard()
                req_headers: dict[str, str] = {}
                try:
                    from lens.trace_context import inject_trace_header

                    req_headers = inject_trace_header({})
                except Exception:
                    pass
                response = await client.put(
                    path,
                    json=payload,
                    **({"headers": req_headers} if req_headers else {}),
                )
        except httpx.HTTPError as err:
            _invalidate_gateway_health(url)
            raise PluginCommandError(
                f"nexus gateway unreachable at {url}: {err}", kind="upstream"
            ) from err
        finally:
            if request_hooks is not None and guard_hook in request_hooks:
                request_hooks.remove(guard_hook)
        if response.status_code >= 400:
            raise _gateway_http_error(path, response)
        return response.json() if response.content else {}

    def _resolve_canonical_project_id(self, raw_project: str | None) -> str | None:
        """Resolve a project identifier or unique display name to its canonical Lens project ID."""
        if not isinstance(raw_project, str) or not raw_project.strip():
            return None
        clean = raw_project.strip()
        data_home = self._standing_instructions_data_home()
        if data_home is None:
            return clean
        db_path = Path(data_home) / "cache" / "ui-cache.sqlite3"
        if not db_path.is_file() or db_path.is_symlink():
            return clean
        try:
            import sqlite3

            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
            try:
                exact = conn.execute(
                    "SELECT id FROM projects WHERE id = ? LIMIT 1", (clean,)
                ).fetchone()
                if exact and isinstance(exact[0], str) and exact[0].strip():
                    return exact[0].strip()
                by_name = conn.execute(
                    "SELECT id FROM projects WHERE lower(name) = lower(?) AND status != 'archived'",
                    (clean,),
                ).fetchall()
                if len(by_name) == 1 and isinstance(by_name[0][0], str) and by_name[0][0].strip():
                    return by_name[0][0].strip()
            finally:
                conn.close()
        except Exception:
            return clean
        return clean

    def _resolve_project_display_names(self, project_ids: Iterable[str]) -> dict[str, str]:
        """Best-effort read-only lookup of project display names for standing-instruction headings."""
        wanted = sorted({pid.strip() for pid in project_ids if isinstance(pid, str) and pid.strip()})
        if not wanted:
            return {}
        data_home = self._standing_instructions_data_home()
        if data_home is None:
            return {}
        db_path = Path(data_home) / "cache" / "ui-cache.sqlite3"
        if not db_path.is_file() or db_path.is_symlink():
            return {}
        try:
            import sqlite3

            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
            try:
                placeholders = ",".join("?" for _ in wanted)
                rows = conn.execute(
                    f"SELECT id, name FROM projects WHERE id IN ({placeholders})",
                    wanted,
                ).fetchall()
                return {
                    str(pid).strip(): str(name).strip()
                    for pid, name in rows
                    if isinstance(pid, str) and pid.strip() and isinstance(name, str) and name.strip()
                }
            finally:
                conn.close()
        except Exception:
            return {}

    def _unique_linked_project_for_agent(self, agent_id: str) -> str | None:
        """Return the project ID when `agent_id` is unambiguously linked to exactly one active project."""
        clean_agent = agent_id.strip() if isinstance(agent_id, str) else ""
        if not clean_agent:
            return None
        data_home = self._standing_instructions_data_home()
        if data_home is None:
            return None
        db_path = Path(data_home) / "cache" / "ui-cache.sqlite3"
        if not db_path.is_file() or db_path.is_symlink():
            return None
        try:
            import sqlite3

            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
            try:
                rows = conn.execute(
                    """
                    SELECT DISTINCT l.project_id
                    FROM project_runtime_links l
                    JOIN projects p ON p.id = l.project_id
                    WHERE l.kind = 'nexus-agent'
                      AND l.target_id = ?
                      AND p.status != 'archived'
                    """,
                    (clean_agent,),
                ).fetchall()
                if len(rows) == 1 and isinstance(rows[0][0], str) and rows[0][0].strip():
                    return rows[0][0].strip()
            finally:
                conn.close()
        except Exception:
            return None
        return None

    async def _delete_json(
        self,
        path: str,
        params: dict[str, Any] | None = None,
        *,
        captured_scope=None,
        not_found_message: str | None = None,
        dispatch_guard: Callable[[], None] | None = None,
    ) -> Any:
        client, url = await self._client()
        # A captured scope is checked first: a request that resolved to another
        # Gateway or credential is refused as a scope change, not as sign-in.
        self._check_captured_http_auth(client, url, captured_scope)
        if dispatch_guard is not None:
            dispatch_guard()
        self._require_csrf_for_cookie_writes(url)
        hooks = getattr(client, "event_hooks", None)
        request_hooks: list[Any] | None = None
        guard_hook: Any = None
        if (
            dispatch_guard is not None
            and isinstance(hooks, dict)
            and isinstance(hooks.get("request"), list)
        ):
            async def _guard_request(_request: httpx.Request) -> None:
                self._check_captured_http_auth(client, url, captured_scope)
                dispatch_guard()

            request_hooks = hooks["request"]
            guard_hook = _guard_request
            request_hooks.append(guard_hook)
        try:
            async with client:
                # Re-check captured HTTP auth and lifecycle guard right at the
                # outbound dispatch boundary with no awaits before client.delete.
                self._check_captured_http_auth(client, url, captured_scope)
                if dispatch_guard is not None:
                    dispatch_guard()
                req_headers: dict[str, str] = {}
                try:
                    from lens.trace_context import inject_trace_header

                    req_headers = inject_trace_header({})
                except Exception:
                    pass
                response = await client.delete(
                    path,
                    params=params or {},
                    **({"headers": req_headers} if req_headers else {}),
                )
        except httpx.HTTPError as err:
            _invalidate_gateway_health(url)  # contract §2: failure invalidates
            raise PluginCommandError(
                f"nexus gateway unreachable at {url}: {err}", kind="upstream"
            ) from err
        finally:
            if request_hooks is not None and guard_hook in request_hooks:
                request_hooks.remove(guard_hook)
        if (
            response.status_code == 404
            and not_found_message is not None
            and is_agent_not_found_error(response.text)
        ):
            raise PluginCommandError(not_found_message, kind="user")
        if response.status_code >= 400:
            raise _gateway_http_error(path, response)
        return response.json() if response.content else {}

    async def _mcp_call(self, tool: str, arguments: dict[str, Any]) -> Any:
        """Write path (editor's seam): the authed gateway network MCP —
        POST /api/mcp, JSON-RPC tools/call. Exact framing re-verified against
        the live gateway when it deploys; regression-tested against this
        shape meanwhile."""
        payload = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": tool, "arguments": arguments},
        }
        result = await self._post_json("/api/mcp", payload)
        if isinstance(result, dict) and result.get("error"):
            raise PluginCommandError(
                f"nexus mcp {tool}: {result['error']}", kind="upstream"
            )
        return result

    async def login(
        self, body: NexusLoginArgs, app_handle: "AppHandle"
    ) -> NexusLoginResult:
        """Web-console login (register-or-login): POST /api/login mints the
        nexus_human session cookie — the identity for attributed posts AND
        the Principal command intents require.  wire: nexus.login"""
        self._login_in_progress = getattr(self, "_login_in_progress", 0) + 1
        login_succeeded = False
        try:
            self._invalidate_session_sources()
            # An explicit login retires unsigned control and link admin authority;
            # its own request must not bootstrap a replacement while collecting
            # new credentials.
            self._control_auth_stopped = True
            self._link_auth_stopped = True
            client, url = await self._client()
            try:
                async with client:
                    response = await client.post(
                        "/api/login",
                        json={"name": body.name, "password": body.password},
                    )
            except httpx.HTTPError as err:
                _invalidate_gateway_health(url)  # contract §2: failure invalidates
                raise PluginCommandError(
                    f"nexus gateway unreachable at {url}: {err}", kind="upstream"
                ) from err
            if response.status_code == 401:
                raise PluginCommandError(
                    "login rejected — wrong password for this name", kind="user"
                )
            if response.status_code >= 400:
                raise PluginCommandError(
                    f"login failed ({response.status_code}): {response.text[:150]}",
                    kind="upstream",
                )
            token = response.cookies.get("nexus_human")
            if not token:
                raise PluginCommandError(
                    "login succeeded but no session cookie returned",
                    kind="upstream",
                )
            # Rotate source generation BEFORE installing the replacement
            # cookie/CSRF so any concurrent lifecycle action carrying a prior
            # generation fails closed even before whoami finishes.
            self._invalidate_session_sources()
            # The CSRF twin (double-submit) rotates ATOMICALLY with the session
            # cookie: the stale twin is dropped BEFORE the new cookie lands, so
            # no observable storage state ever pairs the new nexus_human with a
            # previous session's csrf. Intermediate states are fail-closed
            # (csrf=None → typed missing-token error via
            # _require_csrf_for_cookie_writes), never a stale twin on the wire.
            # When this gateway mints no twin, the cleared state simply remains.
            csrf = response.cookies.get("nexus_csrf")
            self._host.storage.set("csrfToken", None)
            self._host.storage.set("humanCookie", token)
            if csrf:
                self._host.storage.set("csrfToken", csrf)
            # Stamp the minting gateway: the pair is only ever presented back to
            # THIS effective URL (readiness + request/WS dispatch are scoped).
            self._host.storage.set("authGatewayUrl", url)
            rejected = getattr(self, "_rejected_explicit_auth_urls", None)
            if isinstance(rejected, set):
                rejected.discard(url)
            login_succeeded = True
            # Canonical human identity echo (Maintainer m_9e074404 point 1): the
            # authenticated /members roster holds agents only — the human
            # principal is answered by /api/v1/whoami. Read it on the product
            # path right after the visible login so lab provenance carries it.
            # Bounded: identity echo is evidence, never a login gate.
            try:
                whoami = await self._get("/api/v1/whoami")
                cache = getattr(self, "_operator_lifecycle_auth_cache", None)
                if isinstance(cache, dict) and isinstance(whoami, dict):
                    cache[self._operator_lifecycle_cache_key(url)] = (
                        self._is_verified_human_lifecycle_whoami(whoami)
                    )
            except Exception:  # noqa: BLE001 — login already succeeded
                logger.exception("post-login whoami read failed")
            current = await self._nexus()
            return NexusLoginResult(name=body.name, sourceGeneration=current.sessions.source_generation)
        finally:
            self._login_in_progress = max(0, getattr(self, "_login_in_progress", 1) - 1)
            if (
                not login_succeeded
                and self._login_in_progress == 0
                and not self._has_explicit_credentials()
            ):
                # Rejected explicit login (e.g. 403 signup_disabled or wrong
                # password) did not install explicit credentials; re-allow
                # automatic local-operator bootstrap on this machine.
                self._control_auth_stopped = False
                self._reset_control_auth_retry()
                self._control_auth_error = None
                self._link_auth_stopped = False
                self._link_auth_error = None

    async def register(
        self, body: NexusRegisterArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """First-boot identity: POST /api/v1/register (identity.register on
        the command spine).  wire: nexus.register"""
        await (await self._nexus()).identity.register(body.name)
        self._invalidate_roster_cache(members=True, runtimes=True, reason="register")
        return NexusOkResult()

    async def create_thread(
        self, body: NexusCreateThreadArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Create a channel: POST /api/v1/threads {name, members?} (requires
        the human cookie).  wire: nexus.create_thread"""
        client = await self._source_client(body.expected_gateway_url)
        try:
            await client.threads.create(body.name, members=body.members)
        except (PluginCommandError, NexusUpstreamError) as error:
            _raise_thread_mutation_error(error, fallback_name=body.name)
        return NexusOkResult()

    async def rename_thread(
        self, body: NexusRenameThreadArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Rename a channel through the live gateway command route.
        wire: nexus.rename_thread -> PATCH /api/v1/threads/:name"""
        client = await self._source_client(body.expected_gateway_url)
        try:
            await client.threads.rename(body.name, body.new_name)
        except (PluginCommandError, NexusUpstreamError) as error:
            _raise_thread_mutation_error(error, fallback_name=body.new_name)
        return NexusOkResult()

    async def delete_thread(
        self, body: NexusDeleteThreadArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Delete a channel through the live gateway command route.
        wire: nexus.delete_thread -> DELETE /api/v1/threads/:name"""
        client = await self._source_client(body.expected_gateway_url)
        await client.threads.delete(
            body.name,
            expected_thread_id=body.expected_thread_id,
        )
        return NexusOkResult()

    async def add_thread_member(
        self, body: NexusThreadMemberArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Add a member through the live gateway command route.
        wire: nexus.add_thread_member -> POST /api/v1/threads/:name/members"""
        client = await self._source_client(body.expected_gateway_url)
        await client.threads.add_member(body.name, body.member)
        return NexusOkResult()

    async def remove_thread_member(
        self, body: NexusThreadMemberArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Remove a member through the live gateway command route.
        wire: nexus.remove_thread_member ->
        DELETE /api/v1/threads/:name/members/:member"""
        client = await self._source_client(body.expected_gateway_url)
        await client.threads.remove_member(body.name, body.member)
        return NexusOkResult()

    async def thread_metadata(
        self, body: NexusThreadMetadataArgs, app_handle: "AppHandle"
    ) -> NexusThreadMetadataResult:
        expected_gw = (body.expected_gateway_url or "").strip()
        if self._uses_bridge(expected_gw):
            start_gen = self._ensure_local_bridge_read_source()
            try:
                payload = await _daemon_ipc.query_thread_metadata(body.name)
            except _daemon_ipc.DaemonIpcUnavailable as err:
                raise PluginCommandError(str(err), kind="unavailable") from None
            self._ensure_local_bridge_read_source(start_gen=start_gen)
            metadata = payload.get("metadata") if isinstance(payload, dict) else None
            if not isinstance(metadata, dict):
                raise PluginCommandError("Invalid Nexus thread metadata response", kind="upstream")
            return NexusThreadMetadataResult(metadata=metadata)
        client = await self._source_client(body.expected_gateway_url)
        metadata = await client.threads.metadata(body.name)
        return NexusThreadMetadataResult(metadata=metadata)

    async def set_thread_description(
        self, body: NexusThreadDescriptionArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Update only the UI channel description key in the thread metadata
        bag. Other metadata is preserved by reading then patching, both through
        ONE client: with a selector, a metadata read whose source changed is
        discarded before any patch, and the patch is checked again before
        dispatch, so a bag read on one Gateway is never written to another."""
        client = await self._source_client(body.expected_gateway_url)
        metadata = dict(await client.threads.metadata(body.name))
        description = body.description.strip()
        if description:
            metadata["description"] = description
        else:
            metadata.pop("description", None)
        await client.threads.set_metadata(body.name, metadata)
        return NexusOkResult()

    @_timed_send
    async def post(
        self, body: NexusPostArgs, app_handle: "AppHandle"
    ) -> NexusOkResult | NexusDmAgentResult:
        """Post to a thread as the operator.  wire: nexus.post

        Live route (re-pinned collaborator probe): POST /api/v1/messages
        {to: {verb: "post", thread}, body}. The /api/mcp write path from the
        parked contract was never deployed. With `expectedGatewayUrl` the post
        is fenced to that Gateway (`_source_client`); an uncertain outcome is
        reported, never retried."""
        expected_gw = (body.expected_gateway_url or "").strip()
        if self._uses_bridge(expected_gw):
            if getattr(self, "_login_in_progress", 0) > 0:
                if body.client_message_id is None:
                    raise PluginCommandError("Sign-in is in progress; nothing was sent", kind="unavailable")
                return _dm_refused("Sign-in is in progress; nothing was sent")
            try:
                start_gen = self._ensure_local_bridge_read_source()
            except PluginCommandError as err:
                if body.client_message_id is None:
                    raise
                return _dm_refused(f"{err}; nothing was sent")
            if (
                body.expected_source_generation is not None
                and body.expected_source_generation != start_gen
            ):
                if body.client_message_id is None:
                    raise PluginCommandError("Channel source changed; nothing was sent", kind="user")
                return _dm_refused("Channel source could not be verified; nothing was sent")
            try:
                await self._verify_local_bridge_operator_proof(
                    {"verb": "post", "thread": body.thread}, body.message, action="human_send"
                )
                self._recheck_local_bridge_send_source(start_gen)
            except PluginCommandError as err:
                if body.client_message_id is None:
                    raise
                return _dm_refused(f"{err}; nothing was sent")
            voice_meta = body.voice_options().get("metadata")
            try:
                message_id = await _daemon_ipc.send_message_post(
                    {"verb": "post", "thread": body.thread},
                    body.message,
                    idempotency_key=body.client_message_id,
                    expected_thread_id=body.expected_thread_id,
                    metadata=voice_meta if isinstance(voice_meta, dict) else None,
                    before_write=lambda: self._recheck_local_bridge_send_source(start_gen),
                )
            except PluginCommandError as err:
                if body.client_message_id is None:
                    raise
                return _dm_refused(f"{err}; nothing was sent")
            except _daemon_ipc.DaemonIpcUnavailable as err:
                if body.client_message_id is None:
                    raise PluginCommandError(str(err), kind="unavailable") from None
                return _dm_refused(f"{err}; nothing was sent")
            except _daemon_ipc.DaemonIpcCommandRefused as err:
                if body.client_message_id is None:
                    raise PluginCommandError(str(err), kind="user") from None
                return _dm_refused(f"{err}; nothing was sent")
            except _daemon_ipc.DaemonIpcCommandUncertain as err:
                if body.client_message_id is None:
                    raise PluginCommandError(str(err), kind="upstream") from None
                return NexusDmAgentResult(
                    status="unknown",
                    reason=(
                        "Couldn't confirm delivery: Nexus did not confirm the message; "
                        "it may have been sent. Check before resending."
                    ),
                )
            if body.client_message_id is None:
                return NexusOkResult()
            return NexusDmAgentResult(status="accepted", messageId=message_id)
        # Before credentials are captured: a new login replaces them.
        await self._follow_login(now=True)
        if body.client_message_id is None:
            client = await self._source_client(body.expected_gateway_url)
            await client.messages.post(body.thread, body.message, **body.voice_options())
            return NexusOkResult()
        if body.expected_gateway_url is None or getattr(self, "_login_in_progress", 0) > 0:
            return _dm_refused("Channel source could not be verified; nothing was sent")
        try:
            client, _, _ = await self._captured_source(
                body.expected_gateway_url,
                expected_source_generation=body.expected_source_generation,
            )
        except (PluginCommandError, NexusError):
            return _dm_refused("Channel source could not be verified; nothing was sent")
        try:
            sent = await client.messages.post_with_receipt(
                body.thread, body.message, client_message_id=body.client_message_id,
                idempotency_key=f"lens-post:{body.client_message_id}",
                expected_thread_id=body.expected_thread_id,
                **body.voice_options(),
            )
        except (PluginCommandError, NexusUpstreamError) as error:
            return _dm_outcome_for_error(error)
        except NexusAuthError:
            return _dm_refused("Sign in to send; nothing was sent")
        except NexusError:
            return NexusDmAgentResult(status="unknown", reason="Nexus did not confirm the post; it may have been sent.")
        return NexusDmAgentResult(status="accepted", messageId=sent.message_id)

    async def session_artifacts(
        self, body: NexusSessionArtifactsArgs, app_handle: "AppHandle"
    ) -> dict:
        """Do not substitute local history for a missing Gateway resource."""
        raise PluginCommandError("Artifact groups unavailable in Gateway recording mode", kind="unavailable")

    async def session_transcript(
        self, body: NexusSessionTranscriptArgs, app_handle: "AppHandle"
    ) -> dict:
        """Read exact-bound Gateway history through the generic SDK."""
        from lens_nexus_plugin.gateway_recording import RecordingPageTooLargeError

        async def read_for(cursor, limit, direction=body.direction):
            return await self._gateway_session_transcript(body.model_copy(update={
                "direction": direction, "anchor_row_id": cursor, "limit": limit}))

        if not body.sync_latest:
            if not body.anchor_row_id or body.direction != "before":
                try:
                    page = await lane_history.read_page_adaptive(
                        lambda c, lim: read_for(c, lim, body.direction),
                        body.anchor_row_id,
                        body.limit,
                    )
                    return lane_history.fit_ipc_window(page, None)
                except RecordingPageTooLargeError as exc:
                    raise PluginCommandError(str(exc), kind="unavailable") from exc
                except lane_history.IpcPayloadTooLargeError as exc:
                    raise PluginCommandError(str(exc), kind="user") from exc
            viewer = self._channel_history_viewer(body.expected_gateway_url)
            generation = self._session_source_generation
            try:
                page = await lane_history.read_page_adaptive(
                    lambda c, lim: read_for(c, lim, "before"),
                    body.anchor_row_id,
                    body.limit,
                )
                fitted = lane_history.fit_ipc_window(page, None)
            except RecordingPageTooLargeError as exc:
                raise PluginCommandError(str(exc), kind="unavailable") from exc
            except lane_history.IpcPayloadTooLargeError as exc:
                raise PluginCommandError(str(exc), kind="user") from exc
            if viewer and body.agent_id and body.session_id:
                scoped_viewer = self._scoped_lane_viewer(viewer, body.node)
                def current():
                    return generation == self._session_source_generation and viewer == self._channel_history_viewer(body.expected_gateway_url)
                gateway, _source = await self._resolve_gateway()
                if not _same_nexus(gateway, body.expected_gateway_url) or not current():
                    raise PluginCommandError("Gateway or operator changed; discard stale earlier page", kind="user")
                earlier_lane = (scoped_viewer, body.agent_id, body.session_id)
                earlier_store = lane_history.LaneHistoryStore(self._host.storage_dir, body.expected_gateway_url, host_data=self._host_data())
                earlier_anchor = body.anchor_row_id

                async def _mirror_earlier() -> None:
                    await asyncio.to_thread(
                        lane_history.keep_earlier,
                        earlier_store,
                        earlier_lane,
                        page,
                        earlier_anchor,
                        current,
                    )

                self._schedule_lane_mirror(
                    earlier_lane,
                    _mirror_earlier,
                    error_message="earlier lane page copy unavailable",
                )
                fitted = await self._with_failed_turns(fitted, earlier_store, earlier_lane)
                if not current():
                    raise PluginCommandError("Gateway or operator changed; discard stale earlier page", kind="user")
            return fitted
        source = await self._transcript_copy_source(body)
        async def read(cursor, limit):
            return await self._gateway_session_transcript(body.model_copy(update={
                "direction": "before", "anchor_row_id": cursor, "limit": limit}))
        if source is None:
            try:
                page = await lane_history.read_page_adaptive(read, None, body.limit)
                return lane_history.fit_ipc_window(page, "replace")
            except RecordingPageTooLargeError as exc:
                raise PluginCommandError(str(exc), kind="unavailable") from exc
            except lane_history.IpcPayloadTooLargeError as exc:
                raise PluginCommandError(str(exc), kind="user") from exc
        store, lane, current, check_source = source
        # PACT is the single authoritative transcript store.
        # Cold opens/refreshes (without a held `after` anchor) read Gateway PACT
        # directly with zero SQLite reads and never splice stale lane_copy rows
        # into the response; SQLite is mirrored best-effort as a disposable cache.
        is_held_after = (
            body.direction == "after"
            and bool(body.anchor_row_id)
            and body.anchor_seq is not None
        )
        if not is_held_after:
            try:
                page = await lane_history.read_page_adaptive(read, None, body.limit)
                result = lane_history.fit_ipc_window(page, "replace")
            except RecordingPageTooLargeError as exc:
                raise PluginCommandError(str(exc), kind="unavailable") from exc
            except lane_history.IpcPayloadTooLargeError as exc:
                raise PluginCommandError(str(exc), kind="user") from exc
            await check_source()
            if not current():
                raise PluginCommandError("Gateway or operator changed; discard stale lane read", kind="user")
            # SQLite lane-history is a backup copy only; mirror off the
            # hot PACT head return path so open/switch latency never waits on disk.
            page_cuts = page.get("_cuts") or {}

            async def _mirror_cold_head() -> None:
                kept_ids = {row["id"] for row in result["events"]}
                kept_cuts = {
                    row_id: cut
                    for row_id, cut in page_cuts.items()
                    if row_id in kept_ids
                }
                kept = await asyncio.to_thread(
                    lane_history.join_pages,
                    None,
                    {**result, **({"_cuts": kept_cuts} if kept_cuts else {})},
                    False,
                )
                kept_header = lane_history.page_header(kept)
                await asyncio.to_thread(
                    store.write,
                    lane,
                    "saved",
                    None,
                    kept_header,
                    kept,
                    current,
                    replace=True,
                )

            self._schedule_lane_mirror(lane, _mirror_cold_head)
            whole = await self._with_failed_turns(result, store, lane)
            await check_source()
            if not current():
                raise PluginCommandError("Gateway or operator changed; discard stale lane read", kind="user")
            return whole

        # Warm incremental sync: when the renderer provides its in-memory PACT
        # head (`anchor_root_id`), catch up directly against Gateway PACT with
        # zero SQLite reads on the hot path and without repeating GET /recording.
        async def read_warm(cursor, limit):
            return await self._gateway_session_transcript(
                body.model_copy(update={
                    "direction": "before",
                    "anchor_row_id": cursor,
                    "limit": limit,
                }),
                with_status=False,
            )

        if body.anchor_root_id:
            caller_header = {
                "head": {"root_id": body.anchor_root_id, "revision": body.anchor_seq},
                "after": body.anchor_row_id,
                "last": None,
                "digest": None,
            }
            try:
                page, append = await lane_history.latest_window(
                    read_warm,
                    caller_header,
                    body.limit,
                    max_catchup=body.max_catchup or lane_history.MAX_CATCHUP_RECORDS,
                )
            except RecordingPageTooLargeError as exc:
                raise PluginCommandError(str(exc), kind="unavailable") from exc
            await check_source()
            if not current():
                raise PluginCommandError("Gateway or operator changed; discard stale lane read", kind="user")
            if (
                append
                and not page["events"]
                and page["head"] == caller_header["head"]
                and lane_history.token(page, "after") == body.anchor_row_id
            ):
                return {**{k: v for k, v in page.items() if k != "_cuts"}, "mode": "append"}
            try:
                if append:
                    delta_events = [
                        row
                        for row in page["events"]
                        if lane_history.position(row)[0] > body.anchor_seq
                    ]
                    result = lane_history.fit_ipc_window(
                        {**page, "events": delta_events},
                        "append",
                    )
                else:
                    result = lane_history.fit_ipc_window(page, "replace")
            except lane_history.IpcPayloadTooLargeError as exc:
                raise PluginCommandError(str(exc), kind="user") from exc
            # mirror warm incremental PACT updates into backup SQLite
            # in the background so warm switch-back never blocks on disk I/O.
            page_cuts = page.get("_cuts") or {}
            anchor_row_id = body.anchor_row_id

            async def _mirror_incremental() -> None:
                kept_ids = {row["id"] for row in result["events"]}
                kept_cuts = {
                    row_id: cut
                    for row_id, cut in page_cuts.items()
                    if row_id in kept_ids
                }
                if result.get("mode") == "append":
                    old_header = await asyncio.to_thread(store.read, lane, "saved", header=True)
                    old_matches = (
                        old_header is not None
                        and old_header.get("head") == caller_header["head"]
                        and old_header.get("after") == anchor_row_id
                    )
                    old_copy = (
                        await asyncio.to_thread(store.read, lane, "saved")
                        if old_matches
                        else None
                    )
                    if old_copy is not None and lane_history.page_header(old_copy) == old_header:
                        kept = await asyncio.to_thread(
                            lane_history.join_pages, old_copy, page, True
                        )
                        kept_header = lane_history.page_header(kept)
                        await asyncio.to_thread(
                            store.write, lane, "saved", old_header, kept_header, kept, current
                        )
                    elif old_matches:
                        kept_header = {
                            **old_header,
                            "head": page["head"],
                            "after": lane_history.token(page, "after"),
                        }
                        await asyncio.to_thread(
                            store.write,
                            lane,
                            "saved",
                            old_header,
                            kept_header,
                            {"anchorOnly": True},
                            current,
                        )
                    elif result["events"]:
                        kept = await asyncio.to_thread(
                            lane_history.join_pages,
                            None,
                            {**result, **({"_cuts": kept_cuts} if kept_cuts else {})},
                            False,
                        )
                        kept_header = lane_history.page_header(kept)
                        await asyncio.to_thread(
                            store.write,
                            lane,
                            "saved",
                            None,
                            kept_header,
                            kept,
                            current,
                            replace=True,
                        )
                else:
                    kept = await asyncio.to_thread(
                        lane_history.join_pages,
                        None,
                        {**result, **({"_cuts": kept_cuts} if kept_cuts else {})},
                        False,
                    )
                    kept_header = lane_history.page_header(kept)
                    await asyncio.to_thread(
                        store.write,
                        lane,
                        "saved",
                        None,
                        kept_header,
                        kept,
                        current,
                        replace=True,
                    )

            self._schedule_lane_mirror(lane, _mirror_incremental)
            return result

        # Legacy incremental callers (without anchorRootId) fall back to resolving
        # the held head from SQLite metadata while keeping PACT authoritative.
        await self.flush_lane_mirrors(lane)
        try:
            header = await asyncio.to_thread(store.read, lane, "saved", header=True)
        except (OSError, sqlite3.Error, ValueError):
            logger.exception("lane copy unavailable")
            header = None
        try:
            page, append = await lane_history.latest_window(
                read_warm if is_held_after else read,
                header,
                body.limit,
                max_catchup=lane_history.MAX_CATCHUP_RECORDS,
            )
        except RecordingPageTooLargeError as exc:
            raise PluginCommandError(str(exc), kind="unavailable") from exc
        await check_source()
        if not current():
            raise PluginCommandError("Gateway or operator changed; discard stale lane read", kind="user")
        held = header is not None and (
            body.anchor_row_id == header["after"] and body.anchor_seq == (header["head"] or {}).get("revision"))
        if (append and not page["events"] and held and page["head"] == header["head"]
                and lane_history.token(page, "after") == header["after"]):
            return {**{k: v for k, v in page.items() if k != "_cuts"}, "mode": "append"}
        try:
            old = await asyncio.to_thread(store.read, lane, "saved") if append else None
            # Another read or window may have replaced the copy during I/O.
            # Never splice across snapshots or publish another viewer's rows.
            # An oversized initial page may persist only its validated anchor
            # header (anchorOnly): allow a held incremental viewer to append
            # directly when that stored header is unchanged; cold/unheld
            # viewers or raced headers fall back to a fresh Gateway page.
            if append and old is None:
                current_header = await asyncio.to_thread(store.read, lane, "saved", header=True)
                if not held or current_header != header:
                    page, append = await lane_history.read_page_adaptive(read, None, body.limit), False
            elif append and lane_history.page_header(old) != header:
                page, append = await lane_history.read_page_adaptive(read, None, body.limit), False
            if append and not page["events"]:
                if old is not None:
                    kept = {**old, "head": page["head"],
                            "cursors": {**old["cursors"], "after": page["cursors"]["after"]}}
                    kept_header = lane_history.page_header(kept)
                else:
                    kept = {"anchorOnly": True}
                    kept_header = {**header, "head": page["head"],
                                   "after": lane_history.token(page, "after")}
            else:
                kept = await asyncio.to_thread(lane_history.join_pages, old, page, append)
                kept_header = lane_history.page_header(kept)
            # Fit and verify the actual wire reply BEFORE publishing a newer
            # head/cursor into SQLite; if even the newest real cut cannot pass
            # Electron stdio whole, abort before mutating kept state.
            if append and held:
                delta_events = [row for row in page["events"]
                                if lane_history.position(row)[0] > header["head"]["revision"]]
                result = lane_history.fit_ipc_window(
                    {**page, "events": delta_events},
                    "append",
                )
                if result.get("mode") != "append":
                    kept_ids = {row["id"] for row in result["events"]}
                    kept_cuts = {
                        row_id: cut
                        for row_id, cut in (page.get("_cuts") or {}).items()
                        if row_id in kept_ids
                    }
                    kept = await asyncio.to_thread(
                        lane_history.join_pages,
                        None,
                        {**result, **({"_cuts": kept_cuts} if kept_cuts else {})},
                        False,
                    )
                    kept_header = lane_history.page_header(kept)
            else:
                result = lane_history.fit_ipc_window(page, "replace")
                if len(result["events"]) < len(kept.get("events") or ()):
                    kept_ids = {row["id"] for row in result["events"]}
                    kept_cuts = {
                        row_id: cut
                        for row_id, cut in {**(page.get("_cuts") or {}), **(kept.get("_cuts") or {})}.items()
                        if row_id in kept_ids
                    }
                    kept = await asyncio.to_thread(
                        lane_history.join_pages,
                        None,
                        {**result, **({"_cuts": kept_cuts} if kept_cuts else {})},
                        False,
                    )
                    kept_header = lane_history.page_header(kept)
            if not append or page["events"] or kept_header != header:
                await asyncio.to_thread(store.write, lane, "saved", header,
                                        kept_header, kept, current)
        except RecordingPageTooLargeError as exc:
            raise PluginCommandError(str(exc), kind="unavailable") from exc
        except lane_history.IpcPayloadTooLargeError as exc:
            raise PluginCommandError(str(exc), kind="user") from exc
        except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
            logger.exception("lane copy update failed")
            if append:
                try:
                    page = await lane_history.read_page_adaptive(read, None, body.limit)
                except RecordingPageTooLargeError as exc:
                    raise PluginCommandError(str(exc), kind="unavailable") from exc
            try:
                result = lane_history.fit_ipc_window(page, "replace")
            except lane_history.IpcPayloadTooLargeError as exc:
                raise PluginCommandError(str(exc), kind="user") from exc
        await check_source()
        if not current():
            raise PluginCommandError("Gateway or operator changed; discard stale lane read", kind="user")
        return result

    @staticmethod
    def _scoped_lane_viewer(viewer: str, node: str | None) -> str:
        norm = node.strip().lower() if isinstance(node, str) and node.strip() else None
        return f"{viewer}\x1fnode:{norm}" if norm else viewer

    @staticmethod
    async def _with_failed_turns(page: dict[str, Any], store: Any, lane: Any) -> dict[str, Any]:
        """Why a turn failed is in no recording, and a reader that starts with Nexus knows nothing of it.
        It is said beside the recorded rows of a page, never among them."""
        try:
            failed = await asyncio.to_thread(lane_history.failed_turns, store, lane)
        except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
            logger.exception("kept failed turns unavailable")
            return page
        whole = {**page, "failedTurns": failed}
        return whole if failed and lane_history.fits_ipc_wire(whole) else page

    async def _transcript_copy_source(self, body: NexusSessionTranscriptArgs):
        if not body.agent_id or not body.session_id or not body.expected_gateway_url:
            return None
        _client, gateway, auth = await self._captured_source(body.expected_gateway_url)
        viewer = self._channel_history_viewer(gateway)
        if not viewer:
            return None
        scoped_viewer = self._scoped_lane_viewer(viewer, body.node)
        current = self._channel_history_current(gateway, auth, self._session_source_generation, viewer)
        return (lane_history.LaneHistoryStore(self._host.storage_dir, gateway, host_data=self._host_data()),
                (scoped_viewer, body.agent_id, body.session_id), current,
                lambda: self._check_captured_source(gateway, auth))

    async def session_transcript_cached(
        self, body: NexusSessionTranscriptArgs, app_handle: "AppHandle"
    ) -> dict | None:
        """Paint the bounded copy for the exact session and currently proved viewer."""
        source = await self._transcript_copy_source(body)
        if source is None:
            return None
        store, lane, current, check_source = source
        await self.flush_lane_mirrors(lane)
        try:
            saved, live = await asyncio.gather(asyncio.to_thread(store.read, lane, "saved"),
                                              asyncio.to_thread(store.live_snapshot, lane))
        except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
            logger.exception("lane copy read failed")
            saved, live = None, None
        await check_source()
        if not current():
            return None
        page = dict(saved) if saved else {
            "events": [], "head": None, "has_before": False, "has_after": False,
            "cursors": {"before": None, "after": None}}
        if live:
            page.update(tailRevision=live[0], liveEvents=live[1])
        gateway = store.gateway
        identity = self._channel_history_identity(gateway)
        if not gateway or not identity or channel_viewer(gateway, *identity) != lane[0]:
            return None
        page["viewer"] = {"gatewayUrl": gateway, "localOperatorName": identity[0],
                          "localOperatorProject": identity[1]}
        try:
            return lane_history.fit_ipc_window(page, None)
        except lane_history.IpcPayloadTooLargeError:
            # Display cache is optional; defer to a fresh Gateway read rather
            # than publishing an oversized or bridge-truncated cached window.
            return None

    async def session_transcript_recording(
        self, body: NexusSessionTranscriptArgs, app_handle: "AppHandle"
    ) -> dict:
        """Read-only fallback when Gateway saved history fails: the same page
        from the session's PACT recording on this desktop (recording_fallback)."""
        from lens_nexus_plugin import recording_fallback

        if body.node:
            raise PluginCommandError("A remote session's recording is on its own machine", kind="unavailable")
        if not body.agent_id or not body.session_id or not body.expected_gateway_url:
            raise PluginCommandError("Saved recording read requires exact gateway, agentId and sessionId", kind="config")
        gateway, _source = await self._resolve_gateway()
        if not _same_nexus(gateway, body.expected_gateway_url) or not self._channel_history_viewer(gateway):
            raise PluginCommandError("Saved recording read refused: this lane is not on the signed-in Gateway", kind="user")
        binding = {"gateway": gateway, "agentId": body.agent_id, "sessionId": body.session_id}
        # A latest read is always a fresh newest window; paging keeps its cursor.
        cursor, direction, mode = (
            (None, "before", "replace") if body.sync_latest else (body.anchor_row_id, body.direction, None)
        )

        async def read(page_cursor, limit):
            return await recording_fallback.read_recorded_history(
                binding, cursor=page_cursor, direction=direction, limit=limit
            )

        try:
            page = await lane_history.read_page_adaptive(read, cursor, min(max(1, body.limit), 200))
            result = lane_history.fit_ipc_window(page, mode)
        except recording_fallback.RecordingFallbackUnavailable as exc:
            raise PluginCommandError(str(exc), kind="unavailable") from exc
        except lane_history.IpcPayloadTooLargeError as exc:
            raise PluginCommandError(str(exc), kind="user") from exc
        except ValueError as exc:
            raise PluginCommandError(f"saved recording page invalid: {exc}", kind="unavailable") from exc
        if gateway != (await self._resolve_gateway())[0]:
            raise PluginCommandError("Gateway or operator changed; discard stale lane read", kind="user")
        return {**result, "history_source": "recording"}

    async def _recording_auth_scope(self) -> RecordingAuthScope:
        gateway, source = await self._resolve_gateway()
        env_err = self._env_bearer_error(gateway)
        raw_cookie, raw_csrf = self._scoped_pair(gateway)
        # Only pass a complete, non-empty scoped cookie+CSRF pair into RecordingAuthScope.
        # Half pairs (e.g. legacy humanCookie without csrfToken or authGatewayUrl), foreign
        # Gateway credentials, or corrupt legacy nexus.json are ignored ONLY on the proven
        # local discovered Gateway.
        has_complete_pair = (
            isinstance(raw_cookie, str)
            and bool(raw_cookie.strip())
            and isinstance(raw_csrf, str)
            and bool(raw_csrf.strip())
        )
        cookie = raw_cookie if has_complete_pair else None
        csrf = raw_csrf if has_complete_pair else None
        proven_local = self._is_proven_local_gateway(gateway)
        configured_unbound = env_err is not None
        unbound_reason = env_err
        if not configured_unbound and not proven_local:
            storage = self._storage()
            configured: list[tuple[Any, Any]] = []
            if storage is not None:
                configured.extend([
                    (storage.get("bearer"), storage.get("bearerGatewayUrl")),
                    (storage.get("humanCookie"), storage.get("authGatewayUrl")),
                    (storage.get("csrfToken"), storage.get("authGatewayUrl")),
                ])
            invalid_legacy = False
            legacy_path = _legacy_config_path()
            if legacy_path.is_file():
                try:
                    legacy = json.loads(legacy_path.read_text())
                    if not isinstance(legacy, dict):
                        invalid_legacy = True
                    else:
                        configured.append((legacy.get("bearer"), legacy.get("gatewayUrl")))
                except (OSError, ValueError, UnicodeError):
                    invalid_legacy = True
            configured_unbound = invalid_legacy or any(
                value is not None and (type(value) is not str or not value or bound != gateway)
                for value, bound in configured
            )
        return RecordingAuthScope(
            gateway,
            source,
            self._session_source_generation,
            bearer=self._configured_bearer(gateway),
            cookie=cookie,
            csrf=csrf,
            configured_unbound=configured_unbound,
            unbound_reason=unbound_reason,
        )

    _GATEWAY_HISTORY_MAX_CONCURRENT = 4

    def _gateway_history_semaphore(self) -> asyncio.Semaphore:
        """Process-wide concurrency cap on Gateway /history reads.

        Prevents rail_unread + inbox_times + active transcript pushes from
        fanning out past Gateway's concurrent reader cap (recording/service.ts:226)
        and triggering HTTP 429 bursts. Keyed by running event loop so tests that
        reuse a backend across asyncio.run() calls always bind to the active loop.
        """
        loop = asyncio.get_running_loop()
        cached = getattr(self, "_gateway_history_sem_entry", None)
        if cached is not None and cached[0] is loop:
            return cached[1]
        sem = asyncio.Semaphore(self._GATEWAY_HISTORY_MAX_CONCURRENT)
        self._gateway_history_sem_entry = (loop, sem)
        return sem

    async def _gateway_session_transcript(
        self,
        body: NexusSessionTranscriptArgs,
        *,
        with_status: bool | None = None,
    ) -> dict:
        from lens_nexus_plugin.gateway_recording import (
            RecordingPageTooLargeError,
            RecordingReadAuthError,
            read_history,
        )

        if not body.agent_id or not body.session_id or not body.expected_gateway_url:
            raise PluginCommandError("Gateway history requires exact gateway, agentId and sessionId", kind="config")
        if self._is_local_gateway_absent_in_bridge(body.expected_gateway_url):
            raise PluginCommandError("Local history uses the Nexus bridge directly.", kind="unavailable")
        generation = self._session_source_generation
        scope = await self._recording_auth_scope()
        if not _same_nexus(scope.gateway, body.expected_gateway_url) or scope.generation != generation:
            raise PluginCommandError("Gateway history scope changed; discard stale read", kind="config")
        operator_derived = (
            getattr(scope, "bearer", None) is None
            and getattr(scope, "cookie", None) is None
        )

        async def is_current():
            if operator_derived and not self._is_proven_local_gateway(scope.gateway):
                self._recording_auth.invalidate()
                return False
            return scope == await self._recording_auth_scope()

        binding = {
            "gateway": scope.gateway,
            "agentId": body.agent_id,
            "sessionId": body.session_id,
            **({"node": body.node} if body.node else {}),
        }
        effective_with_status = (
            with_status
            if with_status is not None
            else not (body.sync_latest and body.anchor_row_id)
        )
        try:
            credential = await self._recording_auth.acquire(scope, is_current)
            if not await is_current():
                if getattr(credential, "local_identity", None) is not None:
                    self._recording_auth.invalidate_family(scope, credential)
                raise PluginCommandError("Gateway history scope changed; discard stale read", kind="config")

            def _check_before_recording_send() -> None:
                if (
                    getattr(credential, "local_identity", None) is not None
                    and not self._is_proven_local_gateway(scope.gateway)
                ):
                    self._recording_auth.invalidate_family(scope, credential)
                    raise LocalOperatorUnavailable(
                        "Gateway recording unavailable: operator proof is only valid for the local daemon's discovered Gateway"
                    )

            sem = self._gateway_history_semaphore()
            wait_started = time.monotonic()
            async with sem:
                wait_ms = round((time.monotonic() - wait_started) * 1000.0, 2)
                if wait_ms >= 50.0:
                    logger.info(
                        "nexus.gateway.history_sem_wait",
                        extra={
                            "event": "nexus.gateway.history_sem_wait",
                            "component": "lens.nexus",
                            "outcome": "ok",
                            "agent_id": body.agent_id,
                            "session_id": body.session_id,
                            "wait_ms": wait_ms,
                            "max_concurrent": self._GATEWAY_HISTORY_MAX_CONCURRENT,
                        },
                    )
                if wait_ms > 0.0 and not await is_current():
                    if getattr(credential, "local_identity", None) is not None:
                        self._recording_auth.invalidate_family(scope, credential)
                    raise PluginCommandError("Gateway history scope changed; discard stale read", kind="config")
                _check_before_recording_send()
                try:
                    result = await read_history(
                        binding,
                        credential.access_token,
                        cursor=body.anchor_row_id,
                        direction=body.direction,
                        limit=body.limit,
                        **(
                            {"before_request": _check_before_recording_send}
                            if getattr(credential, "local_identity", None) is not None
                            else {}
                        ),
                        **({} if effective_with_status else {"with_status": False}),
                    )
                except Exception as error:
                    if not await is_current():
                        raise PluginCommandError("Gateway history scope changed; discard stale read", kind="config") from None
                    if isinstance(error, RecordingReadAuthError):
                        self._recording_auth.invalidate_family(scope, credential)
                    raise
        except RecordingPageTooLargeError:
            raise
        except Exception as error:
            raise PluginCommandError(str(error), kind="unavailable") from error
        if not await is_current():
            raise PluginCommandError("Gateway history scope changed; discard stale read", kind="config")
        return result

    def _lanes(self) -> Any:
        return getattr(self._host, "lanes", None)

    def _route_fleet(self, gateway: str, event: dict[str, Any]) -> None:
        route_fleet_event(self._lanes(), gateway, event)
        if self._message_seen is not None:
            self._message_seen(event)

    def _forward_delivery_status_to_streams(self, payload: dict[str, Any]) -> None:
        """Forward live ObserveReader delivery_status events to matching in-flight SessionStreams."""
        if not isinstance(payload, dict) or payload.get("op") != "delivery_status":
            return
        delivery = payload.get("delivery")
        if not isinstance(delivery, dict):
            return
        gateway_raw = payload.get("gateway")
        gateway = (
            gateway_raw.rstrip("/")
            if isinstance(gateway_raw, str) and gateway_raw.strip()
            else None
        )
        agent_id = (
            payload.get("agentId").strip()
            if isinstance(payload.get("agentId"), str) and payload["agentId"].strip()
            else None
        )
        session_id = (
            payload.get("runtimeSessionId").strip()
            if isinstance(payload.get("runtimeSessionId"), str)
            and payload["runtimeSessionId"].strip()
            else None
        )
        streams: list[Any] = []
        for client in tuple(getattr(self, "_portable_clients", {}).values()):
            sessions_res = getattr(client, "sessions", None)
            active_fn = getattr(sessions_res, "active_streams", None)
            if callable(active_fn):
                streams.extend(active_fn())
        retiring = getattr(self, "_retiring_session_streams", None)
        if retiring:
            for stream in tuple(retiring):
                if getattr(stream, "closed", True):
                    retiring.discard(stream)
                else:
                    streams.append(stream)
        for stream in streams:
            target = getattr(stream, "target", None)
            if target is None:
                continue
            if gateway and getattr(target, "gateway", "").rstrip("/") != gateway:
                continue
            if agent_id and getattr(target, "agent_id", None) != agent_id:
                continue
            observe_fn = getattr(stream, "observe_delivery_status", None)
            if callable(observe_fn):
                try:
                    observe_fn(delivery, session_id=session_id)
                except Exception:  # noqa: BLE001 — never disrupt UI stream delivery
                    logger.debug(
                        "Failed to forward delivery_status to SessionStream",
                        exc_info=True,
                    )

    def _keep_failed_turn(self, payload: dict[str, Any]) -> None:
        """Save what the chat shows, with the line that says why its last turn failed."""
        gateway, agent_id, session_id, node = (
            payload.get(key) for key in ("gateway", "agentId", "runtimeSessionId", "node"))
        storage_dir = getattr(getattr(self, "_host", None), "storage_dir", None)
        viewer = self._channel_history_viewer(gateway) if gateway and agent_id and session_id else None
        reader = self._observers.lookup(gateway, agent_id, session_id, node) if viewer else None
        if reader is None or storage_dir is None:
            return
        generation = self._session_source_generation
        try:
            with _lease_reader(reader):
                rows, stream_id, cleared, writer_id, write_epoch = self._take_live_tail(reader)
                lane_history.keep_live(
                    lane_history.LaneHistoryStore(storage_dir, gateway, host_data=self._host_data()),
                    (self._scoped_lane_viewer(viewer, node), agent_id, session_id),
                    [NexusObserveEvent.model_validate(row).model_dump(by_alias=True) for row in rows],
                    None,
                    lambda: generation == self._session_source_generation
                    and self._channel_history_viewer(gateway) == viewer,
                    last_stream_id=stream_id,
                    clear_stream_id=stream_id is None and cleared,
                    writer_id=writer_id,
                    write_epoch=write_epoch,
                )
        except Exception:  # noqa: BLE001: the chat goes on without the copy
            logger.exception("a failed turn could not be kept")

    _live_saves_lock = threading.Lock()

    def _save_failed_turn(self, payload: dict[str, Any]) -> None:
        """The socket's own thread must not wait for the disk. Lens waits for it when it closes."""

        def save() -> None:
            try:
                self._keep_failed_turn(payload)
            finally:
                with self._live_saves_lock:
                    pending.discard(thread)

        thread = threading.Thread(target=save, daemon=True, name="nexus-failed-turn")
        with self._live_saves_lock:
            if getattr(self, "_live_saves_closed", False):
                return
            pending = self.__dict__.setdefault("_pending_live_saves", set())
            pending.add(thread)
            thread.start()

    def _finish_live_saves(self, seconds: float = 1.0) -> None:
        with self._live_saves_lock:
            pending = list(getattr(self, "_pending_live_saves", ()))
        until = time.monotonic() + seconds
        for thread in pending:
            thread.join(max(0.0, until - time.monotonic()))

    def _bind_session_stream_emitter(self, app_handle: "AppHandle") -> None:
        """Bind live ObserveReader mutations to the latest desktop handle."""

        def notify(payload: dict[str, Any]) -> None:
            self._forward_delivery_status_to_streams(payload)
            if payload.get("op") == "upsert" and (payload.get("row") or {}).get("turnFailed"):
                # Nexus keeps no failed turn past its own end, and it ends with Lens.
                self._save_failed_turn(payload)
            # B1: transcript heads ride lens.nexus/transcripts.
            if route_session_mutation(self._lanes(), payload):
                return
            app_handle.emit(SESSION_STREAM_EVENT, payload)

        self._observers.set_on_mutation(notify)

    def _require_portable_session_write_auth(self, gateway: str) -> None:
        """Preserve the existing prompt write gate for the portable stream."""
        bearer = self._scoped_bearer(gateway)
        cookie, csrf = self._scoped_pair(gateway)
        if cookie and not csrf and not bearer:
            raise PluginCommandError(
                "signed-in session is missing its CSRF token — complete the "
                "Nexus sign-in again to refresh the nexus_human + nexus_csrf "
                "pair.",
                kind="user",
            )
        if not bearer and not (cookie and csrf):
            raise PluginCommandError(self._no_credentials_words(), kind="user")

    async def models(
        self, body: NexusSessionModelsArgs, app_handle: "AppHandle"
    ) -> NexusSessionModelCatalogResult:
        """Read the exact bound session catalog through the portable client."""
        client = await self._nexus()
        if (
            body.expected_gateway_url is not None
            and not _same_nexus(body.expected_gateway_url, client.configured_gateway)
        ):
            raise PluginCommandError(
                "session gateway no longer matches the captured gateway", kind="user"
            )
        bound = client.sessions.bind(
            agent_id=body.agent_id,
            session_id=body.session_id,
            name=body.name,
            **({"node": body.node} if body.node else {}),
        )
        try:
            catalog = await bound.models()
        except RuntimeError as err:
            raise PluginCommandError(str(err), kind="upstream") from err
        return NexusSessionModelCatalogResult.model_validate(catalog)

    async def configure_model(
        self, body: NexusConfigureModelArgs, app_handle: "AppHandle"
    ) -> NexusConfigureModelResult:
        """Configure one captured native session; never retry an uncertain mutation."""
        generation = self._session_source_generation
        client = await self._source_client(
            body.expected_gateway_url,
            expected_source_generation=generation,
        )
        if generation != self._session_source_generation:
            raise PluginCommandError(
                "Gateway source generation changed before mode switch", kind="stale"
            )
        bound = client.sessions.bind(
            agent_id=body.agent_id,
            session_id=body.session_id,
            name=body.name,
            **({"node": body.node} if body.node else {}),
        )
        try:
            result = await bound.configure_model(
                runtime_id=body.runtime_id, revision=body.revision, model_id=body.model_id,
                config_id=body.config_id, effort=body.effort, native_binding_id=body.native_binding_id,
            )
        except NexusModelConfigureRefused as exc:
            return NexusConfigureModelResult(
                status="rejected", method=None, errorCode=-32602,
                refusalReason="catalog_changed" if exc.catalog_changed else None,
            )
        except RuntimeError as error:
            raise PluginCommandError(
                "Native model configuration outcome is unknown", kind="upstream"
            ) from error
        if generation != self._session_source_generation:
            return NexusConfigureModelResult(status="unknown", method=result.method)
        return NexusConfigureModelResult.model_validate(result.model_dump(by_alias=True, exclude_unset=True))

    async def configure_option(
        self, body: NexusConfigureOptionArgs, app_handle: "AppHandle"
    ) -> NexusConfigureModelResult:
        """Set one exact-session option such as effort or mode; never retry."""
        generation = self._session_source_generation
        client = await self._source_client(
            body.expected_gateway_url,
            expected_source_generation=generation,
        )
        if generation != self._session_source_generation:
            raise PluginCommandError(
                "Gateway source generation changed before mode switch", kind="stale"
            )
        bound = client.sessions.bind(
            agent_id=body.agent_id,
            session_id=body.session_id,
            name=body.name,
            **({"node": body.node} if body.node else {}),
        )
        try:
            result = await bound.configure_option(
                runtime_id=body.runtime_id, revision=body.revision,
                config_id=body.config_id, value=body.value,
            )
        except NexusModelConfigureRefused as exc:
            return NexusConfigureModelResult(
                status="rejected", method=None, errorCode=-32602,
                refusalReason="catalog_changed" if exc.catalog_changed else None,
            )
        except RuntimeError as error:
            raise PluginCommandError(
                "Native option configuration outcome is unknown", kind="upstream"
            ) from error
        if generation != self._session_source_generation:
            return NexusConfigureModelResult(status="unknown", method=result.method)
        return NexusConfigureModelResult.model_validate(result.model_dump(by_alias=True, exclude_unset=True))

    async def fork_session(
        self, body: NexusForkSessionArgs, app_handle: "AppHandle"
    ) -> NexusSessionHistoryResult:
        """Non-destructively fork an exact Nexus session via ACP `session/fork` ."""
        client = (
            await self._source_client(body.expected_gateway_url)
            if body.expected_gateway_url
            else await self._client()
        )
        bound = client.sessions.bind(
            agent_id=body.agent_id,
            session_id=body.session_id,
            name=body.name,
            **({"node": body.node} if body.node else {}),
        )
        try:
            result = await bound.fork_session(
                message_id=body.message_id,
                message_ordinal=body.message_ordinal,
                native_message_id=body.native_message_id,
                native_turn_id=body.native_turn_id,
                cwd=body.cwd,
                label=body.label,
                mode=body.mode,
            )
        except Exception as error:
            raise PluginCommandError(str(error), kind="upstream") from error
        return NexusSessionHistoryResult.model_validate(result)

    async def rewind_session(
        self, body: NexusRewindSessionArgs, app_handle: "AppHandle"
    ) -> NexusSessionHistoryResult:
        """Rewind an exact Nexus session via `_nexus/session/rewind` (always forks)."""
        client = (
            await self._source_client(body.expected_gateway_url)
            if body.expected_gateway_url
            else await self._client()
        )
        bound = client.sessions.bind(
            agent_id=body.agent_id,
            session_id=body.session_id,
            name=body.name,
            **({"node": body.node} if body.node else {}),
        )
        try:
            result = await bound.rewind_session(
                message_id=body.message_id,
                message_ordinal=body.message_ordinal,
                native_message_id=body.native_message_id,
                native_turn_id=body.native_turn_id,
                target_prompt_text=body.target_prompt_text,
                steps_from_newest=body.steps_from_newest,
                context_only=body.context_only,
                reason=body.reason,
            )
        except Exception as error:
            raise PluginCommandError(str(error), kind="upstream") from error
        return NexusSessionHistoryResult.model_validate(result)

    _live_write_lock = threading.Lock()

    def _take_live_tail(self, reader: Any) -> tuple[list[dict[str, Any]], str | None, bool, str, int]:
        """What the reader has now, with its place in the order of saves. Taken together:
        a later number never belongs to an older state. The disk is written without the lock."""
        with self._live_write_lock:
            atomic = getattr(reader, "tail_with_stream_id", None)
            rows, stream_id, cleared = atomic() if callable(atomic) else (
                reader.tail(), getattr(reader, "last_stream_id", None), False)
            writer_id = getattr(self, "_live_writer_id", None)
            if not isinstance(writer_id, str) or not writer_id:
                writer_id = self._live_writer_id = uuid.uuid4().hex
            write_epoch = self._live_write_epoch = getattr(self, "_live_write_epoch", 0) + 1
            return rows, stream_id, cleared, writer_id, write_epoch

    def _will_await_cached_live_stream_id(
        self,
        url: str,
        agent_id: str | None,
        session_id: str | None,
        viewer: str | None,
        expected_node: str | None = None,
    ) -> bool:
        if not agent_id or not session_id:
            return False
        if getattr(self._cached_live_stream_id, "__func__", None) is not NexusBackend._cached_live_stream_id:
            return True
        if not viewer:
            return False
        lookup = getattr(self._observers, "lookup", None)
        if callable(lookup) and lookup(url, agent_id, session_id, expected_node) is not None:
            return False
        return getattr(getattr(self, "_host", None), "storage_dir", None) is not None

    async def _fence_observer_read(
        self,
        url: str,
        generation: str,
        viewer: str | None,
        auth: NexusAuth,
        *,
        check_source: bool,
        exact: bool,
    ) -> None:
        if check_source:
            await self._check_captured_source(url, auth)
        if generation != self._session_source_generation or (
            exact and self._channel_history_viewer(url) != viewer
        ):
            raise PluginCommandError(
                "Gateway or operator changed; discard stale session read",
                kind="user",
            )

    async def _cached_live_stream_id(
        self,
        url: str,
        agent_id: str | None,
        session_id: str | None,
        expected_node: str | None = None,
    ) -> str | None:
        if not agent_id or not session_id:
            return None
        viewer = self._channel_history_viewer(url)
        if not viewer:
            return None
        lookup = getattr(self._observers, "lookup", None)
        if callable(lookup) and lookup(url, agent_id, session_id, expected_node) is not None:
            return None
        storage_dir = getattr(getattr(self, "_host", None), "storage_dir", None)
        if storage_dir is None:
            return None
        scoped_viewer = self._scoped_lane_viewer(viewer, expected_node)
        try:
            return await asyncio.to_thread(
                lane_history.LaneHistoryStore(storage_dir, url, host_data=self._host_data()).live_stream_id,
                (scoped_viewer, agent_id, session_id),
            )
        except (OSError, sqlite3.Error, ValueError, TypeError):
            logger.exception("observed stream id read unavailable")
            return None

    async def _load_cached_unfinished_tools(
        self,
        url: str,
        viewer: str | None,
        agent_id: str | None,
        session_id: str | None,
        expected_node: str | None = None,
    ) -> tuple[dict[str, Any], ...]:
        if not viewer or not agent_id or not session_id:
            return ()
        lookup = getattr(self._observers, "lookup", None)
        if callable(lookup) and lookup(url, agent_id, session_id, expected_node) is not None:
            return ()
        storage_dir = getattr(getattr(self, "_host", None), "storage_dir", None)
        if storage_dir is None:
            return ()
        scoped_viewer = self._scoped_lane_viewer(viewer, expected_node)
        return await asyncio.to_thread(
            _cached_live_unfinished_tools,
            storage_dir,
            url,
            scoped_viewer,
            agent_id,
            session_id,
            self._host_data(),
        )

    async def switch_mode(
        self, body: NexusSwitchSessionModeArgs, app_handle: "AppHandle"
    ) -> NexusSwitchSessionModeResult:
        """Switch a live session between headed and headless transport modes."""
        generation = self._session_source_generation
        client = await self._source_client(
            body.expected_gateway_url,
            expected_source_generation=generation,
        )
        if generation != self._session_source_generation:
            raise PluginCommandError(
                "Gateway source generation changed before mode switch", kind="stale"
            )
        gateway = client.configured_gateway
        if not isinstance(gateway, str) or not gateway:
            raise PluginCommandError(
                "Nexus gateway is not configured for this session", kind="upstream"
            )
        self._require_portable_session_write_auth(gateway)
        bound = client.sessions.bind(
            agent_id=body.agent_id,
            session_id=body.session_id,
            name=body.name,
            **({"node": body.node} if body.node else {}),
        )
        try:
            result = await bound.switch_mode(body.mode)
        except (PluginCommandError, NexusUpstreamError) as error:
            status = getattr(error, "status_code", None)
            error_code = getattr(error, "error_code", None)
            if body.node and (
                status == 504
                or error_code == "peer_timeout"
                or isinstance(getattr(error, "__cause__", None), httpx.ReadTimeout)
            ):
                raise PluginCommandError(
                    "Timed out waiting for peer mode switch acknowledgement; "
                    "the mode switch may still have been dispatched on the remote session.",
                    kind="upstream",
                ) from error
            if status is None and isinstance(error, PluginCommandError):
                raise
            kind = (
                "busy"
                if status == 409
                else "unsupported"
                if status == 400
                else "forbidden"
                if status == 403
                else "not_found"
                if status == 404
                else "upstream"
            )
            raise PluginCommandError(str(error), kind=kind) from error
        except NexusError as error:
            raise PluginCommandError(str(error), kind=error.kind) from error
        if generation != self._session_source_generation:
            raise PluginCommandError(
                "Gateway source generation changed during mode switch", kind="stale"
            )
        return NexusSwitchSessionModeResult.model_validate(
            result.model_dump(by_alias=True, exclude_none=True)
        )

    async def _gateway_ws_auth(
        self, expected_gateway_url: str | None
    ) -> tuple[str, dict[str, str], tuple[str, ...], str | None, str | None, str | None]:
        portable = await self._nexus()
        url = portable.configured_gateway
        env_err = self._env_bearer_error(url)
        if env_err is not None:
            raise PluginCommandError(env_err, kind="auth")
        if (
            expected_gateway_url is not None
            and not _same_nexus(expected_gateway_url, url)
        ):
            raise PluginCommandError(
                "session gateway no longer matches the captured gateway", kind="user"
            )
        headers: dict[str, str] = {}
        bearer = self._scoped_bearer(url)
        if bearer:
            headers["Authorization"] = authorization_header(bearer)
        cookie, csrf = self._scoped_pair(url)
        protocols: tuple[str, ...] = ()
        if cookie and csrf:
            headers["Cookie"] = f"nexus_human={cookie}; nexus_csrf={csrf}"
            protocols = (f"nexus-csrf.{csrf}",)
        elif bearer:
            headers.pop("Cookie", None)
        elif cookie:
            raise PluginCommandError(
                "signed-in session is missing its CSRF token — complete the "
                "Nexus sign-in again to refresh the nexus_human + nexus_csrf "
                "pair.",
                kind="user",
            )
        else:
            raise PluginCommandError(self._no_credentials_words(), kind="user")
        return url, headers, protocols, bearer, cookie, csrf

    async def _session_reader(
        self,
        name: str,
        expected_session_id: str | None = None,
        expected_agent_id: str | None = None,
        *,
        expected_gateway_url: str | None = None,
        expected_node: str | None = None,
    ):
        """The authed observe reader for a session — the shared socket every
        inbound frame (input, command, commands.list) rides. Requires the
        human cookie: the gateway rejects cookie-less writes."""
        # Writable WS: inbound frames (input, command) are authed mutations.
        # Two lanes, in order: (1) the full nexus_human + nexus_csrf pair
        # MINTED BY this gateway (gateway-scoped — a foreign pair never rides
        # the handshake; zero ensure on mismatch, Maintainer dm m_3d674045) —
        # browsers can't set custom WS headers, so the CSRF twin rides as the
        # "nexus-csrf.<token>" subprotocol; (2) bearer-only local operator,
        # cookie-free — a stale nexus_human without its CSRF twin must NOT
        # select the browser-cookie lane (Maintainer, dm m_6284e5cc).
        url, headers, protocols, bearer, cookie, csrf = await self._gateway_ws_auth(
            expected_gateway_url
        )
        generation = self._session_source_generation
        if expected_session_id or expected_agent_id:
            captured_auth = NexusAuth(
                gateway=url, bearer=bearer, human_cookie=cookie, csrf_token=csrf
            )
            exact = bool(expected_agent_id and expected_session_id)
            viewer = self._channel_history_viewer(url) if exact else None
            will_await_cache = self._will_await_cached_live_stream_id(
                url, expected_agent_id, expected_session_id, viewer, expected_node
            )
            ensure_kwargs: dict[str, Any] = {
                "protocols": protocols,
                "expected_agent_id": expected_agent_id,
                **({"expected_node": expected_node} if expected_node else {}),
            }
            initial_last_stream_id = await self._cached_live_stream_id(
                url, expected_agent_id, expected_session_id, expected_node
            )
            initial_unfinished_tools = await self._load_cached_unfinished_tools(
                url, viewer, expected_agent_id, expected_session_id, expected_node
            )
            await self._fence_observer_read(
                url,
                generation,
                viewer,
                captured_auth,
                check_source=will_await_cache,
                exact=exact,
            )
            if initial_last_stream_id is not None:
                ensure_kwargs["initial_last_stream_id"] = initial_last_stream_id
            if initial_unfinished_tools:
                ensure_kwargs["initial_unfinished_tools"] = initial_unfinished_tools
            lookup = getattr(self._observers, "lookup", None)
            node_scope = {"expected_node": expected_node} if expected_node else {}
            existing = (
                lookup(url, expected_agent_id, expected_session_id, **node_scope)
                if exact and callable(lookup)
                else None
            )
            was_parked = True if existing is None else bool(getattr(existing, "parked", False))
            reader = self._observers.ensure(
                url,
                headers,
                name,
                expected_session_id,
                **ensure_kwargs,
            )
            if was_parked:
                mark_parked = getattr(reader, "mark_parked", None)
                if callable(mark_parked):
                    mark_parked()
            return reader
        reader = self._observers.ensure(url, headers, name, protocols=protocols)
        return reader

    def _schedule_observer_ensure_after_send(
        self,
        *,
        gateway: str,
        name: str,
        agent_id: str | None,
        session_id: str | None,
        node: str | None,
        generation: str,
    ) -> None:
        """Ensure an active ObserveReader exists for the session after a send so
        live delivery confirmations and replies stream to the sender even when
        another client (e.g. desktop) is on a different tab, minimized, or locked."""
        if not gateway or not agent_id or not session_id:
            return

        def _activate(reader: Any) -> None:
            note_send = getattr(reader, "note_send_activity", None)
            if callable(note_send):
                note_send()
                return
            mark_active = getattr(reader, "mark_active", None)
            if callable(mark_active):
                mark_active()

        lookup = getattr(self._observers, "lookup", None)
        if callable(lookup):
            existing = (
                lookup(gateway, agent_id, session_id, node)
                if node is not None
                else lookup(gateway, agent_id, session_id)
            )
            if existing is not None:
                _activate(existing)
                return

        async def _ensure() -> None:
            try:
                if generation != self._session_source_generation:
                    return
                reader = await self._session_reader(
                    name,
                    session_id,
                    agent_id,
                    expected_gateway_url=gateway,
                    expected_node=node,
                )
                if generation != self._session_source_generation:
                    return
                _activate(reader)
            except Exception:  # noqa: BLE001 — never disrupt a completed send
                logger.debug(
                    "background observer ensure after send skipped for %s/%s",
                    agent_id,
                    session_id,
                    exc_info=True,
                )

        try:
            asyncio.create_task(_ensure())
        except RuntimeError:
            # No running loop (e.g. sync unit harness)
            return

    @_timed_send
    async def prompt(
        self, body: NexusPromptArgs, app_handle: "AppHandle"
    ) -> NexusPromptOutcome | NexusPromptRejection:
        """Queue one exact-session turn through the portable client."""
        client_message_id = body.client_message_id or f"input_{uuid.uuid4().hex}"
        sent_at_ms = int(time.time() * 1000)
        selection = body.model_selection
        source_generation = self._session_source_generation
        try:
            self._bind_session_stream_emitter(app_handle)
            if selection is not None and selection.expected_session_id != body.session_id:
                raise PluginCommandError("configured prompt selection belongs to a different runtime session", kind="user")
            await self._follow_login(now=True)
            client = await self._nexus()
            gateway = client.configured_gateway
            if body.expected_gateway_url is not None and not _same_nexus(body.expected_gateway_url, str(gateway)):
                raise PluginCommandError("session gateway no longer matches the captured gateway", kind="user")
            if not isinstance(gateway, str) or not gateway:
                raise PluginCommandError("Nexus gateway is not configured for this session", kind="upstream")
            self._require_portable_session_write_auth(gateway)
            author = await self._typed_author(
                gateway,
                session_target(body.agent_id, body.session_id, getattr(body, "node", None)),
                body.message,
                action="human_prompt",
            )
            source_generation = client.sessions.source_generation
            body_node = getattr(body, "node", None)
            if not body_node:
                scope = self._submission_scope(gateway)
                journal = SubmissionJournal(self._host.storage_dir, host_data=self._host_data())
                fresh = journal.capture(scope, gateway, body.agent_id, body.session_id,
                                        body.name, client_message_id, "prompt", body.message,
                                        now=int(time.time() * 1000), allow_retry=body.retry,
                                        viewer=self._dismissal_viewer(gateway))
                if not fresh:
                    # The first process may have died before OR after enqueue.
                    # Neither case permits replaying the stored request.
                    _retry_suppressed()
                    return NexusPromptOutcome(disposition="ack_pending_uncertain",
                        sessionId=body.session_id, clientMessageId=client_message_id,
                        sourceGeneration=source_generation)
            bound = client.sessions.bind(
                agent_id=body.agent_id,
                session_id=body.session_id,
                name=body.name,
                **({"node": body_node} if body_node else {}),
            )
        except SubmissionConflict:
            _retry_suppressed()
            return NexusPromptOutcome(disposition="ack_pending_uncertain",
                sessionId=body.session_id, clientMessageId=client_message_id,
                sourceGeneration=source_generation)
        except PluginCommandError as error:
            return NexusPromptRejection(sessionId=body.session_id,
                clientMessageId=client_message_id, error=str(error))
        except Exception:
            logger.exception(
                "nexus.prompt local submission preparation failed for agent=%s session=%s client_message_id=%s",
                body.agent_id,
                body.session_id,
                client_message_id,
            )
            return NexusPromptRejection(sessionId=body.session_id,
                clientMessageId=client_message_id,
                error="Local submission preparation failed; no input was enqueued.")
        try:
            receipt = await bound.prompt(
                body.message,
                client_message_id=client_message_id,
                model_selection=selection,
                authorship=author.frame_fields(),
                **({"retry": True} if body.retry else {}),
                **body.voice_options(),
            )
        except RuntimeError as err:
            raise PluginCommandError(
                f"Nexus session prompt was rejected: {err}",
                kind="upstream",
            ) from err
        finally:
            close_bound = getattr(bound, "close", None)
            if callable(close_bound):
                try:
                    await close_bound()
                except Exception:  # noqa: BLE001
                    pass
        payload = (
            receipt.model_dump(by_alias=True)
            if hasattr(receipt, "model_dump")
            else receipt
        )
        try:
            self._validate_session_reply(payload, body.session_id, client_message_id)
            outcome = NexusPromptOutcome.model_validate(payload)
            if source_generation != self._session_source_generation:
                raise ValueError("session source changed")
            arrived = outcome.disposition == "acknowledged" and (
                outcome.receipt is None or outcome.receipt.state not in ("failed", "cancelled"))
            if arrived:
                self._note_message_for_questions(
                    app_handle,
                    body.message,
                    gateway=str(gateway),
                    sent_at_ms=sent_at_ms,
                    agent_id=body.agent_id,
                    agent_name=body.name,
                    session_id=body.session_id,
                )
            if outcome.disposition != "ack_pending_uncertain":
                if not body_node:
                    # Nexus has answered: from here on its events speak of this message.
                    self._note_arrival(journal, scope, client_message_id, _command_id_of(payload) or client_message_id)
                self._schedule_observer_ensure_after_send(
                    gateway=str(gateway),
                    name=body.name,
                    agent_id=body.agent_id,
                    session_id=body.session_id,
                    node=body_node,
                    generation=source_generation,
                )
            return outcome.model_copy(update={"source_generation": source_generation})
        except Exception:  # noqa: BLE001 — admission may already have happened
            return NexusPromptOutcome(
                disposition="ack_pending_uncertain", sessionId=body.session_id,
                clientMessageId=client_message_id, sourceGeneration=source_generation,
            )

    def _note_arrival(self, journal: SubmissionJournal, scope: str, client: str, command: str) -> None:
        """The reply does not wait for the disk. A note that gets lost costs one question later, no more."""

        async def note() -> None:
            try:
                await asyncio.to_thread(journal.settle, scope, {client: command})
            except Exception:  # noqa: BLE001: the message stays answered
                logger.exception("the arrival of a message could not be kept")

        notes = self.__dict__.setdefault("_arrival_notes", set())
        task = asyncio.create_task(note())
        notes.add(task)
        task.add_done_callback(notes.discard)

    def _submission_credential_scope(self, gateway: str) -> str:
        cookie, csrf = self._scoped_pair(gateway)
        return submission_scope(gateway, NexusAuth(
            bearer=self._scoped_bearer(gateway), human_cookie=cookie,
            csrf_token=csrf, gateway=gateway))

    def _submission_scope(self, gateway: str) -> str:
        """Who a submission inspection belongs to: this Gateway and its operator.

        Like ``_dismissal_viewer``, the proved local operator (name and project)
        keeps one stable inspection scope across restarts and token rotation so
        pending rows stay reconcilable instead of leaking across ephemeral token
        digests. Explicit credentials, or an operator whose identity is not
        proved, keep the narrower credential digest. Never exposed.
        """
        scope = getattr(self, "_control_scope", None)
        if (not self._has_explicit_credentials() and scope is not None
                and scope.gateway.rstrip("/") == gateway.rstrip("/")
                and scope.generation == self._session_source_generation):
            identity = self._control_auth.identity(scope)
            if identity is not None:
                return submission_viewer(gateway, ["local-operator", identity[0], identity[1]])
        return self._submission_credential_scope(gateway)

    def _dismissal_viewer(self, gateway: str) -> str:
        """Who a dismissal belongs to: this Gateway and its operator.

        The proved local operator (login and whoami: name and project) keeps
        their dismissals across restarts and token rotation; its access token
        is minted again on every start, so a credential digest never matched
        after a restart. Explicit credentials, or an operator whose identity
        is not proved, keep the narrower credential digest. Never exposed.
        """
        scope = getattr(self, "_control_scope", None)
        if (not self._has_explicit_credentials() and scope is not None and scope.gateway == gateway
                and scope.generation == self._session_source_generation):
            identity = self._control_auth.identity(scope)
            if identity is not None:
                return dismissal_viewer(gateway, ["local-operator", identity[0], identity[1]])
        return dismissal_viewer(gateway, ["credentials", self._submission_credential_scope(gateway)])

    async def queue_dismiss(
        self, body: NexusQueueDismissArgs, app_handle: "AppHandle"
    ) -> NexusQueueDismissResult:
        """Persist the user's acknowledgement only; never call a runtime mutation."""
        client = await self._nexus()
        gateway = client.configured_gateway
        generation = client.sessions.source_generation
        if gateway != body.gateway.rstrip("/") or generation != body.source_generation:
            raise PluginCommandError("Dismissal source changed", kind="user")
        self._require_portable_session_write_auth(gateway)
        viewer = self._dismissal_viewer(gateway)
        journal = SubmissionJournal(self._host.storage_dir, host_data=self._host_data())
        journal.dismiss(viewer, body.agent_id, body.session_id, body.command_id,
                        body.client_message_id, body.evidence, now=int(time.time() * 1000))
        selector = {"commandId": body.command_id, "evidence": body.evidence}
        if body.client_message_id is not None:
            selector["clientMessageId"] = body.client_message_id
        return NexusQueueDismissResult(sourceGeneration=generation,
            sessionId=body.session_id, dismissed=[selector])

    async def _dlq_mutation(self, body: NexusDlqArgs, action: str) -> NexusDlqMutationResult:
        portable = await self._nexus()
        gateway = portable.configured_gateway
        generation = portable.sessions.source_generation
        if gateway != body.gateway.rstrip("/") or generation != body.source_generation:
            raise PluginCommandError("Dead-letter source changed", kind="stale")
        self._require_portable_session_write_auth(gateway)
        client = await self._source_client(body.gateway, expected_source_generation=body.source_generation)
        try:
            if action == "retry":
                outcome = await client.dlq.retry(body.in_flight_id)
            else:
                outcome = await client.dlq.discard(body.in_flight_id)
        except NexusError as error:
            raise PluginCommandError(str(error) or f"Dead-letter {action} failed", kind=error.kind) from error
        if outcome["inFlightIds"] and body.in_flight_id not in outcome["inFlightIds"]:
            raise PluginCommandError("Nexus acknowledged a different dead-letter entry", kind="upstream")
        return NexusDlqMutationResult(sourceGeneration=generation, sessionId=body.session_id,
            inFlightId=body.in_flight_id, count=outcome["count"],
            unsupported=outcome.get("unsupported") is True)

    async def dlq_retry(
        self, body: NexusDlqArgs, app_handle: "AppHandle"
    ) -> NexusDlqMutationResult:
        """Requeue one dead-lettered prompt/steer under its original command id.
        wire: nexus.dlq_retry -> POST /api/v1/dlq/:inFlightId/retry"""
        return await self._dlq_mutation(body, "retry")

    async def dlq_discard(
        self, body: NexusDlqArgs, app_handle: "AppHandle"
    ) -> NexusDlqMutationResult:
        """Discard one dead-lettered prompt/steer at the source.
        wire: nexus.dlq_discard -> DELETE /api/v1/dlq/:inFlightId"""
        return await self._dlq_mutation(body, "discard")

    # -- rail unread marks (C35 rail rows) ---------------------------------------
    _RAIL_CACHE_CAPACITY = 256
    _RAIL_CONCURRENCY = 3

    def _read_viewer(self, gateway: str) -> tuple[str, str] | None:
        """(viewer key, operator name) for the PROVED local operator on this
        Gateway, else None. Read state belongs to a person, so explicit
        credentials or an unproved operator get no marks and record none."""
        scope = getattr(self, "_control_scope", None)
        if (self._has_explicit_credentials() or scope is None or scope.gateway != gateway
                or scope.generation != self._session_source_generation):
            return None
        identity = self._control_auth.identity(scope)
        if identity is None:
            return None
        return rail_marks.read_viewer(gateway, identity[0], identity[1]), identity[0]

    def _rail_current(self, gateway: str, auth: NexusAuth, generation: str, proved: tuple[str, str]):
        """The in-transaction check for a rail write: the same Gateway and
        credentials, the same source generation and the same proved operator
        as when the mark was captured."""
        def current() -> bool:
            scope = getattr(self, "_portable_scope", None)
            return (scope is not None and scope == (gateway, auth.bearer, auth.human_cookie, auth.csrf_token)
                    and generation == self._session_source_generation
                    and self._read_viewer(gateway) == proved)
        return current

    def _rail_cached(self, key: tuple[str, str], signal: str) -> dict | None:
        cached = self._rail_cache.get(key)
        if cached is None or cached[0] != signal:
            return None
        self._rail_cache.move_to_end(key)
        return cached[1]

    def _rail_remember(self, key: tuple[str, str], signal: str, mark: dict) -> None:
        self._rail_cache[key] = (signal, mark)
        self._rail_cache.move_to_end(key)
        while len(self._rail_cache) > self._RAIL_CACHE_CAPACITY:
            self._rail_cache.popitem(last=False)

    async def rail_unread(
        self, body: NexusRailUnreadArgs, app_handle: "AppHandle"
    ) -> NexusRailUnreadResult:
        """Unread marks for the rail's linked conversations on ONE Gateway.

        The Gateway has no unread feed. Lens keeps what the operator was last
        shown (``rail_seen``) and works each mark out here:
        - persisted + in-memory mark cache keyed by ``(viewer, key, signal)``
          so unchanged channels cost zero Gateway history reads even across
          restarts;
        - incremental forward-cursor ``after=encode_cursor(...)`` sync against
          ``ChannelHistoryStore`` when a channel's ``lastAt`` advances, with
          write-through persistence so opening the channel paints from cache;
        - bounded concurrent fan-out (``_RAIL_CONCURRENCY``) across both
          uncached channels and agent transcripts instead of sequential N+1.
        Unknown is reported as unknown, never zero. Everything is read through
        the client captured for ``expectedGatewayUrl``; if the Gateway,
        credentials or operator moved during the reads, the answer is refused."""
        client, gateway, auth = await self._captured_source(
            body.expected_gateway_url, mismatch="rail gateway no longer matches the captured gateway")
        generation = self._session_source_generation
        proved = self._read_viewer(gateway)
        marks: list[dict] = []
        if proved is None:
            reason = "operator identity not proved"
            marks = [{"kind": "thread", "name": name, **rail_marks.unknown(reason)} for name in body.threads]
            marks += [{"kind": "agent", "agentId": ref.agent_id, "sessionId": ref.session_id,
                       **rail_marks.unknown(reason)} for ref in body.agents]
            return NexusRailUnreadResult(gatewayUrl=gateway, marks=marks)
        viewer, operator = proved
        current = self._rail_current(gateway, auth, generation, proved)
        store = rail_marks.ReadMarks(self._host.storage_dir, host_data=self._host_data())
        try:
            since = store.viewer_since(viewer, now=_rail_now_ms(), current=current)
        except rail_marks.StaleReadMark:
            raise PluginCommandError("Gateway or operator changed; discard stale marks", kind="user") from None
        thread_keys = {
            name: rail_marks.thread_key(name)
            for name in body.threads
            if name != TICKET_UPDATES_CHANNEL
        }
        agent_keys = {(ref.agent_id, ref.session_id): rail_marks.agent_key(ref.agent_id, ref.session_id)
                      for ref in body.agents}
        anchors = store.anchors(viewer, [
            *(("thread", key) for key in thread_keys.values()),
            *(("agent", key) for key in agent_keys.values()),
        ])
        disk_cached = store.cached_marks(viewer, thread_keys.values()) if thread_keys else {}

        def first_sight(kind: str, key: str, anchor: dict | None) -> dict | None:
            # The rail's first sight of this conversation: a baseline, not a
            # read. Kept only where no anchor exists; None if not recorded.
            if anchor is None:
                return None
            try:
                return store.baseline(viewer, kind, key, anchor, now=_rail_now_ms(), current=current)
            except rail_marks.StaleReadMark:
                return None

        ch_viewer = self._channel_history_viewer(gateway)
        ch_current = (
            self._channel_history_current(gateway, auth, generation, ch_viewer)
            if ch_viewer is not None
            else None
        )
        ch_store = ChannelHistoryStore(self._host.storage_dir, host_data=self._host_data()) if ch_viewer is not None else None
        sem = asyncio.Semaphore(self._RAIL_CONCURRENCY)
        scope_key = (gateway, auth.bearer, auth.human_cookie, auth.csrf_token, generation)
        cache_updates: list[tuple[str, str, dict]] = []

        async def _load_listed() -> dict[str, int | None] | None:
            if not thread_keys:
                return None
            try:
                rows = (await self._list_threads_coalesced(client, scope_key)).threads
                counts: dict[str, int] = {}
                for row in rows:
                    counts[row.name] = counts.get(row.name, 0) + 1
                # A name listed twice is not one channel: neither is matched.
                return {row.name: row.last_at for row in rows if counts[row.name] == 1}
            except Exception:  # noqa: BLE001 - an unreadable list proves nothing
                # (a source change is refused once, after the reads, below)
                return None

        async def _check_agent(agent_id: str, session_id: str, key: str) -> dict:
            anchor = anchors.get(key)
            async with sem:
                try:
                    page = await self._gateway_session_transcript(NexusSessionTranscriptArgs(
                        name=agent_id, agentId=agent_id, sessionId=session_id,
                        expectedGatewayUrl=gateway, direction="before", limit=rail_marks.AGENT_PAGE_LIMIT),
                        with_status=False)
                    if anchor is None:
                        anchor = first_sight("agent", key, rail_marks.agent_baseline(page))
                    mark = rail_marks.agent_unread(page, anchor)
                except Exception:  # noqa: BLE001 - saved history unreadable: unknown
                    mark = rail_marks.unknown("saved history unreadable")
            return {"kind": "agent", "agentId": agent_id, "sessionId": session_id, **mark}

        # Run threads.list concurrently with all agent transcript checks.
        listed_task = asyncio.create_task(_load_listed())
        agent_tasks = [
            asyncio.create_task(_check_agent(agent_id, session_id, key))
            for (agent_id, session_id), key in agent_keys.items()
        ]
        listed = await listed_task

        async def _check_thread(name: str, key: str, last_at: int | None) -> dict:
            anchor = anchors.get(key)
            signal = json.dumps([last_at, anchor], sort_keys=True)
            mark = self._rail_cached((viewer, key), signal) if anchor is not None else None
            if mark is None and anchor is not None:
                disk_hit = disk_cached.get(key)
                if disk_hit is not None and disk_hit[0] == signal:
                    mark = disk_hit[1]
                    self._rail_remember((viewer, key), signal, mark)
            if mark is not None:
                return {"kind": "thread", "name": name, **mark}
            async with sem:
                try:
                    kept: list[dict[str, Any]] | None = None
                    if ch_store is not None and ch_viewer is not None:
                        try:
                            kept = await asyncio.to_thread(
                                ch_store.read, ch_viewer, name, limit=rail_marks.THREAD_PAGE_LIMIT
                            )
                        except Exception:  # noqa: BLE001 — unreadable copy falls back to Gateway
                            kept = None
                    entries: list[dict[str, Any]] | None = None
                    if (
                        isinstance(last_at, int)
                        and kept
                        and max(int(row.get("when", 0)) for row in kept) >= last_at
                    ):
                        entries = kept
                    else:
                        newest = kept[-1] if kept else None
                        newest_id = newest.get("messageId") if isinstance(newest, dict) else None
                        newest_when = newest.get("when") if isinstance(newest, dict) else None
                        if (
                            isinstance(last_at, int)
                            and isinstance(newest_id, str)
                            and newest_id
                            and type(newest_when) is int
                            and newest_when > 0
                        ):
                            # Incremental forward-cursor sync: fetch only newer messages.
                            page = await client.threads.history(
                                name,
                                limit=rail_marks.THREAD_PAGE_LIMIT,
                                after=encode_cursor(newest_when, newest_id),
                            )
                            delta = [entry.model_dump(by_alias=True) for entry in page.entries]
                            if all(is_after(e, newest_when, newest_id) for e in delta):
                                if len(delta) < rail_marks.THREAD_PAGE_LIMIT:
                                    entries = (kept + delta)[-rail_marks.THREAD_PAGE_LIMIT:]
                                    if ch_store is not None and ch_viewer is not None and ch_current is not None and delta:
                                        try:
                                            await asyncio.to_thread(
                                                ch_store.merge_after, ch_viewer, name, delta, current=ch_current
                                            )
                                        except Exception:  # noqa: BLE001 — keeping copy never fails read
                                            pass
                                else:
                                    # Full delta page: fetch authoritative newest window.
                                    page = await client.threads.history(name, limit=rail_marks.THREAD_PAGE_LIMIT)
                                    entries = [entry.model_dump(by_alias=True) for entry in page.entries]
                                    if ch_store is not None and ch_viewer is not None and ch_current is not None:
                                        try:
                                            await asyncio.to_thread(
                                                ch_store.reconcile_window,
                                                ch_viewer, name, entries,
                                                limit=rail_marks.THREAD_PAGE_LIMIT, current=ch_current,
                                            )
                                        except Exception:  # noqa: BLE001
                                            pass
                            else:
                                # Server returned full newest page (anchor gone or ?after= unsupported).
                                entries = delta
                                if ch_store is not None and ch_viewer is not None and ch_current is not None:
                                    try:
                                        await asyncio.to_thread(
                                            ch_store.reconcile_window,
                                            ch_viewer, name, entries,
                                            limit=rail_marks.THREAD_PAGE_LIMIT, current=ch_current,
                                        )
                                    except Exception:  # noqa: BLE001
                                        pass
                        else:
                            page = await client.threads.history(name, limit=rail_marks.THREAD_PAGE_LIMIT)
                            entries = [entry.model_dump(by_alias=True) for entry in page.entries]
                            if ch_store is not None and ch_viewer is not None and ch_current is not None:
                                try:
                                    await asyncio.to_thread(
                                        ch_store.reconcile_window,
                                        ch_viewer, name, entries,
                                        limit=rail_marks.THREAD_PAGE_LIMIT, current=ch_current,
                                    )
                                except Exception:  # noqa: BLE001
                                    pass
                    if anchor is None:
                        anchor = first_sight("thread", key, rail_marks.thread_baseline(entries, since))
                    mark = rail_marks.thread_unread(entries, anchor, operator,
                                                    limit=rail_marks.THREAD_PAGE_LIMIT)
                    if anchor is not None:
                        final_signal = json.dumps([last_at, anchor], sort_keys=True)
                        self._rail_remember((viewer, key), final_signal, mark)
                        if mark.get("state") in ("read", "unread"):
                            cache_updates.append((key, final_signal, mark))
                except Exception:  # noqa: BLE001 - history unreadable: unknown
                    mark = rail_marks.unknown("history unreadable")
            return {"kind": "thread", "name": name, **mark}

        tracked_thread_topics: list[str] = []
        thread_results: list[dict | asyncio.Task[dict]] = []
        for name in body.threads:
            if name == TICKET_UPDATES_CHANNEL:
                thread_results.append({"kind": "thread", "name": name, "state": "read"})
                continue
            key = thread_keys[name]
            if listed is None:
                thread_results.append({"kind": "thread", "name": name, **rail_marks.unknown("channel list unreadable")})
            elif name not in listed:
                thread_results.append({"kind": "thread", "name": name, **rail_marks.unknown("not on this Gateway")})
            else:
                tracked_thread_topics.append(f"sys.message.thread.{name}")
                thread_results.append(asyncio.create_task(_check_thread(name, key, listed[name])))

        for item in thread_results:
            marks.append(await item if isinstance(item, asyncio.Task) else item)
        for task in agent_tasks:
            marks.append(await task)

        await self._check_captured_source(gateway, auth)
        if generation != self._session_source_generation or self._read_viewer(gateway) != proved:
            raise PluginCommandError("Gateway or operator changed; discard stale marks", kind="user")
        if cache_updates:
            try:
                await asyncio.to_thread(
                    store.put_cached_marks, viewer, cache_updates, now=_rail_now_ms(), current=current
                )
            except rail_marks.StaleReadMark:
                raise PluginCommandError("Gateway or operator changed; discard stale marks", kind="user") from None
            except Exception:  # noqa: BLE001 — persisting cache never fails read
                logger.debug("rail_unread cache persist failed", exc_info=True)
        if tracked_thread_topics:
            try:
                self._ensure_captured_topics(
                    tracked_thread_topics, gateway, auth, app_handle
                )
            except Exception:  # noqa: BLE001 — unread marks still return if push subscribe fails
                logger.exception("rail_unread thread push subscription failed")
        return NexusRailUnreadResult(gatewayUrl=gateway, marks=marks)

    async def banner_silence_get(
        self, body: NexusEmptyArgs, app_handle: "AppHandle"
    ) -> NexusBannerSilenceResult:
        """the Lens-wide banner silence record every client of this
        host reads (desktop windows and the phone via the mobile peer)."""
        storage_dir = getattr(getattr(self, "_host", None), "storage_dir", None)
        if storage_dir is None:
            raise PluginCommandError("Banner silence storage unavailable", kind="upstream")
        store = BannerSilenceStore(storage_dir)
        return NexusBannerSilenceResult(entries=await asyncio.to_thread(store.read))

    async def banner_silence_set(
        self, body: NexusBannerSilenceSetArgs, app_handle: "AppHandle"
    ) -> NexusBannerSilenceResult:
        """merge silences/unsilences into the record; per kind the
        newer ``updatedAt`` wins. Returns the merged record."""
        storage_dir = getattr(getattr(self, "_host", None), "storage_dir", None)
        if storage_dir is None:
            raise PluginCommandError("Banner silence storage unavailable", kind="upstream")
        store = BannerSilenceStore(storage_dir)
        return NexusBannerSilenceResult(entries=await asyncio.to_thread(store.write, body.entries))

    async def rail_seen(
        self, body: NexusRailSeenArgs, app_handle: "AppHandle"
    ) -> NexusRailSeenResult:
        """Record what the operator was shown in one conversation, for the
        rail. Only for the proved local operator on the captured Gateway; the
        Gateway, credentials and operator are checked again inside the write
        transaction, and a mark never moves back to an older anchor."""
        _client, gateway, auth = await self._captured_source(
            body.expected_gateway_url, mismatch="rail gateway no longer matches the captured gateway")
        generation = self._session_source_generation
        proved = self._read_viewer(gateway)
        if proved is None:
            return NexusRailSeenResult(recorded=False, reason="operator identity not proved; nothing recorded")
        viewer, _operator = proved
        current = self._rail_current(gateway, auth, generation, proved)
        if body.kind == "thread":
            key = rail_marks.thread_key(body.name)
            anchor = {"messageId": body.message_id, "when": body.when}
        elif body.at_head:
            # Leaving a live agent chat: what it showed live is in the saved
            # history by now, so its current head is what was seen.
            key = rail_marks.agent_key(body.agent_id, body.session_id)
            try:
                page = await self._gateway_session_transcript(NexusSessionTranscriptArgs(
                    name=body.agent_id, agentId=body.agent_id, sessionId=body.session_id,
                    expectedGatewayUrl=gateway, direction="before", limit=1),
                    with_status=False)
            except Exception:  # noqa: BLE001 - saved history unreadable: nothing recorded
                return NexusRailSeenResult(recorded=False, reason="saved history unreadable; nothing recorded")
            head = rail_marks.agent_baseline(page)
            if head is None or head == rail_marks.ORIGIN:
                return NexusRailSeenResult(recorded=False, reason="no saved history; nothing recorded")
            anchor = head
        else:
            key = rail_marks.agent_key(body.agent_id, body.session_id)
            anchor = {"rootId": body.root_id, "revision": body.revision}

        try:
            rail_marks.ReadMarks(self._host.storage_dir, host_data=self._host_data()).record(
                viewer, body.kind, key, anchor, now=int(time.time() * 1000), current=current)
        except rail_marks.StaleReadMark:
            return NexusRailSeenResult(recorded=False, reason="Gateway or operator changed; nothing recorded")
        self._rail_cache.pop((viewer, key), None)
        return NexusRailSeenResult(recorded=True)

    async def inbox_marks(
        self, body: NexusInboxMarksArgs, app_handle: "AppHandle"
    ) -> NexusInboxMarksResult:
        """The lane inbox's read state for one agent chat (card), kept
        beside the rail marks for the same viewer: the captured Gateway and
        the proved local operator. The first ask records the inbox's first
        sight of the chat (what arrived before it is not new). No Gateway
        read; an unproved operator gets ``unknown`` and nothing is stored."""
        _client, gateway, auth = await self._captured_source(
            body.expected_gateway_url, mismatch="inbox gateway no longer matches the captured gateway")
        generation = self._session_source_generation
        proved = self._read_viewer(gateway)
        if proved is None:
            return NexusInboxMarksResult(gatewayUrl=gateway, state="unknown", reason="operator identity not proved")
        viewer, _operator = proved
        current = self._rail_current(gateway, auth, generation, proved)
        try:
            state = rail_marks.ReadMarks(self._host.storage_dir, host_data=self._host_data()).inbox(
                viewer, rail_marks.inbox_key(body.agent_id, body.session_id), now=_rail_now_ms(), current=current)
        except rail_marks.StaleReadMark:
            raise PluginCommandError("Gateway or operator changed; discard stale marks", kind="user") from None
        return NexusInboxMarksResult(gatewayUrl=gateway, state="known", **state)

    async def inbox_seen(
        self, body: NexusInboxSeenArgs, app_handle: "AppHandle"
    ) -> NexusRailSeenResult:
        """Record lane inbox items as opened or dismissed, for the proved
        local operator on the captured Gateway only; identity is checked
        again inside the write transaction."""
        _client, gateway, auth = await self._captured_source(
            body.expected_gateway_url, mismatch="inbox gateway no longer matches the captured gateway")
        generation = self._session_source_generation
        proved = self._read_viewer(gateway)
        if proved is None:
            return NexusRailSeenResult(recorded=False, reason="operator identity not proved; nothing recorded")
        viewer, _operator = proved
        current = self._rail_current(gateway, auth, generation, proved)
        try:
            rail_marks.ReadMarks(self._host.storage_dir, host_data=self._host_data()).inbox_mark(
                viewer, rail_marks.inbox_key(body.agent_id, body.session_id), body.items, body.state,
                now=_rail_now_ms(), current=current)
        except rail_marks.StaleReadMark:
            return NexusRailSeenResult(recorded=False, reason="Gateway or operator changed; nothing recorded")
        return NexusRailSeenResult(recorded=True)

    #: Sources read per inbox_times call (channels plus DM peers), entries per
    #: source read, and items read back one by one when no history held them.
    _INBOX_DIRECT_BATCH = 4
    _INBOX_TIME_SOURCES = 24
    _INBOX_TIME_PAGE = 200
    _INBOX_TIME_READS = 24
    _INBOX_SCOPE_PAGES = 8

    async def inbox_times(
        self, body: NexusInboxTimesArgs, app_handle: "AppHandle"
    ) -> NexusInboxTimesResult:
        """The Gateway's creation time of lane inbox items (card). The
        transcript carries none a restart can trust (a replayed live lane is
        stamped when Lens received it), so each id is dated once from the
        Gateway and kept beside the rail marks. Small updates read the missing
        IDs directly. Larger batches and undated IDs use the agent's scope
        history (GET /history?me=), then the histories its items came from,
        else by reading the message by id in the agent's scope. An id that cannot be dated is left out, never guessed."""
        client, gateway, auth = await self._captured_source(
            body.expected_gateway_url, mismatch="inbox gateway no longer matches the captured gateway")
        store = rail_marks.ReadMarks(self._host.storage_dir, host_data=self._host_data())
        wanted = {item.id: item for item in body.items}
        times = store.inbox_times(gateway, wanted, now=_rail_now_ms())
        missing = [item for item in body.items if item.id not in times]
        found: dict[str, int] = {}
        async def read_exact(message_id: str) -> None:
            try:
                message = await client.messages.read(message_id, me=body.owner)
            except Exception:  # Some older messages are visible only in scoped history.
                return
            if type(message.created_at) is int and message.created_at > 0:
                found[message_id] = message.created_at

        # Most arrivals introduce just one unknown timestamp. A point lookup
        # avoids fetching 200 previously seen messages for each new arrival.
        inbox_sem = asyncio.Semaphore(self._RAIL_CONCURRENCY)

        async def _bounded_read_exact(message_id: str) -> None:
            async with inbox_sem:
                await read_exact(message_id)

        tried_exact = set()
        if len(missing) <= self._INBOX_DIRECT_BATCH:
            for item in missing:
                tried_exact.add(item.id)
            if missing:
                await asyncio.gather(*(_bounded_read_exact(item.id) for item in missing))

        # For a cold bulk import: the agent's own scope, newest first, a page at a
        # time (one request covers its channels, its DMs and the Nexus
        # reports sent to it), until every wanted id is dated.
        before: int | None = None
        for _page in range(self._INBOX_SCOPE_PAGES):
            if all(item.id in found for item in missing):
                break
            try:
                page = await client.messages.scope_history(body.owner, limit=self._INBOX_TIME_PAGE, before=before)
            except Exception:  # noqa: BLE001 - not served: fall back below
                break
            whens = [entry.when for entry in page.entries if type(entry.when) is int and entry.when > 0]
            for entry in page.entries:
                if entry.message_id in wanted and type(entry.when) is int and entry.when > 0:
                    found[entry.message_id] = entry.when
            if len(page.entries) < self._INBOX_TIME_PAGE or not whens or (before is not None and min(whens) >= before):
                break
            before = min(whens)
        sources: list[tuple[str, str]] = []
        for item in [item for item in missing if item.id not in found]:
            source = ("thread", item.thread) if item.thread else ("dm", item.sender) if item.sender else None
            if source and source not in sources:
                sources.append(source)

        async def _read_source(kind: str, name: str) -> None:
            async with inbox_sem:
                try:
                    page = (await client.threads.history(name, limit=self._INBOX_TIME_PAGE) if kind == "thread"
                            else await client.messages.dm_history(name, me=body.owner, limit=self._INBOX_TIME_PAGE))
                except Exception:  # noqa: BLE001 - an unreadable history dates nothing
                    return
                for entry in page.entries:
                    if entry.message_id in wanted and type(entry.when) is int and entry.when > 0:
                        found[entry.message_id] = entry.when

        if sources:
            await asyncio.gather(*(_read_source(kind, name) for kind, name in sources[: self._INBOX_TIME_SOURCES]))
        remaining = [item.id for item in missing if item.id not in found and item.id not in tried_exact]
        if remaining:
            await asyncio.gather(*(_bounded_read_exact(mid) for mid in remaining[: self._INBOX_TIME_READS]))
        await self._check_captured_source(gateway, auth)
        store.keep_inbox_times(gateway, found, now=_rail_now_ms())
        return NexusInboxTimesResult(gatewayUrl=gateway, times={**times, **found})

    async def dm_recency(
        self, body: NexusDmRecencyArgs, app_handle: "AppHandle"
    ) -> NexusDmRecencyResult:
        """Read operator DM times once and return only requested roster members."""
        expected_gw = (body.expected_gateway_url or "").strip()
        if self._uses_bridge(expected_gw):
            raise PluginCommandError(
                "Local DM recency uses the Nexus SDK, not the Gateway",
                kind="user",
            )
        client, gateway, auth = await self._captured_source(
            body.expected_gateway_url, mismatch="dm gateway no longer matches the captured gateway")
        identity = self._channel_history_identity(gateway)
        me = identity[0] if identity and identity[0] else _local_operator_display_name()
        if not me:
            raise PluginCommandError("operator identity unknown; no DM times", kind="user")
        times = await client.messages.dm_recency(me)
        await self._check_captured_source(gateway, auth)
        return NexusDmRecencyResult(
            gatewayUrl=gateway, times={name: times[name] for name in body.names if name in times}
        )

    async def submission_recovery(
        self, body: NexusSubmissionRecoveryArgs, app_handle: "AppHandle"
    ) -> NexusSubmissionRecoveryResult:
        """Inspect original IDs. No request body is ever dispatched here."""
        if not body.agent_id or not body.session_id or not body.gateway:
            raise PluginCommandError("Recovery requires an exact Gateway, agent and session", kind="user")
        client = await self._nexus()
        gateway = client.configured_gateway
        if gateway != body.gateway.rstrip("/"):
            raise PluginCommandError("Recovery Gateway changed", kind="user")
        self._require_portable_session_write_auth(gateway)
        scope = self._submission_scope(gateway)
        generation = client.sessions.source_generation
        journal = SubmissionJournal(self._host.storage_dir, host_data=self._host_data())
        # What the chat has heard of meanwhile is not looked up. That never authorizes a send.
        known = {proof.client_message_id: proof.command_id for proof in body.reconciled}
        if known:
            await asyncio.to_thread(journal.settle, scope, known)
        found: dict[str, str] = {}
        tried = None
        ran_out = False
        entries = []
        selectors = [entry.model_dump(by_alias=True, exclude_none=True) for entry in body.queue_entries]
        deadline = _recovery_now() + _RECOVERY_READ_BUDGET_S
        # Bounded serial reads. The frontend backs off and resumes inspection;
        # no missing lookup is translated into rejected or safe-to-resend.
        for record in await asyncio.to_thread(journal.inspection_order, scope, body.agent_id, body.session_id, body.named):
            selectors.append({"commandId": record["commandId"] or record["clientMessageId"],
                              "clientMessageId": record["clientMessageId"]})
            entry = {key: record[key] for key in ("clientMessageId", "text", "createdAt", "operation")}
            entry.update(command=None, status="searching")
            try:
                remaining = deadline - _recovery_now()
                if remaining <= 0:
                    ran_out = True
                    raise TimeoutError("inspection budget exhausted")
                tried = record
                snapshot = await asyncio.wait_for(client.sessions.queue_snapshot(name=body.name,
                    agent_id=body.agent_id, session_id=body.session_id, gateway=gateway,
                    client_message_id=record["clientMessageId"]), min(_RECOVERY_QUERY_TIMEOUT_S, remaining))
                if generation != self._session_source_generation or scope != self._submission_scope(gateway):
                    raise PluginCommandError("Recovery authentication changed", kind="user")
                if snapshot.commands:
                    command = snapshot.commands[0]
                    if (len(snapshot.commands) != 1 or command.correlation_owned is not True
                            or command.session_id != body.session_id
                            or command.client_message_id != record["clientMessageId"]
                            or command.seq <= 0 or command.revision <= 0):
                        raise ValueError("invalid owned command lookup")
                    expected_mode = "queue" if record["operation"] == "prompt" else "redirect"
                    promoted = False
                    if (record["operation"] == "prompt" and command.mode == "redirect"
                            and record["commandId"] is None):
                        remaining = deadline - _recovery_now()
                        if remaining <= 0:
                            raise TimeoutError("inspection budget exhausted")
                        promoted = await asyncio.wait_for(client.sessions.prove_prompt_origin(
                            agent_id=body.agent_id, session_id=body.session_id, gateway=gateway,
                            client_message_id=record["clientMessageId"], command_id=command.command_id,
                            command_seq=command.seq, command_revision=command.revision),
                            min(_RECOVERY_QUERY_TIMEOUT_S, remaining))
                        if generation != self._session_source_generation or scope != self._submission_scope(gateway):
                            raise PluginCommandError("Recovery authentication changed", kind="user")
                    if record["commandId"] not in (None, command.command_id, record["clientMessageId"]):
                        raise ValueError("original command mapping changed")
                    if command.mode != expected_mode and record["commandId"] is None and not promoted:
                        entry["status"] = "operation_changed"
                    else:
                        if record["commandId"] is None:
                            found[record["clientMessageId"]] = command.command_id
                        body_node = getattr(body, "node", None)
                        reader = (
                            self._observers.lookup(gateway, body.agent_id, body.session_id, body_node)
                            if body_node is not None
                            else self._observers.lookup(gateway, body.agent_id, body.session_id)
                        )
                        if reader is not None and reader.source_generation == generation:
                            reader.reconcile_queue_snapshot(snapshot.model_dump(by_alias=True))
                        entry.update(command=command.model_dump(by_alias=True, exclude_none=True), status="accepted",
                                     lookupSequence=snapshot.seq, lookupRevision=snapshot.revision)
            except (PluginCommandError, NexusUpstreamError) as err:
                if is_session_not_retained_error(
                    getattr(err, "status_code", None),
                    error_code=getattr(err, "error_code", None),
                    body_text=getattr(err, "gateway_text", None) or str(err),
                ):
                    if generation != self._session_source_generation or scope != self._submission_scope(gateway):
                        raise PluginCommandError("Recovery authentication changed", kind="user") from err
                    return NexusSubmissionRecoveryResult(
                        sourceGeneration=generation,
                        sessionId=body.session_id,
                        entries=[],
                        dismissed=[],
                        sessionNotRetained=True,
                        retiredReason="session_not_retained",
                    )
                if isinstance(err, PluginCommandError):
                    raise
                entry["status"] = "unavailable"
            except asyncio.CancelledError:
                await asyncio.shield(asyncio.to_thread(journal.inspecting, scope, body.agent_id, body.session_id, record))
                raise
            except Exception:
                entry["status"] = "unavailable"
            entries.append(entry)
        if generation != self._session_source_generation or scope != self._submission_scope(gateway):
            raise PluginCommandError("Recovery authentication changed", kind="user")
        if found:
            await asyncio.to_thread(journal.settle, scope, found)
        if ran_out and tried is not None:
            # The next round starts after it: neither silence nor slow answers can hold up the others.
            await asyncio.to_thread(journal.inspecting, scope, body.agent_id, body.session_id, tried)
        return NexusSubmissionRecoveryResult(sourceGeneration=generation, sessionId=body.session_id, entries=entries,
            dismissed=await asyncio.to_thread(
                journal.dismissed, self._dismissal_viewer(gateway), body.agent_id, body.session_id, selectors))

    @staticmethod
    def _validate_session_reply(
        result, session_id, client_id, key="clientMessageId", *, required=True
    ):
        if result.get(key) != client_id or (
            (required or "sessionId" in result)
            and result.get("sessionId") != session_id
        ):
            raise PluginCommandError(
                "Nexus acknowledgement does not match the captured session and client identity",
                kind="upstream",
            )

    @_timed_send
    async def steer(
        self, body: NexusSteerArgs, app_handle: "AppHandle"
    ) -> NexusSteerResult | NexusPromptOutcome | NexusPromptRejection | NexusSteerRefused:
        """Journal the original redirect before attempting its one dispatch."""
        client_message_id = body.client_message_id or f"redirect_{uuid.uuid4().hex}"
        sent_at_ms = int(time.time() * 1000)
        generation = self._session_source_generation
        try:
            self._bind_session_stream_emitter(app_handle)
            await self._follow_login(now=True)
            client = await self._nexus()
            gateway = client.configured_gateway
            if body.expected_gateway_url is not None and not _same_nexus(body.expected_gateway_url, gateway):
                raise PluginCommandError("session gateway no longer matches the captured gateway", kind="user")
            self._require_portable_session_write_auth(gateway)
            author = await self._typed_author(
                gateway,
                session_target(body.agent_id, body.session_id, getattr(body, "node", None)),
                body.message,
                action="human_steer",
            )
            generation = client.sessions.source_generation
            scope = self._submission_scope(gateway)
            if not getattr(body, "node", None):
                fresh = SubmissionJournal(self._host.storage_dir, host_data=self._host_data()).capture(
                    scope, gateway, body.agent_id, body.session_id, body.name,
                    client_message_id, "steer", body.message, now=int(time.time() * 1000),
                )
                if not fresh:
                    _retry_suppressed()
                    return NexusPromptOutcome(disposition="ack_pending_uncertain",
                        sessionId=body.session_id, clientMessageId=client_message_id,
                        sourceGeneration=generation)
        except SubmissionConflict:
            _retry_suppressed()
            return NexusPromptOutcome(disposition="ack_pending_uncertain",
                sessionId=body.session_id, clientMessageId=client_message_id,
                sourceGeneration=generation)
        except PluginCommandError as error:
            return NexusPromptRejection(sessionId=body.session_id,
                clientMessageId=client_message_id,
                error=str(error))
        except Exception:
            logger.exception(
                "nexus.steer local redirect preparation failed for agent=%s session=%s client_message_id=%s",
                body.agent_id,
                body.session_id,
                client_message_id,
            )
            return NexusPromptRejection(sessionId=body.session_id,
                clientMessageId=client_message_id,
                error="Local redirect preparation failed; no input was enqueued.")
        try:
            result = await self._steer_attempt(
                body.model_copy(update={"client_message_id": client_message_id}), app_handle,
                gateway=gateway, scope=scope, generation=generation, author=author,
            )
            if generation != self._session_source_generation or scope != self._submission_scope(gateway):
                raise RuntimeError("redirect source changed")
            if result.accepted:
                self._note_message_for_questions(
                    app_handle,
                    body.message,
                    gateway=str(gateway),
                    sent_at_ms=sent_at_ms,
                    agent_id=body.agent_id,
                    agent_name=body.name,
                    session_id=body.session_id,
                )
            self._schedule_observer_ensure_after_send(
                gateway=str(gateway),
                name=body.name,
                agent_id=body.agent_id,
                session_id=body.session_id,
                node=getattr(body, "node", None),
                generation=generation,
            )
            return result
        except Exception as error:
            # After the dispatch boundary an error response alone is not proof
            # that the native interrupt/write did not happen. Only the refusal
            # Nexus keeps with its code is; everything else is inspected.
            if isinstance(error, _SteerMetNoTurn) and await self._refused_without_turn(
                    body, client_message_id, gateway=gateway, scope=scope, generation=generation):
                return NexusSteerRefused(sessionId=body.session_id, clientMessageId=client_message_id)
            return NexusPromptOutcome(disposition="ack_pending_uncertain",
                sessionId=body.session_id, clientMessageId=client_message_id,
                sourceGeneration=generation)

    async def _refused_without_turn(
        self, body: NexusSteerArgs, client_message_id: str, *, gateway: str, scope: str, generation: str,
    ) -> bool:
        """Whether Nexus's own record of this redirect says that no turn was running."""
        node = getattr(body, "node", None)
        try:
            client = await self._nexus()
            snapshot = await asyncio.wait_for(client.sessions.queue_snapshot(
                name=body.name or body.agent_id, agent_id=body.agent_id, session_id=body.session_id, gateway=gateway,
                client_message_id=client_message_id, **({"node": node} if node else {})), _RECOVERY_QUERY_TIMEOUT_S)
            if generation != self._session_source_generation or scope != self._submission_scope(gateway):
                return False
            [command] = snapshot.commands
            if (command.correlation_owned is not True or command.session_id != body.session_id
                    or command.client_message_id != client_message_id or command.mode != "redirect"
                    or command.state != "failed" or command.error_code != NO_TURN_RUNNING):
                return False
            if not node:
                SubmissionJournal(self._host.storage_dir, host_data=self._host_data()).accept(
                    scope, client_message_id, command.command_id)
            return True
        except Exception:  # noqa: BLE001 - without that record the outcome stays unknown
            return False

    async def _steer_attempt(
        self, body: NexusSteerArgs, app_handle: "AppHandle", *,
        gateway: str, scope: str, generation: str, author: TypedAuthor,
    ) -> NexusSteerResult:
        """Redirect now through the daemon-advertised harness adapter."""
        self._bind_session_stream_emitter(app_handle)
        body_node = getattr(body, "node", None)
        reader = await self._session_reader(
            body.name or body.agent_id, body.session_id, body.agent_id,
            **({"expected_gateway_url": body.expected_gateway_url} if body.expected_gateway_url is not None else {}),
            **({"expected_node": body_node} if body_node is not None else {}),
        )
        with _lease_reader(reader, self._observers):
            if generation != self._session_source_generation or scope != self._submission_scope(gateway):
                raise RuntimeError("redirect source changed before dispatch")
            client_message_id = (
                body.client_message_id or f"redirect_{uuid.uuid4().hex}"
            )
            try:
                reader.send_steer(
                    body.message,
                    client_message_id=client_message_id,
                    agent_id=body.agent_id,
                    authorship=author.frame_fields(),
                )
            except RuntimeError as err:
                raise PluginCommandError(
                    f"Nexus WebStream is not writable for {body.name}: {err}",
                    kind="upstream",
                ) from err
            deadline = time.monotonic() + _STEER_TIMEOUT_S
            deferred_timeout: dict[str, Any] | None = None
            while time.monotonic() < deadline:
                result = reader.steer_result(client_message_id)
                if result is not None:
                    self._validate_session_reply(result, body.session_id, client_message_id, required=result.get("t") == "steer.ack")
                if result is not None and result.get("t") == "steer.err":
                    if is_steer_acceptance_timeout(result):
                        deferred_timeout = result
                    else:
                        status = result.get("status")
                        refusal = _SteerMetNoTurn if is_active_turn_required_rejection(result) else PluginCommandError
                        raise refusal(
                            str(result.get("error") or "redirect was rejected"),
                            kind=(
                                "not_found"
                                if status == 404
                                else "unsupported"
                                if status in (405, 409, 422)
                                else "upstream"
                            ),
                        )
                elif result is not None:
                    try:
                        return NexusSteerResult.model_validate(result)
                    except Exception as err:  # noqa: BLE001 — malformed upstream wire
                        raise PluginCommandError(
                            "Nexus returned an invalid redirect acknowledgement "
                            f"for {body.name}",
                            kind="upstream",
                        ) from err
                if deferred_timeout is not None:
                    receipt = reader.command_receipt(client_message_id)
                    if is_completed_steer_receipt(receipt, client_message_id):
                        self._validate_session_reply(receipt, body.session_id, client_message_id, "clientId")
                        return NexusSteerResult(
                            sessionId=receipt.get("sessionId"),
                            accepted=True,
                            delivery="durable_receipt",
                            turnId=None,
                        )
                await asyncio.sleep(_COMMAND_POLL_INTERVAL_S)
            if deferred_timeout is not None:
                raise PluginCommandError(
                    str(deferred_timeout.get("error") or "redirect timed out"),
                    kind="upstream",
                )
            raise PluginCommandError(
                f"Nexus did not confirm the redirect for {body.name}; "
                "inspect the original submission before taking further action.",
                kind="upstream",
            )

    async def interrupt(
        self, body: NexusInterruptArgs, app_handle: "AppHandle"
    ) -> NexusInterruptResult:
        """Stop the active turn (visible session Stop). One frame; success
        requires BOTH the interrupt.ack and the completed caller-bound
        command.receipt — they race in either order (Reviewer m_f4fe3621), the
        receipt correlates by its clientId echo of our clientMessageId, and
        only state == "completed" is terminal success."""
        self._bind_session_stream_emitter(app_handle)
        body_node = getattr(body, "node", None)
        client_message_id = (
            body.client_message_id or f"interrupt_{uuid.uuid4().hex}"
        )
        rpc_started_mono = time.monotonic()
        backend_received_ts_ms = int(time.time() * 1000)
        clicked_at_ms = getattr(body, "client_clicked_at_ms", None)
        settled_diag = False
        admitted = False
        try:
            reader = await self._session_reader(
                body.name or body.agent_id, body.session_id, body.agent_id,
                **({"expected_gateway_url": body.expected_gateway_url} if body.expected_gateway_url is not None else {}),
                **({"expected_node": body_node} if body_node is not None else {}),
            )
            with _lease_reader(reader, self._observers):
                try:
                    reader.send_interrupt(
                        client_message_id=client_message_id,
                        agent_id=body.agent_id,
                    )
                except RuntimeError as err:
                    raise PluginCommandError(
                        f"Nexus WebStream is not writable for {body.name}: {err}",
                        kind="upstream",
                    ) from err
                admitted = True
                if clicked_at_ms is not None:
                    emit_stop_diag(
                        "ui_click",
                        client_message_id=client_message_id,
                        session_id=body.session_id,
                        node=body_node,
                        ts_ms=clicked_at_ms,
                        recorded_at_ms=backend_received_ts_ms,
                    )
                emit_stop_diag(
                    "backend_receive",
                    client_message_id=client_message_id,
                    session_id=body.session_id,
                    node=body_node,
                    ts_ms=backend_received_ts_ms,
                    mono_ms=rpc_started_mono * 1000.0,
                )
                deadline = time.monotonic() + _STEER_TIMEOUT_S
                ack: dict[str, Any] | None = None
                receipt: dict[str, Any] | None = None
                has_waiter = hasattr(reader, "register_interrupt_waiter") and hasattr(
                    reader, "unregister_interrupt_waiter"
                )
                wake_event = asyncio.Event() if has_waiter else None
                loop = asyncio.get_running_loop() if has_waiter else None
                if has_waiter:
                    reader.register_interrupt_waiter(client_message_id, loop, wake_event)
                try:
                    while time.monotonic() < deadline:
                        if wake_event is not None:
                            wake_event.clear()
                        if ack is None:
                            ack = reader.interrupt_result(client_message_id)
                        if ack is not None:
                            self._validate_session_reply(ack, body.session_id, client_message_id, required=ack.get("t") == "interrupt.ack")
                        if ack is not None and ack.get("t") == "interrupt.err":
                            status = ack.get("status")
                            err_kind = (
                                "not_found"
                                if status == 404
                                else "unsupported"
                                if status in (405, 409, 422)
                                else "upstream"
                            )
                            settled_diag = True
                            emit_stop_diag(
                                "rpc_settle",
                                client_message_id=client_message_id,
                                session_id=ack.get("sessionId") or body.session_id,
                                node=body_node,
                                ack_type="interrupt.err",
                                status=status if isinstance(status, int) and not isinstance(status, bool) else None,
                                interrupted=False,
                                kind=err_kind,
                                elapsed_ms=(time.monotonic() - rpc_started_mono) * 1000.0,
                            )
                            raise PluginCommandError(
                                str(ack.get("error") or "interrupt was rejected"),
                                kind=err_kind,
                            )
                        candidate = reader.command_receipt(client_message_id)
                        if candidate is not None and candidate.get("state") == "completed":
                            self._validate_session_reply(candidate, body.session_id, client_message_id, "clientId")
                            receipt = candidate
                        # Local sessions require BOTH interrupt.ack and the caller-bound
                        # completed command.receipt. Proxied peer interrupts synchronously
                        # await home /api/conversation/interrupt before sending interrupt.ack
                        # and emit no separate command.receipt (Talk-only wire contract).
                        if ack is not None and (receipt is not None or body_node is not None):
                            command_id = receipt.get("commandId") if receipt is not None else None
                            raw_interrupted = ack.get("interrupted")
                            diag_interrupted = (
                                raw_interrupted if isinstance(raw_interrupted, bool) else None
                            )
                            interrupted = raw_interrupted is True
                            settled_diag = True
                            emit_stop_diag(
                                "rpc_settle",
                                client_message_id=client_message_id,
                                session_id=ack.get("sessionId") or body.session_id,
                                node=body_node,
                                command_id=command_id,
                                state="completed",
                                interrupted=diag_interrupted,
                                kind="ok",
                                elapsed_ms=(time.monotonic() - rpc_started_mono) * 1000.0,
                            )
                            raw_held = ack.get("held")
                            raw_reason = ack.get("reason")
                            return NexusInterruptResult(
                                sessionId=ack.get("sessionId"),
                                interrupted=interrupted,
                                commandId=command_id,
                                held=raw_held if isinstance(raw_held, bool) else None,
                                reason=(
                                    raw_reason.strip()
                                    if isinstance(raw_reason, str) and raw_reason.strip()
                                    else None
                                ),
                            )
                        reader_stop = getattr(reader, "_stop", None)
                        if reader_stop is not None and reader_stop.is_set():
                            break
                        if wake_event is not None:
                            remaining = deadline - time.monotonic()
                            if remaining <= 0:
                                break
                            try:
                                await asyncio.wait_for(
                                    wake_event.wait(),
                                    timeout=min(_COMMAND_POLL_INTERVAL_S, remaining),
                                )
                            except asyncio.TimeoutError:
                                pass
                        else:
                            await asyncio.sleep(_COMMAND_POLL_INTERVAL_S)
                finally:
                    if has_waiter:
                        reader.unregister_interrupt_waiter(client_message_id, loop, wake_event)
                settled_diag = True
                emit_stop_diag(
                    "rpc_settle",
                    client_message_id=client_message_id,
                    session_id=body.session_id,
                    node=body_node,
                    interrupted=False,
                    kind="timeout",
                    elapsed_ms=(time.monotonic() - rpc_started_mono) * 1000.0,
                )
                raise PluginCommandError(
                    f"Nexus did not confirm the interrupt for {body.name}; retrying "
                    "the same client message id is safe.",
                    kind="upstream",
                )
        except BaseException:
            if admitted and not settled_diag:
                emit_stop_diag(
                    "rpc_settle",
                    client_message_id=client_message_id,
                    session_id=body.session_id,
                    node=body_node,
                    interrupted=False,
                    kind="error",
                    elapsed_ms=(time.monotonic() - rpc_started_mono) * 1000.0,
                )
            raise

    async def stop_diag(
        self, body: NexusStopDiagArgs, app_handle: "AppHandle"
    ) -> NexusStopDiagResult:
        """Diagnostic-only UI turnActive clear marker. Never throws."""
        has_owner = (
            body.has_observation_owner
            if body.has_observation_owner is not None
            else (
                bool(body.observation_owner.strip())
                if isinstance(body.observation_owner, str)
                else None
            )
        )
        is_remote = (
            body.is_remote
            if body.is_remote is not None
            else bool(isinstance(body.node, str) and body.node.strip())
        )
        emit_stop_diag(
            "ui_clear",
            client_message_id=body.client_message_id,
            session_id=body.session_id,
            is_remote=is_remote,
            ts_ms=body.cleared_at_ms,
            has_owner=has_owner,
            revision=body.observation_revision,
            turn_active=False,
            elapsed_ms=body.elapsed_ms,
            attribution=body.attribution,
            interrupted=body.interrupted,
        )
        return NexusStopDiagResult(recorded=True)

    async def queue_mutate(
        self, body: NexusQueueMutationArgs, app_handle: "AppHandle"
    ) -> NexusQueueMutationResult:
        """Apply one compare-and-set queue mutation over the mounted lane socket."""
        self._bind_session_stream_emitter(app_handle)
        body_node = getattr(body, "node", None)
        reader = await self._session_reader(
            body.name or body.agent_id, body.session_id, body.agent_id,
            **({"expected_gateway_url": body.expected_gateway_url} if body.expected_gateway_url is not None else {}),
            **({"expected_node": body_node} if body_node is not None else {}),
        )
        with _lease_reader(reader, self._observers):
            reader.send_queue_mutation(
                body.action,
                client_mutation_id=body.client_mutation_id,
                agent_id=body.agent_id,
                command_id=body.command_id,
                expected_revision=body.expected_revision,
                text=body.text,
                command_ids=body.command_ids,
                expected_revisions=[
                    revision.model_dump(by_alias=True)
                    for revision in body.expected_revisions
                ],
            )
            deadline = time.monotonic() + _STEER_TIMEOUT_S
            while time.monotonic() < deadline:
                result = reader.queue_mutation_result(body.client_mutation_id)
                if result is None:
                    await asyncio.sleep(_COMMAND_POLL_INTERVAL_S)
                    continue
                if result.get("t") == "queue.mutation.err":
                    self._validate_session_reply(result, body.session_id, body.client_mutation_id, "clientMutationId", required=False)
                    status = result.get("status")
                    raise PluginCommandError(
                        str(result.get("error") or "queue mutation was rejected"),
                        kind=(
                            "not_found"
                            if status == 404
                            else "user"
                            if status in (400, 409, 422)
                            else "upstream"
                        ),
                    )
                try:
                    self._validate_session_reply(result, body.session_id, body.client_mutation_id, "clientMutationId")
                    return NexusQueueMutationResult.model_validate(result)
                except Exception as err:  # noqa: BLE001 — malformed upstream wire
                    raise PluginCommandError(
                        "Nexus returned an invalid queue mutation acknowledgement",
                        kind="upstream",
                    ) from err
            raise PluginCommandError(
                "Nexus did not confirm the queue mutation; reconnect hydration "
                "will reconcile its durable state.",
                kind="upstream",
            )

    async def commands(
        self, body: NexusObserveArgs, app_handle: "AppHandle"
    ) -> NexusCommandCatalogResult:
        """Discover a session's structured command catalog over the websocket.
        wire: nexus.commands (SPEC-ws-full-command-access revision 1 §2). A gateway
        that predates the command surface never answers — that times out here
        and the composer stays pure passthrough (§13.6)."""
        self._bind_session_stream_emitter(app_handle)
        body_node = getattr(body, "node", None)
        reader = await self._session_reader(
            body.name, body.session_id, body.agent_id,
            **({"expected_gateway_url": body.expected_gateway_url} if body.expected_gateway_url is not None else {}),
            **({"expected_node": body_node} if body_node is not None else {}),
        )
        with _lease_reader(reader, self._observers):
            cached = reader.catalog()
            if cached is not None:
                # revision 1 catalog is static per harness — the first answer stays right.
                return NexusCommandCatalogResult.model_validate(cached)
            reader.send_commands_list()
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                catalog = reader.catalog()
                if catalog is not None:
                    return NexusCommandCatalogResult.model_validate(catalog)
                await asyncio.sleep(0.05)
            raise PluginCommandError(
                f"no command catalog for {body.name} — the gateway may predate "
                "the websocket command surface",
                kind="upstream",
            )

    def _configured_gateway(self) -> str | None:
        """Best-known configured or active Gateway URL without probing network."""
        storage = getattr(self._host, "storage", None)
        gateway_choice = None
        if storage is not None and hasattr(storage, "get"):
            stored_url = storage.get("gatewayUrl")
            if isinstance(stored_url, str) and stored_url.strip():
                return stored_url.strip()
            gateway_choice = storage.get("gatewayChoice")
        if gateway_choice not in ("manual", "auto"):
            env_url = os.environ.get("LENS_NEXUS_GATEWAY_URL")
            if isinstance(env_url, str) and env_url.strip():
                return env_url.strip()
        scope = getattr(self, "_portable_scope", None)
        if isinstance(scope, tuple) and scope and isinstance(scope[0], str) and scope[0].strip():
            return scope[0].strip()
        prior = getattr(self, "_last_gateway_selection", None)
        if (
            isinstance(prior, tuple)
            and len(prior) >= 2
            and isinstance(prior[1], tuple)
            and prior[1]
            and isinstance(prior[1][0], str)
            and prior[1][0].strip()
        ):
            return prior[1][0].strip()
        discovered = _gateway_discovery().get("url")
        if isinstance(discovered, str) and discovered.strip():
            return discovered.strip()
        legacy_path = _legacy_config_path()
        if legacy_path.is_file():
            try:
                legacy = json.loads(legacy_path.read_text())
            except (OSError, json.JSONDecodeError):
                return None
            if isinstance(legacy, dict):
                legacy_url = legacy.get("gatewayUrl")
                if isinstance(legacy_url, str) and legacy_url.strip():
                    return legacy_url.strip()
        return None

    async def session_skills(
        self, body: NexusSessionSkillsArgs, app_handle: "AppHandle | None" = None
    ) -> NexusSessionSkillsResult:
        """Read-only, local-gateway-scoped discovery of local skills and
        slash commands for a specific (harness, cwd, expectedGatewayUrl)."""
        normalized = normalize_harness(body.harness)
        configured_gateway = self._configured_gateway()
        if body.expected_gateway_url and not is_local_gateway_url(body.expected_gateway_url):
            effective_gateway_url = body.expected_gateway_url
        elif configured_gateway and not is_local_gateway_url(configured_gateway):
            effective_gateway_url = configured_gateway
        else:
            effective_gateway_url = body.expected_gateway_url or configured_gateway
        discovered = await asyncio.to_thread(
            discover_agent_skills,
            body.harness,
            body.cwd,
            effective_gateway_url,
        )
        return NexusSessionSkillsResult(
            harness=normalized,
            skills=[NexusAgentSkill.model_validate(item) for item in discovered],
        )

    async def command(
        self, body: NexusCommandArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Invoke one catalog command and wait for its terminal frame.
        wire: nexus.command (SPEC-ws-full-command-access revision 1 §3/§13.5).
        command.err raises; command.done ok=false raises; ok=true returns."""
        self._bind_session_stream_emitter(app_handle)
        if body.command != "send_now":
            return await self._run_session_command(body)

        def lane_busy() -> PluginCommandError:
            return PluginCommandError(
                "send now is already in progress for this agent; try again", kind="busy"
            )

        async def fenced(pending: asyncio.Task[NexusOkResult], generation: str) -> NexusOkResult:
            """One completion fence for every waiter: a late success or failure that belongs to a
            retired source reaches the caller as a neutral stale refusal, never the raw outcome."""
            def stale() -> PluginCommandError:
                return PluginCommandError(
                    "Lens switched operator while send now ran; check the agent's queue", kind="stale"
                )
            try:
                # Closing one seat must not release the lane or cancel other callers.
                result = await asyncio.shield(pending)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                if generation != self._session_source_generation:
                    raise stale() from error
                raise
            if generation != self._session_source_generation:
                raise stale()
            return result

        arrival_generation = self._session_source_generation
        gateway = body.expected_gateway_url
        reader = None
        overlapped: dict[tuple[str, str, str], tuple[str, asyncio.Task[NexusOkResult]]] = {}
        if gateway is None:
            # Legacy callers resolve the current Gateway first. Keep any send they overlapped while that
            # authenticated reader was being acquired (it may finish meanwhile; they still join it).
            overlapped = {
                lane: entry for lane, entry in self._send_now_inflight.items()
                if lane[1:] == (body.agent_id, body.session_id) and not entry[1].done()
            }
            reader = await self._session_command_reader(body)
            gateway = reader.gateway
        lane = (gateway.rstrip("/"), body.agent_id, body.session_id)

        current = overlapped.get(lane)
        live = self._send_now_inflight.get(lane)
        if live is not None and not live[1].done():
            current = live
        if current is not None:
            generation, pending = current
            if reader is None:
                # Authenticate a joining seat (with its own reader) before anything is shared.
                await self._session_command_reader(body)
            if generation != self._session_source_generation or generation != arrival_generation:
                # Admitted under an earlier source (operator/credentials changed): never share its
                # result or let it carry the new authority. The lane stays reserved; refuse neutrally.
                raise lane_busy()
            return await fenced(pending, generation)

        generation = arrival_generation
        if generation != self._session_source_generation:
            # Retired while the ambient reader was being acquired.
            raise PluginCommandError(
                "Lens switched operator before send now was sent; nothing was sent", kind="stale"
            )
        pending = asyncio.create_task(self._run_session_command(body, reader, generation))
        self._send_now_inflight[lane] = (generation, pending)

        def retire(done: asyncio.Task[NexusOkResult]) -> None:
            if (self._send_now_inflight.get(lane) or (None, None))[1] is done:
                self._send_now_inflight.pop(lane)
            # Retrieve failures even if every renderer stopped waiting.
            if not done.cancelled():
                done.exception()

        pending.add_done_callback(retire)
        return await fenced(pending, generation)

    async def _session_command_reader(self, body: NexusCommandArgs):
        body_node = getattr(body, "node", None)
        return await self._session_reader(
            body.name or body.agent_id, body.session_id, body.agent_id,
            **({"expected_gateway_url": body.expected_gateway_url} if body.expected_gateway_url is not None else {}),
            **({"expected_node": body_node} if body_node is not None else {}),
        )

    @staticmethod
    def _extract_command_error(result: dict[str, Any]) -> str:
        return next(
            (
                str(value).strip()
                for value in (
                    result.get("error"),
                    result.get("message"),
                    result.get("detail"),
                )
                if value is not None and str(value).strip()
            ),
            "command failed",
        )

    def _raise_if_command_failed(
        self,
        result: dict[str, Any],
        command: str,
        session_id: str | None,
        client_command_id: str,
    ) -> None:
        self._validate_session_reply(
            result, session_id, client_command_id, "clientCommandId", required=False
        )
        if result.get("t") == "command.done" and result.get("ok") is True:
            return
        error = self._extract_command_error(result)
        code = str(result.get("code") or "upstream_error")
        kind = (
            "user"
            if code in ("unknown_command", "invalid_args", "unauthorized")
            else "upstream"
        )
        raise PluginCommandError(f"nexus command /{command}: {error}", kind=kind)

    @staticmethod
    def _raise_command_timeout(
        reader: Any,
        command: str,
        target: str,
        client_command_id: str,
        timeout_s: float,
    ) -> None:
        acked = callable(getattr(reader, "command_acked", None)) and reader.command_acked(
            client_command_id
        )
        has_catalog = callable(getattr(reader, "catalog", None)) and reader.catalog() is not None
        timeout_label = int(timeout_s) if float(timeout_s).is_integer() else timeout_s
        if acked or has_catalog or command == "compact":
            detail = (
                f"nexus command /{command} timed out after {timeout_label}s "
                f"waiting for reply from {target}"
            )
        else:
            detail = (
                f"nexus command /{command} got no reply within {timeout_label}s — "
                "the gateway may predate the websocket command surface"
            )
        raise PluginCommandError(detail, kind="upstream")

    def _classify_compact_failure(self, result: dict[str, Any]) -> tuple[bool, str, str]:
        error = self._extract_command_error(result)
        code = str(result.get("code") or "upstream_error").strip().lower()
        lowered = error.lower()
        frame_type = str(result.get("t") or "")
        kind = "user" if code in ("unknown_command", "invalid_args", "unauthorized") else "upstream"
        if code in _COMPACT_UNCERTAIN_CODES or any(
            marker in lowered for marker in _COMPACT_UNCERTAIN_MARKERS
        ):
            return True, error, "upstream"
        if frame_type == "command.err" or (frame_type == "command.ack" and result.get("ok") is False):
            return False, error, kind
        if code in _COMPACT_AFFIRMATIVE_REFUSAL_CODES or any(
            marker in lowered for marker in _COMPACT_AFFIRMATIVE_REFUSAL_MARKERS
        ):
            return False, error, kind
        return True, error, "upstream"

    @staticmethod
    def _normalize_compact_node(node: str | None) -> str | None:
        if not isinstance(node, str):
            return None
        trimmed = node.strip()
        return trimmed or None

    @classmethod
    def _compact_scope_matches(
        cls,
        entry: dict[str, Any],
        *,
        generation: str,
        agent_id: str | None,
        session_id: str | None,
        expected_gateway_url: str | None,
        expected_node: str | None,
    ) -> bool:
        if (
            entry.get("generation") != generation
            or entry.get("agent_id") != agent_id
            or entry.get("session_id") != session_id
        ):
            return False
        if (
            expected_gateway_url is not None
            and entry.get("expected_gateway_url") is not None
            and not _same_nexus(entry["expected_gateway_url"], expected_gateway_url)
        ):
            return False
        if cls._normalize_compact_node(entry.get("node")) != cls._normalize_compact_node(
            expected_node
        ):
            return False
        return True

    def _record_compact_disposition(
        self,
        client_command_id: str,
        *,
        state: str,
        generation: str,
        agent_id: str | None,
        session_id: str | None,
        expected_gateway_url: str | None = None,
        expected_node: str | None = None,
        error: str | None = None,
        only_if_absent: bool = False,
        reader: Any | None = None,
    ) -> None:
        lock = getattr(self, "_compact_disposition_lock", None)
        dispositions = getattr(self, "_compact_dispositions", None)
        if dispositions is None:
            dispositions = self._compact_dispositions = OrderedDict()
        norm_node = self._normalize_compact_node(expected_node)
        reader_ref = None
        if reader is not None:
            try:
                reader_ref = weakref.ref(reader)
            except TypeError:
                reader_ref = None
        written = False
        def _apply() -> None:
            nonlocal written
            now = time.monotonic()
            expired = [
                cid
                for cid, row in list(dispositions.items())
                if "updated_at" in row and (now - float(row["updated_at"])) > _COMPACT_DISPOSITION_TTL_S
            ]
            for cid in expired:
                dispositions.pop(cid, None)
            if only_if_absent and client_command_id in dispositions:
                return
            existing = dispositions.get(client_command_id)
            if client_command_id not in dispositions:
                while len(dispositions) >= _COMPACT_DISPOSITION_LIMIT:
                    dispositions.popitem(last=False)
            dispositions[client_command_id] = {
                "state": state,
                "generation": generation,
                "agent_id": agent_id,
                "session_id": session_id,
                "expected_gateway_url": expected_gateway_url,
                "node": norm_node,
                "error": error,
                "updated_at": now,
                "reader_ref": reader_ref if reader_ref is not None else (existing.get("reader_ref") if existing else None),
            }
            dispositions.move_to_end(client_command_id)
            written = True
        if lock is None:
            _apply()
        else:
            with lock:
                _apply()
        if written:
            self._publish_compact_settled(
                client_command_id,
                state,
                session_id=session_id,
                agent_id=agent_id,
                error=error,
            )

    def _publish_compact_settled(
        self,
        client_command_id: str,
        state: str,
        *,
        session_id: str | None = None,
        agent_id: str | None = None,
        error: str | None = None,
    ) -> None:
        if state not in ("done", "refused", "uncertain", "unsubmitted"):
            return
        lanes_fn = getattr(self, "_lanes", None)
        lanes = lanes_fn() if callable(lanes_fn) else None
        if lanes is None:
            return
        status = "done" if state == "done" else ("refused" if state == "refused" else "uncertain")
        payload: dict[str, Any] = {
            "clientCommandId": client_command_id,
            "ok": status == "done",
            "status": status,
            "state": state,
        }
        if session_id:
            payload["sessionId"] = session_id
        if agent_id:
            payload["agentId"] = agent_id
        if error:
            payload["error"] = error
        slot_key = f"compact|{agent_id or session_id or 'lane'}"
        try:
            lanes.set_now("lens.nexus/agents", "compact.settled", slot_key, payload)
        except Exception:
            logger.exception("lens.nexus compact.settled publish failed for %s", client_command_id)

    def _update_compact_disposition_state(
        self,
        client_command_id: str,
        state: str,
        *,
        error: str | None = None,
    ) -> None:
        lock = getattr(self, "_compact_disposition_lock", None)
        dispositions = getattr(self, "_compact_dispositions", None)
        if dispositions is None:
            return
        published_meta: tuple[str | None, str | None, str | None] | None = None
        def _apply() -> None:
            nonlocal published_meta
            entry = dispositions.get(client_command_id)
            if entry is None:
                return
            if entry.get("state") in ("done", "refused"):
                return
            if state == "unsubmitted" and entry.get("state") in ("attempted", "uncertain"):
                return
            entry["state"] = state
            entry["updated_at"] = time.monotonic()
            if error is not None:
                entry["error"] = error
            dispositions.move_to_end(client_command_id)
            published_meta = (
                entry.get("session_id"),
                entry.get("agent_id"),
                entry.get("error"),
            )
        if lock is None:
            _apply()
        else:
            with lock:
                _apply()
        if published_meta is not None:
            self._publish_compact_settled(
                client_command_id,
                state,
                session_id=published_meta[0],
                agent_id=published_meta[1],
                error=published_meta[2],
            )

    def _mark_compact_attempted(self, client_command_id: str) -> None:
        lock = getattr(self, "_compact_disposition_lock", None)
        dispositions = getattr(self, "_compact_dispositions", None)
        if dispositions is None:
            return
        def _apply() -> None:
            entry = dispositions.get(client_command_id)
            if entry is None:
                return
            if entry.get("state") in ("queued", "unsubmitted"):
                entry["state"] = "attempted"
            entry["updated_at"] = time.monotonic()
            dispositions.move_to_end(client_command_id)
        if lock is None:
            _apply()
        else:
            with lock:
                _apply()

    def _get_compact_disposition(self, client_command_id: str) -> dict[str, Any] | None:
        lock = getattr(self, "_compact_disposition_lock", None)
        dispositions = getattr(self, "_compact_dispositions", None)
        if dispositions is None:
            return None
        def _lookup() -> dict[str, Any] | None:
            entry = dispositions.get(client_command_id)
            if entry is None:
                return None
            if "updated_at" in entry and (time.monotonic() - float(entry["updated_at"])) > _COMPACT_DISPOSITION_TTL_S:
                dispositions.pop(client_command_id, None)
                return None
            return dict(entry)
        if lock is None:
            return _lookup()
        with lock:
            return _lookup()

    def _is_compact_attempted_or_uncertain(self, client_command_id: str) -> bool:
        entry = self._get_compact_disposition(client_command_id)
        return bool(entry is not None and entry.get("state") in ("attempted", "uncertain"))

    def _record_compact_terminal_result(
        self,
        client_command_id: str,
        result: dict[str, Any],
        *,
        generation: str,
        agent_id: str | None,
        session_id: str | None,
        expected_gateway_url: str | None,
        expected_node: str | None,
    ) -> None:
        try:
            self._validate_session_reply(
                result, session_id, client_command_id, "clientCommandId", required=False
            )
        except Exception as err:
            self._record_compact_disposition(
                client_command_id,
                state="uncertain",
                generation=generation,
                agent_id=agent_id,
                session_id=session_id,
                expected_gateway_url=expected_gateway_url,
                expected_node=expected_node,
                error=str(err),
            )
            return
        if result.get("t") == "command.done" and result.get("ok") is True:
            self._record_compact_disposition(
                client_command_id,
                state="done",
                generation=generation,
                agent_id=agent_id,
                session_id=session_id,
                expected_gateway_url=expected_gateway_url,
                expected_node=expected_node,
            )
            return
        is_uncertain, error, _kind = self._classify_compact_failure(result)
        detail = f"nexus command /compact: {error}"
        self._record_compact_disposition(
            client_command_id,
            state="uncertain" if is_uncertain else "refused",
            generation=generation,
            agent_id=agent_id,
            session_id=session_id,
            expected_gateway_url=expected_gateway_url,
            expected_node=expected_node,
            error=detail,
        )

    def _settle_compact_result(
        self,
        result: dict[str, Any],
        session_id: str | None,
        client_command_id: str,
        timeout_ms: int,
        *,
        generation: str,
        agent_id: str | None,
        expected_gateway_url: str | None,
        expected_node: str | None = None,
        raise_on_refusal: bool,
    ) -> NexusCompactResult:
        self._validate_session_reply(
            result, session_id, client_command_id, "clientCommandId", required=False
        )
        if result.get("t") == "command.done" and result.get("ok") is True:
            self._record_compact_disposition(
                client_command_id,
                state="done",
                generation=generation,
                agent_id=agent_id,
                session_id=session_id,
                expected_gateway_url=expected_gateway_url,
                expected_node=expected_node,
            )
            return NexusCompactResult(
                ok=True,
                status="done",
                clientCommandId=client_command_id,
                timeoutMs=timeout_ms,
            )
        is_uncertain, error, kind = self._classify_compact_failure(result)
        detail = f"nexus command /compact: {error}"
        if is_uncertain:
            self._record_compact_disposition(
                client_command_id,
                state="uncertain",
                generation=generation,
                agent_id=agent_id,
                session_id=session_id,
                expected_gateway_url=expected_gateway_url,
                expected_node=expected_node,
                error=detail,
            )
            return NexusCompactResult(
                ok=False,
                status="uncertain",
                clientCommandId=client_command_id,
                timeoutMs=timeout_ms,
                error=detail,
            )
        self._record_compact_disposition(
            client_command_id,
            state="refused",
            generation=generation,
            agent_id=agent_id,
            session_id=session_id,
            expected_gateway_url=expected_gateway_url,
            expected_node=expected_node,
            error=detail,
        )
        if raise_on_refusal:
            raise PluginCommandError(detail, kind=kind)
        return NexusCompactResult(
            ok=False,
            status="refused",
            clientCommandId=client_command_id,
            timeoutMs=timeout_ms,
            error=detail,
        )

    def _pop_compact_pending(self, client_command_id: str) -> dict[str, Any] | None:
        pending = getattr(self, "_compact_pending", None)
        if pending is None:
            return None
        entry = pending.pop(client_command_id, None)
        if entry is not None:
            timer = entry.get("timer")
            if timer is not None:
                timer.cancel()
        return entry

    def _expire_compact_pending(self, client_command_id: str) -> None:
        entry = self._pop_compact_pending(client_command_id)
        if entry is None:
            return
        reader_ref = entry.get("reader_ref")
        reader = reader_ref() if callable(reader_ref) else entry.get("reader")
        was_attempted = self._is_compact_attempted_or_uncertain(client_command_id)
        buffers_released = bool(reader is not None and getattr(reader, "_buffers_released", False))
        if reader is not None:
            cancel_pending = getattr(reader, "cancel_pending_command", None)
            if callable(cancel_pending):
                was_attempted = bool(cancel_pending(client_command_id)) or was_attempted
            else:
                check_attempted = getattr(reader, "command_write_attempted", None)
                if callable(check_attempted) and check_attempted(client_command_id):
                    was_attempted = True
                clear_pending = getattr(reader, "clear_pending_command", None)
                if callable(clear_pending):
                    clear_pending(client_command_id)
        if was_attempted or reader is None or buffers_released:
            self._update_compact_disposition_state(client_command_id, "uncertain")
        else:
            self._update_compact_disposition_state(client_command_id, "unsubmitted")

    def _sweep_expired_compact_pending(self, now: float | None = None) -> None:
        pending = getattr(self, "_compact_pending", None)
        if not pending:
            return
        current = time.monotonic() if now is None else now
        expired_ids = [
            cid
            for cid, entry in list(pending.items())
            if current >= entry.get("expires_at", float("inf"))
        ]
        for cid in expired_ids:
            self._expire_compact_pending(cid)

    @staticmethod
    def _cancel_or_check_attempted(
        reader: Any,
        client_command_id: str,
        *,
        dispatched_at: float | None = None,
    ) -> bool:
        cancel_pending = getattr(reader, "cancel_pending_command", None)
        if callable(cancel_pending):
            attempted = bool(cancel_pending(client_command_id))
            return attempted or dispatched_at is not None
        check_attempted = getattr(reader, "command_write_attempted", None)
        attempted = bool(callable(check_attempted) and check_attempted(client_command_id))
        if not attempted:
            get_dispatched = getattr(reader, "command_dispatched_at", None)
            if callable(get_dispatched):
                attempted = get_dispatched(client_command_id) is not None
            else:
                # Synchronous fake readers write immediately on send_command.
                attempted = True
        clear_pending = getattr(reader, "clear_pending_command", None)
        if callable(clear_pending):
            clear_pending(client_command_id)
        return attempted or dispatched_at is not None

    def _record_compact_pending(
        self,
        client_command_id: str,
        *,
        reader: Any,
        submitted_at: float,
        agent_id: str,
        session_id: str,
        generation: str,
        expected_gateway_url: str | None = None,
        expected_node: str | None = None,
    ) -> None:
        self._sweep_expired_compact_pending(submitted_at)
        self._pop_compact_pending(client_command_id)
        while len(self._compact_pending) >= _COMPACT_PENDING_LIMIT:
            oldest = next(iter(self._compact_pending), None)
            if oldest is None:
                break
            self._expire_compact_pending(oldest)
        expiry_s = float(
            getattr(
                self,
                "_compact_pending_expiry_s",
                _SESSION_COMMAND_TIMEOUT_S + _COMPACT_COMMAND_TIMEOUT_S + 5.0,
            )
        )
        timer = None
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        if loop is not None:
            timer = loop.call_later(
                expiry_s, self._expire_compact_pending, client_command_id
            )
        try:
            reader_ref = weakref.ref(reader)
        except TypeError:
            reader_ref = None
        self._compact_pending[client_command_id] = {
            "reader_ref": reader_ref,
            "reader": None if reader_ref is not None else reader,
            "submitted_at": submitted_at,
            "expires_at": submitted_at + expiry_s,
            "agent_id": agent_id,
            "session_id": session_id,
            "expected_gateway_url": expected_gateway_url,
            "node": self._normalize_compact_node(expected_node),
            "generation": generation,
            "timer": timer,
        }

    async def _run_session_command(
        self, body: NexusCommandArgs, reader=None, generation: str | None = None
    ) -> NexusOkResult:
        if reader is None:
            reader = await self._session_command_reader(body)
        with _lease_reader(reader, self._observers):
            if generation is not None and generation != self._session_source_generation:
                # The operator source this action was taken under was retired while its reader was being
                # acquired: never send it with the replacement source's authority, and never retry it.
                raise PluginCommandError(
                    "Lens switched operator before send now was sent; nothing was sent", kind="stale"
                )
            client_command_id = body.client_command_id or uuid.uuid4().hex
            try:
                reader.send_command(
                    body.command,
                    args=body.args,
                    client_command_id=client_command_id,
                )
            except RuntimeError as err:
                raise PluginCommandError(
                    f"Nexus observe websocket is not writable for {body.name}: {err}",
                    kind="upstream",
                ) from err
            # Outlast the gateway's 10s command-intent timeout so a dead session
            # surfaces as its real error, not a silent maybe.
            deadline = time.monotonic() + _SESSION_COMMAND_TIMEOUT_S
            while time.monotonic() < deadline:
                result = reader.command_result(client_command_id)
                if result is not None:
                    self._raise_if_command_failed(
                        result, body.command, body.session_id, client_command_id
                    )
                    return NexusOkResult()
                await asyncio.sleep(0.05)
            self._raise_command_timeout(
                reader,
                body.command,
                body.name or body.agent_id,
                client_command_id,
                _SESSION_COMMAND_TIMEOUT_S,
            )

    async def compact(
        self, body: NexusCompactArgs, app_handle: "AppHandle"
    ) -> NexusCompactResult:
        """Trigger NATIVE context compaction on an agent session without
        blocking a Python bridge worker across Gateway's 120s budget.

        wire: nexus.compact -> `command` envelope {name:"compact"} on the
        session's AG-UI websocket; returns immediately with status="done" or
        status="pending" + clientCommandId for UI-driven polling via
        nexus.compact_status."""
        self._bind_session_stream_emitter(app_handle)
        body_node = getattr(body, "node", None)
        norm_node = self._normalize_compact_node(body_node)
        captured_generation = self._session_source_generation
        client_command_id = body.client_command_id or uuid.uuid4().hex
        if norm_node:
            def _record_remote_disp(state: str, error: str | None = None, *, only_if_absent: bool = False) -> None:
                self._record_compact_disposition(
                    client_command_id,
                    state=state,
                    generation=captured_generation,
                    agent_id=body.agent_id,
                    session_id=body.session_id,
                    expected_gateway_url=body.expected_gateway_url,
                    expected_node=norm_node,
                    error=error,
                    only_if_absent=only_if_absent,
                )

            try:
                if body.expected_gateway_url is not None:
                    _client, gateway, auth = await self._captured_source(
                        body.expected_gateway_url,
                        expected_source_generation=captured_generation,
                    )
                    captured_scope: tuple[str, NexusAuth] | None = (gateway, auth)
                else:
                    portable = await self._nexus()
                    gateway = portable.configured_gateway
                    if not isinstance(gateway, str) or not gateway:
                        raise PluginCommandError(
                            "Nexus gateway is not configured for this session", kind="upstream"
                        )
                    scope = getattr(self, "_portable_scope", None)
                    captured_scope = (
                        (gateway, NexusAuth(bearer=scope[1], human_cookie=scope[2], csrf_token=scope[3], gateway=gateway))
                        if scope and scope[0] == gateway
                        else None
                    )
                self._require_portable_session_write_auth(gateway)

                def _guard_source_generation() -> None:
                    if captured_generation != self._session_source_generation:
                        raise PluginCommandError(
                            "Gateway source generation changed before compact dispatch",
                            kind="stale",
                        )

                _guard_source_generation()
            except Exception as err:
                _record_remote_disp("unsubmitted", error=str(err), only_if_absent=True)
                raise

            payload: dict[str, Any] = {
                "agentId": body.agent_id,
                "expectedSessionId": body.session_id,
                "node": norm_node,
                **({"name": body.name} if body.name else {}),
            }
            try:
                data = await self._post_json(
                    "/api/conversation/compact",
                    payload,
                    timeout_s=_REMOTE_COMPACT_TIMEOUT_S,
                    expected_status=(200, 201),
                    captured_scope=captured_scope,
                    dispatch_guard=_guard_source_generation,
                )
            except PluginCommandError as err:
                status_code = getattr(err, "status_code", None)
                error_code = str(getattr(err, "error_code", None) or "").strip().lower()
                error_msg = str(getattr(err, "error_message", None) or err).lower()
                is_peer_timeout = (
                    isinstance(err.__cause__, httpx.ReadTimeout)
                    or status_code == 504
                    or error_code == "peer_timeout"
                )
                if is_peer_timeout:
                    detail = (
                        "Timed out waiting for peer compact acknowledgement; "
                        "compaction may still have been dispatched on the remote session."
                    )
                    _record_remote_disp("uncertain", error=detail)
                    raise PluginCommandError(detail, kind="upstream") from (err.__cause__ or err)
                is_unconfirmed_reply = (
                    error_code in ("binding_mismatch", "peer_response_invalid", "upstream_timeout")
                    or "unconfirmed" in error_msg
                    or "may still have been dispatched" in error_msg
                    or "missing authoritative binding headers" in error_msg
                )
                is_proved_pre_dispatch_refusal = (
                    isinstance(status_code, int)
                    and 400 <= status_code < 500
                    and status_code != 408
                    and not is_unconfirmed_reply
                )
                if is_proved_pre_dispatch_refusal:
                    _record_remote_disp("refused", error=str(err))
                elif getattr(err, "kind", None) == "stale":
                    _record_remote_disp("unsubmitted", error=str(err), only_if_absent=True)
                else:
                    _record_remote_disp("uncertain", error=str(err))
                raise
            if captured_generation != self._session_source_generation:
                detail = "Gateway source generation changed during compact"
                _record_remote_disp("uncertain", error=detail)
                raise PluginCommandError(detail, kind="stale")
            if not isinstance(data, dict) or data.get("ok") is not True:
                detail = "nexus remote compact did not return an accepted receipt"
                _record_remote_disp("refused", error=detail)
                raise PluginCommandError(detail, kind="upstream")
            inner = data.get("result")
            if isinstance(inner, dict):
                returned_sid = inner.get("sessionId")
                if isinstance(returned_sid, str) and returned_sid and returned_sid != body.session_id:
                    detail = f"nexus remote compact session mismatch: expected {body.session_id}, got {returned_sid}"
                    _record_remote_disp("uncertain", error=detail)
                    raise PluginCommandError(detail, kind="upstream")
                if inner.get("started") is False:
                    detail = "nexus remote compact was not started on the peer session"
                    _record_remote_disp("refused", error=detail)
                    raise PluginCommandError(detail, kind="upstream")
            _record_remote_disp("done")
            return NexusCompactResult(
                ok=True,
                status="done",
                clientCommandId=client_command_id,
                timeoutMs=int(_REMOTE_COMPACT_TIMEOUT_S * 1000),
            )
        try:
            reader = await self._session_reader(
                body.name or body.agent_id,
                body.session_id,
                body.agent_id,
                **({"expected_gateway_url": body.expected_gateway_url} if body.expected_gateway_url is not None else {}),
                **({"expected_node": body_node} if body_node is not None else {}),
            )
        except Exception as err:
            if body.client_command_id:
                self._record_compact_disposition(
                    client_command_id,
                    state="unsubmitted",
                    generation=captured_generation,
                    agent_id=body.agent_id,
                    session_id=body.session_id,
                    expected_gateway_url=body.expected_gateway_url,
                    expected_node=norm_node,
                    error=str(err),
                    only_if_absent=True,
                )
            raise
        with _lease_reader(reader, self._observers):
            if self._session_source_generation != captured_generation:
                detail = "Lens switched operator before compact was sent; nothing was sent"
                self._record_compact_disposition(
                    client_command_id,
                    state="unsubmitted",
                    generation=captured_generation,
                    agent_id=body.agent_id,
                    session_id=body.session_id,
                    expected_gateway_url=body.expected_gateway_url,
                    expected_node=norm_node,
                    error=detail,
                    only_if_absent=True,
                )
                raise PluginCommandError(detail, kind="stale")
            if getattr(reader, "_stop", None) and reader._stop.is_set():
                detail = f"Nexus observe websocket is not writable for {body.name}: observe websocket is stopped"
                self._record_compact_disposition(
                    client_command_id,
                    state="unsubmitted",
                    generation=captured_generation,
                    agent_id=body.agent_id,
                    session_id=body.session_id,
                    expected_gateway_url=body.expected_gateway_url,
                    expected_node=norm_node,
                    error=detail,
                    only_if_absent=True,
                )
                raise PluginCommandError(detail, kind="upstream")
            if hasattr(reader, "live") and not reader.live:
                thread = getattr(reader, "_thread", None)
                if thread is not None and thread.is_alive():
                    wait_deadline = time.monotonic() + 0.5
                    while not reader.live and not (getattr(reader, "_stop", None) and reader._stop.is_set()) and time.monotonic() < wait_deadline:
                        await asyncio.sleep(0.01)
                if not reader.live or (getattr(reader, "_stop", None) and reader._stop.is_set()):
                    detail = f"Nexus observe websocket is not writable for {body.name}: observe websocket is not live"
                    self._record_compact_disposition(
                        client_command_id,
                        state="unsubmitted",
                        generation=captured_generation,
                        agent_id=body.agent_id,
                        session_id=body.session_id,
                        expected_gateway_url=body.expected_gateway_url,
                        expected_node=norm_node,
                        error=detail,
                        only_if_absent=True,
                    )
                    raise PluginCommandError(detail, kind="upstream")
            generation = captured_generation
            self._record_compact_disposition(
                client_command_id,
                state="queued",
                generation=generation,
                agent_id=body.agent_id,
                session_id=body.session_id,
                expected_gateway_url=body.expected_gateway_url,
                expected_node=norm_node,
                reader=reader,
            )
            register_attempt = getattr(reader, "register_command_attempt_callback", None)
            if callable(register_attempt):
                register_attempt(client_command_id, self._mark_compact_attempted)
            register_result = getattr(reader, "register_command_result_callback", None)
            if callable(register_result):
                _gen = generation
                _aid = body.agent_id
                _sid = body.session_id
                _gw = body.expected_gateway_url
                _nd = norm_node
                register_result(
                    client_command_id,
                    lambda cid, ev, _g=_gen, _a=_aid, _s=_sid, _w=_gw, _n=_nd: self._record_compact_terminal_result(
                        cid,
                        ev,
                        generation=_g,
                        agent_id=_a,
                        session_id=_s,
                        expected_gateway_url=_w,
                        expected_node=_n,
                    ),
                )
            try:
                reader.send_command(
                    "compact",
                    args=None,
                    client_command_id=client_command_id,
                )
            except RuntimeError as err:
                detail = f"Nexus observe websocket is not writable for {body.name}: {err}"
                self._update_compact_disposition_state(
                    client_command_id, "unsubmitted", error=detail
                )
                raise PluginCommandError(detail, kind="upstream") from err
            if not callable(register_attempt):
                check_attempted = getattr(reader, "command_write_attempted", None)
                get_dispatched = getattr(reader, "command_dispatched_at", None)
                if callable(check_attempted):
                    if check_attempted(client_command_id):
                        self._mark_compact_attempted(client_command_id)
                elif callable(get_dispatched) and type(reader).command_dispatched_at is not ObserveReader.command_dispatched_at:
                    if get_dispatched(client_command_id) is not None:
                        self._mark_compact_attempted(client_command_id)
                else:
                    # Synchronous fake readers write immediately on send_command.
                    self._mark_compact_attempted(client_command_id)
            submitted_at = time.monotonic()
            result = reader.command_result(client_command_id)
            timeout_ms = int(_COMPACT_COMMAND_TIMEOUT_S * 1000)
            if result is not None:
                return self._settle_compact_result(
                    result,
                    body.session_id,
                    client_command_id,
                    timeout_ms,
                    generation=generation,
                    agent_id=body.agent_id,
                    expected_gateway_url=body.expected_gateway_url,
                    expected_node=norm_node,
                    raise_on_refusal=True,
                )
            self._record_compact_pending(
                client_command_id,
                reader=reader,
                submitted_at=submitted_at,
                agent_id=body.agent_id,
                session_id=body.session_id,
                generation=generation,
                expected_gateway_url=body.expected_gateway_url,
                expected_node=norm_node,
            )
            return NexusCompactResult(
                ok=True,
                status="pending",
                clientCommandId=client_command_id,
                timeoutMs=timeout_ms,
            )

    async def compact_status(
        self, body: NexusCompactStatusArgs, app_handle: "AppHandle"
    ) -> NexusCompactResult:
        """Non-blocking O(1) poll for an in-flight nexus.compact command.

        Anchors the 125s Gateway timeout to actual observe-WS dispatch time
        (never IPC queue time) and surfaces terminal daemon errors verbatim."""
        self._bind_session_stream_emitter(app_handle)
        target = body.name or body.agent_id
        self._sweep_expired_compact_pending()
        captured_generation = self._session_source_generation
        body_node = getattr(body, "node", None)
        norm_node = self._normalize_compact_node(body_node)
        pending = self._compact_pending.get(body.client_command_id)
        if pending is not None and not self._compact_scope_matches(
            pending,
            generation=captured_generation,
            agent_id=body.agent_id,
            session_id=body.session_id,
            expected_gateway_url=body.expected_gateway_url,
            expected_node=norm_node,
        ):
            if pending.get("generation") != captured_generation:
                self._pop_compact_pending(body.client_command_id)
            raise PluginCommandError(
                "Lens switched operator before compact completed", kind="stale"
            )
        disp_pre = self._get_compact_disposition(body.client_command_id)
        if disp_pre is not None and not self._compact_scope_matches(
            disp_pre,
            generation=captured_generation,
            agent_id=body.agent_id,
            session_id=body.session_id,
            expected_gateway_url=body.expected_gateway_url,
            expected_node=norm_node,
        ):
            raise PluginCommandError(
                "Lens switched operator before compact completed", kind="stale"
            )
        if norm_node is not None and disp_pre is not None:
            remote_timeout_ms = int(_REMOTE_COMPACT_TIMEOUT_S * 1000)
            state = disp_pre.get("state")
            if state == "done":
                return NexusCompactResult(
                    ok=True,
                    status="done",
                    clientCommandId=body.client_command_id,
                    timeoutMs=remote_timeout_ms,
                )
            if state in ("unsubmitted", "refused"):
                return NexusCompactResult(
                    ok=False,
                    status="refused",
                    clientCommandId=body.client_command_id,
                    timeoutMs=remote_timeout_ms,
                    error=disp_pre.get("error")
                    or f"nexus command /compact was not dispatched for {target}",
                )
            return NexusCompactResult(
                ok=False,
                status="uncertain",
                clientCommandId=body.client_command_id,
                timeoutMs=remote_timeout_ms,
                error=disp_pre.get("error")
                or f"Timed out waiting for peer compact acknowledgement for {target}",
            )
        reader = await self._session_reader(
            target,
            body.session_id,
            body.agent_id,
            **({"expected_gateway_url": body.expected_gateway_url} if body.expected_gateway_url is not None else {}),
            **({"expected_node": body_node} if body_node is not None else {}),
        )
        # Re-check exact session/generation/node AFTER awaiting _session_reader,
        # BEFORE reading any prior command_result or returning status.
        current_generation = self._session_source_generation
        reader_agent = getattr(reader, "expected_agent_id", None)
        reader_session = getattr(reader, "expected_session_id", None)
        reader_gateway = getattr(reader, "gateway", None) or getattr(reader, "_base_url", None)
        reader_node = getattr(reader, "expected_node", None)
        if (
            current_generation != captured_generation
            or (reader_agent is not None and reader_agent != body.agent_id)
            or (reader_session is not None and reader_session != body.session_id)
            or (
                body.expected_gateway_url is not None
                and isinstance(reader_gateway, str)
                and not _same_nexus(reader_gateway, body.expected_gateway_url)
            )
            or (
                norm_node is not None
                and reader_node is not None
                and self._normalize_compact_node(reader_node) != norm_node
            )
        ):
            if current_generation != captured_generation:
                self._pop_compact_pending(body.client_command_id)
            raise PluginCommandError(
                "Lens switched operator before compact completed", kind="stale"
            )
        pending = self._compact_pending.get(body.client_command_id)
        if pending is not None and not self._compact_scope_matches(
            pending,
            generation=current_generation,
            agent_id=body.agent_id,
            session_id=body.session_id,
            expected_gateway_url=body.expected_gateway_url,
            expected_node=norm_node,
        ):
            if pending.get("generation") != current_generation:
                self._pop_compact_pending(body.client_command_id)
            raise PluginCommandError(
                "Lens switched operator before compact completed", kind="stale"
            )
        timeout_ms = int(_COMPACT_COMMAND_TIMEOUT_S * 1000)

        def _saved_disposition_result() -> NexusCompactResult | None:
            disp = self._get_compact_disposition(body.client_command_id)
            if disp is None:
                return None
            if not self._compact_scope_matches(
                disp,
                generation=current_generation,
                agent_id=body.agent_id,
                session_id=body.session_id,
                expected_gateway_url=body.expected_gateway_url,
                expected_node=norm_node,
            ):
                raise PluginCommandError(
                    "Lens switched operator before compact completed", kind="stale"
                )
            state = disp.get("state")
            if state == "done":
                return NexusCompactResult(
                    ok=True,
                    status="done",
                    clientCommandId=body.client_command_id,
                    timeoutMs=timeout_ms,
                )
            if state in ("unsubmitted", "refused"):
                return NexusCompactResult(
                    ok=False,
                    status="refused",
                    clientCommandId=body.client_command_id,
                    timeoutMs=timeout_ms,
                    error=disp.get("error")
                    or f"nexus command /compact was not dispatched for {target}",
                )
            return None

        if pending is None:
            saved_terminal = _saved_disposition_result()
            if saved_terminal is not None:
                return saved_terminal
            result = reader.command_result(body.client_command_id)
            if result is None:
                disp_for_reader = self._get_compact_disposition(body.client_command_id)
                disp_reader_ref = disp_for_reader.get("reader_ref") if disp_for_reader else None
                disp_reader = disp_reader_ref() if callable(disp_reader_ref) else None
                if disp_reader is not None and disp_reader is not reader:
                    result = disp_reader.command_result(body.client_command_id)
            if result is not None:
                return self._settle_compact_result(
                    result,
                    body.session_id,
                    body.client_command_id,
                    timeout_ms,
                    generation=current_generation,
                    agent_id=body.agent_id,
                    expected_gateway_url=body.expected_gateway_url,
                    expected_node=norm_node,
                    raise_on_refusal=False,
                )
            saved_terminal = _saved_disposition_result()
            if saved_terminal is not None:
                return saved_terminal
            disp = self._get_compact_disposition(body.client_command_id)
            if disp is not None:
                return NexusCompactResult(
                    ok=False,
                    status="uncertain",
                    clientCommandId=body.client_command_id,
                    timeoutMs=timeout_ms,
                    error=disp.get("error")
                    or (
                        f"nexus command /compact status is unconfirmed for {target}; "
                        "observe reply was lost"
                    ),
                )
            return NexusCompactResult(
                ok=False,
                status="uncertain",
                clientCommandId=body.client_command_id,
                timeoutMs=timeout_ms,
                error=(
                    f"nexus command /compact status is unconfirmed for {target}; "
                    "observe state is unavailable"
                ),
            )
        reader_ref = pending.get("reader_ref")
        orig_reader = reader_ref() if callable(reader_ref) else pending.get("reader")
        saved_terminal = _saved_disposition_result()
        if saved_terminal is not None:
            self._pop_compact_pending(body.client_command_id)
            return saved_terminal
        if orig_reader is None:
            self._pop_compact_pending(body.client_command_id)
            detail = f"nexus command /compact: observe websocket disconnected for {target}"
            self._update_compact_disposition_state(
                body.client_command_id, "uncertain", error=detail
            )
            return NexusCompactResult(
                ok=False,
                status="uncertain",
                clientCommandId=body.client_command_id,
                timeoutMs=timeout_ms,
                error=detail,
            )
        result = orig_reader.command_result(body.client_command_id)
        if result is not None:
            self._pop_compact_pending(body.client_command_id)
            return self._settle_compact_result(
                result,
                body.session_id,
                body.client_command_id,
                timeout_ms,
                generation=current_generation,
                agent_id=body.agent_id,
                expected_gateway_url=body.expected_gateway_url,
                expected_node=norm_node,
                raise_on_refusal=False,
            )
        saved_terminal = _saved_disposition_result()
        if saved_terminal is not None:
            self._pop_compact_pending(body.client_command_id)
            return saved_terminal
        stopped = bool(getattr(orig_reader, "_stop", None) and orig_reader._stop.is_set())
        dropped = hasattr(orig_reader, "live") and not orig_reader.live
        if orig_reader is not reader or stopped or dropped:
            self._pop_compact_pending(body.client_command_id)
            saved_terminal = _saved_disposition_result()
            if saved_terminal is not None:
                return saved_terminal
            was_attempted = (
                self._cancel_or_check_attempted(orig_reader, body.client_command_id)
                or self._is_compact_attempted_or_uncertain(body.client_command_id)
                or bool(getattr(orig_reader, "_buffers_released", False))
            )
            detail = f"nexus command /compact: observe websocket disconnected for {target}"
            if was_attempted:
                self._update_compact_disposition_state(
                    body.client_command_id, "uncertain", error=detail
                )
                return NexusCompactResult(
                    ok=False,
                    status="uncertain",
                    clientCommandId=body.client_command_id,
                    timeoutMs=timeout_ms,
                    error=detail,
                )
            self._update_compact_disposition_state(
                body.client_command_id, "unsubmitted", error=detail
            )
            return NexusCompactResult(
                ok=False,
                status="refused",
                clientCommandId=body.client_command_id,
                timeoutMs=timeout_ms,
                error=detail,
            )
        get_dispatched = getattr(orig_reader, "command_dispatched_at", None)
        dispatched_at = get_dispatched(body.client_command_id) if callable(get_dispatched) else None
        if dispatched_at is not None:
            self._mark_compact_attempted(body.client_command_id)
        has_async_dispatch = isinstance(orig_reader, ObserveReader) or (
            callable(get_dispatched)
            and (
                bool(getattr(orig_reader, "_thread", None) and orig_reader._thread.is_alive())
                or type(orig_reader).command_dispatched_at is not ObserveReader.command_dispatched_at
            )
        )
        now = time.monotonic()
        if dispatched_at is None:
            if has_async_dispatch:
                if now >= pending["submitted_at"] + _SESSION_COMMAND_TIMEOUT_S:
                    self._pop_compact_pending(body.client_command_id)
                    saved_terminal = _saved_disposition_result()
                    if saved_terminal is not None:
                        return saved_terminal
                    was_attempted = (
                        self._cancel_or_check_attempted(orig_reader, body.client_command_id)
                        or self._is_compact_attempted_or_uncertain(body.client_command_id)
                        or bool(getattr(orig_reader, "_buffers_released", False))
                    )
                    detail = (
                        f"nexus command /compact could not be dispatched on observe websocket for {target} "
                        f"within {int(_SESSION_COMMAND_TIMEOUT_S)}s"
                    )
                    if was_attempted:
                        self._update_compact_disposition_state(
                            body.client_command_id, "uncertain", error=detail
                        )
                        return NexusCompactResult(
                            ok=False,
                            status="uncertain",
                            clientCommandId=body.client_command_id,
                            timeoutMs=timeout_ms,
                            error=detail,
                        )
                    self._update_compact_disposition_state(
                        body.client_command_id, "unsubmitted", error=detail
                    )
                    return NexusCompactResult(
                        ok=False,
                        status="refused",
                        clientCommandId=body.client_command_id,
                        timeoutMs=timeout_ms,
                        error=detail,
                    )
                return NexusCompactResult(
                    ok=True,
                    status="pending",
                    clientCommandId=body.client_command_id,
                    timeoutMs=timeout_ms,
                )
            dispatched_at = pending["submitted_at"]
        if now >= dispatched_at + _COMPACT_COMMAND_TIMEOUT_S:
            self._pop_compact_pending(body.client_command_id)
            saved_terminal = _saved_disposition_result()
            if saved_terminal is not None:
                return saved_terminal
            was_attempted = (
                self._cancel_or_check_attempted(
                    orig_reader,
                    body.client_command_id,
                    dispatched_at=dispatched_at,
                )
                or self._is_compact_attempted_or_uncertain(body.client_command_id)
                or bool(getattr(orig_reader, "_buffers_released", False))
            )
            timeout_label = (
                int(_COMPACT_COMMAND_TIMEOUT_S)
                if float(_COMPACT_COMMAND_TIMEOUT_S).is_integer()
                else _COMPACT_COMMAND_TIMEOUT_S
            )
            detail = (
                f"nexus command /compact timed out after {timeout_label}s "
                f"waiting for reply from {target}"
            )
            if was_attempted:
                self._update_compact_disposition_state(
                    body.client_command_id, "uncertain", error=detail
                )
                return NexusCompactResult(
                    ok=False,
                    status="uncertain",
                    clientCommandId=body.client_command_id,
                    timeoutMs=timeout_ms,
                    error=detail,
                )
            self._update_compact_disposition_state(
                body.client_command_id, "unsubmitted", error=detail
            )
            return NexusCompactResult(
                ok=False,
                status="refused",
                clientCommandId=body.client_command_id,
                timeoutMs=timeout_ms,
                error=detail,
            )
        return NexusCompactResult(
            ok=True,
            status="pending",
            clientCommandId=body.client_command_id,
            timeoutMs=timeout_ms,
        )

    async def send_now(
        self, body: NexusSendNowArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Release all native queued input on the exact session (Claude
        Ctrl+X Ctrl+S, agy Alt+M) through its `send_now` command envelope.

        Each input is delivered when its matching native user_input arrives."""
        body_node = getattr(body, "node", None)
        return await self.command(
            NexusCommandArgs(name=body.name, agentId=body.agent_id, sessionId=body.session_id, command="send_now",
                **({"expectedGatewayUrl": body.expected_gateway_url} if body.expected_gateway_url is not None else {}),
                **({"node": body_node} if body_node is not None else {})), app_handle
        )

    async def rename_agent(
        self, body: NexusRenameAgentArgs, app_handle: "AppHandle"
    ) -> NexusRenameAgentResult:
        """Rename one durable Nexus identity through daemon ``admin.rename``.

        Lens supplies the stable ``a_*`` identity (or exact ``s_*`` fallback),
        never a mutable display name. The daemon remains the sole authority for
        uniqueness and atomic identity/session reference updates.
        wire: nexus.rename_agent -> daemon command ``admin.rename``, as the Lens program
        """
        source = body.source.strip()
        target = body.new_name.strip()
        if not source or not target:
            raise PluginCommandError(
                "agent rename requires a stable source and non-empty name",
                kind="user",
            )
        if getattr(self, "_local_bridge_mode", False) and not self._is_remote_gateway_override():
            start_gen = self._ensure_local_bridge_read_source()
            try:
                endpoint = _daemon_ipc.read_daemon_ipc_endpoint()
                payload = await _daemon_ipc.send_daemon_ipc_command(
                    endpoint,
                    kind="admin.rename",
                    params={"source": source, "target": target},
                    idempotency_key=f"rename:{uuid.uuid4().hex}",
                    before_write=lambda: self._ensure_local_bridge_read_source(start_gen=start_gen),
                )
            except _daemon_ipc.DaemonIpcUnavailable as err:
                raise PluginCommandError(str(err), kind="unavailable") from None
            except _daemon_ipc.DaemonIpcCommandRefused as err:
                raise PluginCommandError(str(err), kind="user") from None
            except _daemon_ipc.DaemonIpcCommandUncertain as err:
                raise PluginCommandError(str(err), kind="upstream") from None
            self._ensure_local_bridge_read_source(start_gen=start_gen)
            try:
                result = NexusRenameAgentResult.model_validate(payload)
            except ValueError as error:
                raise PluginCommandError(
                    "Local Nexus daemon returned an invalid rename payload",
                    kind="upstream",
                ) from error
        else:
            try:
                payload = await _daemon_ipc.rename_agent(source, target)
            except _daemon_ipc.DaemonIpcUnavailable as error:
                raise PluginCommandError(str(error), kind="upstream") from None
            result = NexusRenameAgentResult.model_validate(payload)
        for ref in {source, result.agent_id, result.previous, result.name}:
            if isinstance(ref, str) and ref.strip():
                self._invalidate_affordance_cache(agent_ref=ref.strip(), reason="rename_agent")
        if result.previous and result.previous != result.name:
            self._observers.rename(
                result.previous,
                result.name,
                expected_agent_id=result.agent_id,
            )
        return result

    async def set_agent_job_role(
        self, body: NexusSetAgentJobRoleArgs, app_handle: "AppHandle"
    ) -> NexusSetAgentJobRoleResult:
        """Persist or clear neutral metadata.role without touching Gateway auth role.

        When `project` is specified, updates only that project's membership in
        `AgentConfigStore` (never clobbering global `metadata.role` for a
        non-default project) and syncs the agent's multi-project launchConfig.
        """
        from .agent_config import (
            ProjectMemberRoleConflict,
            _validate_role_id,
            _validate_scope_segment,
        )

        target_ref = body.agent_ref.strip()
        if not target_ref:
            raise PluginCommandError("agentRef must not be empty", kind="user")
        clean = body.job_role.strip() if isinstance(body.job_role, str) else ""
        raw_project = body.project.strip() if isinstance(body.project, str) and body.project.strip() else None
        canonical_project = (
            (self._resolve_canonical_project_id(raw_project) or raw_project)
            if raw_project
            else None
        )
        # Validate agent, project, and role identifiers BEFORE either remote metadata
        # or local AgentConfigStore writes so invalid input never leaves partial state.
        try:
            target_ref = _validate_scope_segment(target_ref, "agentId")
            if canonical_project is not None:
                canonical_project = _validate_scope_segment(canonical_project, "project id")
            clean_role = _validate_role_id(clean) if clean else None
        except ValueError as error:
            raise PluginCommandError(str(error), kind="user") from error

        # Always validate and pin expectedGatewayUrl / source generation BEFORE any local
        # or remote write — including secondary-project edits that skip global metadata.role.
        expected_gw = (body.expected_gateway_url or "").strip()
        uses_bridge = self._uses_bridge(expected_gw)
        pinned_gen: int | None = None
        pinned_client: Any = None
        pinned_scope: tuple[str, NexusAuth] | None = None
        if uses_bridge:
            pinned_gen = self._ensure_local_bridge_read_source()
        else:
            pinned_client = await self._source_client(body.expected_gateway_url)
            pinned_gen = getattr(self, "_session_source_generation", None)
            if getattr(pinned_client, "configured_gateway", None):
                pinned_scope = (pinned_client.configured_gateway, pinned_client.auth)

        store = self._agent_config_store()
        prev_default: str | None = None
        should_patch_global_metadata = True
        if canonical_project is not None and store is not None:
            prev_snap = store.snapshot()
            raw_prev = prev_snap.get("agentDefaultProject", {}).get(target_ref) or prev_snap.get(
                "agentProjects", {}
            ).get(target_ref)
            prev_default = (
                self._resolve_canonical_project_id(raw_prev) or raw_prev if raw_prev else None
            )
            if prev_default and prev_default != canonical_project:
                # Secondary project edit: keep global metadata.role aligned to the default project
                # so roles across projects never clobber one another in Nexus metadata.
                should_patch_global_metadata = False

        metadata_patched = False
        if should_patch_global_metadata:
            if uses_bridge:
                try:
                    await _daemon_ipc.set_agent_metadata(target_ref, {"role": clean_role})
                except _daemon_ipc.DaemonIpcUnavailable as err:
                    raise PluginCommandError(str(err), kind="unavailable") from None
                self._ensure_local_bridge_read_source(start_gen=pinned_gen)
            else:
                await self._patch_json(
                    f"/api/v1/agents/{quote(target_ref, safe='')}/metadata",
                    {"metadata": {"role": clean_role}},
                    **({"captured_scope": pinned_scope} if pinned_scope is not None else {}),
                )
            metadata_patched = True
            self._invalidate_affordance_cache(agent_ref=target_ref, reason="set_agent_job_role")

        if store is not None:
            def _local_persistence_error(error: Exception, *, kind: str) -> PluginCommandError:
                if metadata_patched:
                    logger.warning(
                        "set_agent_job_role partial persistence for %s (project=%s): "
                        "Gateway metadata.role updated to %r, local role storage failed: %s",
                        target_ref,
                        canonical_project,
                        clean_role,
                        error,
                    )
                    return PluginCommandError(
                        f"Partial persistence: Nexus agent metadata.role was updated to {clean_role!r} "
                        f"for {target_ref}, but local role storage failed ({error}); "
                        "retry to reconcile local project role config.",
                        kind=kind,
                    )
                return PluginCommandError(str(error), kind=kind)

            try:
                if canonical_project is not None:
                    store.set_project_member(
                        canonical_project,
                        target_ref,
                        role_id=clean_role,
                    )
                else:
                    try:
                        store.assign_agent_role(target_ref, clean_role)
                    except AttributeError:
                        logger.debug(
                            "agent config global role persistence skipped for %s (read-only storage)",
                            target_ref,
                        )
            except ProjectMemberRoleConflict as error:
                raise _local_persistence_error(error, kind="conflict") from error
            except ValueError as error:
                raise _local_persistence_error(error, kind="user") from error
            except Exception as error:
                raise _local_persistence_error(error, kind="internal") from error
            if canonical_project is not None:
                full_snap = store.snapshot()
                await self._sync_session_launch_config_after_role_change(
                    project_id=canonical_project,
                    agent_id=target_ref,
                    snap=full_snap,
                    removed=False,
                    prev_default_project=prev_default,
                    pinned_client=pinned_client,
                    pinned_scope=pinned_scope,
                    pinned_source_generation=pinned_gen,
                    expected_gateway_url=expected_gw or None,
                )
        return NexusSetAgentJobRoleResult(
            ok=True,
            agentRef=target_ref,
            jobRole=clean_role,
        )

    async def set_agent_avatar(
        self, body: NexusSetAgentAvatarArgs, app_handle: "AppHandle"
    ) -> NexusSetAgentAvatarResult:
        """Persist or clear optional custom avatar metadata on static Nexus agent identity (D-118a)."""
        target_ref = body.agent_ref.strip()
        if not target_ref:
            raise PluginCommandError("agentRef must not be empty", kind="user")
        raw_avatar = (
            body.avatar.model_dump(by_alias=True, exclude_none=True)
            if body.avatar is not None
            else None
        )
        try:
            clean_avatar = validate_agent_avatar(raw_avatar)
        except ValueError as error:
            raise PluginCommandError(str(error), kind="user") from error
        client = await self._source_client(body.expected_gateway_url)
        captured = (
            (client.configured_gateway, client.auth)
            if client.configured_gateway
            else None
        )
        await self._patch_json(
            f"/api/v1/agents/{quote(target_ref, safe='')}/metadata",
            {"metadata": {"avatar": clean_avatar}},
            **({"captured_scope": captured} if captured is not None else {}),
        )
        self._invalidate_affordance_cache(agent_ref=target_ref, reason="set_agent_avatar")
        return NexusSetAgentAvatarResult(
            ok=True,
            agentRef=target_ref,
            avatar=(
                NexusAgentAvatar.model_validate(clean_avatar)
                if clean_avatar is not None
                else None
            ),
        )

    @staticmethod
    def _clean_operator_display_name(raw: Any, *, strict: bool) -> str | None:
        if raw is None:
            return None
        if not isinstance(raw, str):
            if strict:
                raise PluginCommandError("Display name must be text.", kind="user")
            return None
        cleaned = raw.strip()
        if not cleaned:
            return None
        if len(cleaned.encode("utf-8")) > 80 or any(
            ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cleaned
        ):
            if strict:
                raise PluginCommandError(
                    "Display name must be 1 to 80 printable characters.", kind="user"
                )
            return None
        return cleaned

    @staticmethod
    def _clean_operator_email(raw: Any, *, strict: bool) -> str | None:
        if raw is None:
            return None
        if not isinstance(raw, str):
            if strict:
                raise PluginCommandError("Email must be text.", kind="user")
            return None
        cleaned = raw.strip()
        if not cleaned:
            return None
        if (
            len(cleaned.encode("utf-8")) > 254
            or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in cleaned)
            or cleaned.count("@") != 1
        ):
            if strict:
                raise PluginCommandError("Enter a valid email address.", kind="user")
            return None
        local_part, domain = cleaned.split("@", 1)
        if not local_part or not domain or "." not in domain or domain.startswith(".") or domain.endswith("."):
            if strict:
                raise PluginCommandError("Enter a valid email address.", kind="user")
            return None
        return cleaned

    async def _resolve_operator_identity(
        self,
        captured: tuple[str, NexusAuth] | None,
    ) -> tuple[str, str]:
        resolved = await self._get(
            "/api/v1/identities/resolve",
            params={"subject": "operator"},
            **({"captured_scope": captured} if captured is not None else {}),
        )
        route = resolved.get("route") if isinstance(resolved, dict) else None
        if not isinstance(route, dict):
            raise PluginCommandError(
                "Nexus could not resolve the local operator identity.", kind="upstream"
            )
        owner_id = str(route.get("id") or "").strip()
        internal_name = str(route.get("name") or "").strip()
        if not owner_id.startswith("h_") or not internal_name:
            raise PluginCommandError(
                "Nexus returned an unexpected operator identity.", kind="upstream"
            )
        return owner_id, internal_name

    @staticmethod
    def _validate_owner_profile_payload(
        payload: Any, *, expected_owner_id: str
    ) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise PluginCommandError(
                "Nexus returned an unexpected owner profile.", kind="upstream"
            )
        profile_owner_id = str(payload.get("ownerId") or "").strip()
        profile_name = str(payload.get("name") or "").strip()
        if not profile_owner_id.startswith("h_") or not profile_name:
            raise PluginCommandError(
                "Nexus returned an unexpected owner profile.", kind="upstream"
            )
        if profile_owner_id != expected_owner_id:
            raise PluginCommandError(
                "Nexus returned a mismatched owner profile identity.", kind="upstream"
            )
        return payload

    async def _try_get_owner_profile(
        self,
        captured: tuple[str, NexusAuth] | None,
        *,
        expected_owner_id: str,
    ) -> dict[str, Any] | None:
        """Read operator-private owner profile from Nexus when available locally.

        Falls back to None only when the endpoint is absent (404/405 on older
        Nexus) or explicitly unavailable to a non-local caller (403). Transient,
        auth (401), server (5xx), or malformed responses fail closed.
        """
        try:
            payload = await self._get(
                "/api/v1/owner/profile",
                **({"captured_scope": captured} if captured is not None else {}),
            )
        except PluginCommandError as err:
            if getattr(err, "status_code", None) in (403, 404, 405):
                return None
            raise
        return self._validate_owner_profile_payload(
            payload, expected_owner_id=expected_owner_id
        )

    async def _scrub_legacy_public_profile_metadata(
        self,
        *,
        owner_id: str,
        meta_payload: Any,
        captured: tuple[str, NexusAuth] | None,
    ) -> tuple[Any, bool]:
        """Remove stale legacy email and displayName from public agent metadata.

        Retries once on a 409/412 revision conflict. Returns `(meta_payload, cleanup_failed)`
        so an already-committed owner profile update can still return the committed state
        alongside a safe warning instead of dropping committed changes.
        """
        current_meta = meta_payload
        scope_kw = {"captured_scope": captured} if captured is not None else {}
        for attempt in range(2):
            if not isinstance(current_meta, dict) or not isinstance(
                current_meta.get("metadata"), dict
            ):
                try:
                    current_meta = await self._get(
                        f"/api/v1/agents/{quote(owner_id, safe='')}/metadata",
                        **scope_kw,
                    )
                except PluginCommandError:
                    return (meta_payload, True)
            raw_meta = current_meta.get("metadata") if isinstance(current_meta, dict) else None
            if not isinstance(raw_meta, dict):
                return (current_meta, False)
            scrub: dict[str, Any] = {}
            if "email" in raw_meta:
                scrub["email"] = None
            if "displayName" in raw_meta:
                scrub["displayName"] = None
            if not scrub:
                return (current_meta, False)
            scrub_req: dict[str, Any] = {"metadata": scrub}
            raw_rev = current_meta.get("revision") if isinstance(current_meta, dict) else None
            if isinstance(raw_rev, int) and not isinstance(raw_rev, bool):
                scrub_req["expectedRevision"] = raw_rev
            try:
                scrubbed = await self._patch_json(
                    f"/api/v1/agents/{quote(owner_id, safe='')}/metadata",
                    scrub_req,
                    **scope_kw,
                )
                if isinstance(scrubbed, dict) and isinstance(scrubbed.get("metadata"), dict):
                    return (scrubbed, False)
                refreshed = await self._get(
                    f"/api/v1/agents/{quote(owner_id, safe='')}/metadata",
                    **scope_kw,
                )
                return (refreshed, False)
            except PluginCommandError as err:
                status = getattr(err, "status_code", None)
                if attempt == 0 and status in (409, 412):
                    current_meta = None
                    continue
                return (current_meta if isinstance(current_meta, dict) else meta_payload, True)
        return (current_meta, True)

    def _build_operator_profile_result(
        self,
        *,
        owner_id: str,
        internal_name: str,
        metadata_payload: Any,
        source: str | None,
        owner_profile: dict[str, Any] | None = None,
        legacy_metadata_cleanup_failed: bool = False,
    ) -> NexusOperatorProfileResult:
        raw_meta = (
            metadata_payload.get("metadata")
            if isinstance(metadata_payload, dict) and isinstance(metadata_payload.get("metadata"), dict)
            else {}
        )
        raw_rev = metadata_payload.get("revision") if isinstance(metadata_payload, dict) else 0
        revision = raw_rev if isinstance(raw_rev, int) and not isinstance(raw_rev, bool) and raw_rev >= 0 else 0
        avatar_dict = parse_agent_avatar_safe(raw_meta.get("avatar"))
        cleaned_source = source.rstrip("/") if isinstance(source, str) and source.strip() else None
        if owner_profile is not None:
            resolved_owner_id = str(owner_profile.get("ownerId") or owner_id).strip()
            resolved_name = str(owner_profile.get("name") or internal_name).strip()
            email = self._clean_operator_email(owner_profile.get("email"), strict=False) or ""
            share_email = bool(owner_profile.get("shareEmailWithPeers"))
            raw_updated = owner_profile.get("updatedAtMs")
            updated_at_ms = (
                raw_updated
                if isinstance(raw_updated, int)
                and not isinstance(raw_updated, bool)
                and raw_updated >= 0
                else None
            )
            return NexusOperatorProfileResult(
                ok=True,
                id=resolved_owner_id,
                internalName=resolved_name,
                displayName=None,
                name=resolved_name,
                avatar=(
                    NexusAgentAvatar.model_validate(avatar_dict)
                    if avatar_dict is not None
                    else None
                ),
                email=email,
                shareEmailWithPeers=share_email,
                ownerProfileSupported=True,
                ownerProfileUpdatedAtMs=updated_at_ms,
                revision=revision,
                source=cleaned_source,
                legacyMetadataCleanupFailed=legacy_metadata_cleanup_failed,
            )
        display_name = self._clean_operator_display_name(raw_meta.get("displayName"), strict=False)
        email = self._clean_operator_email(raw_meta.get("email"), strict=False) or ""
        return NexusOperatorProfileResult(
            ok=True,
            id=owner_id,
            internalName=internal_name,
            displayName=display_name,
            name=display_name or internal_name,
            avatar=(
                NexusAgentAvatar.model_validate(avatar_dict)
                if avatar_dict is not None
                else None
            ),
            email=email,
            shareEmailWithPeers=False,
            ownerProfileSupported=False,
            ownerProfileUpdatedAtMs=None,
            revision=revision,
            source=cleaned_source,
        )

    async def operator_profile_get(
        self, body: NexusOperatorProfileGetArgs, app_handle: "AppHandle"
    ) -> NexusOperatorProfileResult:
        """Read the local human operator's durable h_* identity and profile from Nexus."""
        client = await self._source_client(body.expected_gateway_url)
        captured = (
            (client.configured_gateway, client.auth)
            if client.configured_gateway
            else None
        )
        owner_id, internal_name = await self._resolve_operator_identity(captured)
        owner_profile = await self._try_get_owner_profile(
            captured, expected_owner_id=owner_id
        )
        meta_payload = await self._get(
            f"/api/v1/agents/{quote(owner_id, safe='')}/metadata",
            **({"captured_scope": captured} if captured is not None else {}),
        )
        return self._build_operator_profile_result(
            owner_id=owner_id,
            internal_name=internal_name,
            metadata_payload=meta_payload,
            owner_profile=owner_profile,
            source=body.expected_gateway_url or client.configured_gateway,
        )

    async def operator_profile_update(
        self, body: NexusOperatorProfileUpdateArgs, app_handle: "AppHandle"
    ) -> NexusOperatorProfileResult:
        """Update name, email, peer email visibility, or avatar for the durable h_* operator."""
        fields = body.model_fields_set
        cleaned_name: str | None = None
        cleaned_display_name: str | None = None
        if "name" in fields:
            cleaned_name = self._clean_operator_display_name(body.name, strict=True)
            if cleaned_name is None:
                raise PluginCommandError("Name can't be empty.", kind="user")
        if "display_name" in fields:
            cleaned_display_name = self._clean_operator_display_name(
                body.display_name, strict=True
            )
        if "name" in fields and "display_name" in fields and cleaned_name != cleaned_display_name:
            raise PluginCommandError(
                "Provide either name or displayName, not conflicting values.", kind="user"
            )

        validated_avatar: Any = None
        if "avatar" in fields:
            raw_avatar = (
                body.avatar.model_dump(by_alias=True, exclude_none=True)
                if body.avatar is not None
                else None
            )
            try:
                validated_avatar = validate_agent_avatar(raw_avatar)
            except ValueError as error:
                raise PluginCommandError(str(error), kind="user") from error

        cleaned_email: str | None = None
        if "email" in fields:
            cleaned_email = self._clean_operator_email(body.email, strict=True)

        share_email_value: bool | None = None
        if "share_email_with_peers" in fields:
            if not isinstance(body.share_email_with_peers, bool):
                raise PluginCommandError(
                    "shareEmailWithPeers must be true or false.", kind="user"
                )
            share_email_value = body.share_email_with_peers

        client = await self._source_client(body.expected_gateway_url)
        captured = (
            (client.configured_gateway, client.auth)
            if client.configured_gateway
            else None
        )
        owner_id, internal_name = await self._resolve_operator_identity(captured)
        if body.expected_owner_id is not None and body.expected_owner_id.strip() != owner_id:
            raise PluginCommandError(
                "Active operator profile identity changed before saving. Reload and try again.",
                kind="stale",
            )
        current_owner_profile = await self._try_get_owner_profile(
            captured, expected_owner_id=owner_id
        )
        source_label = body.expected_gateway_url or client.configured_gateway

        if current_owner_profile is not None:
            owner_patch: dict[str, Any] = {}
            if "name" in fields:
                owner_patch["name"] = cleaned_name
            elif "display_name" in fields:
                if cleaned_display_name is None:
                    raise PluginCommandError("Name can't be empty.", kind="user")
                owner_patch["name"] = cleaned_display_name
            if "email" in fields:
                owner_patch["email"] = cleaned_email
            if share_email_value is not None:
                owner_patch["shareEmailWithPeers"] = share_email_value

            meta_patch: dict[str, Any] = {}
            if "avatar" in fields:
                meta_patch["avatar"] = validated_avatar

            meta_payload: Any = None
            updated_owner_profile: dict[str, Any] = current_owner_profile
            if meta_patch:
                req_payload: dict[str, Any] = {"metadata": meta_patch}
                if body.expected_revision is not None:
                    req_payload["expectedRevision"] = body.expected_revision
                meta_payload = await self._patch_json(
                    f"/api/v1/agents/{quote(owner_id, safe='')}/metadata",
                    req_payload,
                    **({"captured_scope": captured} if captured is not None else {}),
                )
            if owner_patch:
                patched_owner = await self._patch_json(
                    "/api/v1/owner/profile",
                    owner_patch,
                    **({"captured_scope": captured} if captured is not None else {}),
                )
                updated_owner_profile = self._validate_owner_profile_payload(
                    patched_owner, expected_owner_id=owner_id
                )
            if meta_patch or owner_patch:
                self._invalidate_affordance_cache(
                    agent_ref=owner_id, reason="operator_profile_update"
                )
            # Scrub any stale legacy email or displayName left in agent-readable
            # metadata on every owner-profile update (including sharing-only changes).
            # Let the guarded scrub perform the first metadata GET when owner_patch
            # committed so a transient metadata GET failure (e.g. 503) still returns
            # the committed owner profile alongside the cleanup warning.
            cleanup_failed = False
            if owner_patch:
                meta_payload, cleanup_failed = await self._scrub_legacy_public_profile_metadata(
                    owner_id=owner_id,
                    meta_payload=meta_payload,
                    captured=captured,
                )
            elif not isinstance(meta_payload, dict) or not isinstance(
                meta_payload.get("metadata"), dict
            ):
                meta_payload = await self._get(
                    f"/api/v1/agents/{quote(owner_id, safe='')}/metadata",
                    **({"captured_scope": captured} if captured is not None else {}),
                )
            return self._build_operator_profile_result(
                owner_id=owner_id,
                internal_name=internal_name,
                metadata_payload=meta_payload,
                owner_profile=updated_owner_profile,
                source=source_label,
                legacy_metadata_cleanup_failed=cleanup_failed,
            )

        if "email" in fields:
            raise PluginCommandError(
                "Saving your email requires a local Nexus connection that supports private owner profiles.",
                kind="user",
            )
        if share_email_value is not None:
            raise PluginCommandError(
                "Sharing your email with linked computers requires a local Nexus connection that supports private owner profiles.",
                kind="user",
            )

        patch: dict[str, Any] = {}
        if "name" in fields:
            patch["displayName"] = cleaned_name
        elif "display_name" in fields:
            patch["displayName"] = cleaned_display_name
        if "avatar" in fields:
            patch["avatar"] = validated_avatar

        if not patch:
            meta_payload = await self._get(
                f"/api/v1/agents/{quote(owner_id, safe='')}/metadata",
                **({"captured_scope": captured} if captured is not None else {}),
            )
            return self._build_operator_profile_result(
                owner_id=owner_id,
                internal_name=internal_name,
                metadata_payload=meta_payload,
                source=source_label,
            )
        req_payload = {"metadata": patch}
        if body.expected_revision is not None:
            req_payload["expectedRevision"] = body.expected_revision
        patched = await self._patch_json(
            f"/api/v1/agents/{quote(owner_id, safe='')}/metadata",
            req_payload,
            **({"captured_scope": captured} if captured is not None else {}),
        )
        self._invalidate_affordance_cache(agent_ref=owner_id, reason="operator_profile_update")
        if not isinstance(patched, dict) or not isinstance(patched.get("metadata"), dict):
            patched = await self._get(
                f"/api/v1/agents/{quote(owner_id, safe='')}/metadata",
                **({"captured_scope": captured} if captured is not None else {}),
            )
        return self._build_operator_profile_result(
            owner_id=owner_id,
            internal_name=internal_name,
            metadata_payload=patched,
            source=source_label,
        )

    async def kill_agent(
        self, body: NexusAgentLifecycleArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Kill the live process and keep the durable agent record resumable.
        wire: nexus.kill_agent -> DELETE /api/v1/agents/:name?kill=1"""
        return await self._agent_lifecycle(
            body.name,
            "kill",
            node=body.node,
            expected_gateway_url=body.expected_gateway_url,
            expected_operator=body.expected_operator,
            expected_source_generation=body.expected_source_generation,
        )

    async def evict_agent(
        self, body: NexusAgentLifecycleArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Evict the agent from runtime/thread seating without purging the
        durable identity.
        wire: nexus.evict_agent -> DELETE /api/v1/agents/:name?evict=1"""
        return await self._agent_lifecycle(
            body.name,
            "evict",
            node=body.node,
            expected_gateway_url=body.expected_gateway_url,
            expected_operator=body.expected_operator,
            expected_source_generation=body.expected_source_generation,
        )

    async def delete_agent(
        self, body: NexusAgentLifecycleArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Purge the durable agent identity through the gateway lifecycle
        contract.
        wire: nexus.delete_agent -> DELETE /api/v1/agents/:name?delete=1"""
        result = await self._agent_lifecycle(
            body.name,
            "delete",
            node=body.node,
            expected_gateway_url=body.expected_gateway_url,
            expected_operator=body.expected_operator,
            expected_source_generation=body.expected_source_generation,
        )
        self._invalidate_affordance_cache(
            gateway=body.expected_gateway_url,
            agent_ref=body.name.strip() or None,
            reason="delete_agent",
        )
        return result

    async def _lifecycle_operation_client(
        self,
        *,
        expected_gateway_url: str | None,
        expected_operator: NexusExpectedViewer | None,
        expected_source_generation: str | None,
    ) -> tuple[Nexus, Callable[[], None]]:
        self._check_lifecycle_source_fence(expected_source_generation)
        captured_scope: tuple[str, NexusAuth] | None = None
        if expected_gateway_url is not None:
            _client, gateway, auth = await self._captured_source(
                expected_gateway_url,
                mismatch="agent gateway no longer matches the captured gateway",
            )
            captured_scope = (gateway, auth)
        else:
            portable = await self._nexus()
            scope = getattr(self, "_portable_scope", None)
            gateway = portable.configured_gateway
            if not scope or not isinstance(gateway, str) or not gateway:
                raise PluginCommandError("No connected Nexus Gateway available", kind="user")
            url, bearer, cookie, csrf = scope
            auth = NexusAuth(bearer=bearer, human_cookie=cookie, csrf_token=csrf, gateway=url)
            captured_scope = (url, auth)
        if not await self._resolve_operator_lifecycle_authority(
            captured_scope[0], captured_scope=captured_scope
        ):
            raise PluginCommandError(
                "Operator lifecycle authority required (verified human admin with agent:lifecycle scope)",
                kind="user",
            )
        dispatch_guard = self._build_lifecycle_dispatch_guard(
            expected_source_generation=expected_source_generation,
            captured_scope=captured_scope,
            expected_operator=expected_operator,
        )
        dispatch_guard()
        url, auth = captured_scope
        client = Nexus(
            gateway=url,
            auth=auth,
            http_transport=_IntegrationTransport(
                self,
                url,
                auth,
                captured=expected_gateway_url is not None,
                dispatch_guard=dispatch_guard,
            ),
        )
        return client, dispatch_guard

    async def _put(
        self,
        path: str,
        payload: dict[str, Any],
        *,
        captured_scope: tuple[str, NexusAuth] | None = None,
        expected_source_generation: str | None = None,
    ) -> Any:
        def _check_source_generation(stage: str = "before dispatch") -> None:
            if (
                expected_source_generation is not None
                and expected_source_generation != self._session_source_generation
            ):
                raise PluginCommandError(
                    f"Gateway source generation changed {stage}", kind="upstream"
                )

        _check_source_generation("before dispatch")
        client, url = await self._client()
        _check_source_generation("before dispatch")
        try:
            async with client:
                if captured_scope is not None:
                    gateway, auth = captured_scope
                    outgoing = client.build_request("PUT", path, json=payload)
                    expected_url = httpx.URL(gateway.rstrip("/") + path)
                    expected_headers = httpx.Headers(auth.headers_for(gateway))
                    if outgoing.url != expected_url or any(
                        outgoing.headers.get(key) != expected_headers.get(key)
                        for key in ("authorization", "cookie", "x-nexus-csrf")
                    ):
                        raise PluginCommandError(
                            "admin write HTTP scope changed after client construction",
                            kind="upstream",
                        )
                    _check_source_generation("before dispatch")
                    response = await send_guarded_httpx_request(
                        client, outgoing, auth=None, follow_redirects=False
                    )
                else:
                    response = await client.put(path, json=payload)
        except httpx.HTTPError as err:
            _invalidate_gateway_health(url)
            raise _GatewayOffline(
                f"nexus gateway unreachable at {url}: {err}", url, kind="upstream"
            ) from err
        _check_source_generation("during write")
        if response.status_code >= 400:
            if response.status_code >= 500:
                message = f"nexus gateway {response.status_code} on {path}: {without_keys(response.text)[:200]}"
                raise _GatewayOffline(message, url, kind="upstream")
            raise _gateway_http_error(path, response)
        return response.json()

    async def mcp_grants_list(
        self, body: NexusMcpGrantsListArgs, app_handle: "AppHandle"
    ) -> NexusMcpGrantListResult:
        """List Nexus-owned MCP Hub access grants.
        wire: nexus.mcp_grants_list -> GET /api/v1/mcp/grants"""
        self._check_lifecycle_source_fence(body.expected_source_generation)
        client = await self._link_client(body.expected_gateway_url)
        params: dict[str, str] = {}
        if body.agent is not None and body.agent.strip():
            params["agent"] = body.agent.strip()
        if body.provider is not None and body.provider.strip():
            params["provider"] = body.provider.strip()
        try:
            payload = await (await client._transport()).get(
                "/api/v1/mcp/grants", params=params or None
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        self._check_lifecycle_source_fence(body.expected_source_generation)
        return NexusMcpGrantListResult.model_validate(payload)

    async def mcp_grants_grant(
        self, body: NexusMcpGrantsSetArgs, app_handle: "AppHandle"
    ) -> NexusMcpGrantMutationResult:
        """Grant an agent access to a Nexus MCP Hub provider or tool.
        wire: nexus.mcp_grants_grant -> POST /api/v1/mcp/grants/grant"""
        return await self._mcp_grants_mutate("/api/v1/mcp/grants/grant", body)

    async def mcp_grants_revoke(
        self, body: NexusMcpGrantsSetArgs, app_handle: "AppHandle"
    ) -> NexusMcpGrantMutationResult:
        """Revoke (deny) an agent's access to a Nexus MCP Hub provider or tool.
        wire: nexus.mcp_grants_revoke -> POST /api/v1/mcp/grants/revoke"""
        return await self._mcp_grants_mutate("/api/v1/mcp/grants/revoke", body)

    async def _mcp_grants_mutate(
        self, path: str, body: NexusMcpGrantsSetArgs
    ) -> NexusMcpGrantMutationResult:
        agent = body.agent.strip()
        target = body.target.strip()
        if not agent:
            raise PluginCommandError("agent must be a non-empty string", kind="user")
        if not target:
            raise PluginCommandError("target must be a non-empty string", kind="user")
        self._check_lifecycle_source_fence(body.expected_source_generation)
        client = await self._link_client(body.expected_gateway_url)
        request_body: dict[str, Any] = {"agent": agent, "target": target}
        if body.note is not None and body.note.strip():
            request_body["note"] = body.note.strip()
        if body.expected_revision is not None:
            request_body["expectedRevision"] = body.expected_revision
        try:
            payload = await (await client._transport()).post(path, request_body)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        self._check_lifecycle_source_fence(body.expected_source_generation)
        return NexusMcpGrantMutationResult.model_validate(payload)

    async def mcp_grants_reset(
        self, body: NexusMcpGrantsResetArgs, app_handle: "AppHandle"
    ) -> NexusMcpGrantResetResult:
        """Reset one or all per-agent MCP Hub grant overrides back to default policy.
        wire: nexus.mcp_grants_reset -> POST /api/v1/mcp/grants/reset"""
        agent = body.agent.strip()
        if not agent:
            raise PluginCommandError("agent must be a non-empty string", kind="user")
        self._check_lifecycle_source_fence(body.expected_source_generation)
        client = await self._link_client(body.expected_gateway_url)
        request_body: dict[str, Any] = {"agent": agent}
        if body.target is not None and body.target.strip():
            request_body["target"] = body.target.strip()
        if body.expected_revision is not None:
            request_body["expectedRevision"] = body.expected_revision
        try:
            payload = await (await client._transport()).post(
                "/api/v1/mcp/grants/reset", request_body
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        self._check_lifecycle_source_fence(body.expected_source_generation)
        return NexusMcpGrantResetResult.model_validate(payload)

    async def mcp_grants_effective(
        self, body: NexusMcpGrantsEffectiveArgs, app_handle: "AppHandle"
    ) -> NexusMcpGrantEffectiveResult:
        """Explain effective MCP Hub provider/tool access for one agent.
        wire: nexus.mcp_grants_effective -> GET /api/v1/mcp/grants/effective"""
        agent = body.agent.strip()
        if not agent:
            raise PluginCommandError("agent must be a non-empty string", kind="user")
        self._check_lifecycle_source_fence(body.expected_source_generation)
        client = await self._link_client(body.expected_gateway_url)
        try:
            payload = await (await client._transport()).get(
                "/api/v1/mcp/grants/effective", params={"agent": agent}
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        self._check_lifecycle_source_fence(body.expected_source_generation)
        return NexusMcpGrantEffectiveResult.model_validate(payload)

    async def mcp_grants_audit(
        self, body: NexusMcpGrantsAuditArgs, app_handle: "AppHandle"
    ) -> NexusMcpGrantAuditResult:
        """Read recent Nexus-owned MCP Hub grant audit entries.
        wire: nexus.mcp_grants_audit -> GET /api/v1/mcp/grants/audit"""
        self._check_lifecycle_source_fence(body.expected_source_generation)
        client = await self._link_client(body.expected_gateway_url)
        params = {"limit": str(body.limit)} if body.limit is not None else None
        try:
            payload = await (await client._transport()).get(
                "/api/v1/mcp/grants/audit", params=params
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        self._check_lifecycle_source_fence(body.expected_source_generation)
        return NexusMcpGrantAuditResult.model_validate(payload)

    async def mcp_grants_global(
        self, body: NexusMcpGrantsGlobalArgs, app_handle: "AppHandle"
    ) -> NexusMcpGrantGlobalResult:
        """Read global MCP Hub provider/tool enablement switches.
        wire: nexus.mcp_grants_global -> GET /api/v1/mcp/grants/global"""
        self._check_lifecycle_source_fence(body.expected_source_generation)
        client = await self._link_client(body.expected_gateway_url)
        try:
            payload = await (await client._transport()).get(
                "/api/v1/mcp/grants/global"
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        self._check_lifecycle_source_fence(body.expected_source_generation)
        return NexusMcpGrantGlobalResult.model_validate(payload)

    async def mcp_grants_set_global(
        self, body: NexusMcpGrantsSetGlobalArgs, app_handle: "AppHandle"
    ) -> NexusMcpGrantGlobalMutationResult:
        """Enable or disable a Hub provider or tool globally.
        wire: nexus.mcp_grants_set_global -> POST /api/v1/mcp/grants/global"""
        target = body.target.strip()
        if not target or target == "*":
            raise PluginCommandError(
                "target must be a provider or provider/tool (never '*')",
                kind="user",
            )
        self._check_lifecycle_source_fence(body.expected_source_generation)
        client = await self._link_client(body.expected_gateway_url)
        request_body: dict[str, Any] = {
            "target": target,
            "enabled": body.enabled,
        }
        if body.note is not None and body.note.strip():
            request_body["note"] = body.note.strip()
        if body.expected_revision is not None:
            request_body["expectedRevision"] = body.expected_revision
        try:
            payload = await (await client._transport()).post(
                "/api/v1/mcp/grants/global", request_body
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        self._check_lifecycle_source_fence(body.expected_source_generation)
        return NexusMcpGrantGlobalMutationResult.model_validate(payload)

    async def agent_tool_requirements(
        self, body: NexusAgentToolRequirementsArgs, app_handle: "AppHandle"
    ) -> NexusAgentToolRequirementsResult:
        """Read-only advisory tool/provider requirements for one agent from its
        effective roles and enabled skills. Never writes or enforces grants."""
        store = self._require_agent_config_store()
        effective_gateway_url = self._effective_local_skills_gateway(
            body.expected_gateway_url
        )
        discovered_skills: list[dict[str, Any]] = []
        if effective_gateway_url == "bridge://local" or is_local_gateway_url(
            effective_gateway_url
        ):
            try:
                discovered_skills = await asyncio.to_thread(
                    discover_agent_skills,
                    body.harness or "claude",
                    body.cwd,
                    effective_gateway_url,
                )
            except Exception:
                discovered_skills = []
        try:
            result = store.compute_agent_tool_requirements(
                agent_id=body.agent_id,
                project_id=body.project_id,
                harness=body.harness,
                role=body.role,
                discovered_skills=discovered_skills,
            )
        except ValueError as error:
            raise PluginCommandError(str(error), kind="user") from error
        return NexusAgentToolRequirementsResult.model_validate(result)

    async def agent_memory_settings_get(
        self, body: NexusAgentMemorySettingsGetArgs, app_handle: "AppHandle"
    ) -> NexusAgentMemorySettingsResult:
        """Read per-agent/per-harness memory limits from the connected Gateway.
        wire: nexus.agent_memory_settings_get -> GET /api/v1/admin/settings/agent-memory"""
        self._check_lifecycle_source_fence(body.expected_source_generation)
        # /api/v1/admin/settings/* requires admin:*, which the control credential deliberately
        # lacks; use the admin-scoped link client, as remote-access settings do.
        client = await self._link_client(body.expected_gateway_url)
        try:
            payload = await (await client._transport()).get(
                "/api/v1/admin/settings/agent-memory"
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        self._check_lifecycle_source_fence(body.expected_source_generation)
        return NexusAgentMemorySettingsResult.model_validate(payload)

    async def agent_memory_settings_set(
        self, body: NexusAgentMemorySettingsSetArgs, app_handle: "AppHandle"
    ) -> NexusAgentMemorySettingsResult:
        """Persist per-agent/per-harness memory limits on the connected Gateway.
        wire: nexus.agent_memory_settings_set -> PUT /api/v1/admin/settings/agent-memory"""
        self._check_lifecycle_source_fence(body.expected_source_generation)
        request_body = {
            "global": body.global_settings.model_dump(by_alias=True),
            "harnesses": {
                key: val.model_dump(by_alias=True, exclude_none=True, exclude_defaults=True)
                for key, val in body.harnesses.items()
            },
            "agents": {
                key: val.model_dump(by_alias=True, exclude_none=True, exclude_defaults=True)
                for key, val in body.agents.items()
            },
        }
        expected_gw = (body.expected_gateway_url or "").strip()
        if self._uses_bridge(expected_gw):
            start_gen = self._ensure_local_bridge_read_source()

            def _guard_write() -> None:
                self._check_lifecycle_source_fence(body.expected_source_generation)
                self._ensure_local_bridge_read_source(start_gen=start_gen)

            try:
                payload = await _daemon_ipc.set_agent_memory_settings(
                    request_body,
                    before_write=_guard_write,
                )
            except _daemon_ipc.DaemonIpcUnavailable as error:
                raise PluginCommandError(str(error), kind="unavailable") from None
            except _daemon_ipc.DaemonIpcCommandRefused as error:
                raise PluginCommandError(str(error), kind="user") from None
            except _daemon_ipc.DaemonIpcCommandUncertain as error:
                raise PluginCommandError(str(error), kind="upstream") from None
            try:
                return NexusAgentMemorySettingsResult.model_validate(payload)
            except ValueError as error:
                raise PluginCommandError("Invalid Nexus agent memory settings response", kind="upstream") from error
        # Admin-scoped link client, as in agent_memory_settings_get.
        client = await self._link_client(body.expected_gateway_url)
        try:
            payload = await (await client._transport()).put(
                "/api/v1/admin/settings/agent-memory", request_body
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        self._check_lifecycle_source_fence(body.expected_source_generation)
        return NexusAgentMemorySettingsResult.model_validate(payload)

    async def voice_cleanup(
        self, body: NexusVoiceCleanupArgs, app_handle: "AppHandle"
    ) -> NexusVoiceCleanupResult:
        """Tidy a dictated transcript once dictation stops (the composer replaces only that span).
        wire: nexus.voice_cleanup -> POST /api/v1/voice/cleanup

        The route takes a human operator (or admin) caller, which the control credential is not;
        it goes over the local-operator link transport. Provider credentials stay in the Gateway.
        The Gateway fails open (200, skipped, raw text); any error here surfaces and the composer
        keeps the raw transcript."""
        client = await self._link_client(None)
        payload: dict[str, Any] = {"transcript": body.transcript}
        if body.context is not None:
            context = body.context.model_dump(by_alias=True, exclude_none=True)
            if context:
                payload["context"] = context
        try:
            result = await (await client._transport()).post(_VOICE_CLEANUP_PATH, payload)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusVoiceCleanupResult.model_validate(result)

    async def agent_lifecycle_submit(
        self, body: NexusAgentLifecycleSubmitArgs, app_handle: "AppHandle"
    ) -> NexusAgentLifecycleReceiptResult:
        """Submit an exact-target operator lifecycle action (restart|stop|resume).
        wire: nexus.agent_lifecycle_submit -> POST /api/v1/agents/:agentId/lifecycle"""
        client, dispatch_guard = await self._lifecycle_operation_client(
            expected_gateway_url=body.expected_gateway_url,
            expected_operator=body.expected_operator,
            expected_source_generation=body.expected_source_generation,
        )
        dispatch_guard()
        try:
            submit_kwargs: dict[str, Any] = {"idempotency_key": body.idempotency_key}
            if body.node is not None:
                submit_kwargs["node"] = body.node
            if body.action in ("resume", "restart"):
                try:
                    resolved_project = self._resolve_canonical_project_id(body.project)
                    if not resolved_project:
                        store = self._agent_config_store()
                        if store is not None:
                            snap = store.snapshot()
                            raw_proj = snap.get("agentDefaultProject", {}).get(
                                body.agent_id
                            ) or snap.get("agentProjects", {}).get(body.agent_id)
                            resolved_project = self._resolve_canonical_project_id(raw_proj)
                    if not resolved_project:
                        resolved_project = self._unique_linked_project_for_agent(body.agent_id)
                    if not resolved_project:
                        resolved_project = self._resolve_canonical_project_id(
                            self._host.storage.get("project")
                        )
                    launch_config = self.resolve_agent_launch_config(
                        harness=normalize_harness(body.harness),
                        project=resolved_project,
                        role=body.role,
                        agent_id=body.agent_id,
                    )
                except ValueError as error:
                    raise PluginCommandError(str(error), kind="user") from error
                if launch_config is not None:
                    submit_kwargs["launch_config"] = launch_config
            receipt = await client.agents.submit_lifecycle(
                body.agent_id,
                body.session_id,
                body.action,
                **submit_kwargs,
            )
        except NexusError as error:
            raise PluginCommandError(str(error), kind=error.kind) from error
        return NexusAgentLifecycleReceiptResult.model_validate(
            receipt.model_dump(by_alias=True)
        )

    async def agent_lifecycle_status(
        self, body: NexusAgentLifecycleStatusArgs, app_handle: "AppHandle"
    ) -> NexusAgentLifecycleStatusResult:
        """Read exact-target operator lifecycle status.
        wire: nexus.agent_lifecycle_status -> GET /api/v1/agents/:agentId/lifecycle/:commandId?sessionId=..."""
        client, dispatch_guard = await self._lifecycle_operation_client(
            expected_gateway_url=body.expected_gateway_url,
            expected_operator=body.expected_operator,
            expected_source_generation=body.expected_source_generation,
        )
        dispatch_guard()
        try:
            status = await client.agents.lifecycle_status(
                body.agent_id,
                body.command_id,
                body.session_id,
                expected_action=body.action,
                node=body.node,
            )
        except NexusError as error:
            raise PluginCommandError(str(error), kind=error.kind) from error
        dispatch_guard()
        return NexusAgentLifecycleStatusResult.model_validate(
            status.model_dump(by_alias=True)
        )

    @staticmethod
    def _standing_instructions_data_home() -> Path | None:
        try:
            from lens.domains.projects import _helpers

            return Path(_helpers.LENS_DATA_HOME)
        except Exception:
            return None

    def _agent_config_store(self) -> AgentConfigStore | None:
        storage = getattr(getattr(self, "_host", None), "storage", None)
        if storage is None:
            return None
        return AgentConfigStore(
            storage, data_home=self._standing_instructions_data_home()
        )

    def _require_agent_config_store(self) -> AgentConfigStore:
        store = self._agent_config_store()
        if store is None:
            raise PluginCommandError(
                "plugin storage is unavailable for agent config",
                kind="upstream",
            )
        return store

    def resolve_agent_launch_config(
        self,
        *,
        harness: str | None,
        project: str | None = None,
        role: str | None = None,
        group_ids: list[str] | None = None,
        agent_id: str | None = None,
        agent_layer: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        """Resolve bounded per-agent `launchConfig` revision 1 from plugin storage (+ Roles D-115/D-116)."""
        store = self._agent_config_store()
        if store is not None:
            project_names: dict[str, str] = {}
            if agent_id:
                snap = store.snapshot()
                member_pids = [
                    pid
                    for pid, members in (snap.get("projectMembers") or {}).items()
                    if isinstance(members, dict) and agent_id in members
                ]
                if project and project not in member_pids:
                    member_pids.append(project)
                if len(member_pids) >= 2:
                    project_names = self._resolve_project_display_names(member_pids)
            return store.resolve_launch_config(
                harness=harness,
                project=project,
                role=role,
                group_ids=group_ids,
                agent_id=agent_id,
                include_all_project_memberships=True,
                project_names=project_names or None,
                **({"agent_layer": agent_layer} if agent_layer else {}),
            )
        from lens_nexus_plugin.agent_config import load_bundled_lens_skills

        shipped = SHIPPED_HARNESS_DEFAULTS.get(harness) if harness else None
        bundled_skills = load_bundled_lens_skills(harness)
        if shipped or bundled_skills:
            out: dict[str, Any] = {"version": LAUNCH_CONFIG_VERSION}
            if shipped:
                out["settings"] = deepcopy(shipped)
            if bundled_skills:
                out["skills"] = bundled_skills
            return out
        return None

    def _effective_local_skills_gateway(
        self, expected_gateway_url: str | None
    ) -> str | None:
        configured_gateway = self._configured_gateway()
        if expected_gateway_url and not is_local_gateway_url(expected_gateway_url):
            return expected_gateway_url
        if configured_gateway and not is_local_gateway_url(configured_gateway):
            return configured_gateway
        return expected_gateway_url or configured_gateway

    async def _discover_live_hub_providers(
        self,
        *,
        agent_id: str | None = None,
        expected_gateway_url: str | None = None,
    ) -> tuple[dict[str, dict[str, Any]], bool]:
        """Best-effort read-only discovery of live MCP Hub providers & tool descriptions
        from the connected Nexus Gateway (`POST /api/mcp` `tools/list` + optional
        `GET /api/v1/mcp/grants/effective`). Runs both probes concurrently with bounded
        timeouts and caches per (gateway, source_generation, agent_id) to eliminate the
        3.1s agent_config_library bridge latency tail."""
        configured = self._configured_gateway()
        if expected_gateway_url and configured:
            if not _same_nexus(expected_gateway_url, configured):
                return {}, False

        clean_agent_id = agent_id.strip() if isinstance(agent_id, str) and agent_id.strip() else ""
        try:
            client, url = await self._client()
        except Exception:
            return {}, False
        if expected_gateway_url and not _same_nexus(expected_gateway_url, url):
            try:
                await client.aclose()
            except Exception:
                pass
            return {}, False

        hub_cache = getattr(self, "_hub_providers_cache", None)
        hub_inflight = getattr(self, "_hub_providers_inflight", None)
        cache_key = (
            url.rstrip("/"),
            str(getattr(self, "_session_source_generation", "")),
            clean_agent_id,
        )
        now_mono = time.monotonic()
        if isinstance(hub_cache, OrderedDict):
            cached = hub_cache.get(cache_key)
            if cached is not None:
                cached_at, ttl_s, cached_providers, cached_reachable = cached
                if (now_mono - cached_at) < ttl_s:
                    hub_cache.move_to_end(cache_key)
                    try:
                        await client.aclose()
                    except Exception:
                        pass
                    try:
                        from lens.trace_context import emit_lens_nexus_event

                        emit_lens_nexus_event(
                            component="lens.nexus.backend",
                            event="nexus.mcp.hub_providers_cache",
                            level="debug",
                            outcome="hit",
                            summary=f"hub providers cache hit (reachable={cached_reachable})",
                            data={"hit": True, "reachable": cached_reachable, "providers": len(cached_providers)},
                        )
                    except Exception:
                        pass
                    return deepcopy(cached_providers), cached_reachable
                hub_cache.pop(cache_key, None)

        if isinstance(hub_inflight, dict):
            existing_task = hub_inflight.get(cache_key)
            if existing_task is not None and not existing_task.done():
                try:
                    await client.aclose()
                except Exception:
                    pass
                res_providers, res_reachable = await existing_task
                return deepcopy(res_providers), res_reachable

        load_hub_gen = int(getattr(self, "_hub_providers_gen", 0))

        async def _probe_live() -> tuple[dict[str, dict[str, Any]], bool]:
            providers: dict[str, dict[str, Any]] = {}
            tool_descriptions: dict[tuple[str, str], str] = {}
            gateway_reachable = False

            def _ensure_provider(pid: str, *, label: str | None = None, connected: bool = False) -> dict[str, Any]:
                key = "nexus-bus" if pid.lower() in ("nexus-bus", "nexus_bus") else pid
                entry = providers.get(key)
                if entry is None:
                    entry = {
                        "id": key,
                        "label": label or ("Nexus Bus" if key == "nexus-bus" else key),
                        "connected": connected,
                        "locked": key == "nexus-bus",
                        "tools": {},
                    }
                    providers[key] = entry
                else:
                    if label and (entry["label"] == key or not entry["label"]):
                        entry["label"] = label
                    if connected:
                        entry["connected"] = True
                return entry

            async def _fetch_tools_list() -> tuple[list[dict[str, Any]], bool]:
                try:
                    resp = await client.post(
                        f"{url}/api/mcp",
                        json={
                            "jsonrpc": "2.0",
                            "id": 1,
                            "method": "tools/list",
                            "params": {},
                        },
                        timeout=1.5,
                    )
                    if resp.status_code == 200:
                        body = resp.json()
                        tools_list = (
                            (body.get("result") or {}).get("tools")
                            if isinstance(body, dict)
                            else None
                        )
                        return (tools_list if isinstance(tools_list, list) else []), True
                except Exception:
                    pass
                return [], False

            async def _fetch_effective_grants() -> tuple[Any, bool]:
                if not clean_agent_id:
                    return None, False
                timed_out = False
                eff_body: Any = None
                try:
                    link_client = await self._link_client(expected_gateway_url)
                    eff_body = await asyncio.wait_for(
                        (await link_client._transport()).get(
                            "/api/v1/mcp/grants/effective",
                            params={"agent": clean_agent_id},
                        ),
                        timeout=1.5,
                    )
                    if isinstance(eff_body, dict):
                        return eff_body, True
                except asyncio.TimeoutError:
                    timed_out = True
                    eff_body = None
                except Exception:
                    eff_body = None
                # Skip legacy fallback when the primary revision 1 route timed out (avoids 2x timeout stall).
                if eff_body is None and not timed_out:
                    try:
                        eff_resp = await client.get(
                            f"{url}/api/mcp/grants/effective",
                            params={"agent": clean_agent_id},
                            timeout=1.5,
                        )
                        if eff_resp.status_code == 200:
                            return eff_resp.json(), True
                    except Exception:
                        pass
                return None, False

            try:
                async with client:
                    (tools_list, tools_ok), (eff_body, eff_ok) = await asyncio.gather(
                        _fetch_tools_list(),
                        _fetch_effective_grants(),
                    )
                    gateway_reachable = tools_ok or eff_ok
                    for tool in tools_list:
                        if not isinstance(tool, dict):
                            continue
                        wire_name = tool.get("name")
                        if not isinstance(wire_name, str) or not wire_name.strip():
                            continue
                        wire_name = wire_name.strip()
                        raw_desc = tool.get("description")
                        desc = (
                            " ".join(raw_desc.split())[:200]
                            if isinstance(raw_desc, str) and raw_desc.strip()
                            else None
                        )
                        if "__" in wire_name:
                            pid, tool_name = wire_name.split("__", 1)
                            pid = pid.strip()
                            tool_name = tool_name.strip()
                            if not pid or not tool_name:
                                continue
                            entry = _ensure_provider(pid, connected=True)
                            entry["tools"][tool_name] = desc
                            if desc:
                                tool_descriptions[(entry["id"], tool_name)] = desc
                        else:
                            entry = _ensure_provider(
                                "nexus-bus", label="Nexus Bus", connected=True
                            )
                            entry["tools"][wire_name] = desc
                            if desc:
                                tool_descriptions[("nexus-bus", wire_name)] = desc

                    eff_providers = (
                        eff_body.get("providers")
                        if isinstance(eff_body, dict)
                        else None
                    )
                    if isinstance(eff_providers, list):
                        for prov in eff_providers:
                            if not isinstance(prov, dict):
                                continue
                            pid = prov.get("providerId")
                            if not isinstance(pid, str) or not pid.strip():
                                continue
                            raw_label = prov.get("displayName")
                            label = (
                                raw_label.strip()
                                if isinstance(raw_label, str) and raw_label.strip()
                                else None
                            )
                            online = bool(prov.get("online", False))
                            entry = _ensure_provider(
                                pid.strip(), label=label, connected=online
                            )
                            for t in prov.get("tools") or []:
                                if not isinstance(t, dict):
                                    continue
                                tname = t.get("toolId")
                                if not (isinstance(tname, str) and tname.strip()):
                                    raw_wire = t.get("wireName")
                                    if isinstance(raw_wire, str) and raw_wire.strip():
                                        wire_clean = raw_wire.strip()
                                        prefix_dunder = f"{entry['id']}__"
                                        raw_prefix_dunder = f"{pid.strip()}__"
                                        if wire_clean.startswith(prefix_dunder):
                                            tname = wire_clean[len(prefix_dunder) :]
                                        elif wire_clean.startswith(raw_prefix_dunder):
                                            tname = wire_clean[len(raw_prefix_dunder) :]
                                        else:
                                            tname = wire_clean
                                if isinstance(tname, str) and tname.strip():
                                    clean_t = tname.strip()
                                    entry["tools"].setdefault(
                                        clean_t,
                                        tool_descriptions.get((entry["id"], clean_t)),
                                    )
            except Exception:
                pass

            if isinstance(hub_cache, OrderedDict) and int(getattr(self, "_hub_providers_gen", 0)) == load_hub_gen:
                ttl = 60.0 if gateway_reachable else 30.0
                hub_cache[cache_key] = (time.monotonic(), ttl, deepcopy(providers), gateway_reachable)
                hub_cache.move_to_end(cache_key)
                while len(hub_cache) > 128:
                    hub_cache.popitem(last=False)
            try:
                from lens.trace_context import emit_lens_nexus_event

                emit_lens_nexus_event(
                    component="lens.nexus.backend",
                    event="nexus.mcp.hub_providers_cache",
                    level="debug",
                    outcome="miss",
                    summary=f"hub providers probed live (reachable={gateway_reachable}, providers={len(providers)})",
                    data={"hit": False, "reachable": gateway_reachable, "providers": len(providers)},
                )
            except Exception:
                pass
            return providers, gateway_reachable

        if isinstance(hub_inflight, dict):
            task = asyncio.create_task(_probe_live())
            hub_inflight[cache_key] = task
            try:
                res_providers, res_reachable = await task
                return deepcopy(res_providers), res_reachable
            finally:
                if hub_inflight.get(cache_key) is task:
                    hub_inflight.pop(cache_key, None)
        return await _probe_live()

    async def _resolve_member_account_metadata(
        self,
        *,
        agent_id: str | None,
        harness: str | None,
        expected_gateway_url: str | None = None,
    ) -> dict[str, Any] | None:
        """Best-effort, source-fenced read of one agent's attached account metadata.

        Routes through the narrow control client (`accounts:read`, never `admin:*`) and
        returns strictly projected metadata (never secrets/tokens/files), or `None` when
        unavailable, unattached, or mismatched against `expected_gateway_url`.
        """
        if not isinstance(agent_id, str) or not agent_id.strip():
            return None
        configured = self._configured_gateway()
        bridge_only = isinstance(expected_gateway_url, str) and expected_gateway_url.strip().startswith("bridge://")
        if expected_gateway_url and configured and not bridge_only:
            if not _same_nexus(expected_gateway_url, configured):
                return None
        try:
            accounts_mgr = getattr(self, "_accounts_mgr", None)
            if bridge_only:
                if accounts_mgr is not None and hasattr(accounts_mgr, "_try_local_bridge_read"):
                    data = await asyncio.wait_for(
                        accounts_mgr._try_local_bridge_read("accounts.list", {}),
                        timeout=2.5,
                    )
                else:
                    return None
            elif (
                not expected_gateway_url
                and accounts_mgr is not None
                and hasattr(accounts_mgr, "accounts_list")
            ):
                data = await asyncio.wait_for(accounts_mgr.accounts_list(), timeout=2.5)
            else:
                if expected_gateway_url:
                    nexus_client = await self._source_client(expected_gateway_url)
                else:
                    nexus_client = await self._nexus()
                transport = await nexus_client._transport()
                data = await asyncio.wait_for(transport.get("/api/v1/accounts"), timeout=2.5)
        except Exception:
            return None
        if not isinstance(data, dict):
            return None
        accounts = data.get("accounts")
        if not isinstance(accounts, list):
            return None
        return select_member_account(accounts, agent_id=agent_id, harness=harness)

    async def agent_config_read(
        self, body: NexusAgentConfigReadArgs, app_handle: "AppHandle"
    ) -> NexusAgentConfigReadResult:
        """Read plugin-owned hierarchical agent config store (revision 2) and resolved effective view."""
        store = self._require_agent_config_store()
        effective_gateway_url = self._effective_local_skills_gateway(
            body.expected_gateway_url
        )
        discovered_skills: list[dict[str, Any]] = []
        if is_local_gateway_url(effective_gateway_url):
            try:
                discovered_skills = await asyncio.to_thread(
                    discover_agent_skills,
                    body.harness,
                    body.cwd,
                    effective_gateway_url,
                )
            except Exception:
                discovered_skills = []
        member_account = await self._resolve_member_account_metadata(
            agent_id=body.agent_id,
            harness=body.harness,
            expected_gateway_url=body.expected_gateway_url,
        )
        try:
            snap = store.snapshot()
            effective = store.resolve_effective_view(
                harness=body.harness,
                project=body.project,
                role=body.role,
                group_ids=body.group_ids,
                agent_id=body.agent_id,
                discovered_skills=discovered_skills,
                member_account=member_account,
            )
        except ValueError as error:
            raise PluginCommandError(str(error), kind="user") from error
        return NexusAgentConfigReadResult.model_validate(
            {
                "version": snap["version"],
                "multiGroupMode": snap["multiGroupMode"],
                "groups": snap["groups"],
                "agentGroups": snap["agentGroups"],
                "agentRoles": snap.get("agentRoles", {}),
                "agentProjects": snap.get("agentProjects", {}),
                "projectMembers": snap.get("projectMembers", {}),
                "agentDefaultProject": snap.get("agentDefaultProject", {}),
                "migrations": snap.get("migrations", {}),
                "scopes": snap["scopes"],
                "effective": effective,
            }
        )

    def _get_custom_mcp_tool_cache(self) -> CustomMcpToolCache:
        cache = getattr(self, "_custom_mcp_tool_cache", None)
        if cache is None:
            cache = CustomMcpToolCache()
            self._custom_mcp_tool_cache = cache
        return cache

    async def agent_config_library(
        self, body: NexusAgentConfigLibraryArgs, app_handle: "AppHandle"
    ) -> NexusAgentConfigLibraryResult:
        """Return the full available library of skills, Hub MCP providers, and custom MCP
        servers (with secret-free summaries, probed tool lists on local Gateways, and
        `locked: true` on `nexus-bus`) for the Project Team and Nexus Profile UIs."""
        store = self._require_agent_config_store()
        effective_gateway_url = self._effective_local_skills_gateway(
            body.expected_gateway_url
        )
        local_gateway = is_local_gateway_url(effective_gateway_url)
        configured_gateway = self._configured_gateway()
        gateway_matches = not (
            body.expected_gateway_url
            and configured_gateway
            and not _same_nexus(body.expected_gateway_url, configured_gateway)
        )
        probe_local_custom_mcp = local_gateway and gateway_matches
        discovered_skills: list[dict[str, Any]] = []
        if local_gateway:
            try:
                discovered_skills = await asyncio.to_thread(
                    discover_agent_skills,
                    body.harness,
                    body.cwd,
                    effective_gateway_url,
                )
            except Exception:
                discovered_skills = []

        stored_library = store.collect_library_items(
            project=body.project,
            include_specs=probe_local_custom_mcp,
        )
        custom_specs_to_probe: dict[str, dict[str, Any]] = {}
        if probe_local_custom_mcp:
            raw_specs = stored_library.get("customMcpSpecs")
            if isinstance(raw_specs, dict):
                custom_specs_to_probe = dict(raw_specs)
            if custom_specs_to_probe and (body.agent_id or body.project):
                try:
                    eff_view = store.resolve_effective_view(
                        harness=body.harness,
                        project=body.project,
                        agent_id=body.agent_id,
                    )
                    eff_lc = eff_view.get("launchConfig")
                    eff_mcp = eff_lc.get("mcpServers") if isinstance(eff_lc, dict) else None
                    if isinstance(eff_mcp, dict):
                        for sname, sspec in eff_mcp.items():
                            if isinstance(sname, str) and isinstance(sspec, dict):
                                custom_specs_to_probe[sname] = sspec
                except Exception:
                    pass

        if body.ask_again in custom_specs_to_probe:
            self._get_custom_mcp_tool_cache().forget(
                spec_fingerprint(body.ask_again, custom_specs_to_probe[body.ask_again])
            )

        (live_hub, gateway_reachable), custom_tools_by_server = await asyncio.gather(
            self._discover_live_hub_providers(
                agent_id=body.agent_id,
                expected_gateway_url=body.expected_gateway_url,
            ),
            discover_custom_mcp_tools(
                custom_specs_to_probe,
                cache=self._get_custom_mcp_tool_cache(),
            )
            if custom_specs_to_probe
            else asyncio.sleep(0, result={}),
        )

        # 1. Merge skills (local discovered skills first, then scope/role skills)
        merged_skills: dict[str, dict[str, Any]] = {}
        for item in discovered_skills:
            name = item.get("name")
            if not isinstance(name, str) or not name.strip():
                continue
            key = name.strip().lower()
            merged_skills[key] = {
                "name": name.strip(),
                "description": str(item.get("description") or ""),
                "source": item.get("source") or "user",
                **(
                    {"argument": item["argument"]}
                    if isinstance(item.get("argument"), str) and item["argument"]
                    else {}
                ),
                "locked": key == "nexus-bus",
                "allowedTools": list(item.get("allowedTools") or []),
                "requiredMcpServers": list(item.get("requiredMcpServers") or []),
            }
        for item in stored_library["scopeSkills"]:
            name = item["name"]
            key = name.lower()
            if key not in merged_skills:
                merged_skills[key] = dict(item)
            else:
                # Merge any requiredMcpServers / allowedTools from inline scope skill if disk had none
                existing = merged_skills[key]
                if not existing["allowedTools"] and item.get("allowedTools"):
                    existing["allowedTools"] = list(item["allowedTools"])
                if not existing["requiredMcpServers"] and item.get("requiredMcpServers"):
                    existing["requiredMcpServers"] = list(item["requiredMcpServers"])
                if item.get("locked"):
                    existing["locked"] = True

        skills_out = sorted(merged_skills.values(), key=lambda s: s["name"].lower())

        # 2. Merge Hub providers (always include locked `nexus-bus`, plus live + configured providers)
        if "nexus-bus" not in live_hub:
            live_hub["nexus-bus"] = {
                "id": "nexus-bus",
                "label": "Nexus Bus",
                "connected": gateway_reachable,
                "locked": True,
                "tools": {},
            }
        for pid in stored_library["knownHubProviders"]:
            canon = "nexus-bus" if pid.lower() in ("nexus-bus", "nexus_bus") else pid
            if canon not in live_hub:
                live_hub[canon] = {
                    "id": canon,
                    "label": "Nexus Bus" if canon == "nexus-bus" else canon,
                    "connected": False,
                    "locked": canon == "nexus-bus",
                    "tools": {},
                }

        hub_out: list[dict[str, Any]] = []
        for pid in sorted(live_hub, key=lambda k: (0 if k == "nexus-bus" else 1, k.lower())):
            entry = live_hub[pid]
            tools_map = entry.get("tools") or {}
            tools_list = [
                (
                    {"name": tname, "description": tdesc}
                    if isinstance(tdesc, str) and tdesc
                    else {"name": tname}
                )
                for tname, tdesc in sorted(tools_map.items(), key=lambda kv: kv[0].lower())
            ]
            hub_out.append(
                {
                    "id": entry["id"],
                    "label": entry.get("label") or entry["id"],
                    "connected": bool(entry.get("connected", False)),
                    "locked": bool(entry.get("locked", False)),
                    "tools": tools_list,
                }
            )

        custom_out = [
            {
                **item,
                "tools": list(custom_tools_by_server.get(item["name"], [])),
            }
            for item in stored_library["customMcpServers"]
        ]

        return NexusAgentConfigLibraryResult.model_validate(
            {
                "harness": normalize_harness(body.harness) or body.harness,
                "skills": skills_out,
                "hubProviders": hub_out,
                "customMcpServers": custom_out,
            }
        )

    async def _skill_shelf(self, work: Callable[..., Any], *args: Any) -> Any:
        """The skills of this computer; the agents of a Gateway elsewhere have others."""
        if not is_local_gateway_url(self._effective_local_skills_gateway(None)):
            raise PluginCommandError("The agents run on another computer, so Lens can not see their skills.", kind="user")
        try:
            return await asyncio.to_thread(work, *args)
        except (OSError, ValueError) as error:
            raise PluginCommandError(str(error), kind="user") from error

    async def skill_shelf(self, body: NexusSkillShelfArgs, app_handle: "AppHandle") -> NexusSkillShelfResult:
        """Every skill that lies on this computer, and which programs find it."""
        found = await self._skill_shelf(skill_shelf.find_skills, body.folders)
        return NexusSkillShelfResult.model_validate({"skills": [skill.to_dict() for skill in found]})

    async def skill_read(self, body: NexusSkillReadArgs, app_handle: "AppHandle") -> NexusSkillText:
        return NexusSkillText.model_validate(await self._skill_shelf(skill_shelf.read_skill, body.id, body.folders))

    async def skill_save(self, body: NexusSkillSaveArgs, app_handle: "AppHandle") -> NexusSkillText:
        return NexusSkillText.model_validate(await self._skill_shelf(skill_shelf.save_skill, body.id, body.text, body.sha256, body.folders))

    async def skill_packs(self, body: NexusSkillPacksArgs, app_handle: "AppHandle") -> NexusSkillPacksResult:
        """The packs that are here, and those in the catalogs on this computer."""
        found = await self._skill_shelf(lambda: [pack.to_dict() for pack in skill_packs.find_packs()])
        return NexusSkillPacksResult.model_validate({"packs": found})

    async def skill_pack(self, body: NexusSkillPackArgs, app_handle: "AppHandle") -> NexusSkillPackInside:
        return NexusSkillPackInside.model_validate(await self._skill_shelf(skill_packs.look_into, body.id))

    async def skill_pack_fetch(self, body: NexusSkillPackArgs, app_handle: "AppHandle") -> NexusSkillPackFetched:
        """Looks into a pack that is not here, from its public source. Asked only when a person opens it."""
        return NexusSkillPackFetched.model_validate(await self._skill_shelf(skill_packs.fetch_and_look, body.id, self._looked_at_packs()))

    @staticmethod
    def _looked_at_packs() -> Path:
        from lens.appspace import CACHE_ROOT

        return CACHE_ROOT / "looked-at-packs"

    async def skill_pack_folder(self, body: NexusSkillPackPathArgs, app_handle: "AppHandle") -> NexusSkillPackFolder:
        return NexusSkillPackFolder.model_validate(await self._skill_shelf(skill_packs.list_folder, body.id, body.path, None, self._looked_at_packs()))

    async def skill_pack_file(self, body: NexusSkillPackPathArgs, app_handle: "AppHandle") -> NexusSkillPackFile:
        return NexusSkillPackFile.model_validate(await self._skill_shelf(skill_packs.read_file, body.id, body.path, None, self._looked_at_packs()))

    async def agent_access_summary(
        self, body: NexusAgentAccessSummaryArgs, app_handle: "AppHandle"
    ) -> NexusAgentAccessSummaryResult:
        """Return honest, read-only folder access, permission flags, and Nexus bridge hooks
        actually enforced for one agent's harness (D-119a)."""
        configured = self._configured_gateway()
        expected_gw = (body.expected_gateway_url or "").strip()
        configured_clean = (configured or "").strip()
        if expected_gw == "bridge://local":
            gateway_matches = not self._is_remote_gateway_override() and (
                not configured_clean or is_local_gateway_url(configured_clean)
            )
        else:
            gateway_matches = not (
                expected_gw
                and configured_clean
                and not _same_nexus(expected_gw, configured_clean)
            )

        live_harness: str | None = None
        live_cwd: str | None = None
        live_session_id: str | None = None
        is_remote = False
        auto_approve: bool | None = None

        if gateway_matches:
            # 1. Best-effort agent + active runtime inspection (skipped when bridge://local has no HTTP Gateway)
            if expected_gw != "bridge://local" and configured_clean != "bridge://local":
                try:
                    if body.expected_gateway_url:
                        nexus_client = await self._source_client(body.expected_gateway_url)
                    else:
                        nexus_client = await self._nexus()
                    portable = await nexus_client.agents.show(body.agent_id)
                    payload = portable.model_dump(by_alias=True)
                    agent_info = payload.get("agent") or {}
                    is_remote = agent_info.get("remote") is True
                    default_harness = agent_info.get("defaultHarness") or agent_info.get("harness")
                    runtimes = payload.get("runtimes") or []
                    dict_runtimes = [rt for rt in runtimes if isinstance(rt, dict)]
                    chosen_runtime = None
                    for rt in dict_runtimes:
                        if rt.get("active") is True:
                            chosen_runtime = rt
                            break
                    if chosen_runtime is None:
                        for rt in dict_runtimes:
                            if (
                                rt.get("active") is not False
                                and rt.get("stoppedAt") is None
                                and str(rt.get("presence") or "").lower() != "offline"
                            ):
                                chosen_runtime = rt
                                break
                    if chosen_runtime is None:
                        for rt in dict_runtimes:
                            if rt.get("stoppedAt") is None:
                                chosen_runtime = rt
                                break
                    if chosen_runtime is None and dict_runtimes:
                        # Prefer ACP transport and newest timestamp over older stopped legacy rows.
                        chosen_runtime = max(
                            dict_runtimes,
                            key=lambda rt: (
                                1 if str(rt.get("transport") or "").strip().lower() == "acp" else 0,
                                int(rt.get("startedAt") or 0) if isinstance(rt.get("startedAt"), (int, float)) else 0,
                                int(rt.get("lastHeartbeat") or 0) if isinstance(rt.get("lastHeartbeat"), (int, float)) else 0,
                            ),
                        )
                    if isinstance(chosen_runtime, dict):
                        live_harness = chosen_runtime.get("harness") or chosen_runtime.get("kind") or default_harness
                        raw_cwd = chosen_runtime.get("cwd")
                        if isinstance(raw_cwd, str) and raw_cwd.strip():
                            live_cwd = raw_cwd.strip()
                        raw_sid = chosen_runtime.get("runtimeId") or chosen_runtime.get("sessionId")
                        if isinstance(raw_sid, str) and raw_sid.strip():
                            live_session_id = raw_sid.strip()
                    elif isinstance(default_harness, str) and default_harness.strip():
                        live_harness = default_harness.strip()
                except Exception:
                    pass

            # 2. Best-effort live auto-approve state (local daemon IPC on this computer
            # when running without Gateway / in local-bridge mode; Gateway HTTP otherwise)
            if (
                not is_remote
                and body.agent_id not in (".", "..")
                and "/" not in body.agent_id
            ):
                target_gw = expected_gw or configured_clean
                use_local_daemon = not self._is_remote_gateway_override() and (
                    expected_gw == "bridge://local"
                    or configured_clean == "bridge://local"
                    or (
                        getattr(self, "_local_bridge_mode", False)
                        and (not target_gw or is_local_gateway_url(target_gw))
                    )
                )
                if use_local_daemon:
                    try:
                        auto_approve = await _daemon_ipc.query_agent_auto_approve(
                            body.agent_id,
                            timeout=2.5,
                        )
                    except Exception:
                        pass
                else:
                    try:
                        client, url = await self._client()
                        if not body.expected_gateway_url or _same_nexus(body.expected_gateway_url, url):
                            async with client:
                                resp = await client.get(
                                    f"{url}/api/v1/agents/{quote(body.agent_id, safe='')}/permissions/auto-approve",
                                    follow_redirects=False,
                                    timeout=2.5,
                                )
                                if resp.status_code == 200 and len(resp.content) <= 65536:
                                    auto_approve = gateway_auto_approve_enabled(resp.json())
                        else:
                            await client.aclose()
                    except Exception:
                        pass

        effective_harness = normalize_harness(body.harness or live_harness) or "claude"
        effective_cwd = body.cwd or live_cwd

        launch_settings: dict[str, Any] | None = None
        store = self._agent_config_store()
        if gateway_matches and store is not None:
            try:
                eff = store.resolve_effective_view(
                    harness=effective_harness,
                    project=body.project,
                    agent_id=body.agent_id,
                )
                lc = eff.get("launchConfig")
                if isinstance(lc, dict) and isinstance(lc.get("settings"), dict):
                    launch_settings = lc["settings"]
            except Exception:
                launch_settings = None

        summary = build_agent_access_summary(
            agent_id=body.agent_id,
            harness=effective_harness,
            cwd=effective_cwd,
            session_id=live_session_id,
            auto_approve=auto_approve,
            is_remote=is_remote,
            launch_settings=launch_settings,
        )
        return NexusAgentAccessSummaryResult.model_validate(summary)

    @staticmethod
    def _agent_config_mutation_payload(snap: dict[str, Any]) -> dict[str, Any]:
        return {
            "ok": True,
            "version": snap["version"],
            "multiGroupMode": snap["multiGroupMode"],
            "groups": snap["groups"],
            "agentGroups": snap["agentGroups"],
            "agentRoles": snap.get("agentRoles", {}),
            "agentProjects": snap.get("agentProjects", {}),
            "projectMembers": snap.get("projectMembers", {}),
            "agentDefaultProject": snap.get("agentDefaultProject", {}),
            "migrations": snap.get("migrations", {}),
            "scopes": snap["scopes"],
        }

    async def agent_config_set_scope(
        self, body: NexusAgentConfigSetScopeArgs, app_handle: "AppHandle"
    ) -> NexusAgentConfigMutationResult:
        """Update or reset one scope layer (`defaults|role:*|project:*/role:*|group:*|agent:*|project:*|project:*/agent:*`)."""
        store = self._require_agent_config_store()
        try:
            store.set_scope(
                body.scope,
                settings=body.settings,
                mcp_servers=body.mcp_servers,
                hub_grants=body.hub_grants,
                skills=body.skills,
                instructions=body.instructions,
                clear_instructions=body.clear_instructions,
                instructions_author=body.instructions_author,
                expected_instructions_version=body.expected_instructions_version,
                reset=body.reset,
            )
            snap = store.snapshot()
        except ValueError as error:
            raise PluginCommandError(str(error), kind="user") from error
        return NexusAgentConfigMutationResult.model_validate(
            self._agent_config_mutation_payload(snap)
        )

    async def agent_config_set_groups(
        self, body: NexusAgentConfigSetGroupsArgs, app_handle: "AppHandle"
    ) -> NexusAgentConfigMutationResult:
        """Manage config groups, `multiGroupMode`, and per-agent group assignments."""
        store = self._require_agent_config_store()
        try:
            if body.multi_group_mode is not None:
                store.set_multi_group_mode(body.multi_group_mode)
            if body.upsert_group is not None:
                gid = body.upsert_group.get("id", "")
                label = body.upsert_group.get("label")
                store.upsert_group(gid, label=label)
            if body.delete_group is not None:
                store.delete_group(body.delete_group)
            if body.assign_agent_id is not None:
                store.assign_agent_groups(
                    body.assign_agent_id,
                    list(body.group_ids or []),
                )
            snap = store.snapshot()
        except ValueError as error:
            raise PluginCommandError(str(error), kind="user") from error
        return NexusAgentConfigMutationResult.model_validate(
            self._agent_config_mutation_payload(snap)
        )

    async def _sync_session_launch_config_after_role_change(
        self,
        *,
        project_id: str,
        agent_id: str,
        snap: dict[str, Any],
        removed: bool = False,
        prev_default_project: str | None = None,
        pinned_client: Any = None,
        pinned_scope: tuple[str, NexusAuth] | None = None,
        pinned_source_generation: int | None = None,
        expected_gateway_url: str | None = None,
    ) -> dict[str, Any] | None:
        """Push freshly compiled launchConfig to Nexus when an agent's project role changes.

        Best-effort: never rolls back a saved role assignment if Nexus is offline or predates the
        `PUT /api/v1/agents/:id/launch-config` endpoint; returns an honest capability report instead.
        """
        from .agent_config import detect_mcp_hub_deny_enforced, role_delivery_capabilities

        raw_new_default = snap.get("agentDefaultProject", {}).get(agent_id) or snap.get(
            "agentProjects", {}
        ).get(agent_id)
        canonical_new_default = (
            self._resolve_canonical_project_id(raw_new_default) or raw_new_default
            if raw_new_default
            else None
        )
        # Always sync across all of the agent's project memberships — including non-default
        # projects — so adding, updating, or removing a role in any project reaches the
        # running program without mixing roles across projects.
        sync_project = canonical_new_default or (None if removed else project_id)

        session_id: str | None = None
        harness: str | None = None
        mode: str | None = None
        captured_scope: tuple[str, NexusAuth] | None = pinned_scope
        captured_gen = (
            pinned_source_generation
            if pinned_source_generation is not None
            else getattr(self, "_session_source_generation", None)
        )
        deferred_reason: str | None = None

        def _dispatch_guard() -> None:
            if (
                getattr(self, "_login_in_progress", 0)
                or getattr(self, "_session_source_generation", None) != captured_gen
            ):
                raise PluginCommandError(
                    "Gateway source generation changed before dispatch", kind="user"
                )

        def _deferred_report(*, extra_note: str | None = None) -> dict[str, Any]:
            report = role_delivery_capabilities(
                harness,
                mode=mode,
                live_update_applied=False,
                hub_enforced=detect_mcp_hub_deny_enforced(),
            )
            if extra_note:
                limits = list(report.get("limitations") or [])
                if extra_note not in limits:
                    limits.append(extra_note)
                report["limitations"] = limits
            return report

        try:
            if getattr(self, "_login_in_progress", 0):
                return _deferred_report()
            if pinned_scope is not None:
                await self._check_captured_source(*pinned_scope)
                _dispatch_guard()
                if pinned_client is not None and hasattr(pinned_client, "agents"):
                    shown = await pinned_client.agents.show(agent_id)
                else:
                    show_client, pinned_url, pinned_auth = await self._captured_source(
                        pinned_scope[0],
                        expected_source_generation=captured_gen,
                    )
                    captured_scope = (pinned_url, pinned_auth)
                    shown = await show_client.agents.show(agent_id)
                await self._check_captured_source(*captured_scope)
                _dispatch_guard()
            elif expected_gateway_url:
                show_client, pinned_url, pinned_auth = await self._captured_source(
                    expected_gateway_url,
                    expected_source_generation=captured_gen,
                )
                captured_scope = (pinned_url, pinned_auth)
                shown = await show_client.agents.show(agent_id)
                await self._check_captured_source(pinned_url, pinned_auth)
                _dispatch_guard()
            else:
                portable = await self._nexus()
                if pinned_source_generation is None:
                    captured_gen = getattr(self, "_session_source_generation", None)
                _dispatch_guard()
                raw_scope = getattr(self, "_portable_scope", None)
                if raw_scope is not None:
                    gateway_hint = (
                        portable.configured_gateway
                        if isinstance(getattr(portable, "configured_gateway", None), str)
                        and portable.configured_gateway
                        else raw_scope[0]
                    )
                    show_client, pinned_url, pinned_auth = await self._captured_source(
                        gateway_hint,
                        expected_source_generation=captured_gen,
                    )
                    captured_scope = (pinned_url, pinned_auth)
                    shown = await show_client.agents.show(agent_id)
                    await self._check_captured_source(pinned_url, pinned_auth)
                    _dispatch_guard()
                else:
                    shown = await portable.agents.show(agent_id)
                    _dispatch_guard()
            payload = shown.model_dump(by_alias=True)
            agent_obj = payload.get("agent") if isinstance(payload, dict) else None
            if isinstance(agent_obj, dict):
                harness = normalize_harness(agent_obj.get("defaultHarness"))
            runtimes = payload.get("runtimes") if isinstance(payload, dict) else None
            if isinstance(runtimes, list):
                active_local: list[dict[str, Any]] = []
                for rt in runtimes:
                    if not isinstance(rt, dict):
                        continue
                    if rt.get("active") is not True or rt.get("remote") is True:
                        continue
                    raw_sid = rt.get("runtimeId") or rt.get("sessionId")
                    if isinstance(raw_sid, str) and raw_sid.strip():
                        active_local.append(rt)
                if len(active_local) == 1:
                    chosen = active_local[0]
                    raw_sid = chosen.get("runtimeId") or chosen.get("sessionId")
                    session_id = str(raw_sid).strip()
                    if isinstance(chosen.get("harness"), str) and chosen["harness"].strip():
                        harness = normalize_harness(chosen["harness"])
                    raw_transport = str(chosen.get("transport") or "").strip().lower()
                    raw_mode = str(chosen.get("mode") or "").strip().lower()
                    if raw_mode in ("headed", "headless"):
                        mode = raw_mode
                    elif raw_transport == "acp":
                        mode = "headless"
                    elif raw_transport:
                        mode = "headed"
                elif len(active_local) > 1:
                    deferred_reason = (
                        "Multiple active local runtimes exist for this agent; live role update "
                        "was deferred and will apply on next start or restart."
                    )
        except Exception:
            return _deferred_report()

        if not session_id:
            return _deferred_report(extra_note=deferred_reason)

        try:
            launch_config = self.resolve_agent_launch_config(
                harness=harness,
                project=sync_project,
                agent_id=agent_id,
            )
            if captured_scope is not None:
                await self._check_captured_source(*captured_scope)
            _dispatch_guard()
            resp = await self._put_json(
                f"/api/v1/agents/{quote(agent_id, safe='')}/launch-config",
                {"sessionId": session_id, "launchConfig": launch_config},
                captured_scope=captured_scope,
                dispatch_guard=_dispatch_guard,
            )
            if captured_scope is not None:
                await self._check_captured_source(*captured_scope)
            _dispatch_guard()
            if isinstance(resp, dict) and isinstance(resp.get("report"), dict):
                return resp["report"]
        except Exception:
            logger.debug(
                "live launch-config sync deferred for %s/%s; role applies on next start",
                agent_id,
                session_id,
            )
        return _deferred_report()

    async def agent_config_set_project_member(
        self, body: NexusAgentConfigSetProjectMemberArgs, app_handle: "AppHandle"
    ) -> NexusAgentConfigMutationResult:
        """Assign, update, or remove one agent's per-project role membership."""
        from .agent_config import ProjectMemberRoleConflict

        store = self._require_agent_config_store()
        canonical_project = self._resolve_canonical_project_id(body.project_id) or body.project_id
        prev_snap = store.snapshot()
        prev_default = prev_snap.get("agentDefaultProject", {}).get(body.agent_id) or prev_snap.get(
            "agentProjects", {}
        ).get(body.agent_id)
        try:
            if body.remove:
                store.remove_project_member(
                    canonical_project,
                    body.agent_id,
                    clear_overrides=body.clear_overrides,
                    expected_member_present=body.expected_member_present,
                    expected_role_id=body.expected_role_id,
                )
            else:
                store.set_project_member(
                    canonical_project,
                    body.agent_id,
                    role_id=body.role_id,
                    set_default_project=body.set_default_project,
                    expected_member_present=body.expected_member_present,
                    expected_role_id=body.expected_role_id,
                )
            snap = store.snapshot()
        except ProjectMemberRoleConflict as error:
            raise PluginCommandError(str(error), kind="conflict") from error
        except ValueError as error:
            raise PluginCommandError(str(error), kind="user") from error
        role_delivery = await self._sync_session_launch_config_after_role_change(
            project_id=canonical_project,
            agent_id=body.agent_id,
            snap=snap,
            removed=body.remove,
            prev_default_project=prev_default,
        )
        payload = self._agent_config_mutation_payload(snap)
        if role_delivery is not None:
            payload["roleDelivery"] = role_delivery
        return NexusAgentConfigMutationResult.model_validate(payload)

    def _check_lifecycle_source_fence(
        self, expected_source_generation: str | None
    ) -> None:
        if getattr(self, "_login_in_progress", 0) > 0:
            raise PluginCommandError(
                "Sign-in is in progress; agent lifecycle action cancelled",
                kind="user",
            )
        if (
            expected_source_generation is not None
            and getattr(self, "_session_source_generation", None) != expected_source_generation
        ):
            raise PluginCommandError(
                "Gateway session scope changed; agent lifecycle action cancelled",
                kind="user",
            )

    def _build_lifecycle_dispatch_guard(
        self,
        *,
        expected_source_generation: str | None,
        captured_scope: tuple[str, NexusAuth] | None,
        expected_operator: NexusExpectedViewer | None,
    ) -> Callable[[], None]:
        # When expectedGatewayUrl was captured without an explicit
        # sourceGeneration, pin the settled generation from _captured_source so
        # a same-Gateway login completing mid-await cannot pass even if cookies
        # match or revert.
        pinned_generation = (
            expected_source_generation
            if expected_source_generation is not None
            else (
                getattr(self, "_session_source_generation", None)
                if captured_scope is not None
                else None
            )
        )
        expected_identity = (
            (
                expected_operator.local_operator_name,
                expected_operator.local_operator_project,
            )
            if expected_operator is not None
            else None
        )

        def _guard() -> None:
            self._check_lifecycle_source_fence(pinned_generation)
            if captured_scope is not None and expected_identity is not None:
                gateway, auth = captured_scope
                if (
                    not auth.bearer
                    or self._scoped_bearer(gateway) != auth.bearer
                    or self._channel_history_identity(gateway) != expected_identity
                ):
                    raise PluginCommandError(
                        "Gateway operator changed; agent lifecycle action cancelled",
                        kind="user",
                    )

        return _guard

    async def _agent_lifecycle(
        self,
        name: str,
        action: str,
        *,
        node: str | None = None,
        expected_gateway_url: str | None = None,
        expected_operator: NexusExpectedViewer | None = None,
        expected_source_generation: str | None = None,
    ) -> NexusOkResult:
        self._check_lifecycle_source_fence(expected_source_generation)
        captured_scope = None
        if expected_gateway_url is not None:
            _, gateway, auth = await self._captured_source(
                expected_gateway_url,
                mismatch="agent gateway no longer matches the captured gateway",
            )
            captured_scope = (gateway, auth)
        dispatch_guard = self._build_lifecycle_dispatch_guard(
            expected_source_generation=expected_source_generation,
            captured_scope=captured_scope,
            expected_operator=expected_operator,
        )
        dispatch_guard()
        params = {action: "1", **({"node": node} if node else {})}
        try:
            payload = await self._delete_json(
                f"/api/v1/agents/{quote(name, safe='')}",
                params,
                captured_scope=captured_scope,
                not_found_message=AGENT_NOT_FOUND_MESSAGE,
                dispatch_guard=dispatch_guard,
            )
            require_lifecycle_result(payload, action)
        except NexusError as error:
            raise PluginCommandError(str(error), kind=error.kind) from None
        except ValueError:
            raise PluginCommandError(
                "Nexus Gateway returned an invalid agent lifecycle result", kind="upstream"
            ) from None
        self._invalidate_roster_cache(
            gateway=expected_gateway_url,
            members=True,
            runtimes=True,
            reason=f"agent_lifecycle:{action}",
        )
        return NexusOkResult()

    # -- observe (live, never poll) ---------------------------------------------
    async def observe_tail(
        self, body: NexusObserveArgs, app_handle: "AppHandle"
    ) -> NexusObserveTailResult:
        """Tail the AG-UI observe buffer for a session/thread; starts the
        stream reader on first call.  wire: nexus.observe_tail"""
        client = await self._nexus()
        url = client.configured_gateway
        if (
            body.expected_gateway_url is not None
            and not _same_nexus(body.expected_gateway_url, url)
        ):
            raise PluginCommandError(
                "session gateway no longer matches the captured gateway", kind="user"
            )
        self._bind_session_stream_emitter(app_handle)
        _assert_loopback(url)
        generation = self._session_source_generation
        headers = {}
        bearer = self._scoped_bearer(url)
        if bearer:
            headers["Authorization"] = authorization_header(bearer)
        cookie, csrf = self._scoped_pair(url)
        protocols: tuple[str, ...] = ()
        # The tail shares the live/command reader. Preserve its exact
        # authentication options: a read must not downgrade the socket and
        # make ObserveRegistry retire its buffered live output.
        if cookie and csrf:
            headers["Cookie"] = f"nexus_human={cookie}; nexus_csrf={csrf}"
            protocols = (f"nexus-csrf.{csrf}",)
        elif cookie and not bearer:
            headers["Cookie"] = f"nexus_human={cookie}"
        captured_auth = NexusAuth(
            gateway=url, bearer=bearer, human_cookie=cookie, csrf_token=csrf
        )
        exact = bool(body.agent_id and body.session_id)
        viewer = self._channel_history_viewer(url) if exact else None
        will_await_cache = self._will_await_cached_live_stream_id(
            url, body.agent_id, body.session_id, viewer, body.node
        )
        initial_last_stream_id = await self._cached_live_stream_id(
            url, body.agent_id, body.session_id, body.node
        )
        initial_unfinished_tools = await self._load_cached_unfinished_tools(
            url, viewer, body.agent_id, body.session_id, body.node
        )
        await self._fence_observer_read(
            url,
            generation,
            viewer,
            captured_auth,
            check_source=will_await_cache,
            exact=exact,
        )
        ensure_kwargs: dict[str, Any] = {
            "protocols": protocols,
            "expected_agent_id": body.agent_id,
            **({"expected_node": body.node} if body.node is not None else {}),
        }
        if initial_last_stream_id is not None:
            ensure_kwargs["initial_last_stream_id"] = initial_last_stream_id
        if initial_unfinished_tools:
            ensure_kwargs["initial_unfinished_tools"] = initial_unfinished_tools
        reader = (
            self._observers.ensure(
                url,
                headers,
                body.name,
                body.session_id,
                **ensure_kwargs,
            )
            if body.session_id or body.agent_id
            else self._observers.ensure(url, headers, body.name, protocols=protocols)
        )
        mark_active = getattr(reader, "mark_active", None)
        if callable(mark_active):
            try:
                mark_active(
                    mount_epoch=body.observer_epoch,
                    client_id=body.observer_client_id,
                )
            except TypeError:
                mark_active(mount_epoch=body.observer_epoch)
        with _lease_reader(reader, self._observers):
            raw_events, snapshot_stream_id, stream_id_cleared, writer_id, write_epoch = (
                self._take_live_tail(reader)
            )
            events = [NexusObserveEvent.model_validate(e) for e in raw_events]
            # Liveness refers to this reader's actual rows, including on an empty
            # delta reply. A restored historical tool cannot prove the reader caught up.
            live_proof = {"tailAgentSeen": any(event.role != "operator" for event in events)}
            if body.probe_tool_id:
                live_proof.update(probedToolId=body.probe_tool_id,
                                  tailHasProbedTool=any(event.tool and event.tool.id == body.probe_tool_id for event in events))
            meta = {}
            if body.expected_gateway_url and body.agent_id and body.session_id and viewer:
                scoped_viewer = self._scoped_lane_viewer(viewer, body.node)
                def current():
                    return generation == self._session_source_generation and self._channel_history_viewer(url) == viewer
                try:
                    # Keep observation-only rows. Queue state, command authority and
                    # turn activity always come from the current observer.
                    rows, meta = await asyncio.to_thread(lane_history.keep_live,
                        lane_history.LaneHistoryStore(self._host.storage_dir, url, host_data=self._host_data()),
                        (scoped_viewer, body.agent_id, body.session_id),
                        [event.model_dump(by_alias=True) for event in events],
                        body.if_tail_unchanged,
                        current,
                        last_stream_id=snapshot_stream_id,
                        clear_stream_id=(snapshot_stream_id is None and stream_id_cleared),
                        writer_id=writer_id,
                        write_epoch=write_epoch)
                    events = [NexusObserveEvent.model_validate(row) for row in rows]
                except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
                    logger.exception("observed lane copy unavailable")
                await self._check_captured_source(url, captured_auth)
                if not current():
                    raise PluginCommandError("Gateway or operator changed; discard stale tail", kind="user")
        has_queue_live = hasattr(reader, "queue_live")
        queue_payload = (
            reader.queue_snapshot()
            if (reader.queue_live if has_queue_live else True)
            else None
        )
        delivery_snapshot = getattr(reader, "delivery_events_snapshot", None)
        delivery_epoch_val = getattr(reader, "delivery_epoch", None)
        delivery_epoch = (
            delivery_epoch_val
            if isinstance(delivery_epoch_val, str) and delivery_epoch_val
            else None
        )
        delivery_events = (
            delivery_snapshot(
                after_seq=body.after_delivery_seq,
                after_epoch=body.after_delivery_epoch,
            )
            if callable(delivery_snapshot)
            else None
        )
        kept = None
        if body.with_submissions and exact and not body.node:
            heard = {command["clientMessageId"]: command["commandId"] for command in (queue_payload or {}).get("commands") or ()
                     if command.get("correlationOwned") is True and command.get("clientMessageId") and command.get("commandId")}
            try:
                still_open, dismissed = await asyncio.to_thread(
                    SubmissionJournal(self._host.storage_dir, host_data=self._host_data()).left_open,
                    self._submission_scope(url), self._dismissal_viewer(url), body.agent_id, body.session_id, heard)
                kept = {"open": still_open, "dismissed": dismissed}
            except (OSError, sqlite3.Error, ValueError):
                logger.exception("kept submissions unavailable")
        return NexusObserveTailResult(
                events=events, **meta, **live_proof, submissions=kept,
                live=reader.live,
                activityLive=bool(getattr(reader, "activity_live", False)),
                turnActive=reader.turn_active,
                queue=queue_payload,
                deliveryEpoch=delivery_epoch,
                deliveryEvents=delivery_events or None,
                turnError=turn_error if isinstance(turn_error := getattr(reader, "last_turn_error", None), str) else None,
                turnErrorAt=getattr(reader, "last_turn_error_at", None) if isinstance(turn_error, str) else None,
                streamError=_stream_error_of(reader),
                sourceGeneration=client.sessions.source_generation,
            )

    async def queue_snapshot(
        self, body: NexusObserveArgs, app_handle: "AppHandle"
    ) -> NexusQueueSnapshotResult:
        """Read the daemon-owned queue for deterministic conflict repair."""
        client = await self._nexus()
        source_generation = client.sessions.source_generation
        try:
            portable = await client.sessions.queue_snapshot(
                name=body.name, agent_id=body.agent_id, session_id=body.session_id, gateway=body.gateway,
                **({"client_message_id": body.client_message_id} if body.client_message_id is not None else {}),
                **({"node": body.node} if body.node is not None else {}),
            )
        except (PluginCommandError, NexusUpstreamError) as err:
            if is_session_not_retained_error(
                getattr(err, "status_code", None),
                error_code=getattr(err, "error_code", None),
                body_text=getattr(err, "gateway_text", None) or str(err),
            ):
                if source_generation != self._session_source_generation:
                    raise PluginCommandError("session source changed during queue read", kind="upstream") from err
                return NexusQueueSnapshotResult(
                    sourceGeneration=source_generation,
                    target=body.name,
                    sessionId=body.session_id,
                    sessionNotRetained=True,
                    retiredReason="session_not_retained",
                )
            raise
        if source_generation != self._session_source_generation:
            raise PluginCommandError("session source changed during queue read", kind="upstream")
        try:
            payload = portable.model_dump(by_alias=True)
            result = NexusQueueSnapshotResult.model_validate({**payload, "sourceGeneration": source_generation})
            if body.agent_id and body.session_id:
                reader = (
                    self._observers.lookup(client.configured_gateway, body.agent_id, body.session_id, body.node)
                    if body.node is not None
                    else self._observers.lookup(client.configured_gateway, body.agent_id, body.session_id)
                )
                if reader is not None and reader.source_generation == source_generation:
                    reader.reconcile_queue_snapshot(payload)
            return result
        except Exception as err:  # noqa: BLE001 — malformed upstream wire
            raise PluginCommandError(
                f"Nexus returned an invalid queue snapshot for {body.name}",
                kind="upstream",
            ) from err

    async def reconcile_native_queued(
        self, body: NexusReconcileNativeQueuedArgs, app_handle: "AppHandle"
    ) -> NexusReconcileNativeQueuedResult:
        """Return locally cached native-delivery proofs without scanning Gateway history.

        Delivery confirmation is driven strictly by Nexus ``delivery_status`` events;
        full-history polling rescans via Gateway recordings are permanently removed.
        """
        generation = self._session_source_generation
        if body.source_generation != generation:
            raise PluginCommandError("Gateway history scope changed; discard stale read", kind="config")
        scope = await self._recording_auth_scope()
        if not _same_nexus(scope.gateway, body.expected_gateway_url) or scope.generation != generation:
            raise PluginCommandError("Gateway history scope changed; discard stale read", kind="config")

        requested = [
            {
                "commandId": item.command_id,
                "clientMessageId": item.client_message_id,
                "text": item.text,
            }
            for item in body.commands
        ]
        viewer = self._dismissal_viewer(scope.gateway)
        journal = SubmissionJournal(self._host.storage_dir, host_data=self._host_data())
        cached: list[dict] = []
        try:
            cached = await asyncio.to_thread(
                journal.native_delivered, viewer, body.agent_id, body.session_id, requested
            )
        except (OSError, sqlite3.Error, ValueError):
            logger.exception("native delivery cache read unavailable")

        if self._session_source_generation != generation or scope != await self._recording_auth_scope():
            raise PluginCommandError("Gateway history scope changed; discard stale read", kind="config")

        return NexusReconcileNativeQueuedResult(
            sessionId=body.session_id,
            sourceGeneration=generation,
            delivered=[NexusNativeQueuedItem.model_validate(item) for item in cached],
            complete=True,
        )

    async def observe_park(
        self, body: NexusObserveArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Mark a released warm observer as positively parked and checkpoint its tail.

        wire: nexus.observe_park
        """
        generation = self._session_source_generation
        if body.source_generation is not None and body.source_generation != generation:
            return NexusOkResult()
        park_gateway = body.gateway or body.expected_gateway_url
        target_reader = None
        raw_events: list[dict[str, Any]] = []
        snapshot_stream_id: str | None = None
        stream_id_cleared = False
        writer_id: str | None = None
        write_epoch: int | None = None
        park_node_scope = {"expected_node": body.node} if body.node is not None else {}
        if body.session_id and body.agent_id and park_gateway:
            lookup = getattr(self._observers, "lookup", None)
            target_reader = (
                lookup(park_gateway, body.agent_id, body.session_id, **park_node_scope)
                if callable(lookup)
                else None
            )
            if target_reader is not None:
                if (
                    body.source_generation is not None
                    and getattr(target_reader, "source_generation", None) != body.source_generation
                ):
                    return NexusOkResult()
                client_epoch_fn = getattr(target_reader, "client_mount_epoch", None)
                reader_epoch = (
                    client_epoch_fn(body.observer_client_id)
                    if callable(client_epoch_fn)
                    else getattr(target_reader, "mount_epoch", 0)
                )
                if (
                    body.observer_epoch is not None
                    and reader_epoch > body.observer_epoch
                ):
                    return NexusOkResult()
                other_clients_fn = getattr(target_reader, "has_other_active_clients", None)
                held_by_other = callable(other_clients_fn) and other_clients_fn(
                    body.observer_client_id
                )
                if held_by_other:
                    park_fn = getattr(self._observers, "park", None)
                    if callable(park_fn):
                        park_kwargs_fast: dict[str, Any] = {
                            "expected_agent_id": body.agent_id,
                            "base_url": park_gateway,
                            "client_id": body.observer_client_id,
                        }
                        if body.source_generation is not None:
                            park_kwargs_fast["expected_source_generation"] = body.source_generation
                        if body.observer_epoch is not None:
                            park_kwargs_fast["expected_mount_epoch"] = body.observer_epoch
                        park_kwargs_fast.update(park_node_scope)
                        try:
                            park_fn(body.name, body.session_id, **park_kwargs_fast)
                        except TypeError:
                            park_kwargs_fast.pop("client_id", None)
                            park_fn(body.name, body.session_id, **park_kwargs_fast)
                    return NexusOkResult()
                with _lease_reader(target_reader):
                    raw_events, snapshot_stream_id, stream_id_cleared, writer_id, write_epoch = (
                        self._take_live_tail(target_reader)
                    )
                    if raw_events or stream_id_cleared:
                        storage_dir = getattr(getattr(self, "_host", None), "storage_dir", None)
                        viewer = self._channel_history_viewer(park_gateway)
                        if storage_dir is not None and viewer:
                            agent_id = body.agent_id
                            session_id = body.session_id

                            def current():
                                return (
                                    generation == self._session_source_generation
                                    and self._channel_history_viewer(park_gateway) == viewer
                                )

                            try:
                                scoped_viewer = self._scoped_lane_viewer(viewer, body.node)
                                serialized = [
                                    NexusObserveEvent.model_validate(event).model_dump(
                                        by_alias=True
                                    )
                                    for event in raw_events
                                ]
                                await asyncio.to_thread(
                                    lane_history.keep_live,
                                    lane_history.LaneHistoryStore(storage_dir, park_gateway, host_data=self._host_data()),
                                    (scoped_viewer, agent_id, session_id),
                                    serialized,
                                    None,
                                    current,
                                    last_stream_id=snapshot_stream_id,
                                    clear_stream_id=(snapshot_stream_id is None and stream_id_cleared),
                                    writer_id=writer_id,
                                    write_epoch=write_epoch,
                                )
                            except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
                                logger.exception("observed lane checkpoint on park unavailable")
        if generation != self._session_source_generation:
            return NexusOkResult()
        park_fn = getattr(self._observers, "park", None)
        if callable(park_fn):
            park_kwargs: dict[str, Any] = {
                "expected_agent_id": body.agent_id,
                "base_url": park_gateway,
            }
            if body.source_generation is not None:
                park_kwargs["expected_source_generation"] = body.source_generation
            if body.observer_epoch is not None:
                park_kwargs["expected_mount_epoch"] = body.observer_epoch
            if body.observer_client_id is not None:
                park_kwargs["client_id"] = body.observer_client_id
            park_kwargs.update(park_node_scope)
            try:
                if body.session_id:
                    park_fn(body.name, body.session_id, **park_kwargs)
                else:
                    park_fn(body.name, **park_kwargs)
            except TypeError:
                park_kwargs.pop("client_id", None)
                if body.session_id:
                    park_fn(body.name, body.session_id, **park_kwargs)
                else:
                    park_fn(body.name, **park_kwargs)
        return NexusOkResult()

    async def observe_release_client(
        self, body: NexusObserveReleaseClientArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Release all observer claims held by one disconnected client (e.g. mobile peer).

        wire: nexus.observe_release_client
        """
        release_fn = getattr(self._observers, "release_client", None)
        if callable(release_fn):
            release_fn(body.observer_client_id)
        return NexusOkResult()

    async def observe_retry(
        self, body: NexusObserveArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Manual Retry for a lane parked on a repeating observe stream error.

        Restarts that reader's connection once; a no-op when nothing is parked.
        wire: nexus.observe_retry
        """
        generation = self._session_source_generation
        if body.source_generation is not None and body.source_generation != generation:
            return NexusOkResult()
        gateway = body.gateway or body.expected_gateway_url
        if not gateway:
            gateway = (await self._nexus()).configured_gateway
        lookup = getattr(self._observers, "lookup", None)
        if not (body.session_id and body.agent_id and gateway and callable(lookup)):
            return NexusOkResult()
        reader = (
            lookup(gateway, body.agent_id, body.session_id, body.node)
            if body.node is not None
            else lookup(gateway, body.agent_id, body.session_id)
        )
        retry = getattr(reader, "retry_stream", None)
        if callable(retry):
            retry()
        return NexusOkResult()

    async def observe_stop(
        self, body: NexusObserveArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        """Stop observing a target.  wire: nexus.observe_stop"""
        generation = self._session_source_generation
        if body.source_generation is not None and body.source_generation != generation:
            return NexusOkResult()
        stop_gateway = body.gateway or body.expected_gateway_url
        raw_events: list[dict[str, Any]] = []
        snapshot_stream_id: str | None = None
        stream_id_cleared = False
        stopped_target = False
        writer_id: str | None = None
        write_epoch: int | None = None
        if body.session_id and body.agent_id and stop_gateway:
            lookup = getattr(self._observers, "lookup", None)
            target_reader = (
                lookup(stop_gateway, body.agent_id, body.session_id, body.node)
                if callable(lookup) and body.node is not None
                else lookup(stop_gateway, body.agent_id, body.session_id)
                if callable(lookup)
                else None
            )
            if target_reader is not None:
                if (
                    body.source_generation is not None
                    and getattr(target_reader, "source_generation", None) != body.source_generation
                ):
                    return NexusOkResult()
                client_epoch_fn = getattr(target_reader, "client_mount_epoch", None)
                reader_epoch = (
                    client_epoch_fn(body.observer_client_id)
                    if callable(client_epoch_fn)
                    else getattr(target_reader, "mount_epoch", 0)
                )
                if (
                    body.observer_epoch is not None
                    and reader_epoch > body.observer_epoch
                ):
                    return NexusOkResult()
                release_client = getattr(target_reader, "release_client", None)
                if callable(release_client):
                    accepted, can_stop = release_client(
                        expected_mount_epoch=body.observer_epoch,
                        client_id=body.observer_client_id,
                    )
                    if not accepted or not can_stop:
                        return NexusOkResult()
                raw_events, snapshot_stream_id, stream_id_cleared, writer_id, write_epoch = (
                    self._take_live_tail(target_reader)
                )
                stop_reader = getattr(self._observers, "stop_reader", None)
                if callable(stop_reader):
                    stop_reader(target_reader)
                    stopped_target = True
        if not stopped_target:
            stop_node_kwargs: dict[str, Any] = {"expected_node": body.node} if body.node is not None else {}
            if body.observer_epoch is not None:
                stop_node_kwargs["expected_mount_epoch"] = body.observer_epoch
            if body.observer_client_id is not None:
                stop_node_kwargs["client_id"] = body.observer_client_id
            try:
                if body.session_id:
                    self._observers.stop(
                        body.name,
                        body.session_id,
                        expected_agent_id=body.agent_id,
                        base_url=stop_gateway,
                        **stop_node_kwargs,
                    )
                else:
                    self._observers.stop(
                        body.name,
                        expected_agent_id=body.agent_id,
                        base_url=stop_gateway,
                        **stop_node_kwargs,
                    )
            except TypeError:
                stop_node_kwargs.pop("expected_mount_epoch", None)
                stop_node_kwargs.pop("client_id", None)
                if body.session_id:
                    self._observers.stop(
                        body.name,
                        body.session_id,
                        expected_agent_id=body.agent_id,
                        base_url=stop_gateway,
                        **stop_node_kwargs,
                    )
                else:
                    self._observers.stop(
                        body.name,
                        expected_agent_id=body.agent_id,
                        base_url=stop_gateway,
                        **stop_node_kwargs,
                    )
        if (
            body.session_id
            and body.agent_id
            and stop_gateway
            and (raw_events or stream_id_cleared)
        ):
            storage_dir = getattr(getattr(self, "_host", None), "storage_dir", None)
            viewer = self._channel_history_viewer(stop_gateway)
            if storage_dir is not None and viewer:
                generation = self._session_source_generation
                agent_id = body.agent_id
                session_id = body.session_id

                def current():
                    return (
                        generation == self._session_source_generation
                        and self._channel_history_viewer(stop_gateway) == viewer
                    )

                try:
                    scoped_viewer = self._scoped_lane_viewer(viewer, body.node)
                    serialized = [
                        NexusObserveEvent.model_validate(event).model_dump(
                            by_alias=True
                        )
                        for event in raw_events
                    ]
                    await asyncio.to_thread(
                        lane_history.keep_live,
                        lane_history.LaneHistoryStore(storage_dir, stop_gateway, host_data=self._host_data()),
                        (scoped_viewer, agent_id, session_id),
                        serialized,
                        None,
                        current,
                        last_stream_id=snapshot_stream_id,
                        clear_stream_id=(
                            snapshot_stream_id is None and stream_id_cleared
                        ),
                        writer_id=writer_id,
                        write_epoch=write_epoch,
                    )
                except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
                    logger.exception("observed lane flush on stop unavailable")
        return NexusOkResult()


    # -- terminal (local daemon UDS bridge) -----------------------------------

    def _remember_local_terminal_gateway(self, discovered: dict) -> None:
        url = discovered.get("url")
        if isinstance(url, str) and url:
            self._local_terminal_gateway = (str(_nexus_home().resolve()), url.rstrip("/"))

    def _check_terminal_origin(self, body: NexusTerminalAttachArgs, home: str) -> None:
        if str(_nexus_home().resolve()) != home:
            raise PluginCommandError("terminal local Nexus home changed during lookup", kind="user")
        # The local bridge names this home directly, even before Gateway discovery.
        if body.expected_gateway_url == _LOCAL_BRIDGE:
            return
        if body.expected_gateway_url is not None:
            local = _gateway_discovery()
            # A Gateway PID/health is not daemon terminal liveness. Retain a
            # locally observed source binding if Gateway shutdown removes it.
            self._remember_local_terminal_gateway(local)
            expected = (home, body.expected_gateway_url.rstrip("/"))
            if getattr(self, "_local_terminal_gateway", None) != expected:
                raise PluginCommandError("terminal Gateway does not match the local Nexus home", kind="user")

    async def _local_terminal_member(self, body: NexusTerminalAttachArgs) -> NexusMember:
        selector = body.agent_id or (body.name.strip() if body.name else None)
        assert selector is not None  # complete exact tuple or validated legacy name
        try:
            if desktop_proof.is_desktop_backend():
                result = await _daemon_ipc.query_agent_show(selector, by_name=not body.agent_id)
            else:
                result = await read_local_terminal_agent(selector)
            agent = result.get("agent")
            rows = result.get("runtimes")
            if not isinstance(agent, dict) or not isinstance(rows, list) or agent.get("disabled") is True:
                raise ValueError("local terminal agent is unavailable")
            agent_id = agent.get("agentId")
            if not isinstance(agent_id, str) or not agent_id or (body.agent_id and agent_id != body.agent_id):
                raise ValueError("local terminal agent does not match the pane")
            matches = [row for row in rows if isinstance(row, dict)
                       and row.get("agentId") == agent_id and row.get("active") is True
                       and (not body.session_id or row.get("runtimeId") == body.session_id)]
            if len(matches) != 1:
                raise ValueError("local terminal agent session is unavailable")
            runtime = matches[0]
            return NexusMember(name=agent.get("name") or selector, agentId=agent_id,
                sessionId=runtime["runtimeId"], agent=runtime.get("harness"),
                presence=runtime.get("presence", "unknown"), role=agent.get("role"), currentWork=None)
        except _daemon_ipc.DaemonIpcUnavailable as error:
            raise PluginCommandError(str(error), kind="unavailable") from None
        except (LocalTerminalAgentError, NexusCliError) as error:
            raise PluginCommandError(str(error), kind="not_found") from error
        except (OSError, ValueError, KeyError, TimeoutError, RecursionError) as error:
            raise PluginCommandError("local daemon terminal agent/session is unavailable", kind="not_found") from error

    # -- two-node Gateway peer links (`/api/v1/links`) ------------------------

    @staticmethod
    def _raise_link_error(error: NexusError | PluginCommandError) -> NoReturn:
        if isinstance(error, NexusUpstreamError) or (
            isinstance(error, PluginCommandError)
            and getattr(error, "status_code", None) is not None
        ):
            status_code = getattr(error, "status_code", None)
            detail = getattr(error, "error_message", None) or str(error)
            error_code = getattr(error, "error_code", None)
            if error_code and error_code.lower() not in detail.lower():
                detail = f"[{error_code}] {detail}"
            kind = (
                "not_found"
                if status_code == 404
                else "unsupported"
                if status_code == 501
                else "auth"
                if status_code in (401, 403)
                else "user"
                if status_code in (400, 409, 410, 422)
                else "unavailable"
                if status_code == 503
                else "upstream"
            )
            raise PluginCommandError(detail, kind=kind) from None
        if isinstance(error, PluginCommandError):
            raise error
        raise PluginCommandError(str(error), kind=error.kind) from None

    async def links_list(
        self, body: NexusLinksListArgs, app_handle: "AppHandle"
    ) -> NexusLinksListResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            page = await client.links.list()
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusLinksListResult.model_validate(page.model_dump(by_alias=True))

    async def link_detail(
        self, body: NexusLinkNodeArgs, app_handle: "AppHandle"
    ) -> NexusLinkDetailResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            detail = await client.links.detail(body.node)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusLinkDetailResult.model_validate(detail.model_dump(by_alias=True))

    async def link_upsert(
        self, body: NexusLinkUpsertArgs, app_handle: "AppHandle"
    ) -> NexusLinkUpsertResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            result = await client.links.upsert(
                node=body.node,
                url=body.url,
                token=body.token,
                mode=body.mode,
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusLinkUpsertResult.model_validate(result.model_dump(by_alias=True))

    async def link_remove(
        self, body: NexusLinkNodeArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            await client.links.remove(body.node)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusOkResult()

    async def link_approve(
        self, body: NexusLinkNodeArgs, app_handle: "AppHandle"
    ) -> NexusLinkActionResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            result = await client.links.approve(body.node)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusLinkActionResult.model_validate(result.model_dump(by_alias=True))

    async def link_refuse(
        self, body: NexusLinkNodeArgs, app_handle: "AppHandle"
    ) -> NexusLinkActionResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            result = await client.links.refuse(body.node)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusLinkActionResult.model_validate(result.model_dump(by_alias=True))

    async def link_invites_list(
        self, body: NexusLinksListArgs, app_handle: "AppHandle"
    ) -> NexusLinkInvitesListResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            page = await client.links.list_invites()
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusLinkInvitesListResult.model_validate(page.model_dump(by_alias=True))

    async def link_invite_create(
        self, body: NexusLinkInviteCreateArgs, app_handle: "AppHandle"
    ) -> NexusLinkInviteCreateResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            result = await client.links.create_invite(
                node=body.node,
                mode=body.mode,
                owner_name=body.owner_name,
                expires_in_ms=body.expires_in_ms,
                public_url=body.public_url,
                visibility=body.visibility,
                grants=body.grants,
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusLinkInviteCreateResult.model_validate(result.model_dump(by_alias=True))

    async def link_invite_revoke(
        self, body: NexusLinkInviteRevokeArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            await client.links.revoke_invite(body.invite_id)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusOkResult()

    async def link_accept_preview(
        self, body: NexusLinkAcceptPreviewArgs, app_handle: "AppHandle"
    ) -> NexusLinkInvitePreviewResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            result = await client.links.preview_invite(
                invite_code=body.invite_code,
                probe_remote=body.probe_remote,
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusLinkInvitePreviewResult.model_validate(result.model_dump(by_alias=True))

    async def link_accept(
        self, body: NexusLinkAcceptArgs, app_handle: "AppHandle"
    ) -> NexusLinkUpsertResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            result = await client.links.accept_invite(
                invite_code=body.invite_code,
                node=body.node,
                url=body.url,
                token=body.token,
                mode=body.mode,
                visibility=body.visibility,
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusLinkUpsertResult.model_validate(result.model_dump(by_alias=True))

    async def link_visibility_set(
        self, body: NexusLinkVisibilitySetArgs, app_handle: "AppHandle"
    ) -> NexusLinkActionResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            result = await client.links.set_visibility(body.node, body.visibility)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusLinkActionResult.model_validate(result.model_dump(by_alias=True))

    async def link_threads_list(
        self, body: NexusLinkNodeArgs, app_handle: "AppHandle"
    ) -> NexusLinkThreadsListResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            page = await client.links.list_threads(body.node)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusLinkThreadsListResult.model_validate(page.model_dump(by_alias=True))

    async def link_thread_share(
        self, body: NexusLinkThreadArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            await client.links.share_thread(body.node, thread=body.thread)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusOkResult()

    async def link_thread_unshare(
        self, body: NexusLinkThreadArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            await client.links.unshare_thread(body.node, thread=body.thread)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusOkResult()

    async def session_presence(
        self, body: NexusSessionPresenceArgs, app_handle: "AppHandle"
    ) -> NexusSessionPresenceResult:
        client = await self._source_client(body.expected_gateway_url)
        try:
            result = await client.links.session_presence(
                body.session_id,
                agent_id=body.agent_id,
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusSessionPresenceResult.model_validate(result.model_dump(by_alias=True))

    async def session_hitl_status(
        self, body: NexusSessionHitlStatusArgs, app_handle: "AppHandle"
    ) -> NexusSessionHitlStatusResult:
        client = await self._source_client(body.expected_gateway_url)
        try:
            result = await client.links.session_hitl_status(
                body.session_id,
                agent_id=body.agent_id,
                node=body.node,
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusSessionHitlStatusResult.model_validate(result.model_dump(by_alias=True))

    # -- owner devices & per-node remote access ---------------

    async def devices_overview(
        self, body: NexusDevicesOverviewArgs, app_handle: "AppHandle"
    ) -> NexusDevicesOverviewResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            overview = await client.devices.overview()
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusDevicesOverviewResult.model_validate(overview.model_dump(by_alias=True))

    async def device_issue_enrollment(
        self, body: NexusDeviceIssueEnrollmentArgs, app_handle: "AppHandle"
    ) -> NexusIssuedEnrollmentResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            issued = await client.devices.issue_enrollment(ttl_ms=body.ttl_ms)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusIssuedEnrollmentResult.model_validate(issued.model_dump(by_alias=True))

    async def device_approve_enrollment(
        self, body: NexusDeviceApproveEnrollmentArgs, app_handle: "AppHandle"
    ) -> NexusApproveEnrollmentResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            result = await client.devices.approve_enrollment(
                body.enrollment_id,
                body.confirmation_code,
                role=body.role,
                owner_name=body.owner_name,
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusApproveEnrollmentResult.model_validate(result.model_dump(by_alias=True))

    async def device_refuse_enrollment(
        self, body: NexusDeviceRefuseEnrollmentArgs, app_handle: "AppHandle"
    ) -> NexusRefuseEnrollmentResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            result = await client.devices.refuse_enrollment(
                body.enrollment_id, reason=body.reason
            )
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusRefuseEnrollmentResult.model_validate(result.model_dump(by_alias=True))

    async def device_update_grants(
        self, body: NexusDeviceUpdateGrantsArgs, app_handle: "AppHandle"
    ) -> NexusUpdateDeviceGrantsResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            result = await client.devices.update_grants(body.device_id, body.scopes)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusUpdateDeviceGrantsResult.model_validate(result.model_dump(by_alias=True))

    async def device_revoke(
        self, body: NexusDeviceRevokeArgs, app_handle: "AppHandle"
    ) -> NexusRevokeDeviceResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            result = await client.devices.revoke_device(body.device_id, reason=body.reason)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusRevokeDeviceResult.model_validate(result.model_dump(by_alias=True))

    async def remote_access_get(
        self, body: NexusRemoteAccessGetArgs, app_handle: "AppHandle"
    ) -> NexusRemoteAccessSettingsResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        try:
            result = await client.devices.get_remote_access()
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusRemoteAccessSettingsResult.model_validate(result.model_dump(by_alias=True))

    async def remote_access_update(
        self, body: NexusRemoteAccessUpdateArgs, app_handle: "AppHandle"
    ) -> NexusRemoteAccessSettingsResult:
        client = await self._link_client(body.expected_gateway_url, owner=True)
        kwargs: dict[str, Any] = {}
        if body.carrier_mode is not None:
            kwargs["carrier_mode"] = body.carrier_mode
        if "public_url" in body.model_fields_set:
            kwargs["public_url"] = body.public_url
        if "relay_url" in body.model_fields_set:
            kwargs["relay_url"] = body.relay_url
        if "relay_consent_accepted" in body.model_fields_set and body.relay_consent_accepted is not None:
            kwargs["relay_consent_accepted"] = body.relay_consent_accepted
        try:
            result = await client.devices.update_remote_access(body.enabled, **kwargs)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return NexusRemoteAccessSettingsResult.model_validate(result.model_dump(by_alias=True))

    async def _run_device_command(self, gateway_url: str | None, fn, result_cls, *, owner: bool = True):
        client = await self._link_client(gateway_url, owner=owner)
        try:
            result = await fn(client.devices)
        except (NexusError, PluginCommandError) as error:
            self._raise_link_error(error)
        return result_cls.model_validate(result.model_dump(by_alias=True))

    async def owner_auth_state(
        self, body: NexusOwnerAuthStateArgs, app_handle: "AppHandle"
    ) -> NexusOwnerAuthStateResult:
        return await self._run_device_command(
            body.expected_gateway_url,
            lambda devices: devices.owner_auth_state(),
            NexusOwnerAuthStateResult,
            owner=False,  # Public device info and login keep their existing HTTP transport.
        )

    async def owner_signup_challenge(
        self, body: NexusOwnerSignupChallengeArgs, app_handle: "AppHandle"
    ) -> NexusOwnerSignupChallengeResult:
        return await self._run_device_command(
            body.expected_gateway_url,
            lambda devices: devices.owner_signup_challenge(owner_name=body.owner_name),
            NexusOwnerSignupChallengeResult,
        )

    async def owner_signup_register(
        self, body: NexusOwnerSignupRegisterArgs, app_handle: "AppHandle"
    ) -> NexusOwnerSignupRegisterResult:
        return await self._run_device_command(
            body.expected_gateway_url,
            lambda devices: devices.owner_signup_register(
                challenge_id=body.challenge_id,
                owner_name=body.owner_name,
                label=body.label,
                device_kind=body.device_kind,
                auth_kind=body.auth_kind,
                public_key_spki_b64=body.public_key_spki_b64,
                credential_id=body.credential_id,
                proof_assertion=body.proof_assertion.model_dump(
                    by_alias=True, exclude_none=True
                ),
            ),
            NexusOwnerSignupRegisterResult,
        )

    async def owner_passkey_revoke(
        self, body: NexusOwnerPasskeyRevokeArgs, app_handle: "AppHandle"
    ) -> NexusOwnerPasskeyRevokeResult:
        return await self._run_device_command(
            body.expected_gateway_url,
            lambda devices: devices.revoke_owner_passkey(
                body.device_id,
                scope=body.scope,
                reason=body.reason,
            ),
            NexusOwnerPasskeyRevokeResult,
        )

    async def terminal_attach(
        self, body: NexusTerminalAttachArgs, app_handle: "AppHandle"
    ) -> NexusTerminalAttachResult:
        """Resolve a local daemon runtime or remote Gateway WS terminal bridge."""
        attach_id = uuid.uuid4().hex

        def emit(payload: dict) -> None:
            app_handle.emit(TERMINAL_EVENT, payload)

        def retire(aid: str, instance: object) -> None:
            if self._terminals.get(aid) is instance:
                self._terminals.pop(aid, None)

        if body.node:
            gateway, headers, protocols, _b, _c, _csrf = await self._gateway_ws_auth(
                body.expected_gateway_url
            )
            base = httpx.URL(gateway.rstrip("/"))
            scheme = "wss" if base.scheme == "https" else "ws"
            query = urlencode({"node": body.node, "agentId": body.agent_id})
            ws_url = str(
                base.copy_with(
                    scheme=scheme,
                    path=f"/api/v1/agent-sessions/{quote(body.session_id, safe='')}/terminal",
                    query=query.encode("ascii"),
                )
            )
            try:
                attach = await RemoteTerminalAttach.open(
                    ws_url,
                    headers=headers,
                    protocols=protocols,
                    session_id=body.session_id,
                    emit=emit,
                    attach_id=attach_id,
                    on_exit=retire,
                )
            except RemoteTerminalHandshakeError as error:
                kind = (
                    "forbidden"
                    if error.status == 403
                    else "not_found"
                    if error.status == 404
                    else "unsupported"
                    if error.status == 400
                    else "upstream"
                )
                raise PluginCommandError(str(error), kind=kind) from error
            except Exception as error:
                raise PluginCommandError(
                    f"Remote terminal attach failed: {error}", kind="upstream"
                ) from error
            self._terminals[attach_id] = attach
            return NexusTerminalAttachResult(attach_id=attach_id)

        if not local_agent_terminals_supported():
            raise PluginCommandError(
                "Lens cannot open an agent's terminal on this computer yet.",
                kind="unsupported",
            )
        home = str(_nexus_home().resolve())
        self._check_terminal_origin(body, home)
        member = await self._local_terminal_member(body)
        # The awaited daemon read cannot authorize a replacement home/source.
        self._check_terminal_origin(body, home)

        # Keep the per-harness local CLI adapter, pinned to the daemon's
        # selected session. Never use name-based attach/revive as a fallback.
        try:
            command = harness_policies.terminal_attach_command(
                member.agent, member.name, session_id=member.session_id, nexus_home=home
            )
        except NexusCliError as error:
            raise PluginCommandError(str(error), kind="user") from error
        if command is not None:
            if desktop_proof.is_desktop_backend():
                if not member.session_id or command[1:] != ["pty-attach", member.session_id]:
                    raise PluginCommandError("Expected a session-bound terminal", kind="user")
                try:
                    await _daemon_ipc.authorize_terminal_client(member.session_id, Path(home))
                except (_daemon_ipc.DaemonIpcUnavailable, _daemon_ipc.DaemonIpcCommandRefused,
                        _daemon_ipc.DaemonIpcCommandUncertain):
                    raise PluginCommandError("Nexus could not confirm terminal attach", kind="unavailable") from None
                self._check_terminal_origin(body, home)
                # Never execute argv supplied by a descriptor.
                command = [command[0], "terminal-client", member.session_id]
            spawn_kwargs = (
                {"cols": body.cols, "rows": body.rows}
                if body.cols is not None and body.rows is not None
                else {}
            )
            attach = await SubprocessTerminalAttach.spawn(
                command, emit, attach_id, **spawn_kwargs
            )
            self._terminals[attach_id] = attach
            return NexusTerminalAttachResult(attach_id=attach_id)

        endpoint = read_terminal_endpoint_manifest(member.session_id)
        if endpoint is None:
            raise PluginCommandError(
                f"{member.name} has no live terminal (no PTY-backed runtime).",
                kind="not_found",
            )
        try:
            attach = await TerminalAttach.open(endpoint, emit, attach_id)
        except TimeoutError as error:
            raise PluginCommandError(
                f"Timed out attaching to {member.name}'s terminal ({error}).",
                kind="timeout",
            ) from None
        except (ConnectionRefusedError, FileNotFoundError) as error:
            raise PluginCommandError(
                f"{member.name}'s terminal socket is not accepting connections (daemon may be restarting): {error}",
                kind="unavailable",
            ) from None
        except (OSError, RuntimeError, ValueError) as error:
            raise PluginCommandError(
                f"Failed to attach to {member.name}'s terminal: {error}",
                kind="error",
            ) from None
        self._terminals[attach_id] = attach
        return NexusTerminalAttachResult(attach_id=attach_id)

    def _require_attach(
        self, attach_id: str
    ) -> TerminalAttach | SubprocessTerminalAttach | RemoteTerminalAttach:
        attach = self._terminals.get(attach_id)
        if attach is None:
            raise PluginCommandError(
                f"unknown terminal attach: {attach_id}", kind="not_found"
            )
        return attach

    async def terminal_start(
        self, body: NexusTerminalStartArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        attach = self._require_attach(body.attach_id)
        try:
            await attach.start()
        except RuntimeError as error:
            if self._terminals.get(body.attach_id) is attach:
                self._terminals.pop(body.attach_id)
            await attach.close()
            raise PluginCommandError(str(error), kind="not_found") from error
        return NexusOkResult()

    async def terminal_input(
        self, body: NexusTerminalInputArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        attach = self._require_attach(body.attach_id)
        await attach.write_input(base64.b64decode(body.data))
        return NexusOkResult()

    async def terminal_resize(
        self, body: NexusTerminalResizeArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        attach = self._require_attach(body.attach_id)
        await attach.write_resize(body.cols, body.rows)
        return NexusOkResult()

    async def terminal_detach(
        self, body: NexusTerminalDetachArgs, app_handle: "AppHandle"
    ) -> NexusOkResult:
        attach = self._terminals.pop(body.attach_id, None)
        if attach is not None:
            await attach.close()
        return NexusOkResult()


def _dm_refused(reason: str) -> NexusDmAgentResult:
    return NexusDmAgentResult(status="refused", reason=reason)


def _stream_error_of(reader: Any) -> dict[str, Any] | None:
    value = getattr(type(reader), "stream_error", None)
    error = reader.stream_error if isinstance(value, property) else None
    return error if isinstance(error, dict) else None


def _dm_gateway_error_detail(error: PluginCommandError | NexusUpstreamError) -> str:
    raw_message = getattr(error, "error_message", None)
    if isinstance(raw_message, str) and raw_message.strip():
        return " ".join(raw_message.split())[:160]
    return _gateway_error_words(getattr(error, "gateway_text", ""))


_PEER_NODE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_PEER_NODE_MSG_RE = re.compile(
    r"\bpeer\s+node\s+([^\s:;,.!?]+)\s+(?:is|was|unreachable|offline|disconnected)\b",
    re.IGNORECASE,
)


def _extract_unreachable_peer_node(detail: str) -> str | None:
    """Extract a validated non-whitespace peer node id from a Gateway error."""
    match = _PEER_NODE_MSG_RE.search(detail)
    if not match:
        return None
    candidate = match.group(1)
    if candidate.lower() in {
        "is",
        "was",
        "not",
        "currently",
        "unreachable",
        "offline",
        "disconnected",
        "link",
    }:
        return None
    if not _PEER_NODE_ID_RE.fullmatch(candidate):
        return None
    return candidate


def _dm_outcome_for_error(error: PluginCommandError | NexusUpstreamError) -> NexusDmAgentResult:
    """Refused when the Gateway was never reached or answered 4xx; anything else
    (including 503 ``peer_unreachable``, lost answers, or generic 5xx) may have
    been sent and returns ``unknown``."""
    status = getattr(error, "status_code", None)
    cause = error.__cause__
    gateway_text = getattr(error, "gateway_text", "")
    raw_code = getattr(error, "error_code", None) or parse_gateway_error(gateway_text).code
    error_code = raw_code.strip().lower() if isinstance(raw_code, str) else ""
    if isinstance(status, int) and 400 <= status < 500:
        detail = _dm_gateway_error_detail(error)
        words = f"Nexus refused the message ({status})"
        return _dm_refused(f"{words}: {detail}" if detail else words)
    if status == 503 and error_code == "peer_unreachable":
        peer_node = _extract_unreachable_peer_node(_dm_gateway_error_detail(error))
        machine = peer_node if peer_node else "the remote machine"
        return NexusDmAgentResult(
            status="unknown",
            reason=(
                f"Couldn't confirm delivery: {machine} is unreachable. "
                "Check after it reconnects before resending."
            ),
        )
    if isinstance(cause, (httpx.ConnectError, httpx.ConnectTimeout)):
        return _dm_refused("Nexus is not reachable; nothing was sent")
    if status is None and cause is None:
        # Refused before any request (auth, CSRF or scope checks).
        return _dm_refused(f"{error}; nothing was sent")
    return NexusDmAgentResult(
        status="unknown",
        reason=(
            "Couldn't confirm delivery: Nexus did not confirm the message; "
            "it may have been sent. Check before resending."
        ),
    )


def _control_refusal(prefix: str, response: httpx.Response, *, kind: str) -> PluginCommandError:
    """A control-lane 403 with the Gateway's typed reason attached.

    Only the Gateway's typed envelope {"error": {"code", "message"}} is shown;
    any other body (free text, a bare error string) is never echoed."""
    text = response.text
    detail = parse_gateway_error(text)
    typed = False
    try:
        envelope = json.loads(text)
        error_obj = envelope.get("error") if isinstance(envelope, dict) else None
        typed = isinstance(error_obj, dict) and bool(detail.code) and bool(detail.message)
    except ValueError:
        typed = False
    reason = " ".join((detail.message or "").split())[:300] if typed else ""
    message = f"{prefix}: HTTP {response.status_code}"
    if reason:
        message = f"{message}: {reason}"
    error = PluginCommandError(message, kind=kind)
    error.status_code = response.status_code
    if typed:
        error.error_code = detail.code
        error.error_message = reason
        error.error_name = detail.name
        error.thread_id = detail.thread_id
    return error


def _gateway_http_error(path: str, response: httpx.Response) -> PluginCommandError:
    # Read as it came; cleaned before anything is cut, shown or logged.
    text = without_keys(response.text)
    detail = parse_gateway_error(response.text)
    error = PluginCommandError(
        f"nexus gateway {response.status_code} on {path}: {text[:200]}",
        kind="upstream",
    )
    # Read by callers that must tell a refusal from a lost answer or surface
    # structured 409 conflicts without truncating JSON error envelopes.
    error.status_code = response.status_code
    error.gateway_path = path
    error.gateway_text = text[:200]
    error.error_code = detail.code
    error.error_message = without_keys(detail.message) if detail.message else detail.message
    error.error_name = detail.name
    error.thread_id = detail.thread_id
    return error


def _opencode_missing(error: Exception | None) -> bool:
    return (
        getattr(error, "status_code", None) == 409
        and getattr(error, "error_code", None) == "opencode_not_installed"
    )


def _opencode_key_error(error: Exception | None, failure: str) -> PluginCommandError:
    """Fixed words only: what Nexus answered may repeat the key."""
    status = getattr(error, "status_code", None)
    if _opencode_missing(error):
        return PluginCommandError("OpenCode is not installed on this computer.", kind="user")
    if status in (401, 403):
        return PluginCommandError(
            "Nexus lets only its owner do this, on the computer it runs on.", kind="user"
        )
    if status == 400:
        return PluginCommandError("This does not look like a whole key. Copy it again.", kind="user")
    return PluginCommandError(failure, kind="upstream")


def _raise_thread_mutation_error(
    error: PluginCommandError | NexusUpstreamError,
    *,
    fallback_name: str | None = None,
) -> NoReturn:
    status = getattr(error, "status_code", None)
    error_code = getattr(error, "error_code", None)
    error_message = getattr(error, "error_message", None)
    error_name = getattr(error, "error_name", None)
    thread_id = getattr(error, "thread_id", None)
    if status == 409:
        if error_code == "name_taken":
            clean_name = (error_name or fallback_name or "").strip().lstrip("#")
            if error_message and (
                "already exists" in error_message.lower()
                or "name_taken" in error_message.lower()
                or "channel" in error_message.lower()
            ):
                message = error_message
            elif clean_name:
                message = f"A channel named #{clean_name} already exists"
            else:
                message = error_message or "A channel with that name already exists"
            translated = PluginCommandError(message, kind="user")
            translated.status_code = 409
            translated.error_code = "name_taken"
            translated.error_name = clean_name or None
            if thread_id:
                translated.thread_id = thread_id
            raise translated from None
        raw_text = getattr(error, "gateway_text", None)
        plain = (
            raw_text.strip()
            if isinstance(raw_text, str)
            and raw_text.strip()
            and not raw_text.lstrip().startswith("{")
            else None
        )
        message = (
            error_message
            or plain
            or "Channel update conflicted with current state; please try again."
        )
        translated = PluginCommandError(message, kind="user")
        translated.status_code = 409
        translated.error_code = error_code or "conflict"
        if error_name:
            translated.error_name = error_name
        if thread_id:
            translated.thread_id = thread_id
        raise translated from None
    if isinstance(status, int) and 400 <= status < 500 and error_message:
        translated = PluginCommandError(error_message, kind="user")
        translated.status_code = status
        if error_code:
            translated.error_code = error_code
        if error_name:
            translated.error_name = error_name
        if thread_id:
            translated.thread_id = thread_id
        raise translated from None
    raise error


def _gateway_error_words(text: str) -> str:
    detail = parse_gateway_error(text)
    if detail.message:
        return " ".join(detail.message.split())[:160]
    return " ".join(str(text or "").split())[:160]


async def _fetch_known_loop_agent_ids(backend: Any, app_handle: Any = None) -> set[str] | None:
    try:
        if app_handle is not None and backend._sdk_roster(app_handle):
            portable = await backend._local_members(app_handle)
        else:
            client = await backend._nexus()
            portable = await client.members.list()
        payload = portable.model_dump(by_alias=True) if hasattr(portable, "model_dump") else {}
        members = payload.get("members") if isinstance(payload, dict) else None
        if not isinstance(members, list):
            return None
        return {
            str(m.get("agentId") or "").strip()
            for m in members
            if isinstance(m, dict)
            and m.get("kind") != "human"
            and isinstance(m.get("agentId"), str)
            and m.get("agentId").strip()
        }
    except Exception as exc:
        logger.warning("loops_adopt known-agent lookup failed: %s", exc)
        return None


def _verify_needs_you_pending_install(item: Any) -> Any:
    """Read-only Needs-you Done verifier for pending-install action items."""
    import time as _time

    from lens.schemas import NeedsYouVerificationResult
    from lens_nexus_plugin.pending_installs import verify_pending_install_item

    verdict = verify_pending_install_item(item)
    if verdict is None:
        return None
    return NeedsYouVerificationResult(
        status=verdict["status"],
        detail=str(verdict.get("detail") or ""),
        checker=str(verdict.get("checker") or "pending-installs"),
        checked_at=int(_time.time() * 1000),
    )


def register(host: BackendHost) -> None:
    _install_transport_observability()
    try:
        from lens.domains.projects.needs_you import register_needs_you_action_verifier

        register_needs_you_action_verifier(_verify_needs_you_pending_install)
    except Exception:
        logger.debug("needs_you pending-installs verifier registration skipped", exc_info=True)
    backend = NexusBackend(host)
    if callable(on_shutdown := getattr(host, "on_shutdown", None)):
        on_shutdown(backend.shutdown)
    # B2 / bind lens.nexus/asks to its canonical BackendHost.data
    # store before any window can subscribe (matching AsksLedger so there is never
    # a store_rebind conflict against legacy asks.sqlite3).
    lanes = getattr(host, "lanes", None)
    storage_dir = getattr(host, "storage_dir", None)
    host_data = getattr(host, "data", None)
    if lanes is not None:
        try:
            if host_data is not None and hasattr(lanes, "bind_data_store"):
                lanes.bind_data_store(LANE_ASKS, "asks")
            elif storage_dir is not None:
                lanes.bind_store(LANE_ASKS, Path(storage_dir) / "asks.sqlite3")
        except Exception:
            logger.exception("could not bind lens.nexus/asks to its store")
    loops = LoopCommands(
        lambda: _gateway_discovery().get("url"),
        on_changed=lambda loop_id: route_fleet_event(
            getattr(host, "lanes", None), "", {"kind": "loops_changed", "loopId": loop_id}),
        known_agent_ids=lambda app: _fetch_known_loop_agent_ids(backend, app),
        recent_notifications=lambda: read_recent_notifications(backend._nexus),
        seed_builtin_jobs=True,
    )
    backend._message_seen = loops.message_seen
    host.command(loops.loops_list)
    host.command(loops.loops_save)
    host.command(loops.loops_review_registration)
    host.command(loops.loops_register)
    host.command(loops.loops_run)
    host.command(loops.loops_set_enabled)
    host.command(loops.loops_history)
    host.command(loops.loops_delete)
    host.command(loops.loops_adopt)
    voice = VoiceCommands(host)
    from lens_nexus_plugin.codex_speech import Provider
    backend._speech_provider = Provider()
    hub = ModelHub(voice, realtime=backend._speech_provider)
    for command in (hub.model_registry, hub.model_ready, hub.model_speak, hub.model_listen,
                    hub.model_upload, hub.model_finish, hub.model_pull, hub.model_cancel, hub.model_cleanup):
        host.command(command)
    host.command(voice.voice_models)
    host.command(voice.voice_configure)
    host.command(voice.voice_model_set_enabled)
    host.command(voice.voice_binding)
    host.command(voice.voice_transcribe)
    host.command(voice.voice_speak)
    host.command(backend.status)
    host.command(backend.set_local_bridge_mode)
    host.command(backend.set_gateway_url)
    host.command(backend.threads)
    host.command(backend.thread_history)
    host.command(backend.thread_history_cached)
    host.command(backend.chat_cache_read)
    host.command(backend.chat_cache_write)
    host.command(backend.chat_cache_clear)
    host.command(backend.harness_availability)
    host.command(backend.harness_models)
    host.command(backend.opencode_keys)
    host.command(backend.opencode_key_check)
    host.command(backend.opencode_key_save)
    host.command(backend.opencode_key_remove)
    host.command(backend.harness_installations)
    host.command(backend.harness_install_action)
    host.command(backend.members)
    host.command(backend.channel_roster)
    host.command(backend.agent_show)
    host.command(backend.agent_runtimes)
    host.command(backend.agent_doctor)
    host.command(backend.agent_auto_approve_get)
    host.command(backend.agent_auto_approve_set)
    host.command(backend.hook_requests_watch)
    host.command(backend.hook_requests_unwatch)
    host.command(backend.hook_requests_capacity)
    host.command(backend.asks_list)
    host.command(backend.hook_requests_snapshot)
    host.command(backend.hook_requests_global)
    host.command(backend.hook_request_reply)
    host.command(backend.hook_request_try_rule)
    host.command(backend.hook_request_always_allow)
    host.command(backend.approval_rules_list)
    host.command(backend.approval_rule_set_enabled)
    host.command(backend.approval_rule_delete)
    host.command(backend.runtime_watch)
    host.command(backend.runtime_unwatch)
    host.command(backend.runtimes)
    host.command(backend.search)
    host.command(backend.register)
    host.command(backend.login)
    host.command(backend.create_thread)
    host.command(backend.rename_thread)
    host.command(backend.delete_thread)
    host.command(backend.add_thread_member)
    host.command(backend.remove_thread_member)
    host.command(backend.thread_metadata)
    host.command(backend.set_thread_description)
    host.command(backend.post)
    host.command(backend.models)
    host.command(backend.configure_model)
    host.command(backend.configure_option)
    host.command(backend.fork_session)
    host.command(backend.rewind_session)
    host.command(backend.switch_mode)
    host.command(backend.prompt)
    host.command(backend.submission_recovery)
    host.command(backend.queue_dismiss)
    host.command(backend.dlq_retry)
    host.command(backend.dlq_discard)
    host.command(backend.rail_unread)
    host.command(backend.rail_seen)
    host.command(backend.banner_silence_get)
    host.command(backend.banner_silence_set)
    host.command(backend.inbox_marks)
    host.command(backend.inbox_seen)
    host.command(backend.inbox_times)
    host.command(backend.dm_recency)
    host.command(backend.steer)
    host.command(backend.interrupt)
    host.command(backend.stop_diag)
    host.command(backend.queue_mutate)
    host.command(backend.queue_snapshot)
    host.command(backend.reconcile_native_queued)
    host.command(backend.commands)
    host.command(backend.session_skills)
    host.command(backend.command)
    host.command(backend.compact)
    host.command(backend.compact_status)
    host.command(backend.send_now)
    host.command(backend.agent_launch)
    host.command(backend.rename_agent)
    host.command(backend.set_agent_job_role)
    host.command(backend.set_agent_avatar)
    host.command(backend.operator_profile_get)
    host.command(backend.operator_profile_update)
    host.command(backend.kill_agent)
    host.command(backend.evict_agent)
    host.command(backend.delete_agent)
    host.command(backend.agent_lifecycle_submit)
    host.command(backend.agent_lifecycle_status)
    host.command(backend.agent_memory_settings_get)
    host.command(backend.agent_memory_settings_set)
    host.command(backend.voice_cleanup)
    host.command(backend.mcp_grants_list)
    host.command(backend.mcp_grants_grant)
    host.command(backend.mcp_grants_revoke)
    host.command(backend.mcp_grants_reset)
    host.command(backend.mcp_grants_effective)
    host.command(backend.mcp_grants_audit)
    host.command(backend.mcp_grants_global)
    host.command(backend.mcp_grants_set_global)
    host.command(backend.agent_tool_requirements)
    host.command(backend.agent_config_read)
    host.command(backend.agent_config_library)
    host.command(backend.skill_shelf)
    host.command(backend.skill_packs)
    host.command(backend.skill_pack)
    host.command(backend.skill_pack_fetch)
    host.command(backend.skill_pack_folder)
    host.command(backend.skill_pack_file)
    host.command(backend.skill_read)
    host.command(backend.skill_save)
    host.command(backend.agent_access_summary)
    host.command(backend.agent_config_set_scope)
    host.command(backend.agent_config_set_groups)
    host.command(backend.agent_config_set_project_member)
    host.command(backend.observe_tail)
    host.command(backend.session_artifacts)
    host.command(backend.session_transcript)
    host.command(backend.session_transcript_cached)
    host.command(backend.session_transcript_recording)
    host.command(backend.read_message)
    host.command(backend.dm_history)
    host.command(backend.dm)
    host.command(backend.dm_agent)
    host.command(backend.message_arrived)
    host.command(backend.notify_quota)
    host.command(backend.list_active_agents)
    host.command(backend.observe_park)
    host.command(backend.observe_stop)
    host.command(backend.observe_retry)
    host.command(backend.observe_release_client)
    host.command(backend.links_list)
    host.command(backend.link_detail)
    host.command(backend.link_upsert)
    host.command(backend.link_remove)
    host.command(backend.link_approve)
    host.command(backend.link_refuse)
    host.command(backend.link_invites_list)
    host.command(backend.link_invite_create)
    host.command(backend.link_invite_revoke)
    host.command(backend.link_accept_preview)
    host.command(backend.link_accept)
    host.command(backend.link_visibility_set)
    host.command(backend.link_threads_list)
    host.command(backend.link_thread_share)
    host.command(backend.link_thread_unshare)
    host.command(backend.session_presence)
    host.command(backend.session_hitl_status)
    host.command(backend.devices_overview)
    host.command(backend.device_issue_enrollment)
    host.command(backend.device_approve_enrollment)
    host.command(backend.device_refuse_enrollment)
    host.command(backend.device_update_grants)
    host.command(backend.device_revoke)
    host.command(backend.remote_access_get)
    host.command(backend.remote_access_update)
    host.command(backend.owner_auth_state)
    host.command(backend.owner_signup_challenge)
    host.command(backend.owner_signup_register)
    host.command(backend.owner_passkey_revoke)
    host.command(backend.terminal_attach)
    host.command(backend.terminal_start)
    host.command(backend.terminal_input)
    host.command(backend.terminal_resize)
    host.command(backend.terminal_detach)
    from lens_nexus_plugin.gateway_probe import GatewayProbeCommands
    gateway_probe_cmds = GatewayProbeCommands()
    host.command(gateway_probe_cmds.gateway_probe)
    from lens_nexus_plugin.accounts_commands import AccountsManagerCommands
    from lens_nexus_plugin.daemon_ipc import (
        DaemonIpcCommandRefused,
        DaemonIpcUnavailable,
        bridge_advertises_capability,
        query_accounts_ipc,
        send_accounts_ipc,
    )

    def _is_local_accounts_source() -> bool:
        if backend._is_remote_gateway_override():
            return False
        configured = backend._configured_gateway()
        if configured and str(configured).strip():
            is_local = is_local_gateway_url(configured)
        else:
            effective = backend._effective_local_skills_gateway(None)
            is_local = is_local_gateway_url(effective)
        return is_local and bridge_advertises_capability("accounts")

    async def _local_bridge_accounts_read(
        method: str, params: dict[str, Any]
    ) -> dict[str, Any] | None:
        if not _is_local_accounts_source():
            return None
        try:
            return await query_accounts_ipc(method, params)
        except DaemonIpcUnavailable:
            return None

    async def _local_bridge_accounts_write(
        method: str, params: dict[str, Any], timeout_s: float | None = None
    ) -> dict[str, Any] | None:
        backend._check_link_login_in_progress()
        if not _is_local_accounts_source():
            return None
        start_gen = backend._session_source_generation

        def _guard_source() -> None:
            backend._check_link_login_in_progress()
            if (
                not _is_local_accounts_source()
                or backend._session_source_generation != start_gen
            ):
                raise DaemonIpcCommandRefused(
                    "Active Nexus source changed before the local account update was sent."
                )

        try:
            kwargs: dict[str, Any] = {"before_write": _guard_source}
            if timeout_s is not None:
                kwargs["timeout"] = timeout_s
            return await send_accounts_ipc(method, params, **kwargs)
        except DaemonIpcUnavailable:
            backend._check_link_login_in_progress()
            if (
                not _is_local_accounts_source()
                or backend._session_source_generation != start_gen
            ):
                raise DaemonIpcCommandRefused(
                    "Active Nexus source changed before the local account update was sent."
                )
            return None

    accounts_mgr = AccountsManagerCommands(
        backend._nexus,
        lambda: backend._link_client(None),
        scope_key_fn=lambda: f"{backend._configured_gateway() or ''}|{backend._session_source_generation}",
        on_this_computer=lambda: is_local_gateway_url(backend._effective_local_skills_gateway(None)),
        local_bridge_only=lambda: bool(getattr(backend, "_local_bridge_mode", False))
        and not backend._is_remote_gateway_override(),
        local_bridge_read=_local_bridge_accounts_read,
        local_bridge_write=_local_bridge_accounts_write,
    )
    backend._accounts_mgr = accounts_mgr
    host.command(accounts_mgr.accounts_list)
    host.command(accounts_mgr.accounts_get)
    host.command(accounts_mgr.accounts_rename)
    host.command(accounts_mgr.accounts_pause)
    host.command(accounts_mgr.accounts_resume)
    host.command(accounts_mgr.accounts_refresh_usage)
    host.command(accounts_mgr.accounts_removal)
    host.command(accounts_mgr.accounts_remove)
    host.command(accounts_mgr.accounts_show_kept)
    host.command(accounts_mgr.accounts_login_harnesses)
    host.command(accounts_mgr.accounts_login_start)
    host.command(accounts_mgr.accounts_login_status)
    host.command(accounts_mgr.accounts_login_cancel)
    host.command(accounts_mgr.accounts_set_proxy)
    host.command(accounts_mgr.identity_attach_account)
    host.command(accounts_mgr.identity_detach_account)
    host.command(accounts_mgr.identity_get_proxy)
    host.command(accounts_mgr.identity_set_proxy)
    from lens_nexus_plugin.activity_commands import AgentActivityCommands
    activity = AgentActivityCommands(backend._nexus)
    host.command(activity.agent_activity_history)
    host.command(activity.session_subagents)
    from lens_nexus_plugin.admin_reads_commands import AdminReadCommands
    admin_reads = AdminReadCommands(backend._nexus)
    host.command(admin_reads.admin_memory_usage)
    host.command(admin_reads.admin_secrets_list)
    host.command(admin_reads.admin_proxy_activity)
    host.command(admin_reads.admin_proxy_policy)
    from lens_nexus_plugin.notifications_commands import NotificationsCommands
    notifications = NotificationsCommands(backend._nexus)
    host.command(notifications.notifications_list)
    host.command(notifications.notifications_mark_read)
    from lens_nexus_plugin.system_identity_commands import SystemIdentityCommands
    system_identities = SystemIdentityCommands(
        backend._nexus,
        get_source_client=backend._source_client,
    )
    host.command(system_identities.system_identity_revoke)
    host.command(system_identities.system_identity_restore)
    from lens_nexus_plugin.system_settings_commands import SystemSettingsCommands
    system_settings = SystemSettingsCommands(
        backend._source_client,
        gateway_scope_fn=lambda: (
            backend._configured_gateway(),
            backend._session_source_generation,
            is_local_gateway_url(backend._effective_local_skills_gateway(None)),
        ),
    )
    host.command(system_settings.system_status)
    host.command(system_settings.system_checkup)
    host.command(system_settings.system_dlq_retry)
    host.command(system_settings.system_dlq_dismiss)
    host.command(system_settings.recording_root_set)
    register_inventory = getattr(host, "register_active_agent_inventory", None)
    if callable(register_inventory):
        register_inventory(backend.active_agents_inventory)
