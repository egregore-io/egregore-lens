"""Backend-only access to Nexus's verified program SDK. The SDK owns all caches."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import json
import os
import sys
from pathlib import Path
from threading import BoundedSemaphore, Lock
import time
from urllib.parse import urlsplit


# Expose only the snapshot's children, never its parent on sys.path.
_sdk = Path(__file__).resolve().parents[3] / ".lens-sdk" / "egregore"
if (_sdk / "nexus").is_dir() and "egregore.nexus" not in sys.modules:
    try:
        import egregore
    except ModuleNotFoundError as error:
        if error.name != "egregore":
            raise
        from importlib.machinery import ModuleSpec
        from importlib.util import module_from_spec

        spec = ModuleSpec("egregore", loader=None, is_package=True)
        spec.submodule_search_locations = [str(_sdk)]
        sys.modules["egregore"] = module_from_spec(spec)
    else:
        # A namespace package has an iterable path without list.insert().
        if str(_sdk) not in egregore.__path__:
            egregore.__path__ = [str(_sdk), *egregore.__path__]


class ProgramIdentityError(RuntimeError):
    def __init__(self, reason: str = "unavailable"):
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class LocalPolicyProbe:
    enforced: bool
    daemon_boot_id: str
    reason: str

    @classmethod
    def from_status(cls, result: dict, boot: str) -> LocalPolicyProbe:
        if result.get("daemonBootId", boot) != boot:
            return cls(True, boot, "wrong_boot")
        enforced = result.get("enforceOperatorLoginProof")
        if not isinstance(enforced, bool):
            return cls(True, boot, "unknown")
        return cls(enforced, boot, "enforced" if enforced else "pass_through")


LEGACY_LOCAL_OPERATOR_CALLER: dict[str, str] = {
    "name": "lens",
    "project": "default",
    "sessionId": "local-operator",
    "kind": "human",
    "locality": "local",
    "tier": "admin",
}


def local_operator_caller(
    policy: LocalPolicyProbe, boot: str, current_boot: str | None, reason: str,
    *, purpose: str,
) -> dict[str, str] | None:
    """Decide local compatibility for both sends and the consumer bus.

    Only the pre-existing send path supports daemons predating the policy RPC.
    The bus always requires an explicit false from this daemon.
    """
    if not boot or boot != current_boot or boot != policy.daemon_boot_id or policy.enforced:
        return None
    if purpose == "bus":
        if policy.reason != "pass_through" or reason not in ("sdk_missing", "register_unauthorized"):
            return None
    elif purpose == "programs":
        if policy.reason != "pass_through" or reason not in (
            "list_refused", "sdk_missing", "register_click",
        ):
            return None
    elif purpose in ("gateway", "daemon"):
        if reason not in ("sdk_missing", "unsupported") and not (
            purpose == "gateway" and policy.reason in ("undelegated", "gateway_refused_403")
        ):
            return None
    else:
        return None
    return dict(LEGACY_LOCAL_OPERATOR_CALLER)


@dataclass(frozen=True)
class ProgramInfo:
    agent_id: str
    name: str
    project: str
    daemon_boot_id: str
    delegation_scope: str | None
    operator_session_unlocked: bool
    operator_login_epoch: str | None
    enforce_operator_login_proof: bool = True
    delegation_drop_reason: str | None = None
    status: str | None = None


_workers = ThreadPoolExecutor(max_workers=4, thread_name_prefix="program-auth")
_slots = BoundedSemaphore(4)
_rotation = Lock()


def _status_options():
    from lens import desktop_proof

    return {"status_reader": desktop_proof.read_login_status} if desktop_proof.is_desktop_backend() else {}


def _connect(**kwargs):
    from egregore.nexus.program import connect_program_sync

    return connect_program_sync(**kwargs)


def _integrity_notice(name):
    from lens.domains.projects.needs_you import needs_you_request_sync
    from lens.schemas import NeedsYouRequestArgs

    needs_you_request_sync(
        NeedsYouRequestArgs(
            type="action",
            agent_id="lens",
            agent_name="Lens",
            reason=f"Verify the changed executable for {name} before restoring Nexus access",
            detail="Check the installed entrypoint and its hash before refreshing the program registration.",
            link="lens://settings",
            dedupe_key=f"program_integrity_changed:{name}",
            metadata={"kind": "program_integrity_changed", "program": name},
        )
    )


_IDENTITY_CARD = "nexus_refuses_lens"


def tell_identity(reason: str | None) -> None:
    """One card for the person while Nexus does not take Lens for Lens, and gone when it does again."""
    from lens.domains.projects.needs_you import needs_you_request_sync, needs_you_resolve_sync
    from lens.schemas import NeedsYouRequestArgs, NeedsYouResolveArgs

    if reason is None:
        needs_you_resolve_sync(
            NeedsYouResolveArgs(
                dedupe_key=_IDENTITY_CARD,
                resolved_by="lens",
                resolution_reason="Nexus accepts Lens again",
                verify=False,
                notify_agent=False,
            )
        )
        return
    cause = {
        "sdk_missing": "A part that belongs to Lens is missing in this installation. Install Lens again.",
        "unsupported": "This Nexus is too old for this Lens. Update Nexus.",
    }.get(reason, "Nexus does not recognize this Lens. Restart Nexus, then Lens.")
    needs_you_request_sync(
        NeedsYouRequestArgs(
            type="action",
            agent_id="lens",
            agent_name="Lens",
            reason="Lens cannot connect to Nexus",
            detail=(
                f"{cause} Until then, agents are not told about tickets, "
                "and changes from your other computers do not arrive. Lens itself keeps working."
            ),
            link="lens://settings",
            dedupe_key=_IDENTITY_CARD,
            metadata={"kind": _IDENTITY_CARD},
        )
    )


def _boot(home):
    with (home / "daemon-ipc-endpoint.json").open("rb") as stream:
        data = json.loads(stream.read(8194))
    return data["daemonBootId"]


def _text(value):
    return isinstance(value, str) and bool(value) and value.strip() == value


def _validated(prog, home, name, *, allow_undelegated_probe: bool = False):
    if prog.content_changed is True:
        try:
            _integrity_notice(name)
        except Exception:
            # Failure of the attention store must never restore delegation.
            raise ProgramIdentityError("delegation_missing") from None
        raise ProgramIdentityError("delegation_missing")
    enforce_proof = bool(getattr(prog, "enforce_operator_login_proof", True))
    if prog.operator_session_unlocked is False:
        if not (allow_undelegated_probe and not enforce_proof):
            if prog.operator_login_epoch is not None:
                raise ProgramIdentityError("operator_session_locked")
            if enforce_proof and prog.delegation_scope is not None:
                raise ProgramIdentityError("operator_session_locked")
    elif prog.operator_session_unlocked is not True or not _text(
        prog.operator_login_epoch
    ):
        raise ProgramIdentityError("invalid_response")
    elif prog.delegation_scope != "full_operator":
        if not (allow_undelegated_probe and not enforce_proof):
            raise ProgramIdentityError("delegation_missing")
    if (
        prog.content_changed is not False
        or prog.name != name
        or prog.kind != "system"
        or prog.tier != "system"
        or not all(
            map(
                _text,
                (prog.agent_id, prog.session_id, prog.mint_id, prog.daemon_boot_id),
            )
        )
    ):
        raise ProgramIdentityError("invalid_response")
    if prog.daemon_boot_id != _boot(home):
        raise ProgramIdentityError("wrong_boot")


def _run(
    nexus_home,
    child,
    operation,
    *,
    fresh=False,
    allow_undelegated_probe: bool = False,
):
    """``fresh`` asks the daemon again. The SDK remembers an identity until the daemon
    restarts, so it would miss a desktop sign-in, a sign-out or a new login key."""
    if child not in (None, "lens.action-board"):
        raise ProgramIdentityError("invalid_response")
    home = Path(nexus_home or os.environ.get("NEXUS_HOME") or Path.home() / ".nexus")

    def call():
        prog = _connect(
            name="lens", child=child, nexus_home=home, project="default", force_refresh=fresh,
            **_status_options(),
        )
        _validated(
            prog,
            home,
            child or "lens",
            allow_undelegated_probe=allow_undelegated_probe,
        )
        result = operation(prog)
        if _boot(home) != prog.daemon_boot_id:
            raise ProgramIdentityError("wrong_boot")
        return result

    # Bound queued work as well as caller latency during a daemon outage.
    deadline = time.monotonic() + 3
    if not _slots.acquire(timeout=3):
        raise ProgramIdentityError()
    try:
        future = _workers.submit(call)
    except RuntimeError:
        _slots.release()
        raise ProgramIdentityError() from None
    future.add_done_callback(lambda _: _slots.release())
    try:
        return future.result(timeout=max(0, deadline - time.monotonic()))
    except ProgramIdentityError:
        raise
    except ImportError:
        raise ProgramIdentityError("sdk_missing") from None
    except Exception as exc:
        raw_code = getattr(exc, "code", getattr(exc, "reason", ""))
        code = str(raw_code).lower()
        msg = str(exc).strip().lower()
        if (
            (type(raw_code) is int and raw_code == -32601)
            or code == "method_not_found"
            or msg == "method not found: local.system.mint"
        ):
            raise ProgramIdentityError("unsupported") from None
        if code in (
            "operator_session_locked",
            "revoked",
            "not_registered",
            "wrong_boot",
            "delegation_missing",
            "invalid_response",
        ):
            raise ProgramIdentityError(code) from None
        if code == "forbidden":
            raise ProgramIdentityError("delegation_missing") from None
        if isinstance(exc, (KeyError, ValueError, AttributeError, TypeError)):
            raise ProgramIdentityError("invalid_response") from None
        raise ProgramIdentityError() from None


def _info_from_program(p) -> ProgramInfo:
    return ProgramInfo(
        p.agent_id,
        p.name,
        "default",
        p.daemon_boot_id,
        p.delegation_scope,
        p.operator_session_unlocked,
        p.operator_login_epoch,
        getattr(p, "enforce_operator_login_proof", None) is not False,
        getattr(p, "delegation_drop_reason", None),
        getattr(p, "status", None),
    )


def program_info(child=None, *, nexus_home=None) -> ProgramInfo:
    return _run(
        nexus_home,
        child,
        _info_from_program,
        fresh=True,
    )


def probe_program_info(child=None, *, nexus_home=None) -> ProgramInfo:
    """Inspect Lens's program registration and enforcement state without failing on
    an undelegated or pre-login identity when enforcement is off."""
    return _run(
        nexus_home,
        child,
        _info_from_program,
        fresh=True,
        allow_undelegated_probe=True,
    )


def ipc_auth(nexus_home=None) -> dict:
    def caller(p):
        data = p.daemon_ipc_caller(project="default")
        expected = dict(
            name=p.name,
            project="default",
            agentId=p.agent_id,
            sessionId=p.session_id,
            runtimeId=p.session_id,
            kind="system",
            tier="system",
            locality="local",
        )
        if not _text(data.get("clientKey")) or any(
            data.get(k) != v for k, v in expected.items()
        ):
            raise ProgramIdentityError("invalid_response")
        return dict(expected, clientKey=data["clientKey"])

    return _run(nexus_home, None, caller, fresh=True)


def gateway_token(
    origin: str,
    child: str | None = None,
    *,
    nexus_home=None,
    force_refresh=False,
    denied_token=None,
) -> str:
    try:
        url = urlsplit(origin)
        if (
            url.scheme not in ("http", "https")
            or not url.hostname
            or url.username is not None
            or origin
            not in (f"{url.scheme}://{url.netloc}", f"{url.scheme}://{url.netloc}/")
            or any(c.isspace() for c in origin)
            or "\\" in origin
            or url.port == 0
        ):
            raise ValueError
    except (ValueError, TypeError, AttributeError):
        raise ProgramIdentityError("invalid_response") from None
    origin = origin.rstrip("/")

    def exchange(p):
        def read(refresh):
            tok = p.gateway_token_sync(origin=origin, force_refresh=refresh, **_status_options())
            tok_changed = getattr(tok, "content_changed", False)
            if tok_changed is True:
                try:
                    _integrity_notice(child or "lens")
                except Exception:
                    raise ProgramIdentityError("delegation_missing") from None
                raise ProgramIdentityError("delegation_missing")
            if tok_changed is not False:
                raise ProgramIdentityError("invalid_response")
            if tok.daemon_boot_id != p.daemon_boot_id:
                raise ProgramIdentityError("wrong_boot")
            if tok.delegation_scope != p.delegation_scope:
                raise ProgramIdentityError("delegation_missing")
            if (
                tok.origin != origin
                or tok.name != p.name
                or tok.agent_id != p.agent_id
                or tok.session_id != p.session_id
                or tok.kind != "system"
                or tok.tier != "system"
                or not _text(tok.token)
                or not tok.token.startswith("nx_sys_")
                or not tok.token.isascii()
                or not tok.token.isprintable()
                or " " in tok.token
                or len(tok.token) <= len("nx_sys_")
                or not time.time() * 1000
                < tok.expires_at
                <= (time.time() + 3601) * 1000
            ):
                raise ProgramIdentityError("invalid_response")
            return tok.token

        if not force_refresh:
            return read(False)
        with _rotation:
            if denied_token is not None:
                current = read(False)
                if current != denied_token:
                    return current
            return read(True)

    # A refused token may belong to an identity that a new sign-in has replaced.
    return _run(nexus_home, child, exchange, fresh=force_refresh)
