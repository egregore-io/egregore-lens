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
_IPV6_LOOPBACK = "0" * 31 + "1"


def network_problems_from(
    *,
    netns_inode: int,
    outer_inode: int | None,
    dev: str,
    route: str,
    ipv6_route: str,
    mode: str = "none",
    lo_up: bool | None = None,
) -> list[str]:
    """Judge a network namespace from what /proc says about it.

    ``mode="none"`` (the default run): no interface but lo and no usable
    route at all. ``mode="loopback"``: lo must be up, still no other
    interface, no usable IPv4 route in the main table (the kernel's own
    127.0.0.0/8 routes live in the local table) and no usable IPv6 route but
    ::1 on lo.
    """

    problems: list[str] = []
    if mode not in NETWORK_MODES:
        return [f"{NETWORK_MODE_ENV}={mode!r} is not a known network mode"]
    if outer_inode is None:
        problems.append(f"{OUTER_NETNS_ENV} is not set, so the namespace cannot be compared with its caller's")
    elif netns_inode == outer_inode:
        problems.append("the tests run in the same network namespace as their caller")
    interfaces = [line.split(":", 1)[0].strip() for line in dev.splitlines()[2:] if ":" in line]
    extra = [name for name in interfaces if name != "lo"]
    if extra:
        problems.append(f"network interfaces present besides lo: {extra}")
    if mode == "loopback" and lo_up is not True:
        problems.append("lo is down (or unreadable), so loopback mode has no loopback")
    # A fresh namespace still lists the kernel's built-in IPv6 reject routes on
    # lo (RTF_REJECT); they cannot carry traffic. Anything unparseable counts.
    ipv4 = [line for line in route.splitlines()[1:] if line.strip() and _usable(line.split(), flags_at=3)]
    if ipv4:
        problems.append(f"{len(ipv4)} usable IPv4 route(s) present")
    ipv6 = [line for line in ipv6_route.splitlines() if line.strip() and _usable(line.split(), flags_at=8)]
    if mode == "loopback":
        ipv6 = [line for line in ipv6 if not _ipv6_loopback_route(line.split())]
        if ipv6:
            problems.append(f"{len(ipv6)} usable IPv6 route(s) besides ::1 on lo present")
    elif ipv6:
        problems.append(f"{len(ipv6)} usable IPv6 route(s) present")
    return problems


def _ipv6_loopback_route(fields: list[str]) -> bool:
    return len(fields) >= 10 and fields[0] == _IPV6_LOOPBACK and fields[1] == "80" and fields[9] == "lo"


def _lo_is_up() -> bool | None:
    """lo's IFF_UP flag in this namespace (SIOCGIFFLAGS); None if unreadable."""

    import fcntl
    import socket
    import struct

    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            ifreq = fcntl.ioctl(sock.fileno(), 0x8913, struct.pack("16sh22x", b"lo", 0))
    except OSError:
        return None
    return bool(struct.unpack("16sh22x", ifreq)[1] & 0x1)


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


_RTF_REJECT = 0x0200


def _usable(fields: list[str], *, flags_at: int) -> bool:
    try:
        return not int(fields[flags_at], 16) & _RTF_REJECT
    except (IndexError, ValueError):
        return True


def network_problems(env: os._Environ[str] | dict[str, str]) -> list[str]:
    """Measure this process's network namespace against its mode.

    The mode comes from the launcher, but nothing here trusts it: each mode
    is checked against what /proc and the kernel report.
    """

    try:
        netns_inode = os.stat("/proc/self/ns/net").st_ino
        dev = Path("/proc/self/net/dev").read_text()
        route = Path("/proc/self/net/route").read_text()
    except OSError as err:
        return [f"cannot inspect the network namespace ({err}); network isolation is unverifiable"]
    try:
        ipv6_route = Path("/proc/self/net/ipv6_route").read_text()
    except FileNotFoundError:
        ipv6_route = ""  # IPv6 disabled in this namespace
    outer = env.get(OUTER_NETNS_ENV, "")
    mode = env.get(NETWORK_MODE_ENV, "none")
    return network_problems_from(
        netns_inode=netns_inode,
        outer_inode=int(outer) if outer.isdigit() else None,
        dev=dev,
        route=route,
        ipv6_route=ipv6_route,
        mode=mode,
        lo_up=_lo_is_up() if mode == "loopback" else None,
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
