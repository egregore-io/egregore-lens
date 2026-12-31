"""One in-memory desktop signing identity shared by bus workers and plugin calls."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import sys
import threading
import time
import uuid
from typing import Any, Protocol


class Endpoint(Protocol):
    path: str
    token: str
    daemon_boot_id: str


class EnrollmentError(RuntimeError):
    pass


def is_desktop_backend() -> bool:
    # Select the client protocol only. Nexus independently verifies the live
    # parent, child and their start times before it accepts a registration.
    spec = getattr(sys.modules.get("__main__"), "__spec__", None)
    return getattr(spec, "name", None) == "lens.electron_bridge"


def new_key():
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    key = Ed25519PrivateKey.generate()
    raw = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    return key, base64.b64encode(raw).decode("ascii")


_lock = threading.Lock()
_keys: dict[tuple[int, str, str], tuple[Any, dict]] = {}


def clear() -> None:
    with _lock:
        _keys.clear()


def enroll(endpoint: Endpoint, timeout: float, force_refresh: bool = False) -> tuple[Any, dict]:
    # The bus can start before plugin discovery. Registration must not wait on
    # the caller's asyncio loop, which may itself be making a synchronous call.
    from lens.bus.nexus_transport import NexusTransportError, _ipc_roundtrip

    scope = (os.getpid(), endpoint.path, endpoint.daemon_boot_id)
    end = time.monotonic() + timeout
    if not endpoint.daemon_boot_id or not _lock.acquire(timeout=timeout):
        raise EnrollmentError()
    try:
        cached = _keys.get(scope)
        if cached and not force_refresh and cached[1]["expiresAtMs"] > int(time.time() * 1000) + 30_000:
            return cached
        _keys.pop(scope, None)
        key, pubkey = new_key()
        request_id = str(uuid.uuid4())
        request = {
            "version": 1, "requestId": request_id, "token": endpoint.token,
            "call": {"mode": "query", "method": "local.operator.proof.register", "params": {"pubkey": pubkey}},
        }
        remaining = end - time.monotonic()
        if remaining <= 0:
            raise EnrollmentError()
        response = json.loads(_ipc_roundtrip(endpoint.path, json.dumps(request).encode(), remaining))
        if (not isinstance(response, dict) or response.get("version") != 1
                or response.get("requestId") != request_id or response.get("error") is not None):
            raise EnrollmentError()
        result = response.get("result")
        if not isinstance(result, dict) or result.get("daemonBootId") != endpoint.daemon_boot_id:
            raise EnrollmentError()
        att = result.get("attestation")
        if (not isinstance(att, dict) or att.get("daemonBootId") != endpoint.daemon_boot_id
                or att.get("pid") != os.getpid() or att.get("pubkey") != pubkey
                or type(att.get("issuedAtMs")) is not int or type(att.get("expiresAtMs")) is not int
                or att["expiresAtMs"] <= int(time.time() * 1000)
                or not isinstance(att.get("sig"), str) or not att["sig"].strip()):
            raise EnrollmentError()
        _keys[scope] = (key, att)
        return key, att
    except (ImportError, OSError, EOFError, ValueError, NexusTransportError):
        raise EnrollmentError() from None
    finally:
        _lock.release()


def canonical_target_digest(value: Any) -> str:
    canonical = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def sign_target(private_key: Any, attestation: dict[str, Any], action: str, target: dict) -> dict:
    boot_id = str(attestation["daemonBootId"])
    target_digest = canonical_target_digest(target)
    nonce = secrets.token_hex(16)
    issued_at_ms = int(time.time() * 1000)
    signing_bytes = (
        f"nexus-operator-proof-v1\n{boot_id}\n{action}\n{target_digest}\n{nonce}\n{issued_at_ms}"
    ).encode("utf-8")
    sig_b64 = base64.b64encode(private_key.sign(signing_bytes)).decode("ascii")
    return {
        "daemonBootId": boot_id,
        "action": action,
        "targetDigest": target_digest,
        "nonce": nonce,
        "issuedAtMs": issued_at_ms,
        "attestation": attestation,
        "sig": sig_b64,
    }


def _exchange(endpoint: Endpoint, call: dict, timeout: float, *, current=None) -> dict:
    """Single attempt, including enrollment in the caller's time budget."""
    from lens.bus.nexus_transport import NexusTransportError, _ipc_roundtrip

    if not is_desktop_backend() or timeout <= 0:
        raise EnrollmentError()
    deadline = time.monotonic() + timeout
    key, att = enroll(endpoint, timeout)
    request_id = str(uuid.uuid4())
    frame = {
        "version": 1, "requestId": request_id, "token": endpoint.token, "call": call,
        "operatorProof": sign_target(key, att, "daemon.ipc", call),
    }
    try:
        encoded = json.dumps(frame).encode()
        if current and current() != endpoint:
            raise EnrollmentError()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise EnrollmentError()
        reply = json.loads(_ipc_roundtrip(endpoint.path, encoded, remaining))
    except (OSError, EOFError, ValueError, NexusTransportError):
        raise EnrollmentError() from None
    if (not isinstance(reply, dict) or reply.get("version") != 1
            or reply.get("requestId") != request_id or reply.get("error") is not None
            or not isinstance(reply.get("result"), dict)):
        raise EnrollmentError()
    return reply["result"]


def read_desktop_status(home, method: str, timeout: float, *, boot: str | None = None) -> dict:
    """Bounded synchronous reads for local peer checks and scheduler readiness."""
    from lens.bus.nexus_transport import NexusTransportError, _read_ipc_endpoint

    params = {"agent.doctor": {"includeStopped": False}, "whoami": {}}[method]

    def current():
        return _read_ipc_endpoint(home)[0]

    try:
        endpoint = current()
        if boot is not None and endpoint.daemon_boot_id != boot:
            raise EnrollmentError()
        return _exchange(endpoint, {"mode": "query", "method": method, "params": params},
                         timeout, current=current)
    except (EnrollmentError, NexusTransportError):
        raise ValueError("Nexus desktop status unavailable") from None


def read_login_status(endpoint: dict, timeout_ms: int) -> dict:
    from lens.bus.nexus_transport import _IpcEndpoint

    peer = _IpcEndpoint(path=endpoint["path"], token=endpoint["token"],
                        daemon_boot_id=endpoint["daemonBootId"])
    return _exchange(peer, {"mode": "query", "method": "local.operator.session.status",
                            "params": {}}, timeout_ms / 1000)


def change_loop_source(home, loop_id: str, name: str, op: str) -> None:
    import re
    from lens.bus.nexus_transport import NexusTransportError, _read_ipc_endpoint

    kind = {"register": "source.register", "rm": "source.remove"}.get(op)
    if not kind or not re.fullmatch("[0-9a-f]{32}", loop_id) or name != "lens-loop-" + loop_id:
        raise ValueError("Invalid loop source")

    def current():
        return _read_ipc_endpoint(home)[0]

    try:
        result = _exchange(current(), {
            "mode": "command", "commandId": "cmd_source_" + uuid.uuid4().hex,
            "kind": kind, "params": {"name": name},
        }, 10, current=current)
        source = result.get("source") if op == "register" else result
        if not isinstance(source, dict) or source.get("name") != name:
            raise EnrollmentError()
    except (EnrollmentError, NexusTransportError):
        raise ValueError("Could not update the registered Nexus source.") from None
