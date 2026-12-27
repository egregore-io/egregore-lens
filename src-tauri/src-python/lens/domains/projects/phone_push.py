"""Phone Web Push delivery for Needs-you attention items.

Sends RFC 8291 (``aes128gcm``) encrypted, RFC 8292 (VAPID ES256) authenticated
Web Push messages directly from the desktop Lens host to subscribed phone PWA
endpoints (e.g. Android/Chrome FCM) whenever a new Needs-you item fires.

Security & privacy invariants:
- The VAPID private key lives strictly on the desktop beside ``ui-cache.sqlite3``
  in a ``0o600`` file opened with ``O_NOFOLLOW`` (refusing symlinks), written
  atomically, and is NEVER logged or returned over any RPC/API.
- Every push payload carries ONLY ``{"id", "kind", "reason"}`` (one-line reason,
  capped at 160 chars) encrypted end-to-end with ``aes128gcm``. No ticket body,
  commands, paths, or secrets leave the desktop.
- Subscriptions are strictly validated (``https://`` only, no credentials, no
  loopback/private/link-local hosts or DNS-rebinding targets, valid P-256 point
  and 16-byte auth secret, bounded to 16 entries).
- Delivery is deduplicated per ``(endpoint_hash, item_id:r<revision>)`` in
  SQLite; HTTP 404/410 responses automatically prune expired subscriptions.
- Subscribe/unsubscribe commands are served only over the desktop/mobile owner
  bridge (protected by Operator's passkey over ``/lens/socket``) and are never
  exposed to agents via CLI or reply ingress.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import ipaddress
import json
import logging
import os
import queue
import re
import secrets
import socket
import stat
import struct
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils as asym_utils
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from lens.domains.projects.action_items import _read_connection, _write_transaction
from lens.domains.projects.needs_you import (
    register_needs_you_notifier,
    unregister_needs_you_notifier,
)
from lens.schemas import (
    NeedsYouPushSubscribeArgs,
    NeedsYouPushSubscribeResult,
    NeedsYouPushUnsubscribeArgs,
    NeedsYouPushUnsubscribeResult,
    NeedsYouPushVapidKeyArgs,
    NeedsYouPushVapidKeyResult,
)
from lens.platform_support import private_file_mode
from lens.stores import scaffold_cache
from lens.stores.needs_you_schema import ensure_needs_you_schema

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Constants & bounds
# ---------------------------------------------------------------------------

VAPID_KEY_FILENAME = "push-vapid.json"
VAPID_SUBJECT = "mailto:lens-local@egregore.local"
VAPID_TOKEN_TTL_SEC = 12 * 3600
MAX_SUBSCRIPTIONS = 16
MAX_ENDPOINT_LEN = 2048
MAX_LABEL_LEN = 80
MAX_REASON_LEN = 160
DELIVERY_TTL_SEC = 14 * 24 * 3600
PUSH_TTL_SEC = 86400
PUSH_HTTP_TIMEOUT_SEC = 10.0
PUSH_QUEUE_MAX = 64

_VALID_KINDS: frozenset[str] = frozenset(("decision", "conversation", "action"))
_FORBIDDEN_HOST_SUFFIXES: tuple[str, ...] = (".localhost", ".local", ".internal", ".home.arpa")
_WHITESPACE_RE = re.compile(r"\s+")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_B64URL_RE = re.compile(r"^[A-Za-z0-9_-]+={0,2}$")


# ---------------------------------------------------------------------------
# Base64url helpers
# ---------------------------------------------------------------------------

def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(value: str, label: str) -> bytes:
    cleaned = value.strip()
    if not cleaned or not _B64URL_RE.match(cleaned):
        raise ValueError(f"{label} must be valid base64url")
    pad = "=" * ((4 - (len(cleaned) % 4)) % 4)
    try:
        return base64.urlsafe_b64decode(cleaned + pad)
    except Exception as exc:
        raise ValueError(f"{label} must be valid base64url") from exc


# ---------------------------------------------------------------------------
# VAPID keypair management (desktop-only, 0o600, O_NOFOLLOW, never logged)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class VapidKeyPair:
    private_key: ec.EllipticCurvePrivateKey
    public_key_b64: str
    subject: str = VAPID_SUBJECT

    def __repr__(self) -> str:
        return f"VapidKeyPair(public_key_b64={self.public_key_b64[:12]}..., subject={self.subject!r})"


_VAPID_LOCK = threading.RLock()
_VAPID_CACHE: dict[str, VapidKeyPair] = {}


def _vapid_key_path() -> Path:
    return scaffold_cache.UI_CACHE_DB_PATH.parent / VAPID_KEY_FILENAME


def _public_key_uncompressed_b64(private_key: ec.EllipticCurvePrivateKey) -> str:
    raw = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    return _b64url_encode(raw)


def _private_scalar_b64(private_key: ec.EllipticCurvePrivateKey) -> str:
    scalar = private_key.private_numbers().private_value.to_bytes(32, "big")
    return _b64url_encode(scalar)


def _load_vapid_from_file(path: Path) -> VapidKeyPair | None:
    if not path.exists() and not path.is_symlink():
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(path), flags)
    except OSError as exc:
        raise RuntimeError(f"Refusing to open VAPID key store ({exc.errno})") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise RuntimeError("VAPID key store must be a regular file")
        raw = os.read(fd, 8192)
    finally:
        os.close(fd)
    try:
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("invalid vapid store format")
        priv_bytes = _b64url_decode(str(data.get("privateKey") or ""), "privateKey")
        if len(priv_bytes) != 32:
            raise ValueError("invalid private key length")
        priv_int = int.from_bytes(priv_bytes, "big")
        private_key = ec.derive_private_key(priv_int, ec.SECP256R1())
        public_b64 = _public_key_uncompressed_b64(private_key)
        stored_pub = str(data.get("publicKey") or "")
        if stored_pub and stored_pub != public_b64:
            raise ValueError("VAPID keypair mismatch")
        subject = str(data.get("subject") or VAPID_SUBJECT).strip() or VAPID_SUBJECT
        return VapidKeyPair(private_key=private_key, public_key_b64=public_b64, subject=subject)
    except Exception as exc:
        raise RuntimeError(f"Corrupt VAPID key store ({type(exc).__name__})") from exc


def _write_vapid_to_file(path: Path, keypair: VapidKeyPair) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise RuntimeError("Refusing to write VAPID key store through symlink")
    payload = json.dumps(
        {
            "version": 1,
            "subject": keypair.subject,
            "publicKey": keypair.public_key_b64,
            "privateKey": _private_scalar_b64(keypair.private_key),
        },
        separators=(",", ":"),
    ).encode("utf-8")
    tmp_path = path.parent / f".{path.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(tmp_path), flags, 0o600)
    try:
        try:
            private_file_mode(fd)
        except OSError:
            pass
        view = memoryview(payload)
        written = 0
        while written < len(view):
            written += os.write(fd, view[written:])
        os.fsync(fd)
    except Exception:
        try:
            os.close(fd)
        finally:
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise
    os.close(fd)
    try:
        os.replace(str(tmp_path), str(path))
    except Exception:
        try:
            tmp_path.unlink()
        except OSError:
            pass
        raise


def get_or_create_vapid_keypair() -> VapidKeyPair:
    """Load or generate the desktop-local P-256 VAPID keypair."""
    path = _vapid_key_path()
    cache_key = str(path.resolve(strict=False))
    with _VAPID_LOCK:
        cached = _VAPID_CACHE.get(cache_key)
        if cached is not None and path.exists() and not path.is_symlink():
            return cached
        loaded = _load_vapid_from_file(path)
        if loaded is not None:
            _VAPID_CACHE[cache_key] = loaded
            return loaded
        private_key = ec.generate_private_key(ec.SECP256R1())
        created = VapidKeyPair(
            private_key=private_key,
            public_key_b64=_public_key_uncompressed_b64(private_key),
            subject=VAPID_SUBJECT,
        )
        _write_vapid_to_file(path, created)
        _VAPID_CACHE[cache_key] = created
        return created


def reset_vapid_cache_for_tests() -> None:
    with _VAPID_LOCK:
        _VAPID_CACHE.clear()


# ---------------------------------------------------------------------------
# Subscription & endpoint validation (SSRF-safe)
# ---------------------------------------------------------------------------

def _endpoint_hash(endpoint: str) -> str:
    return hashlib.sha256(endpoint.encode("utf-8")).hexdigest()


def _is_forbidden_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        if _is_forbidden_ip(ip.ipv4_mapped):
            return True
    return bool(
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
        or not ip.is_global
    )


def validate_push_endpoint(endpoint: str) -> str:
    """Validate a Web Push subscription endpoint URL against SSRF and malformations."""
    if not isinstance(endpoint, str):
        raise ValueError("endpoint must be a string")
    cleaned = endpoint.strip()
    if not cleaned or len(cleaned) > MAX_ENDPOINT_LEN:
        raise ValueError(f"endpoint must be 1..{MAX_ENDPOINT_LEN} characters")
    if _CONTROL_RE.search(cleaned) or any(ch.isspace() for ch in cleaned):
        raise ValueError("endpoint must not contain whitespace or control characters")
    parsed = urlsplit(cleaned)
    if parsed.scheme != "https":
        raise ValueError("endpoint must use https")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("endpoint must not embed credentials")
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        raise ValueError("endpoint must include a host")
    if host == "localhost" or any(host.endswith(suffix) for suffix in _FORBIDDEN_HOST_SUFFIXES):
        raise ValueError("endpoint host is not allowed")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None and _is_forbidden_ip(ip):
        raise ValueError("endpoint IP address is not allowed")
    if not parsed.path or parsed.path == "/":
        raise ValueError("endpoint must include a push resource path")
    return cleaned


def _assert_public_host(endpoint: str) -> None:
    """Reject endpoints whose resolved DNS addresses include non-global IPs."""
    parsed = urlsplit(endpoint)
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    port = parsed.port or 443
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise ConnectionError(f"dns_lookup_failed:{type(exc).__name__}") from exc
    if not infos:
        raise ConnectionError("dns_no_records")
    for info in infos:
        sockaddr = info[4]
        addr = sockaddr[0]
        try:
            ip = ipaddress.ip_address(addr)
        except ValueError as exc:
            raise ValueError("invalid resolved IP") from exc
        if _is_forbidden_ip(ip):
            raise ValueError("endpoint resolved to non-public IP")


def validate_p256dh(p256dh: str) -> str:
    raw = _b64url_decode(p256dh, "p256dh")
    if len(raw) != 65 or raw[0] != 0x04:
        raise ValueError("p256dh must be a 65-byte uncompressed P-256 public key")
    try:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), raw)
    except Exception as exc:
        raise ValueError("p256dh is not a valid P-256 curve point") from exc
    return _b64url_encode(raw)


def validate_auth_secret(auth: str) -> str:
    raw = _b64url_decode(auth, "auth")
    if len(raw) != 16:
        raise ValueError("auth must be a 16-byte Web Push authentication secret")
    return _b64url_encode(raw)


def _clean_single_line(value: Any, *, max_len: int, default: str = "") -> str:
    text = str(value or "")
    text = _CONTROL_RE.sub(" ", text)
    text = _WHITESPACE_RE.sub(" ", text).strip()
    if not text:
        return default
    if len(text) > max_len:
        return text[: max_len - 1].rstrip() + "…"
    return text


# ---------------------------------------------------------------------------
# Strict payload builder + RFC 8291 (aes128gcm) + RFC 8292 (VAPID)
# ---------------------------------------------------------------------------

def build_push_payload(event_payload: dict[str, Any]) -> bytes:
    """Build the strictly minimal ``{id, kind, reason}`` JSON payload bytes."""
    item_id = _clean_single_line(event_payload.get("id"), max_len=128)
    if not item_id:
        raise ValueError("push payload requires a non-empty item id")
    raw_kind = str(event_payload.get("type") or event_payload.get("kind") or "action").strip().lower()
    kind = raw_kind if raw_kind in _VALID_KINDS else "action"
    reason = _clean_single_line(
        event_payload.get("reason"),
        max_len=MAX_REASON_LEN,
        default="Needs your attention.",
    )
    body = {"id": item_id, "kind": kind, "reason": reason}
    return json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def encrypt_web_push_aes128gcm(
    plaintext: bytes,
    p256dh_b64: str,
    auth_b64: str,
    *,
    salt: bytes | None = None,
    ephemeral_private_key: ec.EllipticCurvePrivateKey | None = None,
) -> bytes:
    """Encrypt ``plaintext`` per RFC 8291 / RFC 8188 (``Content-Encoding: aes128gcm``)."""
    ua_pub_bytes = _b64url_decode(p256dh_b64, "p256dh")
    auth_secret = _b64url_decode(auth_b64, "auth")
    ua_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_pub_bytes)

    as_priv = ephemeral_private_key or ec.generate_private_key(ec.SECP256R1())
    as_pub_bytes = as_priv.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    ecdh_secret = as_priv.exchange(ec.ECDH(), ua_pub)

    record_salt = salt if salt is not None else os.urandom(16)
    if len(record_salt) != 16:
        raise ValueError("salt must be 16 bytes")

    # RFC 8291 §3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, L=32)
    key_info = b"WebPush: info\x00" + ua_pub_bytes + as_pub_bytes
    ikm = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=auth_secret,
        info=key_info,
    ).derive(ecdh_secret)

    # RFC 8188 §2.2 & §2.3: CEK (16 bytes) and Nonce (12 bytes)
    cek = HKDF(
        algorithm=hashes.SHA256(),
        length=16,
        salt=record_salt,
        info=b"Content-Encoding: aes128gcm\x00",
    ).derive(ikm)
    nonce = HKDF(
        algorithm=hashes.SHA256(),
        length=12,
        salt=record_salt,
        info=b"Content-Encoding: nonce\x00",
    ).derive(ikm)

    # Single final record: plaintext || 0x02 delimiter
    record_size = 4096
    padded = plaintext + b"\x02"
    if len(padded) + 16 > record_size:
        raise ValueError("web push payload exceeds single-record size")
    ciphertext = AESGCM(cek).encrypt(nonce, padded, None)
    header = record_salt + struct.pack("!I", record_size) + bytes([len(as_pub_bytes)]) + as_pub_bytes
    return header + ciphertext


def _endpoint_origin(endpoint: str) -> str:
    parsed = urlsplit(endpoint)
    host = (parsed.hostname or "").strip().lower()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    if parsed.port is not None and parsed.port != 443:
        return f"{parsed.scheme}://{host}:{parsed.port}"
    return f"{parsed.scheme}://{host}"


def build_vapid_authorization(
    endpoint: str,
    keypair: VapidKeyPair,
    *,
    now_sec: int | None = None,
) -> str:
    """Build an RFC 8292 ``Authorization: vapid t=<jwt>, k=<pub>`` header value."""
    now = int(time.time()) if now_sec is None else int(now_sec)
    header_b64 = _b64url_encode(
        json.dumps({"typ": "JWT", "alg": "ES256"}, separators=(",", ":")).encode("utf-8")
    )
    claims_b64 = _b64url_encode(
        json.dumps(
            {
                "aud": _endpoint_origin(endpoint),
                "exp": now + VAPID_TOKEN_TTL_SEC,
                "sub": keypair.subject,
            },
            separators=(",", ":"),
        ).encode("utf-8")
    )
    signing_input = f"{header_b64}.{claims_b64}".encode("ascii")
    der_sig = keypair.private_key.sign(signing_input, ec.ECDSA(hashes.SHA256()))
    r, s = asym_utils.decode_dss_signature(der_sig)
    raw_sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    jwt_token = f"{header_b64}.{claims_b64}.{_b64url_encode(raw_sig)}"
    return f"vapid t={jwt_token}, k={keypair.public_key_b64}"


# ---------------------------------------------------------------------------
# SQLite storage helpers
# ---------------------------------------------------------------------------

def _ensure_tables_ready() -> None:
    with _read_connection() as conn:
        ensure_needs_you_schema(conn)


def needs_you_push_vapid_key_sync(
    _body: NeedsYouPushVapidKeyArgs | None = None,
) -> NeedsYouPushVapidKeyResult:
    _ensure_tables_ready()
    keypair = get_or_create_vapid_keypair()
    with _read_connection() as conn:
        row = conn.execute("SELECT COUNT(*) FROM needs_you_push_subscriptions").fetchone()
        count = int(row[0]) if row else 0
    return NeedsYouPushVapidKeyResult(public_key=keypair.public_key_b64, subscription_count=count)


def needs_you_push_subscribe_sync(
    body: NeedsYouPushSubscribeArgs,
    *,
    now_fn: Callable[[], float] | None = None,
) -> NeedsYouPushSubscribeResult:
    endpoint = validate_push_endpoint(body.endpoint)
    p256dh = validate_p256dh(body.p256dh)
    auth = validate_auth_secret(body.auth)
    label = _clean_single_line(body.label, max_len=MAX_LABEL_LEN)
    ep_hash = _endpoint_hash(endpoint)
    now = float((now_fn or time.time)())

    _ensure_tables_ready()
    # Ensure the VAPID keypair exists before reporting ready.
    get_or_create_vapid_keypair()

    with _write_transaction() as conn:
        conn.execute(
            """
            INSERT INTO needs_you_push_subscriptions (
                endpoint_hash, endpoint, p256dh, auth, label,
                created_at, updated_at, last_success_at, last_error
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, '')
            ON CONFLICT(endpoint_hash) DO UPDATE SET
                endpoint = excluded.endpoint,
                p256dh = excluded.p256dh,
                auth = excluded.auth,
                label = CASE WHEN excluded.label != '' THEN excluded.label ELSE needs_you_push_subscriptions.label END,
                updated_at = excluded.updated_at,
                last_error = ''
            """,
            (ep_hash, endpoint, p256dh, auth, label, now, now),
        )
        # Enforce bounded subscription cap (evict oldest updated_at first).
        overflow = conn.execute(
            """
            SELECT endpoint_hash
            FROM needs_you_push_subscriptions
            ORDER BY updated_at DESC, created_at DESC
            LIMIT -1 OFFSET ?
            """,
            (MAX_SUBSCRIPTIONS,),
        ).fetchall()
        for (old_hash,) in overflow:
            conn.execute(
                "DELETE FROM needs_you_push_subscriptions WHERE endpoint_hash = ?",
                (old_hash,),
            )
            conn.execute(
                "DELETE FROM needs_you_push_deliveries WHERE endpoint_hash = ?",
                (old_hash,),
            )
        row = conn.execute("SELECT COUNT(*) FROM needs_you_push_subscriptions").fetchone()
        count = int(row[0]) if row else 0
    return NeedsYouPushSubscribeResult(ok=True, subscription_count=count)


def needs_you_push_unsubscribe_sync(
    body: NeedsYouPushUnsubscribeArgs,
) -> NeedsYouPushUnsubscribeResult:
    cleaned = body.endpoint.strip() if isinstance(body.endpoint, str) else ""
    if not cleaned:
        raise ValueError("endpoint is required")
    ep_hash = _endpoint_hash(cleaned)
    _ensure_tables_ready()
    with _write_transaction() as conn:
        cur = conn.execute(
            "DELETE FROM needs_you_push_subscriptions WHERE endpoint_hash = ?",
            (ep_hash,),
        )
        removed = cur.rowcount > 0
        conn.execute(
            "DELETE FROM needs_you_push_deliveries WHERE endpoint_hash = ?",
            (ep_hash,),
        )
        row = conn.execute("SELECT COUNT(*) FROM needs_you_push_subscriptions").fetchone()
        count = int(row[0]) if row else 0
    return NeedsYouPushUnsubscribeResult(ok=True, removed=removed, subscription_count=count)


async def needs_you_push_vapid_key_impl(
    body: NeedsYouPushVapidKeyArgs,
    _app_handle: "AppHandle",
) -> NeedsYouPushVapidKeyResult:
    return await asyncio.to_thread(needs_you_push_vapid_key_sync, body)


async def needs_you_push_subscribe_impl(
    body: NeedsYouPushSubscribeArgs,
    _app_handle: "AppHandle",
) -> NeedsYouPushSubscribeResult:
    return await asyncio.to_thread(needs_you_push_subscribe_sync, body)


async def needs_you_push_unsubscribe_impl(
    body: NeedsYouPushUnsubscribeArgs,
    _app_handle: "AppHandle",
) -> NeedsYouPushUnsubscribeResult:
    return await asyncio.to_thread(needs_you_push_unsubscribe_sync, body)


# ---------------------------------------------------------------------------
# Delivery & dedupe
# ---------------------------------------------------------------------------

def deliver_needs_you_push_sync(
    event_payload: dict[str, Any],
    *,
    transport: httpx.BaseTransport | None = None,
    now_fn: Callable[[], float] | None = None,
) -> dict[str, int]:
    """Encrypt and deliver one Needs-you push event to all subscribed phones.

    Returns counters ``{"sent", "skipped", "failed", "pruned"}``.
    """
    summary = {"sent": 0, "skipped": 0, "failed": 0, "pruned": 0}
    if not isinstance(event_payload, dict):
        return summary
    if event_payload.get("event") != "needs_you.created":
        return summary
    item_id = _clean_single_line(event_payload.get("id"), max_len=128)
    if not item_id:
        return summary

    try:
        revision = max(1, int(event_payload.get("revision") or 1))
    except (TypeError, ValueError):
        revision = 1
    dedupe_token = f"{item_id}:r{revision}"
    clock = now_fn or time.time
    now = float(clock())

    _ensure_tables_ready()
    with _read_connection() as conn:
        subs = conn.execute(
            """
            SELECT endpoint_hash, endpoint, p256dh, auth
            FROM needs_you_push_subscriptions
            ORDER BY updated_at DESC
            """
        ).fetchall()
    if not subs:
        return summary

    # Atomically reserve delivery slots per (endpoint_hash, dedupe_token).
    targets: list[tuple[str, str, str, str]] = []
    with _write_transaction() as conn:
        conn.execute(
            "DELETE FROM needs_you_push_deliveries WHERE sent_at < ?",
            (now - DELIVERY_TTL_SEC,),
        )
        for ep_hash, endpoint, p256dh, auth in subs:
            cur = conn.execute(
                """
                INSERT OR IGNORE INTO needs_you_push_deliveries (
                    endpoint_hash, dedupe_token, item_id, sent_at
                ) VALUES (?, ?, ?, ?)
                """,
                (str(ep_hash), dedupe_token, item_id, now),
            )
            if cur.rowcount == 1:
                targets.append((str(ep_hash), str(endpoint), str(p256dh), str(auth)))
            else:
                summary["skipped"] += 1

    if not targets:
        return summary

    keypair = get_or_create_vapid_keypair()
    plaintext = build_push_payload(event_payload)

    with httpx.Client(
        timeout=PUSH_HTTP_TIMEOUT_SEC,
        follow_redirects=False,
        transport=transport,
    ) as client:
        for ep_hash, endpoint, p256dh, auth in targets:
            try:
                validate_push_endpoint(endpoint)
                if transport is None:
                    _assert_public_host(endpoint)
                encrypted = encrypt_web_push_aes128gcm(plaintext, p256dh, auth)
                auth_header = build_vapid_authorization(
                    endpoint,
                    keypair,
                    now_sec=int(now),
                )
                response = client.post(
                    endpoint,
                    content=encrypted,
                    headers={
                        "Content-Type": "application/octet-stream",
                        "Content-Encoding": "aes128gcm",
                        "TTL": str(PUSH_TTL_SEC),
                        "Urgency": "high",
                        "Authorization": auth_header,
                    },
                )
                status = int(response.status_code)
            except Exception as exc:
                err_tag = type(exc).__name__
                logger.warning(
                    "needs_you phone push failed for %s (%s)",
                    ep_hash[:12],
                    err_tag,
                )
                summary["failed"] += 1
                with _write_transaction() as conn:
                    conn.execute(
                        "UPDATE needs_you_push_subscriptions SET last_error = ? WHERE endpoint_hash = ?",
                        (err_tag, ep_hash),
                    )
                    conn.execute(
                        "DELETE FROM needs_you_push_deliveries WHERE endpoint_hash = ? AND dedupe_token = ?",
                        (ep_hash, dedupe_token),
                    )
                continue

            if 200 <= status < 300:
                summary["sent"] += 1
                with _write_transaction() as conn:
                    conn.execute(
                        """
                        UPDATE needs_you_push_subscriptions
                        SET last_success_at = ?, last_error = ''
                        WHERE endpoint_hash = ?
                        """,
                        (now, ep_hash),
                    )
            elif status in (404, 410):
                summary["pruned"] += 1
                logger.info("Pruning expired phone push subscription %s (http_%d)", ep_hash[:12], status)
                with _write_transaction() as conn:
                    conn.execute(
                        "DELETE FROM needs_you_push_subscriptions WHERE endpoint_hash = ?",
                        (ep_hash,),
                    )
                    conn.execute(
                        "DELETE FROM needs_you_push_deliveries WHERE endpoint_hash = ?",
                        (ep_hash,),
                    )
            else:
                summary["failed"] += 1
                err_tag = f"http_{status}"
                logger.warning("needs_you phone push rejected for %s (%s)", ep_hash[:12], err_tag)
                with _write_transaction() as conn:
                    conn.execute(
                        "UPDATE needs_you_push_subscriptions SET last_error = ? WHERE endpoint_hash = ?",
                        (err_tag, ep_hash),
                    )
                    if status == 429 or status >= 500:
                        conn.execute(
                            "DELETE FROM needs_you_push_deliveries WHERE endpoint_hash = ? AND dedupe_token = ?",
                            (ep_hash, dedupe_token),
                        )

    return summary


# ---------------------------------------------------------------------------
# Non-blocking daemon dispatcher hooked into Needs-you notifier
# ---------------------------------------------------------------------------

_DISPATCH_LOCK = threading.RLock()
_DISPATCH_QUEUE: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=PUSH_QUEUE_MAX)
_WORKER_THREAD: threading.Thread | None = None
_NOTIFIER_INSTALLED = False
_TEST_TRANSPORT: httpx.BaseTransport | None = None


def _worker_loop() -> None:
    while True:
        payload = _DISPATCH_QUEUE.get()
        try:
            deliver_needs_you_push_sync(payload, transport=_TEST_TRANSPORT)
        except Exception as exc:
            logger.warning("needs_you phone push worker error (%s)", type(exc).__name__)
        finally:
            _DISPATCH_QUEUE.task_done()


def _ensure_worker_started() -> None:
    global _WORKER_THREAD
    with _DISPATCH_LOCK:
        if _WORKER_THREAD is not None and _WORKER_THREAD.is_alive():
            return
        thread = threading.Thread(
            target=_worker_loop,
            name="lens-needs-you-phone-push",
            daemon=True,
        )
        thread.start()
        _WORKER_THREAD = thread


def _on_needs_you_notify(payload: dict[str, Any]) -> None:
    if not isinstance(payload, dict) or payload.get("event") != "needs_you.created":
        return
    _ensure_worker_started()
    try:
        _DISPATCH_QUEUE.put_nowait(dict(payload))
    except queue.Full:
        logger.warning("needs_you phone push queue full; dropping event for %s", str(payload.get("id") or "")[:32])


def install_phone_push_notifier() -> None:
    """Idempotently hook phone Web Push delivery into Needs-you notifications."""
    global _NOTIFIER_INSTALLED
    with _DISPATCH_LOCK:
        if _NOTIFIER_INSTALLED:
            return
        register_needs_you_notifier(_on_needs_you_notify)
        _NOTIFIER_INSTALLED = True


def uninstall_phone_push_notifier() -> None:
    global _NOTIFIER_INSTALLED
    with _DISPATCH_LOCK:
        if not _NOTIFIER_INSTALLED:
            return
        unregister_needs_you_notifier(_on_needs_you_notify)
        _NOTIFIER_INSTALLED = False


def set_test_push_transport(transport: httpx.BaseTransport | None) -> None:
    """Test hook for injecting an in-memory ``httpx.MockTransport``."""
    global _TEST_TRANSPORT
    _TEST_TRANSPORT = transport


def flush_phone_push_queue_for_tests(timeout: float = 5.0) -> None:
    """Wait until all queued push deliveries have finished (tests only)."""
    deadline = time.monotonic() + timeout
    while _DISPATCH_QUEUE.unfinished_tasks > 0 and time.monotonic() < deadline:
        time.sleep(0.01)
