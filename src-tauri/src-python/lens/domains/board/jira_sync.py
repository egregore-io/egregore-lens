"""Action Board <-> Jira Cloud REST revision 3 bidirectional sync engine.

Security & data invariants:
- Jira API tokens are stored ONLY in a private ``0600`` JSON file alongside
  ``ui-cache.sqlite3`` (``jira-secrets.json``), written atomically with
  ``O_NOFOLLOW`` and never stored in SQLite, logs, exceptions, or IPC responses.
- ``jira.status`` exposes ``tokenSet: bool`` only — never the token (not even masked).
- All outbound HTTP uses HTTPS only (except loopback ``http://127.0.0.1`` /
  ``http://localhost`` for local/hermetic tests), refuses 3xx redirects, and
  enforces strict timeouts and response size caps.
- Cross-links:
  - Ticket side: projected dynamically into ``item.metadata.jira`` from
    ``jira_issue_links`` (never written into ``action_items.metadata`` and
    never duplicated into ``board_links``).
  - Jira side: idempotent remote web link via ``POST /rest/api/3/issue/{key}/remotelink``.
- Loop prevention:
  - Outbound pushes hash the synced payload (``last_pushed_hash``) and skip
    no-op writes.
  - Inbound Jira -> board updates stamp ``actor="jira-sync"``,
    ``cause="jira.poll"``, recompute ``last_pushed_hash``, and emit the standard
    ``board.changed`` event so Lens UI refreshes live with zero echo loop.
"""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
import stat
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

from lens.platform_support import private_file_mode
from lens.domains.board import store as board_store
from lens.domains.board.jira_format import (
    adf_digest,
    adf_to_markdown,
    extract_external_reporter,
    extract_jira_assignee,
    format_external_reporter_label,
    jira_priority_to_board,
    normalize_jira_assignable_user,
    parse_jira_assignee_field,
    parse_jira_timestamp_ms,
    text_to_adf,
)
from lens.domains.projects import board_lane

logger = logging.getLogger(__name__)

KEY_INVALID_MESSAGE = "Jira API key is no longer valid."

DEFAULT_HTTP_TIMEOUT_SEC = 10.0
MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024  # 2 MiB
# Fallback poll cadence (Operator 12-20 no-polling rule): Jira Cloud webhooks require a
# publicly routable HTTPS callback URL and Jira Cloud has no outbound SSE/WS change feed
# for personal API-token desktop clients, so local desktop Lens cannot receive push
# webhooks directly. Back off fallback polling to 60s and trigger an immediate pull-only
# sync when Operator opens the Action Board.
DEFAULT_JIRA_POLL_INTERVAL_SEC = 60.0
MIN_JIRA_POLL_INTERVAL_SEC = 1.0
BOARD_OPEN_PULL_COOLDOWN_MS = 5_000
MAX_ERROR_CHARS = 300
RETRY_BACKOFF_BASE_MS = 10_000
RETRY_BACKOFF_MAX_MS = 60_000

# Single switch controlling whether background polling and pending pushes pause
# after Jira rejects credentials (HTTP 401). Flipping this single boolean switches
# between stopping automatic retries (True) and continuing scheduled retries (False).
PAUSE_SYNC_ON_TOKEN_REJECTED: bool = True

CANONICAL_LENS_STATUSES: tuple[str, ...] = (
    "backlog",
    "todo",
    "in_progress",
    "in_review",
    "blocked",
    "done",
    "cancelled",
)
# Deterministic priority when multiple Lens statuses map to the same Jira status id on pull.
_PULL_STATUS_PRIORITY: tuple[str, ...] = (
    "todo",
    "in_progress",
    "in_review",
    "done",
    "backlog",
    "blocked",
    "cancelled",
)
_AUTO_NO_COARSECATEGORY_FALLBACK = frozenset({"blocked", "cancelled"})
_CATEGORY_ORDER: dict[str, int] = {"new": 0, "indeterminate": 1, "done": 2}
_LENS_STATUS_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")

_SECRETS_FILENAME = "jira-secrets.json"
_CONNECTION_SECRET_PREFIX = "connection:"
_CONNECTION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
_MIGRATION_LOCK = threading.RLock()
_CONFIG_LOCK = threading.RLock()
_SECRETS_LOCK = threading.RLock()
_POLL_STATE_LOCK = threading.RLock()
_LAST_POLL_BY_PROJECT: dict[str, int] = {}
_RETRY_STATE_LOCK = threading.RLock()
_RETRY_BACKOFF_BY_ITEM: dict[str, tuple[int, int]] = {}
_PROJECT_LOCKS_GUARD = threading.Lock()
_PROJECT_LOCKS: dict[str, threading.RLock] = {}


def normalize_connection_id(connection_id: Any) -> str:
    if connection_id is None:
        return ""
    return str(connection_id).strip()


def _default_label_for_site(norm_url: str) -> str:
    try:
        parsed = urllib.parse.urlsplit(norm_url)
        host = (parsed.hostname or "").strip()
        if not host:
            return norm_url
        port = parsed.port
        if port is not None:
            scheme = parsed.scheme.lower()
            default_port = 443 if scheme == "https" else (80 if scheme == "http" else None)
            if port != default_port:
                return f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
        return host
    except ValueError:
        return norm_url


def _project_lock(project_id: str) -> threading.RLock:
    key = normalize_project_id(project_id)
    with _PROJECT_LOCKS_GUARD:
        lock = _PROJECT_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _PROJECT_LOCKS[key] = lock
        return lock

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_LABEL_SAFE_RE = re.compile(r"[^A-Za-z0-9._:@/-]+")
_BASIC_AUTH_RE = re.compile(r"Basic\s+[A-Za-z0-9+/=]+", re.IGNORECASE)
_BEARER_AUTH_RE = re.compile(r"Bearer\s+\S+", re.IGNORECASE)

_BOARD_PRIORITY_TO_JIRA: dict[str, str] = {
    "urgent": "Highest",
    "critical": "Highest",
    "high": "High",
    "medium": "Medium",
    "low": "Low",
    "none": "Lowest",
}

_STATUS_TO_JIRA_NAMES: dict[str, tuple[str, ...]] = {
    "backlog": ("backlog", "to do", "todo", "open", "new"),
    "todo": ("to do", "todo", "selected for development", "open", "backlog", "new"),
    "in_progress": ("in progress", "doing", "active", "in development", "working"),
    "in_review": ("in review", "code review", "peer review", "review", "qa", "testing", "ready for review"),
    "blocked": ("blocked", "on hold", "waiting", "impeded"),
    "done": ("done", "closed", "resolved", "complete", "completed", "shipped"),
    "cancelled": ("cancelled", "canceled", "won't do", "wont do", "declined", "rejected", "dropped"),
}

_OUTBOUND_TRIGGER_EVENTS = frozenset({
    "item.created",
    "item.updated",
    "item.status_changed",
    "item.priority_changed",
    "item.assigned",
    "item.reassigned",
    "item.started",
    "item.paused",
    "item.closed",
    "item.planning_moved",
})


class JiraSyncError(RuntimeError):
    """Sanitized Jira sync or HTTP error (guaranteed never to contain credentials)."""

    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


def _now_ms() -> int:
    return int(time.time() * 1000)


def normalize_project_id(project_id: Any) -> str:
    if project_id is None:
        return ""
    return str(project_id).strip()


def sanitize_error(raw: Any, *, secrets: tuple[str, ...] = ()) -> str:
    text = str(raw or "").replace("\r", " ").replace("\n", " ")
    for secret in secrets:
        if secret and len(secret) >= 4:
            text = text.replace(secret, "[redacted]")
            b64 = base64.b64encode(secret.encode("utf-8", errors="ignore")).decode("ascii")
            if b64:
                text = text.replace(b64, "[redacted]")
    text = _BASIC_AUTH_RE.sub("Basic [redacted]", text)
    text = _BEARER_AUTH_RE.sub("Bearer [redacted]", text)
    text = "".join(ch if ord(ch) >= 32 and ord(ch) != 127 else " " for ch in text)
    text = " ".join(text.split()).strip()
    if len(text) > MAX_ERROR_CHARS:
        text = text[: MAX_ERROR_CHARS - 3] + "..."
    return text or "Jira request failed"


def normalize_site_url(raw_url: str) -> str:
    """Validate and normalize a Jira Cloud base URL.

    Allows ``https://<host>[:port]`` (auto-prepending ``https://`` when no scheme
    is supplied), and allows ``http://127.0.0.1[:port]`` / ``http://localhost[:port]``
    strictly for local mock testing. Refuses non-loopback ``http://``, embedded
    userinfo, control characters, query strings, and fragments.
    """
    raw = str(raw_url or "").strip()
    if not raw:
        raise JiraSyncError("Jira site URL is required")
    if any(ord(ch) < 32 or ord(ch) == 127 or ch.isspace() for ch in raw):
        raise JiraSyncError("Jira site URL contains invalid characters")
    if "://" not in raw:
        raw = f"https://{raw}"
    parsed = urllib.parse.urlsplit(raw)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if not host:
        raise JiraSyncError("Jira site URL must include a valid hostname")
    if parsed.username is not None or parsed.password is not None:
        raise JiraSyncError("Jira site URL must not contain embedded credentials")
    if parsed.query or parsed.fragment:
        raise JiraSyncError("Jira site URL must not include a query string or fragment")
    if scheme == "https":
        pass
    elif scheme == "http" and host in _LOOPBACK_HOSTS:
        pass
    else:
        raise JiraSyncError("Jira site URL must use https://")
    try:
        port = parsed.port
    except ValueError:
        raise JiraSyncError("Jira site URL has an invalid port") from None
    if port is not None and not (1 <= port <= 65535):
        raise JiraSyncError("Jira site URL has an invalid port")
    path = (parsed.path or "").rstrip("/")
    netloc = f"[{host}]" if ":" in host else host
    if port is not None:
        default_port = 443 if scheme == "https" else 80
        if port != default_port:
            netloc = f"{netloc}:{port}"
    return f"{scheme}://{netloc}{path}"


def _secrets_file_path() -> Path:
    from lens.stores import scaffold_cache as sc

    return Path(sc.UI_CACHE_DB_PATH).expanduser().parent / _SECRETS_FILENAME


def _read_secrets_map() -> dict[str, str]:
    path = _secrets_file_path()
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(path), flags)
    except FileNotFoundError:
        return {}
    except OSError as exc:
        raise JiraSyncError(f"Could not read Jira secret store: {exc.strerror or exc}") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise JiraSyncError("Jira secret store is not a regular file")
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            data = json.loads(fh.read() or "{}")
    except JiraSyncError:
        raise
    except Exception:
        return {}
    if not isinstance(data, dict):
        return {}
    return {str(k): str(v) for k, v in data.items() if isinstance(v, str) and v}


def _write_secrets_map(secrets_map: dict[str, str]) -> None:
    path = _secrets_file_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise JiraSyncError("Refusing to write Jira secrets through a symlink")
    payload = json.dumps(secrets_map, separators=(",", ":"), sort_keys=True).encode("utf-8")
    tmp_path = path.parent / f".{_SECRETS_FILENAME}.{os.getpid()}.{time.time_ns()}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(tmp_path), flags, 0o600)
    try:
        try:
            private_file_mode(fd)
        except OSError:
            pass
        os.write(fd, payload)
        os.fsync(fd)
    except BaseException:
        os.close(fd)
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    else:
        os.close(fd)
    os.replace(str(tmp_path), str(path))
    try:
        os.chmod(str(path), 0o600)
    except OSError:
        pass


def _connection_secret_key(connection_id: str) -> str:
    cid = normalize_connection_id(connection_id)
    if not cid:
        raise JiraSyncError("Jira connection id is required")
    return f"{_CONNECTION_SECRET_PREFIX}{cid}"


def save_connection_token(connection_id: str, token: str) -> None:
    key = _connection_secret_key(connection_id)
    clean_tok = str(token or "").strip()
    if not clean_tok:
        raise JiraSyncError("Jira API token is required")
    with _SECRETS_LOCK:
        data = _read_secrets_map()
        data[key] = clean_tok
        _write_secrets_map(data)


def load_connection_token(connection_id: str) -> str | None:
    cid = normalize_connection_id(connection_id)
    if not cid:
        return None
    key = f"{_CONNECTION_SECRET_PREFIX}{cid}"
    with _SECRETS_LOCK:
        try:
            data = _read_secrets_map()
        except JiraSyncError:
            return None
        tok = data.get(key)
        return tok if isinstance(tok, str) and tok.strip() else None


def has_connection_token(connection_id: str) -> bool:
    return load_connection_token(connection_id) is not None


def delete_connection_token(connection_id: str) -> None:
    cid = normalize_connection_id(connection_id)
    if not cid:
        return
    key = f"{_CONNECTION_SECRET_PREFIX}{cid}"
    with _SECRETS_LOCK:
        try:
            data = _read_secrets_map()
        except JiraSyncError:
            data = {}
        if key in data:
            del data[key]
            if data:
                _write_secrets_map(data)
            else:
                path = _secrets_file_path()
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass


def _lookup_connection_id_for_project_ro(project_id: str) -> str | None:
    pid = normalize_project_id(project_id)
    try:
        conn = board_store._connect_ui_cache_db()
    except Exception:  # noqa: BLE001
        return None
    try:
        if not _table_exists(conn, "jira_project_links"):
            return None
        row = conn.execute(
            "SELECT connection_id FROM jira_project_links WHERE project_id = ?",
            (pid,),
        ).fetchone()
        if row and row[0]:
            return str(row[0]).strip()
        return None
    except Exception:  # noqa: BLE001
        return None
    finally:
        conn.close()


def save_jira_token(project_id: str, token: str) -> None:
    clean_pid = normalize_project_id(project_id)
    clean_tok = str(token or "").strip()
    if not clean_tok:
        raise JiraSyncError("Jira API token is required")
    with _SECRETS_LOCK:
        data = _read_secrets_map()
        if clean_pid.startswith("jira_") and _CONNECTION_ID_RE.fullmatch(clean_pid):
            data[f"{_CONNECTION_SECRET_PREFIX}{clean_pid}"] = clean_tok
        else:
            data[clean_pid] = clean_tok
        _write_secrets_map(data)


def load_jira_token(project_id: str) -> str | None:
    clean_pid = normalize_project_id(project_id)
    if clean_pid.startswith("jira_"):
        tok = load_connection_token(clean_pid)
        if tok is not None:
            return tok
    cid = _lookup_connection_id_for_project_ro(clean_pid)
    if cid:
        tok = load_connection_token(cid)
        if tok is not None:
            return tok
    with _SECRETS_LOCK:
        try:
            data = _read_secrets_map()
        except JiraSyncError:
            return None
        tok = data.get(clean_pid)
        return tok if isinstance(tok, str) and tok.strip() else None


def has_jira_token(project_id: str) -> bool:
    return load_jira_token(project_id) is not None


def delete_jira_token(project_id: str) -> None:
    clean_pid = normalize_project_id(project_id)
    keys_to_remove = {clean_pid}
    if clean_pid.startswith("jira_"):
        keys_to_remove.add(f"{_CONNECTION_SECRET_PREFIX}{clean_pid}")
    with _SECRETS_LOCK:
        try:
            data = _read_secrets_map()
        except JiraSyncError:
            data = {}
        changed = False
        for k in keys_to_remove:
            if k in data:
                del data[k]
                changed = True
        if changed:
            if data:
                _write_secrets_map(data)
            else:
                path = _secrets_file_path()
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass


def board_priority_to_jira(priority: str) -> str:
    return _BOARD_PRIORITY_TO_JIRA.get(str(priority or "").strip().lower(), "Medium")


def sanitize_jira_label(label: str) -> str:
    s = _LABEL_SAFE_RE.sub("-", str(label or "").strip()).strip("-")
    return s[:200]


_OPERATOR_PERSON_IDS = frozenset({"you", "me", "operator"})
_PERSON_ID_RE = re.compile(r"^p_[A-Za-z0-9][A-Za-z0-9_-]{0,61}$")


def is_person_owner_id(owner: str | None) -> bool:
    clean = str(owner or "").strip()
    if not clean:
        return False
    if clean.lower() in _OPERATOR_PERSON_IDS:
        return True
    return bool(_PERSON_ID_RE.fullmatch(clean))


def canonicalize_owner_id(owner: str | None) -> str:
    clean = str(owner or "").strip()
    if not clean or clean.lower() == "unassigned":
        return ""
    if clean.lower() in _OPERATOR_PERSON_IDS:
        return "you"
    return clean


def build_jira_labels(
    labels: list[str] | None,
    owner: str | None,
    *,
    owner_is_person: bool = False,
) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in labels or []:
        clean = sanitize_jira_label(str(raw))
        if clean and clean.lower() not in seen:
            seen.add(clean.lower())
            out.append(clean)
    if not owner_is_person:
        clean_owner = sanitize_jira_label(str(owner or ""))
        if clean_owner and clean_owner.lower() != "unassigned" and not is_person_owner_id(clean_owner):
            tag = f"agent:{clean_owner}"
            if tag.lower() not in seen:
                seen.add(tag.lower())
                out.append(tag)
    return out


def parse_status_mapping(raw: Any) -> dict[str, str]:
    """Normalize a Lens-status -> Jira-status-id mapping dict, dropping empty/auto entries."""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw or "{}")
        except ValueError:
            return {}
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for k, v in raw.items():
        lens_key = str(k or "").strip().lower()
        jira_id = str(v or "").strip() if v is not None else ""
        if lens_key and jira_id and _LENS_STATUS_KEY_RE.fullmatch(lens_key):
            out[lens_key] = jira_id
    return out


def parse_cached_statuses(raw: Any) -> list[dict[str, str]]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw or "[]")
        except ValueError:
            return []
    if not isinstance(raw, list):
        return []
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        sid = str(entry.get("id") or "").strip()
        if not sid or sid in seen:
            continue
        seen.add(sid)
        name = str(entry.get("name") or sid).strip()
        cat = str(entry.get("category") or "indeterminate").strip().lower()
        if cat not in _CATEGORY_ORDER:
            cat = "indeterminate"
        out.append({"id": sid, "name": name, "category": cat})
    return out


def compute_status_mapping_errors(
    status_mapping: dict[str, str],
    cached_statuses: list[dict[str, str]],
) -> list[dict[str, str]]:
    """Report mapped Jira status ids that disappeared from the Jira project's workflow."""
    if not status_mapping or not cached_statuses:
        return []
    valid_ids = {s["id"] for s in cached_statuses if s.get("id")}
    if not valid_ids:
        return []
    priority = {st: idx for idx, st in enumerate(CANONICAL_LENS_STATUSES)}
    errors: list[dict[str, str]] = []
    for lens_status in sorted(status_mapping.keys(), key=lambda k: (priority.get(k, 999), k)):
        jira_id = status_mapping[lens_status]
        if jira_id and jira_id not in valid_ids:
            errors.append({"lensStatus": lens_status, "jiraStatusId": jira_id})
    return errors


def jira_status_to_board_status(
    status_name: str,
    status_category_key: str = "",
    *,
    status_id: str = "",
    status_mapping: dict[str, str] | None = None,
) -> str | None:
    """Map a Jira workflow status (id + name + statusCategory.key) to a Lens board column id.

    When ``status_mapping`` is provided, resolves ``status_id`` via the inverse of
    ``status_mapping`` first (using canonical priority order for many-to-one maps),
    falling back to name/category heuristics for unmapped Jira statuses.
    """
    clean_id = str(status_id or "").strip()
    if clean_id and status_mapping:
        matches = [lens_st for lens_st, mapped_id in status_mapping.items() if mapped_id == clean_id]
        if matches:
            priority = {st: idx for idx, st in enumerate(_PULL_STATUS_PRIORITY)}
            matches.sort(key=lambda st: (priority.get(st, 999), st))
            return matches[0]

    name = " ".join(str(status_name or "").strip().lower().split())
    cat = str(status_category_key or "").strip().lower()
    if name:
        if any(tok in name for tok in ("cancel", "won't do", "wont do", "declin", "drop", "reject")):
            return "cancelled"
        if any(tok in name for tok in ("review", "qa", "verify", "verification", "testing")):
            return "in_review"
        if any(tok in name for tok in ("block", "on hold", "impeded")):
            return "blocked"
        if any(tok in name for tok in ("done", "closed", "resolv", "complet", "ship")):
            return "done"
        if any(tok in name for tok in ("progress", "doing", "active", "in dev", "working")):
            return "in_progress"
        if "backlog" in name:
            return "backlog"
        if any(tok in name for tok in ("to do", "todo", "open", "new", "selected")):
            return "todo"
    if cat == "done":
        return "done"
    if cat == "indeterminate":
        return "in_progress"
    if cat == "new":
        return "todo"
    return None


def pick_jira_transition(
    board_status: str,
    transitions: list[dict[str, Any]],
    *,
    status_mapping: dict[str, str] | None = None,
) -> dict[str, Any] | None:
    """Choose the best Jira transition for a target Lens board status.

    If ``status_mapping`` explicitly maps ``board_status`` to a Jira status id,
    matches strictly by ``transition.to.id`` (no fallback to an unrelated status).
    Under auto (unmapped), ``blocked`` and ``cancelled`` do not fall back to a
    coarse ``statusCategory`` when Jira has no matching status.
    """
    target = str(board_status or "").strip().lower()
    preferred = _STATUS_TO_JIRA_NAMES.get(target, (target,))
    normalized: list[tuple[dict[str, Any], str, str, str, str]] = []
    for tr in transitions or []:
        if not isinstance(tr, dict):
            continue
        tid = str(tr.get("id") or "").strip()
        if not tid:
            continue
        tr_name = " ".join(str(tr.get("name") or "").strip().lower().split())
        to_obj = tr.get("to") if isinstance(tr.get("to"), dict) else {}
        to_id = str(to_obj.get("id") or "").strip()
        to_name = " ".join(str(to_obj.get("name") or "").strip().lower().split())
        cat_obj = to_obj.get("statusCategory") if isinstance(to_obj.get("statusCategory"), dict) else {}
        cat_key = str(cat_obj.get("key") or "").strip().lower()
        normalized.append((tr, to_id, to_name, tr_name, cat_key))

    mapped_id = (status_mapping or {}).get(target, "").strip()
    if mapped_id:
        for tr, to_id, _to_name, _tr_name, _cat in normalized:
            if to_id == mapped_id:
                return tr
        return None

    # 1. Exact target status name or transition name match in priority order.
    for want in preferred:
        for tr, _to_id, to_name, tr_name, _cat in normalized:
            if to_name == want or tr_name == want:
                return tr
    # 2. Substring match on target status name.
    for want in preferred:
        for tr, _to_id, to_name, tr_name, _cat in normalized:
            if want in to_name or want in tr_name:
                return tr
    # 3. Reverse-mapping match via jira_status_to_board_status.
    for tr, _to_id, to_name, _tr_name, cat_key in normalized:
        mapped = jira_status_to_board_status(to_name, cat_key)
        if mapped == target:
            return tr
    # 4. Coarse statusCategory fallback (omitted for blocked/cancelled under auto).
    if target in _AUTO_NO_COARSECATEGORY_FALLBACK:
        return None
    desired_cat = {
        "backlog": "new",
        "todo": "new",
        "in_progress": "indeterminate",
        "in_review": "indeterminate",
        "done": "done",
    }.get(target)
    if desired_cat:
        for tr, _to_id, _to_name, _tr_name, cat_key in normalized:
            if cat_key == desired_cat:
                return tr
    return None


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        raise JiraSyncError(f"Jira server returned unexpected HTTP redirect ({code})", status_code=code)


class JiraClient:
    """Minimal, hardened Jira Cloud REST API revision 3 client using Python stdlib only."""

    def __init__(
        self,
        site_url: str,
        email: str,
        token: str,
        *,
        timeout_sec: float = DEFAULT_HTTP_TIMEOUT_SEC,
    ) -> None:
        self.site_url = normalize_site_url(site_url)
        self.email = str(email or "").strip()
        if not self.email or any(ord(ch) < 32 or ord(ch) == 127 for ch in self.email):
            raise JiraSyncError("Jira email is required")
        self._token = str(token or "").strip()
        if not self._token:
            raise JiraSyncError("Jira API token is required")
        self._timeout_sec = max(1.0, float(timeout_sec))
        self._opener = urllib.request.build_opener(_NoRedirectHandler())
        creds = base64.b64encode(f"{self.email}:{self._token}".encode("utf-8")).decode("ascii")
        self._auth_header = f"Basic {creds}"

    def _sanitize(self, raw: Any) -> str:
        return sanitize_error(raw, secrets=(self._token, self._auth_header))

    def _request(
        self,
        method: str,
        path: str,
        *,
        body: dict[str, Any] | None = None,
    ) -> Any:
        url = f"{self.site_url}{path}"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
        headers = {
            "Authorization": self._auth_header,
            "Accept": "application/json",
            "User-Agent": "egregore-lens-jira-sync/1",
        }
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
        try:
            with self._opener.open(req, timeout=self._timeout_sec) as resp:
                raw_bytes = resp.read(MAX_HTTP_RESPONSE_BYTES + 1)
                if len(raw_bytes) > MAX_HTTP_RESPONSE_BYTES:
                    raise JiraSyncError("Jira response exceeded size limit", status_code=getattr(resp, "status", None))
                if not raw_bytes:
                    return {}
                try:
                    return json.loads(raw_bytes.decode("utf-8", errors="replace"))
                except ValueError as exc:
                    raise JiraSyncError("Jira returned non-JSON response", status_code=getattr(resp, "status", None)) from exc
        except JiraSyncError:
            raise
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                err_bytes = exc.read(4096)
                err_obj = json.loads(err_bytes.decode("utf-8", errors="replace"))
                if isinstance(err_obj, dict):
                    msgs = list(err_obj.get("errorMessages") or [])
                    errs = err_obj.get("errors")
                    if isinstance(errs, dict):
                        msgs.extend(f"{k}: {v}" for k, v in errs.items())
                    if msgs:
                        detail = "; ".join(str(m) for m in msgs)
            except Exception:
                detail = str(exc.reason or "")
            if exc.code == 401:
                msg = "Jira authentication failed (HTTP 401): check email and API token"
            elif exc.code == 403:
                msg = f"Jira permission denied (HTTP 403){': ' + detail if detail else ''}"
            else:
                msg = f"Jira API error (HTTP {exc.code}){': ' + detail if detail else ''}"
            raise JiraSyncError(self._sanitize(msg), status_code=exc.code) from None
        except urllib.error.URLError as exc:
            raise JiraSyncError(self._sanitize(f"Jira connection failed: {exc.reason}")) from None
        except TimeoutError:
            raise JiraSyncError("Jira request timed out") from None
        except Exception as exc:  # noqa: BLE001
            raise JiraSyncError(self._sanitize(f"Jira request failed: {exc}")) from None

    def get_myself(self) -> dict[str, Any]:
        res = self._request("GET", "/rest/api/3/myself")
        if not isinstance(res, dict) or not (res.get("accountId") or res.get("displayName") or res.get("emailAddress")):
            raise JiraSyncError("Unexpected response from Jira /myself")
        return res

    def list_projects(self) -> list[dict[str, str]]:
        try:
            res = self._request("GET", "/rest/api/3/project/search?maxResults=100")
            raw_list = res.get("values") if isinstance(res, dict) else res
        except JiraSyncError as exc:
            if exc.status_code in (404, 405):
                raw_list = self._request("GET", "/rest/api/3/project")
            else:
                raise
        out: list[dict[str, str]] = []
        if isinstance(raw_list, list):
            for entry in raw_list:
                if not isinstance(entry, dict):
                    continue
                key = str(entry.get("key") or "").strip()
                name = str(entry.get("name") or key).strip()
                if key:
                    out.append({"key": key, "name": name})
        out.sort(key=lambda p: (p["key"].upper(), p["name"].lower()))
        return out

    def list_project_statuses(self, project_key: str) -> list[dict[str, str]]:
        """Fetch deduplicated workflow statuses for a Jira project via REST revision 3."""
        clean_key = str(project_key or "").strip().upper()
        if not clean_key:
            raise JiraSyncError("Select a Jira project before listing statuses")
        quoted = urllib.parse.quote(clean_key, safe="")
        res = self._request("GET", f"/rest/api/3/project/{quoted}/statuses")
        by_id: dict[str, dict[str, str]] = {}

        def _collect(status_obj: Any) -> None:
            if not isinstance(status_obj, dict):
                return
            sid = str(status_obj.get("id") or "").strip()
            name = str(status_obj.get("name") or sid).strip()
            if not sid:
                return
            cat_obj = status_obj.get("statusCategory")
            cat_key = (
                str(cat_obj.get("key") or "").strip().lower()
                if isinstance(cat_obj, dict)
                else str(status_obj.get("category") or "").strip().lower()
            )
            if cat_key not in _CATEGORY_ORDER:
                cat_key = "indeterminate"
            if sid not in by_id:
                by_id[sid] = {"id": sid, "name": name, "category": cat_key}

        if isinstance(res, list):
            for entry in res:
                if not isinstance(entry, dict):
                    continue
                nested = entry.get("statuses")
                if isinstance(nested, list):
                    for st in nested:
                        _collect(st)
                else:
                    _collect(entry)
        elif isinstance(res, dict) and isinstance(res.get("statuses"), list):
            for st in res["statuses"]:
                _collect(st)

        out = list(by_id.values())
        out.sort(key=lambda s: (_CATEGORY_ORDER.get(s["category"], 1), s["name"].lower(), s["id"]))
        return out

    def search_assignable_users(
        self,
        project_key: str,
        *,
        query: str = "",
        max_results: int = 50,
    ) -> list[dict[str, str]]:
        """List assignable Jira Cloud users for a project (no email addresses read or returned)."""
        clean_key = str(project_key or "").strip().upper()
        if not clean_key:
            raise JiraSyncError("Select a Jira project before listing users")
        params: dict[str, Any] = {
            "project": clean_key,
            "maxResults": max(1, min(100, int(max_results or 50))),
        }
        clean_q = str(query or "").strip()
        if clean_q:
            params["query"] = clean_q[:120]
        qs = urllib.parse.urlencode(params)
        res = self._request("GET", f"/rest/api/3/user/assignable/search?{qs}")
        raw_list = res if isinstance(res, list) else (res.get("values") if isinstance(res, dict) else [])
        out: list[dict[str, str]] = []
        seen: set[str] = set()
        if isinstance(raw_list, list):
            for entry in raw_list:
                norm = normalize_jira_assignable_user(entry)
                if norm is None or norm["accountId"] in seen:
                    continue
                seen.add(norm["accountId"])
                out.append(norm)
        out.sort(key=lambda u: (u["displayName"].lower(), u["accountId"]))
        return out

    def create_issue(
        self,
        *,
        project_key: str,
        summary: str,
        description_text: str,
        priority_name: str,
        labels: list[str],
        issue_type: str = "Task",
        assignee_account_id: str | None = None,
    ) -> dict[str, Any]:
        fields: dict[str, Any] = {
            "project": {"key": project_key},
            "issuetype": {"name": issue_type},
            "summary": (str(summary or "").strip() or "Untitled ticket")[:255],
            "description": text_to_adf(description_text),
            "priority": {"name": priority_name},
            "labels": list(labels),
        }
        clean_assignee = str(assignee_account_id or "").strip()
        if clean_assignee:
            fields["assignee"] = {"accountId": clean_assignee}
        try:
            res = self._request("POST", "/rest/api/3/issue", body={"fields": fields})
        except JiraSyncError as exc:
            # Some team-managed Jira Cloud projects omit priority from the Create screen.
            if exc.status_code == 400 and "priority" in str(exc).lower():
                fields.pop("priority", None)
                res = self._request("POST", "/rest/api/3/issue", body={"fields": fields})
            else:
                raise
        if not isinstance(res, dict) or not str(res.get("key") or "").strip():
            raise JiraSyncError("Jira issue creation did not return an issue key")
        return res

    def get_project(self, project_key: str) -> dict[str, Any]:
        quoted = urllib.parse.quote(str(project_key or "").strip(), safe="")
        res = self._request("GET", f"/rest/api/3/project/{quoted}")
        return res if isinstance(res, dict) else {}

    def update_issue(
        self,
        issue_key: str,
        *,
        summary: str,
        description_text: str,
        priority_name: str,
        labels: list[str],
        include_description: bool = True,
        include_assignee: bool = False,
        assignee_account_id: str | None = None,
    ) -> None:
        fields: dict[str, Any] = {
            "summary": (str(summary or "").strip() or "Untitled ticket")[:255],
            "priority": {"name": priority_name},
            "labels": list(labels),
        }
        if include_description:
            fields["description"] = text_to_adf(description_text)
        if include_assignee:
            clean_assignee = str(assignee_account_id or "").strip()
            fields["assignee"] = {"accountId": clean_assignee} if clean_assignee else None
        quoted = urllib.parse.quote(issue_key, safe="")
        try:
            self._request("PUT", f"/rest/api/3/issue/{quoted}", body={"fields": fields})
        except JiraSyncError as exc:
            if exc.status_code == 400 and "priority" in str(exc).lower():
                fields.pop("priority", None)
                self._request("PUT", f"/rest/api/3/issue/{quoted}", body={"fields": fields})
            else:
                raise

    def get_issue(self, issue_key: str) -> dict[str, Any]:
        quoted = urllib.parse.quote(issue_key, safe="")
        fields = "summary,description,status,priority,updated,created,labels,creator,reporter,assignee"
        res = self._request("GET", f"/rest/api/3/issue/{quoted}?fields={fields}")
        return res if isinstance(res, dict) else {}

    def get_transitions(self, issue_key: str) -> list[dict[str, Any]]:
        quoted = urllib.parse.quote(issue_key, safe="")
        res = self._request("GET", f"/rest/api/3/issue/{quoted}/transitions")
        raw = res.get("transitions") if isinstance(res, dict) else []
        return [t for t in raw if isinstance(t, dict)] if isinstance(raw, list) else []

    def transition_issue(self, issue_key: str, transition_id: str) -> None:
        quoted = urllib.parse.quote(issue_key, safe="")
        self._request(
            "POST",
            f"/rest/api/3/issue/{quoted}/transitions",
            body={"transition": {"id": str(transition_id)}},
        )

    def upsert_remote_link(
        self,
        issue_key: str,
        *,
        global_id: str,
        url: str,
        title: str,
        summary: str = "",
    ) -> dict[str, Any]:
        quoted = urllib.parse.quote(issue_key, safe="")
        obj: dict[str, Any] = {"url": url, "title": title[:255]}
        if summary:
            obj["summary"] = summary[:255]
        body = {
            "globalId": global_id,
            "application": {"type": "com.egregore.lens", "name": "Egregore Lens"},
            "object": obj,
        }
        try:
            res = self._request("POST", f"/rest/api/3/issue/{quoted}/remotelink", body=body)
            return res if isinstance(res, dict) else {}
        except JiraSyncError as exc:
            # If a Jira tenant rejects custom lens:// schemes on remotelink, fall back to an https:// URL
            # while keeping the lens:// URI in object.summary.
            if exc.status_code == 400 and url.startswith("lens://"):
                fallback_url = f"https://lens.egregore.local/{url[len('lens://'):]}"
                fallback_body = {
                    "globalId": global_id,
                    "application": {"type": "com.egregore.lens", "name": "Egregore Lens"},
                    "object": {"url": fallback_url, "title": title[:255], "summary": url[:255]},
                }
                res = self._request("POST", f"/rest/api/3/issue/{quoted}/remotelink", body=fallback_body)
                return res if isinstance(res, dict) else {}
            raise

    def search_project_issues(
        self,
        project_key: str,
        *,
        issue_keys: list[str] | None = None,
        max_pages: int = 5,
    ) -> tuple[list[dict[str, Any]], bool]:
        safe_pk = re.sub(r"[^A-Za-z0-9_]", "", str(project_key or "").strip())
        if safe_pk:
            # Query by project (not `key IN (...)`) so deleting a single issue in Jira
            # never causes Jira Cloud JQL to return HTTP 400 for the whole project poll.
            jql = f"project = {safe_pk} ORDER BY updated DESC"
        elif issue_keys:
            clean_keys = [k for k in issue_keys if re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*-[0-9]+", k)]
            if not clean_keys:
                return [], False
            jql = f"key IN ({', '.join(clean_keys)}) ORDER BY updated DESC"
        else:
            return [], False
        fields = [
            "summary",
            "description",
            "status",
            "priority",
            "updated",
            "created",
            "labels",
            "creator",
            "reporter",
            "assignee",
        ]
        all_issues: list[dict[str, Any]] = []
        next_page_token: str | None = None
        use_legacy = False
        start_at = 0
        truncated = False

        for _page in range(max(1, max_pages)):
            if not use_legacy:
                body: dict[str, Any] = {"jql": jql, "fields": fields, "maxResults": 100}
                if next_page_token:
                    body["nextPageToken"] = next_page_token
                try:
                    res = self._request("POST", "/rest/api/3/search/jql", body=body)
                except JiraSyncError as exc:
                    if exc.status_code in (404, 405) and not all_issues:
                        use_legacy = True
                    else:
                        raise
            if use_legacy:
                qs = urllib.parse.urlencode(
                    {
                        "jql": jql,
                        "fields": ",".join(fields),
                        "maxResults": 100,
                        "startAt": start_at,
                    }
                )
                res = self._request("GET", f"/rest/api/3/search?{qs}")
            page_issues = res.get("issues") if isinstance(res, dict) else []
            if isinstance(page_issues, list):
                all_issues.extend(it for it in page_issues if isinstance(it, dict))
            if not use_legacy:
                token = res.get("nextPageToken") if isinstance(res, dict) else None
                is_last = res.get("isLast") if isinstance(res, dict) else None
                if isinstance(token, str) and token.strip() and is_last is not True:
                    next_page_token = token.strip()
                    continue
                return all_issues, False
            total = res.get("total") if isinstance(res, dict) else None
            if isinstance(total, int) and len(all_issues) < total and page_issues:
                start_at += len(page_issues)
                continue
            return all_issues, False

        truncated = True
        return all_issues, truncated

    def search_issues(self, project_key: str, *, issue_keys: list[str] | None = None) -> list[dict[str, Any]]:
        issues, _truncated = self.search_project_issues(project_key, issue_keys=issue_keys)
        return issues


def _issue_browse_url(site_url: str, issue_key: str) -> str:
    return f"{site_url.rstrip('/')}/browse/{issue_key}"


def _lens_ticket_url(project_id: str, ref_or_id: str) -> str:
    public_base = (os.environ.get("LENS_JIRA_PUBLIC_BASE_URL") or "").strip().rstrip("/")
    clean_ref = urllib.parse.quote(str(ref_or_id or "").strip(), safe="-_")
    clean_pid = urllib.parse.quote(str(project_id or "").strip(), safe="-_")
    if public_base:
        if clean_pid:
            return f"{public_base}/project/{clean_pid}/ticket/{clean_ref}"
        return f"{public_base}/ticket/{clean_ref}"
    if clean_pid:
        return f"lens://project/{clean_pid}/ticket/{clean_ref}"
    return f"lens://board/ticket/{clean_ref}"


def _compute_payload_hash(
    item: dict[str, Any],
    *,
    owner_is_person: bool = False,
    jira_assignee_account_id: str = "",
) -> str:
    canon = {
        "title": str(item.get("title") or "").strip(),
        "description": str(item.get("description") or "").strip(),
        "status": str(item.get("status") or "").strip().lower(),
        "priority": str(item.get("priority") or "medium").strip().lower(),
        "owner": str(item.get("owner") or "").strip(),
        "jiraAssignee": str(jira_assignee_account_id or "").strip(),
        "labels": sorted(build_jira_labels(item.get("labels"), item.get("owner"), owner_is_person=owner_is_person)),
    }
    raw = json.dumps(canon, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _table_exists(conn: Any, name: str) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            (name,),
        ).fetchone()
        is not None
    )


def _ensure_legacy_migrated_conn(conn: Any) -> None:
    """Losslessly migrate legacy per-project ``jira_connections`` rows and
    ``jira-secrets.json[<project_id>]`` entries into board-level ``jira_configs``
    + per-project ``jira_project_links`` + ``connection:<cid>`` secrets.

    Idempotent: runs at most once per database that contains legacy rows, and
    never re-imports after all connections are intentionally disconnected.
    """
    if not _table_exists(conn, "jira_connections") or not _table_exists(conn, "jira_configs"):
        return
    if _table_exists(conn, "board_meta"):
        flag = conn.execute(
            "SELECT value FROM board_meta WHERE key = 'jira_v3_legacy_migrated'"
        ).fetchone()
        if flag and str(flag[0]) == "1":
            return
    # Fast read-only check when no legacy rows exist.
    cnt_row = conn.execute("SELECT COUNT(*) FROM jira_connections").fetchone()
    if not cnt_row or int(cnt_row[0] or 0) == 0:
        return

    with _MIGRATION_LOCK:
        if _table_exists(conn, "board_meta"):
            flag = conn.execute(
                "SELECT value FROM board_meta WHERE key = 'jira_v3_legacy_migrated'"
            ).fetchone()
            if flag and str(flag[0]) == "1":
                return
        legacy_rows = conn.execute(
            """
            SELECT project_id, site_url, email, account_name, project_key, project_name,
                   polling, last_sync_at_ms, last_error, updated_at_ms,
                   status_mapping_json, cached_statuses_json, auth_state, auth_error,
                   last_pushed_count, last_pulled_count, total_pushed_count, total_pulled_count
            FROM jira_connections
            ORDER BY updated_at_ms DESC, project_id ASC
            """
        ).fetchall()
        if not legacy_rows:
            return

        # Group legacy rows by (normalized site_url, lowercased email) so multiple projects
        # sharing one Jira site + account fold into a single board-level jira_configs entry.
        groups: dict[tuple[str, str], list[tuple[Any, ...]]] = {}
        group_order: list[tuple[str, str]] = []
        for r in legacy_rows:
            raw_site = str(r[1] or "").strip()
            try:
                norm_site = normalize_site_url(raw_site)
            except JiraSyncError:
                norm_site = raw_site.rstrip("/")
            clean_email = str(r[2] or "").strip()
            gkey = (norm_site, clean_email.lower())
            if gkey not in groups:
                groups[gkey] = []
                group_order.append(gkey)
            groups[gkey].append(r)

        # Stage token migrations into jira-secrets.json BEFORE committing SQLite, keeping legacy
        # keys intact until SQLite commits cleanly (zero token loss on crash/rollback).
        migrated_secret_keys: list[str] = []
        cid_by_group: dict[tuple[str, str], str] = {}
        with _SECRETS_LOCK:
            try:
                secrets_map = _read_secrets_map()
            except JiraSyncError:
                secrets_map = {}
            secrets_dirty = False
            for gkey in group_order:
                norm_site, low_email = gkey
                cid = "jira_" + hashlib.sha256(f"{norm_site}|{low_email}".encode("utf-8")).hexdigest()[:12]
                cid_by_group[gkey] = cid
                conn_sec_key = f"{_CONNECTION_SECRET_PREFIX}{cid}"
                if not secrets_map.get(conn_sec_key):
                    for r in groups[gkey]:
                        pid = normalize_project_id(r[0])
                        tok = secrets_map.get(pid)
                        if isinstance(tok, str) and tok.strip():
                            secrets_map[conn_sec_key] = tok.strip()
                            secrets_dirty = True
                            break
                for r in groups[gkey]:
                    pid = normalize_project_id(r[0])
                    if pid in secrets_map and secrets_map.get(conn_sec_key):
                        migrated_secret_keys.append(pid)
            if secrets_dirty:
                _write_secrets_map(secrets_map)

        in_tx = bool(getattr(conn, "in_transaction", False))
        if not in_tx:
            conn.execute("BEGIN IMMEDIATE")
        now_ms = _now_ms()
        try:
            for gkey in group_order:
                norm_site, _low_email = gkey
                cid = cid_by_group[gkey]
                rows_in_group = groups[gkey]
                newest = rows_in_group[0]
                email = str(newest[2] or "").strip()
                account_name = str(newest[3] or "").strip()
                label = _default_label_for_site(norm_site)
                auth_state = str(newest[12] or "ok").strip()
                if auth_state not in ("ok", "token_rejected"):
                    auth_state = "ok"
                auth_error = str(newest[13]) if newest[13] else None
                polling = 1 if any(bool(r[6]) for r in rows_in_group) else 0
                last_sync_vals = [int(r[7]) for r in rows_in_group if r[7] is not None]
                last_sync_at_ms = max(last_sync_vals) if last_sync_vals else None
                last_error = str(newest[8]) if newest[8] else None
                updated_at_ms = int(newest[9]) if newest[9] is not None else now_ms

                conn.execute(
                    """
                    INSERT OR IGNORE INTO jira_configs
                    (connection_id, label, site_url, email, account_name,
                     auth_state, auth_error, polling, last_sync_at_ms,
                     last_check_at_ms, last_successful_check_at_ms, last_error,
                     created_at_ms, updated_at_ms)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        cid,
                        label,
                        norm_site,
                        email,
                        account_name,
                        auth_state,
                        auth_error,
                        polling,
                        last_sync_at_ms,
                        last_sync_at_ms,
                        last_sync_at_ms,
                        last_error,
                        updated_at_ms,
                        updated_at_ms,
                    ),
                )
                for r in rows_in_group:
                    pid = normalize_project_id(r[0])
                    pkey = str(r[4] or "").strip()
                    pname = str(r[5] or "").strip()
                    p_sync = int(r[7]) if r[7] is not None else None
                    p_err = str(r[8]) if r[8] else None
                    p_upd = int(r[9]) if r[9] is not None else now_ms
                    smap_json = str(r[10] or "{}")
                    cstat_json = str(r[11] or "[]")
                    lpushed = int(r[14] or 0)
                    lpulled = int(r[15] or 0)
                    tpushed = int(r[16] or 0)
                    tpulled = int(r[17] or 0)
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO jira_project_links
                        (project_id, connection_id, jira_project_key, jira_project_name,
                         status_mapping_json, cached_statuses_json, last_sync_at_ms, last_error,
                         last_pushed_count, last_pulled_count, total_pushed_count, total_pulled_count,
                         updated_at_ms)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            pid,
                            cid,
                            pkey,
                            pname,
                            smap_json,
                            cstat_json,
                            p_sync,
                            p_err,
                            lpushed,
                            lpulled,
                            tpushed,
                            tpulled,
                            p_upd,
                        ),
                    )
                    if _table_exists(conn, "jira_issue_links"):
                        conn.execute(
                            """
                            UPDATE jira_issue_links
                            SET connection_id = ?
                            WHERE project_id = ? AND (connection_id = '' OR connection_id IS NULL)
                            """,
                            (cid, pid),
                        )

            if _table_exists(conn, "board_meta"):
                conn.execute(
                    "INSERT OR REPLACE INTO board_meta (key, value, updated_at) VALUES ('jira_v3_legacy_migrated', '1', ?)",
                    (time.time(),),
                )
            if not in_tx:
                conn.commit()
        except BaseException:
            if not in_tx:
                conn.rollback()
            raise

        # Clean up migrated legacy per-project secret keys ONLY after SQLite commit succeeded.
        if migrated_secret_keys and not in_tx:
            with _SECRETS_LOCK:
                try:
                    secrets_map = _read_secrets_map()
                except JiraSyncError:
                    secrets_map = {}
                removed = False
                for pid in set(migrated_secret_keys):
                    if pid in secrets_map:
                        del secrets_map[pid]
                        removed = True
                if removed:
                    if secrets_map:
                        _write_secrets_map(secrets_map)
                    else:
                        try:
                            _secrets_file_path().unlink(missing_ok=True)
                        except OSError:
                            pass


def _ensure_ready_conn(conn: Any) -> None:
    board_store.ensure_board_schema(conn)
    _ensure_legacy_migrated_conn(conn)


def _format_config_row(row: tuple[Any, ...]) -> dict[str, Any]:
    auth_state = str(row[5] or "ok").strip()
    if auth_state not in ("ok", "token_rejected"):
        auth_state = "ok"
    site_url = str(row[2] or "")
    label = str(row[1] or "").strip() or _default_label_for_site(site_url)
    return {
        "connectionId": str(row[0] or ""),
        "label": label,
        "siteUrl": site_url,
        "email": str(row[3] or ""),
        "accountName": str(row[4] or ""),
        "authState": auth_state,
        "authError": str(row[6]) if row[6] else None,
        "polling": bool(row[7]),
        "lastSyncAt": int(row[8]) if row[8] is not None else None,
        "lastError": str(row[9]) if row[9] else None,
        "createdAt": int(row[10]) if row[10] is not None else 0,
        "updatedAt": int(row[11]) if row[11] is not None else 0,
        "lastCheckAt": int(row[12]) if len(row) > 12 and row[12] is not None else None,
        "lastSuccessfulCheckAt": int(row[13]) if len(row) > 13 and row[13] is not None else None,
    }


def _get_config_row(conn: Any, connection_id: str) -> dict[str, Any] | None:
    cid = normalize_connection_id(connection_id)
    if not cid or not _table_exists(conn, "jira_configs"):
        return None
    row = conn.execute(
        """
        SELECT connection_id, label, site_url, email, account_name,
               auth_state, auth_error, polling, last_sync_at_ms, last_error,
               created_at_ms, updated_at_ms,
               last_check_at_ms, last_successful_check_at_ms
        FROM jira_configs
        WHERE connection_id = ?
        """,
        (cid,),
    ).fetchone()
    return _format_config_row(row) if row is not None else None


def _list_config_rows(conn: Any) -> list[dict[str, Any]]:
    if not _table_exists(conn, "jira_configs"):
        return []
    rows = conn.execute(
        """
        SELECT connection_id, label, site_url, email, account_name,
               auth_state, auth_error, polling, last_sync_at_ms, last_error,
               created_at_ms, updated_at_ms,
               last_check_at_ms, last_successful_check_at_ms
        FROM jira_configs
        ORDER BY created_at_ms ASC, connection_id ASC
        """
    ).fetchall()
    return [_format_config_row(r) for r in rows]


def _get_project_link_row(conn: Any, project_id: str) -> dict[str, Any] | None:
    if not _table_exists(conn, "jira_project_links") or not _table_exists(conn, "jira_configs"):
        return None
    row = conn.execute(
        """
        SELECT l.project_id, l.connection_id, c.label, c.site_url, c.email, c.account_name,
               l.jira_project_key, l.jira_project_name, c.polling,
               l.last_sync_at_ms, l.last_error, l.updated_at_ms,
               l.status_mapping_json, l.cached_statuses_json,
               c.auth_state, c.auth_error,
               l.last_pushed_count, l.last_pulled_count,
               l.total_pushed_count, l.total_pulled_count,
               c.last_error,
               l.inbound_enabled, l.inbound_since_ms, l.inbound_receiver
        FROM jira_project_links l
        JOIN jira_configs c ON c.connection_id = l.connection_id
        WHERE l.project_id = ?
        """,
        (normalize_project_id(project_id),),
    ).fetchone()
    if row is None:
        return None
    auth_state = str(row[14] or "ok").strip()
    if auth_state not in ("ok", "token_rejected"):
        auth_state = "ok"
    site_url = str(row[3] or "")
    label = str(row[2] or "").strip() or _default_label_for_site(site_url)
    link_err = str(row[10]) if row[10] else None
    cfg_err = str(row[20]) if row[20] else None
    eff_err = link_err or (cfg_err if auth_state == "token_rejected" else None)
    return {
        "projectId": str(row[0] or ""),
        "connectionId": str(row[1] or ""),
        "label": label,
        "siteUrl": site_url,
        "email": str(row[4] or ""),
        "accountName": str(row[5] or ""),
        "projectKey": str(row[6] or ""),
        "projectName": str(row[7] or ""),
        "polling": bool(row[8]),
        "lastSyncAt": int(row[9]) if row[9] is not None else None,
        "lastError": eff_err,
        "linkLastError": link_err,
        "configLastError": cfg_err,
        "updatedAt": int(row[11]) if row[11] is not None else 0,
        "statusMapping": parse_status_mapping(row[12]),
        "cachedStatuses": parse_cached_statuses(row[13]),
        "authState": auth_state,
        "authError": str(row[15]) if row[15] else None,
        "lastPushedCount": int(row[16] or 0),
        "lastPulledCount": int(row[17] or 0),
        "totalPushedCount": int(row[18] or 0),
        "totalPulledCount": int(row[19] or 0),
        "inboundEnabled": bool(row[21]),
        "inboundSinceAt": int(row[22]) if row[22] is not None else None,
        "inboundReceiver": bool(row[23]),
    }


def _get_connection_row(conn: Any, project_id: str) -> dict[str, Any] | None:
    return _get_project_link_row(conn, project_id)


def _client_for_config(cfg_row: dict[str, Any]) -> JiraClient:
    token = load_connection_token(cfg_row["connectionId"])
    if not token:
        raise JiraSyncError(
            "Jira API token is missing; reconnect Jira to restore credentials",
            status_code=401,
        )
    return JiraClient(cfg_row["siteUrl"], cfg_row["email"], token)


def _client_for_connection(conn_row: dict[str, Any]) -> JiraClient:
    return _client_for_config(conn_row)


def _is_token_rejected_error(exc: JiraSyncError) -> bool:
    return exc.status_code == 401


def _verify_auth_still_valid(
    client: JiraClient,
    *,
    project_key: str = "",
) -> tuple[bool, str | None]:
    """Probe ``/rest/api/3/myself`` (and optionally ``/rest/api/3/project/{key}``) to detect
    expired/revoked Jira API tokens when Jira answers with 400 or an empty list instead of 401.

    Returns ``(True, None)`` when credentials still authenticate (or on transient network/5xx
    errors so outages are never misclassified as bad keys), and ``(False, KEY_INVALID_MESSAGE)``
    when Jira confirms the key is no longer valid.
    """
    try:
        me = client.get_myself()
    except JiraSyncError as exc:
        if exc.status_code in (401, 403):
            return False, KEY_INVALID_MESSAGE
        return True, None
    if not isinstance(me, dict) or not (
        str(me.get("accountId") or "").strip() or str(me.get("displayName") or "").strip()
    ):
        return False, KEY_INVALID_MESSAGE
    clean_pk = str(project_key or "").strip()
    if clean_pk:
        try:
            client.get_project(clean_pk)
        except JiraSyncError as exc:
            if exc.status_code in (401, 403):
                return False, KEY_INVALID_MESSAGE
    return True, None


def _record_auth_rejected(
    connection_id: str,
    err_msg: str,
    *,
    project_id: str | None = None,
    now_ms: int | None = None,
) -> None:
    cid = normalize_connection_id(connection_id)
    if not cid:
        return
    ts = now_ms if now_ms is not None else _now_ms()
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            UPDATE jira_configs
            SET auth_state = 'token_rejected', auth_error = ?, last_error = ?,
                last_check_at_ms = ?, updated_at_ms = ?
            WHERE connection_id = ?
            """,
            (err_msg, err_msg, ts, ts, cid),
        )
        if project_id is not None:
            conn.execute(
                """
                UPDATE jira_project_links
                SET last_error = ?, updated_at_ms = ?
                WHERE project_id = ?
                """,
                (err_msg, ts, normalize_project_id(project_id)),
            )
        _emit_jira_connection_changed_conn(conn, project_id or "", connection_id=cid)
        conn.commit()
    except BaseException:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()
    board_lane.committed()


def _clear_retry_backoff(item_id: str) -> None:
    with _RETRY_STATE_LOCK:
        _RETRY_BACKOFF_BY_ITEM.pop(item_id, None)


def _schedule_retry_backoff(item_id: str, now_ms: int) -> None:
    with _RETRY_STATE_LOCK:
        prev_attempts = _RETRY_BACKOFF_BY_ITEM.get(item_id, (0, 0))[0]
        attempts = prev_attempts + 1
        delay = min(RETRY_BACKOFF_MAX_MS, RETRY_BACKOFF_BASE_MS * (2 ** min(attempts - 1, 4)))
        _RETRY_BACKOFF_BY_ITEM[item_id] = (attempts, now_ms + delay)


def _retry_due(item_id: str, now_ms: int) -> bool:
    with _RETRY_STATE_LOCK:
        entry = _RETRY_BACKOFF_BY_ITEM.get(item_id)
        if entry is None:
            return True
        return now_ms >= entry[1]


def _load_item_for_sync_conn(conn: Any, item_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        """
        SELECT id, type, title, description, status, priority, owner, project_id, labels_json
        FROM board_items
        WHERE id = ?
        """,
        (item_id,),
    ).fetchone()
    if row is not None:
        try:
            labels = json.loads(row[8]) if row[8] else []
        except ValueError:
            labels = []
        alias_row = conn.execute(
            "SELECT alias FROM board_aliases WHERE item_id = ? ORDER BY is_primary DESC, created_at ASC LIMIT 1",
            (item_id,),
        ).fetchone()
        ref = str(alias_row[0]) if alias_row and alias_row[0] else None
        if not ref and _table_exists(conn, "action_items"):
            arow = conn.execute("SELECT ref_number FROM action_items WHERE id = ?", (item_id,)).fetchone()
            if arow and arow[0] is not None:
                ref = f"T-{int(arow[0])}"
        # Skip archived action items.
        if _table_exists(conn, "action_items"):
            cols = {r[1] for r in conn.execute("PRAGMA table_info(action_items)").fetchall()}
            if "archived_at" in cols:
                ar = conn.execute("SELECT archived_at FROM action_items WHERE id = ?", (item_id,)).fetchone()
                if ar is not None and ar[0] is not None:
                    return None
        return {
            "id": str(row[0]),
            "type": str(row[1] or "ticket"),
            "title": str(row[2] or ""),
            "description": str(row[3] or ""),
            "status": str(row[4] or "todo"),
            "priority": str(row[5] or "medium"),
            "owner": str(row[6] or ""),
            "projectId": normalize_project_id(row[7]),
            "labels": labels if isinstance(labels, list) else [],
            "ref": ref,
        }

    if _table_exists(conn, "action_items"):
        arow = conn.execute(
            "SELECT item_json, ref_number FROM action_items WHERE id = ?",
            (item_id,),
        ).fetchone()
        if arow is not None:
            try:
                obj = json.loads(arow[0]) if arow[0] else {}
            except ValueError:
                obj = {}
            if obj.get("archivedAt") is not None:
                return None
            assignee = obj.get("assignee")
            owner = ""
            if isinstance(assignee, dict):
                owner = str(assignee.get("id") or "").strip()
            elif isinstance(assignee, str):
                owner = assignee.strip()
            return {
                "id": item_id,
                "type": "idea" if obj.get("idea") is True else "ticket",
                "title": str(obj.get("title") or ""),
                "description": str(obj.get("description") or ""),
                "status": str(obj.get("status") or "todo"),
                "priority": str(obj.get("priority") or "medium"),
                "owner": owner,
                "projectId": normalize_project_id(obj.get("egregoreProjectId") or obj.get("project_id")),
                "labels": list(obj.get("labels") or []),
                "ref": f"T-{int(arow[1])}" if arow[1] is not None else None,
            }
    return None


def _resolve_owner_for_jira_conn(
    conn: Any,
    pid: str,
    cid: str,
    raw_owner: str | None,
) -> dict[str, Any]:
    """Classify a ticket's Lens owner for Jira sync.

    Returns ``canonicalOwner``, ``isPerson``, ``personName``, ``jiraAccountId``,
    ``jiraDisplayName``, and ``jiraAvatarUrl``. Never matches by name or email.
    """
    clean_pid = normalize_project_id(pid)
    clean_cid = normalize_connection_id(cid)
    canon = canonicalize_owner_id(raw_owner)
    if not canon:
        return {
            "canonicalOwner": "",
            "isPerson": False,
            "personName": "",
            "jiraAccountId": "",
            "jiraDisplayName": "",
            "jiraAvatarUrl": "",
        }

    person_id = ""
    person_name = ""
    is_person = False
    if canon == "you":
        is_person = True
        person_id = "you"
        person_name = "You"
    elif _table_exists(conn, "project_people"):
        prow = conn.execute(
            "SELECT person_id, name FROM project_people WHERE project_id = ? AND person_id = ? LIMIT 1",
            (clean_pid, canon),
        ).fetchone()
        if prow is not None:
            is_person = True
            person_id = str(prow[0] or "")
            person_name = str(prow[1] or "").strip() or "Person"
    if not is_person and _PERSON_ID_RE.fullmatch(canon):
        is_person = True
        person_id = canon
        person_name = "Person"

    jira_account_id = ""
    jira_display_name = ""
    jira_avatar_url = ""
    if is_person and person_id and clean_cid and _table_exists(conn, "jira_person_links"):
        lrow = conn.execute(
            """
            SELECT jira_account_id, jira_display_name, jira_avatar_url
            FROM jira_person_links
            WHERE project_id = ? AND person_id = ? AND connection_id = ?
            LIMIT 1
            """,
            (clean_pid, person_id, clean_cid),
        ).fetchone()
        if lrow is not None:
            jira_account_id = str(lrow[0] or "").strip()
            jira_display_name = str(lrow[1] or "").strip()
            jira_avatar_url = str(lrow[2] or "").strip()

    return {
        "canonicalOwner": canon,
        "isPerson": is_person,
        "personName": person_name,
        "jiraAccountId": jira_account_id,
        "jiraDisplayName": jira_display_name,
        "jiraAvatarUrl": jira_avatar_url,
    }


def _find_person_for_jira_account_conn(
    conn: Any,
    pid: str,
    cid: str,
    account_id: str | None,
) -> dict[str, str] | None:
    """Resolve an explicit Jira ``accountId`` to a Lens person in ``pid`` (strictly by id)."""
    clean_acc = str(account_id or "").strip()
    clean_pid = normalize_project_id(pid)
    clean_cid = normalize_connection_id(cid)
    if not clean_acc or not clean_cid or not _table_exists(conn, "jira_person_links"):
        return None
    row = conn.execute(
        """
        SELECT l.person_id, p.name
        FROM jira_person_links l
        LEFT JOIN project_people p ON p.project_id = l.project_id AND p.person_id = l.person_id
        WHERE l.project_id = ? AND l.connection_id = ? AND l.jira_account_id = ?
        LIMIT 1
        """,
        (clean_pid, clean_cid, clean_acc),
    ).fetchone()
    if row is None:
        return None
    person_id = str(row[0] or "").strip()
    if not person_id:
        return None
    if person_id == "you":
        return {"personId": "you", "name": "You"}
    name = str(row[1] or "").strip()
    if not name:
        return None
    return {"personId": person_id, "name": name}


def _owner_display_label_conn(conn: Any, pid: str, raw_owner: str | None) -> str:
    canon = canonicalize_owner_id(raw_owner)
    if not canon:
        return "Nobody"
    if canon == "you":
        return "You"
    clean_pid = normalize_project_id(pid)
    if _table_exists(conn, "project_people"):
        prow = conn.execute(
            "SELECT name FROM project_people WHERE project_id = ? AND person_id = ? LIMIT 1",
            (clean_pid, canon),
        ).fetchone()
        if prow and str(prow[0] or "").strip():
            return str(prow[0]).strip()
    if _table_exists(conn, "project_runtime_links"):
        rrow = conn.execute(
            "SELECT metadata_json FROM project_runtime_links WHERE target_id = ? LIMIT 1",
            (canon,),
        ).fetchone()
        if rrow and rrow[0]:
            try:
                meta = json.loads(rrow[0])
                if isinstance(meta, dict):
                    lbl = str(meta.get("label") or meta.get("name") or "").strip()
                    if lbl:
                        return lbl
            except ValueError:
                pass
    if _PERSON_ID_RE.fullmatch(canon):
        return "Person"
    return canon


def _format_jira_metadata_row(
    row: tuple[Any, ...],
    *,
    mapped_accounts: set[tuple[str, str, str]] | None = None,
) -> dict[str, Any] | None:
    issue_key = str(row[1] or "").strip()
    issue_url = str(row[2] or "").strip()
    sync_state = str(row[3] or "pending").strip()
    last_synced_ms = row[4]
    last_error = str(row[5] or "").strip() if row[5] else ""
    conflict_raw = str(row[6] or "").strip() if len(row) > 6 and row[6] else ""
    reporter_raw = str(row[7] or "").strip() if len(row) > 7 and row[7] else ""
    remote_acc_id = str(row[8] or "").strip() if len(row) > 8 and row[8] else ""
    remote_acc_name = str(row[9] or "").strip() if len(row) > 9 and row[9] else ""
    remote_acc_avatar = str(row[10] or "").strip() if len(row) > 10 and row[10] else ""
    proj_id = normalize_project_id(row[11]) if len(row) > 11 else ""
    conn_id = normalize_connection_id(row[12]) if len(row) > 12 else ""
    if not issue_key and sync_state == "synced":
        return None
    meta: dict[str, Any] = {
        "issueKey": issue_key if issue_key else None,
        "url": issue_url if issue_url else None,
        "syncState": sync_state if sync_state in ("synced", "pending", "error") else "pending",
    }
    if last_synced_ms is not None:
        meta["lastSyncedAt"] = int(last_synced_ms)
    if last_error:
        meta["error"] = last_error
    if conflict_raw:
        try:
            conflict_obj = json.loads(conflict_raw)
            if isinstance(conflict_obj, dict) and conflict_obj.get("fields"):
                meta["conflict"] = conflict_obj
        except ValueError:
            pass
    if reporter_raw:
        try:
            rep_obj = json.loads(reporter_raw)
            if isinstance(rep_obj, dict) and rep_obj.get("source") == "jira":
                meta["externalReporter"] = rep_obj
                label = format_external_reporter_label(rep_obj)
                if label:
                    meta["externalReporterLabel"] = label
        except ValueError:
            pass
    if remote_acc_id:
        is_mapped = bool(mapped_accounts and (proj_id, conn_id, remote_acc_id) in mapped_accounts)
        if not is_mapped:
            ext_assignee: dict[str, str] = {
                "source": "jira",
                "accountId": remote_acc_id,
                "displayName": remote_acc_name or "Jira user",
            }
            if remote_acc_avatar:
                ext_assignee["avatarUrl"] = remote_acc_avatar
            meta["externalAssignee"] = ext_assignee
    return meta


def load_jira_metadata_map_conn(conn: Any, item_ids: list[str]) -> dict[str, dict[str, Any]]:
    if not item_ids or not _table_exists(conn, "jira_issue_links"):
        return {}
    unique_ids = sorted({str(i) for i in item_ids if str(i)})
    if not unique_ids:
        return {}
    mapped_accounts: set[tuple[str, str, str]] = set()
    if _table_exists(conn, "jira_person_links"):
        for mr in conn.execute(
            """
            SELECT l.project_id, l.connection_id, l.jira_account_id
            FROM jira_person_links l
            LEFT JOIN project_people p ON p.project_id = l.project_id AND p.person_id = l.person_id
            WHERE l.jira_account_id <> ''
              AND (l.person_id = 'you' OR p.person_id IS NOT NULL)
            """
        ).fetchall():
            mapped_accounts.add((normalize_project_id(mr[0]), normalize_connection_id(mr[1]), str(mr[2] or "").strip()))
    link_cols = {r[1] for r in conn.execute("PRAGMA table_info(jira_issue_links)").fetchall()}
    has_assignee_cols = (
        "remote_assignee_account_id" in link_cols
        and "remote_assignee_name" in link_cols
        and "remote_assignee_avatar_url" in link_cols
    )
    out: dict[str, dict[str, Any]] = {}
    # Chunk in batches of 500 to stay well under SQLite variable limits.
    for start in range(0, len(unique_ids), 500):
        chunk = unique_ids[start : start + 500]
        placeholders = ",".join("?" for _ in chunk)
        if has_assignee_cols:
            rows = conn.execute(
                f"""
                SELECT item_id, issue_key, issue_url, sync_state, last_synced_at_ms, last_error,
                       conflict_json, external_reporter_json,
                       remote_assignee_account_id, remote_assignee_name, remote_assignee_avatar_url,
                       project_id, connection_id
                FROM jira_issue_links
                WHERE item_id IN ({placeholders})
                """,
                chunk,
            ).fetchall()
        else:
            rows = conn.execute(
                f"""
                SELECT item_id, issue_key, issue_url, sync_state, last_synced_at_ms, last_error,
                       conflict_json, external_reporter_json
                FROM jira_issue_links
                WHERE item_id IN ({placeholders})
                """,
                chunk,
            ).fetchall()
        for r in rows:
            formatted = _format_jira_metadata_row(r, mapped_accounts=mapped_accounts)
            if formatted is not None:
                out[str(r[0])] = formatted
    return out


def attach_jira_metadata_dicts_conn(conn: Any, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not items:
        return items
    jira_map = load_jira_metadata_map_conn(conn, [str(it.get("id") or "") for it in items])
    if not jira_map:
        return items
    for it in items:
        iid = str(it.get("id") or "")
        jmeta = jira_map.get(iid)
        if jmeta is not None:
            meta = dict(it.get("metadata") or {}) if isinstance(it.get("metadata"), dict) else {}
            meta["jira"] = jmeta
            it["metadata"] = meta
    return items


def attach_jira_metadata_models_conn(conn: Any, items: list[Any]) -> list[Any]:
    if not items:
        return items
    jira_map = load_jira_metadata_map_conn(conn, [str(getattr(it, "id", "") or "") for it in items])
    if not jira_map:
        return items
    out: list[Any] = []
    for it in items:
        iid = str(getattr(it, "id", "") or "")
        jmeta = jira_map.get(iid)
        if jmeta is not None and hasattr(it, "model_copy"):
            meta = dict(getattr(it, "metadata", None) or {})
            meta["jira"] = jmeta
            out.append(it.model_copy(update={"metadata": meta}))
        else:
            out.append(it)
    return out


def queue_item_push_conn(
    conn: Any,
    *,
    item_id: str,
    event_type: str,
    actor: str = "",
    cause: str | None = None,
) -> bool:
    """Inside a board write transaction, mark a ticket for immediate async Jira push
    if its project has a wired Jira project configured. Returns True if queued."""
    if event_type not in _OUTBOUND_TRIGGER_EVENTS:
        return False
    if actor == "jira-sync" or cause == "jira.poll":
        return False
    if not _table_exists(conn, "jira_issue_links"):
        return False
    row = conn.execute(
        "SELECT type, project_id FROM board_items WHERE id = ?",
        (item_id,),
    ).fetchone()
    if row is None:
        return False
    if str(row[0] or "ticket") != "ticket":
        return False
    pid = normalize_project_id(row[1])
    connection_id = ""
    jira_key = ""
    if _table_exists(conn, "jira_project_links") and _table_exists(conn, "jira_configs"):
        link_row = conn.execute(
            """
            SELECT l.connection_id, l.jira_project_key
            FROM jira_project_links l
            JOIN jira_configs c ON c.connection_id = l.connection_id
            WHERE l.project_id = ?
            """,
            (pid,),
        ).fetchone()
        if link_row is not None:
            connection_id = str(link_row[0] or "").strip()
            jira_key = str(link_row[1] or "").strip()
    if not jira_key and _table_exists(conn, "jira_connections"):
        already_migrated = False
        if _table_exists(conn, "board_meta"):
            flag = conn.execute(
                "SELECT value FROM board_meta WHERE key = 'jira_v3_legacy_migrated'"
            ).fetchone()
            already_migrated = bool(flag and str(flag[0]) == "1")
        if not already_migrated:
            legacy_row = conn.execute(
                "SELECT project_key FROM jira_connections WHERE project_id = ?",
                (pid,),
            ).fetchone()
            if legacy_row is not None:
                jira_key = str(legacy_row[0] or "").strip()
    if not jira_key:
        return False
    now_ms = _now_ms()
    conn.execute(
        """
        INSERT INTO jira_issue_links
        (item_id, project_id, connection_id, issue_key, issue_id, issue_url, sync_state, pending_push,
         remote_status, remote_status_id, remote_updated, last_synced_at_ms, last_pushed_hash, last_error, updated_at_ms)
        VALUES (?, ?, ?, '', '', '', 'pending', 1, '', '', '', NULL, '', NULL, ?)
        ON CONFLICT(item_id) DO UPDATE SET
            project_id = excluded.project_id,
            connection_id = CASE WHEN excluded.connection_id <> '' THEN excluded.connection_id ELSE jira_issue_links.connection_id END,
            sync_state = CASE WHEN jira_issue_links.conflict_json <> '' THEN 'error' ELSE 'pending' END,
            pending_push = CASE WHEN jira_issue_links.conflict_json <> '' THEN 0 ELSE 1 END,
            last_error = CASE WHEN jira_issue_links.conflict_json <> '' THEN jira_issue_links.last_error ELSE NULL END,
            updated_at_ms = excluded.updated_at_ms
        """,
        (item_id, pid, connection_id, now_ms),
    )
    _clear_retry_backoff(item_id)
    return True


def _emit_board_item_changed_conn(conn: Any, item_id: str) -> None:
    """Stage standard board.changed on lens.action-board/items with explicit kind='item'."""
    board_lane.stage(conn, "item", item_id, {"kind": "item", "id": item_id, "updated": True})


def _emit_jira_connection_changed_conn(
    conn: Any,
    project_id: str = "",
    *,
    connection_id: str = "",
) -> None:
    """Stage board.changed with explicit kind='jira' when Jira connection state/mapping changes."""
    pid = normalize_project_id(project_id)
    cid = normalize_connection_id(connection_id)
    key = pid or cid or "default"
    payload: dict[str, Any] = {"kind": "jira", "jira": True}
    if pid:
        payload["projectId"] = pid
    if cid:
        payload["connectionId"] = cid
    board_lane.stage(conn, "jira", key, payload)


# ---------------------------------------------------------------------------
# Public IPC operations (locked wire contract with Lens UI)
# ---------------------------------------------------------------------------

def _clear_project_retry_backoffs_conn(conn: Any, pid: str) -> None:
    if not _table_exists(conn, "jira_issue_links"):
        return
    rows = conn.execute(
        "SELECT item_id FROM jira_issue_links WHERE project_id = ?",
        (pid,),
    ).fetchall()
    for r in rows:
        _clear_retry_backoff(str(r[0]))


def _compute_shared_jira_projects_conn(conn: Any) -> dict[tuple[str, str], list[str]]:
    if not _table_exists(conn, "jira_project_links"):
        return {}
    rows = conn.execute(
        """
        SELECT project_id, connection_id, jira_project_key
        FROM jira_project_links
        WHERE connection_id <> '' AND jira_project_key <> ''
        ORDER BY project_id ASC
        """
    ).fetchall()
    grouped: dict[tuple[str, str], list[str]] = {}
    for pid, cid, pkey in rows:
        key = (str(cid or "").strip(), str(pkey or "").strip().upper())
        grouped.setdefault(key, []).append(str(pid or ""))
    return grouped


def _record_check_failed(
    connection_id: str,
    err_msg: str,
    *,
    project_id: str | None = None,
    now_ms: int | None = None,
) -> None:
    cid = normalize_connection_id(connection_id)
    if not cid:
        return
    ts = now_ms if now_ms is not None else _now_ms()
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            UPDATE jira_configs
            SET last_error = ?, last_check_at_ms = ?, updated_at_ms = ?
            WHERE connection_id = ?
            """,
            (err_msg, ts, ts, cid),
        )
        _emit_jira_connection_changed_conn(conn, project_id or "", connection_id=cid)
        conn.commit()
    except BaseException:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()
    board_lane.committed()


def _record_auth_ok(connection_id: str, *, project_id: str = "", now_ms: int | None = None) -> None:
    cid = normalize_connection_id(connection_id)
    if not cid:
        return
    ts = now_ms if now_ms is not None else _now_ms()
    conn = board_store._connect_ui_cache_db()
    changed = False
    try:
        _ensure_ready_conn(conn)
        conn.execute("BEGIN IMMEDIATE")
        prev = conn.execute(
            "SELECT auth_state, last_successful_check_at_ms FROM jira_configs WHERE connection_id = ?",
            (cid,),
        ).fetchone()
        if prev is not None:
            conn.execute(
                """
                UPDATE jira_configs
                SET auth_state = 'ok', auth_error = NULL,
                    last_check_at_ms = ?, last_successful_check_at_ms = ?, updated_at_ms = ?
                WHERE connection_id = ?
                """,
                (ts, ts, ts, cid),
            )
            changed = str(prev[0] or "ok") != "ok" or prev[1] != ts
            if changed:
                _emit_jira_connection_changed_conn(conn, project_id, connection_id=cid)
        conn.commit()
    except BaseException:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()
    if changed:
        board_lane.committed()


def list_jira_connections() -> dict[str, Any]:
    """List all board-level Jira connections with health and aggregate counts."""
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        configs = _list_config_rows(conn)
        link_agg: dict[str, tuple[int, int, int, int | None]] = {}
        if _table_exists(conn, "jira_project_links"):
            for cid, lcnt, pushed, pulled, max_sync in conn.execute(
                """
                SELECT connection_id,
                       SUM(CASE WHEN jira_project_key <> '' THEN 1 ELSE 0 END),
                       COALESCE(SUM(total_pushed_count), 0),
                       COALESCE(SUM(total_pulled_count), 0),
                       MAX(last_sync_at_ms)
                FROM jira_project_links
                GROUP BY connection_id
                """
            ).fetchall():
                link_agg[str(cid or "")] = (
                    int(lcnt or 0),
                    int(pushed or 0),
                    int(pulled or 0),
                    int(max_sync) if max_sync is not None else None,
                )
        issue_agg: dict[str, int] = {}
        if _table_exists(conn, "jira_issue_links") and _table_exists(conn, "jira_project_links"):
            for cid, icnt in conn.execute(
                """
                SELECT p.connection_id, COUNT(DISTINCT i.item_id)
                FROM jira_issue_links i
                JOIN jira_project_links p ON p.project_id = i.project_id
                WHERE i.issue_key <> ''
                GROUP BY p.connection_id
                """
            ).fetchall():
                issue_agg[str(cid or "")] = int(icnt or 0)
    finally:
        conn.close()

    items: list[dict[str, Any]] = []
    for cfg in configs:
        cid = cfg["connectionId"]
        tok_present = has_connection_token(cid)
        token_rejected = cfg["authState"] == "token_rejected" or not tok_present
        auth_state = "token_rejected" if token_rejected else "ok"
        auth_error = cfg["authError"]
        if not tok_present and not auth_error:
            auth_error = "Jira API token is missing; reconnect Jira to restore credentials"
        linked_projects_count, pushed_count, pulled_count, proj_max_sync = link_agg.get(cid, (0, 0, 0, None))
        linked_count = issue_agg.get(cid, 0)
        last_sync_at = cfg["lastSyncAt"]
        if proj_max_sync is not None and (last_sync_at is None or proj_max_sync > last_sync_at):
            last_sync_at = proj_max_sync
        entry: dict[str, Any] = {
            "connectionId": cid,
            "label": cfg["label"],
            "siteUrl": cfg["siteUrl"],
            "email": cfg["email"],
            "tokenSet": tok_present,
            "authState": auth_state,
            "tokenRejected": token_rejected,
            "polling": bool(
                cfg["polling"]
                and linked_projects_count > 0
                and tok_present
                and not (PAUSE_SYNC_ON_TOKEN_REJECTED and token_rejected)
            ),
            "linkedProjectsCount": linked_projects_count,
            "pushedCount": pushed_count,
            "pulledCount": pulled_count,
            "linkedCount": linked_count,
        }
        if cfg["accountName"]:
            entry["accountName"] = cfg["accountName"]
        if last_sync_at is not None:
            entry["lastSyncAt"] = last_sync_at
        if cfg["lastCheckAt"] is not None:
            entry["lastCheckAt"] = cfg["lastCheckAt"]
        if cfg["lastSuccessfulCheckAt"] is not None:
            entry["lastSuccessfulCheckAt"] = cfg["lastSuccessfulCheckAt"]
        if cfg["lastError"]:
            entry["lastError"] = cfg["lastError"]
        if token_rejected and auth_error:
            entry["authError"] = auth_error
        items.append(entry)
    return {"ok": True, "connections": items}


def get_jira_status(project_id: Any) -> dict[str, Any]:
    pid = normalize_project_id(project_id)
    conn = board_store._connect_ui_cache_db()
    linked_count = 0
    try:
        _ensure_ready_conn(conn)
        row = _get_project_link_row(conn, pid)
        if row is not None and _table_exists(conn, "jira_issue_links"):
            lrow = conn.execute(
                "SELECT COUNT(*) FROM jira_issue_links WHERE project_id = ? AND issue_key <> ''",
                (pid,),
            ).fetchone()
            linked_count = int(lrow[0] or 0) if lrow else 0
    finally:
        conn.close()
    if row is None:
        return {
            "ok": True,
            "connected": False,
            "tokenSet": False,
            "polling": False,
        }
    cid = row["connectionId"]
    tok_present = has_connection_token(cid)
    token_rejected = row["authState"] == "token_rejected" or not tok_present
    auth_state = "token_rejected" if token_rejected else "ok"
    auth_error = row["authError"]
    if not tok_present and not auth_error:
        auth_error = "Jira API token is missing; reconnect Jira to restore credentials"
    status_mapping = row["statusMapping"]
    status_mapping_errors = compute_status_mapping_errors(status_mapping, row["cachedStatuses"])
    out: dict[str, Any] = {
        "ok": True,
        "connected": True,
        "connectionId": cid,
        "label": row["label"],
        "tokenSet": tok_present,
        "siteUrl": row["siteUrl"],
        "email": row["email"],
        "polling": bool(
            row["polling"]
            and row["projectKey"]
            and tok_present
            and not (PAUSE_SYNC_ON_TOKEN_REJECTED and token_rejected)
        ),
        "authState": auth_state,
        "tokenRejected": token_rejected,
        "statusMapping": status_mapping,
        "statusMappingErrors": status_mapping_errors,
        "pushedCount": row["totalPushedCount"],
        "pulledCount": row["totalPulledCount"],
        "lastPushedCount": row["lastPushedCount"],
        "lastPulledCount": row["lastPulledCount"],
        "linkedCount": linked_count,
        "inboundEnabled": row["inboundEnabled"],
        "inboundSinceAt": row["inboundSinceAt"],
        "inboundReceiver": row["inboundReceiver"],
    }
    if row["accountName"]:
        out["accountName"] = row["accountName"]
    if row["projectKey"]:
        out["projectKey"] = row["projectKey"]
    if row["projectName"]:
        out["projectName"] = row["projectName"]
    if row["lastSyncAt"] is not None:
        out["lastSyncAt"] = row["lastSyncAt"]
    if row["lastError"]:
        out["lastError"] = row["lastError"]
    if token_rejected and auth_error:
        out["authError"] = auth_error
    return out


def connect_jira(
    project_id: Any = None,
    *,
    connection_id: Any = None,
    label: str | None = None,
    site_url: str = "",
    email: str = "",
    token: str = "",
) -> dict[str, Any]:
    """Create or update a board-level Jira connection (and optionally bind a legacy ``project_id``).

    - With ``connection_id``: updates an existing connection. Supplying only ``label``
      (with no ``token`` and unchanged ``site_url``/``email``) updates the label without
      requiring the API token to be re-entered.
    - Without ``connection_id`` and with ``project_id=None``: creates a new board-level
      connection (rejecting duplicate ``(siteUrl, email)``).
    - Without ``connection_id`` and with ``project_id`` provided: legacy per-project connect
      that reuses/creates the board-level connection and binds ``project_id`` to it.
    """
    cid_arg = normalize_connection_id(connection_id)
    has_legacy_project = project_id is not None and not cid_arg
    pid = normalize_project_id(project_id) if has_legacy_project else ""
    clean_label = str(label).strip() if label is not None else None
    clean_site_raw = str(site_url or "").strip()
    clean_email = str(email or "").strip()
    clean_token = str(token or "").strip()

    # Case 1: Editing / replacing credentials on an existing connectionId.
    if cid_arg:
        with _CONFIG_LOCK:
            conn_chk = board_store._connect_ui_cache_db()
            try:
                _ensure_ready_conn(conn_chk)
                existing_cfg = _get_config_row(conn_chk, cid_arg)
            finally:
                conn_chk.close()
            if existing_cfg is None:
                return {"ok": False, "error": "Jira connection not found"}

            target_site_raw = clean_site_raw or existing_cfg["siteUrl"]
            target_email = clean_email or existing_cfg["email"]
            try:
                norm_url = normalize_site_url(target_site_raw)
            except JiraSyncError as exc:
                return {"ok": False, "error": sanitize_error(exc, secrets=(clean_token,))}

            same_site = norm_url == existing_cfg["siteUrl"]
            same_email = target_email.lower() == existing_cfg["email"].lower()
            next_label = (
                clean_label
                if clean_label is not None and clean_label != ""
                else (existing_cfg["label"] if same_site else _default_label_for_site(norm_url))
            )

            # Label-only edit: no token required and no outbound Jira round-trip needed.
            if not clean_token and same_site and same_email:
                now_ms = _now_ms()
                conn_lbl = board_store._connect_ui_cache_db()
                try:
                    _ensure_ready_conn(conn_lbl)
                    conn_lbl.execute("BEGIN IMMEDIATE")
                    conn_lbl.execute(
                        "UPDATE jira_configs SET label = ?, updated_at_ms = ? WHERE connection_id = ?",
                        (next_label, now_ms, cid_arg),
                    )
                    _emit_jira_connection_changed_conn(conn_lbl, connection_id=cid_arg)
                    conn_lbl.commit()
                except Exception as exc:  # noqa: BLE001
                    conn_lbl.rollback()
                    board_lane.discard()
                    return {"ok": False, "error": sanitize_error(exc)}
                finally:
                    conn_lbl.close()
                board_lane.committed()
                return {
                    "ok": True,
                    "connectionId": cid_arg,
                    "label": next_label,
                    "siteUrl": norm_url,
                    "email": existing_cfg["email"],
                    "accountName": existing_cfg["accountName"] or existing_cfg["email"],
                }

            effective_token = clean_token
            if not effective_token:
                if same_site:
                    effective_token = load_connection_token(cid_arg) or ""
                if not effective_token:
                    return {"ok": False, "error": "Jira API token is required"}

            try:
                client = JiraClient(norm_url, target_email, effective_token)
                myself = client.get_myself()
            except JiraSyncError as exc:
                return {"ok": False, "error": sanitize_error(exc, secrets=(effective_token,))}

            account_name = str(
                myself.get("displayName") or myself.get("emailAddress") or target_email
            ).strip()
            now_ms = _now_ms()
            prev_token = load_connection_token(cid_arg)
            token_written = False
            if clean_token:
                try:
                    save_connection_token(cid_arg, clean_token)
                    token_written = True
                except JiraSyncError as exc:
                    return {"ok": False, "error": sanitize_error(exc, secrets=(clean_token,))}

            conn_w = board_store._connect_ui_cache_db()
            try:
                _ensure_ready_conn(conn_w)
                conn_w.execute("BEGIN IMMEDIATE")
                # Check duplicate (site_url, email) against OTHER connections.
                dup = conn_w.execute(
                    """
                    SELECT connection_id FROM jira_configs
                    WHERE site_url = ? AND LOWER(email) = ? AND connection_id <> ?
                    """,
                    (norm_url, target_email.lower(), cid_arg),
                ).fetchone()
                if dup is not None:
                    conn_w.rollback()
                    if token_written:
                        if prev_token is not None:
                            save_connection_token(cid_arg, prev_token)
                        else:
                            delete_connection_token(cid_arg)
                    return {"ok": False, "error": "This account is already connected to this Jira site"}

                if not same_site:
                    # Switching Jira sites invalidates linked projects & issue keys on this connection.
                    linked_pids = sorted(
                        str(r[0] or "")
                        for r in conn_w.execute(
                            "SELECT project_id FROM jira_project_links WHERE connection_id = ?",
                            (cid_arg,),
                        ).fetchall()
                    )
                    for lpid in linked_pids:
                        _clear_project_retry_backoffs_conn(conn_w, lpid)
                        conn_w.execute("DELETE FROM jira_issue_links WHERE project_id = ?", (lpid,))
                        with _POLL_STATE_LOCK:
                            _LAST_POLL_BY_PROJECT.pop(lpid, None)
                    conn_w.execute("DELETE FROM jira_issue_links WHERE connection_id = ?", (cid_arg,))
                    conn_w.execute("DELETE FROM jira_project_links WHERE connection_id = ?", (cid_arg,))
                else:
                    # Same-site reconnect heals token_rejected and clears transient errors on linked projects.
                    conn_w.execute(
                        "UPDATE jira_project_links SET last_error = NULL, updated_at_ms = ? WHERE connection_id = ?",
                        (now_ms, cid_arg),
                    )
                conn_w.execute(
                    """
                    UPDATE jira_configs
                    SET label = ?, site_url = ?, email = ?, account_name = ?,
                        auth_state = 'ok', auth_error = NULL, last_error = NULL,
                        last_sync_at_ms = ?, last_check_at_ms = ?, last_successful_check_at_ms = ?,
                        updated_at_ms = ?
                    WHERE connection_id = ?
                    """,
                    (
                        next_label,
                        norm_url,
                        target_email,
                        account_name,
                        existing_cfg["lastSyncAt"] if same_site else None,
                        now_ms,
                        now_ms,
                        now_ms,
                        cid_arg,
                    ),
                )
                _emit_jira_connection_changed_conn(conn_w, connection_id=cid_arg)
                conn_w.commit()
            except Exception as exc:  # noqa: BLE001
                conn_w.rollback()
                board_lane.discard()
                if token_written:
                    try:
                        if prev_token is not None:
                            save_connection_token(cid_arg, prev_token)
                        else:
                            delete_connection_token(cid_arg)
                    except Exception:  # noqa: BLE001
                        pass
                return {"ok": False, "error": sanitize_error(exc, secrets=(effective_token,))}
            finally:
                conn_w.close()
            board_lane.committed()
            return {
                "ok": True,
                "connectionId": cid_arg,
                "label": next_label,
                "siteUrl": norm_url,
                "email": target_email,
                "accountName": account_name,
            }

    # Case 2 & Case 3: Validate URL (and fast-reject duplicate board-level connection) before outbound /myself.
    try:
        norm_url = normalize_site_url(clean_site_raw)
    except JiraSyncError as exc:
        return {"ok": False, "error": sanitize_error(exc, secrets=(clean_token,))}

    if not has_legacy_project and clean_email:
        conn_dup = board_store._connect_ui_cache_db()
        try:
            _ensure_ready_conn(conn_dup)
            dup_pre = conn_dup.execute(
                "SELECT connection_id FROM jira_configs WHERE site_url = ? AND LOWER(email) = ?",
                (norm_url, clean_email.lower()),
            ).fetchone()
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": sanitize_error(exc, secrets=(clean_token,))}
        finally:
            conn_dup.close()
        if dup_pre is not None:
            return {
                "ok": False,
                "error": "This account is already connected to this Jira site; edit the existing connection instead",
            }

    try:
        client = JiraClient(norm_url, clean_email, clean_token)
        myself = client.get_myself()
    except JiraSyncError as exc:
        return {"ok": False, "error": sanitize_error(exc, secrets=(clean_token,))}

    account_name = str(
        myself.get("displayName") or myself.get("emailAddress") or clean_email
    ).strip()
    now_ms = _now_ms()
    resolved_label = clean_label if clean_label else _default_label_for_site(norm_url)

    # Case 2: Board-level create (no project_id, no connection_id).
    if not has_legacy_project:
        with _CONFIG_LOCK:
            new_cid = f"jira_{uuid.uuid4().hex[:12]}"
            conn_pre = board_store._connect_ui_cache_db()
            try:
                _ensure_ready_conn(conn_pre)
                dup = conn_pre.execute(
                    "SELECT connection_id FROM jira_configs WHERE site_url = ? AND LOWER(email) = ?",
                    (norm_url, clean_email.lower()),
                ).fetchone()
            except Exception as exc:  # noqa: BLE001
                return {"ok": False, "error": sanitize_error(exc, secrets=(clean_token,))}
            finally:
                conn_pre.close()
            if dup is not None:
                return {
                    "ok": False,
                    "error": "This account is already connected to this Jira site; edit the existing connection instead",
                }
            try:
                save_connection_token(new_cid, clean_token)
            except JiraSyncError as exc:
                return {"ok": False, "error": sanitize_error(exc, secrets=(clean_token,))}

            conn_w = board_store._connect_ui_cache_db()
            try:
                _ensure_ready_conn(conn_w)
                conn_w.execute("BEGIN IMMEDIATE")
                dup2 = conn_w.execute(
                    "SELECT connection_id FROM jira_configs WHERE site_url = ? AND LOWER(email) = ?",
                    (norm_url, clean_email.lower()),
                ).fetchone()
                if dup2 is not None:
                    conn_w.rollback()
                    delete_connection_token(new_cid)
                    return {
                        "ok": False,
                        "error": "This account is already connected to this Jira site; edit the existing connection instead",
                    }
                conn_w.execute(
                    """
                    INSERT INTO jira_configs
                    (connection_id, label, site_url, email, account_name,
                     auth_state, auth_error, polling, last_sync_at_ms,
                     last_check_at_ms, last_successful_check_at_ms, last_error,
                     created_at_ms, updated_at_ms)
                    VALUES (?, ?, ?, ?, ?, 'ok', NULL, 1, NULL, ?, ?, NULL, ?, ?)
                    """,
                    (new_cid, resolved_label, norm_url, clean_email, account_name, now_ms, now_ms, now_ms, now_ms),
                )
                _emit_jira_connection_changed_conn(conn_w, connection_id=new_cid)
                conn_w.commit()
            except Exception as exc:  # noqa: BLE001
                conn_w.rollback()
                board_lane.discard()
                try:
                    delete_connection_token(new_cid)
                except Exception:  # noqa: BLE001
                    pass
                return {"ok": False, "error": sanitize_error(exc, secrets=(clean_token,))}
            finally:
                conn_w.close()
            board_lane.committed()
            return {
                "ok": True,
                "connectionId": new_cid,
                "label": resolved_label,
                "siteUrl": norm_url,
                "email": clean_email,
                "accountName": account_name,
            }

    # Case 3: Legacy per-project connect (projectId passed without connectionId).
    with _CONFIG_LOCK:
        with _project_lock(pid):
            target_cid = ""
            prev_token: str | None = None
            created_new_cid = False
            conn_w = board_store._connect_ui_cache_db()
            try:
                _ensure_ready_conn(conn_w)
                existing_link = _get_project_link_row(conn_w, pid)
                same_site_link = existing_link is not None and existing_link["siteUrl"] == norm_url
                if same_site_link and existing_link is not None:
                    target_cid = existing_link["connectionId"]
                else:
                    match_cfg = conn_w.execute(
                        "SELECT connection_id FROM jira_configs WHERE site_url = ? AND LOWER(email) = ?",
                        (norm_url, clean_email.lower()),
                    ).fetchone()
                    if match_cfg is not None and match_cfg[0]:
                        target_cid = str(match_cfg[0])
                    else:
                        target_cid = f"jira_{uuid.uuid4().hex[:12]}"
                        created_new_cid = True

                prev_token = load_connection_token(target_cid)
                save_connection_token(target_cid, clean_token)

                conn_w.execute("BEGIN IMMEDIATE")
                if existing_link is not None and not same_site_link:
                    # Switching Jira sites invalidates old issue keys for this project.
                    _clear_project_retry_backoffs_conn(conn_w, pid)
                    conn_w.execute("DELETE FROM jira_issue_links WHERE project_id = ?", (pid,))

                deleted_orphan_cid: str | None = None
                if created_new_cid:
                    conn_w.execute(
                        """
                        INSERT INTO jira_configs
                        (connection_id, label, site_url, email, account_name,
                         auth_state, auth_error, polling, last_sync_at_ms,
                         last_check_at_ms, last_successful_check_at_ms, last_error,
                         created_at_ms, updated_at_ms)
                        VALUES (?, ?, ?, ?, ?, 'ok', NULL, 1, NULL, ?, ?, NULL, ?, ?)
                        """,
                        (target_cid, resolved_label, norm_url, clean_email, account_name, now_ms, now_ms, now_ms, now_ms),
                    )
                else:
                    conn_w.execute(
                        """
                        UPDATE jira_configs
                        SET site_url = ?, email = ?, account_name = ?,
                            auth_state = 'ok', auth_error = NULL, last_error = NULL,
                            polling = 1, last_check_at_ms = ?, last_successful_check_at_ms = ?,
                            updated_at_ms = ?
                        WHERE connection_id = ?
                        """,
                        (norm_url, clean_email, account_name, now_ms, now_ms, now_ms, target_cid),
                    )

                if same_site_link and existing_link is not None:
                    conn_w.execute(
                        """
                        UPDATE jira_project_links
                        SET last_error = NULL, updated_at_ms = ?
                        WHERE project_id = ?
                        """,
                        (now_ms, pid),
                    )
                else:
                    old_cid = existing_link["connectionId"] if existing_link is not None else ""
                    conn_w.execute(
                        """
                        INSERT INTO jira_project_links
                        (project_id, connection_id, jira_project_key, jira_project_name,
                         status_mapping_json, cached_statuses_json, last_sync_at_ms, last_error,
                         last_pushed_count, last_pulled_count, total_pushed_count, total_pulled_count,
                         updated_at_ms)
                        VALUES (?, ?, '', '', '{}', '[]', NULL, NULL, 0, 0, 0, 0, ?)
                        ON CONFLICT(project_id) DO UPDATE SET
                            connection_id = excluded.connection_id,
                            jira_project_key = '',
                            jira_project_name = '',
                            status_mapping_json = '{}',
                            cached_statuses_json = '[]',
                            last_sync_at_ms = NULL,
                            last_error = NULL,
                            last_pushed_count = 0,
                            last_pulled_count = 0,
                            total_pushed_count = 0,
                            total_pulled_count = 0,
                            updated_at_ms = excluded.updated_at_ms
                        """,
                        (pid, target_cid, now_ms),
                    )
                    if old_cid and old_cid != target_cid:
                        rem = conn_w.execute(
                            "SELECT COUNT(*) FROM jira_project_links WHERE connection_id = ?",
                            (old_cid,),
                        ).fetchone()
                        if rem and int(rem[0] or 0) == 0:
                            conn_w.execute("DELETE FROM jira_configs WHERE connection_id = ?", (old_cid,))
                            deleted_orphan_cid = old_cid

                _emit_jira_connection_changed_conn(conn_w, pid, connection_id=target_cid)
                conn_w.commit()
                if deleted_orphan_cid:
                    try:
                        delete_connection_token(deleted_orphan_cid)
                    except Exception:  # noqa: BLE001
                        pass
            except Exception as exc:  # noqa: BLE001
                try:
                    conn_w.rollback()
                except Exception:  # noqa: BLE001
                    pass
                board_lane.discard()
                if target_cid:
                    try:
                        if prev_token is not None:
                            save_connection_token(target_cid, prev_token)
                        else:
                            delete_connection_token(target_cid)
                    except Exception:  # noqa: BLE001
                        pass
                return {"ok": False, "error": sanitize_error(exc, secrets=(clean_token,))}
            finally:
                conn_w.close()
            board_lane.committed()

    return {
        "ok": True,
        "connectionId": target_cid,
        "label": resolved_label,
        "accountName": account_name,
        "siteUrl": norm_url,
    }


def list_jira_projects(
    project_id: Any = None,
    *,
    connection_id: Any = None,
) -> dict[str, Any]:
    cid_arg = normalize_connection_id(connection_id)
    pid = normalize_project_id(project_id) if project_id is not None else ""
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        if cid_arg:
            cfg_row = _get_config_row(conn, cid_arg)
        else:
            link_row = _get_project_link_row(conn, pid)
            cfg_row = link_row
    finally:
        conn.close()
    if cfg_row is None:
        msg = "Jira connection not found" if cid_arg else "Jira is not connected for this project"
        return {"ok": False, "projects": [], "error": msg}
    cid = cfg_row["connectionId"]
    try:
        client = _client_for_config(cfg_row)
        projects = client.list_projects()
        if not projects:
            # Jira Cloud returns an empty project list when an API key has expired or been revoked.
            auth_ok, auth_msg = _verify_auth_still_valid(client)
            if not auth_ok:
                err_msg = auth_msg or KEY_INVALID_MESSAGE
                _record_auth_rejected(cid, err_msg, project_id=pid if not cid_arg else None)
                return {"ok": False, "projects": [], "error": err_msg, "tokenRejected": True}
        _record_auth_ok(cid, project_id=pid)
        return {"ok": True, "projects": projects}
    except JiraSyncError as exc:
        token_rejected = _is_token_rejected_error(exc)
        err_msg = str(exc)
        if not token_rejected and exc.status_code in (400, 403):
            try:
                auth_ok, auth_msg = _verify_auth_still_valid(_client_for_config(cfg_row))
                if not auth_ok:
                    token_rejected = True
                    err_msg = auth_msg or KEY_INVALID_MESSAGE
            except JiraSyncError:
                pass
        if token_rejected:
            _record_auth_rejected(cid, err_msg, project_id=pid if not cid_arg else None)
        else:
            _record_check_failed(cid, err_msg, project_id=pid if not cid_arg else None)
        return {"ok": False, "projects": [], "error": err_msg, "tokenRejected": token_rejected}


def list_jira_project_links(*, include_default: bool = False) -> dict[str, Any]:
    """List per-Lens-project Jira routing rows with shared-project warnings and counts."""
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        shared_map = _compute_shared_jira_projects_conn(conn)

        project_names: dict[str, str] = {}
        active_order: list[str] = []
        if _table_exists(conn, "projects"):
            for pid, pname, pstatus in conn.execute(
                "SELECT id, name, status FROM projects ORDER BY LOWER(name) ASC, id ASC"
            ).fetchall():
                spid = str(pid or "")
                project_names[spid] = str(pname or spid)
                if str(pstatus or "active").lower() != "archived":
                    active_order.append(spid)

        links_by_pid: dict[str, dict[str, Any]] = {}
        shared_receiver_by_key: dict[tuple[str, str], str] = {}
        if _table_exists(conn, "jira_project_links") and _table_exists(conn, "jira_configs"):
            for r in conn.execute(
                """
                SELECT l.project_id, l.connection_id, c.label, c.site_url, c.email, c.account_name,
                       l.jira_project_key, l.jira_project_name,
                       l.status_mapping_json, l.cached_statuses_json,
                       l.last_sync_at_ms, l.last_error,
                       l.last_pushed_count, l.last_pulled_count,
                       l.total_pushed_count, l.total_pulled_count,
                       c.auth_state, c.auth_error,
                       l.inbound_enabled, l.inbound_since_ms, l.inbound_receiver
                FROM jira_project_links l
                JOIN jira_configs c ON c.connection_id = l.connection_id
                """
            ).fetchall():
                spid = str(r[0] or "")
                cid = str(r[1] or "")
                site_url = str(r[3] or "")
                clabel = str(r[2] or "").strip() or _default_label_for_site(site_url)
                jkey = str(r[6] or "").strip()
                jname = str(r[7] or "").strip()
                smap = parse_status_mapping(r[8])
                cstats = parse_cached_statuses(r[9])
                auth_state = str(r[16] or "ok").strip()
                if auth_state not in ("ok", "token_rejected"):
                    auth_state = "ok"
                inbound_enabled = bool(r[18])
                inbound_since_ms = int(r[19]) if r[19] is not None else None
                inbound_receiver = bool(r[20])
                if cid and jkey and inbound_receiver:
                    shared_receiver_by_key[(cid, jkey.upper())] = spid
                links_by_pid[spid] = {
                    "connectionId": cid,
                    "connectionLabel": clabel,
                    "siteUrl": site_url,
                    "email": str(r[4] or ""),
                    "accountName": str(r[5] or ""),
                    "jiraProjectKey": jkey or None,
                    "jiraProjectName": jname or None,
                    "statusMapping": smap,
                    "statusMappingErrors": compute_status_mapping_errors(smap, cstats),
                    "lastSyncAt": int(r[10]) if r[10] is not None else None,
                    "lastError": str(r[11]) if r[11] else None,
                    "lastPushedCount": int(r[12] or 0),
                    "lastPulledCount": int(r[13] or 0),
                    "pushedCount": int(r[14] or 0),
                    "pulledCount": int(r[15] or 0),
                    "authState": auth_state,
                    "authError": str(r[17]) if r[17] else None,
                    "inboundEnabled": inbound_enabled,
                    "inboundSinceAt": inbound_since_ms,
                    "inboundReceiver": inbound_receiver,
                }

        issue_counts: dict[str, int] = {}
        if _table_exists(conn, "jira_issue_links"):
            for pid, cnt in conn.execute(
                "SELECT project_id, COUNT(*) FROM jira_issue_links WHERE issue_key <> '' GROUP BY project_id"
            ).fetchall():
                issue_counts[str(pid or "")] = int(cnt or 0)
    finally:
        conn.close()

    ordered_pids: list[str] = list(active_order)
    seen = set(ordered_pids)
    # Include any linked project (including archived or legacy "" default board when wired).
    for spid, ldata in sorted(links_by_pid.items()):
        if spid in seen:
            continue
        if spid == "" and not ldata["jiraProjectKey"] and not include_default:
            continue
        seen.add(spid)
        ordered_pids.append(spid)
    if include_default and "" not in seen:
        ordered_pids.append("")

    out_links: list[dict[str, Any]] = []
    for spid in ordered_pids:
        ldata = links_by_pid.get(spid)
        pname = project_names.get(spid) or ("Default board" if spid == "" else spid)
        if ldata is None or not ldata["jiraProjectKey"]:
            out_links.append(
                {
                    "projectId": spid,
                    "projectName": pname,
                    "connectionId": None,
                    "connectionLabel": None,
                    "siteUrl": None,
                    "email": None,
                    "accountName": None,
                    "authState": None,
                    "tokenRejected": False,
                    "jiraProjectKey": None,
                    "jiraProjectName": None,
                    "statusMapping": {},
                    "statusMappingErrors": [],
                    "lastSyncAt": None,
                    "lastError": None,
                    "pushedCount": 0,
                    "pulledCount": 0,
                    "linkedCount": 0,
                    "sharedJiraProjectWarning": False,
                    "sharedWithProjectIds": [],
                    "inboundEnabled": False,
                    "inboundSinceAt": None,
                    "inboundReceiver": False,
                    "sharedInboundReceiverProjectId": None,
                    "needsInboundReceiverChoice": False,
                }
            )
            continue
        cid = ldata["connectionId"]
        jkey = str(ldata["jiraProjectKey"] or "")
        tok_present = has_connection_token(cid)
        token_rejected = ldata["authState"] == "token_rejected" or not tok_present
        peers = [p for p in shared_map.get((cid, jkey.upper()), []) if p != spid]
        receiver_pid = shared_receiver_by_key.get((cid, jkey.upper()))
        out_links.append(
            {
                "projectId": spid,
                "projectName": pname,
                "connectionId": cid,
                "connectionLabel": ldata["connectionLabel"],
                "siteUrl": ldata["siteUrl"],
                "email": ldata["email"],
                "accountName": ldata["accountName"] or None,
                "authState": "token_rejected" if token_rejected else "ok",
                "tokenRejected": token_rejected,
                "jiraProjectKey": jkey,
                "jiraProjectName": ldata["jiraProjectName"] or jkey,
                "statusMapping": ldata["statusMapping"],
                "statusMappingErrors": ldata["statusMappingErrors"],
                "lastSyncAt": ldata["lastSyncAt"],
                "lastError": ldata["lastError"],
                "pushedCount": ldata["pushedCount"],
                "pulledCount": ldata["pulledCount"],
                "linkedCount": issue_counts.get(spid, 0),
                "sharedJiraProjectWarning": len(peers) > 0,
                "sharedWithProjectIds": peers,
                "inboundEnabled": ldata["inboundEnabled"],
                "inboundSinceAt": ldata["inboundSinceAt"],
                "inboundReceiver": ldata["inboundReceiver"],
                "sharedInboundReceiverProjectId": receiver_pid,
                "needsInboundReceiverChoice": len(peers) > 0 and receiver_pid is None,
            }
        )
    return {"ok": True, "links": out_links}


def link_jira_project(
    project_id: Any,
    *,
    connection_id: Any = None,
    jira_project_key: Any = None,
    jira_project_name: str | None = None,
    inbound_enabled: bool | None = None,
    inbound_receiver: bool | None = None,
) -> dict[str, Any]:
    """Wire a Lens project to (connectionId, jiraProjectKey), or unlink it when either is empty/null."""
    pid = normalize_project_id(project_id)
    cid = normalize_connection_id(connection_id)
    key = str(jira_project_key or "").strip().upper()

    # Unlink this project only (leaves the connection and all other linked projects intact).
    if not cid or not key:
        with _CONFIG_LOCK:
            with _project_lock(pid):
                with _POLL_STATE_LOCK:
                    _LAST_POLL_BY_PROJECT.pop(pid, None)
                conn = board_store._connect_ui_cache_db()
                try:
                    _ensure_ready_conn(conn)
                    conn.execute("BEGIN IMMEDIATE")
                    prev = _get_project_link_row(conn, pid)
                    prev_cid = prev["connectionId"] if prev is not None else ""
                    _clear_project_retry_backoffs_conn(conn, pid)
                    conn.execute("DELETE FROM jira_project_links WHERE project_id = ?", (pid,))
                    conn.execute("DELETE FROM jira_issue_links WHERE project_id = ?", (pid,))
                    _emit_jira_connection_changed_conn(conn, pid, connection_id=prev_cid)
                    conn.commit()
                except Exception as exc:  # noqa: BLE001
                    conn.rollback()
                    board_lane.discard()
                    return {"ok": False, "error": sanitize_error(exc)}
                finally:
                    conn.close()
                board_lane.committed()
        return {"ok": True, "projectId": pid, "linked": False}

    if not re.fullmatch(r"[A-Z][A-Z0-9_]{0,31}", key):
        return {"ok": False, "error": "Invalid Jira project key"}

    conn0 = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn0)
        cfg_row = _get_config_row(conn0, cid)
    finally:
        conn0.close()
    if cfg_row is None:
        return {"ok": False, "error": "Jira connection not found"}

    resolved_name = str(jira_project_name or "").strip()
    if not resolved_name:
        try:
            client = _client_for_config(cfg_row)
            for proj in client.list_projects():
                if proj["key"].upper() == key:
                    resolved_name = proj["name"]
                    break
        except JiraSyncError:
            resolved_name = ""
    if not resolved_name:
        resolved_name = key

    now_ms = _now_ms()
    shared_peers: list[str] = []
    final_inbound_enabled = False
    final_inbound_since_ms: int | None = None
    final_inbound_receiver = False
    shared_receiver_pid: str | None = None
    with _CONFIG_LOCK:
        with _project_lock(pid):
            conn = board_store._connect_ui_cache_db()
            try:
                _ensure_ready_conn(conn)
                conn.execute("BEGIN IMMEDIATE")
                live_cfg = _get_config_row(conn, cid)
                if live_cfg is None:
                    conn.rollback()
                    return {"ok": False, "error": "Jira connection not found"}
                prev_link = _get_project_link_row(conn, pid)
                prev_cid = prev_link["connectionId"] if prev_link is not None else ""
                prev_key = (prev_link["projectKey"] or "").upper() if prev_link is not None else ""
                changed_target = bool(
                    prev_link is not None
                    and ((prev_cid and prev_cid != cid) or (prev_key and prev_key != key))
                )
                prev_in_en = bool(prev_link["inboundEnabled"]) if (prev_link and not changed_target) else False
                prev_in_since = prev_link["inboundSinceAt"] if (prev_link and not changed_target) else None
                prev_in_recv = bool(prev_link["inboundReceiver"]) if (prev_link and not changed_target) else False

                eff_in_en = prev_in_en if inbound_enabled is None else bool(inbound_enabled)
                if eff_in_en and (not prev_in_en or prev_in_since is None):
                    eff_in_since: int | None = now_ms
                elif eff_in_en:
                    eff_in_since = prev_in_since
                else:
                    eff_in_since = None

                if changed_target:
                    _clear_project_retry_backoffs_conn(conn, pid)
                    conn.execute("DELETE FROM jira_issue_links WHERE project_id = ?", (pid,))
                    if prev_cid and prev_cid != cid and _table_exists(conn, "jira_person_links"):
                        conn.execute(
                            "DELETE FROM jira_person_links WHERE project_id = ? AND connection_id = ?",
                            (pid, prev_cid),
                        )
                    conn.execute(
                        """
                        INSERT INTO jira_project_links
                        (project_id, connection_id, jira_project_key, jira_project_name,
                         status_mapping_json, cached_statuses_json,
                         inbound_enabled, inbound_since_ms, inbound_receiver,
                         last_sync_at_ms, last_error,
                         last_pushed_count, last_pulled_count, total_pushed_count, total_pulled_count,
                         updated_at_ms)
                        VALUES (?, ?, ?, ?, '{}', '[]', ?, ?, 0, NULL, NULL, 0, 0, 0, 0, ?)
                        ON CONFLICT(project_id) DO UPDATE SET
                            connection_id = excluded.connection_id,
                            jira_project_key = excluded.jira_project_key,
                            jira_project_name = excluded.jira_project_name,
                            status_mapping_json = '{}',
                            cached_statuses_json = '[]',
                            inbound_enabled = excluded.inbound_enabled,
                            inbound_since_ms = excluded.inbound_since_ms,
                            inbound_receiver = 0,
                            last_sync_at_ms = NULL,
                            last_error = NULL,
                            last_pushed_count = 0,
                            last_pulled_count = 0,
                            total_pushed_count = 0,
                            total_pulled_count = 0,
                            updated_at_ms = excluded.updated_at_ms
                        """,
                        (pid, cid, key, resolved_name, 1 if eff_in_en else 0, eff_in_since, now_ms),
                    )
                else:
                    conn.execute(
                        """
                        INSERT INTO jira_project_links
                        (project_id, connection_id, jira_project_key, jira_project_name,
                         status_mapping_json, cached_statuses_json,
                         inbound_enabled, inbound_since_ms, inbound_receiver,
                         last_sync_at_ms, last_error,
                         last_pushed_count, last_pulled_count, total_pushed_count, total_pulled_count,
                         updated_at_ms)
                        VALUES (?, ?, ?, ?, '{}', '[]', ?, ?, ?, NULL, NULL, 0, 0, 0, 0, ?)
                        ON CONFLICT(project_id) DO UPDATE SET
                            connection_id = excluded.connection_id,
                            jira_project_key = excluded.jira_project_key,
                            jira_project_name = excluded.jira_project_name,
                            inbound_enabled = excluded.inbound_enabled,
                            inbound_since_ms = excluded.inbound_since_ms,
                            last_error = NULL,
                            updated_at_ms = excluded.updated_at_ms
                        """,
                        (
                            pid,
                            cid,
                            key,
                            resolved_name,
                            1 if eff_in_en else 0,
                            eff_in_since,
                            1 if prev_in_recv else 0,
                            now_ms,
                        ),
                    )

                shared_map = _compute_shared_jira_projects_conn(conn)
                shared_peers = [p for p in shared_map.get((cid, key), []) if p != pid]

                if inbound_receiver is True:
                    # Atomically make `pid` the sole inbound receiver for (cid, key).
                    conn.execute(
                        """
                        UPDATE jira_project_links
                        SET inbound_receiver = CASE WHEN project_id = ? THEN 1 ELSE 0 END,
                            updated_at_ms = ?
                        WHERE connection_id = ? AND UPPER(jira_project_key) = ?
                        """,
                        (pid, now_ms, cid, key),
                    )
                    eff_in_recv = True
                elif inbound_receiver is False:
                    conn.execute(
                        "UPDATE jira_project_links SET inbound_receiver = 0, updated_at_ms = ? WHERE project_id = ?",
                        (now_ms, pid),
                    )
                    eff_in_recv = False
                elif eff_in_en and not shared_peers:
                    # Sole Lens project linked to this Jira project automatically receives new tickets when enabled.
                    conn.execute(
                        "UPDATE jira_project_links SET inbound_receiver = 1, updated_at_ms = ? WHERE project_id = ?",
                        (now_ms, pid),
                    )
                    eff_in_recv = True
                else:
                    eff_in_recv = prev_in_recv

                recv_row = conn.execute(
                    """
                    SELECT project_id FROM jira_project_links
                    WHERE connection_id = ? AND UPPER(jira_project_key) = ? AND inbound_receiver = 1
                    LIMIT 1
                    """,
                    (cid, key),
                ).fetchone()
                shared_receiver_pid = str(recv_row[0]) if recv_row is not None else None

                conn.execute(
                    "UPDATE jira_configs SET polling = 1, updated_at_ms = ? WHERE connection_id = ?",
                    (now_ms, cid),
                )
                final_inbound_enabled = eff_in_en
                final_inbound_since_ms = eff_in_since
                final_inbound_receiver = eff_in_recv
                _emit_jira_connection_changed_conn(conn, pid, connection_id=cid)
                conn.commit()
            except Exception as exc:  # noqa: BLE001
                conn.rollback()
                board_lane.discard()
                return {"ok": False, "error": sanitize_error(exc)}
            finally:
                conn.close()
            board_lane.committed()

    from lens.domains.board.scheduler import wake_board_scheduler

    wake_board_scheduler()
    return {
        "ok": True,
        "projectId": pid,
        "linked": True,
        "connectionId": cid,
        "jiraProjectKey": key,
        "jiraProjectName": resolved_name,
        "projectKey": key,
        "projectName": resolved_name,
        "sharedJiraProjectWarning": len(shared_peers) > 0,
        "sharedWithProjectIds": shared_peers,
        "inboundEnabled": final_inbound_enabled,
        "inboundSinceAt": final_inbound_since_ms,
        "inboundReceiver": final_inbound_receiver,
        "sharedInboundReceiverProjectId": shared_receiver_pid,
        "needsInboundReceiverChoice": len(shared_peers) > 0 and shared_receiver_pid is None,
    }


def set_jira_inbound_settings(
    project_id: Any,
    *,
    inbound_enabled: bool | None = None,
    inbound_receiver: bool | None = None,
) -> dict[str, Any]:
    """Update inbound Jira -> Lens import switch and shared-project receiver choice."""
    pid = normalize_project_id(project_id)
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        existing = _get_project_link_row(conn, pid)
    finally:
        conn.close()
    if existing is None or not existing["projectKey"]:
        return {"ok": False, "error": "Jira project is not linked"}
    return link_jira_project(
        pid,
        connection_id=existing["connectionId"],
        jira_project_key=existing["projectKey"],
        jira_project_name=existing["projectName"],
        inbound_enabled=inbound_enabled,
        inbound_receiver=inbound_receiver,
    )


def list_jira_statuses(
    project_id: Any = None,
    *,
    connection_id: Any = None,
    jira_project_key: Any = None,
) -> dict[str, Any]:
    """Fetch and cache a Jira project's workflow statuses.

    Accepts either:
    - ``project_id`` (resolves the Lens project's saved link and updates its cached statuses), OR
    - ``connection_id`` + ``jira_project_key`` (pre-save lookup before linking a Lens project).
    """
    cid_arg = normalize_connection_id(connection_id)
    jkey_arg = str(jira_project_key or "").strip().upper()

    if cid_arg:
        if not jkey_arg:
            return {"ok": False, "statuses": [], "error": "jiraProjectKey is required when connectionId is provided"}
        conn = board_store._connect_ui_cache_db()
        try:
            _ensure_ready_conn(conn)
            cfg_row = _get_config_row(conn, cid_arg)
        finally:
            conn.close()
        if cfg_row is None:
            return {"ok": False, "statuses": [], "error": "Jira connection not found"}
        try:
            client = _client_for_config(cfg_row)
            statuses = client.list_project_statuses(jkey_arg)
            if not statuses:
                auth_ok, auth_msg = _verify_auth_still_valid(client, project_key=jkey_arg)
                if not auth_ok:
                    err_msg = auth_msg or KEY_INVALID_MESSAGE
                    _record_auth_rejected(cid_arg, err_msg)
                    return {"ok": False, "statuses": [], "error": err_msg, "tokenRejected": True}
        except JiraSyncError as exc:
            token_rejected = _is_token_rejected_error(exc)
            err_msg = str(exc)
            if not token_rejected and exc.status_code in (400, 403, 404):
                try:
                    auth_ok, auth_msg = _verify_auth_still_valid(_client_for_config(cfg_row), project_key=jkey_arg)
                    if not auth_ok:
                        token_rejected = True
                        err_msg = auth_msg or KEY_INVALID_MESSAGE
                except JiraSyncError:
                    pass
            if token_rejected:
                _record_auth_rejected(cid_arg, err_msg)
            else:
                _record_check_failed(cid_arg, err_msg)
            return {"ok": False, "statuses": [], "error": err_msg, "tokenRejected": token_rejected}
        _record_auth_ok(cid_arg)
        return {"ok": True, "statuses": statuses}

    pid = normalize_project_id(project_id)
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        conn_row = _get_project_link_row(conn, pid)
    finally:
        conn.close()
    if conn_row is None:
        return {"ok": False, "statuses": [], "error": "Jira is not connected for this project"}
    project_key = conn_row["projectKey"]
    cid = conn_row["connectionId"]
    if not project_key:
        return {"ok": False, "statuses": [], "error": "Select a Jira project before listing statuses"}
    try:
        client = _client_for_config(conn_row)
        statuses = client.list_project_statuses(project_key)
        if not statuses:
            auth_ok, auth_msg = _verify_auth_still_valid(client, project_key=project_key)
            if not auth_ok:
                err_msg = auth_msg or KEY_INVALID_MESSAGE
                _record_auth_rejected(cid, err_msg, project_id=pid)
                return {"ok": False, "statuses": [], "error": err_msg, "tokenRejected": True}
    except JiraSyncError as exc:
        token_rejected = _is_token_rejected_error(exc)
        err_msg = str(exc)
        if not token_rejected and exc.status_code in (400, 403, 404):
            try:
                auth_ok, auth_msg = _verify_auth_still_valid(_client_for_config(conn_row), project_key=project_key)
                if not auth_ok:
                    token_rejected = True
                    err_msg = auth_msg or KEY_INVALID_MESSAGE
            except JiraSyncError:
                pass
        if token_rejected:
            _record_auth_rejected(cid, err_msg, project_id=pid)
        else:
            _record_check_failed(cid, err_msg, project_id=pid)
        return {"ok": False, "statuses": [], "error": err_msg, "tokenRejected": token_rejected}

    now_ms = _now_ms()
    cached_json = json.dumps(statuses, separators=(",", ":"))
    emit_needed = False
    with _project_lock(pid):
        conn_w = board_store._connect_ui_cache_db()
        try:
            _ensure_ready_conn(conn_w)
            conn_w.execute("BEGIN IMMEDIATE")
            live = _get_project_link_row(conn_w, pid)
            if live is not None and live["connectionId"] == cid and live["projectKey"] == project_key:
                prev_errors = compute_status_mapping_errors(live["statusMapping"], live["cachedStatuses"])
                next_errors = compute_status_mapping_errors(live["statusMapping"], statuses)
                changed = (
                    live["cachedStatuses"] != statuses
                    or live["authState"] == "token_rejected"
                    or prev_errors != next_errors
                )
                conn_w.execute(
                    """
                    UPDATE jira_project_links
                    SET cached_statuses_json = ?, updated_at_ms = ?
                    WHERE project_id = ?
                    """,
                    (cached_json, now_ms, pid),
                )
                conn_w.execute(
                    """
                    UPDATE jira_configs
                    SET auth_state = 'ok', auth_error = NULL,
                        last_check_at_ms = ?, last_successful_check_at_ms = ?, updated_at_ms = ?
                    WHERE connection_id = ?
                    """,
                    (now_ms, now_ms, now_ms, cid),
                )
                if changed:
                    _emit_jira_connection_changed_conn(conn_w, pid, connection_id=cid)
                    emit_needed = True
            conn_w.commit()
        except BaseException:
            conn_w.rollback()
            board_lane.discard()
            raise
        finally:
            conn_w.close()
    if emit_needed:
        board_lane.committed()
    return {"ok": True, "statuses": statuses}


def set_jira_status_mapping(
    project_id: Any,
    *,
    status_mapping: Any,
) -> dict[str, Any]:
    """Validate and save per-project Lens status -> Jira status ID mapping."""
    pid = normalize_project_id(project_id)
    if not isinstance(status_mapping, dict):
        return {"ok": False, "error": "statusMapping must be an object mapping Lens status keys to Jira status IDs"}

    clean_map: dict[str, str] = {}
    for raw_key, raw_val in status_mapping.items():
        key = str(raw_key or "").strip().lower()
        if not key or not _LENS_STATUS_KEY_RE.fullmatch(key):
            return {"ok": False, "error": f"Invalid Lens status key: {raw_key!r}"}
        if raw_val is None:
            continue
        if not isinstance(raw_val, (str, int)) or isinstance(raw_val, bool):
            return {"ok": False, "error": f"Invalid Jira status id for {key}"}
        val = str(raw_val).strip()
        if not val:
            continue
        clean_map[key] = val

    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        conn_row = _get_project_link_row(conn, pid)
    finally:
        conn.close()
    if conn_row is None:
        return {"ok": False, "error": "Jira is not connected for this project"}
    project_key = conn_row["projectKey"]
    cid = conn_row["connectionId"]
    if not project_key:
        return {"ok": False, "error": "Select a Jira project before setting status mapping"}

    try:
        client = _client_for_config(conn_row)
        statuses = client.list_project_statuses(project_key)
    except JiraSyncError as exc:
        if _is_token_rejected_error(exc):
            _record_auth_rejected(cid, str(exc), project_id=pid)
        return {"ok": False, "error": str(exc)}

    valid_ids = {s["id"] for s in statuses}
    invalid = [sid for sid in clean_map.values() if sid not in valid_ids]
    if invalid:
        bad_list = ", ".join(sorted(set(invalid)))
        return {
            "ok": False,
            "error": f"Unknown Jira status id(s) for {project_key}: {bad_list}",
        }

    now_ms = _now_ms()
    mapping_json = json.dumps(clean_map, separators=(",", ":"), sort_keys=True)
    cached_json = json.dumps(statuses, separators=(",", ":"))
    with _project_lock(pid):
        conn_w = board_store._connect_ui_cache_db()
        try:
            _ensure_ready_conn(conn_w)
            conn_w.execute("BEGIN IMMEDIATE")
            live = _get_project_link_row(conn_w, pid)
            if live is None:
                conn_w.rollback()
                return {"ok": False, "error": "Jira is not connected for this project"}
            if live["connectionId"] != cid or live["projectKey"] != project_key:
                conn_w.rollback()
                return {"ok": False, "error": "Jira project changed while saving status mapping; retry"}
            conn_w.execute(
                """
                UPDATE jira_project_links
                SET status_mapping_json = ?, cached_statuses_json = ?, updated_at_ms = ?
                WHERE project_id = ?
                """,
                (mapping_json, cached_json, now_ms, pid),
            )
            conn_w.execute(
                """
                UPDATE jira_configs
                SET auth_state = 'ok', auth_error = NULL,
                    last_check_at_ms = ?, last_successful_check_at_ms = ?, updated_at_ms = ?
                WHERE connection_id = ?
                """,
                (now_ms, now_ms, now_ms, cid),
            )
            _emit_jira_connection_changed_conn(conn_w, pid, connection_id=cid)
            conn_w.commit()
        except Exception as exc:  # noqa: BLE001
            conn_w.rollback()
            board_lane.discard()
            return {"ok": False, "error": sanitize_error(exc)}
        finally:
            conn_w.close()
        board_lane.committed()

    return {
        "ok": True,
        "statusMapping": clean_map,
        "statusMappingErrors": [],
    }


def list_jira_assignable_users(
    project_id: Any = None,
    *,
    connection_id: Any = None,
    jira_project_key: str | None = None,
    query: str = "",
) -> dict[str, Any]:
    """Fetch assignable Jira Cloud users for a project's linked Jira project (no email stored/returned)."""
    cid_arg = normalize_connection_id(connection_id)
    key_arg = str(jira_project_key or "").strip().upper()
    pid = normalize_project_id(project_id)

    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        if cid_arg:
            cfg_row = _get_config_row(conn, cid_arg)
            if cfg_row is None:
                return {"ok": False, "error": "Jira connection not found", "users": []}
            project_key = key_arg
            if not project_key and pid:
                lrow = _get_project_link_row(conn, pid)
                if lrow is not None and lrow["connectionId"] == cid_arg:
                    project_key = lrow["projectKey"]
        else:
            lrow = _get_project_link_row(conn, pid)
            if lrow is None:
                return {"ok": False, "error": "Jira is not connected for this project", "users": []}
            cfg_row = lrow
            project_key = key_arg or lrow["projectKey"]
    finally:
        conn.close()

    if not project_key:
        return {"ok": False, "error": "Select a Jira project before listing users", "users": []}

    try:
        client = _client_for_config(cfg_row)
        users = client.search_assignable_users(project_key, query=str(query or "").strip())
    except JiraSyncError as exc:
        err_msg = str(exc)
        if _is_token_rejected_error(exc):
            _record_auth_rejected(cfg_row["connectionId"], err_msg, project_id=pid if not cid_arg else None)
            return {"ok": False, "error": err_msg, "tokenRejected": True, "users": []}
        if exc.status_code in (400, 403, 404):
            try:
                auth_ok, auth_msg = _verify_auth_still_valid(_client_for_config(cfg_row), project_key=project_key)
                if not auth_ok:
                    _record_auth_rejected(
                        cfg_row["connectionId"],
                        auth_msg or KEY_INVALID_MESSAGE,
                        project_id=pid if not cid_arg else None,
                    )
                    return {
                        "ok": False,
                        "error": auth_msg or KEY_INVALID_MESSAGE,
                        "tokenRejected": True,
                        "users": [],
                    }
            except JiraSyncError:
                pass
        return {"ok": False, "error": err_msg, "users": []}

    return {"ok": True, "users": users, "projectKey": project_key}


def _load_project_people_view_conn(conn: Any, pid: str) -> dict[str, Any]:
    clean_pid = normalize_project_id(pid)
    link_row = _get_project_link_row(conn, clean_pid)
    active_cid = link_row["connectionId"] if link_row is not None else ""
    links_by_person: dict[str, dict[str, str]] = {}
    if active_cid and _table_exists(conn, "jira_person_links"):
        for lr in conn.execute(
            """
            SELECT person_id, jira_account_id, jira_display_name, jira_avatar_url
            FROM jira_person_links
            WHERE project_id = ? AND connection_id = ?
            """,
            (clean_pid, active_cid),
        ).fetchall():
            links_by_person[str(lr[0])] = {
                "jiraAccountId": str(lr[1] or "").strip(),
                "jiraDisplayName": str(lr[2] or "").strip(),
                "jiraAvatarUrl": str(lr[3] or "").strip(),
            }
    you_link = links_by_person.get("you")
    you_entry = {
        "personId": "you",
        "name": "You",
        "kind": "member",
        "jiraLinked": bool(you_link and you_link["jiraAccountId"]),
        "jiraAccountId": you_link["jiraAccountId"] if you_link else "",
        "jiraDisplayName": you_link["jiraDisplayName"] if you_link else "",
        "jiraAvatarUrl": you_link["jiraAvatarUrl"] if you_link else "",
    }
    people: list[dict[str, Any]] = []
    if _table_exists(conn, "project_people"):
        rows = conn.execute(
            """
            SELECT person_id, name, kind, created_at_ms, updated_at_ms
            FROM project_people
            WHERE project_id = ?
            ORDER BY LOWER(name) ASC, person_id ASC
            """,
            (clean_pid,),
        ).fetchall()
        for r in rows:
            person_id = str(r[0] or "").strip()
            if not person_id or person_id == "you":
                continue
            jlink = links_by_person.get(person_id)
            people.append(
                {
                    "personId": person_id,
                    "name": str(r[1] or "").strip(),
                    "kind": str(r[2] or "contact"),
                    "jiraLinked": bool(jlink and jlink["jiraAccountId"]),
                    "jiraAccountId": jlink["jiraAccountId"] if jlink else "",
                    "jiraDisplayName": jlink["jiraDisplayName"] if jlink else "",
                    "jiraAvatarUrl": jlink["jiraAvatarUrl"] if jlink else "",
                    "createdAt": int(r[3] or 0),
                    "updatedAt": int(r[4] or 0),
                }
            )
    return {
        "ok": True,
        "projectId": clean_pid,
        "jiraConnected": bool(active_cid and link_row and link_row["projectKey"]),
        "connectionId": active_cid or None,
        "you": you_entry,
        "people": people,
    }


def list_project_people(project_id: Any) -> dict[str, Any]:
    """List a project's people (stored with the project) and their active Jira account links."""
    pid = normalize_project_id(project_id)
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        return _load_project_people_view_conn(conn, pid)
    finally:
        conn.close()


def _validate_person_name(raw_name: Any) -> str:
    clean = " ".join(str(raw_name or "").strip().split())
    if not clean:
        raise ValueError("Person name is required")
    if len(clean) > 120:
        raise ValueError("Person name must be 120 characters or fewer")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in clean):
        raise ValueError("Person name contains invalid characters")
    return clean


def _validate_safe_avatar_url(raw_url: Any) -> str:
    from lens.domains.board.jira_format import _safe_web_url

    return _safe_web_url(raw_url, require_https=True)


def upsert_project_person(
    project_id: Any,
    *,
    person_id: str | None = None,
    name: str | None = None,
    kind: str = "contact",
) -> dict[str, Any]:
    """Add or rename a person (contact or member) on a project (independent of Jira)."""
    pid = normalize_project_id(project_id)
    if not pid:
        return {"ok": False, "error": "projectId is required"}
    clean_kind = str(kind or "contact").strip().lower()
    if clean_kind not in ("contact", "member"):
        clean_kind = "contact"
    try:
        clean_name = _validate_person_name(name)
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}

    clean_person_id = str(person_id or "").strip()
    if clean_person_id == "you":
        return {"ok": False, "error": "Cannot overwrite the local operator entry"}
    if clean_person_id and not _PERSON_ID_RE.fullmatch(clean_person_id):
        return {"ok": False, "error": "Invalid person id"}
    if not clean_person_id:
        clean_person_id = f"p_{uuid.uuid4().hex[:12]}"

    now_ms = _now_ms()
    with _project_lock(pid):
        conn = board_store._connect_ui_cache_db()
        try:
            _ensure_ready_conn(conn)
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                INSERT INTO project_people (project_id, person_id, name, kind, created_at_ms, updated_at_ms)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(project_id, person_id) DO UPDATE SET
                    name = excluded.name,
                    kind = excluded.kind,
                    updated_at_ms = excluded.updated_at_ms
                """,
                (pid, clean_person_id, clean_name, clean_kind, now_ms, now_ms),
            )
            board_lane.stage(
                conn,
                "jira",
                f"people:{pid}",
                {"kind": "jira", "projectId": pid, "people": True},
            )
            view = _load_project_people_view_conn(conn, pid)
            conn.commit()
        except Exception as exc:  # noqa: BLE001
            conn.rollback()
            board_lane.discard()
            return {"ok": False, "error": sanitize_error(exc)}
        finally:
            conn.close()
        board_lane.committed()
    return {**view, "personId": clean_person_id}


def _claim_unassigned_tickets_for_linked_person_conn(
    conn: Any,
    *,
    pid: str,
    cid: str,
    person_id: str,
    jira_account_id: str,
    now_ms: int,
) -> list[str]:
    """When a Jira account is linked to ``person_id``, immediately assign any unassigned linked
    tickets in ``pid`` whose Jira issue is already assigned to ``jira_account_id``."""
    rows = conn.execute(
        """
        SELECT l.item_id, l.issue_key
        FROM jira_issue_links l
        JOIN board_items b ON b.id = l.item_id
        WHERE l.project_id = ? AND l.connection_id = ?
          AND l.remote_assignee_account_id = ?
          AND l.conflict_json = ''
          AND (b.owner = '' OR LOWER(b.owner) = 'unassigned')
        """,
        (pid, cid, jira_account_id),
    ).fetchall()
    claimed: list[str] = []
    for item_id, _issue_key in rows:
        iid = str(item_id)
        _apply_local_item_fields_conn(
            conn,
            item_id=iid,
            set_owner=True,
            owner=person_id,
            now_ms=now_ms,
        )
        live_item = _load_item_for_sync_conn(conn, iid)
        new_hash = (
            _compute_payload_hash(
                live_item,
                owner_is_person=True,
                jira_assignee_account_id=jira_account_id,
            )
            if live_item is not None
            else ""
        )
        conn.execute(
            """
            UPDATE jira_issue_links
            SET base_owner = ?, base_assignee_account_id = ?,
                last_pushed_hash = CASE WHEN ? <> '' THEN ? ELSE last_pushed_hash END,
                updated_at_ms = ?
            WHERE item_id = ?
            """,
            (person_id, jira_account_id, new_hash, new_hash, now_ms, iid),
        )
        _emit_board_item_changed_conn(conn, iid)
        claimed.append(iid)
    return claimed


def _queue_person_owned_tickets_for_push_conn(
    conn: Any,
    *,
    pid: str,
    cid: str,
    person_id: str,
    jira_account_id: str,
    now_ms: int,
) -> int:
    """Queue linked tickets owned by ``person_id`` whose Jira assignee does not yet match."""
    if person_id == "you":
        rows = conn.execute(
            """
            SELECT l.item_id
            FROM jira_issue_links l
            JOIN board_items b ON b.id = l.item_id
            WHERE l.project_id = ? AND l.connection_id = ?
              AND l.conflict_json = ''
              AND l.remote_assignee_account_id <> ?
              AND LOWER(b.owner) IN ('you', 'me', 'operator')
            """,
            (pid, cid, jira_account_id),
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT l.item_id
            FROM jira_issue_links l
            JOIN board_items b ON b.id = l.item_id
            WHERE l.project_id = ? AND l.connection_id = ?
              AND l.conflict_json = ''
              AND l.remote_assignee_account_id <> ?
              AND b.owner = ?
            """,
            (pid, cid, jira_account_id, person_id),
        ).fetchall()
    count = 0
    for (item_id,) in rows:
        conn.execute(
            """
            UPDATE jira_issue_links
            SET sync_state = 'pending', pending_push = 1, updated_at_ms = ?
            WHERE item_id = ? AND conflict_json = ''
            """,
            (now_ms, str(item_id)),
        )
        _emit_board_item_changed_conn(conn, str(item_id))
        count += 1
    return count


def link_jira_person(
    project_id: Any,
    *,
    person_id: str | None = None,
    jira_account_id: str | None = None,
    jira_display_name: str | None = None,
    jira_avatar_url: str | None = None,
    person_name: str | None = None,
    person_kind: str = "contact",
) -> dict[str, Any]:
    """Link (or unlink when ``jira_account_id`` is empty/None) a project person to a Jira account.

    If ``person_id`` is omitted and ``person_name`` is supplied while linking, creates a new
    ``project_people`` contact and links it atomically (used when linking an unknown Jira assignee).
    Unlinking removes ONLY the Jira link — the person stays in ``project_people`` and tickets keep
    their owner in Lens.
    """
    pid = normalize_project_id(project_id)
    if not pid:
        return {"ok": False, "error": "projectId is required"}
    clean_acc = str(jira_account_id or "").strip()[:128]
    clean_pid_arg = str(person_id or "").strip()
    if clean_pid_arg and clean_pid_arg.lower() in _OPERATOR_PERSON_IDS:
        clean_pid_arg = "you"
    if clean_pid_arg and clean_pid_arg != "you" and not _PERSON_ID_RE.fullmatch(clean_pid_arg):
        return {"ok": False, "error": "Invalid person id"}

    now_ms = _now_ms()
    with _project_lock(pid):
        conn = board_store._connect_ui_cache_db()
        try:
            _ensure_ready_conn(conn)
            conn.execute("BEGIN IMMEDIATE")
            link_row = _get_project_link_row(conn, pid)
            if not clean_acc:
                # Unlink only — preserve the person in project_people and keep ticket owners intact.
                if not clean_pid_arg:
                    conn.rollback()
                    return {"ok": False, "error": "personId is required to unlink"}
                conn.execute(
                    "DELETE FROM jira_person_links WHERE project_id = ? AND person_id = ?",
                    (pid, clean_pid_arg),
                )
                board_lane.stage(
                    conn,
                    "jira",
                    f"people:{pid}",
                    {"kind": "jira", "projectId": pid, "people": True},
                )
                view = _load_project_people_view_conn(conn, pid)
                conn.commit()
                resolved_person_id = clean_pid_arg
            else:
                if link_row is None or not link_row["projectKey"]:
                    conn.rollback()
                    return {"ok": False, "error": "Jira is not connected for this project"}
                cid = link_row["connectionId"]
                target_person_id = clean_pid_arg
                if not target_person_id:
                    try:
                        clean_name = _validate_person_name(person_name or jira_display_name)
                    except ValueError as exc:
                        conn.rollback()
                        return {"ok": False, "error": str(exc)}
                    clean_kind = str(person_kind or "contact").strip().lower()
                    if clean_kind not in ("contact", "member"):
                        clean_kind = "contact"
                    target_person_id = f"p_{uuid.uuid4().hex[:12]}"
                    conn.execute(
                        """
                        INSERT INTO project_people (project_id, person_id, name, kind, created_at_ms, updated_at_ms)
                        VALUES (?, ?, ?, ?, ?, ?)
                        """,
                        (pid, target_person_id, clean_name, clean_kind, now_ms, now_ms),
                    )
                elif target_person_id != "you":
                    exists = conn.execute(
                        "SELECT 1 FROM project_people WHERE project_id = ? AND person_id = ?",
                        (pid, target_person_id),
                    ).fetchone()
                    if exists is None:
                        conn.rollback()
                        return {"ok": False, "error": "Person not found in this project"}

                conflict_row = conn.execute(
                    """
                    SELECT l.person_id, COALESCE(p.name, CASE WHEN l.person_id = 'you' THEN 'You' ELSE l.person_id END)
                    FROM jira_person_links l
                    LEFT JOIN project_people p ON p.project_id = l.project_id AND p.person_id = l.person_id
                    WHERE l.project_id = ? AND l.connection_id = ? AND l.jira_account_id = ? AND l.person_id <> ?
                    LIMIT 1
                    """,
                    (pid, cid, clean_acc, target_person_id),
                ).fetchone()
                if conflict_row is not None:
                    other_name = str(conflict_row[1] or "another person").strip()
                    conn.rollback()
                    return {
                        "ok": False,
                        "error": f"That Jira account is already linked to {other_name}.",
                    }

                clean_disp = str(jira_display_name or "").strip()[:200]
                clean_avatar = _validate_safe_avatar_url(jira_avatar_url)
                conn.execute(
                    """
                    INSERT INTO jira_person_links
                    (project_id, person_id, connection_id, jira_account_id, jira_display_name, jira_avatar_url, updated_at_ms)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(project_id, person_id) DO UPDATE SET
                        connection_id = excluded.connection_id,
                        jira_account_id = excluded.jira_account_id,
                        jira_display_name = excluded.jira_display_name,
                        jira_avatar_url = excluded.jira_avatar_url,
                        updated_at_ms = excluded.updated_at_ms
                    """,
                    (pid, target_person_id, cid, clean_acc, clean_disp, clean_avatar, now_ms),
                )
                _claim_unassigned_tickets_for_linked_person_conn(
                    conn,
                    pid=pid,
                    cid=cid,
                    person_id=target_person_id,
                    jira_account_id=clean_acc,
                    now_ms=now_ms,
                )
                _queue_person_owned_tickets_for_push_conn(
                    conn,
                    pid=pid,
                    cid=cid,
                    person_id=target_person_id,
                    jira_account_id=clean_acc,
                    now_ms=now_ms,
                )
                board_lane.stage(
                    conn,
                    "jira",
                    f"people:{pid}",
                    {"kind": "jira", "projectId": pid, "people": True},
                )
                view = _load_project_people_view_conn(conn, pid)
                conn.commit()
                resolved_person_id = target_person_id
        except Exception as exc:  # noqa: BLE001
            conn.rollback()
            board_lane.discard()
            return {"ok": False, "error": sanitize_error(exc)}
        finally:
            conn.close()
        board_lane.committed()
    return {**view, "personId": resolved_person_id}


def set_jira_project(
    project_id: Any,
    *,
    project_key: str,
    project_name: str | None = None,
) -> dict[str, Any]:
    """Legacy adapter: bind a Lens project to a Jira project key using its current connection."""
    pid = normalize_project_id(project_id)
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        link_row = _get_project_link_row(conn, pid)
        cid = link_row["connectionId"] if link_row is not None else ""
        if not cid:
            configs = _list_config_rows(conn)
            if len(configs) == 1:
                cid = configs[0]["connectionId"]
    finally:
        conn.close()
    if not cid:
        return {"ok": False, "error": "Jira is not connected for this project"}
    res = link_jira_project(
        pid,
        connection_id=cid,
        jira_project_key=project_key,
        jira_project_name=project_name,
    )
    if not res.get("ok"):
        return res
    return {
        "ok": True,
        "connectionId": cid,
        "projectKey": res["jiraProjectKey"],
        "projectName": res["jiraProjectName"],
    }


def get_jira_disconnect_impact(connection_id: Any) -> dict[str, Any]:
    """Read-only impact preview before disconnecting a board-level Jira connection."""
    cid = normalize_connection_id(connection_id)
    if not cid:
        return {"ok": False, "error": "Jira connection id is required"}
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        cfg = _get_config_row(conn, cid)
        if cfg is None:
            return {"ok": False, "error": "Jira connection not found"}
        proj_rows = conn.execute(
            """
            SELECT project_id FROM jira_project_links
            WHERE connection_id = ? AND jira_project_key <> ''
            ORDER BY project_id ASC
            """,
            (cid,),
        ).fetchall()
        project_ids = [str(r[0] or "") for r in proj_rows]
        all_pids_rows = conn.execute(
            "SELECT project_id FROM jira_project_links WHERE connection_id = ?",
            (cid,),
        ).fetchall()
        all_pids = [str(r[0] or "") for r in all_pids_rows]
        linked_ticket_count = 0
        if _table_exists(conn, "jira_issue_links"):
            if all_pids:
                placeholders = ",".join("?" for _ in all_pids)
                lrow = conn.execute(
                    f"""
                    SELECT COUNT(*) FROM jira_issue_links
                    WHERE issue_key <> '' AND (connection_id = ? OR project_id IN ({placeholders}))
                    """,
                    [cid, *all_pids],
                ).fetchone()
            else:
                lrow = conn.execute(
                    "SELECT COUNT(*) FROM jira_issue_links WHERE issue_key <> '' AND connection_id = ?",
                    (cid,),
                ).fetchone()
            linked_ticket_count = int(lrow[0] or 0) if lrow else 0
    finally:
        conn.close()
    return {
        "ok": True,
        "connectionId": cid,
        "projectIds": project_ids,
        "linkedTicketCount": linked_ticket_count,
    }


def disconnect_jira(
    project_id: Any = None,
    *,
    connection_id: Any = None,
) -> dict[str, Any]:
    """Disconnect a board-level Jira connection (or legacy per-project disconnect)."""
    cid_arg = normalize_connection_id(connection_id)
    if cid_arg:
        with _CONFIG_LOCK:
            conn = board_store._connect_ui_cache_db()
            try:
                _ensure_ready_conn(conn)
                conn.execute("BEGIN IMMEDIATE")
                cfg = _get_config_row(conn, cid_arg)
                if cfg is None:
                    conn.rollback()
                    return {"ok": False, "error": "Jira connection not found"}
                linked_pids = sorted(
                    str(r[0] or "")
                    for r in conn.execute(
                        "SELECT project_id FROM jira_project_links WHERE connection_id = ?",
                        (cid_arg,),
                    ).fetchall()
                )
                if _table_exists(conn, "jira_seen_issues") and cfg.get("siteUrl"):
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO jira_seen_issues
                        (site_url, issue_id, issue_key, item_id, project_id, origin, created_at_ms)
                        SELECT ?, issue_id, issue_key, item_id, project_id, 'lens', COALESCE(updated_at_ms, 0)
                        FROM jira_issue_links
                        WHERE connection_id = ? AND issue_id <> ''
                        """,
                        (str(cfg["siteUrl"]).rstrip("/"), cid_arg),
                    )
                removed_issue_links = 0
                for lpid in linked_pids:
                    _clear_project_retry_backoffs_conn(conn, lpid)
                    with _POLL_STATE_LOCK:
                        _LAST_POLL_BY_PROJECT.pop(lpid, None)
                    cur_i = conn.execute("DELETE FROM jira_issue_links WHERE project_id = ?", (lpid,))
                    removed_issue_links += int(cur_i.rowcount or 0)
                cur_c = conn.execute("DELETE FROM jira_issue_links WHERE connection_id = ?", (cid_arg,))
                removed_issue_links += int(cur_c.rowcount or 0)
                if _table_exists(conn, "jira_person_links"):
                    conn.execute("DELETE FROM jira_person_links WHERE connection_id = ?", (cid_arg,))
                conn.execute("DELETE FROM jira_project_links WHERE connection_id = ?", (cid_arg,))
                conn.execute("DELETE FROM jira_configs WHERE connection_id = ?", (cid_arg,))
                _emit_jira_connection_changed_conn(conn, connection_id=cid_arg)
                conn.commit()
            except Exception as exc:  # noqa: BLE001
                conn.rollback()
                board_lane.discard()
                return {"ok": False, "error": sanitize_error(exc)}
            finally:
                conn.close()
            delete_connection_token(cid_arg)
            board_lane.committed()
            return {
                "ok": True,
                "connectionId": cid_arg,
                "unlinkedProjectIds": linked_pids,
                "removedIssueLinks": removed_issue_links,
            }

    # Legacy per-project disconnect.
    pid = normalize_project_id(project_id)
    with _CONFIG_LOCK:
        with _project_lock(pid):
            with _POLL_STATE_LOCK:
                _LAST_POLL_BY_PROJECT.pop(pid, None)
            orphan_cid = ""
            conn = board_store._connect_ui_cache_db()
            try:
                _ensure_ready_conn(conn)
                conn.execute("BEGIN IMMEDIATE")
                prev_link = _get_project_link_row(conn, pid)
                prev_cid = prev_link["connectionId"] if prev_link is not None else ""
                _clear_project_retry_backoffs_conn(conn, pid)
                conn.execute("DELETE FROM jira_project_links WHERE project_id = ?", (pid,))
                conn.execute("UPDATE jira_issue_links SET pending_push = 0 WHERE project_id = ?", (pid,))
                if prev_cid:
                    rem = conn.execute(
                        "SELECT COUNT(*) FROM jira_project_links WHERE connection_id = ?",
                        (prev_cid,),
                    ).fetchone()
                    if rem and int(rem[0] or 0) == 0:
                        conn.execute("DELETE FROM jira_configs WHERE connection_id = ?", (prev_cid,))
                        orphan_cid = prev_cid
                _emit_jira_connection_changed_conn(conn, pid, connection_id=prev_cid)
                conn.commit()
            except Exception as exc:  # noqa: BLE001
                conn.rollback()
                board_lane.discard()
                return {"ok": False, "error": sanitize_error(exc)}
            finally:
                conn.close()
            delete_jira_token(pid)
            if orphan_cid:
                delete_connection_token(orphan_cid)
            board_lane.committed()
            return {"ok": True}


# ---------------------------------------------------------------------------
# Sync Engine: Outbound (Board -> Jira) & Inbound (Jira -> Board)
# ---------------------------------------------------------------------------

def _transition_jira_issue_if_needed(
    client: JiraClient,
    issue_key: str,
    target_board_status: str,
    current_remote_status: str = "",
    *,
    status_mapping: dict[str, str] | None = None,
) -> tuple[str, str, str]:
    """Ensure the Jira issue matches target_board_status; return (remote_status_name, remote_status_id, remote_updated)."""
    issue = client.get_issue(issue_key)
    fields = issue.get("fields") if isinstance(issue.get("fields"), dict) else {}
    status_obj = fields.get("status") if isinstance(fields.get("status"), dict) else {}
    remote_name = str(status_obj.get("name") or current_remote_status or "").strip()
    remote_id = str(status_obj.get("id") or "").strip()
    cat_obj = status_obj.get("statusCategory") if isinstance(status_obj.get("statusCategory"), dict) else {}
    cat_key = str(cat_obj.get("key") or "").strip()
    remote_updated = str(fields.get("updated") or "").strip()

    target_norm = str(target_board_status or "").strip().lower()
    explicit_id = str((status_mapping or {}).get(target_norm) or "").strip()
    if explicit_id:
        needs_transition = remote_id != explicit_id
    else:
        mapped_remote = jira_status_to_board_status(
            remote_name,
            cat_key,
            status_id=remote_id,
            status_mapping=status_mapping,
        )
        needs_transition = mapped_remote != target_norm

    if needs_transition:
        transitions = client.get_transitions(issue_key)
        chosen = pick_jira_transition(target_norm, transitions, status_mapping=status_mapping)
        if chosen is not None:
            client.transition_issue(issue_key, str(chosen["id"]))
            # Re-read status + updated timestamp after transition so inbound poll won't see a stale timestamp.
            refreshed = client.get_issue(issue_key)
            rfields = refreshed.get("fields") if isinstance(refreshed.get("fields"), dict) else {}
            rstatus = rfields.get("status") if isinstance(rfields.get("status"), dict) else {}
            chosen_to = chosen.get("to") if isinstance(chosen.get("to"), dict) else {}
            remote_name = str(rstatus.get("name") or chosen_to.get("name") or remote_name).strip()
            remote_id = str(rstatus.get("id") or chosen_to.get("id") or remote_id).strip()
            remote_updated = str(rfields.get("updated") or remote_updated).strip()
    return remote_name, remote_id, remote_updated


def push_item(item_id: str, *, force: bool = False) -> dict[str, Any]:
    """Push one board item to its project's wired Jira Cloud project."""
    conn0 = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn0)
        peek = _load_item_for_sync_conn(conn0, item_id)
        if peek is None:
            return {"ok": False, "skipped": True, "error": f"Unknown or archived item: {item_id}"}
        if peek["type"] != "ticket":
            return {"ok": True, "skipped": True}
        pid = peek["projectId"]
    finally:
        conn0.close()

    with _project_lock(pid):
        return _push_item_locked(item_id, pid, force=force)


def _record_seen_issue_conn(
    conn: Any,
    *,
    site_url: str,
    issue_id: str,
    issue_key: str,
    item_id: str,
    project_id: str,
    origin: str,
    now_ms: int,
) -> None:
    clean_id = str(issue_id or "").strip()
    clean_site = str(site_url or "").strip().rstrip("/")
    if not clean_id or not clean_site or not _table_exists(conn, "jira_seen_issues"):
        return
    conn.execute(
        """
        INSERT OR IGNORE INTO jira_seen_issues
        (site_url, issue_id, issue_key, item_id, project_id, origin, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (clean_site, clean_id, str(issue_key or "").strip(), item_id, project_id, origin, now_ms),
    )


def _is_issue_already_known_conn(
    conn: Any,
    *,
    site_url: str,
    issue_id: str,
    issue_key: str,
) -> bool:
    clean_id = str(issue_id or "").strip()
    clean_key = str(issue_key or "").strip().upper()
    clean_site = str(site_url or "").strip().rstrip("/")
    if clean_id and clean_site and _table_exists(conn, "jira_seen_issues"):
        row = conn.execute(
            "SELECT 1 FROM jira_seen_issues WHERE site_url = ? AND issue_id = ? LIMIT 1",
            (clean_site, clean_id),
        ).fetchone()
        if row is not None:
            return True
    if _table_exists(conn, "jira_issue_links") and _table_exists(conn, "jira_configs"):
        if clean_id:
            row = conn.execute(
                """
                SELECT 1 FROM jira_issue_links l
                JOIN jira_configs c ON c.connection_id = l.connection_id
                WHERE RTRIM(c.site_url, '/') = ? AND l.issue_id = ?
                LIMIT 1
                """,
                (clean_site, clean_id),
            ).fetchone()
            if row is not None:
                return True
        if clean_key:
            row = conn.execute(
                """
                SELECT 1 FROM jira_issue_links l
                JOIN jira_configs c ON c.connection_id = l.connection_id
                WHERE RTRIM(c.site_url, '/') = ? AND UPPER(l.issue_key) = ?
                LIMIT 1
                """,
                (clean_site, clean_key),
            ).fetchone()
            if row is not None:
                return True
    return False


def _unlink_deleted_jira_issue_conn(
    conn: Any,
    *,
    item_id: str,
    issue_key: str,
    issue_id: str,
    site_url: str,
    project_id: str,
    now_ms: int,
) -> bool:
    """Remove the Jira link from a Lens ticket whose Jira issue was deleted, keeping the ticket."""
    item = _load_item_for_sync_conn(conn, item_id)
    if item is None:
        conn.execute("DELETE FROM jira_issue_links WHERE item_id = ?", (item_id,))
        return False
    _record_seen_issue_conn(
        conn,
        site_url=site_url,
        issue_id=issue_id,
        issue_key=issue_key,
        item_id=item_id,
        project_id=project_id,
        origin="deleted",
        now_ms=now_ms,
    )
    conn.execute("DELETE FROM jira_issue_links WHERE item_id = ?", (item_id,))
    now_s = float(now_ms) / 1000.0

    # Record deleted-link provenance using flat primitive keys on board_items and action_items.
    brow = conn.execute("SELECT metadata_json FROM board_items WHERE id = ?", (item_id,)).fetchone()
    if brow is not None:
        try:
            bmeta = json.loads(brow[0]) if brow[0] else {}
        except ValueError:
            bmeta = {}
        if not isinstance(bmeta, dict):
            bmeta = {}
        bmeta["jiraDeletedKey"] = issue_key
        bmeta["jiraDeletedAt"] = now_ms
        conn.execute(
            "UPDATE board_items SET metadata_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
            (json.dumps(bmeta, separators=(",", ":"), sort_keys=True), now_s, item_id),
        )
    if _table_exists(conn, "action_items"):
        arow = conn.execute("SELECT item_json FROM action_items WHERE id = ?", (item_id,)).fetchone()
        if arow is not None:
            try:
                obj = json.loads(arow[0]) if arow[0] else {}
            except ValueError:
                obj = {}
            if isinstance(obj, dict):
                ameta = dict(obj.get("metadata") or {}) if isinstance(obj.get("metadata"), dict) else {}
                ameta["jiraDeletedKey"] = issue_key
                ameta["jiraDeletedAt"] = now_ms
                obj["metadata"] = ameta
                prev_upd = obj.get("updatedAt")
                prev_ms = int(prev_upd) if isinstance(prev_upd, int) and not isinstance(prev_upd, bool) else 0
                written_ms = max(now_ms, prev_ms + 1)
                obj["updatedAt"] = written_ms
                conn.execute(
                    "UPDATE action_items SET metadata_json = ?, item_json = ?, updated_at = ? WHERE id = ?",
                    (
                        json.dumps(ameta, separators=(",", ":"), sort_keys=True),
                        json.dumps(obj, separators=(",", ":"), sort_keys=True),
                        float(written_ms) / 1000.0,
                        item_id,
                    ),
                )
    if _table_exists(conn, "action_item_updates"):
        try:
            from lens.domains.projects.action_item_updates import insert_update

            insert_update(
                conn,
                item_id=item_id,
                kind="note",
                body=f"Jira issue {issue_key} was deleted; link removed.",
                author="jira-sync",
                source="bus",
                now_s=now_s,
            )
        except Exception as exc:  # noqa: BLE001
            logger.debug("jira deleted note skipped for %s: %s", item_id, exc)
    _emit_board_item_changed_conn(conn, item_id)
    return True


def _detect_field_conflicts(
    *,
    local_title: str,
    local_desc: str,
    local_priority: str,
    remote_title: str,
    remote_desc_md: str,
    remote_desc_adf_hash: str,
    remote_priority: str,
    base_title: str,
    base_desc: str,
    base_desc_adf_hash: str,
    base_priority: str,
    has_base: bool,
    check_assignee: bool = False,
    local_owner: str = "",
    local_owner_label: str = "",
    local_assignee_account_id: str = "",
    remote_assignee_account_id: str = "",
    remote_assignee_name: str = "",
    remote_mapped_person_id: str = "",
    remote_mapped_person_name: str = "",
    base_owner: str = "",
    base_assignee_account_id: str = "",
) -> tuple[dict[str, Any], dict[str, dict[str, str]]]:
    """Compare local and remote values for title, description, priority, and assignee against base.

    Returns ``(apply_remote, conflicts)`` where ``apply_remote`` holds fields where ONLY Jira
    changed and ``conflicts`` holds fields where BOTH sides changed to different values.
    """
    apply_remote: dict[str, Any] = {}
    conflicts: dict[str, dict[str, str]] = {}

    lt = str(local_title or "").strip()
    ld = str(local_desc or "").strip()
    lp = str(local_priority or "medium").strip().lower()
    rt = str(remote_title or "").strip()
    rd = str(remote_desc_md or "").strip()
    rp = str(remote_priority or "medium").strip().lower()

    if not has_base:
        # First sync after upgrading an older link row without base columns: treat current local
        # values as base unless remote differs cleanly; never silently clobber local edits.
        bt, bd, bp = lt, ld, lp
    else:
        bt = str(base_title or "").strip()
        bd = str(base_desc or "").strip()
        bp = str(base_priority or "medium").strip().lower()

    # Title
    if rt and rt != bt:
        if lt == bt or lt == rt:
            if lt != rt:
                apply_remote["title"] = rt
        else:
            conflicts["title"] = {"local": lt, "remote": rt}

    # Description (skip false diff when raw Jira ADF hash is unchanged)
    desc_remote_changed = bool(
        (not base_desc_adf_hash or remote_desc_adf_hash != base_desc_adf_hash)
        and rd != bd
    )
    if desc_remote_changed:
        if ld == bd or ld == rd:
            if ld != rd:
                apply_remote["description"] = rd
        else:
            conflicts["description"] = {"local": ld, "remote": rd}

    # Priority
    if rp and rp != bp:
        if lp == bp or lp == rp:
            if lp != rp:
                apply_remote["priority"] = rp
        else:
            conflicts["priority"] = {"local": lp, "remote": rp}

    # Assignee (3-way merge; never silently clear either side on unmapped users or agents)
    if check_assignee:
        lo = canonicalize_owner_id(local_owner)
        la = str(local_assignee_account_id or "").strip()
        ra = str(remote_assignee_account_id or "").strip()
        rm_pid = str(remote_mapped_person_id or "").strip()
        bo = canonicalize_owner_id(base_owner) if has_base else lo
        ba = str(base_assignee_account_id or "").strip() if has_base else la

        remote_changed = ra != ba
        local_changed = (lo != bo) or (bool(la) and la != ba)
        if remote_changed:
            if (ra and la == ra) or (not ra and not lo):
                pass
            elif ra and not rm_pid:
                # Jira assigned to a user Lens does not know yet.
                if lo:
                    conflicts["assignee"] = {
                        "local": local_owner_label or "Nobody",
                        "remote": f"{remote_assignee_name} (from Jira)" if remote_assignee_name else "Jira user",
                        "localOwnerId": lo,
                        "localAccountId": la,
                        "remoteOwnerId": "",
                        "remoteAccountId": ra,
                    }
            elif ra and rm_pid:
                if not local_changed or lo == rm_pid:
                    if lo != rm_pid:
                        apply_remote["assignee"] = rm_pid
                else:
                    conflicts["assignee"] = {
                        "local": local_owner_label or "Nobody",
                        "remote": remote_mapped_person_name or remote_assignee_name or "Person",
                        "localOwnerId": lo,
                        "localAccountId": la,
                        "remoteOwnerId": rm_pid,
                        "remoteAccountId": ra,
                    }
            else:
                # Jira explicitly cleared assignee when it previously had one (ba != "").
                if not local_changed:
                    if lo and is_person_owner_id(lo):
                        apply_remote["assignee"] = ""
                else:
                    conflicts["assignee"] = {
                        "local": local_owner_label or "Nobody",
                        "remote": "Nobody",
                        "localOwnerId": lo,
                        "localAccountId": la,
                        "remoteOwnerId": "",
                        "remoteAccountId": "",
                    }

    return apply_remote, conflicts


def _push_item_locked(
    item_id: str,
    pid: str,
    *,
    force: bool = False,
    allow_conflict_overwrite: bool = False,
    force_send_description: bool = False,
    force_send_assignee: bool = False,
) -> dict[str, Any]:
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        item = _load_item_for_sync_conn(conn, item_id)
        if item is None:
            return {"ok": False, "skipped": True, "error": f"Unknown or archived item: {item_id}"}
        if item["type"] != "ticket":
            return {"ok": True, "skipped": True}
        if item["projectId"] != pid:
            return {"ok": False, "skipped": True, "error": "Ticket moved to a different project"}
        conn_row = _get_project_link_row(conn, pid)
        if conn_row is None or not conn_row["projectKey"]:
            return {"ok": False, "skipped": True, "error": "Jira project is not configured"}
        owner_info = _resolve_owner_for_jira_conn(conn, pid, conn_row["connectionId"], item.get("owner"))
        link_row = conn.execute(
            """
            SELECT issue_key, issue_id, issue_url, sync_state, pending_push,
                   remote_status, remote_status_id, remote_updated, last_pushed_hash,
                   remote_description_adf_hash, remote_description_lossy,
                   base_title, base_description, base_priority, conflict_json,
                   remote_assignee_account_id, remote_assignee_name, remote_assignee_avatar_url,
                   base_assignee_account_id, base_owner
            FROM jira_issue_links
            WHERE item_id = ?
            """,
            (item_id,),
        ).fetchone()
    finally:
        conn.close()

    cid = conn_row["connectionId"]
    existing_key = str(link_row[0] or "").strip() if link_row else ""
    existing_id = str(link_row[1] or "").strip() if link_row else ""
    existing_url = str(link_row[2] or "").strip() if link_row else ""
    existing_state = str(link_row[3] or "").strip() if link_row else ""
    existing_pending = bool(link_row[4]) if link_row else False
    existing_remote_status = str(link_row[5] or "").strip() if link_row else ""
    existing_remote_status_id = str(link_row[6] or "").strip() if link_row else ""
    existing_remote_updated = str(link_row[7] or "").strip() if link_row else ""
    existing_hash = str(link_row[8] or "").strip() if link_row else ""
    existing_adf_hash = str(link_row[9] or "").strip() if link_row else ""
    existing_desc_lossy = bool(link_row[10]) if link_row else False
    existing_base_title = str(link_row[11] or "") if link_row else ""
    existing_base_desc = str(link_row[12] or "") if link_row else ""
    existing_base_priority = str(link_row[13] or "") if link_row else ""
    existing_conflict_json = str(link_row[14] or "").strip() if link_row else ""
    existing_remote_acc_id = str(link_row[15] or "").strip() if link_row else ""
    existing_remote_acc_name = str(link_row[16] or "").strip() if link_row else ""
    existing_remote_acc_avatar = str(link_row[17] or "").strip() if link_row else ""
    existing_base_acc_id = str(link_row[18] or "").strip() if link_row else ""
    existing_base_owner = str(link_row[19] or "").strip() if link_row else ""
    has_base = bool(link_row and (existing_base_title or existing_base_desc or existing_base_priority or existing_base_owner or existing_base_acc_id))

    # Never overwrite Jira while a sync conflict awaits an explicit human choice,
    # even on per-ticket "Sync now" (force=True).
    if existing_conflict_json and not allow_conflict_overwrite:
        return {
            "ok": True,
            "skipped": True,
            "conflict": True,
            "issueKey": existing_key,
            "url": existing_url,
        }

    owner_is_person = bool(owner_info["isPerson"])
    local_acc_id = str(owner_info["jiraAccountId"] or "").strip()
    payload_hash = _compute_payload_hash(
        item,
        owner_is_person=owner_is_person,
        jira_assignee_account_id=local_acc_id,
    )
    if (
        not force
        and existing_key
        and existing_state == "synced"
        and not existing_pending
        and existing_hash == payload_hash
    ):
        return {"ok": True, "skipped": True, "issueKey": existing_key, "url": existing_url}

    labels = build_jira_labels(item.get("labels"), item.get("owner"), owner_is_person=owner_is_person)
    priority_name = board_priority_to_jira(item["priority"])
    ref_label = item.get("ref") or item_id
    summary_text = item["title"] or f"Ticket {ref_label}"
    include_description = True
    pushed_desc_lossy = existing_desc_lossy
    pushed_adf_hash = existing_adf_hash
    pushed_remote_acc_id = existing_remote_acc_id
    pushed_remote_acc_name = existing_remote_acc_name
    pushed_remote_acc_avatar = existing_remote_acc_avatar
    pushed_base_acc_id = existing_base_acc_id
    pushed_base_owner = owner_info["canonicalOwner"]

    try:
        client = _client_for_config(conn_row)
        issue_key = existing_key
        issue_id = existing_id
        issue_url = existing_url

        if not issue_key:
            created = client.create_issue(
                project_key=conn_row["projectKey"],
                summary=summary_text,
                description_text=item["description"],
                priority_name=priority_name,
                labels=labels,
                assignee_account_id=local_acc_id or None,
            )
            issue_key = str(created.get("key") or "").strip()
            issue_id = str(created.get("id") or "").strip()
            issue_url = _issue_browse_url(conn_row["siteUrl"], issue_key)
            pushed_desc_lossy = False
            pushed_adf_hash = adf_digest(text_to_adf(item["description"]))
            pushed_remote_acc_id = local_acc_id
            pushed_remote_acc_name = owner_info["jiraDisplayName"] if local_acc_id else ""
            pushed_remote_acc_avatar = owner_info["jiraAvatarUrl"] if local_acc_id else ""
            pushed_base_acc_id = local_acc_id
            pushed_base_owner = owner_info["canonicalOwner"]
            # Persist the newly created issue key + seen record immediately so retries or polls never duplicate it.
            now_mid = _now_ms()
            conn_mid = board_store._connect_ui_cache_db()
            try:
                conn_mid.execute("BEGIN IMMEDIATE")
                live_mid = _get_project_link_row(conn_mid, pid)
                if (
                    live_mid is None
                    or live_mid["connectionId"] != cid
                    or live_mid["projectKey"] != conn_row["projectKey"]
                ):
                    conn_mid.rollback()
                    return {"ok": False, "skipped": True, "error": "Jira connection changed during sync"}
                conn_mid.execute(
                    """
                    INSERT INTO jira_issue_links
                    (item_id, project_id, connection_id, issue_key, issue_id, issue_url, sync_state, pending_push,
                     remote_status, remote_status_id, remote_updated, last_synced_at_ms, last_pushed_hash, last_error, updated_at_ms)
                    VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, '', '', '', NULL, '', NULL, ?)
                    ON CONFLICT(item_id) DO UPDATE SET
                        project_id = excluded.project_id,
                        connection_id = excluded.connection_id,
                        issue_key = excluded.issue_key,
                        issue_id = excluded.issue_id,
                        issue_url = excluded.issue_url,
                        updated_at_ms = excluded.updated_at_ms
                    """,
                    (item_id, pid, cid, issue_key, issue_id, issue_url, now_mid),
                )
                _record_seen_issue_conn(
                    conn_mid,
                    site_url=conn_row["siteUrl"],
                    issue_id=issue_id,
                    issue_key=issue_key,
                    item_id=item_id,
                    project_id=pid,
                    origin="lens",
                    now_ms=now_mid,
                )
                conn_mid.commit()
            finally:
                conn_mid.close()
        else:
            # Before pushing updates onto an existing issue, ALWAYS verify Jira did not
            # delete it or concurrently edit fields (even on per-ticket Sync now).
            # Only explicit conflict resolution (`allow_conflict_overwrite=True`, which
            # already verified the live Jira state) bypasses this re-check.
            if not allow_conflict_overwrite:
                try:
                    live_issue = client.get_issue(issue_key)
                except JiraSyncError as get_exc:
                    if get_exc.status_code == 404:
                        auth_ok, auth_msg = _verify_auth_still_valid(
                            client, project_key=conn_row["projectKey"]
                        )
                        if not auth_ok:
                            raise JiraSyncError(auth_msg or KEY_INVALID_MESSAGE, status_code=401) from get_exc
                        now_del = _now_ms()
                        conn_del = board_store._connect_ui_cache_db()
                        try:
                            conn_del.execute("BEGIN IMMEDIATE")
                            _unlink_deleted_jira_issue_conn(
                                conn_del,
                                item_id=item_id,
                                issue_key=issue_key,
                                issue_id=issue_id,
                                site_url=conn_row["siteUrl"],
                                project_id=pid,
                                now_ms=now_del,
                            )
                            conn_del.commit()
                        except BaseException:
                            conn_del.rollback()
                            board_lane.discard()
                            raise
                        finally:
                            conn_del.close()
                        board_lane.committed()
                        return {"ok": True, "skipped": True, "deletedInJira": True, "issueKey": issue_key}
                    raise
                live_fields = live_issue.get("fields") if isinstance(live_issue.get("fields"), dict) else {}
                live_updated = str(live_fields.get("updated") or "").strip()
                remote_may_have_changed = bool(
                    live_fields
                    and (
                        has_base
                        or (live_updated and existing_remote_updated and live_updated != existing_remote_updated)
                    )
                )
                if remote_may_have_changed:
                    r_title = str(live_fields.get("summary") or "").strip()
                    r_desc_md, r_desc_lossy = adf_to_markdown(live_fields.get("description"))
                    r_adf_hash = adf_digest(live_fields.get("description"))
                    r_priority = jira_priority_to_board(live_fields.get("priority"))
                    r_assignee_state, r_assignee = parse_jira_assignee_field(live_fields, conn_row["siteUrl"])
                    r_assignee_known = r_assignee_state in ("valid", "cleared")
                    r_acc_id = r_assignee["accountId"] if r_assignee else ""
                    r_acc_name = r_assignee["displayName"] if r_assignee else ""
                    r_acc_avatar = r_assignee["avatarUrl"] if r_assignee else ""
                    # Re-read the live local item and recompute the 3-way merge inside a single
                    # write transaction so a Lens edit made while get_issue() was in flight is
                    # never overwritten by remote-only fields.
                    now_m = _now_ms()
                    conn_m = board_store._connect_ui_cache_db()
                    merge_conflict = False
                    merge_wrote = False
                    try:
                        conn_m.execute("BEGIN IMMEDIATE")
                        live_item = _load_item_for_sync_conn(conn_m, item_id)
                        if live_item is None:
                            conn_m.rollback()
                            return {"ok": False, "skipped": True, "error": f"Unknown or archived item: {item_id}"}
                        live_owner_info = _resolve_owner_for_jira_conn(conn_m, pid, cid, live_item.get("owner"))
                        live_owner_label = _owner_display_label_conn(conn_m, pid, live_item.get("owner"))
                        live_lrow = conn_m.execute(
                            """
                            SELECT remote_description_adf_hash, remote_description_lossy,
                                   base_title, base_description, base_priority, conflict_json,
                                   base_assignee_account_id, base_owner,
                                   remote_assignee_account_id, remote_assignee_name, remote_assignee_avatar_url
                            FROM jira_issue_links
                            WHERE item_id = ?
                            """,
                            (item_id,),
                        ).fetchone()
                        if live_lrow is not None:
                            existing_adf_hash = str(live_lrow[0] or "").strip()
                            existing_desc_lossy = bool(live_lrow[1])
                            existing_base_title = str(live_lrow[2] or "")
                            existing_base_desc = str(live_lrow[3] or "")
                            existing_base_priority = str(live_lrow[4] or "")
                            live_conflict_json = str(live_lrow[5] or "").strip()
                            existing_base_acc_id = str(live_lrow[6] or "").strip()
                            existing_base_owner = str(live_lrow[7] or "").strip()
                            if not r_assignee_known:
                                r_acc_id = str(live_lrow[8] or "").strip()
                                r_acc_name = str(live_lrow[9] or "").strip()
                                r_acc_avatar = str(live_lrow[10] or "").strip()
                            has_base = bool(
                                existing_base_title
                                or existing_base_desc
                                or existing_base_priority
                                or existing_base_owner
                                or existing_base_acc_id
                            )
                            if live_conflict_json:
                                conn_m.rollback()
                                return {
                                    "ok": True,
                                    "skipped": True,
                                    "conflict": True,
                                    "issueKey": issue_key,
                                    "url": existing_url,
                                }
                        r_mapped = (
                            _find_person_for_jira_account_conn(conn_m, pid, cid, r_acc_id)
                            if r_assignee_known
                            else None
                        )
                        r_mapped_pid = r_mapped["personId"] if r_mapped else ""
                        r_mapped_name = r_mapped["name"] if r_mapped else ""

                        apply_remote, conflicts = _detect_field_conflicts(
                            local_title=live_item["title"],
                            local_desc=live_item["description"],
                            local_priority=live_item["priority"],
                            remote_title=r_title,
                            remote_desc_md=r_desc_md,
                            remote_desc_adf_hash=r_adf_hash,
                            remote_priority=r_priority,
                            base_title=existing_base_title,
                            base_desc=existing_base_desc,
                            base_desc_adf_hash=existing_adf_hash,
                            base_priority=existing_base_priority,
                            has_base=has_base,
                            check_assignee=r_assignee_known,
                            local_owner=live_owner_info["canonicalOwner"],
                            local_owner_label=live_owner_label,
                            local_assignee_account_id=live_owner_info["jiraAccountId"],
                            remote_assignee_account_id=r_acc_id,
                            remote_assignee_name=r_acc_name,
                            remote_mapped_person_id=r_mapped_pid,
                            remote_mapped_person_name=r_mapped_name,
                            base_owner=existing_base_owner,
                            base_assignee_account_id=existing_base_acc_id,
                        )
                        if conflicts:
                            merge_conflict = True
                            merge_wrote = True
                            conflict_payload = {
                                "detectedAt": now_m,
                                "issueKey": issue_key,
                                "remoteAdfHash": r_adf_hash,
                                "fields": conflicts,
                            }
                            field_names = ", ".join(sorted(conflicts.keys()))
                            conflict_err = f"Sync conflict with Jira {issue_key} on {field_names}; choose which version to keep."
                            if apply_remote:
                                _apply_local_item_fields_conn(
                                    conn_m,
                                    item_id=item_id,
                                    title=apply_remote.get("title"),
                                    description=apply_remote.get("description"),
                                    priority=apply_remote.get("priority"),
                                    set_owner="assignee" in apply_remote,
                                    owner=str(apply_remote.get("assignee") or ""),
                                    now_ms=now_m,
                                )
                            next_bt = existing_base_title if "title" in conflicts else (r_title if "title" in apply_remote else existing_base_title)
                            next_bd = existing_base_desc if "description" in conflicts else (r_desc_md if "description" in apply_remote else existing_base_desc)
                            next_bp = existing_base_priority if "priority" in conflicts else (r_priority if "priority" in apply_remote else existing_base_priority)
                            next_bo = existing_base_owner if "assignee" in conflicts else (str(apply_remote["assignee"]) if "assignee" in apply_remote else existing_base_owner)
                            next_ba = existing_base_acc_id if "assignee" in conflicts else (r_acc_id if "assignee" in apply_remote else existing_base_acc_id)
                            conn_m.execute(
                                """
                                UPDATE jira_issue_links
                                SET sync_state = 'error', pending_push = 0,
                                    remote_title = ?, remote_description_md = ?,
                                    remote_description_adf_hash = ?, remote_description_lossy = ?,
                                    remote_priority = ?, remote_updated = ?,
                                    remote_assignee_account_id = ?, remote_assignee_name = ?, remote_assignee_avatar_url = ?,
                                    base_title = ?, base_description = ?, base_priority = ?,
                                    base_owner = ?, base_assignee_account_id = ?,
                                    conflict_json = ?, last_error = ?, updated_at_ms = ?
                                WHERE item_id = ?
                                """,
                                (
                                    r_title,
                                    r_desc_md,
                                    r_adf_hash,
                                    1 if r_desc_lossy else 0,
                                    r_priority,
                                    live_updated,
                                    r_acc_id,
                                    r_acc_name,
                                    r_acc_avatar,
                                    next_bt,
                                    next_bd,
                                    next_bp,
                                    next_bo,
                                    next_ba,
                                    json.dumps(conflict_payload, separators=(",", ":"), sort_keys=True),
                                    conflict_err,
                                    now_m,
                                    item_id,
                                ),
                            )
                            if _table_exists(conn_m, "action_item_updates"):
                                try:
                                    from lens.domains.projects.action_item_updates import insert_update

                                    insert_update(
                                        conn_m,
                                        item_id=item_id,
                                        kind="note",
                                        body=conflict_err,
                                        author="jira-sync",
                                        source="bus",
                                        now_s=float(now_m) / 1000.0,
                                    )
                                except Exception:
                                    pass
                            _emit_board_item_changed_conn(conn_m, item_id)
                            conn_m.commit()
                        else:
                            item = dict(live_item)
                            owner_info = live_owner_info
                            if apply_remote:
                                merge_wrote = True
                                _apply_local_item_fields_conn(
                                    conn_m,
                                    item_id=item_id,
                                    title=apply_remote.get("title"),
                                    description=apply_remote.get("description"),
                                    priority=apply_remote.get("priority"),
                                    set_owner="assignee" in apply_remote,
                                    owner=str(apply_remote.get("assignee") or ""),
                                    now_ms=now_m,
                                )
                                if "assignee" in apply_remote:
                                    item["owner"] = str(apply_remote["assignee"] or "")
                                    owner_info = _resolve_owner_for_jira_conn(conn_m, pid, cid, item["owner"])
                                _emit_board_item_changed_conn(conn_m, item_id)
                                conn_m.commit()
                            else:
                                conn_m.rollback()
                    except BaseException:
                        conn_m.rollback()
                        board_lane.discard()
                        raise
                    finally:
                        conn_m.close()

                    if merge_wrote:
                        board_lane.committed()
                    if merge_conflict:
                        return {"ok": True, "skipped": True, "conflict": True, "issueKey": issue_key}

                    owner_is_person = bool(owner_info["isPerson"])
                    local_acc_id = str(owner_info["jiraAccountId"] or "").strip()
                    if r_assignee_known:
                        pushed_remote_acc_id = r_acc_id
                        pushed_remote_acc_name = r_acc_name
                        pushed_remote_acc_avatar = r_acc_avatar
                        if "assignee" in apply_remote:
                            existing_base_acc_id = r_acc_id
                            existing_base_owner = owner_info["canonicalOwner"]
                    labels = build_jira_labels(item.get("labels"), item.get("owner"), owner_is_person=owner_is_person)
                    summary_text = item["title"] or f"Ticket {ref_label}"
                    priority_name = board_priority_to_jira(item["priority"])
                    if apply_remote:
                        if "title" in apply_remote:
                            item["title"] = apply_remote["title"]
                            summary_text = item["title"] or f"Ticket {ref_label}"
                            existing_base_title = r_title
                        if "description" in apply_remote:
                            item["description"] = apply_remote["description"]
                            existing_base_desc = r_desc_md
                            existing_desc_lossy = r_desc_lossy
                            existing_adf_hash = r_adf_hash
                            pushed_desc_lossy = r_desc_lossy
                            pushed_adf_hash = r_adf_hash
                        if "priority" in apply_remote:
                            item["priority"] = apply_remote["priority"]
                            priority_name = board_priority_to_jira(item["priority"])
                            existing_base_priority = r_priority
                        has_base = True
                    payload_hash = _compute_payload_hash(
                        item,
                        owner_is_person=owner_is_person,
                        jira_assignee_account_id=local_acc_id,
                    )

            # Preserve rich/lossy Jira formatting when Lens did not edit the description
            # and the operator did not explicitly choose local description over rich ADF.
            if (
                not force_send_description
                and existing_desc_lossy
                and has_base
                and str(item["description"] or "").strip() == str(existing_base_desc or "").strip()
            ):
                include_description = False
            else:
                pushed_desc_lossy = False
                pushed_adf_hash = adf_digest(text_to_adf(item["description"]))

            # Decide whether to send fields.assignee on PUT:
            # - Always send when assigning/changing to a mapped person whose accountId differs from base (or on force)
            # - Always send null to clear Jira assignee when ticket moved off a previously synced Jira user to nobody or an agent
            # - Never clear an unmapped Jira assignee on unrelated edits or when ticket belongs to an unmapped Lens person!
            local_canon_owner = owner_info["canonicalOwner"]
            owner_moved_locally = local_canon_owner != canonicalize_owner_id(existing_base_owner)
            if force_send_assignee:
                if local_acc_id:
                    include_assignee = True
                    send_acc_id: str | None = local_acc_id
                elif not owner_is_person:
                    include_assignee = True
                    send_acc_id = None
                else:
                    # Local owner is an unmapped Lens person: never clear Jira's assignee.
                    include_assignee = False
                    send_acc_id = None
            elif local_acc_id and (local_acc_id != existing_base_acc_id or local_acc_id != pushed_remote_acc_id):
                include_assignee = True
                send_acc_id = local_acc_id
            elif (
                not local_acc_id
                and existing_base_acc_id
                and owner_moved_locally
                and (not owner_is_person)
            ):
                # Reassigned from a synced person to unassigned or an agent -> clear Jira assignee.
                include_assignee = True
                send_acc_id = None
            else:
                include_assignee = False
                send_acc_id = None

            client.update_issue(
                issue_key,
                summary=summary_text,
                description_text=item["description"],
                priority_name=priority_name,
                labels=labels,
                include_description=include_description,
                include_assignee=include_assignee,
                assignee_account_id=send_acc_id,
            )
            if include_assignee:
                pushed_remote_acc_id = send_acc_id or ""
                pushed_remote_acc_name = owner_info["jiraDisplayName"] if send_acc_id else ""
                pushed_remote_acc_avatar = owner_info["jiraAvatarUrl"] if send_acc_id else ""
                pushed_base_acc_id = send_acc_id or ""
            else:
                pushed_base_acc_id = pushed_remote_acc_id
            pushed_base_owner = local_canon_owner
            if not issue_url:
                issue_url = _issue_browse_url(conn_row["siteUrl"], issue_key)

        remote_status, remote_status_id, remote_updated = _transition_jira_issue_if_needed(
            client,
            issue_key,
            item["status"],
            current_remote_status=existing_remote_status,
            status_mapping=conn_row["statusMapping"],
        )

        # Best-effort idempotent remote web link back to Lens ticket (never lose synced key if tenant restricts remotelink).
        try:
            client.upsert_remote_link(
                issue_key,
                global_id=f"egregore-lens:{item_id}",
                url=_lens_ticket_url(pid, ref_label),
                title=f"{ref_label}: {summary_text}",
            )
        except JiraSyncError as link_exc:
            logger.warning("[jira.remotelink.failed] %s -> %s: %s", ref_label, issue_key, link_exc)

        now_done = _now_ms()
        conn_done = board_store._connect_ui_cache_db()
        try:
            conn_done.execute("BEGIN IMMEDIATE")
            live_link = _get_project_link_row(conn_done, pid)
            if (
                live_link is None
                or live_link["connectionId"] != cid
                or live_link["projectKey"] != conn_row["projectKey"]
            ):
                conn_done.rollback()
                return {"ok": False, "skipped": True, "error": "Jira connection changed during sync"}
            clean_title = str(item["title"] or "").strip()
            clean_desc = str(item["description"] or "").strip()
            clean_prio = str(item["priority"] or "medium").strip().lower()
            live_item = _load_item_for_sync_conn(conn_done, item_id)
            if live_item is not None:
                live_o_info = _resolve_owner_for_jira_conn(conn_done, pid, cid, live_item.get("owner"))
                still_dirty = (
                    _compute_payload_hash(
                        live_item,
                        owner_is_person=bool(live_o_info["isPerson"]),
                        jira_assignee_account_id=str(live_o_info["jiraAccountId"] or ""),
                    )
                    != payload_hash
                )
            else:
                still_dirty = False
            next_sync_state = "pending" if still_dirty else "synced"
            next_pending_push = 1 if still_dirty else 0
            conn_done.execute(
                """
                INSERT INTO jira_issue_links
                (item_id, project_id, connection_id, issue_key, issue_id, issue_url, sync_state, pending_push,
                 remote_status, remote_status_id, remote_updated,
                 remote_title, remote_description_md, remote_description_adf_hash, remote_description_lossy,
                 remote_priority, base_title, base_description, base_priority, conflict_json,
                 remote_assignee_account_id, remote_assignee_name, remote_assignee_avatar_url,
                 base_assignee_account_id, base_owner,
                 last_synced_at_ms, last_pushed_hash, last_error, updated_at_ms)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, NULL, ?)
                ON CONFLICT(item_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    connection_id = excluded.connection_id,
                    issue_key = excluded.issue_key,
                    issue_id = excluded.issue_id,
                    issue_url = excluded.issue_url,
                    sync_state = excluded.sync_state,
                    pending_push = excluded.pending_push,
                    remote_status = excluded.remote_status,
                    remote_status_id = excluded.remote_status_id,
                    remote_updated = excluded.remote_updated,
                    remote_title = excluded.remote_title,
                    remote_description_md = excluded.remote_description_md,
                    remote_description_adf_hash = excluded.remote_description_adf_hash,
                    remote_description_lossy = excluded.remote_description_lossy,
                    remote_priority = excluded.remote_priority,
                    base_title = excluded.base_title,
                    base_description = excluded.base_description,
                    base_priority = excluded.base_priority,
                    remote_assignee_account_id = excluded.remote_assignee_account_id,
                    remote_assignee_name = excluded.remote_assignee_name,
                    remote_assignee_avatar_url = excluded.remote_assignee_avatar_url,
                    base_assignee_account_id = excluded.base_assignee_account_id,
                    base_owner = excluded.base_owner,
                    conflict_json = '',
                    last_synced_at_ms = excluded.last_synced_at_ms,
                    last_pushed_hash = excluded.last_pushed_hash,
                    last_error = NULL,
                    updated_at_ms = excluded.updated_at_ms
                """,
                (
                    item_id,
                    pid,
                    cid,
                    issue_key,
                    issue_id,
                    issue_url,
                    next_sync_state,
                    next_pending_push,
                    remote_status,
                    remote_status_id,
                    remote_updated,
                    clean_title,
                    clean_desc,
                    pushed_adf_hash,
                    1 if pushed_desc_lossy else 0,
                    clean_prio,
                    clean_title,
                    clean_desc,
                    clean_prio,
                    pushed_remote_acc_id,
                    pushed_remote_acc_name,
                    pushed_remote_acc_avatar,
                    pushed_base_acc_id,
                    pushed_base_owner,
                    now_done,
                    payload_hash,
                    now_done,
                ),
            )
            _record_seen_issue_conn(
                conn_done,
                site_url=conn_row["siteUrl"],
                issue_id=issue_id,
                issue_key=issue_key,
                item_id=item_id,
                project_id=pid,
                origin="lens",
                now_ms=now_done,
            )
            conn_done.execute(
                """
                UPDATE jira_project_links
                SET last_sync_at_ms = ?, last_error = NULL,
                    last_pushed_count = 1, total_pushed_count = total_pushed_count + 1,
                    updated_at_ms = ?
                WHERE project_id = ?
                """,
                (now_done, now_done, pid),
            )
            conn_done.execute(
                """
                UPDATE jira_configs
                SET last_sync_at_ms = ?, last_check_at_ms = ?, last_successful_check_at_ms = ?,
                    last_error = NULL, auth_state = 'ok', auth_error = NULL,
                    updated_at_ms = ?
                WHERE connection_id = ?
                """,
                (now_done, now_done, now_done, now_done, cid),
            )
            _emit_board_item_changed_conn(conn_done, item_id)
            if (
                bool(live_link.get("linkLastError"))
                or bool(live_link.get("configLastError"))
                or live_link.get("authState") != "ok"
            ):
                _emit_jira_connection_changed_conn(conn_done, pid, connection_id=cid)
            conn_done.commit()
        except BaseException:
            conn_done.rollback()
            board_lane.discard()
            raise
        finally:
            conn_done.close()
        _clear_retry_backoff(item_id)
        board_lane.committed()
        return {"ok": True, "issueKey": issue_key, "url": issue_url, "lastSyncedAt": now_done}
    except JiraSyncError as exc:
        err_msg = str(exc)
        now_err = _now_ms()
        token_rejected = _is_token_rejected_error(exc)
        if not token_rejected and exc.status_code in (400, 403, 404):
            try:
                auth_ok, auth_msg = _verify_auth_still_valid(
                    _client_for_config(conn_row), project_key=conn_row["projectKey"]
                )
                if not auth_ok:
                    token_rejected = True
                    err_msg = auth_msg or KEY_INVALID_MESSAGE
            except JiraSyncError:
                pass
        _schedule_retry_backoff(item_id, now_err)
        conn_err = board_store._connect_ui_cache_db()
        try:
            conn_err.execute("BEGIN IMMEDIATE")
            live_link_err = _get_project_link_row(conn_err, pid)
            if (
                live_link_err is None
                or live_link_err["connectionId"] != cid
                or live_link_err["projectKey"] != conn_row["projectKey"]
            ):
                conn_err.rollback()
                return {"ok": False, "error": err_msg}
            conn_err.execute(
                """
                INSERT INTO jira_issue_links
                (item_id, project_id, connection_id, issue_key, issue_id, issue_url, sync_state, pending_push,
                 remote_status, remote_status_id, remote_updated, last_synced_at_ms, last_pushed_hash, last_error, updated_at_ms)
                VALUES (?, ?, ?, ?, ?, ?, 'error', 1, ?, ?, '', NULL, '', ?, ?)
                ON CONFLICT(item_id) DO UPDATE SET
                    connection_id = excluded.connection_id,
                    sync_state = 'error',
                    pending_push = 1,
                    last_error = excluded.last_error,
                    updated_at_ms = excluded.updated_at_ms
                """,
                (
                    item_id,
                    pid,
                    cid,
                    existing_key,
                    existing_id,
                    existing_url,
                    existing_remote_status,
                    existing_remote_status_id,
                    err_msg,
                    now_err,
                ),
            )
            conn_err.execute(
                "UPDATE jira_project_links SET last_error = ?, updated_at_ms = ? WHERE project_id = ?",
                (err_msg, now_err, pid),
            )
            if token_rejected:
                conn_err.execute(
                    """
                    UPDATE jira_configs
                    SET auth_state = 'token_rejected', auth_error = ?, last_error = ?,
                        last_check_at_ms = ?, updated_at_ms = ?
                    WHERE connection_id = ?
                    """,
                    (err_msg, err_msg, now_err, now_err, cid),
                )
            else:
                conn_err.execute(
                    "UPDATE jira_configs SET last_error = ?, last_check_at_ms = ?, updated_at_ms = ? WHERE connection_id = ?",
                    (err_msg, now_err, now_err, cid),
                )
            _emit_board_item_changed_conn(conn_err, item_id)
            next_auth_state = "token_rejected" if token_rejected else live_link_err.get("authState", "ok")
            if (
                live_link_err.get("linkLastError") != err_msg
                or live_link_err.get("configLastError") != err_msg
                or live_link_err.get("authState") != next_auth_state
            ):
                _emit_jira_connection_changed_conn(conn_err, pid, connection_id=cid)
            conn_err.commit()
        except BaseException:
            conn_err.rollback()
            board_lane.discard()
            raise
        finally:
            conn_err.close()
        board_lane.committed()
        return {"ok": False, "error": err_msg}


def _apply_inbound_jira_status_conn(
    conn: Any,
    *,
    item_id: str,
    issue_key: str,
    new_board_status: str,
    remote_status: str,
    remote_status_id: str = "",
    remote_updated: str,
    now_ms: int,
) -> bool:
    """Apply a Jira -> Lens status update atomically without triggering an outbound push loop."""
    item = _load_item_for_sync_conn(conn, item_id)
    if item is None:
        return False
    old_status = str(item["status"] or "").strip().lower()
    target_status = str(new_board_status or "").strip().lower()
    if old_status == target_status:
        # Just record the latest remote status/updated timestamp cleanly.
        conn.execute(
            """
            UPDATE jira_issue_links
            SET remote_status = ?, remote_status_id = ?, remote_updated = ?, sync_state = 'synced',
                last_synced_at_ms = ?, last_error = NULL, updated_at_ms = ?
            WHERE item_id = ?
            """,
            (remote_status, remote_status_id, remote_updated, now_ms, now_ms, item_id),
        )
        return False

    now_s = float(now_ms) / 1000.0
    is_terminal = target_status in ("done", "cancelled")
    completed_s = now_s if is_terminal else None

    # 1. Update board_items.
    conn.execute(
        """
        UPDATE board_items
        SET status = ?, status_changed_at = ?, completed_at = ?,
            revision = revision + 1, updated_at = ?
        WHERE id = ?
        """,
        (target_status, now_s, completed_s, now_s, item_id),
    )

    # 2. Mirror into canonical action_items if present.
    if _table_exists(conn, "action_items"):
        arow = conn.execute(
            "SELECT item_json FROM action_items WHERE id = ?",
            (item_id,),
        ).fetchone()
        if arow is not None:
            try:
                obj = json.loads(arow[0]) if arow[0] else {}
            except ValueError:
                obj = {}
            if isinstance(obj, dict):
                prev_upd = obj.get("updatedAt")
                prev_ms = int(prev_upd) if isinstance(prev_upd, int) and not isinstance(prev_upd, bool) else 0
                written_ms = max(now_ms, prev_ms + 1)
                obj["status"] = target_status
                obj["updatedAt"] = written_ms
                obj["statusChangedAt"] = written_ms
                if is_terminal:
                    obj["completedAt"] = obj.get("completedAt") or written_ms
                else:
                    obj["completedAt"] = None
                conn.execute(
                    """
                    UPDATE action_items
                    SET status = ?, item_json = ?, updated_at = ?,
                        status_changed_at = ?, completed_at = ?
                    WHERE id = ?
                    """,
                    (
                        target_status,
                        json.dumps(obj, separators=(",", ":"), sort_keys=True),
                        float(written_ms) / 1000.0,
                        float(written_ms) / 1000.0,
                        float(obj["completedAt"]) / 1000.0 if isinstance(obj.get("completedAt"), int) else None,
                        item_id,
                    ),
                )

    # 3. Record concise audit update if action_item_updates exists.
    if _table_exists(conn, "action_item_updates"):
        try:
            from lens.domains.projects.action_item_updates import insert_update

            insert_update(
                conn,
                item_id=item_id,
                kind="note",
                body=f"Jira {issue_key} status changed to {remote_status or target_status}",
                author="jira-sync",
                source="bus",
                now_s=now_s,
            )
        except Exception as exc:  # noqa: BLE001
            logger.debug("jira audit update insert skipped for %s: %s", item_id, exc)

    # 4. Recompute hash with updated status so outbound push does NOT echo this change back.
    updated_item = {**item, "status": target_status}
    cid_row = conn.execute(
        "SELECT connection_id FROM jira_issue_links WHERE item_id = ?",
        (item_id,),
    ).fetchone()
    owner_info = _resolve_owner_for_jira_conn(
        conn,
        item["projectId"],
        str(cid_row[0] or "") if cid_row else "",
        item.get("owner"),
    )
    new_hash = _compute_payload_hash(
        updated_item,
        owner_is_person=bool(owner_info["isPerson"]),
        jira_assignee_account_id=str(owner_info["jiraAccountId"] or ""),
    )
    conn.execute(
        """
        UPDATE jira_issue_links
        SET remote_status = ?, remote_status_id = ?, remote_updated = ?, sync_state = 'synced',
            pending_push = 0, last_synced_at_ms = ?, last_pushed_hash = ?,
            last_error = NULL, updated_at_ms = ?
        WHERE item_id = ?
        """,
        (remote_status, remote_status_id, remote_updated, now_ms, new_hash, now_ms, item_id),
    )

    # 5. Stage standard board.changed + board_events with cause='jira.poll' (zero echo loop!).
    board_lane.stage(conn, "item", item_id, {"kind": "item", "id": item_id, "updated": True})
    board_store._stage_board_event(
        conn,
        event_type="item.status_changed",
        item_id=item_id,
        actor="jira-sync",
        cause="jira.poll",
        payload={
            "itemId": item_id,
            "itemRef": item.get("ref") or item_id,
            "projectId": item["projectId"] or None,
            "actor": "jira-sync",
            "jiraIssueKey": issue_key,
            "before": {"status": old_status},
            "after": {"status": target_status},
        },
    )
    return True


def _reporter_flat_metadata(reporter: dict[str, str] | None) -> dict[str, Any]:
    if not isinstance(reporter, dict) or reporter.get("source") != "jira":
        return {}
    out: dict[str, Any] = {
        "externalReporterSource": "jira",
        "externalReporterSite": str(reporter.get("site") or ""),
        "externalReporterAccountId": str(reporter.get("accountId") or ""),
        "externalReporterName": str(reporter.get("displayName") or ""),
    }
    avatar = str(reporter.get("avatarUrl") or "").strip()
    if avatar:
        out["externalReporterAvatarUrl"] = avatar
    return out


def _apply_local_item_fields_conn(
    conn: Any,
    *,
    item_id: str,
    title: str | None = None,
    description: str | None = None,
    priority: str | None = None,
    set_owner: bool = False,
    owner: str = "",
    extra_metadata: dict[str, Any] | None = None,
    now_ms: int,
) -> bool:
    """Update title/description/priority/owner/flat-metadata on both ``board_items`` and ``action_items``."""
    now_s = float(now_ms) / 1000.0
    changed = False
    clean_new_owner = str(owner or "").strip() if set_owner else ""
    prev_board_owner = ""
    item_project_id = ""
    brow = conn.execute(
        "SELECT title, description, priority, owner, project_id, metadata_json, item_json FROM board_items WHERE id = ?",
        (item_id,),
    ).fetchone()
    if brow is not None:
        new_title = title if title is not None else str(brow[0] or "")
        new_desc = description if description is not None else str(brow[1] or "")
        new_prio = priority if priority is not None else str(brow[2] or "medium")
        prev_board_owner = str(brow[3] or "").strip()
        item_project_id = normalize_project_id(brow[4])
        new_owner = clean_new_owner if set_owner else prev_board_owner
        try:
            bmeta = json.loads(brow[5]) if brow[5] else {}
        except ValueError:
            bmeta = {}
        if not isinstance(bmeta, dict):
            bmeta = {}
        meta_changed = False
        if extra_metadata:
            for mk, mv in extra_metadata.items():
                if bmeta.get(mk) != mv:
                    bmeta[mk] = mv
                    meta_changed = True
        owner_changed = set_owner and new_owner != prev_board_owner
        if (
            new_title != str(brow[0] or "")
            or new_desc != str(brow[1] or "")
            or new_prio != str(brow[2] or "medium")
            or owner_changed
            or meta_changed
        ):
            changed = True
            try:
                bobj = json.loads(brow[6]) if brow[6] else {}
            except ValueError:
                bobj = {}
            if isinstance(bobj, dict):
                bobj["title"] = new_title
                bobj["description"] = new_desc
                bobj["priority"] = new_prio
                if set_owner:
                    bobj["assignee"] = {"type": "user", "id": new_owner}
                    bobj["owner"] = "human" if new_owner else "unassigned"
                bobj["metadata"] = bmeta
                bobj["updatedAt"] = now_ms
            conn.execute(
                """
                UPDATE board_items
                SET title = ?, description = ?, priority = ?, owner = ?, metadata_json = ?,
                    item_json = ?, revision = revision + 1, updated_at = ?
                WHERE id = ?
                """,
                (
                    new_title,
                    new_desc,
                    new_prio,
                    new_owner,
                    json.dumps(bmeta, separators=(",", ":"), sort_keys=True),
                    json.dumps(bobj, separators=(",", ":"), sort_keys=True),
                    now_s,
                    item_id,
                ),
            )
            if owner_changed:
                board_store._stage_board_event(
                    conn,
                    event_type="item.reassigned" if prev_board_owner and new_owner else "item.assigned",
                    item_id=item_id,
                    actor="jira-sync",
                    cause="jira.poll",
                    payload={
                        "itemId": item_id,
                        "projectId": item_project_id or None,
                        "actor": "jira-sync",
                        "before": {"owner": prev_board_owner},
                        "after": {"owner": new_owner},
                    },
                )
    if _table_exists(conn, "action_items"):
        arow = conn.execute("SELECT item_json FROM action_items WHERE id = ?", (item_id,)).fetchone()
        if arow is not None:
            try:
                obj = json.loads(arow[0]) if arow[0] else {}
            except ValueError:
                obj = {}
            if isinstance(obj, dict):
                ameta = dict(obj.get("metadata") or {}) if isinstance(obj.get("metadata"), dict) else {}
                a_changed = False
                if title is not None and str(obj.get("title") or "") != title:
                    obj["title"] = title
                    a_changed = True
                if description is not None and str(obj.get("description") or "") != description:
                    obj["description"] = description
                    a_changed = True
                if priority is not None and str(obj.get("priority") or "medium") != priority:
                    obj["priority"] = priority
                    a_changed = True
                if set_owner:
                    prev_a = obj.get("assignee")
                    prev_aid = str(prev_a.get("id") or "").strip() if isinstance(prev_a, dict) else ""
                    prev_atype = str(prev_a.get("type") or "user").strip().lower() if isinstance(prev_a, dict) else "user"
                    if prev_aid != clean_new_owner or prev_atype != "user":
                        obj["assignee"] = {"type": "user", "id": clean_new_owner}
                        obj["owner"] = "human" if clean_new_owner else "unassigned"
                        a_changed = True
                if extra_metadata:
                    for mk, mv in extra_metadata.items():
                        if ameta.get(mk) != mv:
                            ameta[mk] = mv
                            a_changed = True
                if a_changed:
                    changed = True
                    obj["metadata"] = ameta
                    prev_upd = obj.get("updatedAt")
                    prev_ms = int(prev_upd) if isinstance(prev_upd, int) and not isinstance(prev_upd, bool) else 0
                    written_ms = max(now_ms, prev_ms + 1)
                    obj["updatedAt"] = written_ms
                    assignee_obj = obj.get("assignee") if isinstance(obj.get("assignee"), dict) else {"type": "user", "id": ""}
                    conn.execute(
                        """
                        UPDATE action_items
                        SET title = ?, description = ?, priority = ?, assignee_json = ?,
                            metadata_json = ?, item_json = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            str(obj.get("title") or ""),
                            str(obj.get("description") or ""),
                            str(obj.get("priority") or "medium"),
                            json.dumps(assignee_obj, separators=(",", ":"), sort_keys=True),
                            json.dumps(ameta, separators=(",", ":"), sort_keys=True),
                            json.dumps(obj, separators=(",", ":"), sort_keys=True),
                            float(written_ms) / 1000.0,
                            item_id,
                        ),
                    )
    return changed


def _resolve_inbound_board_status_conn(
    conn: Any,
    *,
    pid: str,
    remote_status: str,
    remote_status_id: str,
    cat_key: str,
    status_mapping: dict[str, str],
) -> str:
    mapped = jira_status_to_board_status(
        remote_status,
        cat_key,
        status_id=remote_status_id,
        status_mapping=status_mapping,
    )
    fallback = "backlog" if "backlog" in str(remote_status or "").strip().lower() else "todo"
    candidate = mapped or fallback
    try:
        from lens.domains.projects.action_column_rules import ColumnsCache

        cols = ColumnsCache(conn).get(pid)
        valid_ids = {c.id for c in cols.columns}
        if candidate in valid_ids:
            return candidate
        if fallback in valid_ids:
            return fallback
        if "todo" in valid_ids:
            return "todo"
        if cols.columns:
            return cols.columns[0].id
    except Exception:
        pass
    return candidate


def _create_inbound_jira_ticket_conn(
    conn: Any,
    *,
    pid: str,
    site_url: str,
    cid: str,
    issue: dict[str, Any],
    status_mapping: dict[str, str],
    inbound_since_ms: int | None,
    now_ms: int,
) -> dict[str, str] | None:
    """Create a new Lens ticket for a newly discovered Jira issue (unassigned, manual)."""
    issue_key = str(issue.get("key") or "").strip()
    issue_id = str(issue.get("id") or "").strip()
    if not issue_key:
        return None
    if _is_issue_already_known_conn(conn, site_url=site_url, issue_id=issue_id, issue_key=issue_key):
        return None
    fields = issue.get("fields") if isinstance(issue.get("fields"), dict) else {}
    created_ms = parse_jira_timestamp_ms(fields.get("created"))
    if inbound_since_ms is not None:
        if created_ms is None or created_ms < inbound_since_ms:
            return None

    summary = str(fields.get("summary") or "").strip() or f"Jira {issue_key}"
    desc_md, desc_lossy = adf_to_markdown(fields.get("description"))
    desc_adf_hash = adf_digest(fields.get("description"))
    priority = jira_priority_to_board(fields.get("priority"))
    status_obj = fields.get("status") if isinstance(fields.get("status"), dict) else {}
    remote_status = str(status_obj.get("name") or "").strip()
    remote_status_id = str(status_obj.get("id") or "").strip()
    cat_obj = status_obj.get("statusCategory") if isinstance(status_obj.get("statusCategory"), dict) else {}
    cat_key = str(cat_obj.get("key") or "").strip()
    remote_updated = str(fields.get("updated") or "").strip()

    board_status = _resolve_inbound_board_status_conn(
        conn,
        pid=pid,
        remote_status=remote_status,
        remote_status_id=remote_status_id,
        cat_key=cat_key,
        status_mapping=status_mapping,
    )
    reporter = extract_external_reporter(fields, site_url)
    reporter_json = json.dumps(reporter, separators=(",", ":"), sort_keys=True) if reporter else ""
    remote_assignee = extract_jira_assignee(fields, site_url)
    remote_acc_id = remote_assignee["accountId"] if remote_assignee else ""
    remote_acc_name = remote_assignee["displayName"] if remote_assignee else ""
    remote_acc_avatar = remote_assignee["avatarUrl"] if remote_assignee else ""
    mapped_person = _find_person_for_jira_account_conn(conn, pid, cid, remote_acc_id)
    assigned_person_id = mapped_person["personId"] if mapped_person else ""

    raw_labels = fields.get("labels") if isinstance(fields.get("labels"), list) else []
    clean_labels = [
        str(lb).strip()
        for lb in raw_labels
        if isinstance(lb, str) and str(lb).strip() and not str(lb).strip().lower().startswith("agent:")
    ]

    item_id = f"act_{uuid.uuid4().hex[:16]}"
    metadata: dict[str, Any] = {
        "ticketType": "issue",
        "externalData": True,
        **_reporter_flat_metadata(reporter),
    }

    from lens.domains.projects.action_items import _normalize_action_item_dict, _upsert_action_item

    item_dict = _normalize_action_item_dict(
        {
            "id": item_id,
            "title": summary,
            "description": desc_md,
            "status": board_status,
            "priority": priority,
            "assignee": {"type": "user", "id": assigned_person_id},
            "owner": "human" if assigned_person_id else "unassigned",
            "executionMode": "manual",
            "source": "jira",
            "origin": {"type": "user", "id": ""},
            "egregoreProjectId": pid,
            "labels": clean_labels,
            "externalId": issue_key,
            "metadata": metadata,
            "createdAt": now_ms,
            "updatedAt": now_ms,
            "statusChangedAt": now_ms,
        }
    )

    ref_number: int | None = None
    if _table_exists(conn, "action_items"):
        ref_number = _upsert_action_item(conn, item_dict)
    board_store.sync_legacy_action_item(
        conn,
        {**item_dict, "owner": assigned_person_id},
        ref_number,
        before_dict=None,
        actor="jira-sync",
        sync_brief_links=False,
    )

    if _table_exists(conn, "action_item_updates"):
        try:
            from lens.domains.projects.action_item_updates import insert_update

            rep_name = str((reporter or {}).get("displayName") or "").strip()
            note_body = f"made in Jira by {rep_name}" if rep_name else "made in Jira"
            insert_update(
                conn,
                item_id=item_id,
                kind="note",
                body=note_body,
                author="jira-sync",
                source="bus",
                now_s=float(now_ms) / 1000.0,
            )
        except Exception as exc:  # noqa: BLE001
            logger.debug("jira inbound creation note skipped for %s: %s", item_id, exc)

    issue_url = _issue_browse_url(site_url, issue_key)
    payload_hash = _compute_payload_hash(
        {
            "title": summary,
            "description": desc_md,
            "status": board_status,
            "priority": priority,
            "owner": assigned_person_id,
            "labels": clean_labels,
        },
        owner_is_person=bool(assigned_person_id),
        jira_assignee_account_id=remote_acc_id if assigned_person_id else "",
    )
    conn.execute(
        """
        INSERT INTO jira_issue_links
        (item_id, project_id, connection_id, issue_key, issue_id, issue_url, sync_state, pending_push,
         remote_status, remote_status_id, remote_updated,
         remote_title, remote_description_md, remote_description_adf_hash, remote_description_lossy,
         remote_priority, base_title, base_description, base_priority, conflict_json,
         external_reporter_json,
         remote_assignee_account_id, remote_assignee_name, remote_assignee_avatar_url,
         base_assignee_account_id, base_owner,
         last_synced_at_ms, last_pushed_hash, last_error, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, 'synced', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        """,
        (
            item_id,
            pid,
            cid,
            issue_key,
            issue_id,
            issue_url,
            remote_status,
            remote_status_id,
            remote_updated,
            summary,
            desc_md,
            desc_adf_hash,
            1 if desc_lossy else 0,
            priority,
            summary,
            desc_md,
            priority,
            reporter_json,
            remote_acc_id,
            remote_acc_name,
            remote_acc_avatar,
            remote_acc_id,
            assigned_person_id,
            now_ms,
            payload_hash,
            now_ms,
        ),
    )
    _record_seen_issue_conn(
        conn,
        site_url=site_url,
        issue_id=issue_id,
        issue_key=issue_key,
        item_id=item_id,
        project_id=pid,
        origin="jira",
        now_ms=now_ms,
    )
    board_lane.stage(conn, "item", item_id, {"kind": "item", "id": item_id, "created": True})
    ref_label = f"T-{int(ref_number)}" if ref_number is not None else item_id
    return {"itemId": item_id, "ref": ref_label, "issueKey": issue_key, "title": summary}


def _apply_inbound_jira_fields_conn(
    conn: Any,
    *,
    item_id: str,
    issue_key: str,
    fields: dict[str, Any],
    link_info: dict[str, Any],
    site_url: str,
    cid: str = "",
    now_ms: int,
) -> bool:
    """Pull title, description, priority, and assignee changes from Jira, surfacing conflicts without overwriting."""
    item = _load_item_for_sync_conn(conn, item_id)
    if item is None:
        return False

    pid = item["projectId"]
    eff_cid = normalize_connection_id(cid) or normalize_connection_id(link_info.get("connectionId"))
    remote_title = str(fields.get("summary") or "").strip()
    remote_desc_md, remote_desc_lossy = adf_to_markdown(fields.get("description"))
    remote_adf_hash = adf_digest(fields.get("description"))
    remote_priority = jira_priority_to_board(fields.get("priority"))
    remote_updated = str(fields.get("updated") or "").strip()
    reporter_json = str(link_info.get("externalReporterJson") or "")
    prev_remote_acc_id = str(link_info.get("remoteAssigneeAccountId") or "").strip()
    prev_remote_acc_name = str(link_info.get("remoteAssigneeName") or "").strip()
    prev_remote_acc_avatar = str(link_info.get("remoteAssigneeAvatarUrl") or "").strip()
    remote_assignee_state, remote_assignee = parse_jira_assignee_field(fields, site_url)
    assignee_known = remote_assignee_state in ("valid", "cleared")
    if assignee_known:
        remote_acc_id = remote_assignee["accountId"] if remote_assignee else ""
        remote_acc_name = remote_assignee["displayName"] if remote_assignee else ""
        remote_acc_avatar = remote_assignee["avatarUrl"] if remote_assignee else ""
    else:
        remote_acc_id = prev_remote_acc_id
        remote_acc_name = prev_remote_acc_name
        remote_acc_avatar = prev_remote_acc_avatar

    owner_info = _resolve_owner_for_jira_conn(conn, pid, eff_cid, item.get("owner"))
    local_owner_label = _owner_display_label_conn(conn, pid, item.get("owner"))
    remote_mapped = (
        _find_person_for_jira_account_conn(conn, pid, eff_cid, remote_acc_id)
        if assignee_known
        else None
    )
    remote_mapped_pid = remote_mapped["personId"] if remote_mapped else ""
    remote_mapped_name = remote_mapped["name"] if remote_mapped else ""

    base_title = str(link_info.get("baseTitle") or "")
    base_desc = str(link_info.get("baseDescription") or "")
    base_priority = str(link_info.get("basePriority") or "")
    base_adf_hash = str(link_info.get("remoteDescriptionAdfHash") or "")
    base_acc_id = str(link_info.get("baseAssigneeAccountId") or "").strip()
    base_owner = str(link_info.get("baseOwner") or "").strip()
    has_base = bool(base_title or base_desc or base_priority or base_owner or base_acc_id)

    apply_remote, conflicts = _detect_field_conflicts(
        local_title=item["title"],
        local_desc=item["description"],
        local_priority=item["priority"],
        remote_title=remote_title,
        remote_desc_md=remote_desc_md,
        remote_desc_adf_hash=remote_adf_hash,
        remote_priority=remote_priority,
        base_title=base_title,
        base_desc=base_desc,
        base_desc_adf_hash=base_adf_hash,
        base_priority=base_priority,
        has_base=has_base,
        check_assignee=assignee_known,
        local_owner=owner_info["canonicalOwner"],
        local_owner_label=local_owner_label,
        local_assignee_account_id=owner_info["jiraAccountId"],
        remote_assignee_account_id=remote_acc_id,
        remote_assignee_name=remote_acc_name,
        remote_mapped_person_id=remote_mapped_pid,
        remote_mapped_person_name=remote_mapped_name,
        base_owner=base_owner,
        base_assignee_account_id=base_acc_id,
    )

    changed = False
    if apply_remote:
        changed = _apply_local_item_fields_conn(
            conn,
            item_id=item_id,
            title=apply_remote.get("title"),
            description=apply_remote.get("description"),
            priority=apply_remote.get("priority"),
            set_owner="assignee" in apply_remote,
            owner=str(apply_remote.get("assignee") or ""),
            now_ms=now_ms,
        ) or changed

    new_title = apply_remote.get("title", item["title"])
    new_desc = apply_remote.get("description", item["description"])
    new_prio = apply_remote.get("priority", item["priority"])
    new_owner = str(apply_remote["assignee"]) if "assignee" in apply_remote else owner_info["canonicalOwner"]
    new_owner_info = (
        _resolve_owner_for_jira_conn(conn, pid, eff_cid, new_owner)
        if "assignee" in apply_remote
        else owner_info
    )

    prev_conflict_json = str(link_info.get("conflictJson") or "").strip()
    prev_fields = None
    if prev_conflict_json:
        try:
            prev_fields = json.loads(prev_conflict_json).get("fields")
        except ValueError:
            prev_fields = None
    if (
        not assignee_known
        and isinstance(prev_fields, dict)
        and isinstance(prev_fields.get("assignee"), dict)
        and "assignee" not in conflicts
    ):
        conflicts["assignee"] = prev_fields["assignee"]

    next_base_title = base_title if "title" in conflicts else (remote_title if "title" in apply_remote else (base_title or str(new_title or "").strip()))
    next_base_desc = base_desc if "description" in conflicts else (remote_desc_md if "description" in apply_remote else (base_desc or str(new_desc or "").strip()))
    next_base_prio = base_priority if "priority" in conflicts else (remote_priority if "priority" in apply_remote else (base_priority or str(new_prio or "medium").strip().lower()))
    next_base_owner = base_owner if ("assignee" in conflicts or not assignee_known) else (new_owner if "assignee" in apply_remote else (base_owner or new_owner))
    next_base_acc_id = base_acc_id if ("assignee" in conflicts or not assignee_known) else remote_acc_id
    next_adf_hash = base_adf_hash if "description" in conflicts else remote_adf_hash
    next_desc_lossy = link_info.get("remoteDescriptionLossy", False) if "description" in conflicts else remote_desc_lossy
    ext_assignee_changed = assignee_known and ((remote_acc_id != prev_remote_acc_id) or (remote_acc_name != prev_remote_acc_name))

    if conflicts:
        conflict_payload = {
            "detectedAt": now_ms,
            "issueKey": issue_key,
            "remoteAdfHash": remote_adf_hash,
            "fields": conflicts,
        }
        new_conflict_json = json.dumps(conflict_payload, separators=(",", ":"), sort_keys=True)
        field_names = ", ".join(sorted(conflicts.keys()))
        conflict_err = f"Sync conflict with Jira {issue_key} on {field_names}; choose which version to keep."
        conn.execute(
            """
            UPDATE jira_issue_links
            SET sync_state = 'error', pending_push = 0,
                remote_title = ?, remote_description_md = ?,
                remote_description_adf_hash = ?, remote_description_lossy = ?,
                remote_priority = ?, remote_updated = ?,
                remote_assignee_account_id = ?, remote_assignee_name = ?, remote_assignee_avatar_url = ?,
                base_title = ?, base_description = ?, base_priority = ?,
                base_owner = ?, base_assignee_account_id = ?,
                conflict_json = ?, external_reporter_json = ?,
                last_error = ?, updated_at_ms = ?
            WHERE item_id = ?
            """,
            (
                remote_title,
                remote_desc_md,
                next_adf_hash,
                1 if next_desc_lossy else 0,
                remote_priority,
                remote_updated,
                remote_acc_id,
                remote_acc_name,
                remote_acc_avatar,
                next_base_title,
                next_base_desc,
                next_base_prio,
                next_base_owner,
                next_base_acc_id,
                new_conflict_json,
                reporter_json,
                conflict_err,
                now_ms,
                item_id,
            ),
        )
        if prev_fields != conflicts or ext_assignee_changed:
            changed = True
            if prev_fields != conflicts and _table_exists(conn, "action_item_updates"):
                try:
                    from lens.domains.projects.action_item_updates import insert_update

                    insert_update(
                        conn,
                        item_id=item_id,
                        kind="note",
                        body=conflict_err,
                        author="jira-sync",
                        source="bus",
                        now_s=float(now_ms) / 1000.0,
                    )
                except Exception:
                    pass
        if changed:
            _emit_board_item_changed_conn(conn, item_id)
        return changed

    updated_item = {
        **item,
        "title": new_title,
        "description": new_desc,
        "priority": new_prio,
        "owner": new_owner,
    }
    new_hash = _compute_payload_hash(
        updated_item,
        owner_is_person=bool(new_owner_info["isPerson"]),
        jira_assignee_account_id=str(new_owner_info["jiraAccountId"] or ""),
    )
    had_conflict = bool(str(link_info.get("conflictJson") or "").strip())
    conn.execute(
        """
        UPDATE jira_issue_links
        SET remote_title = ?, remote_description_md = ?,
            remote_description_adf_hash = ?, remote_description_lossy = ?,
            remote_priority = ?, remote_updated = ?,
            remote_assignee_account_id = ?, remote_assignee_name = ?, remote_assignee_avatar_url = ?,
            base_title = ?, base_description = ?, base_priority = ?,
            base_owner = ?, base_assignee_account_id = ?,
            conflict_json = '', external_reporter_json = ?,
            sync_state = 'synced', pending_push = 0,
            last_synced_at_ms = ?, last_pushed_hash = ?, last_error = NULL, updated_at_ms = ?
        WHERE item_id = ?
        """,
        (
            remote_title,
            remote_desc_md,
            next_adf_hash,
            1 if next_desc_lossy else 0,
            remote_priority,
            remote_updated,
            remote_acc_id,
            remote_acc_name,
            remote_acc_avatar,
            next_base_title,
            next_base_desc,
            next_base_prio,
            next_base_owner,
            next_base_acc_id,
            reporter_json,
            now_ms,
            new_hash,
            now_ms,
            item_id,
        ),
    )
    if changed or had_conflict or ext_assignee_changed:
        _emit_board_item_changed_conn(conn, item_id)
    return changed or ext_assignee_changed


def resolve_jira_conflict(
    item_id: str,
    *,
    choices: dict[str, str] | str | None,
) -> dict[str, Any]:
    """Resolve a pending Jira sync conflict on one ticket by keeping Lens or Jira values per field.

    Before overwriting Jira with any ``local`` choice, fetches the live Jira issue to confirm
    Jira did not change again since the conflict was captured.
    """
    clean_id = str(item_id or "").strip()
    if not clean_id:
        return {"ok": False, "error": "itemId is required"}

    conn0 = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn0)
        item = _load_item_for_sync_conn(conn0, clean_id)
        if item is None:
            return {"ok": False, "error": f"Unknown or archived item: {clean_id}"}
        pid = item["projectId"]
    finally:
        conn0.close()

    with _project_lock(pid):
        # 1. Inspect stored conflict and parse user's explicit choices before any network write.
        conn_pre = board_store._connect_ui_cache_db()
        try:
            _ensure_ready_conn(conn_pre)
            item_pre = _load_item_for_sync_conn(conn_pre, clean_id)
            if item_pre is None:
                return {"ok": False, "error": f"Unknown or archived item: {clean_id}"}
            conn_row_pre = _get_project_link_row(conn_pre, pid)
            lrow_pre = conn_pre.execute(
                """
                SELECT issue_key, remote_title, remote_description_md, remote_description_adf_hash,
                       remote_description_lossy, remote_priority, conflict_json,
                       base_title, base_description, base_priority, remote_updated
                FROM jira_issue_links
                WHERE item_id = ?
                """,
                (clean_id,),
            ).fetchone()
        finally:
            conn_pre.close()

        if lrow_pre is None:
            return {"ok": False, "error": "Ticket is not linked to Jira"}
        issue_key_pre = str(lrow_pre[0] or "").strip()
        conflict_raw_pre = str(lrow_pre[6] or "").strip()
        if not conflict_raw_pre:
            return {"ok": True, "resolved": False, "issueKey": issue_key_pre}
        try:
            conflict_obj_pre = json.loads(conflict_raw_pre)
        except ValueError:
            conflict_obj_pre = {}
        cfields_pre = conflict_obj_pre.get("fields") if isinstance(conflict_obj_pre, dict) else {}
        if not isinstance(cfields_pre, dict) or not cfields_pre:
            return {"ok": True, "resolved": False, "issueKey": issue_key_pre}

        resolved_choices: dict[str, str] = {}
        if isinstance(choices, str):
            pick = choices.strip().lower()
            if pick not in ("local", "remote"):
                return {"ok": False, "error": "choice must be 'local' or 'remote'"}
            for fname in cfields_pre:
                resolved_choices[fname] = pick
        elif isinstance(choices, dict):
            for fname in cfields_pre:
                pick = str(choices.get(fname) or "").strip().lower()
                if pick not in ("local", "remote"):
                    return {"ok": False, "error": f"Missing or invalid choice for '{fname}' (use 'local' or 'remote')"}
                resolved_choices[fname] = pick
        else:
            return {"ok": False, "error": "choices must be 'local', 'remote', or a per-field map"}

        wants_local_push = any(pick == "local" for pick in resolved_choices.values())

        # 2. If any choice will overwrite Jira, fetch the live Jira issue before entering the
        # write transaction, then recompute stale/disjoint merges strictly inside BEGIN IMMEDIATE
        # against the live board_items and jira_issue_links rows.
        live_snapshot: tuple[str, str, bool, str, str, str, bool, str, str, str] | None = None
        if wants_local_push and conn_row_pre is not None and issue_key_pre:
            try:
                client_chk = _client_for_config(conn_row_pre)
                live_issue = client_chk.get_issue(issue_key_pre)
            except JiraSyncError as exc:
                return {"ok": False, "resolved": False, "pushed": False, "error": str(exc)}
            live_fields = live_issue.get("fields") if isinstance(live_issue.get("fields"), dict) else {}
            if live_fields:
                r_title = str(live_fields.get("summary") or "").strip()
                r_desc_md, r_desc_lossy = adf_to_markdown(live_fields.get("description"))
                r_adf_hash = adf_digest(live_fields.get("description"))
                r_priority = jira_priority_to_board(live_fields.get("priority"))
                live_updated = str(live_fields.get("updated") or "").strip()
                r_assignee_state, r_assignee = parse_jira_assignee_field(live_fields, conn_row_pre["siteUrl"])
                r_assignee_known = r_assignee_state in ("valid", "cleared")
                r_acc_id = r_assignee["accountId"] if r_assignee else ""
                r_acc_name = r_assignee["displayName"] if r_assignee else ""
                r_acc_avatar = r_assignee["avatarUrl"] if r_assignee else ""
                live_snapshot = (
                    r_title,
                    r_desc_md,
                    r_desc_lossy,
                    r_adf_hash,
                    r_priority,
                    live_updated,
                    r_assignee_known,
                    r_acc_id,
                    r_acc_name,
                    r_acc_avatar,
                )

        now_ms = _now_ms()
        force_send_desc = resolved_choices.get("description") == "local"
        force_send_assignee = resolved_choices.get("assignee") == "local"
        need_push = wants_local_push
        stale_conflict_err: str | None = None
        conn = board_store._connect_ui_cache_db()
        try:
            _ensure_ready_conn(conn)
            conn.execute("BEGIN IMMEDIATE")
            item = _load_item_for_sync_conn(conn, clean_id)
            if item is None:
                conn.rollback()
                return {"ok": False, "error": f"Unknown or archived item: {clean_id}"}
            lrow = conn.execute(
                """
                SELECT issue_key, remote_title, remote_description_md, remote_description_adf_hash,
                       remote_description_lossy, remote_priority, conflict_json,
                       base_title, base_description, base_priority, pending_push, last_pushed_hash,
                       remote_assignee_account_id, remote_assignee_name, remote_assignee_avatar_url,
                       base_assignee_account_id, base_owner, connection_id
                FROM jira_issue_links
                WHERE item_id = ?
                """,
                (clean_id,),
            ).fetchone()
            if lrow is None:
                conn.rollback()
                return {"ok": False, "error": "Ticket is not linked to Jira"}
            issue_key = str(lrow[0] or "").strip()
            conflict_raw = str(lrow[6] or "").strip()
            if conflict_raw != conflict_raw_pre:
                conn.rollback()
                return {
                    "ok": False,
                    "resolved": False,
                    "conflict": True,
                    "error": "Conflict changed while applying choice; review the latest values and choose again.",
                }
            cfields = cfields_pre
            link_cid = normalize_connection_id(lrow[17]) or (conn_row_pre["connectionId"] if conn_row_pre else "")
            live_owner_info = _resolve_owner_for_jira_conn(conn, pid, link_cid, item.get("owner"))
            live_owner_label = _owner_display_label_conn(conn, pid, item.get("owner"))

            disjoint_remote_updates: dict[str, Any] = {}
            live_desc_lossy_override: bool | None = None
            live_adf_hash_override: str | None = None
            live_local_by_field = {
                "title": str(item.get("title") or "").strip(),
                "description": str(item.get("description") or "").strip(),
                "priority": str(item.get("priority") or "medium").strip().lower(),
            }
            stored_remote_by_field = {
                "title": str(lrow[1] or "").strip(),
                "description": str(lrow[2] or "").strip(),
                "priority": str(lrow[5] or "").strip().lower(),
            }
            stale_conflicts: dict[str, dict[str, str]] = {}
            stored_r_acc_id = str(lrow[12] or "").strip()
            stored_r_acc_name = str(lrow[13] or "").strip()
            stored_r_acc_avatar = str(lrow[14] or "").strip()
            live_local_owner = live_owner_info["canonicalOwner"]
            live_local_acc = str(live_owner_info["jiraAccountId"] or "").strip()
            if live_snapshot is not None:
                (
                    r_title,
                    r_desc_md,
                    r_desc_lossy,
                    r_adf_hash,
                    r_priority,
                    live_updated,
                    r_assignee_known,
                    raw_r_acc_id,
                    raw_r_acc_name,
                    raw_r_acc_avatar,
                ) = live_snapshot
                r_acc_id = raw_r_acc_id if r_assignee_known else stored_r_acc_id
                r_acc_name = raw_r_acc_name if r_assignee_known else stored_r_acc_name
                r_acc_avatar = raw_r_acc_avatar if r_assignee_known else stored_r_acc_avatar
                r_mapped = _find_person_for_jira_account_conn(conn, pid, link_cid, r_acc_id)
                r_mapped_pid = r_mapped["personId"] if r_mapped else ""
                r_mapped_name = r_mapped["name"] if r_mapped else ""
                live_by_field = {"title": r_title, "description": r_desc_md, "priority": r_priority}
                captured_adf_hash = str(conflict_obj_pre.get("remoteAdfHash") or "")
                for fname, fentry in cfields.items():
                    if fname == "assignee":
                        captured_local_owner = canonicalize_owner_id(fentry.get("localOwnerId"))
                        captured_local_acc = str(fentry.get("localAccountId") or "").strip()
                        captured_remote_acc = str(fentry.get("remoteAccountId") or "").strip()
                        captured_remote_owner = canonicalize_owner_id(fentry.get("remoteOwnerId"))
                        local_link_moved = (
                            ("localAccountId" in fentry and live_local_acc != captured_local_acc)
                            or (
                                resolved_choices.get("assignee") == "local"
                                and live_owner_info["isPerson"]
                                and not live_local_acc
                                and "localAccountId" not in fentry
                            )
                        )
                        remote_acc_moved = r_assignee_known and (r_acc_id != captured_remote_acc)
                        remote_link_moved = r_mapped_pid != captured_remote_owner
                        if (
                            live_local_owner != captured_local_owner
                            or local_link_moved
                            or remote_acc_moved
                            or remote_link_moved
                        ):
                            stale_conflicts["assignee"] = {
                                "local": live_owner_label or "Nobody",
                                "remote": (
                                    r_mapped_name
                                    if r_mapped_pid
                                    else (f"{r_acc_name} (from Jira)" if r_acc_name else "Nobody")
                                ),
                                "localOwnerId": live_local_owner,
                                "localAccountId": live_local_acc,
                                "remoteOwnerId": r_mapped_pid,
                                "remoteAccountId": r_acc_id,
                            }
                        continue
                    desc_adf_moved = (
                        fname == "description"
                        and bool(r_adf_hash)
                        and bool(captured_adf_hash)
                        and r_adf_hash != captured_adf_hash
                    )
                    remote_moved = fname in live_by_field and (
                        live_by_field[fname] != str(fentry.get("remote") or "") or desc_adf_moved
                    )
                    local_moved = (
                        fname in live_local_by_field
                        and live_local_by_field[fname] != str(fentry.get("local") or "").strip()
                    )
                    if remote_moved or local_moved:
                        stale_conflicts[fname] = {
                            "local": live_local_by_field.get(fname, ""),
                            "remote": live_by_field.get(fname, str(fentry.get("remote") or "")),
                        }
                # Recompute non-conflicted field merge against LIVE item & link rows so an
                # edit committed during get_issue() surfaces a conflict instead of being clobbered.
                apply_extra, extra_conflicts = _detect_field_conflicts(
                    local_title=item["title"],
                    local_desc=item["description"],
                    local_priority=item["priority"],
                    remote_title=r_title,
                    remote_desc_md=r_desc_md,
                    remote_desc_adf_hash=r_adf_hash,
                    remote_priority=r_priority,
                    base_title=str(lrow[7] or ""),
                    base_desc=str(lrow[8] or ""),
                    base_desc_adf_hash=str(lrow[3] or ""),
                    base_priority=str(lrow[9] or ""),
                    has_base=bool(lrow[7] or lrow[8] or lrow[9] or lrow[15] or lrow[16]),
                    check_assignee=r_assignee_known,
                    local_owner=live_local_owner,
                    local_owner_label=live_owner_label,
                    local_assignee_account_id=live_local_acc,
                    remote_assignee_account_id=r_acc_id,
                    remote_assignee_name=r_acc_name,
                    remote_mapped_person_id=r_mapped_pid,
                    remote_mapped_person_name=r_mapped_name,
                    base_owner=str(lrow[16] or ""),
                    base_assignee_account_id=str(lrow[15] or ""),
                )
                for fname, fval in extra_conflicts.items():
                    if fname not in cfields:
                        stale_conflicts[fname] = fval
                if not stale_conflicts:
                    for fname, val in apply_extra.items():
                        if fname not in cfields:
                            disjoint_remote_updates[fname] = val
                            if fname == "description":
                                live_desc_lossy_override = r_desc_lossy
                                live_adf_hash_override = r_adf_hash
            else:
                # Even without a live Jira fetch (all-"remote" choices), verify local values AND
                # both person-to-Jira link mappings did not change since the conflict was captured.
                for fname, fentry in cfields.items():
                    if fname == "assignee":
                        captured_local_owner = canonicalize_owner_id(fentry.get("localOwnerId"))
                        captured_local_acc = str(fentry.get("localAccountId") or "").strip()
                        captured_remote_acc = str(fentry.get("remoteAccountId") or "").strip()
                        captured_remote_owner = canonicalize_owner_id(fentry.get("remoteOwnerId"))
                        eff_rem_acc = stored_r_acc_id or captured_remote_acc
                        r_mapped = _find_person_for_jira_account_conn(conn, pid, link_cid, eff_rem_acc)
                        r_mapped_pid = r_mapped["personId"] if r_mapped else ""
                        r_mapped_name = r_mapped["name"] if r_mapped else ""
                        local_link_moved = "localAccountId" in fentry and live_local_acc != captured_local_acc
                        remote_link_moved = r_mapped_pid != captured_remote_owner
                        if (
                            live_local_owner != captured_local_owner
                            or local_link_moved
                            or remote_link_moved
                        ):
                            stale_conflicts["assignee"] = {
                                "local": live_owner_label or "Nobody",
                                "remote": (
                                    r_mapped_name
                                    if r_mapped_pid
                                    else (
                                        f"{stored_r_acc_name} (from Jira)"
                                        if stored_r_acc_name
                                        else ("Jira user" if eff_rem_acc else "Nobody")
                                    )
                                ),
                                "localOwnerId": live_local_owner,
                                "localAccountId": live_local_acc,
                                "remoteOwnerId": r_mapped_pid,
                                "remoteAccountId": eff_rem_acc,
                            }
                        continue
                    if (
                        fname in live_local_by_field
                        and live_local_by_field[fname] != str(fentry.get("local") or "").strip()
                    ):
                        stale_conflicts[fname] = {
                            "local": live_local_by_field[fname],
                            "remote": stored_remote_by_field.get(fname, str(fentry.get("remote") or "")),
                        }

            if stale_conflicts:
                merged_conflicts = {**cfields, **stale_conflicts}
                stale_conflict_err = (
                    f"Jira {issue_key} or ticket fields changed before your choice was applied; "
                    f"review the latest values and choose again."
                )
                if live_snapshot is not None:
                    (
                        r_title,
                        r_desc_md,
                        r_desc_lossy,
                        r_adf_hash,
                        r_priority,
                        live_updated,
                        r_assignee_known,
                        raw_r_acc_id,
                        raw_r_acc_name,
                        raw_r_acc_avatar,
                    ) = live_snapshot
                    r_acc_id = raw_r_acc_id if r_assignee_known else stored_r_acc_id
                    r_acc_name = raw_r_acc_name if r_assignee_known else stored_r_acc_name
                    r_acc_avatar = raw_r_acc_avatar if r_assignee_known else stored_r_acc_avatar
                    conn.execute(
                        """
                        UPDATE jira_issue_links
                        SET remote_title = ?, remote_description_md = ?,
                            remote_description_adf_hash = ?, remote_description_lossy = ?,
                            remote_priority = ?, remote_updated = ?,
                            remote_assignee_account_id = ?, remote_assignee_name = ?, remote_assignee_avatar_url = ?,
                            conflict_json = ?, sync_state = 'error', pending_push = 0,
                            last_error = ?, updated_at_ms = ?
                        WHERE item_id = ?
                        """,
                        (
                            r_title,
                            r_desc_md,
                            r_adf_hash,
                            1 if r_desc_lossy else 0,
                            r_priority,
                            live_updated,
                            r_acc_id,
                            r_acc_name,
                            r_acc_avatar,
                            json.dumps(
                                {
                                    "detectedAt": now_ms,
                                    "issueKey": issue_key,
                                    "remoteAdfHash": r_adf_hash,
                                    "fields": merged_conflicts,
                                },
                                separators=(",", ":"),
                                sort_keys=True,
                            ),
                            stale_conflict_err,
                            now_ms,
                            clean_id,
                        ),
                    )
                else:
                    conn.execute(
                        """
                        UPDATE jira_issue_links
                        SET conflict_json = ?, sync_state = 'error', pending_push = 0,
                            last_error = ?, updated_at_ms = ?
                        WHERE item_id = ?
                        """,
                        (
                            json.dumps(
                                {
                                    "detectedAt": now_ms,
                                    "issueKey": issue_key,
                                    "remoteAdfHash": str(conflict_obj_pre.get("remoteAdfHash") or ""),
                                    "fields": merged_conflicts,
                                },
                                separators=(",", ":"),
                                sort_keys=True,
                            ),
                            stale_conflict_err,
                            now_ms,
                            clean_id,
                        ),
                    )
                _emit_board_item_changed_conn(conn, clean_id)
                conn.commit()

            if stale_conflict_err is None:
                apply_title: str | None = disjoint_remote_updates.get("title")
                apply_desc: str | None = disjoint_remote_updates.get("description")
                apply_prio: str | None = disjoint_remote_updates.get("priority")
                apply_owner_set = "assignee" in disjoint_remote_updates
                apply_owner_val = str(disjoint_remote_updates.get("assignee") or "")
                for fname, pick in resolved_choices.items():
                    if pick == "remote":
                        val = str(cfields[fname].get("remote") or "")
                        if fname == "title":
                            apply_title = val
                        elif fname == "description":
                            apply_desc = val
                        elif fname == "priority":
                            apply_prio = val
                        elif fname == "assignee":
                            apply_owner_set = True
                            rem_acc_c = str(cfields[fname].get("remoteAccountId") or "").strip()
                            rem_mapped_now = (
                                _find_person_for_jira_account_conn(conn, pid, link_cid, rem_acc_c)
                                if rem_acc_c
                                else None
                            )
                            apply_owner_val = rem_mapped_now["personId"] if rem_mapped_now else ""

                if apply_title is not None or apply_desc is not None or apply_prio is not None or apply_owner_set:
                    _apply_local_item_fields_conn(
                        conn,
                        item_id=clean_id,
                        title=apply_title,
                        description=apply_desc,
                        priority=apply_prio,
                        set_owner=apply_owner_set,
                        owner=apply_owner_val,
                        now_ms=now_ms,
                    )

                final_title = apply_title if apply_title is not None else item["title"]
                final_desc = apply_desc if apply_desc is not None else item["description"]
                final_prio = apply_prio if apply_prio is not None else item["priority"]
                final_owner = apply_owner_val if apply_owner_set else live_owner_info["canonicalOwner"]
                final_owner_info = (
                    _resolve_owner_for_jira_conn(conn, pid, link_cid, final_owner)
                    if apply_owner_set
                    else live_owner_info
                )
                cur_remote_title = str(disjoint_remote_updates.get("title", lrow[1] or "")).strip()
                cur_remote_desc = str(disjoint_remote_updates.get("description", lrow[2] or "")).strip()
                cur_remote_prio = str(disjoint_remote_updates.get("priority", lrow[5] or "")).strip().lower()
                cur_remote_acc = (
                    live_snapshot[7]
                    if (live_snapshot is not None and live_snapshot[6])
                    else stored_r_acc_id
                )
                prev_base_title = str(lrow[7] or "")
                prev_base_desc = str(lrow[8] or "")
                prev_base_prio = str(lrow[9] or "")
                prev_base_acc = str(lrow[15] or "").strip()
                prev_base_owner = str(lrow[16] or "").strip()
                prev_pending = bool(lrow[10])
                prev_pushed_hash = str(lrow[11] or "")

                unsent_local = (
                    prev_pending
                    or str(final_title or "").strip() != cur_remote_title
                    or str(final_desc or "").strip() != cur_remote_desc
                    or (
                        bool(cur_remote_prio)
                        and str(final_prio or "medium").strip().lower() != cur_remote_prio
                    )
                )
                need_push = wants_local_push or unsent_local

                # Only advance base_* for fields already matching Jira (chosen remote or applied
                # disjoint remote updates). Fields that still need to be pushed keep Jira's
                # currently acknowledged base until _push_item_locked succeeds.
                next_base_title = (
                    str(final_title or "").strip()
                    if (resolved_choices.get("title") == "remote" or "title" in disjoint_remote_updates)
                    else (cur_remote_title if resolved_choices.get("title") == "local" else prev_base_title)
                )
                next_base_desc = (
                    str(final_desc or "").strip()
                    if (resolved_choices.get("description") == "remote" or "description" in disjoint_remote_updates)
                    else (cur_remote_desc if resolved_choices.get("description") == "local" else prev_base_desc)
                )
                next_base_prio = (
                    str(final_prio or "medium").strip().lower()
                    if (resolved_choices.get("priority") == "remote" or "priority" in disjoint_remote_updates)
                    else (cur_remote_prio if resolved_choices.get("priority") == "local" else prev_base_prio)
                )
                next_base_owner = (
                    final_owner
                    if (resolved_choices.get("assignee") == "remote" or "assignee" in disjoint_remote_updates)
                    else prev_base_owner
                )
                next_base_acc = (
                    cur_remote_acc
                    if (resolved_choices.get("assignee") == "remote" or "assignee" in disjoint_remote_updates)
                    else (cur_remote_acc if resolved_choices.get("assignee") == "local" else prev_base_acc)
                )

                updated_item = {
                    **item,
                    "title": final_title,
                    "description": final_desc,
                    "priority": final_prio,
                    "owner": final_owner,
                }
                next_pushed_hash = (
                    prev_pushed_hash
                    if need_push
                    else _compute_payload_hash(
                        updated_item,
                        owner_is_person=bool(final_owner_info["isPerson"]),
                        jira_assignee_account_id=str(final_owner_info["jiraAccountId"] or ""),
                    )
                )
                next_lossy = (
                    (1 if live_desc_lossy_override else 0)
                    if live_desc_lossy_override is not None
                    else int(lrow[4] or 0)
                )
                next_adf = live_adf_hash_override if live_adf_hash_override is not None else str(lrow[3] or "")
                conn.execute(
                    """
                    UPDATE jira_issue_links
                    SET base_title = ?, base_description = ?, base_priority = ?,
                        base_owner = ?, base_assignee_account_id = ?,
                        remote_description_adf_hash = ?, remote_description_lossy = ?,
                        conflict_json = '', sync_state = ?, pending_push = ?,
                        last_pushed_hash = ?, last_error = NULL, updated_at_ms = ?
                    WHERE item_id = ?
                    """,
                    (
                        next_base_title,
                        next_base_desc,
                        next_base_prio,
                        next_base_owner,
                        next_base_acc,
                        next_adf,
                        next_lossy,
                        "pending" if need_push else "synced",
                        1 if need_push else 0,
                        next_pushed_hash,
                        now_ms,
                        clean_id,
                    ),
                )
                if _table_exists(conn, "action_item_updates"):
                    try:
                        from lens.domains.projects.action_item_updates import insert_update

                        insert_update(
                            conn,
                            item_id=clean_id,
                            kind="note",
                            body=f"Resolved Jira {issue_key} sync conflict.",
                            author="operator",
                            source="ui",
                            now_s=float(now_ms) / 1000.0,
                        )
                    except Exception:
                        pass
                _emit_board_item_changed_conn(conn, clean_id)
                conn.commit()
        except BaseException:
            conn.rollback()
            board_lane.discard()
            raise
        finally:
            conn.close()
        board_lane.committed()

        if stale_conflict_err is not None:
            return {
                "ok": False,
                "resolved": False,
                "conflict": True,
                "pushed": False,
                "error": stale_conflict_err,
            }

        if need_push:
            push_res = _push_item_locked(
                clean_id,
                pid,
                force=True,
                allow_conflict_overwrite=wants_local_push,
                force_send_description=force_send_desc,
                force_send_assignee=force_send_assignee,
            )
            if not push_res.get("ok"):
                return {"ok": False, "resolved": True, "pushed": False, "error": push_res.get("error")}
            return {
                "ok": True,
                "resolved": True,
                "pushed": not bool(push_res.get("skipped")),
                **({"conflict": True} if push_res.get("conflict") else {}),
            }
        return {"ok": True, "resolved": True, "pushed": False}


def poll_project(project_id: Any) -> dict[str, Any]:
    """Poll Jira for inbound creates, status/field updates, conflicts, and deleted issues."""
    pid = normalize_project_id(project_id)
    with _project_lock(pid):
        return _poll_project_locked(pid)


def _poll_project_locked(pid: str) -> dict[str, Any]:
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        conn_row = _get_project_link_row(conn, pid)
        if conn_row is None or not conn_row["projectKey"]:
            return {"ok": False, "pulled": 0, "created": 0, "unlinked": 0, "error": "Jira project is not configured"}
        links = conn.execute(
            """
            SELECT item_id, issue_key, issue_id, remote_status, remote_status_id, remote_updated,
                   pending_push, remote_title, remote_description_md, remote_description_adf_hash,
                   remote_description_lossy, remote_priority, base_title, base_description,
                   base_priority, conflict_json, external_reporter_json
            FROM jira_issue_links
            WHERE project_id = ? AND issue_key <> ''
            """,
            (pid,),
        ).fetchall()
    finally:
        conn.close()

    cid = conn_row["connectionId"]
    inbound_active = bool(conn_row["inboundEnabled"] and conn_row["inboundReceiver"])
    inbound_since_ms = conn_row["inboundSinceAt"]
    now_ms = _now_ms()

    if not links and not inbound_active:
        # No Jira network call occurred; never clear auth_state/auth_error/last_error without a live check,
        # and never emit board.changed for a lastSyncAt-only update.
        conn_ts = board_store._connect_ui_cache_db()
        try:
            conn_ts.execute("BEGIN IMMEDIATE")
            conn_ts.execute(
                """
                UPDATE jira_project_links
                SET last_sync_at_ms = ?, last_pulled_count = 0, updated_at_ms = ?
                WHERE project_id = ?
                """,
                (now_ms, now_ms, pid),
            )
            conn_ts.execute(
                """
                UPDATE jira_configs
                SET last_sync_at_ms = ?, updated_at_ms = ?
                WHERE connection_id = ?
                """,
                (now_ms, now_ms, cid),
            )
            conn_ts.commit()
        except BaseException:
            conn_ts.rollback()
            raise
        finally:
            conn_ts.close()
        return {"ok": True, "pulled": 0, "created": 0, "unlinked": 0, "lastSyncAt": now_ms}

    link_by_key: dict[str, dict[str, Any]] = {}
    for row in links:
        key_up = str(row[1]).strip().upper()
        link_by_key[key_up] = {
            "itemId": str(row[0]),
            "issueKey": str(row[1]).strip(),
            "issueId": str(row[2] or "").strip(),
            "remoteStatus": str(row[3] or "").strip(),
            "remoteStatusId": str(row[4] or "").strip(),
            "remoteUpdated": str(row[5] or "").strip(),
            "pendingPush": bool(row[6]),
            "remoteTitle": str(row[7] or ""),
            "remoteDescriptionMd": str(row[8] or ""),
            "remoteDescriptionAdfHash": str(row[9] or ""),
            "remoteDescriptionLossy": bool(row[10]),
            "remotePriority": str(row[11] or ""),
            "baseTitle": str(row[12] or ""),
            "baseDescription": str(row[13] or ""),
            "basePriority": str(row[14] or ""),
            "conflictJson": str(row[15] or ""),
            "externalReporterJson": str(row[16] or ""),
        }

    def _record_poll_error(err_msg: str, token_rejected: bool) -> dict[str, Any]:
        conn_err = board_store._connect_ui_cache_db()
        err_state_changed = False
        try:
            conn_err.execute("BEGIN IMMEDIATE")
            prev_err_row = _get_project_link_row(conn_err, pid)
            conn_err.execute(
                "UPDATE jira_project_links SET last_error = ?, updated_at_ms = ? WHERE project_id = ?",
                (err_msg, now_ms, pid),
            )
            if token_rejected:
                conn_err.execute(
                    """
                    UPDATE jira_configs
                    SET auth_state = 'token_rejected', auth_error = ?, last_error = ?,
                        last_check_at_ms = ?, updated_at_ms = ?
                    WHERE connection_id = ?
                    """,
                    (err_msg, err_msg, now_ms, now_ms, cid),
                )
            else:
                conn_err.execute(
                    "UPDATE jira_configs SET last_error = ?, last_check_at_ms = ?, updated_at_ms = ? WHERE connection_id = ?",
                    (err_msg, now_ms, now_ms, cid),
                )
            next_auth_state = (
                "token_rejected"
                if token_rejected
                else (prev_err_row.get("authState", "ok") if prev_err_row else "ok")
            )
            err_state_changed = (
                prev_err_row is None
                or prev_err_row.get("linkLastError") != err_msg
                or prev_err_row.get("configLastError") != err_msg
                or prev_err_row.get("authState") != next_auth_state
            )
            if err_state_changed:
                _emit_jira_connection_changed_conn(conn_err, pid, connection_id=cid)
            conn_err.commit()
        except BaseException:
            conn_err.rollback()
            board_lane.discard()
            raise
        finally:
            conn_err.close()
        if err_state_changed:
            board_lane.committed()
        return {"ok": False, "pulled": 0, "created": 0, "unlinked": 0, "error": err_msg, "tokenRejected": token_rejected}

    try:
        client = _client_for_config(conn_row)
        issues, truncated = client.search_project_issues(
            conn_row["projectKey"],
            issue_keys=[v["issueKey"] for v in link_by_key.values()],
        )
    except JiraSyncError as exc:
        err_msg = str(exc)
        token_rejected = _is_token_rejected_error(exc)
        if not token_rejected and exc.status_code in (400, 403, 404):
            try:
                auth_ok, auth_msg = _verify_auth_still_valid(
                    _client_for_config(conn_row), project_key=conn_row["projectKey"]
                )
                if not auth_ok:
                    token_rejected = True
                    err_msg = auth_msg or KEY_INVALID_MESSAGE
            except JiraSyncError:
                pass
        return _record_poll_error(err_msg, token_rejected)

    # Jira Cloud can answer with an empty list instead of 401 when an API key has expired.
    if not issues:
        auth_ok, auth_msg = _verify_auth_still_valid(client, project_key=conn_row["projectKey"])
        if not auth_ok:
            return _record_poll_error(auth_msg or KEY_INVALID_MESSAGE, True)

    seen_keys = {str(it.get("key") or "").strip().upper() for it in issues if isinstance(it, dict)}
    deleted_links: list[dict[str, Any]] = []
    if not truncated:
        for key_up, link_info in link_by_key.items():
            if key_up in seen_keys or link_info["pendingPush"]:
                continue
            try:
                client.get_issue(link_info["issueKey"])
            except JiraSyncError as get_exc:
                if get_exc.status_code == 404:
                    auth_ok, auth_msg = _verify_auth_still_valid(client, project_key=conn_row["projectKey"])
                    if not auth_ok:
                        return _record_poll_error(auth_msg or KEY_INVALID_MESSAGE, True)
                    deleted_links.append(link_info)
                elif get_exc.status_code == 401:
                    return _record_poll_error(str(get_exc), True)

    pulled = 0
    created_tickets: list[dict[str, str]] = []
    unlinked_count = 0
    status_mapping = conn_row["statusMapping"]
    conn_w = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn_w)
        conn_w.execute("BEGIN IMMEDIATE")
        live_poll = _get_project_link_row(conn_w, pid)
        if (
            live_poll is None
            or live_poll["connectionId"] != cid
            or live_poll["projectKey"] != conn_row["projectKey"]
        ):
            conn_w.rollback()
            return {"ok": False, "pulled": 0, "created": 0, "unlinked": 0, "error": "Jira connection changed during poll"}

        # Re-read inbound receiver, cutoff, status mapping, and per-issue pending_push state
        # INSIDE the write transaction so concurrent receiver switches or local edits made during
        # the Jira network call are never lost or misrouted.
        live_inbound_active = bool(live_poll["inboundEnabled"] and live_poll["inboundReceiver"])
        live_inbound_since_ms = live_poll["inboundSinceAt"]
        live_status_mapping = live_poll["statusMapping"]
        live_links_rows = conn_w.execute(
            """
            SELECT item_id, issue_key, issue_id, remote_status, remote_status_id, remote_updated,
                   pending_push, remote_title, remote_description_md, remote_description_adf_hash,
                   remote_description_lossy, remote_priority, base_title, base_description,
                   base_priority, conflict_json, external_reporter_json,
                   remote_assignee_account_id, remote_assignee_name, remote_assignee_avatar_url,
                   base_assignee_account_id, base_owner, connection_id
            FROM jira_issue_links
            WHERE project_id = ? AND issue_key <> ''
            """,
            (pid,),
        ).fetchall()
        live_link_by_key: dict[str, dict[str, Any]] = {}
        for row in live_links_rows:
            key_up = str(row[1]).strip().upper()
            live_link_by_key[key_up] = {
                "itemId": str(row[0]),
                "issueKey": str(row[1]).strip(),
                "issueId": str(row[2] or "").strip(),
                "remoteStatus": str(row[3] or "").strip(),
                "remoteStatusId": str(row[4] or "").strip(),
                "remoteUpdated": str(row[5] or "").strip(),
                "pendingPush": bool(row[6]),
                "remoteTitle": str(row[7] or ""),
                "remoteDescriptionMd": str(row[8] or ""),
                "remoteDescriptionAdfHash": str(row[9] or ""),
                "remoteDescriptionLossy": bool(row[10]),
                "remotePriority": str(row[11] or ""),
                "baseTitle": str(row[12] or ""),
                "baseDescription": str(row[13] or ""),
                "basePriority": str(row[14] or ""),
                "conflictJson": str(row[15] or ""),
                "externalReporterJson": str(row[16] or ""),
                "remoteAssigneeAccountId": str(row[17] or "").strip(),
                "remoteAssigneeName": str(row[18] or "").strip(),
                "remoteAssigneeAvatarUrl": str(row[19] or "").strip(),
                "baseAssigneeAccountId": str(row[20] or "").strip(),
                "baseOwner": str(row[21] or "").strip(),
                "connectionId": str(row[22] or "").strip(),
            }

        for del_info in deleted_links:
            live_del = live_link_by_key.get(del_info["issueKey"].upper())
            if live_del is None or live_del["itemId"] != del_info["itemId"] or live_del["pendingPush"]:
                continue
            if _unlink_deleted_jira_issue_conn(
                conn_w,
                item_id=live_del["itemId"],
                issue_key=live_del["issueKey"],
                issue_id=live_del["issueId"],
                site_url=conn_row["siteUrl"],
                project_id=pid,
                now_ms=now_ms,
            ):
                unlinked_count += 1

        for issue in issues:
            key = str(issue.get("key") or "").strip().upper()
            live_link = live_link_by_key.get(key)
            if live_link is None:
                if live_inbound_active:
                    created_info = _create_inbound_jira_ticket_conn(
                        conn_w,
                        pid=pid,
                        site_url=conn_row["siteUrl"],
                        cid=cid,
                        issue=issue,
                        status_mapping=live_status_mapping,
                        inbound_since_ms=live_inbound_since_ms,
                        now_ms=now_ms,
                    )
                    if created_info is not None:
                        created_tickets.append(created_info)
                        pulled += 1
                continue
            if live_link["pendingPush"]:
                continue

            fields = issue.get("fields") if isinstance(issue.get("fields"), dict) else {}
            status_obj = fields.get("status") if isinstance(fields.get("status"), dict) else {}
            remote_status = str(status_obj.get("name") or "").strip()
            remote_status_id = str(status_obj.get("id") or "").strip()
            cat_obj = status_obj.get("statusCategory") if isinstance(status_obj.get("statusCategory"), dict) else {}
            cat_key = str(cat_obj.get("key") or "").strip()
            remote_updated = str(fields.get("updated") or "").strip()

            mapped_status = jira_status_to_board_status(
                remote_status,
                cat_key,
                status_id=remote_status_id,
                status_mapping=live_status_mapping,
            )
            status_changed = False
            if mapped_status:
                if remote_status_id and live_link["remoteStatusId"]:
                    status_unchanged = remote_status_id == live_link["remoteStatusId"]
                else:
                    status_unchanged = bool(
                        live_link["remoteStatus"]
                        and remote_status.lower() == live_link["remoteStatus"].lower()
                    )
                if not status_unchanged:
                    status_changed = _apply_inbound_jira_status_conn(
                        conn_w,
                        item_id=live_link["itemId"],
                        issue_key=live_link["issueKey"],
                        new_board_status=mapped_status,
                        remote_status=remote_status,
                        remote_status_id=remote_status_id,
                        remote_updated=remote_updated,
                        now_ms=now_ms,
                    )
                elif (
                    remote_updated != live_link["remoteUpdated"]
                    or (remote_status_id and remote_status_id != live_link["remoteStatusId"])
                    or (remote_status and remote_status != live_link["remoteStatus"])
                ):
                    conn_w.execute(
                        """
                        UPDATE jira_issue_links
                        SET remote_status = ?, remote_status_id = ?, remote_updated = ?, updated_at_ms = ?
                        WHERE item_id = ?
                        """,
                        (remote_status, remote_status_id, remote_updated, now_ms, live_link["itemId"]),
                    )

            fields_changed = _apply_inbound_jira_fields_conn(
                conn_w,
                item_id=live_link["itemId"],
                issue_key=live_link["issueKey"],
                fields=fields,
                link_info=live_link,
                site_url=conn_row["siteUrl"],
                cid=cid,
                now_ms=now_ms,
            )
            if status_changed or fields_changed:
                pulled += 1

        conn_state_changed = (
            bool(live_poll.get("linkLastError"))
            or bool(live_poll.get("configLastError"))
            or live_poll.get("authState") != "ok"
        )
        conn_w.execute(
            """
            UPDATE jira_project_links
            SET last_sync_at_ms = ?, last_error = NULL,
                last_pulled_count = ?, total_pulled_count = total_pulled_count + ?,
                updated_at_ms = ?
            WHERE project_id = ?
            """,
            (now_ms, pulled, pulled, now_ms, pid),
        )
        conn_w.execute(
            """
            UPDATE jira_configs
            SET last_sync_at_ms = ?, last_check_at_ms = ?, last_successful_check_at_ms = ?,
                last_error = NULL, auth_state = 'ok', auth_error = NULL,
                updated_at_ms = ?
            WHERE connection_id = ?
            """,
            (now_ms, now_ms, now_ms, now_ms, cid),
        )
        if conn_state_changed:
            _emit_jira_connection_changed_conn(conn_w, pid, connection_id=cid)
        conn_w.commit()
    except BaseException:
        conn_w.rollback()
        board_lane.discard()
        raise
    finally:
        conn_w.close()

    # Best-effort link back from Jira to Lens for newly imported tickets (outside SQLite tx).
    for cinfo in created_tickets:
        try:
            client.upsert_remote_link(
                cinfo["issueKey"],
                global_id=f"egregore-lens:{cinfo['itemId']}",
                url=_lens_ticket_url(pid, cinfo["ref"]),
                title=f"{cinfo['ref']}: {cinfo['title']}",
            )
        except JiraSyncError as link_exc:
            logger.warning(
                "[jira.inbound.remotelink.failed] %s -> %s: %s",
                cinfo["ref"],
                cinfo["issueKey"],
                link_exc,
            )

    if pulled > 0 or unlinked_count > 0 or conn_state_changed:
        board_lane.committed()
    return {
        "ok": True,
        "pulled": pulled,
        "created": len(created_tickets),
        "unlinked": unlinked_count,
        "lastSyncAt": now_ms,
    }


def pull_on_board_open(
    project_id: Any = None,
    *,
    now_ms: int | None = None,
    cooldown_ms: int = BOARD_OPEN_PULL_COOLDOWN_MS,
) -> dict[str, Any]:
    """Immediate pull-only Jira refresh triggered when the Action Board opens.

    Pulls wired polling projects (scoped to ``project_id`` when provided, else all wired
    polling projects) while respecting a short per-project cooldown so rapid tab switches
    do not hammer Jira, and resets the 60s fallback poll timer for each polled project.
    Never creates or pushes unlinked tickets, and emits zero ``board.changed`` events when
    nothing changed.
    """
    ts_ms = now_ms if now_ms is not None else _now_ms()
    has_pid = project_id is not None and str(project_id).strip() != ""
    target_pid = normalize_project_id(project_id) if has_pid else None
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        if target_pid is not None:
            rows = conn.execute(
                """
                SELECT p.project_id, c.auth_state
                FROM jira_project_links p
                JOIN jira_configs c ON c.connection_id = p.connection_id
                WHERE p.project_id = ? AND c.polling = 1 AND p.jira_project_key <> ''
                """,
                (target_pid,),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT p.project_id, c.auth_state
                FROM jira_project_links p
                JOIN jira_configs c ON c.connection_id = p.connection_id
                WHERE c.polling = 1 AND p.jira_project_key <> ''
                ORDER BY p.project_id ASC
                """
            ).fetchall()
    finally:
        conn.close()

    pulled = 0
    polled_projects = 0
    skipped_projects = 0
    errors: list[str] = []
    latest_sync_at = ts_ms
    min_cooldown = max(0, int(cooldown_ms))

    for raw_pid, raw_auth in rows:
        if PAUSE_SYNC_ON_TOKEN_REJECTED and str(raw_auth or "") == "token_rejected":
            skipped_projects += 1
            continue
        pid = str(raw_pid or "")
        with _POLL_STATE_LOCK:
            last_poll = _LAST_POLL_BY_PROJECT.get(pid, 0)
            if min_cooldown > 0 and last_poll > 0 and (ts_ms - last_poll) < min_cooldown:
                skipped_projects += 1
                continue
            _LAST_POLL_BY_PROJECT[pid] = ts_ms
        pres = poll_project(pid)
        polled_projects += 1
        pulled += int(pres.get("pulled") or 0)
        if pres.get("lastSyncAt"):
            latest_sync_at = max(latest_sync_at, int(pres["lastSyncAt"]))
        if not pres.get("ok") and pres.get("error"):
            errors.append(str(pres["error"]))

    ok = len(errors) == 0
    out: dict[str, Any] = {
        "ok": ok,
        "pushed": 0,
        "pulled": pulled,
        "polledProjects": polled_projects,
        "skippedProjects": skipped_projects,
        "errors": errors,
        "errorCount": len(errors),
        "lastSyncAt": latest_sync_at,
    }
    if not ok:
        out["error"] = errors[0]
    return out


def sync_now(
    *,
    connection_id: Any = None,
    project_id: Any = None,
    item_id: str | None = None,
    include_done: bool = False,
    pull_only: bool = False,
) -> dict[str, Any]:
    """Synchronously push + pull Jira updates for one item, one Lens project,
    all projects on one connection, or all wired projects across all connections.
    When ``pull_only=True``, performs an immediate cooldown-guarded inbound pull only."""
    if pull_only:
        return pull_on_board_open(project_id=project_id)
    cid_arg = normalize_connection_id(connection_id)
    has_pid = project_id is not None

    if item_id:
        target_id = str(item_id).strip()
        conn0 = board_store._connect_ui_cache_db()
        try:
            _ensure_ready_conn(conn0)
            target_item = _load_item_for_sync_conn(conn0, target_id)
            if target_item is None:
                err = f"Unknown or archived item: {target_id}"
                return {"ok": False, "pushed": 0, "pulled": 0, "errors": [err], "errorCount": 1, "error": err}
            item_pid = target_item["projectId"]
            if has_pid and normalize_project_id(project_id) != item_pid:
                err = "Ticket does not belong to this project"
                return {"ok": False, "pushed": 0, "pulled": 0, "errors": [err], "errorCount": 1, "error": err}
            if cid_arg:
                plink = _get_project_link_row(conn0, item_pid)
                if plink is None or plink["connectionId"] != cid_arg:
                    err = "Ticket does not belong to this Jira connection"
                    return {"ok": False, "pushed": 0, "pulled": 0, "errors": [err], "errorCount": 1, "error": err}
        finally:
            conn0.close()
        return sync_project_now(item_pid, item_id=target_id, include_done=include_done)

    if has_pid:
        pid = normalize_project_id(project_id)
        if cid_arg:
            conn0 = board_store._connect_ui_cache_db()
            try:
                _ensure_ready_conn(conn0)
                plink = _get_project_link_row(conn0, pid)
                if plink is None or plink["connectionId"] != cid_arg:
                    err = "Project is not linked to this Jira connection"
                    return {"ok": False, "pushed": 0, "pulled": 0, "errors": [err], "errorCount": 1, "error": err}
            finally:
                conn0.close()
        return sync_project_now(pid, include_done=include_done)

    # Multi-project sync: either all projects on connectionId, or all wired projects across all connections.
    conn0 = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn0)
        if cid_arg:
            cfg = _get_config_row(conn0, cid_arg)
            if cfg is None:
                err = "Jira connection not found"
                return {"ok": False, "pushed": 0, "pulled": 0, "errors": [err], "errorCount": 1, "error": err}
            rows = conn0.execute(
                """
                SELECT project_id FROM jira_project_links
                WHERE connection_id = ? AND jira_project_key <> ''
                ORDER BY project_id ASC
                """,
                (cid_arg,),
            ).fetchall()
        else:
            rows = conn0.execute(
                """
                SELECT l.project_id
                FROM jira_project_links l
                JOIN jira_configs c ON c.connection_id = l.connection_id
                WHERE l.jira_project_key <> ''
                ORDER BY l.project_id ASC
                """
            ).fetchall()
        pids = [str(r[0] or "") for r in rows]
    finally:
        conn0.close()

    total_pushed = 0
    total_pulled = 0
    all_errors: list[str] = []
    per_project: list[dict[str, Any]] = []
    latest_sync_at = _now_ms()
    for pid in pids:
        pres = sync_project_now(pid, include_done=include_done)
        total_pushed += int(pres.get("pushed") or 0)
        total_pulled += int(pres.get("pulled") or 0)
        for e in pres.get("errors") or []:
            all_errors.append(str(e))
        if pres.get("lastSyncAt"):
            latest_sync_at = max(latest_sync_at, int(pres["lastSyncAt"]))
        per_project.append({"projectId": pid, **pres})

    ok = len(all_errors) == 0
    out: dict[str, Any] = {
        "ok": ok,
        "pushed": total_pushed,
        "pulled": total_pulled,
        "errors": all_errors,
        "errorCount": len(all_errors),
        "lastSyncAt": latest_sync_at,
        "perProject": per_project,
    }
    if not ok:
        out["error"] = all_errors[0]
    return out


def sync_project_now(
    project_id: Any,
    *,
    item_id: str | None = None,
    include_done: bool = False,
) -> dict[str, Any]:
    """Synchronously push pending/unlinked items then pull Jira updates for a project."""
    pid = normalize_project_id(project_id)
    with _project_lock(pid):
        return _sync_project_now_locked(pid, item_id=item_id, include_done=include_done)


def _sync_project_now_locked(
    pid: str,
    *,
    item_id: str | None = None,
    include_done: bool = False,
) -> dict[str, Any]:
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        conn_row = _get_project_link_row(conn, pid)
        if conn_row is None:
            err = "Jira is not connected for this project"
            return {"ok": False, "pushed": 0, "pulled": 0, "errors": [err], "errorCount": 1, "error": err}
        if not conn_row["projectKey"]:
            err = "Select a Jira project before syncing"
            return {"ok": False, "pushed": 0, "pulled": 0, "errors": [err], "errorCount": 1, "error": err}
        cid = conn_row["connectionId"]

        if item_id:
            target_id = str(item_id).strip()
            target_item = _load_item_for_sync_conn(conn, target_id)
            if target_item is None:
                err = f"Unknown or archived item: {target_id}"
                return {"ok": False, "pushed": 0, "pulled": 0, "errors": [err], "errorCount": 1, "error": err}
            if target_item["projectId"] != pid:
                err = "Ticket does not belong to this project"
                return {"ok": False, "pushed": 0, "pulled": 0, "errors": [err], "errorCount": 1, "error": err}
            push_ids = [target_id]
        else:
            pending_rows = conn.execute(
                """
                SELECT item_id FROM jira_issue_links
                WHERE project_id = ? AND (pending_push = 1 OR sync_state IN ('pending', 'error'))
                ORDER BY updated_at_ms ASC
                """,
                (pid,),
            ).fetchall()
            push_ids = [str(r[0]) for r in pending_rows]
            seen = set(push_ids)
            if pid:
                brows = conn.execute(
                    """
                    SELECT id, status FROM board_items
                    WHERE project_id = ? AND type = 'ticket'
                    ORDER BY created_at ASC
                    """,
                    (pid,),
                ).fetchall()
            else:
                brows = conn.execute(
                    """
                    SELECT id, status FROM board_items
                    WHERE (project_id IS NULL OR project_id = '') AND type = 'ticket'
                    ORDER BY created_at ASC
                    """
                ).fetchall()
            linked_rows = conn.execute(
                "SELECT item_id FROM jira_issue_links WHERE project_id = ? AND issue_key <> ''",
                (pid,),
            ).fetchall()
            linked_ids = {str(r[0]) for r in linked_rows}
            for bid, bstatus in brows:
                sbid = str(bid)
                if sbid in seen or sbid in linked_ids:
                    continue
                if not include_done and str(bstatus or "").strip().lower() in ("done", "cancelled"):
                    continue
                seen.add(sbid)
                push_ids.append(sbid)
    finally:
        conn.close()

    pushed = 0
    errors: list[str] = []
    for iid in push_ids:
        _clear_retry_backoff(iid)
        res = _push_item_locked(iid, pid, force=bool(item_id))
        if res.get("ok") and not res.get("skipped"):
            pushed += 1
        elif not res.get("ok") and not res.get("skipped") and res.get("error"):
            errors.append(str(res["error"]))

    poll_res = _poll_project_locked(pid)
    pulled = int(poll_res.get("pulled") or 0)
    if not poll_res.get("ok") and poll_res.get("error"):
        errors.append(str(poll_res["error"]))

    last_sync_at = int(poll_res.get("lastSyncAt") or _now_ms())
    conn_stat = board_store._connect_ui_cache_db()
    try:
        conn_stat.execute("BEGIN IMMEDIATE")
        conn_stat.execute(
            """
            UPDATE jira_project_links
            SET last_pushed_count = ?, last_pulled_count = ?, updated_at_ms = ?
            WHERE project_id = ?
            """,
            (pushed, pulled, last_sync_at, pid),
        )
        conn_stat.commit()
    except BaseException:
        conn_stat.rollback()
        raise
    finally:
        conn_stat.close()

    with _POLL_STATE_LOCK:
        _LAST_POLL_BY_PROJECT[pid] = last_sync_at
    ok = len(errors) == 0
    out: dict[str, Any] = {
        "ok": ok,
        "pushed": pushed,
        "pulled": pulled,
        "errors": errors,
        "errorCount": len(errors),
        "lastSyncAt": last_sync_at,
    }
    if not ok:
        out["error"] = errors[0]
    return out


def _resolve_poll_interval_ms() -> int:
    raw = os.environ.get("LENS_JIRA_POLL_INTERVAL_SEC")
    if raw and raw.strip():
        try:
            sec = max(MIN_JIRA_POLL_INTERVAL_SEC, float(raw.strip()))
            return int(sec * 1000)
        except ValueError:
            pass
    return int(DEFAULT_JIRA_POLL_INTERVAL_SEC * 1000)


def scheduler_tick(*, now_ms: int | None = None, max_pushes_per_tick: int = 20) -> dict[str, Any]:
    """Run one background Jira sync pass inside BoardScheduler.run_once():
    1) Drain pending outbound pushes (including failed creates/updates whose backoff is due).
    2) Poll wired projects whose poll interval has elapsed."""
    ts_ms = now_ms if now_ms is not None else _now_ms()
    push_cap = max(1, int(max_pushes_per_tick))
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        pending_rows = conn.execute(
            """
            SELECT l.item_id, c.auth_state
            FROM jira_issue_links l
            JOIN jira_project_links p ON p.project_id = l.project_id
            JOIN jira_configs c ON c.connection_id = p.connection_id
            WHERE l.pending_push = 1 AND p.jira_project_key <> ''
            ORDER BY l.updated_at_ms ASC
            LIMIT ?
            """,
            (push_cap * 4,),
        ).fetchall()
        polling_rows = conn.execute(
            """
            SELECT p.project_id, c.auth_state
            FROM jira_project_links p
            JOIN jira_configs c ON c.connection_id = p.connection_id
            WHERE c.polling = 1 AND p.jira_project_key <> ''
            """
        ).fetchall()
    finally:
        conn.close()

    due_push_ids: list[str] = []
    for raw_iid, raw_auth in pending_rows:
        if PAUSE_SYNC_ON_TOKEN_REJECTED and str(raw_auth or "") == "token_rejected":
            continue
        iid = str(raw_iid)
        if not _retry_due(iid, ts_ms):
            continue
        due_push_ids.append(iid)
        if len(due_push_ids) >= push_cap:
            break

    pushed = 0
    pulled = 0
    errors: list[str] = []

    for iid in due_push_ids:
        res = push_item(iid)
        if res.get("ok") and not res.get("skipped"):
            pushed += 1
        elif not res.get("ok") and not res.get("skipped") and res.get("error"):
            errors.append(str(res["error"]))

    interval_ms = _resolve_poll_interval_ms()
    for raw_pid, raw_auth in polling_rows:
        if PAUSE_SYNC_ON_TOKEN_REJECTED and str(raw_auth or "") == "token_rejected":
            continue
        pid = str(raw_pid or "")
        with _POLL_STATE_LOCK:
            last_poll = _LAST_POLL_BY_PROJECT.get(pid, 0)
        if ts_ms - last_poll < interval_ms:
            continue
        with _POLL_STATE_LOCK:
            _LAST_POLL_BY_PROJECT[pid] = ts_ms
        pres = poll_project(pid)
        pulled += int(pres.get("pulled") or 0)
        if not pres.get("ok") and pres.get("error"):
            errors.append(str(pres["error"]))

    return {"pushed": pushed, "pulled": pulled, "errors": errors}
