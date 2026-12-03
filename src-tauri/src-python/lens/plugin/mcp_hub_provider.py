"""Generic Nexus MCP Hub dynamic provider host for Lens plugins (Slice 2B).

Registers manifest-declared plugin MCP tools (grouped by client-neutral plugin
namespace, e.g. ``action_board``) with the local ``nexus-mcp-hub`` control API
and serves tool invocations over the hub's dynamic provider contract:

- Discovery from ``$NEXUS_HOME/mcp-hub/hub.json`` + ``admin.token`` (strict
  loopback ``http://`` validation, symlink rejection, ``trust_env=False``).
- Primary portless ``pull`` transport (``POST /providers/register``,
  ``POST /providers/:id/heartbeat``, ``PUT /providers/:id/catalog``,
  ``POST /providers/:id/invocations/poll``,
  ``POST /providers/:id/invocations/:request_id/result``,
  ``DELETE /providers/:id``) plus optional ``http_callback`` verification.
- Trusted caller identity derived strictly from the hub's ``VerifiedCaller``
  payload (never from tool arguments; ``origin != "local"`` fails closed as
  remote; Nexus bus namespace ``caller.project`` is NEVER mapped to a Lens
  ``project_id``).
- Automatic hub-restart / lease-expiry recovery and clean deregistration on
  shutdown.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import stat
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Literal
from urllib.parse import urlsplit

import httpx

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX platforms
    fcntl = None  # type: ignore[assignment]

from lens.appspace import APPSPACE_NAME, resolve_lens_data_home
from lens.plugin.tool_permissions import PluginToolCaller
from lens.plugin.tools import (
    PluginToolError,
    PluginToolRegistry,
    hub_wire_name_issue,
    ProviderCatalogSnapshot,
    RegisteredPluginTool,
    ToolInvalidInputError,
    ToolNotFoundError,
    ToolPermissionDeniedError,
    ToolTimeoutError,
    default_tool_registry,
)

logger = logging.getLogger(__name__)

TransportMode = Literal["pull", "http_callback"]

DEFAULT_LEASE_TTL_SEC = 30
MIN_LEASE_TTL_SEC = 5
MAX_LEASE_TTL_SEC = 300
DEFAULT_POLL_WAIT_MS = 25_000
MAX_POLL_WAIT_MS = 30_000
DEFAULT_CONTROL_TIMEOUT_SEC = 10.0
DEFAULT_UNREGISTER_TIMEOUT_SEC = 2.0
DEFAULT_INITIAL_RETRY_SEC = 1.0
DEFAULT_MAX_RETRY_SEC = 15.0
DEFAULT_MAX_CONCURRENT_INVOCATIONS = 16

_MAX_HUB_JSON_BYTES = 64 * 1024
_MAX_ADMIN_TOKEN_BYTES = 4 * 1024
_MAX_HUB_WIRE_NAME_LEN = 64

_PROVIDER_ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
_TOOL_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_LOOPBACK_HOSTS = frozenset(("127.0.0.1", "localhost", "::1"))
_STALE_REGISTRATION_STATUSES = frozenset((401, 404, 409, 410))
_RESULT_STALE_STATUSES = frozenset((401, 409, 410))
_DISPLACED_STATUS = 403
_TRUTHY_ENV = frozenset(("1", "true", "yes", "on"))


def is_mcp_hub_provider_disabled() -> bool:
    """Return True when ``LENS_DISABLE_MCP_HUB_PROVIDER`` opts out of hub registration."""
    raw = os.environ.get("LENS_DISABLE_MCP_HUB_PROVIDER", "").strip().lower()
    return raw in _TRUTHY_ENV


def _is_truthy_env(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in _TRUTHY_ENV


def _has_control_or_whitespace(text: str) -> bool:
    return any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in text)


def _has_control(text: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in text)


def expand_nexus_tilde(path: str) -> str:
    """Expand a leading ``~`` exactly as Nexus does (nexus-common config.rs ``expand_tilde``).

    Only ``~`` and ``~/...`` expand, using a non-empty ``HOME``, else the account's home
    directory. ``~user/...`` and every other form stay literal (Python's ``expanduser`` would
    expand ``~user`` and handle an empty ``HOME`` differently, pointing Lens at another Hub).
    """
    if path != "~" and not path.startswith("~/"):
        return path
    home = os.environ.get("HOME") or ""
    if not home:
        try:
            import pwd

            home = pwd.getpwuid(os.getuid()).pw_dir
        except (ImportError, KeyError, OSError):
            home = os.environ.get("USERPROFILE") or ""
    if not home:
        return path
    return home if path == "~" else os.path.join(home, path[2:])


def default_hub_state_dir() -> Path:
    """Return the default shared Nexus MCP Hub state directory (Nexus's ``~/.nexus``)."""
    nexus_home = expand_nexus_tilde("~/.nexus")
    if nexus_home == "~/.nexus":
        nexus_home = "/tmp/.nexus"  # Nexus's own fallback when no user home is available
    return Path(nexus_home) / "mcp-hub"


def default_lens_data_home() -> Path:
    """Return the canonical OS default Lens data home ignoring data-home env overrides.

    Custom ``LENS_DATA_HOME``, ``EGREGORE_LENS_DATA_HOME``, and ``XDG_DATA_HOME``
    roots are all treated as alternate data homes so parallel sandboxes cannot
    implicitly publish into the shared default ``~/.nexus/mcp-hub``.
    """
    return Path.home() / ".local" / "share" / APPSPACE_NAME


def resolve_hub_state_dir(explicit: Path | None = None) -> Path:
    """Resolve the local Nexus MCP Hub runtime state directory.

    Precedence: explicit argument, ``LENS_MCP_HUB_STATE_DIR``, ``NEXUS_HOME``, then Nexus's
    default. A leading ``~`` expands exactly as Nexus expands it (``expand_nexus_tilde``).
    """
    if explicit is not None:
        return Path(expand_nexus_tilde(str(explicit)))
    override = os.environ.get("LENS_MCP_HUB_STATE_DIR", "").strip()
    if override:
        return Path(expand_nexus_tilde(override))
    nexus_home = os.environ.get("NEXUS_HOME", "").strip()
    if nexus_home:
        return Path(expand_nexus_tilde(nexus_home)) / "mcp-hub"
    return default_hub_state_dir()


def check_mcp_hub_publish_eligibility(state_dir: Path | None = None) -> tuple[bool, str]:
    """Determine whether this Lens process may implicitly publish to the MCP Hub.

    Only the canonical default Lens data root publishes implicitly (whether
    ``NEXUS_HOME`` is default or configured to a shared non-default root).
    Alternate data roots (``LENS_DATA_HOME``, ``EGREGORE_LENS_DATA_HOME``, or
    custom ``XDG_DATA_HOME``) must NOT implicitly claim a shared Hub ahead of
    the intended desktop instance — even when inheriting a non-default
    ``NEXUS_HOME``. Publishing from an alternate data home requires explicit
    Hub pairing/opt-in via *state_dir*, ``LENS_MCP_HUB_STATE_DIR``, or
    ``LENS_MCP_HUB_ALLOW_ALT_DATA_HOME=1``.
    """
    if is_mcp_hub_provider_disabled():
        return False, "disabled by LENS_DISABLE_MCP_HUB_PROVIDER"

    active_data_home = resolve_lens_data_home().resolve()
    default_data = default_lens_data_home().resolve()
    if active_data_home == default_data:
        return True, "default_data_home"

    if state_dir is not None:
        return True, "explicit_state_dir"
    if os.environ.get("LENS_MCP_HUB_STATE_DIR", "").strip():
        return True, "explicit_hub_state_dir_env"
    if _is_truthy_env("LENS_MCP_HUB_ALLOW_ALT_DATA_HOME"):
        return True, "explicit_allow_alt_data_home"

    resolved_hub = resolve_hub_state_dir(None).resolve()
    return (
        False,
        f"alternate Lens data home ({active_data_home}) does not implicitly publish into hub ({resolved_hub}); set LENS_MCP_HUB_STATE_DIR or LENS_MCP_HUB_ALLOW_ALT_DATA_HOME=1 to opt in",
    )


def validate_loopback_http_url(raw: str) -> str:
    """Strictly validate an ``http://`` loopback URL with an explicit port.

    Rejects non-HTTP schemes, non-loopback hosts, missing ports, userinfo,
    queries, fragments, backslashes, whitespace, and control characters.
    Returns the normalized URL with any trailing slash removed.
    """
    if (
        not isinstance(raw, str)
        or not raw
        or not raw.startswith("http://")
        or _has_control_or_whitespace(raw)
        or any(ch in raw for ch in ("@", "#", "?", "\\"))
    ):
        raise ValueError(f"invalid loopback hub URL: {raw!r}")

    parsed = urlsplit(raw)
    if parsed.scheme != "http":
        raise ValueError(f"hub URL must use http:// scheme: {raw!r}")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError(f"hub URL must not contain userinfo: {raw!r}")
    if parsed.query or parsed.fragment:
        raise ValueError(f"hub URL must not contain query or fragment: {raw!r}")

    host = (parsed.hostname or "").lower()
    if host not in _LOOPBACK_HOSTS:
        raise ValueError(f"hub URL must target loopback (127.0.0.1, localhost, or ::1): {raw!r}")

    try:
        port = parsed.port
    except ValueError as err:
        raise ValueError(f"hub URL has invalid port: {raw!r}") from err
    if port is None or port < 1 or port > 65535:
        raise ValueError(f"hub URL must include an explicit port (1..=65535): {raw!r}")

    formatted_host = "[::1]" if host == "::1" else host
    clean_path = parsed.path.rstrip("/")
    return f"http://{formatted_host}:{port}{clean_path}"


def _read_regular_file_no_symlink(path: Path, *, max_bytes: int) -> bytes | None:
    """Read a regular file without following a symlink at the final component."""
    try:
        st = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    if st.st_size > max_bytes:
        return None

    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode) or fst.st_size > max_bytes:
            return None
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, min(8192, max_bytes - total + 1))
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                return None
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


@dataclass(frozen=True)
class HubDiscovery:
    """Validated discovery snapshot from ``$NEXUS_HOME/mcp-hub/``."""

    state_dir: Path
    admin_base_url: str
    admin_token: str
    pid: int | None = None
    node: str | None = None


def discover_hub(state_dir: Path | None = None) -> HubDiscovery | None:
    """Read and validate ``hub.json`` and ``admin.token`` from *state_dir*.

    Returns ``None`` when the hub is absent, not ready, symlinked, or fails
    strict loopback / token validation.
    """
    resolved_dir = resolve_hub_state_dir(state_dir)
    try:
        dir_stat = os.lstat(resolved_dir)
    except OSError:
        return None
    if not stat.S_ISDIR(dir_stat.st_mode):
        return None

    raw_hub = _read_regular_file_no_symlink(
        resolved_dir / "hub.json",
        max_bytes=_MAX_HUB_JSON_BYTES,
    )
    if raw_hub is None:
        return None
    try:
        data = json.loads(raw_hub.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict) or data.get("ready") is not True:
        return None

    raw_base = data.get("adminBaseUrl")
    if not isinstance(raw_base, str):
        return None
    try:
        admin_base_url = validate_loopback_http_url(raw_base)
    except ValueError:
        logger.warning("[mcp-hub-provider] ignoring non-loopback or invalid adminBaseUrl in hub.json")
        return None

    raw_token = _read_regular_file_no_symlink(
        resolved_dir / "admin.token",
        max_bytes=_MAX_ADMIN_TOKEN_BYTES,
    )
    if raw_token is None:
        return None
    try:
        admin_token = raw_token.decode("utf-8").strip()
    except UnicodeDecodeError:
        return None
    if not admin_token or _has_control(admin_token):
        return None

    pid = data.get("pid") if isinstance(data.get("pid"), int) and not isinstance(data.get("pid"), bool) else None
    node = data.get("node") if isinstance(data.get("node"), str) and data.get("node").strip() else None
    return HubDiscovery(
        state_dir=resolved_dir,
        admin_base_url=admin_base_url,
        admin_token=admin_token,
        pid=pid,
        node=node,
    )


def build_hub_tool_spec(tool: RegisteredPluginTool) -> dict[str, Any]:
    """Build a client-neutral Slice 2B ``DynamicToolDecl`` for *tool*."""
    spec: dict[str, Any] = {
        "id": tool.tool_id,
        "title": tool.title,
        "description": tool.description,
        "inputSchema": dict(tool.input_schema),
        "effect": tool.effect,
        "annotations": tool.mcp_annotations(),
        "resourceScope": tool.resource_scope,
        "timeoutMs": tool.timeout_ms,
    }
    if tool.output_schema is not None:
        spec["outputSchema"] = dict(tool.output_schema)
    return spec


def is_hub_compatible_tool(provider_id: str, tool: RegisteredPluginTool) -> bool:
    """Return True if *tool* satisfies Nexus MCP Hub wire-name rules (one shared rule, T-881)."""
    return hub_wire_name_issue(provider_id, tool.tool_id) is None


def build_provider_tool_specs(snapshot: ProviderCatalogSnapshot) -> list[dict[str, Any]]:
    """Build the hub-compatible ``tools[]`` array for a provider catalog snapshot.

    Tools whose IDs violate Hub wire-name rules (e.g. containing ``__`` or
    exceeding 64 combined chars) are logged and skipped individually without
    discarding unrelated valid tools.
    """
    specs: list[dict[str, Any]] = []
    for tool in snapshot.tools:
        issue = hub_wire_name_issue(snapshot.provider_id, tool.tool_id)
        if issue is not None:
            logger.warning(
                "[mcp-hub-provider] skipping tool %s of provider %s: %s",
                tool.tool_id,
                snapshot.provider_id,
                issue,
            )
            continue
        specs.append(build_hub_tool_spec(tool))
    return specs


def _catalog_digest(tools: list[dict[str, Any]]) -> str:
    return json.dumps(tools, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def caller_from_hub_payload(raw_caller: Any) -> PluginToolCaller | None:
    """Convert a hub ``VerifiedCaller`` JSON object into a ``PluginToolCaller``.

    Security invariants:
    - Caller identity comes strictly from the hub's authenticated ``caller``
      envelope, never from tool arguments.
    - Only exact ``origin == "local"`` is trusted as local; ``"remote"``,
      missing, or unknown origins fail closed as ``"remote"`` (which
      ``PluginToolRegistry.call_tool`` refuses before scope resolution and logs
      in ``tool_audit_log``).
    - Nexus ``caller.project`` is a bus namespace (e.g. ``"default"``), NOT a
      Lens project UUID. Per T-781 R7 it MUST NEVER be bound to ``project_id``.
    """
    if not isinstance(raw_caller, dict):
        return None
    agent_id = raw_caller.get("agentId")
    name = raw_caller.get("name")
    if not isinstance(agent_id, str) or not isinstance(name, str):
        return None

    raw_origin = raw_caller.get("origin")
    origin: Literal["local", "remote"] = "local" if raw_origin == "local" else "remote"

    session_id = raw_caller.get("sessionId")
    if not isinstance(session_id, str) or not session_id.strip():
        session_id = None

    role = raw_caller.get("role")
    if not isinstance(role, str) or not role.strip():
        role = None

    try:
        return PluginToolCaller(
            agent_id=agent_id,
            name=name,
            session_id=session_id,
            role=role,
            origin=origin,
            project_id=None,
        ).validated()
    except ValueError:
        return None


def _parse_positive_int_ms(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and value > 0:
        return int(value)
    return None


async def execute_hub_invocation(
    registry: PluginToolRegistry,
    *,
    provider_id: str,
    tool_id: str,
    arguments: Any,
    raw_caller: Any,
    app_handle: Any = None,
    timeout_ms: Any = None,
    deadline_at_ms: Any = None,
    enqueued_at_ms: Any = None,
    now_ms: Callable[[], int] | None = None,
) -> dict[str, Any]:
    """Execute one hub-dispatched tool call through *registry*.

    Returns a ``SubmitInvocationResultRequest``-compatible dict containing
    either MCP ``content``/``isError``/``structuredContent`` or a structured
    hub ``error`` object for protocol/auth/deadline failures.
    """
    if not isinstance(provider_id, str) or not _PROVIDER_ID_RE.fullmatch(provider_id):
        return {
            "error": {
                "code": "invalid_arguments",
                "message": "invalid providerId",
            }
        }
    if not isinstance(tool_id, str) or not _TOOL_ID_RE.fullmatch(tool_id) or "__" in tool_id:
        return {
            "error": {
                "code": "unknown_tool",
                "message": "invalid toolId",
            }
        }
    if arguments is None:
        args: dict[str, Any] = {}
    elif type(arguments) is dict:
        args = arguments
    else:
        return {
            "error": {
                "code": "invalid_arguments",
                "message": "arguments must be a JSON object",
            }
        }

    caller = caller_from_hub_payload(raw_caller)
    if caller is None:
        return {
            "error": {
                "code": "permission_denied",
                "message": "missing or invalid verified caller identity",
            }
        }

    parsed_timeout = _parse_positive_int_ms(timeout_ms)
    parsed_deadline = _parse_positive_int_ms(deadline_at_ms)
    if parsed_deadline is None:
        parsed_enqueued = _parse_positive_int_ms(enqueued_at_ms)
        if parsed_enqueued is not None and parsed_timeout is not None:
            parsed_deadline = parsed_enqueued + parsed_timeout

    timeout_override_ms = parsed_timeout
    if parsed_deadline is not None:
        current_ms = int(now_ms()) if now_ms is not None else int(time.time() * 1000)
        remaining_ms = parsed_deadline - current_ms
        if remaining_ms <= 0:
            return {
                "error": {
                    "code": "timeout",
                    "message": "invocation deadline already expired before execution",
                }
            }
        timeout_override_ms = (
            min(parsed_timeout, remaining_ms) if parsed_timeout is not None else remaining_ms
        )

    wire_name = f"{provider_id}__{tool_id}"
    try:
        result = await registry.call_tool(
            wire_name,
            args,
            caller,
            app_handle=app_handle,
            timeout_ms_override=timeout_override_ms,
            deadline_at_ms=parsed_deadline,
            now_ms=now_ms,
        )
        return {
            "content": [{"type": "text", "text": result["text"]}],
            "isError": False,
            "structuredContent": result["structuredContent"],
        }
    except ToolNotFoundError as exc:
        return {
            "error": {
                "code": "unknown_tool",
                "message": str(exc),
            }
        }
    except ToolInvalidInputError as exc:
        return {
            "error": {
                "code": "invalid_arguments",
                "message": str(exc),
            }
        }
    except ToolPermissionDeniedError as exc:
        return {
            "error": {
                "code": "permission_denied",
                "message": str(exc),
            }
        }
    except ToolTimeoutError as exc:
        return {
            "error": {
                "code": "timeout",
                "message": str(exc),
            }
        }
    except PluginToolError as exc:
        payload = {
            "ok": False,
            "errorCode": exc.error_code,
            "error": str(exc),
        }
        return {
            "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}],
            "isError": True,
        }
    except Exception as exc:  # noqa: BLE001
        logger.exception("[mcp-hub-provider] unexpected error executing %s", wire_name)
        payload = {
            "ok": False,
            "errorCode": "internal_error",
            "error": str(exc),
        }
        return {
            "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}],
            "isError": True,
        }


def _extract_bearer(header_value: str | None) -> str | None:
    if not isinstance(header_value, str):
        return None
    trimmed = header_value.strip()
    if trimmed.startswith("Bearer "):
        token = trimmed[7:].strip()
    elif trimmed.startswith("bearer "):
        token = trimmed[7:].strip()
    else:
        return None
    return token or None


class _InvocationPermit:
    """Per-invocation idempotent owner of a single execution/result slot."""

    __slots__ = ("_semaphore", "_released")

    def __init__(self, semaphore: asyncio.Semaphore) -> None:
        self._semaphore = semaphore
        self._released = False

    def release(self, _done: asyncio.Task[None] | None = None) -> None:
        if not self._released:
            self._released = True
            self._semaphore.release()


@dataclass
class _ProviderRegistration:
    provider_id: str
    display_name: str
    version: str | None
    hub_base_url: str
    discovery_admin_token: str
    hub_pid: int | None
    registration_id: str
    provider_token: str
    catalog_digest: str
    lease_ttl_sec: int
    transport: TransportMode
    callback_token: str | None = None
    lease_deadline_mono: float = field(default_factory=time.monotonic)
    hub_lease_expires_at_ms: int | None = None
    heartbeat_task: asyncio.Task[None] | None = None
    poll_task: asyncio.Task[None] | None = None
    in_flight_tasks: set[asyncio.Task[None]] = field(default_factory=set)


class McpHubProviderHost:
    """Manages dynamic provider registrations for all tool-contributing plugins."""

    def __init__(
        self,
        registry: PluginToolRegistry | None = None,
        *,
        app_handle: Any = None,
        state_dir: Path | None = None,
        transport: TransportMode = "pull",
        callback_url: str | None = None,
        callback_token: str | None = None,
        lease_ttl_sec: int = DEFAULT_LEASE_TTL_SEC,
        heartbeat_interval_sec: float | None = None,
        poll_wait_ms: int = DEFAULT_POLL_WAIT_MS,
        initial_retry_sec: float = DEFAULT_INITIAL_RETRY_SEC,
        max_retry_sec: float = DEFAULT_MAX_RETRY_SEC,
        max_concurrent_invocations: int = DEFAULT_MAX_CONCURRENT_INVOCATIONS,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        if transport not in ("pull", "http_callback"):
            raise ValueError(f"unsupported transport: {transport!r}")
        if transport == "http_callback":
            if not callback_url:
                raise ValueError("callback_url is required for http_callback transport")
            callback_url = validate_loopback_http_url(callback_url)
            if callback_token is not None and (not callback_token or _has_control(callback_token)):
                raise ValueError("callback_token must be non-empty without control characters")

        self._registry = registry if registry is not None else default_tool_registry()
        self._app_handle = app_handle
        self._state_dir = state_dir
        self._transport: TransportMode = transport
        self._callback_url = callback_url
        self._configured_callback_token = callback_token
        self._lease_ttl_sec = max(MIN_LEASE_TTL_SEC, min(MAX_LEASE_TTL_SEC, int(lease_ttl_sec)))
        self._heartbeat_interval_sec = (
            float(heartbeat_interval_sec)
            if heartbeat_interval_sec is not None
            else max(1.0, self._lease_ttl_sec / 3.0)
        )
        self._poll_wait_ms = max(100, min(MAX_POLL_WAIT_MS, int(poll_wait_ms)))
        self._initial_retry_sec = max(0.05, float(initial_retry_sec))
        self._max_retry_sec = max(self._initial_retry_sec, float(max_retry_sec))
        self._invoke_semaphore = asyncio.Semaphore(max(1, int(max_concurrent_invocations)))

        self._owns_client = http_client is None
        self._client = (
            http_client
            if http_client is not None
            else httpx.AsyncClient(
                trust_env=False,
                follow_redirects=False,
                timeout=DEFAULT_CONTROL_TIMEOUT_SEC,
            )
        )

        self._registrations: dict[str, _ProviderRegistration] = {}
        self._displaced_hub_fingerprints: dict[str, tuple[str, int | None, str]] = {}
        self._state_lock = asyncio.Lock()
        self._wake_event = asyncio.Event()
        self._supervisor_task: asyncio.Task[None] | None = None
        self._unsubscribe_registry: Any = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._started = False
        self._stopped = False

    @property
    def active_registrations(self) -> dict[str, str]:
        """Map of currently registered ``provider_id -> registration_id``."""
        return {pid: reg.registration_id for pid, reg in self._registrations.items()}

    def start(self) -> None:
        """Start the background hub discovery, registration, and poll supervisor."""
        if self._started and not self._stopped:
            return
        self._loop = asyncio.get_running_loop()
        self._started = True
        self._stopped = False
        self._wake_event.clear()
        self._unsubscribe_registry = self._registry.on_list_changed(self._on_registry_changed)
        self._supervisor_task = asyncio.create_task(
            self._supervisor_loop(),
            name="lens-mcp-hub-provider-supervisor",
        )

    async def stop(self) -> None:
        """Stop all background tasks and cleanly unregister active providers."""
        self._stopped = True
        self._wake_event.set()
        if self._unsubscribe_registry is not None:
            try:
                self._unsubscribe_registry()
            except Exception:
                pass
            self._unsubscribe_registry = None

        sup = self._supervisor_task
        self._supervisor_task = None
        if sup is not None:
            sup.cancel()
            try:
                await sup
            except asyncio.CancelledError:
                pass

        async with self._state_lock:
            regs = list(self._registrations.values())
            self._registrations.clear()

        for reg in regs:
            await self._teardown_registration(reg, send_unregister=True)

        if self._owns_client:
            await self._client.aclose()

    def _on_registry_changed(self, _revision: int) -> None:
        loop = self._loop
        if loop is None or self._stopped:
            return
        try:
            loop.call_soon_threadsafe(self._wake_event.set)
        except RuntimeError:
            pass

    async def _supervisor_loop(self) -> None:
        retry_delay = self._initial_retry_sec
        while not self._stopped:
            self._wake_event.clear()
            try:
                all_synced = await self.reconcile_once()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                logger.warning("[mcp-hub-provider] reconciliation error", exc_info=True)
                all_synced = False

            if self._stopped:
                return

            if all_synced:
                retry_delay = self._initial_retry_sec
                # Wait for catalog change, registration invalidation, or periodic hub health check.
                wait_sec = max(self._heartbeat_interval_sec, 1.0)
            else:
                wait_sec = retry_delay
                retry_delay = min(self._max_retry_sec, retry_delay * 2.0)

            try:
                await asyncio.wait_for(self._wake_event.wait(), timeout=wait_sec)
            except asyncio.TimeoutError:
                continue
            except asyncio.CancelledError:
                raise

    async def reconcile_once(self) -> bool:
        """Synchronize all enabled plugin tool catalogs with the local MCP hub.

        Returns ``True`` when every desired provider is synchronized (or there
        are no tool-contributing plugins to publish), or ``False`` when the hub
        is offline or any register/update call needs retry.
        """
        catalogs = self._registry.provider_catalogs()
        valid_catalogs: dict[str, ProviderCatalogSnapshot] = {}
        for provider_id, snapshot in catalogs.items():
            if not _PROVIDER_ID_RE.fullmatch(provider_id):
                logger.warning(
                    "[mcp-hub-provider] skipping invalid provider id %r",
                    provider_id,
                )
                continue
            valid_catalogs[provider_id] = snapshot

        discovery = discover_hub(self._state_dir)

        # Unregister providers that are no longer enabled/present.
        to_remove: list[_ProviderRegistration] = []
        async with self._state_lock:
            for provider_id in list(self._registrations):
                if provider_id not in valid_catalogs:
                    to_remove.append(self._registrations.pop(provider_id))
        for reg in to_remove:
            await self._teardown_registration(reg, send_unregister=True)

        if not valid_catalogs:
            return True

        if discovery is None:
            # Hub went away (hub.json removed or not ready): drop stale local loops.
            self._displaced_hub_fingerprints.clear()
            stale_regs: list[_ProviderRegistration] = []
            async with self._state_lock:
                if self._registrations:
                    stale_regs = list(self._registrations.values())
                    self._registrations.clear()
            for reg in stale_regs:
                await self._teardown_registration(reg, send_unregister=False)
            return False

        hub_fingerprint = (discovery.admin_base_url, discovery.pid, discovery.admin_token)
        all_ok = True
        for provider_id, snapshot in valid_catalogs.items():
            if self._stopped:
                return False
            displaced_fp = self._displaced_hub_fingerprints.get(provider_id)
            if displaced_fp is not None:
                if displaced_fp == hub_fingerprint:
                    # Another publisher took ownership of this provider on the
                    # same live Hub instance; do not fight in a re-register loop.
                    continue
                self._displaced_hub_fingerprints.pop(provider_id, None)

            tools = build_provider_tool_specs(snapshot)
            if not tools:
                continue
            digest = _catalog_digest(tools)
            existing = self._registrations.get(provider_id)

            # Hub restarted on a different bind URL, pid, or rotated admin token -> re-register.
            if existing is not None and (
                existing.hub_base_url != discovery.admin_base_url
                or existing.hub_pid != discovery.pid
                or not hmac.compare_digest(existing.discovery_admin_token, discovery.admin_token)
            ):
                await self._invalidate_registration(
                    provider_id,
                    expected_registration_id=existing.registration_id,
                )
                existing = None

            if existing is None:
                ok = await self._register_provider(discovery, snapshot, tools, digest)
                if not ok:
                    all_ok = False
            elif existing.catalog_digest != digest:
                ok = await self._update_catalog(discovery, existing, snapshot, tools, digest)
                if not ok:
                    all_ok = False

        return all_ok

    async def _register_provider(
        self,
        discovery: HubDiscovery,
        snapshot: ProviderCatalogSnapshot,
        tools: list[dict[str, Any]],
        digest: str,
    ) -> bool:
        callback_token: str | None = None
        if self._transport == "http_callback":
            assert self._callback_url is not None
            callback_token = self._configured_callback_token or secrets.token_urlsafe(32)
            invoke_spec: dict[str, Any] = {
                "transport": "http_callback",
                "url": self._callback_url,
                "bearerToken": callback_token,
            }
        else:
            invoke_spec = {"transport": "pull"}

        body: dict[str, Any] = {
            "providerId": snapshot.provider_id,
            "displayName": snapshot.display_name,
            "leaseTtlSec": self._lease_ttl_sec,
            "invoke": invoke_spec,
            "tools": tools,
        }
        if snapshot.version:
            body["version"] = snapshot.version

        reg_sent_mono = time.monotonic()
        try:
            resp = await self._client.post(
                f"{discovery.admin_base_url}/providers/register",
                headers={"Authorization": f"Bearer {discovery.admin_token}"},
                json=body,
                timeout=DEFAULT_CONTROL_TIMEOUT_SEC,
            )
        except httpx.HTTPError as err:
            logger.debug(
                "[mcp-hub-provider] register %s failed (hub unreachable): %s",
                snapshot.provider_id,
                err,
            )
            return False

        if resp.status_code != 200:
            logger.warning(
                "[mcp-hub-provider] register %s returned HTTP %s: %s",
                snapshot.provider_id,
                resp.status_code,
                resp.text[:256],
            )
            return False

        try:
            data = resp.json()
        except ValueError:
            logger.warning("[mcp-hub-provider] register %s returned invalid JSON", snapshot.provider_id)
            return False

        registration_id = data.get("registrationId")
        provider_token = data.get("providerToken")
        if not isinstance(registration_id, str) or not registration_id:
            return False
        if not isinstance(provider_token, str) or not provider_token:
            return False

        if self._stopped:
            # Stopped mid-register: clean up on hub side immediately.
            await self._send_unregister_raw(
                discovery.admin_base_url,
                snapshot.provider_id,
                registration_id,
                provider_token,
            )
            return False

        lease_expires_at_ms = _parse_positive_int_ms(data.get("leaseExpiresAtMs"))
        reg = _ProviderRegistration(
            provider_id=snapshot.provider_id,
            display_name=snapshot.display_name,
            version=snapshot.version,
            hub_base_url=discovery.admin_base_url,
            discovery_admin_token=discovery.admin_token,
            hub_pid=discovery.pid,
            registration_id=registration_id,
            provider_token=provider_token,
            catalog_digest=digest,
            lease_ttl_sec=self._lease_ttl_sec,
            transport=self._transport,
            callback_token=callback_token,
            lease_deadline_mono=reg_sent_mono + self._lease_ttl_sec,
            hub_lease_expires_at_ms=lease_expires_at_ms,
        )

        old_reg: _ProviderRegistration | None = None
        async with self._state_lock:
            if self._stopped:
                await self._send_unregister_raw(
                    discovery.admin_base_url,
                    snapshot.provider_id,
                    registration_id,
                    provider_token,
                )
                return False
            old_reg = self._registrations.get(snapshot.provider_id)
            self._registrations[snapshot.provider_id] = reg
            reg.heartbeat_task = asyncio.create_task(
                self._heartbeat_loop(reg),
                name=f"lens-mcp-hub-heartbeat-{snapshot.provider_id}",
            )
            if self._transport == "pull":
                reg.poll_task = asyncio.create_task(
                    self._poll_loop(reg),
                    name=f"lens-mcp-hub-poll-{snapshot.provider_id}",
                )

        if old_reg is not None:
            await self._teardown_registration(old_reg, send_unregister=False)

        logger.info(
            "[mcp-hub-provider] registered provider %s (%d tools, transport=%s)",
            snapshot.provider_id,
            len(tools),
            self._transport,
        )
        return True

    async def _update_catalog(
        self,
        discovery: HubDiscovery,
        reg: _ProviderRegistration,
        snapshot: ProviderCatalogSnapshot,
        tools: list[dict[str, Any]],
        digest: str,
    ) -> bool:
        try:
            resp = await self._client.put(
                f"{reg.hub_base_url}/providers/{reg.provider_id}/catalog",
                headers={"Authorization": f"Bearer {reg.provider_token}"},
                json={
                    "registrationId": reg.registration_id,
                    "tools": tools,
                },
                timeout=DEFAULT_CONTROL_TIMEOUT_SEC,
            )
        except httpx.HTTPError as err:
            logger.debug("[mcp-hub-provider] catalog update %s failed: %s", reg.provider_id, err)
            await self._invalidate_registration(
                reg.provider_id,
                expected_registration_id=reg.registration_id,
            )
            return False

        if resp.status_code == 200:
            reg.catalog_digest = digest
            return True

        if self._was_displaced_on_same_hub(reg, resp.status_code):
            logger.warning(
                "[mcp-hub-provider] catalog update %s displaced by another publisher (HTTP %s); retiring without takeover loop",
                reg.provider_id,
                resp.status_code,
            )
            await self._retire_displaced_registration(reg)
            return True

        if resp.status_code in _STALE_REGISTRATION_STATUSES:
            await self._invalidate_registration(
                reg.provider_id,
                expected_registration_id=reg.registration_id,
            )
            return await self._register_provider(discovery, snapshot, tools, digest)

        logger.warning(
            "[mcp-hub-provider] catalog update %s returned HTTP %s: %s",
            reg.provider_id,
            resp.status_code,
            resp.text[:256],
        )
        return False

    async def _heartbeat_loop(self, reg: _ProviderRegistration) -> None:
        while not self._stopped:
            try:
                await asyncio.sleep(self._heartbeat_interval_sec)
            except asyncio.CancelledError:
                return
            if self._stopped:
                return
            hb_sent_mono = time.monotonic()
            try:
                resp = await self._client.post(
                    f"{reg.hub_base_url}/providers/{reg.provider_id}/heartbeat",
                    headers={"Authorization": f"Bearer {reg.provider_token}"},
                    json={
                        "registrationId": reg.registration_id,
                        "leaseTtlSec": reg.lease_ttl_sec,
                    },
                    timeout=DEFAULT_CONTROL_TIMEOUT_SEC,
                )
            except asyncio.CancelledError:
                return
            except httpx.HTTPError as err:
                logger.debug("[mcp-hub-provider] heartbeat %s error: %s", reg.provider_id, err)
                await self._invalidate_registration(
                    reg.provider_id,
                    expected_registration_id=reg.registration_id,
                )
                return

            if resp.status_code == 200:
                reg.lease_deadline_mono = hb_sent_mono + reg.lease_ttl_sec
                try:
                    hb_data = resp.json()
                except ValueError:
                    hb_data = None
                if isinstance(hb_data, dict):
                    parsed_exp = _parse_positive_int_ms(hb_data.get("leaseExpiresAtMs"))
                    if parsed_exp is not None:
                        reg.hub_lease_expires_at_ms = parsed_exp
                continue

            if self._was_displaced_on_same_hub(reg, resp.status_code):
                logger.warning(
                    "[mcp-hub-provider] heartbeat %s displaced by another publisher (HTTP %s); retiring without takeover loop",
                    reg.provider_id,
                    resp.status_code,
                )
                await self._retire_displaced_registration(reg)
                return

            if resp.status_code in _STALE_REGISTRATION_STATUSES:
                logger.info(
                    "[mcp-hub-provider] heartbeat %s invalidated (HTTP %s); scheduling re-register",
                    reg.provider_id,
                    resp.status_code,
                )
                await self._invalidate_registration(
                    reg.provider_id,
                    expected_registration_id=reg.registration_id,
                )
                return

            logger.warning(
                "[mcp-hub-provider] heartbeat %s unexpected HTTP %s",
                reg.provider_id,
                resp.status_code,
            )

    async def _poll_loop(self, reg: _ProviderRegistration) -> None:
        poll_timeout = (self._poll_wait_ms / 1000.0) + 10.0
        while not self._stopped:
            # Reserve execution capacity BEFORE dequeuing from the Hub so
            # waiting requests stay in the Hub queue (where PullPendingGuard
            # removes timed-out calls cleanly before Lens ever sees them).
            try:
                await self._invoke_semaphore.acquire()
            except asyncio.CancelledError:
                return

            permit = _InvocationPermit(self._invoke_semaphore)
            handed_off = False
            try:
                if self._stopped:
                    return
                try:
                    resp = await self._client.post(
                        f"{reg.hub_base_url}/providers/{reg.provider_id}/invocations/poll",
                        headers={"Authorization": f"Bearer {reg.provider_token}"},
                        json={
                            "registrationId": reg.registration_id,
                            "waitMs": self._poll_wait_ms,
                        },
                        timeout=poll_timeout,
                    )
                except asyncio.CancelledError:
                    return
                except httpx.HTTPError as err:
                    logger.debug("[mcp-hub-provider] poll %s error: %s", reg.provider_id, err)
                    await self._invalidate_registration(
                        reg.provider_id,
                        expected_registration_id=reg.registration_id,
                    )
                    return

                if resp.status_code == 204:
                    continue

                if resp.status_code == 200:
                    try:
                        payload = resp.json()
                    except ValueError:
                        logger.warning("[mcp-hub-provider] poll %s returned invalid JSON", reg.provider_id)
                        continue
                    if not isinstance(payload, dict):
                        continue
                    payload_reg = payload.get("registrationId")
                    if isinstance(payload_reg, str) and payload_reg != reg.registration_id:
                        continue
                    payload_provider = payload.get("providerId")
                    if isinstance(payload_provider, str) and payload_provider != reg.provider_id:
                        continue
                    request_id = payload.get("requestId")
                    if not isinstance(request_id, str) or not _REQUEST_ID_RE.fullmatch(request_id):
                        logger.warning("[mcp-hub-provider] ignoring invocation with invalid requestId")
                        continue

                    task = asyncio.create_task(
                        self._dispatch_polled_invocation(reg, request_id, payload, permit),
                        name=f"lens-mcp-hub-invoke-{reg.provider_id}-{request_id}",
                    )
                    handed_off = True
                    reg.in_flight_tasks.add(task)
                    task.add_done_callback(reg.in_flight_tasks.discard)
                    task.add_done_callback(permit.release)
                    continue

                if self._was_displaced_on_same_hub(reg, resp.status_code):
                    logger.warning(
                        "[mcp-hub-provider] poll %s displaced by another publisher (HTTP %s); retiring without takeover loop",
                        reg.provider_id,
                        resp.status_code,
                    )
                    await self._retire_displaced_registration(reg)
                    return

                if resp.status_code in _STALE_REGISTRATION_STATUSES:
                    logger.info(
                        "[mcp-hub-provider] poll %s invalidated (HTTP %s); scheduling re-register",
                        reg.provider_id,
                        resp.status_code,
                    )
                    await self._invalidate_registration(
                        reg.provider_id,
                        expected_registration_id=reg.registration_id,
                    )
                    return

                logger.warning(
                    "[mcp-hub-provider] poll %s unexpected HTTP %s",
                    reg.provider_id,
                    resp.status_code,
                )
                try:
                    await asyncio.sleep(0.25)
                except asyncio.CancelledError:
                    return
            finally:
                if not handed_off:
                    permit.release()

    async def _dispatch_polled_invocation(
        self,
        reg: _ProviderRegistration,
        request_id: str,
        payload: dict[str, Any],
        permit: _InvocationPermit,
    ) -> None:
        try:
            outcome = await execute_hub_invocation(
                self._registry,
                provider_id=reg.provider_id,
                tool_id=payload.get("toolId"),
                arguments=payload.get("arguments"),
                raw_caller=payload.get("caller"),
                app_handle=self._app_handle,
                timeout_ms=payload.get("timeoutMs"),
                deadline_at_ms=payload.get("deadlineAtMs"),
                enqueued_at_ms=payload.get("enqueuedAtMs"),
            )
            outcome["registrationId"] = reg.registration_id
            try:
                resp = await self._client.post(
                    f"{reg.hub_base_url}/providers/{reg.provider_id}/invocations/{request_id}/result",
                    headers={"Authorization": f"Bearer {reg.provider_token}"},
                    json=outcome,
                    timeout=DEFAULT_CONTROL_TIMEOUT_SEC,
                )
            except asyncio.CancelledError:
                return
            except httpx.HTTPError as err:
                logger.debug(
                    "[mcp-hub-provider] submit result %s/%s failed: %s",
                    reg.provider_id,
                    request_id,
                    err,
                )
                return

            if self._was_displaced_on_same_hub(reg, resp.status_code):
                await self._retire_displaced_registration(reg)
            elif resp.status_code in _RESULT_STALE_STATUSES:
                # 404 on /result means the individual request timed out on the hub side,
                # NOT that the provider registration itself is dead.
                await self._invalidate_registration(
                    reg.provider_id,
                    expected_registration_id=reg.registration_id,
                )
        finally:
            permit.release()

    async def handle_http_callback(
        self,
        *,
        provider_id: str,
        authorization_header: str | None,
        payload: Any,
    ) -> tuple[int, dict[str, Any]]:
        """Authenticate and execute an inbound ``http_callback`` invocation."""
        reg = self._registrations.get(provider_id)
        if reg is None or reg.transport != "http_callback" or not reg.callback_token:
            return 404, {"error": f"provider '{provider_id}' callback not active"}

        token = _extract_bearer(authorization_header)
        if token is None:
            return 401, {"error": "missing Authorization bearer token"}
        if not hmac.compare_digest(token, reg.callback_token):
            return 403, {"error": "invalid callback bearer token"}

        if not isinstance(payload, dict):
            return 400, {"error": "callback body must be a JSON object"}
        if payload.get("providerId") != provider_id:
            return 400, {"error": "providerId mismatch"}
        if payload.get("registrationId") != reg.registration_id:
            return 409, {"error": "stale registrationId"}

        outcome = await execute_hub_invocation(
            self._registry,
            provider_id=provider_id,
            tool_id=payload.get("toolId"),
            arguments=payload.get("arguments"),
            raw_caller=payload.get("caller"),
            app_handle=self._app_handle,
            timeout_ms=payload.get("timeoutMs"),
            deadline_at_ms=payload.get("deadlineAtMs"),
            enqueued_at_ms=payload.get("enqueuedAtMs"),
        )
        outcome["registrationId"] = reg.registration_id
        return 200, outcome

    def _was_displaced_on_same_hub(self, reg: _ProviderRegistration, status_code: int) -> bool:
        """Return True when *status_code* indicates displacement by another publisher on the same live Hub.

        - HTTP 403 on the same Hub fingerprint means our registration's token was
          superseded by another publisher.
        - HTTP 409/410 on the same Hub fingerprint while our lease has not yet
          expired means an already-authenticated poll/heartbeat/catalog call was
          terminated because another publisher replaced this registration (Hub
          dynamic.rs returns 410 Gone to an active long-poll whose registration
          was replaced). Genuine lease expiry after >= lease_ttl_sec or a Hub
          restart (new pid / URL / admin token) still triggers clean re-register.
        """
        if status_code not in (_DISPLACED_STATUS, 409, 410):
            return False
        current = discover_hub(self._state_dir)
        if current is None:
            return False
        same_hub = (
            current.admin_base_url == reg.hub_base_url
            and current.pid == reg.hub_pid
            and hmac.compare_digest(current.admin_token, reg.discovery_admin_token)
        )
        if not same_hub:
            return False
        if status_code == _DISPLACED_STATUS:
            return True
        if time.monotonic() >= reg.lease_deadline_mono:
            return False
        if (
            reg.hub_lease_expires_at_ms is not None
            and int(time.time() * 1000) >= reg.hub_lease_expires_at_ms
        ):
            return False
        return True

    async def _retire_displaced_registration(self, reg: _ProviderRegistration) -> None:
        self._displaced_hub_fingerprints[reg.provider_id] = (
            reg.hub_base_url,
            reg.hub_pid,
            reg.discovery_admin_token,
        )
        removed: _ProviderRegistration | None = None
        async with self._state_lock:
            current = self._registrations.get(reg.provider_id)
            if current is not None and current.registration_id == reg.registration_id:
                removed = self._registrations.pop(reg.provider_id)
        if removed is not None:
            await self._teardown_registration(removed, send_unregister=False)

    async def _invalidate_registration(
        self,
        provider_id: str,
        *,
        expected_registration_id: str,
    ) -> None:
        removed: _ProviderRegistration | None = None
        async with self._state_lock:
            current = self._registrations.get(provider_id)
            if current is not None and current.registration_id == expected_registration_id:
                removed = self._registrations.pop(provider_id)
        if removed is not None:
            await self._teardown_registration(removed, send_unregister=False)
            if not self._stopped:
                self._wake_event.set()

    async def _teardown_registration(
        self,
        reg: _ProviderRegistration,
        *,
        send_unregister: bool,
    ) -> None:
        current_task = asyncio.current_task()
        tasks_to_cancel: list[asyncio.Task[Any]] = []
        for task in (reg.heartbeat_task, reg.poll_task, *list(reg.in_flight_tasks)):
            if task is not None and task is not current_task and not task.done():
                task.cancel()
                tasks_to_cancel.append(task)
        if tasks_to_cancel:
            await asyncio.gather(*tasks_to_cancel, return_exceptions=True)
        reg.in_flight_tasks.clear()

        if send_unregister:
            await self._send_unregister_raw(
                reg.hub_base_url,
                reg.provider_id,
                reg.registration_id,
                reg.provider_token,
            )

    async def _send_unregister_raw(
        self,
        hub_base_url: str,
        provider_id: str,
        registration_id: str,
        provider_token: str,
    ) -> None:
        try:
            await self._client.delete(
                f"{hub_base_url}/providers/{provider_id}",
                params={"registrationId": registration_id},
                headers={"Authorization": f"Bearer {provider_token}"},
                timeout=DEFAULT_UNREGISTER_TIMEOUT_SEC,
            )
        except httpx.HTTPError:
            pass


_ACTIVE_HOST: McpHubProviderHost | None = None
_ACTIVE_LOCK_FD: int | None = None


def resolve_publisher_lock_path(state_dir: Path | None = None) -> Path:
    """Return the canonical per-Hub exclusive publisher lock file path.

    Keyed by the resolved Hub state directory rather than ``LENS_DATA_HOME`` so
    parallel Lens processes with distinct data roots targeting the same Hub
    (default or non-default ``NEXUS_HOME``) contend on the exact same lock.
    """
    canonical_hub = resolve_hub_state_dir(state_dir).resolve()
    hub_key = hashlib.sha256(str(canonical_hub).encode("utf-8")).hexdigest()[:24]
    lock_root_env = os.environ.get("LENS_MCP_HUB_LOCK_DIR", "").strip()
    if lock_root_env:
        lock_root = Path(os.path.expanduser(lock_root_env))
    else:
        lock_root = Path.home() / ".cache" / APPSPACE_NAME / "mcp-hub-locks"
    return lock_root / f"hub-{hub_key}.lock"


def _acquire_publisher_lock(state_dir: Path | None = None) -> int | None:
    """Acquire a non-blocking exclusive lock per canonical MCP Hub state dir.

    Prevents parallel Lens processes (even with distinct ``LENS_DATA_HOME`` or
    ``XDG_DATA_HOME`` roots) sharing the same Hub from publishing simultaneously
    and displacing each other's registrations.
    """
    if fcntl is None:  # pragma: no cover - non-POSIX
        return -1
    lock_path = resolve_publisher_lock_path(state_dir)
    try:
        lock_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(lock_path, flags, 0o600)
    except OSError as err:
        logger.warning("[mcp-hub-provider] could not open publisher lock: %s", err)
        return None
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except OSError:
        os.close(fd)
        return None


def _release_publisher_lock() -> None:
    global _ACTIVE_LOCK_FD
    fd = _ACTIVE_LOCK_FD
    _ACTIVE_LOCK_FD = None
    if fd is not None and fd >= 0:
        try:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        try:
            os.close(fd)
        except OSError:
            pass


def get_mcp_hub_provider_host() -> McpHubProviderHost | None:
    """Return the active module-level provider host, if started."""
    return _ACTIVE_HOST


async def start_mcp_hub_providers(
    app_handle: Any = None,
    *,
    registry: PluginToolRegistry | None = None,
    state_dir: Path | None = None,
    use_publisher_lock: bool = True,
) -> McpHubProviderHost | None:
    """Start the Lens dynamic MCP hub provider host for enabled plugins."""
    global _ACTIVE_HOST, _ACTIVE_LOCK_FD
    eligible, reason = check_mcp_hub_publish_eligibility(state_dir)
    if not eligible:
        logger.info("[mcp-hub-provider] skipping publication: %s", reason)
        return None
    if _ACTIVE_HOST is not None:
        return _ACTIVE_HOST
    if use_publisher_lock:
        lock_fd = _acquire_publisher_lock(state_dir=state_dir)
        if lock_fd is None:
            logger.info("[mcp-hub-provider] another Lens instance already owns the hub publisher lock for %s", resolve_hub_state_dir(state_dir))
            return None
        _ACTIVE_LOCK_FD = lock_fd
    try:
        host = McpHubProviderHost(
            registry=registry,
            app_handle=app_handle,
            state_dir=state_dir,
        )
        host.start()
    except Exception:
        _release_publisher_lock()
        raise
    _ACTIVE_HOST = host
    return host


async def stop_mcp_hub_providers() -> None:
    """Stop the active Lens dynamic MCP hub provider host and unregister."""
    global _ACTIVE_HOST
    host = _ACTIVE_HOST
    _ACTIVE_HOST = None
    try:
        if host is not None:
            await host.stop()
    finally:
        _release_publisher_lock()
