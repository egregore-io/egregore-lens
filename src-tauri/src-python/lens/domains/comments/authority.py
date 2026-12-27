"""Host-trusted inputs for comment delivery: the profile binding, and the
AdmissionAuthority and ReplyPeer types.

The profile binding identifies the exact Lens data home (profile) this process
runs for. It is derived by the host from the configured data home, never
stored as a source of truth and never taken from caller input:

    "pb1:" + sha256_hex("lens.profile-binding.v1\\0" + fsencode(realpath(data home))
                        + "\\0" + str(geteuid()))

Device and inode numbers are deliberately not part of it, because some
filesystems change them across reboots. Moving, renaming or cloning a data
home changes the binding, so capabilities issued under the old binding are
never honoured or transferred in the new location.
"""
from __future__ import annotations

import getpass
import hashlib
import os
import stat
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


class ProfileBindingUnavailable(RuntimeError):
    """The data home cannot be bound (missing, not a directory, or not ours)."""

    code = "profile_binding_unavailable"


def _data_home() -> Path:
    import lens.appspace as appspace

    return Path(appspace.LENS_DATA_HOME)


def profile_binding() -> str:
    """The canonical binding of this process's data home; refuses unsafe homes."""
    return profile_binding_for_home(_data_home())


def profile_binding_for_home(home: Path) -> str:
    """Bind an explicit home without changing the host's configured profile."""
    real = os.path.realpath(home)
    try:
        st = os.lstat(real)
    except OSError as exc:
        raise ProfileBindingUnavailable("the data home does not exist") from exc
    if hasattr(os, "geteuid"):
        uid = os.geteuid()
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != uid:
            raise ProfileBindingUnavailable("the data home is not a directory owned by this user")
        owner_tag = str(uid).encode()
    else:
        if not stat.S_ISDIR(st.st_mode):
            raise ProfileBindingUnavailable("the data home is not a directory")
        username = os.environ.get("USERNAME") or getpass.getuser()
        owner_tag = (os.environ.get("USERDOMAIN", "") + "\\" + username).lower().encode("utf-8")
    digest = hashlib.sha256(
        b"lens.profile-binding.v1\0" + os.fsencode(real) + b"\0" + owner_tag
    ).hexdigest()
    return f"pb1:{digest}"


def profile_binding_or_unavailable() -> str:
    """The binding, or a marker naming the unusable data home (for cache keys)."""
    try:
        return profile_binding()
    except ProfileBindingUnavailable:
        return "pb-unavailable:" + os.path.realpath(_data_home())


# ---------------------------------------------------------------------------
# Trusted inputs. Constructed only by host code holding ``_HOST``; never from
# wire data, JSON or caller fields. Production code builds only the ReplyPeer,
# in the socket ingress (``reply_ingress``, from kernel peer credentials).
# Since the prior implementation no production code admits a comment, so no
# AdmissionAuthority is built outside tests (which seed legacy capability rows).
# ---------------------------------------------------------------------------

_HOST = object()

#: Authority kinds a capability may be issued under. ``bundled_consumer_grant``
#: stays refused until C34 can supply a verifiable grant.
SUPPORTED_AUTHORITY_KINDS = frozenset({"host_local_user"})


@dataclass(frozen=True)
class AdmissionAuthority:
    """Who is admitting a comment for delivery: the backend acting on the OS
    user's explicit Send (``host_local_user``)."""

    kind: str
    account_uid: int
    store_identity_id: str
    profile_binding: str
    ref: str | None
    _token: object = field(default=None, repr=False, compare=False)

    def __post_init__(self) -> None:
        if self._token is not _HOST:
            raise TypeError("AdmissionAuthority is constructed only by the host")


@dataclass(frozen=True)
class ReplyPeer:
    """The verified local peer that presented a reply (built by the socket ingress)."""

    uid: int
    pid: int
    transport: str
    store_identity_id: str
    profile_binding: str
    _token: object = field(default=None, repr=False, compare=False)

    def __post_init__(self) -> None:
        if self._token is not _HOST:
            raise TypeError("ReplyPeer is constructed only by the host")


def read_store_identity(conn: Any) -> str:
    row = conn.execute("SELECT id FROM lens_store_identity WHERE singleton = 1").fetchone()
    if row is None:
        raise RuntimeError("the store identity is missing")
    return str(row[0])


def check_authority(conn: Any, authority: object) -> None:
    """Verify a trusted authority inside the admission transaction."""
    if not isinstance(authority, AdmissionAuthority):
        raise RuntimeError("admission needs a host-constructed authority")
    if authority.kind not in SUPPORTED_AUTHORITY_KINDS:
        raise RuntimeError("unsupported authority kind")
    if not hasattr(os, "geteuid"):
        raise RuntimeError("Local comment admission requires a verified Unix user.")
    if authority.account_uid != os.geteuid():
        raise RuntimeError("the authority account does not match this process")
    if authority.store_identity_id != read_store_identity(conn):
        raise RuntimeError("the authority store identity does not match this store")
    if authority.profile_binding != profile_binding():
        raise RuntimeError("the authority profile binding does not match this data home")
    if authority.kind == "host_local_user" and authority.ref is not None:
        raise RuntimeError("a host_local_user authority ref must be empty")


def peer_problem(peer: object) -> str | None:
    """Pre-transaction peer checks (uid and profile binding)."""
    if not isinstance(peer, ReplyPeer) or peer.transport != "unix_socket":
        return "peer"
    if not hasattr(os, "geteuid") or peer.uid != os.geteuid():
        return "peer"
    try:
        if peer.profile_binding != profile_binding():
            return "peer"
    except ProfileBindingUnavailable:
        return "peer"
    return None
