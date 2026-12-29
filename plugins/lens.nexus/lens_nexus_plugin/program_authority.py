"""Who a Nexus request is from: the Lens program, or the operator typing in Lens.

Every request Lens makes for itself carries the registered Lens program identity.
Text the operator typed needs proof of the operator as well. Without that proof it
is refused before anything leaves this process, never sent as the program.
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
from dataclasses import dataclass, field
import json
import os
from pathlib import Path

_LOG = logging.getLogger(__name__)

PROGRAM_TOKEN_HEADER = "x-nexus-program-token"
CARRIER_TOKEN_HEADER = "x-nexus-carrier-token"
OPERATOR_PROOF_HEADER = "x-nexus-operator-proof"
BOARD_PROGRAM = "lens.action-board"
HUMAN_DEVICE_TOKEN_PREFIX = "nx_dev_"
OPERATOR_PROJECT = "default"
OPERATOR_KEY_LOCKED = "operator key not unlocked in this login session"

_REASONS = {
    "unavailable": "the local Nexus daemon is unavailable",
    "sdk_missing": "the Nexus Python SDK is not installed in this runtime",
    "unsupported": "this Nexus version does not support program identities yet",
    "wrong_boot": "Nexus restarted; Lens is reconnecting",
    "not_registered": "Lens is not registered with Nexus",
    "revoked": "Nexus access for Lens was revoked",
    "delegation_missing": "Lens has no operator authority in this login session",
    "operator_session_locked": OPERATOR_KEY_LOCKED,
    "signer_refused": "the operator key does not accept this copy of Lens",
    "signer_failed": "the operator key could not sign this",
    "invalid_response": "Nexus returned an invalid identity for Lens",
}

_ENFORCED_GUIDANCE = {
    "sdk_missing": (
        "Nexus requires program identity authentication, but this Lens runtime is missing the Nexus Python SDK. Update or reinstall Lens, then try again."
    ),
    "unsupported": (
        "Nexus requires program identity authentication, but this Lens runtime could not negotiate it. Update Lens, then try again."
    ),
    "not_registered": (
        "Lens is not registered with Nexus yet. Open Settings -> Nexus to register Lens, then try again."
    ),
    "unregistered": (
        "Lens is not registered with Nexus yet. Open Settings -> Nexus to register Lens, then try again."
    ),
    "revoked": (
        "Nexus access for Lens was revoked. Restore Lens in Settings -> Nexus, then try again."
    ),
    "operator_session_locked": (
        "Your Nexus operator session is locked. Unlock your operator session in Settings -> Nexus, then try again."
    ),
    "delegation_missing": (
        "Lens does not have delegated operator access in this Nexus session. Open Settings -> Nexus to register or verify Lens, then try again."
    ),
    "not_delegated": (
        "Lens does not have delegated operator access in this Nexus session. Open Settings -> Nexus to register Lens, then try again."
    ),
}


@dataclass(frozen=True)
class ProgramAuthProbe:
    """Single-shot readiness and enforcement summary for local Gateway auth."""

    mode: str  # "program" | "operator_fallback" | "enforced_refused" | "unavailable"
    reason: str
    boot_id: str | None = None
    enforced: bool = False
    user_message: str | None = None


def enforced_guidance(reason: str) -> str:
    return _ENFORCED_GUIDANCE.get(
        reason,
        "Lens cannot authenticate as a registered program with Nexus right now. Open Settings -> Nexus to register Lens or sign in again.",
    )


class ProgramUnavailable(RuntimeError):
    """The Lens program identity cannot be used now. Never carries a token."""

    def __init__(self, reason: str) -> None:
        self.reason = reason if reason in _REASONS else "unavailable"
        super().__init__(_REASONS[self.reason])


class OperatorKeyLocked(RuntimeError):
    def __init__(self) -> None:
        super().__init__(OPERATOR_KEY_LOCKED)


async def program_token(
    origin: str, child: str | None = None, *, denied: str | None = None,
) -> str:
    """A Gateway token for Lens, or for one of its registered children.

    ``denied`` is a token the Gateway just refused, so a fresh one is needed."""
    from lens.program_identity import ProgramIdentityError, gateway_token

    try:
        return await asyncio.to_thread(
            gateway_token, origin, child,
            force_refresh=denied is not None, denied_token=denied,
        )
    except ProgramIdentityError as error:
        raise ProgramUnavailable(error.reason) from None


async def daemon_caller(nexus_home: Path | None = None) -> dict:
    """The verified caller envelope for the daemon's local socket."""
    from lens.program_identity import ProgramIdentityError, ipc_auth

    try:
        return await asyncio.to_thread(ipc_auth, nexus_home)
    except ProgramIdentityError as error:
        raise ProgramUnavailable(error.reason) from None


def current_local_operator(probe: ProgramAuthProbe) -> bool:
    """Recheck a previously selected route immediately before using it."""
    from lens_nexus_plugin import daemon_ipc

    return (probe.mode == "operator_fallback" and not probe.enforced and bool(probe.boot_id)
            and daemon_ipc.peek_daemon_boot_id() == probe.boot_id)


async def probe_program_auth(nexus_home: Path | None = None) -> ProgramAuthProbe:
    """Decide whether local Gateway auth should use Lens's program token or fall back
    to the legacy local operator token when enforcement is authoritatively off."""
    from lens.program_identity import LocalPolicyProbe, ProgramIdentityError, local_operator_caller, probe_program_info
    from lens_nexus_plugin import daemon_ipc

    boot_id = daemon_ipc.peek_daemon_boot_id(nexus_home)
    try:
        info = await asyncio.to_thread(probe_program_info, nexus_home=nexus_home)
    except ProgramIdentityError as error:
        if error.reason in ("sdk_missing", "unsupported"):
            # SDK absence or an unsupported-method error never proves enforcement is off
            # on its own; confirm authoritative policy and matching daemon boot over IPC.
            try:
                policy = await daemon_ipc.query_local_policy(nexus_home)
            except daemon_ipc.DaemonIpcUnavailable:
                return ProgramAuthProbe(
                    mode="unavailable",
                    reason="unavailable",
                    boot_id=None,
                    enforced=False,
                    user_message=_REASONS["unavailable"],
                )
            current_boot = daemon_ipc.peek_daemon_boot_id(nexus_home)
            if not policy.daemon_boot_id or current_boot != policy.daemon_boot_id:
                return ProgramAuthProbe(
                    mode="unavailable",
                    reason="wrong_boot",
                    boot_id=None,
                    enforced=False,
                    user_message=_REASONS["wrong_boot"],
                )
            if local_operator_caller(
                policy, policy.daemon_boot_id, current_boot, error.reason, purpose="gateway",
            ) is None:
                return ProgramAuthProbe(
                    mode="enforced_refused",
                    reason=error.reason,
                    boot_id=policy.daemon_boot_id,
                    enforced=True,
                    user_message=enforced_guidance(error.reason),
                )
            return ProgramAuthProbe(
                mode="operator_fallback",
                reason=error.reason,
                boot_id=policy.daemon_boot_id,
                enforced=False,
            )
        if error.reason in ("unavailable", "wrong_boot"):
            return ProgramAuthProbe(
                mode="unavailable",
                reason=error.reason,
                boot_id=boot_id,
                enforced=False,
                user_message=_REASONS[error.reason],
            )
        return ProgramAuthProbe(
            mode="enforced_refused",
            reason=error.reason,
            boot_id=boot_id,
            enforced=True,
            user_message=enforced_guidance(error.reason),
        )

    enforced = getattr(info, "enforce_operator_login_proof", None) is not False
    current_boot = daemon_ipc.peek_daemon_boot_id(nexus_home)
    if not info.daemon_boot_id or (current_boot is not None and current_boot != info.daemon_boot_id):
        return ProgramAuthProbe(
            mode="unavailable",
            reason="wrong_boot",
            boot_id=None,
            enforced=False,
            user_message=_REASONS["wrong_boot"],
        )
    delegated = (
        info.delegation_scope == "full_operator"
        and info.operator_session_unlocked is True
    )
    if delegated:
        return ProgramAuthProbe(
            mode="program",
            reason="delegated",
            boot_id=info.daemon_boot_id,
            enforced=enforced,
        )

    drop_reason = (
        info.delegation_drop_reason
        if isinstance(getattr(info, "delegation_drop_reason", None), str)
        and info.delegation_drop_reason
        else ("operator_session_locked" if not info.operator_session_unlocked else "not_delegated")
    )
    if current_boot is None and not enforced:
        return ProgramAuthProbe(mode="unavailable", reason="wrong_boot", boot_id=None,
                                enforced=False, user_message=_REASONS["wrong_boot"])
    if local_operator_caller(
        LocalPolicyProbe(enforced, info.daemon_boot_id, "undelegated"),
        info.daemon_boot_id, current_boot, drop_reason, purpose="gateway",
    ) is not None:
        return ProgramAuthProbe(
            mode="operator_fallback",
            reason=drop_reason,
            boot_id=info.daemon_boot_id,
            enforced=False,
        )
    return ProgramAuthProbe(
        mode="enforced_refused",
        reason=drop_reason,
        boot_id=info.daemon_boot_id,
        enforced=True,
        user_message=enforced_guidance(drop_reason),
    )


async def login_epoch() -> str | None:
    """Which desktop login Nexus knows now, or None before a sign-in.

    Nexus retires everything a program held when this changes."""
    from lens.program_identity import ProgramIdentityError, program_info

    try:
        return (await asyncio.to_thread(program_info)).operator_login_epoch
    except ProgramIdentityError as error:
        raise ProgramUnavailable(error.reason) from None


def local_operator_name() -> str:
    """The person this desktop belongs to, by the daemon's own naming rule.

    A display and storage key only (read marks, private history). It proves nothing
    and is never sent as a credential."""
    home = Path(os.environ.get("NEXUS_HOME") or Path.home() / ".nexus")
    try:
        parsed = json.loads((home / "operator.json").read_text())
        name = parsed.get("name") if isinstance(parsed, dict) else None
        if isinstance(name, str) and name.strip():
            return name.strip()
    except (OSError, ValueError):
        pass
    for key in ("USER", "LOGNAME"):
        value = os.environ.get(key)
        if value and value.strip():
            return value.strip()
    return "operator"


def local_viewer() -> tuple[str, str]:
    """Whose private copies this Lens keeps. Unchanged by the program identity."""
    return local_operator_name(), OPERATOR_PROJECT


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def operator_proof(target: dict, body: str, action: str = "human_send") -> str | None:
    """Ask this login's signer to vouch for one act. The key never comes here.

    Returns ``None`` in daemon pass-through mode (``enforce_operator_login_proof == False``)
    when the login signer is locked, stopped, or not installed, logging a ``would_deny`` notice
    so typed sends continue uninterrupted until enforcement is turned on.
    """
    from lens.program_identity import ProgramIdentityError, program_info

    try:
        from egregore.nexus.program import OperatorSessionLockedError, sign_operator_action_sync
    except ImportError:
        try:
            info = program_info()
            if not bool(getattr(info, "enforce_operator_login_proof", True)):
                _LOG.warning(
                    "auth.operator_proof.would_deny action=%s reason=signer_sdk_missing_passthrough",
                    action,
                )
                return None
        except ProgramIdentityError:
            pass
        raise OperatorKeyLocked() from None
    try:
        info = program_info()
    except ProgramIdentityError as error:
        raise ProgramUnavailable(error.reason) from None
    enforce_proof = bool(getattr(info, "enforce_operator_login_proof", True))
    if not info.operator_session_unlocked:
        if not enforce_proof:
            _LOG.warning(
                "auth.operator_proof.would_deny action=%s reason=operator_session_locked_passthrough",
                action,
            )
            return None
        raise OperatorKeyLocked()
    try:
        proof = sign_operator_action_sync(
            action=action,
            daemon_boot_id=info.daemon_boot_id,
            carrier_agent_id=info.agent_id,
            target_digest=_digest(json.dumps(
                target, sort_keys=True, separators=(",", ":"), ensure_ascii=False)),
            body_sha256=_digest(body),
        )
    except OperatorSessionLockedError:
        if not enforce_proof:
            _LOG.warning(
                "auth.operator_proof.would_deny action=%s reason=operator_session_locked_passthrough",
                action,
            )
            return None
        raise OperatorKeyLocked() from None
    except Exception as error:  # noqa: BLE001 - signer errors may quote the request
        # Only its fixed code is used, never its words.
        code = str(getattr(error, "code", ""))
        if not enforce_proof and code != "unauthorized_carrier":
            _LOG.warning(
                "auth.operator_proof.would_deny action=%s reason=signer_unavailable_passthrough",
                action,
            )
            return None
        raise ProgramUnavailable(
            "signer_refused" if code == "unauthorized_carrier" else "signer_failed") from None
    if not isinstance(proof, str) or not proof or not proof.isascii() or proof != proof.strip():
        raise ProgramUnavailable("invalid_response")
    return proof


@dataclass(frozen=True)
class TypedAuthor:
    """Proof that the operator wrote one message, with Lens as its carrier.

    ``proof`` is None for a signed-in human session: that session authenticates the
    request itself. Otherwise it is one signature by the key of this login session."""

    carrier: str | None = field(default=None, repr=False)
    proof: str | None = field(default=None, repr=False)

    def headers(self) -> dict[str, str]:
        result: dict[str, str] = {}
        if self.proof:
            result[OPERATOR_PROOF_HEADER] = self.proof
        if self.carrier:
            result[CARRIER_TOKEN_HEADER] = self.carrier
        return result

    def frame_fields(self) -> dict[str, str]:
        result: dict[str, str] = {}
        if self.proof:
            result["operatorProof"] = self.proof
        if self.carrier:
            result["carrierToken"] = self.carrier
        return result


async def typed_author(
    origin: str, target: dict, body: str, *, signed_in: bool, action: str = "human_send",
) -> TypedAuthor:
    """The one gate for operator-typed text, whichever route it takes.

    ``action`` names the route (human_send, human_prompt or human_steer), so a proof
    for one can never be used on another.

    Local operator fallback applies only to the proven local Gateway when enforcement
    is authoritatively off for the active daemon boot; remote Gateways and enforced
    daemons always require full proof and program carrier verification."""
    from lens_nexus_plugin import daemon_ipc
    from lens_nexus_plugin.recording_auth import is_proven_local_gateway

    if is_proven_local_gateway(origin):
        probe = await probe_program_auth()
        if probe.mode == "operator_fallback":
            if not current_local_operator(probe):
                raise ProgramUnavailable("wrong_boot")
            return TypedAuthor(carrier=None, proof=None)
        if probe.mode == "enforced_refused":
            if probe.reason == "operator_session_locked" and not signed_in:
                raise OperatorKeyLocked()
            raise ProgramUnavailable(probe.reason)
        if probe.mode == "unavailable":
            raise ProgramUnavailable(probe.reason)
    proof = None if signed_in else await asyncio.to_thread(operator_proof, target, body, action)
    return TypedAuthor(carrier=await program_token(origin), proof=proof)


def session_target(agent_id: str, session_id: str, node: str | None = None) -> dict[str, str]:
    """What a prompt or redirect is signed for."""
    return {"agentId": agent_id, "sessionId": session_id, **({"node": node} if node else {})}
