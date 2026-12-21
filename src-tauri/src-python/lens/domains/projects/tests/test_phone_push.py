"""Phone Web Push tests: VAPID storage, RFC 8291 aes128gcm encryption,
RFC 8292 VAPID ES256 signing, SSRF validation, dedupe, stale pruning, and
Needs-you end-to-end delivery."""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import stat
import struct
from pathlib import Path
from typing import Any

import httpx
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils as asym_utils
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from lens.bus import LaneBus
from lens.domains.projects.action_decisions import action_decision_create_impl
from lens.domains.projects.crud import create_project_impl
from lens.domains.projects.needs_you import needs_you_request_sync
from lens.domains.projects.phone_push import (
    MAX_SUBSCRIPTIONS,
    VAPID_KEY_FILENAME,
    build_push_payload,
    build_vapid_authorization,
    deliver_needs_you_push_sync,
    encrypt_web_push_aes128gcm,
    flush_phone_push_queue_for_tests,
    get_or_create_vapid_keypair,
    install_phone_push_notifier,
    needs_you_push_subscribe_sync,
    needs_you_push_unsubscribe_sync,
    needs_you_push_vapid_key_sync,
    reset_vapid_cache_for_tests,
    set_test_push_transport,
    uninstall_phone_push_notifier,
    validate_push_endpoint,
)
from lens.schemas import (
    ActionDecisionCreateArgs,
    ActionDecisionOptionInput,
    CreateProjectArgs,
    NeedsYouPushSubscribeArgs,
    NeedsYouPushUnsubscribeArgs,
    NeedsYouPushVapidKeyArgs,
    NeedsYouRequestArgs,
)


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(data: str) -> bytes:
    pad = "=" * ((4 - (len(data) % 4)) % 4)
    return base64.urlsafe_b64decode(data + pad)


def _make_client_keys() -> tuple[ec.EllipticCurvePrivateKey, str, bytes, str]:
    priv = ec.generate_private_key(ec.SECP256R1())
    pub_bytes = priv.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    auth = os.urandom(16)
    return priv, _b64url_encode(pub_bytes), auth, _b64url_encode(auth)


def _decrypt_rfc8291_aes128gcm(
    body: bytes,
    ua_priv: ec.EllipticCurvePrivateKey,
    auth_secret: bytes,
) -> bytes:
    """Independent RFC 8291 / RFC 8188 decryptor for round-trip verification."""
    assert len(body) > 21
    salt = body[:16]
    record_size = struct.unpack("!I", body[16:20])[0]
    id_len = body[20]
    assert id_len == 65
    as_pub_bytes = body[21 : 21 + id_len]
    ciphertext = body[21 + id_len :]
    assert len(ciphertext) <= record_size

    ua_pub_bytes = ua_priv.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    as_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), as_pub_bytes)
    ecdh_secret = ua_priv.exchange(ec.ECDH(), as_pub)

    ikm = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=auth_secret,
        info=b"WebPush: info\x00" + ua_pub_bytes + as_pub_bytes,
    ).derive(ecdh_secret)
    cek = HKDF(
        algorithm=hashes.SHA256(),
        length=16,
        salt=salt,
        info=b"Content-Encoding: aes128gcm\x00",
    ).derive(ikm)
    nonce = HKDF(
        algorithm=hashes.SHA256(),
        length=12,
        salt=salt,
        info=b"Content-Encoding: nonce\x00",
    ).derive(ikm)

    padded = AESGCM(cek).decrypt(nonce, ciphertext, None)
    # Strip trailing 0x00 padding and verify final-record 0x02 delimiter.
    trimmed = padded.rstrip(b"\x00")
    assert trimmed.endswith(b"\x02")
    return trimmed[:-1]


def _verify_vapid_header(auth_header: str, expected_pub_b64: str, expected_aud: str) -> dict[str, Any]:
    assert auth_header.startswith("vapid ")
    parts = dict(piece.strip().split("=", 1) for piece in auth_header[6:].split(","))
    assert parts["k"] == expected_pub_b64
    token = parts["t"]
    h_b64, c_b64, s_b64 = token.split(".")
    header = json.loads(_b64url_decode(h_b64))
    claims = json.loads(_b64url_decode(c_b64))
    assert header == {"typ": "JWT", "alg": "ES256"}
    assert claims["aud"] == expected_aud
    assert isinstance(claims["exp"], int)
    assert claims["sub"].startswith("mailto:")

    raw_sig = _b64url_decode(s_b64)
    assert len(raw_sig) == 64
    r = int.from_bytes(raw_sig[:32], "big")
    s = int.from_bytes(raw_sig[32:], "big")
    der_sig = asym_utils.encode_dss_signature(r, s)
    pub_key = ec.EllipticCurvePublicKey.from_encoded_point(
        ec.SECP256R1(),
        _b64url_decode(expected_pub_b64),
    )
    pub_key.verify(der_sig, f"{h_b64}.{c_b64}".encode("ascii"), ec.ECDSA(hashes.SHA256()))
    return claims


@pytest.fixture
def push_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    os.chmod(tmp_path, 0o700)
    db_path = tmp_path / "cache" / "ui-cache.sqlite3"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    import lens.appspace as appspace_mod
    import lens.bus as bus_mod
    import lens.domains.comments.authority as authority_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(authority_mod, "_data_home", lambda: str(tmp_path))
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None, raising=False)
    monkeypatch.setattr(bus_mod, "default_bus", lambda: LaneBus(tmp_path, deliver="sync"))

    reset_vapid_cache_for_tests()
    set_test_push_transport(None)
    yield tmp_path
    uninstall_phone_push_notifier()
    set_test_push_transport(None)
    reset_vapid_cache_for_tests()


def test_vapid_keypair_storage_permissions_and_symlink_refusal(push_env: Path) -> None:
    res1 = needs_you_push_vapid_key_sync(NeedsYouPushVapidKeyArgs())
    key_file = push_env / "cache" / VAPID_KEY_FILENAME
    assert key_file.exists()
    mode = stat.S_IMODE(key_file.stat().st_mode)
    assert mode == 0o600

    # Keypair persists across cache clears and private key never appears in result or repr.
    raw_stored = json.loads(key_file.read_text(encoding="utf-8"))
    private_scalar = raw_stored["privateKey"]
    assert private_scalar and private_scalar not in repr(get_or_create_vapid_keypair())
    assert private_scalar not in res1.model_dump_json()

    reset_vapid_cache_for_tests()
    res2 = needs_you_push_vapid_key_sync(NeedsYouPushVapidKeyArgs())
    assert res2.public_key == res1.public_key
    assert len(_b64url_decode(res2.public_key)) == 65

    # Symlink refusal (O_NOFOLLOW).
    decoy = push_env / "decoy.json"
    decoy.write_text(key_file.read_text(encoding="utf-8"), encoding="utf-8")
    key_file.unlink()
    key_file.symlink_to(decoy)
    reset_vapid_cache_for_tests()
    with pytest.raises(RuntimeError):
        get_or_create_vapid_keypair()


@pytest.mark.parametrize(
    "bad_url",
    [
        "http://fcm.googleapis.com/fcm/send/abc",
        "https://user:pass@fcm.googleapis.com/fcm/send/abc",
        "https://localhost/push/abc",
        "https://host.local/push/abc",
        "https://127.0.0.1/push/abc",
        "https://10.0.0.5/push/abc",
        "https://169.254.169.254/latest/meta-data",
        "https://[::1]/push/abc",
        "https://[::ffff:127.0.0.1]/push/abc",
        "https://fcm.googleapis.com/",
        "https://fcm.googleapis.com/fcm/send/bad space",
        "https://fcm.googleapis.com/fcm/send/ctrl\x07char",
    ],
)
def test_endpoint_ssrf_and_format_validation(bad_url: str) -> None:
    with pytest.raises(ValueError):
        validate_push_endpoint(bad_url)


def test_subscription_validation_cap_and_unsubscribe(push_env: Path) -> None:
    _, pub_b64, _, auth_b64 = _make_client_keys()
    # Reject malformed p256dh and auth
    with pytest.raises(ValueError):
        needs_you_push_subscribe_sync(
            NeedsYouPushSubscribeArgs(
                endpoint="https://fcm.googleapis.com/fcm/send/tok1",
                p256dh=_b64url_encode(b"\x04" + b"\x00" * 64),
                auth=auth_b64,
            )
        )
    with pytest.raises(ValueError):
        needs_you_push_subscribe_sync(
            NeedsYouPushSubscribeArgs(
                endpoint="https://fcm.googleapis.com/fcm/send/tok1",
                p256dh=pub_b64,
                auth=_b64url_encode(b"too-short"),
            )
        )

    # Cap at MAX_SUBSCRIPTIONS (evicts oldest updated_at).
    now_t = [1_700_000_000.0]

    def clock() -> float:
        now_t[0] += 1.0
        return now_t[0]

    for i in range(MAX_SUBSCRIPTIONS + 3):
        res = needs_you_push_subscribe_sync(
            NeedsYouPushSubscribeArgs(
                endpoint=f"https://fcm.googleapis.com/fcm/send/sub-{i}",
                p256dh=pub_b64,
                auth=auth_b64,
                label=f"Phone {i}",
            ),
            now_fn=clock,
        )
        assert res.ok is True
    assert res.subscription_count == MAX_SUBSCRIPTIONS

    # Unsubscribing the newest removes it; unsubscribing an evicted one is idempotent.
    rem = needs_you_push_unsubscribe_sync(
        NeedsYouPushUnsubscribeArgs(endpoint=f"https://fcm.googleapis.com/fcm/send/sub-{MAX_SUBSCRIPTIONS + 2}")
    )
    assert rem.removed is True
    assert rem.subscription_count == MAX_SUBSCRIPTIONS - 1

    evicted = needs_you_push_unsubscribe_sync(
        NeedsYouPushUnsubscribeArgs(endpoint="https://fcm.googleapis.com/fcm/send/sub-0")
    )
    assert evicted.removed is False


def test_rfc8291_encryption_and_rfc8292_vapid_round_trip(push_env: Path) -> None:
    ua_priv, pub_b64, auth_bytes, auth_b64 = _make_client_keys()
    keypair = get_or_create_vapid_keypair()

    # Build payload from an event containing sensitive fields that MUST be stripped.
    plaintext = build_push_payload(
        {
            "id": "ny_secret_check",
            "type": "action",
            "reason": "Approve   deploy\nwith   newlines",
            "detail": "SECRET_TOKEN=sk-live-12345",
            "command": "rm -rf /secret/path",
            "cwd": "/home/operator/private",
            "agentId": "validator",
        }
    )
    parsed_plain = json.loads(plaintext.decode("utf-8"))
    assert parsed_plain == {
        "id": "ny_secret_check",
        "kind": "action",
        "reason": "Approve deploy with newlines",
    }

    encrypted = encrypt_web_push_aes128gcm(plaintext, pub_b64, auth_b64)
    # Plaintext must not appear in ciphertext.
    assert b"Approve deploy" not in encrypted
    assert b"ny_secret_check" not in encrypted

    decrypted = _decrypt_rfc8291_aes128gcm(encrypted, ua_priv, auth_bytes)
    assert json.loads(decrypted.decode("utf-8")) == parsed_plain

    endpoint = "https://fcm.googleapis.com/fcm/send/device-token-123"
    vapid_header = build_vapid_authorization(endpoint, keypair, now_sec=1_700_000_000)
    claims = _verify_vapid_header(vapid_header, keypair.public_key_b64, "https://fcm.googleapis.com")
    assert claims["exp"] == 1_700_000_000 + 12 * 3600


def test_end_to_end_delivery_dedupe_and_410_pruning(
    push_env: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    ua_priv, pub_b64, auth_bytes, auth_b64 = _make_client_keys()
    endpoint = "https://fcm.googleapis.com/fcm/send/operator-pixel-9-secret-token"
    needs_you_push_subscribe_sync(
        NeedsYouPushSubscribeArgs(
            endpoint=endpoint,
            p256dh=pub_b64,
            auth=auth_b64,
            label="Android phone",
        )
    )
    vapid_pub = needs_you_push_vapid_key_sync(NeedsYouPushVapidKeyArgs()).public_key

    captured: list[httpx.Request] = []
    next_status = [201]

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(next_status[0])

    transport = httpx.MockTransport(handler)
    set_test_push_transport(transport)
    install_phone_push_notifier()

    # 1. Creating a Needs-you conversation item triggers 1 encrypted push.
    created = needs_you_request_sync(
        NeedsYouRequestArgs(
            type="conversation",
            reason="Need your call on launch timing",
            detail="Internal long transcript body that must NEVER leave desktop",
            agent_id="triager",
            agent_name="triager",
            dedupe_key="conv:launch-timing",
            link="nexus://dm/triager",
        )
    )
    flush_phone_push_queue_for_tests()
    assert len(captured) == 1
    req = captured[0]
    assert str(req.url) == endpoint
    assert req.headers["content-encoding"] == "aes128gcm"
    assert req.headers["urgency"] == "high"
    _verify_vapid_header(req.headers["authorization"], vapid_pub, "https://fcm.googleapis.com")
    decrypted = json.loads(_decrypt_rfc8291_aes128gcm(req.content, ua_priv, auth_bytes).decode("utf-8"))
    assert decrypted == {
        "id": created.item.id,
        "kind": "conversation",
        "reason": "Need your call on launch timing",
    }

    # 2. Idempotent re-request (same dedupe_key, unchanged version) produces ZERO extra pushes.
    needs_you_request_sync(
        NeedsYouRequestArgs(
            type="conversation",
            reason="Need your call on launch timing",
            agent_id="triager",
            agent_name="triager",
            dedupe_key="conv:launch-timing",
            link="nexus://dm/triager",
        )
    )
    flush_phone_push_queue_for_tests()
    assert len(captured) == 1

    # 3. Direct duplicate delivery call for same item + revision is deduped by SQLite.
    dup = deliver_needs_you_push_sync(
        {
            "event": "needs_you.created",
            "id": created.item.id,
            "type": "conversation",
            "reason": "Need your call on launch timing",
            "revision": created.item.revision,
        },
        transport=transport,
    )
    assert dup == {"sent": 0, "skipped": 1, "failed": 0, "pruned": 0}
    assert len(captured) == 1

    # 4. Creating an action_decision also delivers a push via notify_decision_needs_you_change.
    loop = asyncio.new_event_loop()
    try:
        proj = loop.run_until_complete(
            create_project_impl(CreateProjectArgs(name="PhonePushProj", workspace_path=str(push_env)), None)
        )
        dec = loop.run_until_complete(
            action_decision_create_impl(
                ActionDecisionCreateArgs(
                    project_id=proj.id,
                    title="Ship v14 tonight?",
                    context="Detailed private context not sent in push",
                    options=[
                        ActionDecisionOptionInput(label="Ship tonight"),
                        ActionDecisionOptionInput(label="Hold until morning"),
                    ],
                ),
                None,
            )
        )
    finally:
        loop.close()
    flush_phone_push_queue_for_tests()
    assert len(captured) == 2
    dec_payload = json.loads(_decrypt_rfc8291_aes128gcm(captured[1].content, ua_priv, auth_bytes).decode("utf-8"))
    assert dec_payload == {
        "id": f"decision:{dec.id}",
        "kind": "decision",
        "reason": "Ship v14 tonight?",
    }

    # 5. Transient 503 rolls back delivery reservation so retry succeeds; logs never leak endpoint or VAPID key.
    with caplog.at_level(logging.INFO, logger="lens.domains.projects.phone_push"):
        next_status[0] = 503
        fail_res = deliver_needs_you_push_sync(
            {"event": "needs_you.created", "id": "ny_retry_1", "type": "action", "reason": "Retry check", "revision": 1},
            transport=transport,
        )
        assert fail_res == {"sent": 0, "skipped": 0, "failed": 1, "pruned": 0}
        next_status[0] = 201
        retry_res = deliver_needs_you_push_sync(
            {"event": "needs_you.created", "id": "ny_retry_1", "type": "action", "reason": "Retry check", "revision": 1},
            transport=transport,
        )
        assert retry_res == {"sent": 1, "skipped": 0, "failed": 0, "pruned": 0}

        # 6. HTTP 410 Gone prunes expired subscription automatically.
        next_status[0] = 410
        gone_res = deliver_needs_you_push_sync(
            {"event": "needs_you.created", "id": "ny_gone_1", "type": "action", "reason": "Gone check", "revision": 1},
            transport=transport,
        )
        assert gone_res == {"sent": 0, "skipped": 0, "failed": 0, "pruned": 1}
        assert needs_you_push_vapid_key_sync(NeedsYouPushVapidKeyArgs()).subscription_count == 0

    log_text = caplog.text
    assert endpoint not in log_text
    assert "operator-pixel-9-secret-token" not in log_text
    key_raw = json.loads((push_env / "cache" / VAPID_KEY_FILENAME).read_text(encoding="utf-8"))
    assert key_raw["privateKey"] not in log_text


def test_push_commands_not_exposed_to_agent_cli_or_reply_ingress() -> None:
    lens_root = Path(__file__).resolve().parents[3]
    cli_src = (lens_root / "cli.py").read_text(encoding="utf-8")
    ingress_src = (lens_root / "domains" / "comments" / "reply_ingress.py").read_text(encoding="utf-8")
    assert "needs_you_push_" not in cli_src
    assert "needs_you_push_" not in ingress_src
