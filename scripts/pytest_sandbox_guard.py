"""Accidental-execution guard for the Lens Python tests. Standard library only.

Importing Lens or Egregore writes to the user's real data and log directories
(Egregore truncates ``egregore-debug.log`` at import; the Lens runtime host
attaches ``lens.log``), and some tests boot services that seed profiles and
open databases. Nothing inside pytest can redirect that in time, so the tests
must start inside an environment that is isolated before Python starts:
``scripts/test-python`` builds one.

This module is used three ways:

* ``conftest.py`` at the repository root loads it by file path and calls
  :func:`enforce` before any other conftest or test module is imported. It
  refuses unless the process really is isolated: it measures the network
  namespace and the roots instead of trusting the launcher's markers.
* ``scripts/test-python`` runs it as a script, already inside the isolated
  namespace, under ``python -I -S -B`` to validate the models catalog
  (``--check-catalog``): no ``site``, so no .pth code runs before that check.
* ``scripts/test-python`` also copies it into the sandbox and loads it as a
  pytest plugin (``-p``), whose hooks check that pytest's basetemp, which
  pytest deletes before use, is the sandbox's own.

It guards against running the tests by accident. It is not a security sandbox:
code running as the same user can still reach anything that user can.
"""

from __future__ import annotations

import importlib.machinery
import json
import os
import stat
import sys
from pathlib import Path
from urllib.parse import urlsplit

SANDBOX_ENV = "LENS_PYTEST_SANDBOX"
OUTER_NETNS_ENV = "LENS_PYTEST_OUTER_NETNS"
REFUSED_EXIT = 4
CATALOG_REFUSED_EXIT = 3

# Every variable that chooses where Lens, Egregore or Nexus code writes, plus
# HOME and TMPDIR. Each must resolve inside the launcher's sandbox.
ROOT_ENV_VARS = (
    "HOME",
    "TMPDIR",
    "LENS_DATA_HOME",
    "EGREGORE_LENS_DATA_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "EGREGORE_CONFIG_HOME",
    "EGREGORE_DATA_HOME",
    "EGREGORE_STATE_HOME",
    "EGREGORE_EVENTS_ROOT",
    "EGREGORE_SESSIONS_ROOT",
    "EGREGORE_DEBUG_LOG",
    "LENS_CONFIG_DIR",
    "NEXUS_HOME",
)
_LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost"}
_MAX_CATALOG_BYTES = 64 * 1024 * 1024


def _under(path: str | os.PathLike[str], root: str | os.PathLike[str]) -> bool:
    return Path(os.path.realpath(path)).is_relative_to(Path(os.path.realpath(root)))


def tree_source(tree: str | os.PathLike[str]) -> Path:
    return Path(tree) / "src-tauri" / "src-python"


# --- roots ------------------------------------------------------------------


def sandbox_problems(env: os._Environ[str] | dict[str, str]) -> list[str]:
    """The sandbox must be a private directory and contain every root."""

    sandbox = env.get(SANDBOX_ENV, "")
    if not sandbox:
        return [f"{SANDBOX_ENV} is not set: this process was not started by scripts/test-python"]
    problems: list[str] = []
    if not os.path.isabs(sandbox) or os.path.realpath(sandbox) != sandbox:
        problems.append(f"sandbox {sandbox} is not an absolute, symlink-free path")
    try:
        st = os.lstat(sandbox)
    except OSError as err:
        return problems + [f"sandbox {sandbox} cannot be inspected ({err.strerror})"]
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        problems.append(f"sandbox {sandbox} is not a private (0700) directory owned by this user")
    for name in ROOT_ENV_VARS:
        value = env.get(name, "")
        if not value:
            problems.append(f"{name} is not set")
        elif not _under(value, sandbox):
            problems.append(f"{name}={value} is not under the sandbox {sandbox}")
    if env.get("PYTHON_DOTENV_DISABLED") != "1":
        problems.append("PYTHON_DOTENV_DISABLED is not 1, so importing Egregore would load the repository .env")
    url = env.get("EGREGORE_MODELS_URL", "")
    if urlsplit(url).hostname not in _LOOPBACK_HOSTS:
        problems.append(f"EGREGORE_MODELS_URL={url!r} is not a loopback address")
    problems += catalog_problems(env.get("EGREGORE_MODELS_PATH", ""))
    return problems


# --- network ----------------------------------------------------------------


NETWORK_MODE_ENV = "LENS_PYTEST_NETWORK_MODE"
CALLER_UID_ENV = "LENS_PYTEST_CALLER_UID"
CALLER_GID_ENV = "LENS_PYTEST_CALLER_GID"
NETWORK_MODES = ("none", "loopback")

_RT_TABLE_LOCAL = 255
_RTN_LOCAL, _RTN_BROADCAST = 2, 3


def _route_text(route: dict) -> str:
    return (f"{route.get('dst')}/{route.get('dst_len')} table {route.get('table')} "
            f"type {route.get('type')} oif {route.get('oif')}")


def _loopback_local(route: dict, lo_index: int | None) -> bool:
    """One of the kernel's own lo routes: 127.0.0.0/8 and ::1, local table, on lo."""

    import ipaddress

    if lo_index is None or route.get("oif") != lo_index:
        return False
    try:
        network = ipaddress.ip_network(f"{route['dst']}/{route['dst_len']}")
    except (KeyError, ValueError):
        return False
    if route.get("family") == "ipv4":
        return (route.get("table") == _RT_TABLE_LOCAL and route.get("type") in (_RTN_LOCAL, _RTN_BROADCAST)
                and network.subnet_of(ipaddress.ip_network("127.0.0.0/8")))
    if route.get("family") == "ipv6":
        return network == ipaddress.ip_network("::1/128") and route.get("type") in (_RTN_LOCAL, 1)
    return False


def network_problems_from(
    *,
    netns_inode: int,
    outer_inode: int | None,
    links: list[dict] | None,
    routes: list[dict] | None,
    mode: str = "none",
) -> list[str]:
    """Judge a network namespace from its measured interfaces and routes.

    ``links`` are every interface with its flags and ``routes`` every route in
    every table, IPv4 and IPv6, as rtnetlink reports them; None means they
    could not be read, which fails closed. ``mode="none"`` (the default run):
    lo is the only interface, it is down, and there is no route at all.
    ``mode="loopback"``: lo is the only interface, it is up, and every route
    is one of the kernel's own loopback-local ones.
    """

    if mode not in NETWORK_MODES:
        return [f"{NETWORK_MODE_ENV}={mode!r} is not a known network mode"]
    problems: list[str] = []
    if outer_inode is None:
        problems.append(f"{OUTER_NETNS_ENV} is not set, so the namespace cannot be compared with its caller's")
    elif netns_inode == outer_inode:
        problems.append("the tests run in the same network namespace as their caller")
    if links is None:
        problems.append("the network interfaces and their flags could not be read; network isolation is unverifiable")
    if routes is None:
        problems.append("the routing tables could not be read; network isolation is unverifiable")
    if links is None or routes is None:
        return problems
    lo = next((link for link in links if link.get("name") == "lo"), None)
    if lo is None:
        # Every network namespace has lo: an inventory without it is incomplete.
        problems.append("the interface inventory has no lo, so it is incomplete; network isolation is unverifiable")
        return problems
    extra = [link.get("name") for link in links if link.get("name") != "lo"]
    if extra:
        problems.append(f"network interfaces present besides lo: {extra}")
    lo_index = lo.get("index")
    if mode == "loopback" and not lo.get("up"):
        problems.append("lo is down, so loopback mode has no loopback")
    if mode == "none" and lo.get("up"):
        problems.append("lo is up, but the default run must have no loopback either")
    for family, label in (("ipv4", "IPv4"), ("ipv6", "IPv6")):
        found = [route for route in routes if route.get("family") == family]
        if mode == "loopback":
            found = [route for route in found if not _loopback_local(route, lo_index)]
            if found:
                problems.append(f"{len(found)} {label} route(s) that are not loopback-local: "
                                + "; ".join(map(_route_text, found)))
        elif found:
            problems.append(f"{len(found)} {label} route(s) present in the default run: "
                            + "; ".join(map(_route_text, found)))
    return problems


# rtnetlink, read with the standard library only (no ip, no new tools).
_NETLINK_ROUTE, _RTM_GETLINK, _RTM_GETROUTE, _RTM_NEWLINK, _RTM_NEWROUTE = 0, 18, 26, 16, 24
_NLM_F_REQUEST, _NLM_F_DUMP, _NLM_F_DUMP_INTR = 0x1, 0x300, 0x10
_NLMSG_NOOP, _NLMSG_ERROR, _NLMSG_DONE = 1, 2, 3
_IFF_UP, _IFLA_IFNAME, _RTA_DST, _RTA_OIF, _RTA_TABLE = 0x1, 3, 1, 4, 15
_NETLINK_SEQ, _NETLINK_RECV_BYTES = 1, 1 << 20


class NetlinkDumpError(OSError):
    """An rtnetlink dump that cannot be trusted to be complete."""


def _netlink_parse_dump(datagrams, *, expect_type: int, seq: int, port: int) -> list[bytes]:
    """The reply bodies of one complete, consistent dump; anything else raises.

    ``datagrams`` yields one (bytes, recvmsg flags) pair per datagram, in
    order; an error it raises (ENOBUFS after a socket overrun) propagates.
    Every message must be framed exactly, belong to this request (sequence
    number and port id), and not carry NLM_F_DUMP_INTR; no datagram may be
    truncated; an NLMSG_ERROR must carry zero; and the dump must end in an
    NLMSG_DONE whose status is zero. Only then are the bodies returned: a
    partial dump is not evidence that what it omits is absent.
    """

    import socket
    import struct

    bodies: list[bytes] = []
    for data, flags in datagrams:
        if flags & socket.MSG_TRUNC:
            raise NetlinkDumpError("an rtnetlink datagram was truncated")
        if not data:
            raise NetlinkDumpError("rtnetlink closed before the dump finished")
        offset = 0
        while offset < len(data):
            if len(data) - offset < 16:
                raise NetlinkDumpError("an rtnetlink message header is short")
            length, kind, msg_flags, msg_seq, msg_port = struct.unpack_from("=LHHLL", data, offset)
            if length < 16 or offset + length > len(data):
                raise NetlinkDumpError(f"an rtnetlink message length is malformed ({length})")
            if msg_seq != seq or msg_port != port:
                raise NetlinkDumpError(f"an rtnetlink message is for another request (seq {msg_seq}, port {msg_port})")
            if msg_flags & _NLM_F_DUMP_INTR:
                raise NetlinkDumpError("the rtnetlink dump was interrupted (NLM_F_DUMP_INTR) and may be inconsistent")
            body = data[offset + 16: offset + length]
            next_offset = offset + ((length + 3) & ~3)
            if kind == _NLMSG_DONE:
                if len(body) < 4:
                    raise NetlinkDumpError("the rtnetlink NLMSG_DONE carries no status")
                (status,) = struct.unpack_from("=i", body)
                if status:
                    raise NetlinkDumpError(abs(status), "the rtnetlink dump ended with an error status")
                if next_offset < len(data):
                    raise NetlinkDumpError("rtnetlink data follows NLMSG_DONE")
                return bodies
            if kind == _NLMSG_ERROR:
                if len(body) < 4:
                    raise NetlinkDumpError("an rtnetlink NLMSG_ERROR carries no error code")
                (error,) = struct.unpack_from("=i", body)
                if error:
                    raise NetlinkDumpError(abs(error), "the rtnetlink dump was refused")
            elif kind == expect_type:
                bodies.append(body)
            elif kind != _NLMSG_NOOP:
                raise NetlinkDumpError(f"an unexpected rtnetlink message type {kind} arrived")
            offset = next_offset
    raise NetlinkDumpError("the rtnetlink dump ended without NLMSG_DONE")


def _netlink_datagrams(sock):
    """Datagrams with their recvmsg flags, so truncation is visible; kernel only."""

    while True:
        data, _ancillary, flags, address = sock.recvmsg(_NETLINK_RECV_BYTES)
        if address and address[0] != 0:
            raise NetlinkDumpError(f"an rtnetlink reply came from port {address[0]}, not the kernel")
        yield data, flags


def _netlink_dump(message_type: int, payload: bytes, expect_type: int) -> list[bytes]:
    """One rtnetlink dump request; every reply body, or NetlinkDumpError/OSError."""

    import socket
    import struct

    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, _NETLINK_ROUTE) as sock:
        sock.settimeout(5)
        sock.bind((0, 0))
        port = sock.getsockname()[0]
        sock.send(struct.pack("=LHHLL", 16 + len(payload), message_type,
                              _NLM_F_REQUEST | _NLM_F_DUMP, _NETLINK_SEQ, 0) + payload)
        return _netlink_parse_dump(_netlink_datagrams(sock), expect_type=expect_type, seq=_NETLINK_SEQ, port=port)


def _netlink_attributes(body: bytes, start: int) -> dict[int, bytes]:
    """The attributes of one message body, or NetlinkDumpError.

    Attributes start at the 4-byte-aligned ``start`` and each begins on a
    4-byte boundary. Alignment padding is positional: the 0-3 bytes after an
    attribute's declared end, up to the next 4-byte boundary, whether or not
    the body includes them. Anything else refuses: a declared length below the
    4-byte attribute header or reaching past the body, or 1-3 bytes left at a
    4-byte boundary, which are a short header, not padding.
    """

    import struct

    attributes: dict[int, bytes] = {}
    offset = start
    while offset < len(body):
        if len(body) - offset < 4:
            raise NetlinkDumpError(f"an rtnetlink attribute header is short ({len(body) - offset} bytes)")
        length, kind = struct.unpack_from("=HH", body, offset)
        if length < 4 or offset + length > len(body):
            raise NetlinkDumpError(f"an rtnetlink attribute length is malformed ({length})")
        attributes[kind & 0x3FFF] = body[offset + 4: offset + length]
        offset += (length + 3) & ~3  # past this attribute's padding, which may lie beyond the body
    return attributes


def read_links() -> list[dict]:
    """Every interface in this namespace with its index, name and IFF_UP flag."""

    import struct

    links = []
    for body in _netlink_dump(_RTM_GETLINK, struct.pack("=BxHiII", 0, 0, 0, 0, 0), _RTM_NEWLINK):
        _family, _type, index, flags, _change = struct.unpack_from("=BxHiII", body, 0)
        name = _netlink_attributes(body, 16).get(_IFLA_IFNAME, b"").rstrip(b"\0").decode("utf-8", "replace")
        links.append({"index": index, "name": name, "up": bool(flags & _IFF_UP)})
    return links


def read_routes() -> list[dict]:
    """Every IPv4 and IPv6 route in this namespace, in every table."""

    import socket
    import struct

    routes = []
    for family, label in ((socket.AF_INET, "ipv4"), (socket.AF_INET6, "ipv6")):
        for body in _netlink_dump(_RTM_GETROUTE, struct.pack("=BBBBBBBBI", family, 0, 0, 0, 0, 0, 0, 0, 0), _RTM_NEWROUTE):
            _family, dst_len, _src_len, _tos, table, _protocol, _scope, kind, _flags = struct.unpack_from("=BBBBBBBBI", body, 0)
            attributes = _netlink_attributes(body, 12)
            if _RTA_TABLE in attributes:
                (table,) = struct.unpack("=I", attributes[_RTA_TABLE][:4])
            dst = socket.inet_ntop(family, attributes[_RTA_DST]) if _RTA_DST in attributes else (
                "0.0.0.0" if family == socket.AF_INET else "::")
            oif = struct.unpack("=i", attributes[_RTA_OIF][:4])[0] if _RTA_OIF in attributes else None
            routes.append({"family": label, "dst": dst, "dst_len": dst_len, "table": table, "type": kind, "oif": oif})
    return routes


def identity_problems_from(status: str, *, uid: int | None, gid: int | None) -> list[str]:
    """Loopback mode's drop: the caller's numeric ids and no capabilities.

    Reads /proc/self/status text: every Uid and Gid field (real, effective,
    saved, filesystem) must be the caller's, and CapInh, CapPrm, CapEff and
    CapAmb must all be empty.
    """

    fields: dict[str, list[str]] = {}
    for line in status.splitlines():
        key, _, rest = line.partition(":")
        fields[key] = rest.split()
    problems: list[str] = []
    for name in ("CapInh", "CapPrm", "CapEff", "CapAmb"):
        value = (fields.get(name) or ["missing"])[0]
        if value.strip("0") or value == "missing":
            problems.append(f"{name}={value}: a capability remains")
    for name, want, label in (("Uid", uid, "uid"), ("Gid", gid, "gid")):
        got = fields.get(name, [])
        if want is None:
            problems.append(f"the caller's {label} is not known, so the drop cannot be checked")
        elif len(got) != 4 or any(value != str(want) for value in got):
            problems.append(f"{label} is {' '.join(got) or 'missing'}, not the caller's {label} {want}")
    return problems


def identity_problems(env: os._Environ[str] | dict[str, str]) -> list[str]:
    try:
        status = Path("/proc/self/status").read_text()
    except OSError as err:
        return [f"cannot read /proc/self/status ({err}); the drop to the caller's ids is unverifiable"]
    uid, gid = env.get(CALLER_UID_ENV, ""), env.get(CALLER_GID_ENV, "")
    return identity_problems_from(
        status, uid=int(uid) if uid.isdigit() else None, gid=int(gid) if gid.isdigit() else None
    )


def network_problems(env: os._Environ[str] | dict[str, str]) -> list[str]:
    """Measure this process's network namespace against its mode.

    The mode comes from the launcher, but nothing here trusts it: interfaces,
    their flags and every routing table are read from the kernel over
    rtnetlink, and anything that cannot be read fails closed.
    """

    try:
        netns_inode = os.stat("/proc/self/ns/net").st_ino
    except OSError as err:
        return [f"cannot read /proc/self/ns/net ({err}); network isolation is unverifiable"]
    # Any failure to read or decode a complete dump (NetlinkDumpError, other
    # OSErrors, struct.error, ValueError, ...) is unreadable state: fail closed.
    try:
        links: list[dict] | None = read_links()
    except Exception:
        links = None
    try:
        routes: list[dict] | None = read_routes()
    except Exception:
        routes = None
    outer = env.get(OUTER_NETNS_ENV, "")
    return network_problems_from(
        netns_inode=netns_inode,
        outer_inode=int(outer) if outer.isdigit() else None,
        links=links,
        routes=routes,
        mode=env.get(NETWORK_MODE_ENV, "none"),
    )


# --- loopback-marked tests ----------------------------------------------------

LOOPBACK_MARKER = "loopback"


def loopback_marker_problems(items, env: os._Environ[str] | dict[str, str] | None = None) -> list[str]:
    """Tests marked loopback need loopback: outside that mode they fail the session."""

    env = os.environ if env is None else env
    if env.get(NETWORK_MODE_ENV) == "loopback":
        return []
    marked = [item.nodeid for item in items if item.get_closest_marker(LOOPBACK_MARKER) is not None]
    if not marked:
        return []
    return [
        f"{len(marked)} selected test(s) are marked {LOOPBACK_MARKER} but this run has no network: "
        + ", ".join(marked[:5]) + (" ..." if len(marked) > 5 else "")
        + f". Deselect them with -m 'not {LOOPBACK_MARKER}', or run them with "
        f"LENS_TEST_NETWORK=loopback scripts/test-python -m {LOOPBACK_MARKER} ..."
    ]


def refuse_marked_loopback_tests(session) -> None:
    found = loopback_marker_problems(session.items)
    if found:
        import pytest

        raise pytest.UsageError("lens: refusing to run: " + "; ".join(found))


# --- models catalog ---------------------------------------------------------


def _pyvenv_cfg(executable: str) -> tuple[Path, Path, dict[str, str]] | None:
    """The virtualenv ``executable`` belongs to, read the way ``site`` reads it.

    Uses the executable's own path, not its symlink target (a venv's python is
    a symlink to the base interpreter): pyvenv.cfg next to it or one directory
    up, parsed as ``key = value`` text. Returns (venv root, cfg path, keys).
    """

    exe_dir = Path(os.path.dirname(os.path.abspath(executable)))
    root = exe_dir.parent
    for cfg in (exe_dir / "pyvenv.cfg", root / "pyvenv.cfg"):
        if cfg.is_file():
            keys: dict[str, str] = {}
            for line in cfg.read_text(encoding="utf-8", errors="replace").splitlines():
                if "=" in line:
                    key, _, value = line.partition("=")
                    keys[key.strip().lower()] = value.strip()
            return root, cfg, keys
    return None


def _site_package_dirs(
    *,
    executable: str | None = None,
    base_prefixes: tuple[str, ...] | None = None,
) -> list[Path]:
    """The interpreter's site-packages, found without running ``site``.

    ``sys.prefix`` cannot be trusted for this under ``python -S``: before
    Python 3.14 it names the base install, not the venv, because ``site``
    is what switches it. So the venv is found from ``sys.executable`` and its
    pyvenv.cfg, read as text, which must name a ``home``. Its
    ``include-system-site-packages`` is honoured exactly as CPython's ``site``
    code (3.11-3.14) honours it: the stripped value, lowercased, must equal
    ``true`` for the base install's site-packages to be searched too, after
    the venv's; any other explicit value (``false``, ``yes``, ``1``, empty)
    disables them, and an absent key counts as ``true``. (site.py's module
    docstring says "anything other than false"; its code says only "true".)
    Outside a venv the interpreter's own install is searched.
    """

    executable = sys.executable if executable is None else executable
    base = (sys.base_prefix, sys.base_exec_prefix) if base_prefixes is None else base_prefixes
    venv = _pyvenv_cfg(executable)
    if venv is None:
        prefixes = list(base)
    else:
        root, cfg, keys = venv
        if not keys.get("home"):
            raise LookupError(f"{cfg} has no 'home =' line, so it does not describe a virtualenv")
        prefixes = [str(root)]
        if keys.get("include-system-site-packages", "true").lower() == "true":
            prefixes += list(base)
    version = f"python{sys.version_info.major}.{sys.version_info.minor}"
    if "t" in getattr(sys, "abiflags", ""):
        version += "t"  # free-threaded builds use pythonX.Yt
    found: list[Path] = []
    for prefix in dict.fromkeys(prefixes):
        for lib in dict.fromkeys((sys.platlibdir, "lib")):
            path = Path(prefix) / lib / version / "site-packages"
            if path.is_dir() and all(not os.path.samefile(path, seen) for seen in found):
                found.append(path)
    return found


def _pth_path_entries(site_dir: Path) -> list[Path]:
    """Directory lines of the .pth files in ``site_dir``, read as text.

    Lines starting with ``import`` are code; they are skipped, never run.
    """

    entries: list[Path] = []
    for pth in sorted(site_dir.glob("*.pth")):
        for raw in pth.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or line.startswith(("import ", "import\t")):
                continue
            entries.append(Path(line) if os.path.isabs(line) else site_dir / line)
    return entries


def bundled_catalog() -> Path:
    """Egregore's bundled models.dev snapshot, located without executing anything.

    Runs under ``python -I -S``: no ``site``, so no .pth code. It looks for the
    egregore package in site-packages and in the directories .pth files list.
    """

    site_dirs = _site_package_dirs()
    for site_dir in site_dirs:
        for base in (site_dir, *_pth_path_entries(site_dir)):
            if (base / "egregore" / "__init__.py").is_file():
                return base / "egregore" / "providers" / "catalog" / "models-snapshot.json"
    searched = ", ".join(map(str, site_dirs)) or f"no site-packages found for {sys.executable}"
    raise LookupError(
        f"the egregore package was not found in {searched} or the directories their .pth files "
        "list (searched without running site or any .pth code)"
    )


def catalog_problems(path: str | os.PathLike[str]) -> list[str]:
    """The catalog must be a readable models.dev ``api.json`` with providers and models."""

    if not path:
        return ["models catalog: EGREGORE_MODELS_PATH is not set"]
    try:
        st = os.stat(path)
    except OSError as err:
        return [f"models catalog {path} cannot be read ({err.strerror})"]
    if not stat.S_ISREG(st.st_mode) or not 0 < st.st_size <= _MAX_CATALOG_BYTES:
        return [f"models catalog {path} is not a regular, non-empty file of a sane size"]
    try:
        data = json.loads(Path(path).read_bytes())
    except (OSError, ValueError) as err:
        return [f"models catalog {path} is not valid JSON ({err})"]
    if not isinstance(data, dict) or not data:
        return [f"models catalog {path} is empty or not a JSON object"]
    if not any(isinstance(p, dict) and isinstance(p.get("models"), dict) and p["models"] for p in data.values()):
        return [f"models catalog {path} has no provider with models; it is not a models.dev api.json"]
    return []


# --- source -----------------------------------------------------------------


def pin_tree_source(tree: str | os.PathLike[str]) -> None:
    """Put this worktree's Lens source first on sys.path, ahead of editable installs."""

    src = str(tree_source(tree))
    real = os.path.realpath(src)
    sys.path[:] = [src] + [entry for entry in sys.path if os.path.realpath(entry or os.curdir) != real]


def lens_file_problems(tree: str | os.PathLike[str], lens_file: str | None) -> list[str]:
    if not lens_file or not _under(lens_file, tree_source(tree) / "lens"):
        return [f"lens resolves to {lens_file}, not to this worktree's {tree_source(tree) / 'lens'}"]
    return []


def source_problems(tree: str | os.PathLike[str]) -> list[str]:
    problems = [
        f"{name} was imported before the guard ran; whatever it wrote at import time already happened"
        for name in ("lens", "egregore")
        if name in sys.modules
    ]
    spec = importlib.machinery.PathFinder.find_spec("lens", sys.path)
    problems += lens_file_problems(tree, spec.origin if spec is not None else None)
    return problems


def imported_lens_problems(tree: str | os.PathLike[str]) -> list[str]:
    module = sys.modules.get("lens")
    return [] if module is None else lens_file_problems(tree, getattr(module, "__file__", None))


# --- pytest's basetemp ------------------------------------------------------

BASETEMP_DIR = "p"


def basetemp_problems(config, env: os._Environ[str] | dict[str, str] | None = None) -> list[str]:
    """pytest deletes its basetemp before use: it must be the sandbox's own.

    Checks the effective option after every config, addopts, ``-o``, ``@file``
    and conftest has been applied, and the tmp_path factory that will do the
    deleting, before any fixture runs.
    """

    env = os.environ if env is None else env
    sandbox = env.get(SANDBOX_ENV, "")
    if not sandbox:
        return [f"{SANDBOX_ENV} is not set, so pytest's basetemp cannot be checked"]
    owned = os.path.realpath(Path(sandbox) / BASETEMP_DIR)
    problems: list[str] = []
    given = getattr(config.option, "basetemp", None)
    if not given or os.path.realpath(given) != owned:
        problems.append(f"pytest's basetemp is {given!r}, not the launcher's {owned}")
    factory = getattr(config, "_tmp_path_factory", None)
    if factory is not None:
        factory_given = getattr(factory, "_given_basetemp", None)
        if factory_given is None or os.path.realpath(factory_given) != owned:
            problems.append(f"tmp_path would be created under {factory_given}, not {owned}")
    return problems


def refuse_unowned_basetemp(config) -> None:
    found = basetemp_problems(config)
    if found:
        import pytest

        raise pytest.UsageError(
            "lens: refusing to run: pytest removes its basetemp before use, so only the launcher's "
            "private one may be used: " + "; ".join(found)
        )


# Hooks for when scripts/test-python loads this module as a plugin (-p), which
# happens before any conftest, so they hold even if a run's config or conftest
# discovery is redirected. The root conftest's own copy registers no hooks.
def pytest_configure(config):
    refuse_unowned_basetemp(config)


def pytest_sessionstart(session):
    refuse_unowned_basetemp(session.config)


def pytest_collection_finish(session):
    # After -m and every other deselection: exactly what would run.
    refuse_marked_loopback_tests(session)


# --- enforcement ------------------------------------------------------------


def problems(tree: str | os.PathLike[str], env: os._Environ[str] | dict[str, str] | None = None) -> list[str]:
    env = os.environ if env is None else env
    found = sandbox_problems(env) + network_problems(env) + source_problems(tree)
    if env.get(NETWORK_MODE_ENV) == "loopback":
        found += identity_problems(env)
    return found


def refusal_message(tree: str | os.PathLike[str], found: list[str]) -> str:
    launcher = Path(tree) / "scripts" / "test-python"
    reasons = "\n".join(f"  - {item}" for item in found)
    return (
        "lens: refusing to run Python tests outside the isolated test launcher.\n"
        "\n"
        "Importing Lens or Egregore writes to the real user data and log directories\n"
        "(Egregore truncates egregore-debug.log at import, the Lens runtime attaches\n"
        "lens.log), and some tests boot services that seed profiles and open\n"
        "databases there. Nothing inside pytest can redirect that in time, so the\n"
        "tests must start already isolated.\n"
        "\n"
        "Run them through the launcher, from any directory, with the usual pytest\n"
        "arguments:\n"
        "\n"
        f"    {launcher} [pytest arguments]\n"
        f"    e.g. {launcher} src-tauri/src-python/lens/runtime/tests -q\n"
        "\n"
        f"This run was refused because:\n{reasons}\n"
        "\n"
        "This guards against running the tests by accident; it is not a security\n"
        "sandbox against code running as your user.\n"
    )


def enforce(tree: str | os.PathLike[str]) -> None:
    """Pin this worktree's source, then exit with a clear message unless isolated."""

    pin_tree_source(tree)
    found = problems(tree)
    if found:
        sys.stderr.write(refusal_message(tree, found))
        sys.stderr.flush()
        raise SystemExit(REFUSED_EXIT)  # not wrapped as a conftest ImportError


def _check_catalog(argv: list[str]) -> int:
    try:
        path = Path(argv[0]) if argv else bundled_catalog()
    except LookupError as err:
        print(f"models catalog: {err}; refusing the remote catalog", file=sys.stderr)
        return CATALOG_REFUSED_EXIT
    found = catalog_problems(path)
    if found:
        print("; ".join(found) + "; refusing the remote catalog", file=sys.stderr)
        return CATALOG_REFUSED_EXIT
    print(path)
    return 0


if __name__ == "__main__":
    if sys.argv[1:2] != ["--check-catalog"]:
        print("usage: pytest_sandbox_guard.py --check-catalog [PATH]", file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit(_check_catalog(sys.argv[2:]))
