"""Operator authority for loops.

Every loop is its own system program from its first run. Registration, which adds the
operator's authority, is the operator's own step and needs a proof from the key of this
desktop login. Taking authority away never needs one.
"""
from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass
import json
from typing import Any

from lens_nexus_plugin import daemon_ipc, program_authority
from lens_nexus_plugin.loop_programs import fingerprint, unit_name, verified_program_sha256

FULL_OPERATOR = "full_operator"

_REASONS = {
    "content_changed": "Its program changed outside Lens",
    "edited_by_parent": "It was edited after it was registered",
    "parent_revoked": "Nexus access for Lens was revoked",
    "parent_content_changed": "The Lens program changed",
    "revoked": "Its registration was removed",
}


@dataclass(frozen=True)
class Authority:
    """``state`` is registered, plain, or unknown while Nexus cannot be asked."""

    state: str
    reason: str | None = None

    def fields(self) -> dict[str, Any]:
        return {"authority": self.state, "authority_reason": self.reason}


NOT_REGISTERED = Authority("plain", "Not registered yet: Nexus wants you to do this yourself.")
UNKNOWN = Authority("unknown", "Nexus is not available")


class ProgramRevisionChanged(RuntimeError):
    """The loop's program changed before registration could finish."""


def _assert_revision_unchanged(state_dir, record: dict[str, Any], expected: dict[str, str]) -> None:
    try:
        current = fingerprint(state_dir, record["id"])
    except (OSError, ValueError):
        raise ProgramRevisionChanged(
            "Loop changed before registration could finish; nothing was registered"
        ) from None
    if current != expected:
        raise ProgramRevisionChanged(
            "Loop changed before registration could finish; nothing was registered"
        )
    if "command" in record and verified_program_sha256(state_dir, record) != expected["sha256"]:
        raise ProgramRevisionChanged(
            "Loop program on disk does not match its saved settings; nothing was registered"
        )


async def _proved(action: str, target: dict[str, Any]) -> dict[str, Any] | None:
    """The daemon socket takes the proof itself; the signer returns its header form."""
    header = await asyncio.to_thread(program_authority.operator_proof, target, "", action)
    if header is None:
        return None
    try:
        proof = json.loads(base64.urlsafe_b64decode(header + "=" * (-len(header) % 4)))
    except ValueError:
        proof = None
    if not isinstance(proof, dict):
        raise program_authority.ProgramUnavailable("invalid_response")
    return proof


async def authorities() -> dict[str, Authority] | None:
    """What Nexus says about each loop, by unit. None when it cannot be asked."""
    try:
        rows = await daemon_ipc.system_call("list")
    except daemon_ipc.DaemonIpcUnavailable:
        return None
    found = {}
    for row in rows:
        unit = row.get("systemdUnit") if isinstance(row, dict) else None
        if not isinstance(unit, str) or not unit.startswith("lens-nexus-loop-"):
            continue
        # Only Nexus's explicit word makes a loop registered.
        registered = row.get("status") == "registered"
        reason = None if registered else _REASONS.get(str(row.get("delegationDropReason")))
        found[unit] = Authority("registered") if registered else Authority(
            "plain", reason or NOT_REGISTERED.reason,
        )
    return found


async def register(
    state_dir,
    record: dict[str, Any],
    *,
    expected_fingerprint: dict[str, str] | None = None,
) -> None:
    """Give this exact saved program revision the operator's authority."""
    loop_id = record["id"]
    mark = (
        dict(expected_fingerprint)
        if expected_fingerprint is not None
        else await asyncio.to_thread(fingerprint, state_dir, loop_id)
    )
    await asyncio.to_thread(_assert_revision_unchanged, state_dir, record, mark)
    unit, name = unit_name(loop_id), record["program_name"]
    target = {
        "delegationScope": FULL_OPERATOR, "name": name, "path": mark["path"],
        "sha256": mark["sha256"], "systemdUnit": unit}
    payload: dict[str, Any] = {
        "name": name, "fingerprint": mark, "systemdUnit": unit,
        "delegationScope": FULL_OPERATOR,
    }
    await daemon_ipc.system_call(
        "register",
        payload,
        sign_registration=lambda: _proved("program_register", target),
        before_write=lambda: _assert_revision_unchanged(state_dir, record, mark),
    )


async def drop(
    state_dir,
    record: dict[str, Any],
    *,
    expected_fingerprint: dict[str, str] | None = None,
) -> None:
    """Back to a plain system program, under the saved hash."""
    mark = (
        dict(expected_fingerprint)
        if expected_fingerprint is not None
        else await asyncio.to_thread(fingerprint, state_dir, record["id"])
    )
    await daemon_ipc.system_call("refresh", {
        "name": record["program_name"], "fingerprint": mark, "clearDelegation": True})


async def revoke(record: dict[str, Any]) -> None:
    name = record["program_name"]
    proof = await _proved("program_revoke", {"name": name})
    payload: dict[str, Any] = {"name": name}
    if proof is not None:
        payload["operatorProof"] = proof
    await daemon_ipc.system_call("revoke", payload)
