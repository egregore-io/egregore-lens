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
from lens.domains.projects import board_lane

logger = logging.getLogger(__name__)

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


def text_to_adf(text: str) -> dict[str, Any]:
    """Convert plain text / markdown paragraphs into valid Jira Cloud ADF."""
    clean = str(text or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not clean:
        return {"type": "doc", "version": 1, "content": []}
    blocks = [blk.strip() for blk in re.split(r"\n{2,}", clean) if blk.strip()]
    content: list[dict[str, Any]] = []
    for blk in blocks:
        lines = blk.split("\n")
        para_content: list[dict[str, Any]] = []
        for idx, line in enumerate(lines):
            if idx > 0:
                para_content.append({"type": "hardBreak"})
            if line:
                para_content.append({"type": "text", "text": line[:10000]})
        if para_content:
            content.append({"type": "paragraph", "content": para_content})
    return {"type": "doc", "version": 1, "content": content}


def board_priority_to_jira(priority: str) -> str:
    return _BOARD_PRIORITY_TO_JIRA.get(str(priority or "").strip().lower(), "Medium")


def sanitize_jira_label(label: str) -> str:
    s = _LABEL_SAFE_RE.sub("-", str(label or "").strip()).strip("-")
    return s[:200]


def build_jira_labels(labels: list[str] | None, owner: str | None) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in labels or []:
        clean = sanitize_jira_label(str(raw))
        if clean and clean.lower() not in seen:
            seen.add(clean.lower())
            out.append(clean)
    clean_owner = sanitize_jira_label(str(owner or ""))
    if clean_owner and clean_owner.lower() != "unassigned":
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

    def create_issue(
        self,
        *,
        project_key: str,
        summary: str,
        description_text: str,
        priority_name: str,
        labels: list[str],
        issue_type: str = "Task",
    ) -> dict[str, Any]:
        fields: dict[str, Any] = {
            "project": {"key": project_key},
            "issuetype": {"name": issue_type},
            "summary": (str(summary or "").strip() or "Untitled ticket")[:255],
            "description": text_to_adf(description_text),
            "priority": {"name": priority_name},
            "labels": list(labels),
        }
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

    def update_issue(
        self,
        issue_key: str,
        *,
        summary: str,
        description_text: str,
        priority_name: str,
        labels: list[str],
    ) -> None:
        fields: dict[str, Any] = {
            "summary": (str(summary or "").strip() or "Untitled ticket")[:255],
            "description": text_to_adf(description_text),
            "priority": {"name": priority_name},
            "labels": list(labels),
        }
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
        res = self._request("GET", f"/rest/api/3/issue/{quoted}?fields=summary,status,priority,updated,labels")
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

    def search_issues(self, project_key: str, *, issue_keys: list[str] | None = None) -> list[dict[str, Any]]:
        safe_pk = re.sub(r"[^A-Za-z0-9_]", "", str(project_key or "").strip())
        if safe_pk:
            # Query by project (not `key IN (...)`) so deleting a single issue in Jira
            # never causes Jira Cloud JQL to return HTTP 400 for the whole project poll.
            jql = f"project = {safe_pk} ORDER BY updated DESC"
        elif issue_keys:
            clean_keys = [k for k in issue_keys if re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*-[0-9]+", k)]
            if not clean_keys:
                return []
            jql = f"key IN ({', '.join(clean_keys)}) ORDER BY updated DESC"
        else:
            return []
        fields = ["summary", "status", "priority", "updated", "labels"]
        try:
            res = self._request(
                "POST",
                "/rest/api/3/search/jql",
                body={"jql": jql, "fields": fields, "maxResults": 100},
            )
        except JiraSyncError as exc:
            if exc.status_code in (404, 405):
                qs = urllib.parse.urlencode({"jql": jql, "fields": ",".join(fields), "maxResults": 100})
                res = self._request("GET", f"/rest/api/3/search?{qs}")
            else:
                raise
        issues = res.get("issues") if isinstance(res, dict) else []
        return [it for it in issues if isinstance(it, dict)] if isinstance(issues, list) else []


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


def _compute_payload_hash(item: dict[str, Any]) -> str:
    canon = {
        "title": str(item.get("title") or "").strip(),
        "description": str(item.get("description") or "").strip(),
        "status": str(item.get("status") or "").strip().lower(),
        "priority": str(item.get("priority") or "medium").strip().lower(),
        "owner": str(item.get("owner") or "").strip(),
        "labels": sorted(build_jira_labels(item.get("labels"), item.get("owner"))),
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
               c.last_error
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


def _format_jira_metadata_row(row: tuple[Any, ...]) -> dict[str, Any] | None:
    issue_key = str(row[1] or "").strip()
    issue_url = str(row[2] or "").strip()
    sync_state = str(row[3] or "pending").strip()
    last_synced_ms = row[4]
    last_error = str(row[5] or "").strip() if row[5] else ""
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
    return meta


def load_jira_metadata_map_conn(conn: Any, item_ids: list[str]) -> dict[str, dict[str, Any]]:
    if not item_ids or not _table_exists(conn, "jira_issue_links"):
        return {}
    unique_ids = sorted({str(i) for i in item_ids if str(i)})
    if not unique_ids:
        return {}
    out: dict[str, dict[str, Any]] = {}
    # Chunk in batches of 500 to stay well under SQLite variable limits.
    for start in range(0, len(unique_ids), 500):
        chunk = unique_ids[start : start + 500]
        placeholders = ",".join("?" for _ in chunk)
        rows = conn.execute(
            f"""
            SELECT item_id, issue_key, issue_url, sync_state, last_synced_at_ms, last_error
            FROM jira_issue_links
            WHERE item_id IN ({placeholders})
            """,
            chunk,
        ).fetchall()
        for r in rows:
            formatted = _format_jira_metadata_row(r)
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
            sync_state = 'pending',
            pending_push = 1,
            last_error = NULL,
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
        _record_auth_ok(cid, project_id=pid)
        return {"ok": True, "projects": projects}
    except JiraSyncError as exc:
        if _is_token_rejected_error(exc):
            _record_auth_rejected(cid, str(exc), project_id=pid if not cid_arg else None)
        else:
            _record_check_failed(cid, str(exc), project_id=pid if not cid_arg else None)
        return {"ok": False, "projects": [], "error": str(exc)}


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
        if _table_exists(conn, "jira_project_links") and _table_exists(conn, "jira_configs"):
            for r in conn.execute(
                """
                SELECT l.project_id, l.connection_id, c.label, c.site_url, c.email, c.account_name,
                       l.jira_project_key, l.jira_project_name,
                       l.status_mapping_json, l.cached_statuses_json,
                       l.last_sync_at_ms, l.last_error,
                       l.last_pushed_count, l.last_pulled_count,
                       l.total_pushed_count, l.total_pulled_count,
                       c.auth_state, c.auth_error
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
                }
            )
            continue
        cid = ldata["connectionId"]
        jkey = str(ldata["jiraProjectKey"] or "")
        tok_present = has_connection_token(cid)
        token_rejected = ldata["authState"] == "token_rejected" or not tok_present
        peers = [p for p in shared_map.get((cid, jkey.upper()), []) if p != spid]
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
            }
        )
    return {"ok": True, "links": out_links}


def link_jira_project(
    project_id: Any,
    *,
    connection_id: Any = None,
    jira_project_key: Any = None,
    jira_project_name: str | None = None,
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
                if changed_target:
                    _clear_project_retry_backoffs_conn(conn, pid)
                    conn.execute("DELETE FROM jira_issue_links WHERE project_id = ?", (pid,))
                    conn.execute(
                        """
                        INSERT INTO jira_project_links
                        (project_id, connection_id, jira_project_key, jira_project_name,
                         status_mapping_json, cached_statuses_json, last_sync_at_ms, last_error,
                         last_pushed_count, last_pulled_count, total_pushed_count, total_pulled_count,
                         updated_at_ms)
                        VALUES (?, ?, ?, ?, '{}', '[]', NULL, NULL, 0, 0, 0, 0, ?)
                        ON CONFLICT(project_id) DO UPDATE SET
                            connection_id = excluded.connection_id,
                            jira_project_key = excluded.jira_project_key,
                            jira_project_name = excluded.jira_project_name,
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
                        (pid, cid, key, resolved_name, now_ms),
                    )
                else:
                    conn.execute(
                        """
                        INSERT INTO jira_project_links
                        (project_id, connection_id, jira_project_key, jira_project_name,
                         status_mapping_json, cached_statuses_json, last_sync_at_ms, last_error,
                         last_pushed_count, last_pulled_count, total_pushed_count, total_pulled_count,
                         updated_at_ms)
                        VALUES (?, ?, ?, ?, '{}', '[]', NULL, NULL, 0, 0, 0, 0, ?)
                        ON CONFLICT(project_id) DO UPDATE SET
                            connection_id = excluded.connection_id,
                            jira_project_key = excluded.jira_project_key,
                            jira_project_name = excluded.jira_project_name,
                            last_error = NULL,
                            updated_at_ms = excluded.updated_at_ms
                        """,
                        (pid, cid, key, resolved_name, now_ms),
                    )
                conn.execute(
                    "UPDATE jira_configs SET polling = 1, updated_at_ms = ? WHERE connection_id = ?",
                    (now_ms, cid),
                )
                shared_map = _compute_shared_jira_projects_conn(conn)
                shared_peers = [p for p in shared_map.get((cid, key), []) if p != pid]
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
    }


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
        except JiraSyncError as exc:
            if _is_token_rejected_error(exc):
                _record_auth_rejected(cid_arg, str(exc))
            else:
                _record_check_failed(cid_arg, str(exc))
            return {"ok": False, "statuses": [], "error": str(exc)}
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
    except JiraSyncError as exc:
        if _is_token_rejected_error(exc):
            _record_auth_rejected(cid, str(exc), project_id=pid)
        else:
            _record_check_failed(cid, str(exc), project_id=pid)
        return {"ok": False, "statuses": [], "error": str(exc)}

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
                removed_issue_links = 0
                for lpid in linked_pids:
                    _clear_project_retry_backoffs_conn(conn, lpid)
                    with _POLL_STATE_LOCK:
                        _LAST_POLL_BY_PROJECT.pop(lpid, None)
                    cur_i = conn.execute("DELETE FROM jira_issue_links WHERE project_id = ?", (lpid,))
                    removed_issue_links += int(cur_i.rowcount or 0)
                cur_c = conn.execute("DELETE FROM jira_issue_links WHERE connection_id = ?", (cid_arg,))
                removed_issue_links += int(cur_c.rowcount or 0)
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


def _push_item_locked(item_id: str, pid: str, *, force: bool = False) -> dict[str, Any]:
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
        link_row = conn.execute(
            """
            SELECT issue_key, issue_id, issue_url, sync_state, pending_push,
                   remote_status, remote_status_id, remote_updated, last_pushed_hash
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
    existing_hash = str(link_row[8] or "").strip() if link_row else ""

    payload_hash = _compute_payload_hash(item)
    if (
        not force
        and existing_key
        and existing_state == "synced"
        and not existing_pending
        and existing_hash == payload_hash
    ):
        return {"ok": True, "skipped": True, "issueKey": existing_key, "url": existing_url}

    labels = build_jira_labels(item.get("labels"), item.get("owner"))
    priority_name = board_priority_to_jira(item["priority"])
    ref_label = item.get("ref") or item_id
    summary_text = item["title"] or f"Ticket {ref_label}"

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
            )
            issue_key = str(created.get("key") or "").strip()
            issue_id = str(created.get("id") or "").strip()
            issue_url = _issue_browse_url(conn_row["siteUrl"], issue_key)
            # Persist the newly created issue key immediately so retries never duplicate the Jira issue.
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
                conn_mid.commit()
            finally:
                conn_mid.close()
        else:
            client.update_issue(
                issue_key,
                summary=summary_text,
                description_text=item["description"],
                priority_name=priority_name,
                labels=labels,
            )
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
            conn_done.execute(
                """
                INSERT INTO jira_issue_links
                (item_id, project_id, connection_id, issue_key, issue_id, issue_url, sync_state, pending_push,
                 remote_status, remote_status_id, remote_updated, last_synced_at_ms, last_pushed_hash, last_error, updated_at_ms)
                VALUES (?, ?, ?, ?, ?, ?, 'synced', 0, ?, ?, ?, ?, ?, NULL, ?)
                ON CONFLICT(item_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    connection_id = excluded.connection_id,
                    issue_key = excluded.issue_key,
                    issue_id = excluded.issue_id,
                    issue_url = excluded.issue_url,
                    sync_state = 'synced',
                    pending_push = 0,
                    remote_status = excluded.remote_status,
                    remote_status_id = excluded.remote_status_id,
                    remote_updated = excluded.remote_updated,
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
                    remote_status,
                    remote_status_id,
                    remote_updated,
                    now_done,
                    payload_hash,
                    now_done,
                ),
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
                source="jira",
                now_s=now_s,
            )
        except Exception as exc:  # noqa: BLE001
            logger.debug("jira audit update insert skipped for %s: %s", item_id, exc)

    # 4. Recompute hash with updated status so outbound push does NOT echo this change back.
    updated_item = {**item, "status": target_status}
    new_hash = _compute_payload_hash(updated_item)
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


def poll_project(project_id: Any) -> dict[str, Any]:
    """Poll Jira for status updates on linked issues in this project."""
    pid = normalize_project_id(project_id)
    with _project_lock(pid):
        return _poll_project_locked(pid)


def _poll_project_locked(pid: str) -> dict[str, Any]:
    conn = board_store._connect_ui_cache_db()
    try:
        _ensure_ready_conn(conn)
        conn_row = _get_project_link_row(conn, pid)
        if conn_row is None or not conn_row["projectKey"]:
            return {"ok": False, "pulled": 0, "error": "Jira project is not configured"}
        links = conn.execute(
            """
            SELECT item_id, issue_key, remote_status, remote_status_id, remote_updated, pending_push
            FROM jira_issue_links
            WHERE project_id = ? AND issue_key <> ''
            """,
            (pid,),
        ).fetchall()
    finally:
        conn.close()

    cid = conn_row["connectionId"]
    now_ms = _now_ms()
    if not links:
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
        return {"ok": True, "pulled": 0, "lastSyncAt": now_ms}

    link_by_key: dict[str, dict[str, Any]] = {}
    for item_id, issue_key, remote_status, remote_status_id, remote_updated, pending_push in links:
        link_by_key[str(issue_key).strip().upper()] = {
            "itemId": str(item_id),
            "issueKey": str(issue_key).strip(),
            "remoteStatus": str(remote_status or "").strip(),
            "remoteStatusId": str(remote_status_id or "").strip(),
            "remoteUpdated": str(remote_updated or "").strip(),
            "pendingPush": bool(pending_push),
        }

    try:
        client = _client_for_config(conn_row)
        issues = client.search_issues(
            conn_row["projectKey"],
            issue_keys=[v["issueKey"] for v in link_by_key.values()],
        )
    except JiraSyncError as exc:
        err_msg = str(exc)
        token_rejected = _is_token_rejected_error(exc)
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
        return {"ok": False, "pulled": 0, "error": err_msg}

    pulled = 0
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
            return {"ok": False, "pulled": 0, "error": "Jira connection changed during poll"}
        for issue in issues:
            key = str(issue.get("key") or "").strip().upper()
            link_info = link_by_key.get(key)
            if link_info is None or link_info["pendingPush"]:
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
                status_mapping=status_mapping,
            )
            if not mapped_status:
                continue
            if remote_status_id and link_info["remoteStatusId"]:
                unchanged = remote_status_id == link_info["remoteStatusId"]
            else:
                unchanged = bool(
                    link_info["remoteStatus"]
                    and remote_status.lower() == link_info["remoteStatus"].lower()
                )
            if unchanged:
                if (
                    remote_updated != link_info["remoteUpdated"]
                    or (remote_status_id and remote_status_id != link_info["remoteStatusId"])
                    or (remote_status and remote_status != link_info["remoteStatus"])
                ):
                    conn_w.execute(
                        """
                        UPDATE jira_issue_links
                        SET remote_status = ?, remote_status_id = ?, remote_updated = ?, updated_at_ms = ?
                        WHERE item_id = ?
                        """,
                        (remote_status, remote_status_id, remote_updated, now_ms, link_info["itemId"]),
                    )
                continue
            changed = _apply_inbound_jira_status_conn(
                conn_w,
                item_id=link_info["itemId"],
                issue_key=link_info["issueKey"],
                new_board_status=mapped_status,
                remote_status=remote_status,
                remote_status_id=remote_status_id,
                remote_updated=remote_updated,
                now_ms=now_ms,
            )
            if changed:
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

    if pulled > 0 or conn_state_changed:
        board_lane.committed()
    return {"ok": True, "pulled": pulled, "lastSyncAt": now_ms}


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
