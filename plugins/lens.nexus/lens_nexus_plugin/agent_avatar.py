"""Optional custom avatar metadata validation for static Nexus agent identities (D-118a, T-1615).

Matches `nexus-store`'s `AGENT_AVATAR_METADATA_KEY` contract fail-closed:
- `None`: default identicon seeded by agent identity.
- `{"kind": "identicon", "seed": "<1..128 printable chars>", "palette"?: "<[a-z0-9_-]{1,32}>"}`
- `{"kind": "image", "mime": "image/png" | "image/jpeg" | "image/webp", "data": "<base64 <= 64 KiB>"}`

Strictly rejects `image/svg+xml`, HTML, mismatched image magic bytes, control characters,
oversized payloads, and unknown keys so Nexus identity metadata remains static and minimal.
"""

from __future__ import annotations

import base64
import binascii
import re
from typing import Any

AGENT_AVATAR_MAX_IMAGE_BYTES = 65_536
AGENT_AVATAR_MAX_SEED_CHARS = 128
ALLOWED_AVATAR_IMAGE_MIMES = frozenset({"image/png", "image/jpeg", "image/webp"})
_PALETTE_RE = re.compile(r"^[a-z0-9_-]{1,32}$")
_MAX_B64_LEN = ((AGENT_AVATAR_MAX_IMAGE_BYTES // 3) + 2) * 4


def _image_magic_matches_mime(mime: str, raw: bytes) -> bool:
    if mime == "image/png":
        return raw.startswith(b"\x89PNG\r\n\x1a\n")
    if mime == "image/jpeg":
        return raw.startswith(b"\xff\xd8\xff")
    if mime == "image/webp":
        return len(raw) >= 12 and raw[0:4] == b"RIFF" and raw[8:12] == b"WEBP"
    return False


def validate_agent_avatar(raw: Any) -> dict[str, Any] | None:
    """Validate and normalize one optional agent avatar metadata object; raises `ValueError`."""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("avatar must be an object or null")
    kind = raw.get("kind")
    if kind == "identicon":
        extra = set(raw.keys()) - {"kind", "seed", "palette"}
        if extra:
            raise ValueError(f"unexpected avatar identicon keys: {sorted(extra)}")
        seed_raw = raw.get("seed")
        if not isinstance(seed_raw, str):
            raise ValueError("avatar.seed must be a non-empty string")
        seed = seed_raw.strip()
        if (
            not seed
            or len(seed) > AGENT_AVATAR_MAX_SEED_CHARS
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in seed)
        ):
            raise ValueError(
                f"avatar.seed must be 1..={AGENT_AVATAR_MAX_SEED_CHARS} printable characters"
            )
        out: dict[str, Any] = {"kind": "identicon", "seed": seed}
        palette_raw = raw.get("palette")
        if palette_raw is not None:
            if not isinstance(palette_raw, str):
                raise ValueError("avatar.palette must be a string")
            palette = palette_raw.strip().lower()
            if not _PALETTE_RE.fullmatch(palette):
                raise ValueError("avatar.palette must match [a-z0-9_-]{1,32}")
            out["palette"] = palette
        return out

    if kind == "image":
        extra = set(raw.keys()) - {"kind", "mime", "data"}
        if extra:
            raise ValueError(f"unexpected avatar image keys: {sorted(extra)}")
        mime_raw = raw.get("mime")
        if not isinstance(mime_raw, str):
            raise ValueError("avatar.mime must be image/png, image/jpeg, or image/webp")
        mime = mime_raw.strip().lower()
        if mime not in ALLOWED_AVATAR_IMAGE_MIMES:
            raise ValueError(
                f"unsupported avatar.mime {mime_raw!r} (expected image/png, image/jpeg, or image/webp)"
            )
        data_raw = raw.get("data")
        if not isinstance(data_raw, str):
            raise ValueError("avatar.data must be a base64 string")
        data = data_raw.strip()
        if not data or len(data) > _MAX_B64_LEN:
            raise ValueError(
                f"avatar.data exceeds maximum image size of {AGENT_AVATAR_MAX_IMAGE_BYTES} bytes"
            )
        try:
            decoded = base64.b64decode(data, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError("avatar.data must be valid base64") from exc
        if not decoded or len(decoded) > AGENT_AVATAR_MAX_IMAGE_BYTES:
            raise ValueError(
                f"avatar.data decoded size must be 1..={AGENT_AVATAR_MAX_IMAGE_BYTES} bytes"
            )
        if not _image_magic_matches_mime(mime, decoded):
            raise ValueError(f"avatar.data magic bytes do not match declared mime {mime}")
        return {"kind": "image", "mime": mime, "data": data}

    raise ValueError(f"invalid avatar.kind {kind!r} (expected 'identicon' or 'image')")


def parse_agent_avatar_safe(raw: Any) -> dict[str, Any] | None:
    """Fail-closed reader for untrusted Gateway metadata.avatar payloads."""
    try:
        return validate_agent_avatar(raw)
    except ValueError:
        return None
