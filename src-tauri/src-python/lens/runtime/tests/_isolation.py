"""Run Lens runtime construction in a child process that cannot reach real roots.

Why a child process: importing ``lens.runtime.app`` configures storage and
logging at import time. It resolves the Lens data root from the environment
(``lens.appspace``), imports Egregore (whose package import truncates
``<state>/logs/egregore-debug.log``) and attaches a rotating file handler to
``<data>/logs/lens.log``. ``construct_services()`` then seeds profiles, opens
the plugin-interop SQLite store and more. A pytest fixture runs too late to
redirect any of that, so tests that need real service construction run it here,
in a fresh interpreter whose environment is built from scratch before the
first Lens or Egregore import:

* ``HOME`` is a temporary directory seeded with sentinel files at the real
  default locations, so every default-root fallback lands somewhere the parent
  can inspect, and any write to it is caught.
* Every Lens, XDG, Egregore and Nexus root variable, and the Egregore debug
  log, points under a temporary ``roots`` directory, separate from ``HOME``.
* The child runs in its own user and network namespace (``unshare``), reads
  Egregore's bundled models.dev snapshot, and points the catalog URL at a dead
  loopback port, so it cannot reach the network.
* ``PYTHON_DOTENV_DISABLED=1`` stops the repository ``.env`` being loaded.
* ``python -I -B`` ignores ``PYTHON*`` variables, user site and the script
  directory, and writes no bytecode.

Everything fails closed: if the namespace cannot be created, the catalog
snapshot cannot be found, or any root is not temporary, the runner refuses
before the child imports Lens or Egregore. It never falls back to an ordinary
launch or to the remote catalog.

This module is imported by the parent test process and is also the child's
entry script, so it must import only the standard library at module level.
"""

from __future__ import annotations

import contextlib
import importlib.abc
import importlib.machinery
import json
import logging
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator, Sequence
from urllib.parse import urlsplit

# lens/runtime/tests/_isolation.py -> tests, runtime, lens, src-python
SRC_ROOT = Path(__file__).resolve().parents[3]
CHILD_SCRIPT = Path(__file__).resolve()

# Every variable production reads to choose a data, state, config, cache, log
# or session root. Isolated children must set all of them under ``roots``.
ROOT_ENV_VARS = (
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
    "LENS_CONFIG_DIR",
    "NEXUS_HOME",
)

# Files placed in the child's HOME at the paths production uses when no
# override is set. In an isolated run none of them may change.
HOME_SENTINEL_FILES = {
    ".local/share/egregore-lens/egregore/state/logs/egregore-debug.log": (
        b"sentinel: the Lens egregore debug log must not be truncated\n"
    ),
    ".local/share/egregore-lens/logs/lens.log": b"sentinel: lens.log must not grow\n",
    ".local/share/egregore-lens/state.json": b'{"active_profile_id": "sentinel"}\n',
    ".local/share/egregore-lens/profiles/default/profile.json": b"{}\n",
    ".local/state/egregore/logs/egregore-debug.log": (
        b"sentinel: the plain egregore debug log must not be truncated\n"
    ),
    ".config/egregore-lens/nexus.json": b"{}\n",
}
HOME_SENTINEL_UI_CACHE = ".local/share/egregore-lens/cache/ui-cache.sqlite3"

SCENARIOS = ("dispatch", "mcp_turn_status")
MODES = ("isolated", "default-roots")
GUARD_EXIT_CODE = 3
DEAD_MODELS_URL = "http://127.0.0.1:9"
_LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost"}


class RealRootGuardError(RuntimeError):
    """Raised when Lens runtime code would run without full isolation."""


# ---------------------------------------------------------------------------
# Parent side: launching children and inspecting the sentinel HOME
# ---------------------------------------------------------------------------


@dataclass
class ChildRun:
    base: Path
    home: Path
    roots: Path
    returncode: int
    result: dict[str, Any] | None
    home_changes: list[str]
    stdout: str
    stderr: str

    def imported_modules(self) -> list[str]:
        """Modules the child imported; only filled when run with ``trace_imports``."""

        return [
            line.rsplit("|", 1)[1].strip()
            for line in self.stderr.splitlines()
            if line.startswith("import time:") and "|" in line
        ]


def is_under(path: str | os.PathLike[str], root: str | os.PathLike[str]) -> bool:
    return Path(os.path.realpath(path)).is_relative_to(Path(os.path.realpath(root)))


def bundled_models_snapshot() -> Path:
    """Egregore's bundled models.dev snapshot, located without importing Egregore.

    ``PathFinder`` searches ``sys.path`` directly, so neither Egregore nor the
    in-process guard's meta-path finder runs. Fails closed when it is missing.
    """

    spec = importlib.machinery.PathFinder.find_spec("egregore")
    if spec is None or not spec.origin:
        raise RealRootGuardError("cannot locate the egregore package to find its bundled models.dev snapshot")
    snapshot = Path(spec.origin).parent / "providers" / "catalog" / "models-snapshot.json"
    if not snapshot.is_file():
        raise RealRootGuardError(f"bundled models.dev snapshot not found at {snapshot}; refusing the remote catalog")
    return snapshot


def default_namespace_cmd() -> list[str]:
    unshare = shutil.which("unshare", path=os.defpath)
    if unshare is None:
        raise RealRootGuardError("'unshare' not found; refusing to run without a network namespace")
    return [unshare, "--user", "--net", "--map-current-user"]


def require_network_namespace(namespace_cmd: Sequence[str]) -> None:
    """Fail closed unless ``namespace_cmd`` can actually create the namespace."""

    try:
        proc = subprocess.run(
            [*namespace_cmd, "true"],
            env={"PATH": os.defpath},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=30,
        )
    except (OSError, subprocess.SubprocessError) as err:
        raise RealRootGuardError(
            f"network namespace setup {list(namespace_cmd)} could not run ({err}); "
            "refusing to run without network isolation"
        ) from err
    if proc.returncode != 0:
        raise RealRootGuardError(
            f"network namespace setup {list(namespace_cmd)} failed with exit {proc.returncode} "
            f"({proc.stderr.strip()!r}); refusing to run without network isolation"
        )


def seed_user_home(home: Path) -> None:
    for rel, content in HOME_SENTINEL_FILES.items():
        path = home / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    ui_cache = home / HOME_SENTINEL_UI_CACHE
    ui_cache.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(ui_cache)
    try:
        conn.execute("CREATE TABLE sentinel (note TEXT NOT NULL)")
        conn.execute("INSERT INTO sentinel VALUES ('the user ui-cache must not change')")
        conn.commit()
    finally:
        conn.close()


def snapshot_tree(root: Path) -> dict[str, tuple[str, int | None, int, int]]:
    """Map every entry under ``root`` to (kind, size, mtime_ns, inode)."""

    snapshot: dict[str, tuple[str, int | None, int, int]] = {}
    for dirpath, dirnames, filenames in os.walk(root):
        for name in dirnames + filenames:
            path = Path(dirpath, name)
            st = path.lstat()
            is_dir = stat.S_ISDIR(st.st_mode)
            snapshot[str(path.relative_to(root))] = (
                "dir" if is_dir else "file",
                None if is_dir else st.st_size,
                st.st_mtime_ns,
                st.st_ino,
            )
    return snapshot


def describe_changes(
    before: dict[str, tuple[str, int | None, int, int]],
    after: dict[str, tuple[str, int | None, int, int]],
) -> list[str]:
    changes = [f"added {rel} {after[rel]}" for rel in sorted(after.keys() - before.keys())]
    changes += [f"removed {rel} {before[rel]}" for rel in sorted(before.keys() - after.keys())]
    changes += [
        f"changed {rel} {before[rel]} -> {after[rel]}"
        for rel in sorted(before.keys() & after.keys())
        if before[rel] != after[rel]
    ]
    return changes


def child_env(base: Path, models_path: Path, *, mode: str = "isolated") -> dict[str, str]:
    """Build the child's whole environment; nothing is inherited from the parent."""

    if mode not in MODES:
        raise ValueError(f"unknown mode {mode!r}")
    env = {
        "HOME": str(base / "home"),
        "PATH": os.pathsep.join([str(Path(sys.executable).parent), os.defpath]),
        "TMPDIR": str(base / "tmp"),
        "LANG": "C.UTF-8",
        "PYTHON_DOTENV_DISABLED": "1",
        "EGREGORE_MODELS_PATH": str(models_path),
        "EGREGORE_MODELS_URL": DEAD_MODELS_URL,
    }
    if mode == "isolated":
        roots = base / "roots"
        lens = roots / "lens-data"
        env.update(
            {
                "LENS_DATA_HOME": str(lens),
                "EGREGORE_LENS_DATA_HOME": str(lens),
                "XDG_DATA_HOME": str(roots / "xdg" / "data"),
                "XDG_STATE_HOME": str(roots / "xdg" / "state"),
                "XDG_CONFIG_HOME": str(roots / "xdg" / "config"),
                "XDG_CACHE_HOME": str(roots / "xdg" / "cache"),
                "EGREGORE_CONFIG_HOME": str(lens / "egregore" / "config"),
                "EGREGORE_DATA_HOME": str(lens / "egregore" / "data"),
                "EGREGORE_STATE_HOME": str(lens / "egregore" / "state"),
                "EGREGORE_EVENTS_ROOT": str(lens / "egregore" / "events"),
                "EGREGORE_SESSIONS_ROOT": str(lens / "sessions"),
                "LENS_CONFIG_DIR": str(roots / "lens-config"),
                "NEXUS_HOME": str(roots / "nexus-home"),
                # Where production would put it anyway; explicit so it cannot drift.
                "EGREGORE_DEBUG_LOG": str(lens / "egregore" / "state" / "logs" / "egregore-debug.log"),
            }
        )
    return env


def run_isolated(
    scenario: str,
    base: Path,
    *,
    mode: str = "isolated",
    env_overrides: dict[str, str] | None = None,
    models_path: Path | None = None,
    namespace_cmd: Sequence[str] | None = None,
    trace_imports: bool = False,
    check: bool = True,
    timeout: float = 300.0,
) -> ChildRun:
    """Run ``scenario`` in a fresh, network-less interpreter rooted under ``base``.

    ``mode="isolated"`` is what tests use. ``mode="default-roots"`` sets no
    root overrides, so production falls back to its defaults under the
    sentinel ``HOME``; it exists only to prove the sentinel can see a leak.
    Raises :class:`RealRootGuardError` before launching anything when the
    namespace or the catalog snapshot is unavailable.
    """

    if scenario not in SCENARIOS:
        raise ValueError(f"unknown scenario {scenario!r}")
    models_path = Path(models_path) if models_path is not None else bundled_models_snapshot()
    if not models_path.is_file():
        raise RealRootGuardError(f"models catalog {models_path} is not a file; refusing the remote catalog")
    namespace_cmd = list(namespace_cmd) if namespace_cmd is not None else default_namespace_cmd()
    require_network_namespace(namespace_cmd)

    base = Path(base)
    home, roots = base / "home", base / "roots"
    for directory in (home, roots, base / "tmp", base / "cwd"):
        directory.mkdir(parents=True, exist_ok=True)
    seed_user_home(home)
    before = snapshot_tree(home)
    result_path = base / "child-result.json"
    result_path.unlink(missing_ok=True)
    env = child_env(base, models_path, mode=mode)
    env.update(env_overrides or {})
    python = [sys.executable, "-I", "-B", "-X", "utf8"] + (["-X", "importtime"] if trace_imports else [])
    proc = subprocess.run(
        [
            *namespace_cmd, *python, str(CHILD_SCRIPT),
            "--base", str(base), "--mode", mode, "--scenario", scenario,
            "--result", str(result_path),
            "--parent-netns", str(os.stat("/proc/self/ns/net").st_ino),
        ],
        env=env,
        cwd=base / "cwd",
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    run = ChildRun(
        base=base,
        home=home,
        roots=roots,
        returncode=proc.returncode,
        result=json.loads(result_path.read_text()) if result_path.is_file() else None,
        home_changes=describe_changes(before, snapshot_tree(home)),
        stdout=proc.stdout,
        stderr=proc.stderr,
    )
    if check and (proc.returncode != 0 or run.result is None):
        raise AssertionError(
            f"isolated child {scenario!r} failed (exit {proc.returncode})\n"
            f"--- stderr (tail) ---\n{proc.stderr[-6000:]}\n"
            f"--- stdout (tail) ---\n{proc.stdout[-2000:]}"
        )
    return run


# ---------------------------------------------------------------------------
# Parent side: refuse in-process runtime use unless this process is isolated
# ---------------------------------------------------------------------------


def _temp_root() -> Path:
    return Path(os.path.realpath(tempfile.gettempdir()))


def parent_isolation_problems() -> dict[str, str]:
    """Why this (parent) process may not import the runtime host or Egregore.

    Reads what is already resolved without importing Lens or Egregore: an
    import of ``lens.appspace`` would freeze its roots for later tests. Empty
    means the process was started fully isolated (temporary HOME and roots,
    dotenv disabled, catalog pinned), so in-process use is allowed.
    """

    temp = _temp_root()
    roots: dict[str, str] = {"HOME": str(Path.home())}
    for name in ROOT_ENV_VARS:
        if os.environ.get(name):
            roots[name] = os.environ[name]
    debug_log = os.environ.get("EGREGORE_DEBUG_LOG", "")
    if os.sep in debug_log:
        roots["EGREGORE_DEBUG_LOG"] = debug_log
    lens_appspace = sys.modules.get("lens.appspace")
    if lens_appspace is not None:
        for attr in ("LENS_DATA_HOME", "LOGS_ROOT", "CACHE_ROOT", "LENS_EGREGORE_ROOT"):
            roots[f"lens.appspace.{attr}"] = str(getattr(lens_appspace, attr))
    egregore_appspace = sys.modules.get("egregore.core.appspace")
    current = getattr(egregore_appspace, "_current", None)
    if current is not None:
        for attr in ("config_root", "data_root", "state_root", "sessions_root", "event_root"):
            roots[f"egregore appspace {attr}"] = str(getattr(current, attr))
    problems = {label: f"{path} is not under {temp}" for label, path in roots.items() if not is_under(path, temp)}
    if os.environ.get("PYTHON_DOTENV_DISABLED") != "1":
        problems["PYTHON_DOTENV_DISABLED"] = "not 1, so importing Egregore loads the repository .env"
    models = os.environ.get("EGREGORE_MODELS_PATH", "")
    if not models or not os.path.isfile(models):
        problems["EGREGORE_MODELS_PATH"] = f"{models!r} is not a file, so Egregore may fetch models.dev"
    return problems


class InProcessRuntimeImportGuard(importlib.abc.MetaPathFinder):
    """Meta-path finder that refuses to import the runtime host or Egregore."""

    BLOCKED = ("lens.runtime.app", "egregore")

    def __init__(self, message: str) -> None:
        self.message = message

    def find_spec(self, fullname: str, path: Any = None, target: Any = None) -> None:
        if fullname in self.BLOCKED:
            raise RealRootGuardError(f"refusing to import {fullname!r} in-process: {self.message}")
        return None


@contextlib.contextmanager
def in_process_runtime_guard(where: str) -> Iterator[None]:
    """While active, in-process runtime use fails fast unless fully isolated.

    Blocks imports of ``lens.runtime.app`` and ``egregore`` (both write logs
    at import) and, when the host module was already imported by an earlier
    test, replaces ``construct_services``/``build_commands`` with a refusal.
    A no-op only when :func:`parent_isolation_problems` finds nothing.
    """

    problems = parent_isolation_problems()
    if not problems:
        yield
        return
    message = (
        f"{where}: this process is not isolated {problems}. Run Lens runtime "
        "construction through lens.runtime.tests._isolation.run_isolated(), or "
        "start pytest with HOME and every Lens/XDG/Egregore root under a "
        "temporary directory, PYTHON_DOTENV_DISABLED=1 and EGREGORE_MODELS_PATH "
        "set to the bundled catalog snapshot."
    )

    def _refuse(*_args: Any, **_kwargs: Any) -> Any:
        raise RealRootGuardError(f"refusing in-process service construction: {message}")

    finder = InProcessRuntimeImportGuard(message)
    app = sys.modules.get("lens.runtime.app")
    saved = {name: getattr(app, name) for name in ("construct_services", "build_commands")} if app else {}
    sys.meta_path.insert(0, finder)
    for name in saved:
        setattr(app, name, _refuse)
    try:
        yield
    finally:
        with contextlib.suppress(ValueError):
            sys.meta_path.remove(finder)
        for name, value in saved.items():
            setattr(app, name, value)


# ---------------------------------------------------------------------------
# Child side
# ---------------------------------------------------------------------------


def _child_guard_environment(base: Path, mode: str, parent_netns: int) -> None:
    """Refuse to continue unless fully isolated. Runs before any Lens import."""

    problems: list[str] = []
    try:
        if os.stat("/proc/self/ns/net").st_ino == parent_netns:
            problems.append("not in its own network namespace")
    except OSError as err:
        problems.append(f"cannot verify the network namespace ({err})")
    models = os.environ.get("EGREGORE_MODELS_PATH", "")
    if not models or not os.path.isfile(models):
        problems.append(f"EGREGORE_MODELS_PATH={models!r} is not a file")
    if urlsplit(os.environ.get("EGREGORE_MODELS_URL", "")).hostname not in _LOOPBACK_HOSTS:
        problems.append(f"EGREGORE_MODELS_URL={os.environ.get('EGREGORE_MODELS_URL')!r} is not loopback")
    home = os.environ.get("HOME", "")
    if not home or not is_under(home, base / "home"):
        problems.append(f"HOME={home!r} is not the temporary home under {base}")
    if os.environ.get("PYTHON_DOTENV_DISABLED") != "1":
        problems.append("PYTHON_DOTENV_DISABLED is not 1")
    for name in ROOT_ENV_VARS + ("EGREGORE_DEBUG_LOG",):
        value = os.environ.get(name)
        if mode == "isolated" and (not value or not is_under(value, base / "roots")):
            problems.append(f"{name}={value!r} is not under {base / 'roots'}")
        if mode == "default-roots" and value:
            problems.append(f"{name} must be unset in default-roots mode, got {value!r}")
    for name, value in os.environ.items():
        if name == "EGREGORE_MODELS_PATH":
            continue  # a read-only input inside the egregore package
        if name.startswith(("LENS_", "EGREGORE_", "XDG_", "NEXUS_")) and os.path.isabs(value):
            if not is_under(value, base):
                problems.append(f"{name}={value!r} points outside {base}")
    for module in ("lens", "egregore"):
        if module in sys.modules:
            problems.append(f"{module} was imported before the guard ran")
    if problems:
        raise RealRootGuardError("isolated child refused to start: " + "; ".join(problems))


def _file_handler_paths() -> list[str]:
    loggers = [logging.getLogger()] + [
        logger for logger in logging.Logger.manager.loggerDict.values()
        if isinstance(logger, logging.Logger)
    ]
    paths = {
        str(handler.baseFilename)
        for logger in loggers
        for handler in logger.handlers
        if getattr(handler, "baseFilename", None)
    }
    return sorted(paths)


def _require_roots(label: str, paths: dict[str, str], allowed: Path) -> None:
    outside = {name: path for name, path in paths.items() if not is_under(path, allowed)}
    if outside:
        raise RealRootGuardError(f"{label}: roots outside {allowed}: {outside}")


def _wire(resolve: Any, name: str) -> dict[str, str]:
    try:
        return {"ok": resolve(name)}
    except Exception as err:  # reported to the parent, which asserts on it
        return {"error": type(err).__name__}


def _scenario_dispatch() -> dict[str, Any]:
    import asyncio

    from lens.runtime.app import construct_services
    from lens.runtime.command import dispatch, resolve_wire

    construct_services()
    names = (
        "sessions.new_session", "new_session", "list_scaffolds", "get_profile",
        "logs.search", "definitely_not_a_command",
    )
    listed = asyncio.run(dispatch("list_scaffolds", {}, object()))
    return {
        "resolve_wire": {name: _wire(resolve_wire, name) for name in names},
        "list_scaffolds": {
            "type": type(listed).__name__,
            "has_scaffolds": hasattr(listed, "scaffolds"),
        },
    }


def _scenario_mcp_turn_status() -> dict[str, Any]:
    import asyncio

    # Same order as the test it replaces: Egregore first, then the services.
    from egregore import appspace
    from lens.mcp import server as mcp_server

    async def run() -> dict[str, Any]:
        mcp_server._ensure_services()
        previous = appspace.current.store.get("current_session_id")
        appspace.current.store["current_session_id"] = "s-mcp"
        try:
            return await mcp_server.run_tool("lens_turn_status", {})
        finally:
            if previous is None:
                appspace.current.store.pop("current_session_id", None)
            else:
                appspace.current.store["current_session_id"] = previous

    return {"run_tool": asyncio.run(run())}


def _child_main(argv: list[str]) -> int:
    import argparse

    parser = argparse.ArgumentParser(description="isolated Lens runtime child")
    parser.add_argument("--base", required=True, type=Path)
    parser.add_argument("--mode", required=True, choices=MODES)
    parser.add_argument("--scenario", required=True, choices=SCENARIOS)
    parser.add_argument("--result", required=True, type=Path)
    parser.add_argument("--parent-netns", required=True, type=int)
    args = parser.parse_args(argv)
    base = args.base.resolve()
    allowed = base / ("roots" if args.mode == "isolated" else "home")
    try:
        _child_guard_environment(base, args.mode, args.parent_netns)
        sys.path.insert(0, str(SRC_ROOT))

        import lens  # first Lens import, only after the guard

        if not is_under(lens.__file__, SRC_ROOT):
            raise RealRootGuardError(f"lens imported from {lens.__file__}, not {SRC_ROOT}")
        import lens.appspace as lens_appspace  # resolves roots; no disk access

        lens_roots = {
            attr: str(getattr(lens_appspace, attr))
            for attr in ("LENS_DATA_HOME", "LOGS_ROOT", "CACHE_ROOT", "LENS_EGREGORE_ROOT", "SESSIONS_ROOT")
        }
        _require_roots("lens.appspace before any runtime import", lens_roots, allowed)

        # The scenario makes the first runtime/Egregore import itself, in the
        # order the test it replaces used. Importing Egregore is what writes
        # the debug log, so its roots can only be read back afterwards.
        scenario = {"dispatch": _scenario_dispatch, "mcp_turn_status": _scenario_mcp_turn_status}
        outcome = scenario[args.scenario]()

        from egregore import appspace as egregore_appspace

        current = egregore_appspace.current
        egregore_roots = {
            attr: str(getattr(current, attr))
            for attr in ("config_root", "data_root", "state_root", "sessions_root", "event_root", "logs_root")
        }
        _require_roots("egregore appspace", egregore_roots, allowed)
        handlers = _file_handler_paths()
        _require_roots("log file handlers", {path: path for path in handlers}, allowed)
    except RealRootGuardError as err:
        print(f"[isolated-child] GUARD: {err}", file=sys.stderr)
        return GUARD_EXIT_CODE
    args.result.write_text(
        json.dumps(
            {
                "mode": args.mode,
                "lens_file": lens.__file__,
                "lens_roots": lens_roots,
                "egregore_roots": egregore_roots,
                "log_file_handlers": handlers,
                "scenario": outcome,
            },
            default=repr,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(_child_main(sys.argv[1:]))
