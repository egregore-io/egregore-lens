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
from dataclasses import dataclass, field, replace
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

# Hub lifecycle error codes (nexus-mcp-hub ``HubError::code``). Carried as ``code`` in the
# JSON body of a 403/409/410 from the provider control plane. Older Hubs send no ``code``.
HUB_CODE_REGISTRATION_REPLACED = "registration_replaced"
HUB_CODE_LEASE_EXPIRED = "lease_expired"
HUB_CODE_PROVIDER_OFFLINE = "provider_offline"
# 409 to an ``ifVacant`` registration: a live registration owns the id. Not a lifecycle cause of
# OUR registration; we never take the id and retry with backoff until it is vacant.
HUB_CODE_PROVIDER_OWNED = "provider_owned"
_HUB_LIFECYCLE_STATUSES = frozenset((403, 409, 410))
# held_publisher_locks entry for the default home's legacy per-Hub lock (see _try_hold_publisher_lock).
LEGACY_PUBLISHER_LOCK = "<hub>"
_LEGACY_LOCK_KEY = LEGACY_PUBLISHER_LOCK
_HUB_LIFECYCLE_CODES = frozenset(
    (HUB_CODE_REGISTRATION_REPLACED, HUB_CODE_LEASE_EXPIRED, HUB_CODE_PROVIDER_OFFLINE)
)

# Alternate Lens data home pairing (option A). An explicitly paired alternate data home
# publishes every provider as ``<namespace>_<tag>``; the canonical default home keeps bare ids.
MCP_HUB_PAIRING_FILENAME = "mcp-hub-pairing.json"
_HOME_TAG_RE = re.compile(r"^[a-z0-9]{1,8}$")
_HOME_TAG_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
_HOME_TAG_GENERATED_LEN = 8
_MAX_PAIRING_JSON_BYTES = 4 * 1024

# Primary Lens designation. One record per canonical Hub state directory names the ONE
# Lens data home that publishes the bare canonical provider ids (``action_board``) on that Hub.
# It is written once, explicitly (``designate-primary``), by the release launcher or installer,
# never implicitly by a running Lens. Undesignated alternate homes keep the alternate-home pairing rules.
_MAX_PRIMARY_JSON_BYTES = 4 * 1024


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


@dataclass(frozen=True)
class McpHubPublishIdentity:
    """Whether and under which provider ids this Lens data home may publish to the MCP Hub.

    ``home_tag`` is ``None`` for the canonical default data home (bare provider ids such as
    ``action_board``). An explicitly paired alternate data home carries its pairing tag and
    publishes ``<namespace>_<tag>`` only, so it can never take another home's provider.
    """

    eligible: bool
    reason: str
    is_default_home: bool
    home_tag: str | None = None
    # True when this (alternate) data home is the designated primary Lens for its Hub, so it
    # publishes the bare canonical provider ids exactly as the default data home does.
    is_primary_home: bool = False

    @property
    def publishes_bare_ids(self) -> bool:
        return self.is_default_home or self.is_primary_home


def mcp_hub_pairing_path(data_home: Path | None = None) -> Path:
    """Return the pairing record path inside *data_home* (default: the active Lens data home)."""
    root = data_home if data_home is not None else resolve_lens_data_home()
    return root / MCP_HUB_PAIRING_FILENAME


def read_mcp_hub_pairing(data_home: Path | None = None) -> tuple[str | None, str | None]:
    """Read the pairing tag from *data_home*.

    Returns ``(tag, None)`` for a valid record, ``(None, None)`` when no record exists, and
    ``(None, reason)`` for a record that exists but is unusable (symlink, not a regular file,
    oversized, invalid JSON, or a tag outside ``[a-z0-9]{1,8}``). An unusable record fails closed.
    """
    path = mcp_hub_pairing_path(data_home)
    try:
        os.lstat(path)
    except FileNotFoundError:
        return None, None
    except OSError as err:
        return None, f"cannot stat MCP Hub pairing record {path}: {err}"
    raw = _read_regular_file_no_symlink(path, max_bytes=_MAX_PAIRING_JSON_BYTES)
    if raw is None:
        return None, f"MCP Hub pairing record {path} is not a regular file (or is too large)"
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None, f"MCP Hub pairing record {path} is not valid JSON"
    tag = data.get("tag") if isinstance(data, dict) else None
    if not isinstance(tag, str) or not _HOME_TAG_RE.fullmatch(tag):
        return None, f"MCP Hub pairing record {path} has no valid tag ([a-z0-9]{{1,8}})"
    return tag, None


def _generate_home_tag() -> str:
    return "".join(secrets.choice(_HOME_TAG_ALPHABET) for _ in range(_HOME_TAG_GENERATED_LEN))


def ensure_mcp_hub_pairing(data_home: Path | None = None) -> tuple[str | None, str | None]:
    """Return this data home's pairing tag, creating the record (``{"tag": "<8 chars>"}``) if absent.

    The record is created exclusively (``O_EXCL``, mode 0600) so two processes pairing the same
    data home at once agree on one tag. Returns ``(tag, None)`` or ``(None, reason)``.
    """
    tag, issue = read_mcp_hub_pairing(data_home)
    if tag is not None or issue is not None:
        return tag, issue
    path = mcp_hub_pairing_path(data_home)
    new_tag = _generate_home_tag()
    payload = json.dumps(
        {"tag": new_tag, "createdAtMs": int(time.time() * 1000)},
        separators=(",", ":"),
    ).encode("utf-8")
    # Write the whole record to a private candidate first, then publish it under the final name
    # with link(2), which never replaces an existing file. The final name therefore only ever
    # appears with a complete payload; a failed or interrupted write leaves at most a candidate,
    # never a malformed final record. A racing first start that loses the link reads the winner's
    # complete record and uses the same tag.
    candidate = path.parent / f".{MCP_HUB_PAIRING_FILENAME}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(candidate, flags, 0o600)
    except OSError as err:
        return None, f"cannot create MCP Hub pairing record {path}: {err}"
    try:
        try:
            view = memoryview(payload)
            while view:
                written = os.write(fd, view)
                view = view[written:]
            os.fsync(fd)
        finally:
            os.close(fd)
        try:
            os.link(candidate, path, follow_symlinks=False)
        except FileExistsError:
            # Another process paired this data home first: use its (complete) tag.
            return read_mcp_hub_pairing(data_home)
    except OSError as err:
        return None, f"cannot create MCP Hub pairing record {path}: {err}"
    finally:
        try:
            os.unlink(candidate)
        except OSError:
            pass
    logger.info("[mcp-hub-provider] paired alternate Lens data home %s with tag %s", path.parent, new_tag)
    return new_tag, None


def hub_provider_id_for(namespace: str, home_tag: str | None) -> str:
    """Return the Hub provider id this data home publishes *namespace* under."""
    return namespace if home_tag is None else f"{namespace}_{home_tag}"


def _hub_key(state_dir: Path | None = None) -> tuple[Path, str]:
    canonical_hub = resolve_hub_state_dir(state_dir).resolve()
    return canonical_hub, hashlib.sha256(str(canonical_hub).encode("utf-8")).hexdigest()[:24]


def primary_designation_path(state_dir: Path | None = None) -> Path:
    """Return the primary-Lens designation record path for the (canonical) Hub.

    Lens-owned and keyed by the canonical Hub state directory (like the publisher locks), so there
    is exactly one record, and therefore at most one primary Lens data home, per Hub.
    ``LENS_MCP_HUB_PRIMARY_DIR`` overrides the root (tests and sandboxes).
    """
    _, hub_key = _hub_key(state_dir)
    root_env = os.environ.get("LENS_MCP_HUB_PRIMARY_DIR", "").strip()
    if root_env:
        root = Path(os.path.expanduser(root_env))
    else:
        root = Path.home() / ".config" / APPSPACE_NAME / "mcp-hub-primary"
    return root / f"hub-{hub_key}.json"


def _designation_dir_issue(path: Path) -> str | None:
    """Say why the record's folder cannot be trusted, or ``None`` when it is a real folder or absent.

    The leaf is opened without following links; this covers the folder that holds it, so a planted
    link cannot redirect reads, writes or removal.
    """
    try:
        mode = os.lstat(path.parent).st_mode
    except FileNotFoundError:
        return None
    except OSError as err:
        return f"cannot stat primary Lens designation folder {path.parent}: {err}"
    if not stat.S_ISDIR(mode):
        return f"primary Lens designation folder {path.parent} is not a real directory"
    return None


def _is_canonical_absolute_path(text: str) -> bool:
    return (
        text.startswith("/")
        and not text.startswith("//")
        and not _has_control(text)
        and os.path.normpath(text) == text
    )


@dataclass(frozen=True)
class PrimaryDesignation:
    """The primary Lens data home recorded for one Hub."""

    hub_state_dir: str
    data_home: str
    created_at_ms: int | None = None


def read_primary_designation(
    state_dir: Path | None = None,
) -> tuple[PrimaryDesignation | None, str | None]:
    """Read the Hub's primary designation: ``(record, None)``, ``(None, None)`` when absent, or
    ``(None, reason)`` when the record exists but is unusable (symlink, oversized, bad JSON, or
    written for a different Hub). An unusable record never grants bare ids to anyone."""
    path = primary_designation_path(state_dir)
    folder_issue = _designation_dir_issue(path)
    if folder_issue is not None:
        return None, folder_issue
    try:
        os.lstat(path)
    except FileNotFoundError:
        return None, None
    except OSError as err:
        return None, f"cannot stat primary Lens designation {path}: {err}"
    raw = _read_regular_file_no_symlink(path, max_bytes=_MAX_PRIMARY_JSON_BYTES)
    if raw is None:
        return None, f"primary Lens designation {path} is not a regular file (or is too large)"
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None, f"primary Lens designation {path} is not valid JSON"
    if not isinstance(data, dict):
        return None, f"primary Lens designation {path} is not a JSON object"
    hub_dir = data.get("hubStateDir")
    data_home = data.get("dataHome")
    if not isinstance(hub_dir, str) or not isinstance(data_home, str) or not _is_canonical_absolute_path(data_home):
        return None, f"primary Lens designation {path} has no valid hubStateDir/dataHome"
    canonical_hub, _ = _hub_key(state_dir)
    if Path(hub_dir) != canonical_hub:
        return None, f"primary Lens designation {path} names hub {hub_dir}, not {canonical_hub}"
    created = data.get("createdAtMs")
    return PrimaryDesignation(hub_dir, data_home, created if isinstance(created, int) else None), None


def designate_primary_lens(
    data_home: Path | None = None,
    state_dir: Path | None = None,
) -> tuple[bool, str]:
    """Designate *data_home* (default: the active Lens data home) as the Hub's primary Lens.

    Idempotent for the same data home. Refuses, without changing anything, when the Hub already
    has a different primary (one Lens per Hub holds the bare ids) or an unusable record. The record
    is published with ``link(2)`` so two racing designations can never both win.
    """
    home = (data_home if data_home is not None else resolve_lens_data_home()).resolve()
    canonical_hub, _ = _hub_key(state_dir)
    existing, issue = read_primary_designation(state_dir)
    path = primary_designation_path(state_dir)
    if issue is not None:
        return False, f"refusing to designate {home}: {issue}; remove it with clear-primary first"
    if existing is not None:
        if Path(existing.data_home) == home:
            return True, f"{home} is already the primary Lens for hub {canonical_hub}"
        return False, (
            f"refusing to designate {home} as primary Lens for hub {canonical_hub}: "
            f"{existing.data_home} already is ({path}); run clear-primary first to move it"
        )
    payload = json.dumps(
        {"hubStateDir": str(canonical_hub), "dataHome": str(home), "createdAtMs": int(time.time() * 1000)},
        separators=(",", ":"),
    ).encode("utf-8")
    candidate = path.parent / f".{path.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    try:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        folder_issue = _designation_dir_issue(path)
        if folder_issue is not None:
            return False, f"refusing to designate {home}: {folder_issue}"
        flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(candidate, flags, 0o600)
    except OSError as err:
        return False, f"cannot create primary Lens designation {path}: {err}"
    try:
        try:
            view = memoryview(payload)
            while view:
                written = os.write(fd, view)
                view = view[written:]
            os.fsync(fd)
        finally:
            os.close(fd)
        try:
            os.link(candidate, path, follow_symlinks=False)
        except FileExistsError:
            # A racing designation won. Read it once: it counts for us only if it names this home.
            winner, winner_issue = read_primary_designation(state_dir)
            if winner is not None and Path(winner.data_home) == home:
                return True, f"{home} is already the primary Lens for hub {canonical_hub}"
            found = winner.data_home if winner is not None else (winner_issue or "a record that has since gone")
            return False, f"refusing to designate {home} as primary Lens for hub {canonical_hub}: found {found} ({path})"
    except OSError as err:
        return False, f"cannot create primary Lens designation {path}: {err}"
    finally:
        try:
            os.unlink(candidate)
        except OSError:
            pass
    logger.info("[mcp-hub-provider] designated %s as primary Lens for hub %s", home, canonical_hub)
    return True, f"designated {home} as primary Lens for hub {canonical_hub} ({path})"


def clear_primary_designation(state_dir: Path | None = None) -> tuple[bool, str]:
    """Remove the Hub's primary designation record (the default data home is primary again)."""
    path = primary_designation_path(state_dir)
    folder_issue = _designation_dir_issue(path)
    if folder_issue is not None:
        return False, f"cannot remove primary Lens designation: {folder_issue}"
    try:
        os.unlink(path)
    except FileNotFoundError:
        return True, f"no primary Lens designation at {path}"
    except OSError as err:
        return False, f"cannot remove primary Lens designation {path}: {err}"
    return True, f"removed primary Lens designation {path}"


def _alt_home_opt_in_reason(state_dir: Path | None) -> str | None:
    if state_dir is not None:
        return "explicit_state_dir"
    if os.environ.get("LENS_MCP_HUB_STATE_DIR", "").strip():
        return "explicit_hub_state_dir_env"
    if _is_truthy_env("LENS_MCP_HUB_ALLOW_ALT_DATA_HOME"):
        return "explicit_allow_alt_data_home"
    return None


def resolve_mcp_hub_publish_identity(
    state_dir: Path | None = None,
    *,
    create_pairing: bool = True,
) -> McpHubPublishIdentity:
    """Decide whether this Lens process publishes to the MCP Hub, and under which provider ids.

    - The canonical default Lens data home publishes bare provider ids (``action_board``). It
      never reads a pairing record and is never suffixed.
    - The one data home recorded by ``designate-primary`` for this Hub publishes bare ids too,
      even when it is an alternate home. While that record names another home, the default data
      home publishes nothing, so two Lenses never contend for the bare ids. A record that cannot
      be used grants the bare ids to nobody.
    - An alternate data home (``LENS_DATA_HOME``, ``EGREGORE_LENS_DATA_HOME`` or a custom
      ``XDG_DATA_HOME``) publishes only when explicitly paired for this run: an explicit
      *state_dir*, ``LENS_MCP_HUB_STATE_DIR``, or ``LENS_MCP_HUB_ALLOW_ALT_DATA_HOME=1``. An
      inherited ``NEXUS_HOME`` alone is not pairing. A paired home takes its tag from
      ``<data home>/mcp-hub-pairing.json`` (created on first pairing when *create_pairing*) and
      publishes every provider as ``<namespace>_<tag>``, never the bare id, so it can sit beside
      the desktop on one Hub without displacing it.
    """
    if is_mcp_hub_provider_disabled():
        return McpHubPublishIdentity(False, "disabled by LENS_DISABLE_MCP_HUB_PROVIDER", False)

    active_data_home = resolve_lens_data_home().resolve()
    default_data = default_lens_data_home().resolve()
    designation, designation_issue = read_primary_designation(state_dir)
    if designation_issue is not None:
        logger.warning("[mcp-hub-provider] ignoring primary Lens designation: %s", designation_issue)
    if active_data_home == default_data:
        if designation_issue is not None:
            # A damaged record may stand for another primary, so nobody gets the bare ids until it is cleared.
            return McpHubPublishIdentity(
                False,
                f"{designation_issue}; no Lens publishes the bare provider ids until it is fixed or removed "
                "with clear-primary",
                True,
            )
        if designation is not None and Path(designation.data_home) != active_data_home:
            # The Hub's bare ids belong to the designated primary; never contend for them.
            return McpHubPublishIdentity(
                False,
                f"default Lens data home ({active_data_home}) is not the primary Lens for hub "
                f"({designation.hub_state_dir}); {designation.data_home} is designated primary "
                f"({primary_designation_path(state_dir)}), so this Lens refuses the bare provider ids",
                True,
            )
        return McpHubPublishIdentity(True, "default_data_home", True, None)

    if designation is not None and Path(designation.data_home) == active_data_home:
        return McpHubPublishIdentity(
            True,
            f"designated_primary hub={designation.hub_state_dir}",
            False,
            None,
            is_primary_home=True,
        )

    opt_in = _alt_home_opt_in_reason(state_dir)
    if opt_in is None:
        resolved_hub = resolve_hub_state_dir(None).resolve()
        return McpHubPublishIdentity(
            False,
            f"alternate Lens data home ({active_data_home}) is not paired with hub ({resolved_hub}); "
            "set LENS_MCP_HUB_STATE_DIR or LENS_MCP_HUB_ALLOW_ALT_DATA_HOME=1 to pair it "
            "(it then publishes suffixed provider ids, never the desktop's)",
            False,
        )

    if create_pairing:
        tag, issue = ensure_mcp_hub_pairing(active_data_home)
    else:
        tag, issue = read_mcp_hub_pairing(active_data_home)
        if tag is None and issue is None:
            return McpHubPublishIdentity(
                True, f"{opt_in} (pairing record will be created)", False, None
            )
    if tag is None:
        return McpHubPublishIdentity(False, issue or "MCP Hub pairing unavailable", False)
    return McpHubPublishIdentity(True, f"{opt_in} paired_tag={tag}", False, tag)


def check_mcp_hub_publish_eligibility(state_dir: Path | None = None) -> tuple[bool, str]:
    """Return ``(eligible, reason)`` without creating a pairing record.

    See :func:`resolve_mcp_hub_publish_identity` for the rules. Eligible alternate data homes
    always publish suffixed provider ids.
    """
    identity = resolve_mcp_hub_publish_identity(state_dir, create_pairing=False)
    return identity.eligible, identity.reason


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


def _hub_admin_base_url(data: dict[str, Any]) -> str | None:
    """Return the Hub's provider control base URL from ``hub.json``.

    Older Hubs publish ``adminBaseUrl``. Current Hubs no longer do (the ``/providers/*`` routes
    are served on the same loopback bind as ``/mcp``), so fall back to the ``mcpUrl`` origin and
    then ``bindAddr``. Every candidate gets the same strict loopback validation.
    """
    raw_base = data.get("adminBaseUrl")
    if isinstance(raw_base, str):
        try:
            return validate_loopback_http_url(raw_base)
        except ValueError:
            logger.warning("[mcp-hub-provider] ignoring non-loopback or invalid adminBaseUrl in hub.json")
            return None
    raw_mcp = data.get("mcpUrl")
    if isinstance(raw_mcp, str):
        try:
            mcp_url = validate_loopback_http_url(raw_mcp)
        except ValueError:
            logger.warning("[mcp-hub-provider] ignoring non-loopback or invalid mcpUrl in hub.json")
            return None
        if urlsplit(mcp_url).path != "/mcp":
            logger.warning("[mcp-hub-provider] hub.json mcpUrl path is not /mcp; cannot derive the provider base URL")
            return None
        return mcp_url[: -len("/mcp")]
    raw_bind = data.get("bindAddr")
    if isinstance(raw_bind, str) and raw_bind and "/" not in raw_bind:
        try:
            return validate_loopback_http_url(f"http://{raw_bind}")
        except ValueError:
            logger.warning("[mcp-hub-provider] ignoring non-loopback or invalid bindAddr in hub.json")
            return None
    return None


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

    admin_base_url = _hub_admin_base_url(data)
    if admin_base_url is None:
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
    """Return True if *tool* satisfies Nexus MCP Hub wire-name rules (one shared rule)."""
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
      Lens project UUID. It MUST NEVER be bound to ``project_id``.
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


def hub_error_code(resp: httpx.Response) -> str | None:
    """Return the Hub's machine ``code`` from an error body, if any (Hubs always send one)."""
    try:
        data = resp.json()
    except ValueError:
        return None
    code = data.get("code") if isinstance(data, dict) else None
    return code if isinstance(code, str) and code else None


def hub_lifecycle_code(resp: httpx.Response) -> str | None:
    """Return the Hub's lifecycle ``code`` for a 403/409/410 response, or ``None``.

    ``None`` means an older Hub (no ``code``) or a code that does not name a registration
    lifecycle cause; callers then fall back to the status + lease-timing heuristic.
    """
    if resp.status_code not in _HUB_LIFECYCLE_STATUSES:
        return None
    try:
        data = resp.json()
    except ValueError:
        return None
    code = data.get("code") if isinstance(data, dict) else None
    return code if isinstance(code, str) and code in _HUB_LIFECYCLE_CODES else None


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
    # Lens plugin namespace the Hub ``provider_id`` maps back to (they differ only in a paired
    # alternate data home, where provider_id == f"{local_provider_id}_{home_tag}").
    local_provider_id: str = ""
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
        home_tag: str | None = None,
        publisher_locks: bool = False,
    ) -> None:
        if transport not in ("pull", "http_callback"):
            raise ValueError(f"unsupported transport: {transport!r}")
        if home_tag is not None and not _HOME_TAG_RE.fullmatch(home_tag):
            raise ValueError("home_tag must match [a-z0-9]{1,8}")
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

        # None: canonical default data home, bare provider ids. Otherwise every provider is
        # published as f"{namespace}_{home_tag}" (paired alternate data home).
        self._home_tag = home_tag
        # Per-(Hub, provider id) publisher locks: held while this host owns a provider id.
        self._publisher_locks = publisher_locks
        self._lock_fds: dict[str, int] = {}
        self._owned_logged: set[str] = set()
        self._lock_busy_logged: set[str] = set()
        # Hub provider id -> Lens plugin namespace, refreshed on every reconcile.
        self._local_namespaces: dict[str, str] = {}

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
        """Map of currently registered Hub ``provider_id -> registration_id``."""
        return {pid: reg.registration_id for pid, reg in self._registrations.items()}

    @property
    def home_tag(self) -> str | None:
        """Pairing tag suffixed to every provider id, or ``None`` for bare ids (default home)."""
        return self._home_tag

    @property
    def held_publisher_locks(self) -> frozenset[str]:
        """Locks this host holds: suffixed Hub provider ids, or ``LEGACY_PUBLISHER_LOCK`` for the
        default home's per-Hub lock."""
        return frozenset(self._lock_fds)

    def hub_provider_id(self, namespace: str) -> str:
        """Hub provider id this host publishes the Lens plugin *namespace* under."""
        return hub_provider_id_for(namespace, self._home_tag)

    def _hub_snapshot(self, snapshot: ProviderCatalogSnapshot) -> ProviderCatalogSnapshot | None:
        """Re-key *snapshot* to its Hub provider id; ``None`` if the suffixed id is invalid."""
        if self._home_tag is None:
            return snapshot
        hub_id = self.hub_provider_id(snapshot.provider_id)
        if not _PROVIDER_ID_RE.fullmatch(hub_id):
            logger.warning(
                "[mcp-hub-provider] plugin namespace %r stays local: Hub provider id %r with home "
                "tag %r is not [a-z][a-z0-9_]{0,31}",
                snapshot.provider_id,
                hub_id,
                self._home_tag,
            )
            return None
        return replace(
            snapshot,
            provider_id=hub_id,
            display_name=f"{snapshot.display_name} [{self._home_tag}]"[:128],
        )

    def _local_namespace(self, hub_provider_id: str) -> str:
        return self._local_namespaces.get(hub_provider_id, hub_provider_id)

    def _lock_key(self, provider_id: str) -> str:
        """Lock-table key for *provider_id*: one legacy per-Hub lock for all bare ids."""
        return _LEGACY_LOCK_KEY if self._home_tag is None else provider_id

    def _try_hold_publisher_lock(self, provider_id: str) -> bool:
        """Hold the publisher lock covering *provider_id* (no-op when disabled).

        The default home (bare ids) holds the legacy per-Hub lock ``hub-<hash>.lock`` for its whole
        publication lifetime, exactly as pre-Lens does, so an upgraded desktop and a still
        running older one interlock instead of replacing each other's ``action_board``. A paired
        alternate home holds one ``hub-<hash>-<id>.lock`` per suffixed id, so it coexists with the
        desktop and contends only with a twin of the same tag.
        """
        key = self._lock_key(provider_id)
        if not self._publisher_locks or key in self._lock_fds:
            return True
        if self._stopped:
            return False
        fd = _acquire_publisher_lock(
            self._state_dir, provider_id=None if self._home_tag is None else provider_id
        )
        if fd is None:
            if provider_id not in self._lock_busy_logged:
                self._lock_busy_logged.add(provider_id)
                logger.info(
                    "[mcp-hub-provider] another Lens instance publishes %s on hub %s; waiting for its lock",
                    provider_id,
                    resolve_hub_state_dir(self._state_dir),
                )
            return False
        self._lock_busy_logged.discard(provider_id)
        self._lock_fds[key] = fd
        return True

    def _release_publisher_lock_for(self, provider_id: str) -> None:
        fd = self._lock_fds.pop(provider_id, None)
        if fd is not None:
            _release_lock_fd(fd)

    def _release_all_publisher_locks(self) -> None:
        for provider_id in list(self._lock_fds):
            self._release_publisher_lock_for(provider_id)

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

        try:
            for reg in regs:
                await self._teardown_registration(reg, send_unregister=True)
        finally:
            self._release_all_publisher_locks()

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
        # Keyed by Hub provider id: the namespace itself in the default home, or
        # f"{namespace}_{home_tag}" in a paired alternate home (snapshot re-keyed to match, so the
        # wire-name check in build_provider_tool_specs keeps a tool local if the suffix makes its
        # wire name invalid or longer than 64).
        valid_catalogs: dict[str, ProviderCatalogSnapshot] = {}
        local_namespaces: dict[str, str] = {}
        for namespace, snapshot in catalogs.items():
            if not _PROVIDER_ID_RE.fullmatch(namespace):
                logger.warning(
                    "[mcp-hub-provider] skipping invalid provider id %r",
                    namespace,
                )
                continue
            hub_snapshot = self._hub_snapshot(snapshot)
            if hub_snapshot is None:
                continue
            valid_catalogs[hub_snapshot.provider_id] = hub_snapshot
            local_namespaces[hub_snapshot.provider_id] = namespace
        self._local_namespaces.update(local_namespaces)

        discovery = discover_hub(self._state_dir)

        # Unregister providers that are no longer enabled/present.
        to_remove: list[_ProviderRegistration] = []
        async with self._state_lock:
            for provider_id in list(self._registrations):
                if provider_id not in valid_catalogs:
                    to_remove.append(self._registrations.pop(provider_id))
        for reg in to_remove:
            await self._teardown_registration(reg, send_unregister=True)
        for lock_key in list(self._lock_fds):
            # The legacy per-Hub lock of the default home is held until stop, like before.
            if lock_key != _LEGACY_LOCK_KEY and lock_key not in valid_catalogs:
                self._release_publisher_lock_for(lock_key)

        if not valid_catalogs:
            return True

        if discovery is None:
            # Hub went away (hub.json removed or not ready): drop stale local loops. Keep the
            # displacement witnesses: a missing read is not a new Hub. They are cleared only when
            # discovery positively shows a different Hub fingerprint (see below).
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
                if not self._try_hold_publisher_lock(provider_id):
                    all_ok = False
                    continue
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
            # no-takeover: the Hub admits this registration only if no live registration
            # owns the id (checked atomically with the swap), so recovering from an expiry can
            # never replace a successor we have not heard about. An older Hub ignores the field
            # and replaces as before; only the lease-timing fallback applies there.
            "ifVacant": True,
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
            logger.warning(
                "[plugin.mcp_hub.transport_failed] register %s failed (hub unreachable): %s",
                snapshot.provider_id,
                err,
            )
            from lens.trace_context import emit_lens_nexus_event

            emit_lens_nexus_event(
                event="plugin.mcp_hub.transport_failed",
                level="warn",
                component="lens.plugin.mcp_hub",
                outcome="fail",
                summary=f"MCP Hub register failed for {snapshot.provider_id}: {err}",
                data={"provider_id": snapshot.provider_id, "op": "register"},
            )
            return False

        if resp.status_code == 409 and hub_error_code(resp) == HUB_CODE_PROVIDER_OWNED:
            if snapshot.provider_id not in self._owned_logged:
                self._owned_logged.add(snapshot.provider_id)
                logger.info(
                    "[mcp-hub-provider] %s is owned by a live registration on the Hub; not taking it, retrying later",
                    snapshot.provider_id,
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
        self._owned_logged.discard(snapshot.provider_id)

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
            local_provider_id=self._local_namespace(snapshot.provider_id),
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

        verdict = self._registration_verdict(reg, resp)
        if verdict == "displaced":
            logger.warning(
                "[mcp-hub-provider] catalog update %s displaced by another publisher (HTTP %s, code %s); retiring without takeover loop",
                reg.provider_id,
                resp.status_code,
                hub_lifecycle_code(resp),
            )
            await self._retire_displaced_registration(reg)
            return True

        if verdict == "stale" or resp.status_code in _STALE_REGISTRATION_STATUSES:
            # Never register from catalog settlement: this reply may be late, and by now the
            # heartbeat or poll may have retired this registration as displaced. Invalidate by
            # exact registration id only; the next reconcile pass re-registers if, and only if,
            # this host still has no registration and no same-Hub displacement witness.
            await self._invalidate_registration(
                reg.provider_id,
                expected_registration_id=reg.registration_id,
            )
            return False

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

            verdict = self._registration_verdict(reg, resp)
            if verdict == "displaced":
                logger.warning(
                    "[mcp-hub-provider] heartbeat %s displaced by another publisher (HTTP %s, code %s); retiring without takeover loop",
                    reg.provider_id,
                    resp.status_code,
                    hub_lifecycle_code(resp),
                )
                await self._retire_displaced_registration(reg)
                return

            if verdict == "stale" or resp.status_code in _STALE_REGISTRATION_STATUSES:
                logger.info(
                    "[mcp-hub-provider] heartbeat %s invalidated (HTTP %s, code %s); scheduling re-register",
                    reg.provider_id,
                    resp.status_code,
                    hub_lifecycle_code(resp),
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

                verdict = self._registration_verdict(reg, resp)
                if verdict == "displaced":
                    logger.warning(
                        "[mcp-hub-provider] poll %s displaced by another publisher (HTTP %s, code %s); retiring without takeover loop",
                        reg.provider_id,
                        resp.status_code,
                        hub_lifecycle_code(resp),
                    )
                    await self._retire_displaced_registration(reg)
                    return

                if verdict == "stale" or resp.status_code in _STALE_REGISTRATION_STATUSES:
                    logger.info(
                        "[mcp-hub-provider] poll %s invalidated (HTTP %s, code %s); scheduling re-register",
                        reg.provider_id,
                        resp.status_code,
                        hub_lifecycle_code(resp),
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
                provider_id=reg.local_provider_id or reg.provider_id,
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
                logger.warning(
                    "[plugin.mcp_hub.result_submit_failed] submit result %s/%s failed: %s",
                    reg.provider_id,
                    request_id,
                    err,
                )
                from lens.trace_context import emit_lens_nexus_event

                emit_lens_nexus_event(
                    event="plugin.mcp_hub.result_submit_failed",
                    level="error",
                    component="lens.plugin.mcp_hub",
                    outcome="fail",
                    summary=f"MCP Hub submit result failed for {reg.provider_id}/{request_id}: {err}",
                    data={"provider_id": reg.provider_id, "request_id": request_id},
                )
                return

            verdict = self._registration_verdict(reg, resp)
            if verdict == "displaced":
                await self._retire_displaced_registration(reg)
            elif verdict == "stale" or resp.status_code in _RESULT_STALE_STATUSES:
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
            provider_id=reg.local_provider_id or provider_id,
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

    def _registration_verdict(
        self,
        reg: _ProviderRegistration,
        resp: httpx.Response,
    ) -> Literal["displaced", "stale"] | None:
        """Classify a failed control-plane response for *reg*.

        A Hub that names the cause (``code``) is authoritative:
        ``registration_replaced`` -> ``"displaced"`` (retire, never take the id back);
        ``lease_expired`` / ``provider_offline`` -> ``"stale"`` (clean re-register).
        Without a lifecycle ``code`` (older Hub), fall back to the send-time lease deadline plus
        the Hub's ``leaseExpiresAtMs`` heuristic in :meth:`_was_displaced_on_same_hub`; ``None``
        leaves the caller's status-code handling in charge.
        """
        code = hub_lifecycle_code(resp)
        if code == HUB_CODE_REGISTRATION_REPLACED:
            return "displaced"
        if code in (HUB_CODE_LEASE_EXPIRED, HUB_CODE_PROVIDER_OFFLINE):
            return "stale"
        if hub_error_code(resp) is not None:
            # A coded Hub that names no lifecycle cause (e.g. a generic ``forbidden``) has not
            # proven displacement: leave it to the caller's status handling, never the legacy
            # timing heuristic, which is only for Hubs that send no ``code`` at all.
            return None
        if self._was_displaced_on_same_hub(reg, resp.status_code):
            return "displaced"
        return None

    def _was_displaced_on_same_hub(self, reg: _ProviderRegistration, status_code: int) -> bool:
        """Return True when *status_code* indicates displacement by another publisher on the same live Hub.

        Fallback for Hubs that send no lifecycle ``code`` (see :meth:`_registration_verdict`).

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
        removed: _ProviderRegistration | None = None
        async with self._state_lock:
            current = self._registrations.get(reg.provider_id)
            if current is not None and current.registration_id != reg.registration_id:
                # A late displacement verdict for an older registration of ours: this host has
                # since registered again, so the stamp would wrongly suppress the newer one.
                return
            self._displaced_hub_fingerprints[reg.provider_id] = (
                reg.hub_base_url,
                reg.hub_pid,
                reg.discovery_admin_token,
            )
            if current is not None:
                removed = self._registrations.pop(reg.provider_id)
        if removed is not None:
            logger.warning(
                "[plugin.mcp_hub.registration_displaced] provider=%s hub_pid=%s retired after displacement",
                removed.provider_id,
                removed.hub_pid,
            )
            from lens.trace_context import emit_lens_nexus_event

            emit_lens_nexus_event(
                event="plugin.mcp_hub.registration_displaced",
                level="warn",
                component="lens.plugin.mcp_hub",
                outcome="held",
                summary=f"MCP Hub provider {removed.provider_id} retired after displacement",
                data={"provider_id": removed.provider_id, "hub_pid": removed.hub_pid},
            )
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
            logger.warning(
                "[plugin.mcp_hub.registration_displaced] provider=%s hub_pid=%s retired after displacement",
                removed.provider_id,
                removed.hub_pid,
            )
            from lens.trace_context import emit_lens_nexus_event

            emit_lens_nexus_event(
                event="plugin.mcp_hub.registration_displaced",
                level="warn",
                component="lens.plugin.mcp_hub",
                outcome="held",
                summary=f"MCP Hub provider {removed.provider_id} retired after displacement",
                data={"provider_id": removed.provider_id, "hub_pid": removed.hub_pid},
            )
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


def resolve_publisher_lock_path(state_dir: Path | None = None, *, provider_id: str | None = None) -> Path:
    """Return the canonical publisher lock path for (*Hub*, *provider_id*).

    ``provider_id=None`` is the legacy per-Hub lock ``hub-<hash>.lock`` that the default home holds
    for all its bare ids (and that pre-Lens holds), so old and new desktops interlock.

    Keyed by the resolved Hub state directory rather than ``LENS_DATA_HOME`` so parallel Lens
    processes with distinct data roots targeting the same Hub contend on the same lock for the
    same provider id, and by the Hub provider id so the desktop's ``action_board`` and a
    paired home's ``action_board_<tag>`` publish side by side without displacing each other.
    """
    if provider_id is not None and not _PROVIDER_ID_RE.fullmatch(provider_id):
        raise ValueError(f"invalid Hub provider id {provider_id!r}")
    canonical_hub = resolve_hub_state_dir(state_dir).resolve()
    hub_key = hashlib.sha256(str(canonical_hub).encode("utf-8")).hexdigest()[:24]
    lock_root_env = os.environ.get("LENS_MCP_HUB_LOCK_DIR", "").strip()
    if lock_root_env:
        lock_root = Path(os.path.expanduser(lock_root_env))
    else:
        lock_root = Path.home() / ".cache" / APPSPACE_NAME / "mcp-hub-locks"
    if provider_id is None:
        return lock_root / f"hub-{hub_key}.lock"
    return lock_root / f"hub-{hub_key}-{provider_id}.lock"


def _acquire_publisher_lock(state_dir: Path | None = None, *, provider_id: str | None = None) -> int | None:
    """Acquire a non-blocking exclusive lock for (canonical MCP Hub state dir, *provider_id*).

    Two Lens processes (even with distinct ``LENS_DATA_HOME`` or ``XDG_DATA_HOME`` roots) that
    would publish the same provider id to the same Hub cannot both hold it, so neither displaces
    the other. Returns the locked fd, ``-1`` on platforms without ``flock``, or ``None`` if busy.
    """
    if fcntl is None:  # pragma: no cover - non-POSIX
        return -1
    lock_path = resolve_publisher_lock_path(state_dir, provider_id=provider_id)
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


def _release_lock_fd(fd: int) -> None:
    if fd < 0:
        return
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
    """Start the Lens dynamic MCP hub provider host for enabled plugins.

    The default data home publishes bare provider ids; an explicitly paired alternate data home
    publishes ``<namespace>_<tag>`` (see :func:`resolve_mcp_hub_publish_identity`). With
    *use_publisher_lock*, the host holds a per-(Hub, provider id) lock for each provider it
    publishes and waits (retrying) while another Lens process holds it.
    """
    global _ACTIVE_HOST
    identity = resolve_mcp_hub_publish_identity(state_dir, create_pairing=True)
    if not identity.eligible:
        logger.info("[mcp-hub-provider] skipping publication: %s", identity.reason)
        return None
    if not identity.publishes_bare_ids and identity.home_tag is None:
        # Defensive: an undesignated alternate data home never publishes bare provider ids.
        logger.warning("[mcp-hub-provider] skipping publication: alternate data home has no pairing tag")
        return None
    if _ACTIVE_HOST is not None:
        return _ACTIVE_HOST
    host = McpHubProviderHost(
        registry=registry,
        app_handle=app_handle,
        state_dir=state_dir,
        home_tag=None if identity.publishes_bare_ids else identity.home_tag,
        publisher_locks=use_publisher_lock,
    )
    host.start()
    logger.info(
        "[mcp-hub-provider] publishing from %s (%s)",
        "default data home"
        if identity.is_default_home
        else "designated primary data home"
        if identity.is_primary_home
        else f"paired data home tag {identity.home_tag}",
        identity.reason,
    )
    _ACTIVE_HOST = host
    return host


async def stop_mcp_hub_providers() -> None:
    """Stop the active Lens dynamic MCP hub provider host, unregister, and release its locks."""
    global _ACTIVE_HOST
    host = _ACTIVE_HOST
    _ACTIVE_HOST = None
    if host is not None:
        await host.stop()


def _main(argv: list[str] | None = None) -> int:
    """``python -m lens.plugin.mcp_hub_provider designate-primary|clear-primary|show-primary``."""
    import argparse

    parser = argparse.ArgumentParser(prog="python -m lens.plugin.mcp_hub_provider")
    parser.add_argument("command", choices=("designate-primary", "clear-primary", "show-primary"))
    parser.add_argument("--data-home", type=Path, default=None, help="Lens data home (default: active)")
    parser.add_argument("--hub-state-dir", type=Path, default=None, help="Hub state dir (default: resolved)")
    args = parser.parse_args(argv)
    if args.command == "designate-primary":
        ok, msg = designate_primary_lens(args.data_home, args.hub_state_dir)
    elif args.command == "clear-primary":
        ok, msg = clear_primary_designation(args.hub_state_dir)
    else:
        record, issue = read_primary_designation(args.hub_state_dir)
        ok = issue is None
        msg = issue or (
            f"primary Lens for hub {record.hub_state_dir}: {record.data_home}"
            if record is not None
            else f"no primary Lens designated for hub {resolve_hub_state_dir(args.hub_state_dir).resolve()}"
        )
    print(msg)
    return 0 if ok else 1


if __name__ == "__main__":  # pragma: no cover - CLI entry
    raise SystemExit(_main())
