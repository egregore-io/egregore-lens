"""Sentinel: runtime construction must never touch the user's real roots.

Each isolated child gets a temporary HOME seeded with files at the paths
production uses by default (the Lens and plain Egregore debug logs, lens.log,
ui-cache.sqlite3, state.json, a legacy profile, the Nexus config). HOME is the
mechanism production uses to find those roots when nothing overrides them, so
that HOME stands in for the real one. These tests prove that:

* an isolated run leaves it byte-for-byte alone and does its writes under the
  temporary roots instead;
* the sentinel can see a leak: with no overrides (the old in-process setup),
  production preserves the seeded debug log and appends to lens.log;
* the runner owns its sandbox: a reused, pre-existing or symlinked base, home
  or roots is refused before anything is written or launched;
* the runner fails closed, before importing Lens or Egregore, when a root,
  the network namespace or the catalog snapshot is not what it must be;
* the in-process tripwire is always armed in this directory, whatever this
  process's environment looks like.

Victims in these tests are fake directories under the pytest temp dir.
"""

from __future__ import annotations

import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

from lens.runtime.tests._isolation import (
    GUARD_EXIT_CODE,
    HOME_SENTINEL_FILES,
    HOME_SENTINEL_UI_CACHE,
    ROOT_ENV_VARS,
    InProcessRuntimeImportGuard,
    RealRootGuardError,
    bundled_models_snapshot,
    in_process_runtime_guard,
    is_under,
    run_isolated,
    snapshot_tree,
)

LENS_DEBUG_LOG = ".local/share/egregore-lens/egregore/state/logs/egregore-debug.log"
LENS_LOG = ".local/share/egregore-lens/logs/lens.log"


def _assert_nothing_imported(run):
    imported = run.imported_modules()
    assert imported, "the child ran without -X importtime; cannot prove what it imported"
    leaked = [m for m in imported if m.split(".")[0] in ("lens", "egregore")]
    assert leaked == []


def test_isolated_construction_leaves_the_default_roots_untouched(tmp_path):
    run = run_isolated("dispatch", tmp_path / "run")

    assert run.home_changes == []
    lens_data = run.roots / "lens-data"
    # The run did what a real boot does, only under the temporary roots.
    for rel in (
        "egregore/state/logs/egregore-debug.log",
        "logs/lens.log",
        "plugin-interop/authority.sqlite3",
        "state.json",
    ):
        assert (lens_data / rel).is_file(), rel
    handlers = run.result["log_file_handlers"]
    assert {Path(path).name for path in handlers} >= {"egregore-debug.log", "lens.log"}
    assert all(is_under(path, run.roots) for path in handlers)
    for roots in (run.result["lens_roots"], run.result["egregore_roots"]):
        assert all(is_under(path, run.roots) for path in roots.values()), roots


def test_sentinel_sees_a_run_on_the_default_roots(tmp_path):
    # Control: no root overrides, so production falls back to HOME exactly as
    # the old in-process test did with the real HOME. If this stops changing
    # the sentinel, the sentinel layout no longer matches production.
    run = run_isolated("dispatch", tmp_path / "run", mode="default-roots")

    assert run.home_changes
    debug_log = (run.home / LENS_DEBUG_LOG).read_bytes()
    assert debug_log.startswith(HOME_SENTINEL_FILES[LENS_DEBUG_LOG])  # rotating handler appends
    lens_log = (run.home / LENS_LOG).read_bytes()
    assert lens_log.startswith(HOME_SENTINEL_FILES[LENS_LOG])
    assert len(lens_log) > len(HOME_SENTINEL_FILES[LENS_LOG])  # appended to


# --- the runner owns its sandbox ------------------------------------------


def _plant_victim(root: Path) -> Path:
    """A fake live HOME/roots tree holding content where a run would write."""

    for rel in (*HOME_SENTINEL_FILES, HOME_SENTINEL_UI_CACHE, "lens-data/logs/lens.log", "state.json"):
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"victim: must not change\n")
    return root


def _victim_state(root: Path):
    entries = snapshot_tree(root)
    contents = {rel: (root / rel).read_bytes() for rel, entry in entries.items() if entry[0] == "file"}
    return entries, contents


@pytest.fixture
def launches(monkeypatch):
    """Record every subprocess the runner starts, and start none."""

    calls: list[list[str]] = []

    def fake_run(argv, *args, **kwargs):
        calls.append(list(argv))
        return subprocess.CompletedProcess(argv, 0, "", "")

    monkeypatch.setattr(subprocess, "run", fake_run)
    return calls


def _unsafe_base(case: str, tmp_path: Path, victim: Path) -> Path:
    base = tmp_path / "run"
    if case == "symlinked-base":
        base.symlink_to(victim, target_is_directory=True)
    elif case == "symlinked-home":
        base.mkdir()
        (base / "home").symlink_to(victim, target_is_directory=True)
    elif case == "symlinked-roots":
        base.mkdir()
        (base / "roots").symlink_to(victim, target_is_directory=True)
    elif case == "symlinked-parent":
        link = tmp_path / "parent-link"
        link.symlink_to(victim, target_is_directory=True)
        base = link / "run"
    elif case == "dangling-symlink-base":
        base.symlink_to(victim / "not-yet-there", target_is_directory=True)
    elif case == "reused-base":
        base.mkdir()
    else:
        raise AssertionError(case)
    return base


@pytest.mark.parametrize(
    "case",
    [
        "symlinked-base",
        "symlinked-home",
        "symlinked-roots",
        "symlinked-parent",
        "dangling-symlink-base",
        "reused-base",
    ],
)
def test_runner_refuses_an_unsafe_sandbox_without_touching_it(tmp_path, launches, case):
    victim = _plant_victim(tmp_path / "victim")
    base = _unsafe_base(case, tmp_path, victim)
    before = _victim_state(victim)

    refusal = None
    try:
        run_isolated("dispatch", base, check=False)
    except RealRootGuardError as err:
        refusal = err

    assert _victim_state(victim) == before  # content and stat, nothing added or removed
    assert launches == []  # not even the namespace probe ran
    assert refusal is not None


# --- fail closed before Lens or Egregore is imported -----------------------


@pytest.mark.parametrize(
    "variable",
    ["HOME", "LENS_DATA_HOME", "EGREGORE_STATE_HOME", "EGREGORE_DEBUG_LOG", "XDG_CACHE_HOME"],
)
def test_child_refuses_a_root_outside_its_temp_dir(tmp_path, variable):
    outside = tmp_path / "not-a-child-root"
    outside.mkdir()
    run = run_isolated(
        "dispatch",
        tmp_path / "run",
        env_overrides={variable: str(outside)},
        trace_imports=True,
        check=False,
    )

    assert run.returncode == GUARD_EXIT_CODE
    assert "refused to start" in run.stderr and variable in run.stderr
    assert run.result is None
    _assert_nothing_imported(run)
    assert list(outside.iterdir()) == []
    assert list(run.roots.iterdir()) == []
    assert run.home_changes == []


def test_child_refuses_a_missing_catalog_snapshot(tmp_path):
    run = run_isolated(
        "dispatch",
        tmp_path / "run",
        env_overrides={"EGREGORE_MODELS_PATH": str(tmp_path / "missing-models.json")},
        trace_imports=True,
        check=False,
    )

    assert run.returncode == GUARD_EXIT_CODE
    assert "EGREGORE_MODELS_PATH" in run.stderr
    _assert_nothing_imported(run)
    assert list(run.roots.iterdir()) == []
    assert run.home_changes == []


def test_child_refuses_to_run_outside_a_network_namespace(tmp_path):
    # A wrapper that runs the child but creates no namespace, as a silent
    # fallback would: the child itself must notice and refuse.
    run = run_isolated("dispatch", tmp_path / "run", namespace_cmd=["env"], trace_imports=True, check=False)

    assert run.returncode == GUARD_EXIT_CODE
    assert "network namespace" in run.stderr
    _assert_nothing_imported(run)
    assert list(run.roots.iterdir()) == []
    assert run.home_changes == []


def test_runner_refuses_when_the_network_namespace_cannot_be_created(tmp_path):
    base = tmp_path / "run"
    # Reach the namespace probe even on workers without a bundled catalog.
    catalog = tmp_path / "models.json"
    catalog.write_text('{"local":{"models":{"demo":{}}}}')
    with pytest.raises(RealRootGuardError, match="network namespace setup"):
        run_isolated("dispatch", base, namespace_cmd=["false"], models_path=catalog)
    assert not base.exists() and not base.is_symlink()  # nothing was created or launched


def test_runner_refuses_a_missing_catalog_snapshot(tmp_path):
    base = tmp_path / "run"
    with pytest.raises(RealRootGuardError, match="models catalog"):
        run_isolated("dispatch", base, models_path=tmp_path / "missing-models.json")
    assert not base.exists() and not base.is_symlink()


# --- the in-process tripwire -----------------------------------------------


def _guards() -> list[InProcessRuntimeImportGuard]:
    return [finder for finder in sys.meta_path if isinstance(finder, InProcessRuntimeImportGuard)]


def test_in_process_guard_refuses_the_runtime_host_and_egregore():
    guard = InProcessRuntimeImportGuard("test")
    for name in ("lens.runtime.app", "egregore"):
        with pytest.raises(RealRootGuardError):
            guard.find_spec(name)
    assert guard.find_spec("lens.runtime.command") is None
    assert guard.find_spec("egregore_codex") is None


def test_in_process_tripwire_is_always_armed_here():
    assert _guards()


@pytest.mark.parametrize("catalog", ["not-json", "truncated-json", "bundled-snapshot"])
def test_no_environment_disarms_the_in_process_tripwire(monkeypatch, tmp_path, catalog):
    # Everything a parent could set to look isolated: temporary HOME, no root
    # overrides, dotenv off, some catalog file. None of it is network
    # isolation, and none of it may switch the guard off.
    for name in (*ROOT_ENV_VARS, "EGREGORE_DEBUG_LOG"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HOME", tempfile.gettempdir())
    monkeypatch.setenv("PYTHON_DOTENV_DISABLED", "1")
    if catalog == "bundled-snapshot":
        models = bundled_models_snapshot()
    else:
        models = tmp_path / "models.json"
        models.write_text("README: not a catalog\n" if catalog == "not-json" else '{"openai": {"models": {')
    monkeypatch.setenv("EGREGORE_MODELS_PATH", str(models))

    outer = _guards()
    with in_process_runtime_guard("disarm attempt"):
        inner = [guard for guard in _guards() if guard not in outer]
        assert len(inner) == 1
        for name in ("lens.runtime.app", "egregore"):
            with pytest.raises(RealRootGuardError):
                inner[0].find_spec(name)
    assert _guards() == outer
