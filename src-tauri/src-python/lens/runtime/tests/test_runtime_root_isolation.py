"""Sentinel: runtime construction must never touch the user's real roots.

Each isolated child gets a temporary HOME seeded with files at the paths
production uses by default (the Lens and plain Egregore debug logs, lens.log,
ui-cache.sqlite3, state.json, a legacy profile, the Nexus config). HOME is the
mechanism production uses to find those roots when nothing overrides them, so
that HOME stands in for the real one. These tests prove that:

* an isolated run leaves it byte-for-byte alone and does its writes under the
  temporary roots instead;
* the sentinel can see a leak: with no overrides (the old in-process setup),
  production truncates the seeded debug log and appends to lens.log;
* the runner fails closed, before importing Lens or Egregore, when a root,
  the network namespace or the catalog snapshot is not what it must be;
* the in-process tripwire is armed whenever this process is not isolated.
"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

import pytest

from lens.runtime.tests._isolation import (
    GUARD_EXIT_CODE,
    HOME_SENTINEL_FILES,
    InProcessRuntimeImportGuard,
    RealRootGuardError,
    is_under,
    parent_isolation_problems,
    run_isolated,
)

LENS_DEBUG_LOG = ".local/share/egregore-lens/egregore/state/logs/egregore-debug.log"
LENS_LOG = ".local/share/egregore-lens/logs/lens.log"


def _assert_nothing_imported(run):
    imported = run.imported_modules()
    assert imported, "the child ran without -X importtime; cannot prove what it imported"
    leaked = [m for m in imported if m.split(".")[0] in ("lens", "egregore")]
    assert leaked == []


def test_isolated_construction_leaves_the_default_roots_untouched(tmp_path):
    run = run_isolated("dispatch", tmp_path)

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
    run = run_isolated("dispatch", tmp_path, mode="default-roots")

    assert run.home_changes
    debug_log = (run.home / LENS_DEBUG_LOG).read_bytes()
    assert HOME_SENTINEL_FILES[LENS_DEBUG_LOG] not in debug_log  # truncated on import
    lens_log = (run.home / LENS_LOG).read_bytes()
    assert lens_log.startswith(HOME_SENTINEL_FILES[LENS_LOG])
    assert len(lens_log) > len(HOME_SENTINEL_FILES[LENS_LOG])  # appended to


@pytest.mark.parametrize(
    "variable",
    ["HOME", "LENS_DATA_HOME", "EGREGORE_STATE_HOME", "EGREGORE_DEBUG_LOG", "XDG_CACHE_HOME"],
)
def test_child_refuses_a_root_outside_its_temp_dir(tmp_path, variable):
    outside = tmp_path / "not-a-child-root"
    outside.mkdir()
    run = run_isolated(
        "dispatch",
        tmp_path / "child",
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
        tmp_path,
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
    run = run_isolated("dispatch", tmp_path, namespace_cmd=["env"], trace_imports=True, check=False)

    assert run.returncode == GUARD_EXIT_CODE
    assert "network namespace" in run.stderr
    _assert_nothing_imported(run)
    assert list(run.roots.iterdir()) == []
    assert run.home_changes == []


def test_runner_refuses_when_the_network_namespace_cannot_be_created(tmp_path):
    with pytest.raises(RealRootGuardError, match="network namespace setup"):
        run_isolated("dispatch", tmp_path, namespace_cmd=["false"])
    assert list(tmp_path.iterdir()) == []  # nothing was seeded or launched


def test_runner_refuses_a_missing_catalog_snapshot(tmp_path):
    with pytest.raises(RealRootGuardError, match="models catalog"):
        run_isolated("dispatch", tmp_path, models_path=tmp_path / "missing-models.json")
    assert list(tmp_path.iterdir()) == []


def test_in_process_guard_refuses_the_runtime_host_and_egregore():
    guard = InProcessRuntimeImportGuard("test")
    for name in ("lens.runtime.app", "egregore"):
        with pytest.raises(RealRootGuardError):
            guard.find_spec(name)
    assert guard.find_spec("lens.runtime.command") is None
    assert guard.find_spec("egregore_codex") is None


def test_parent_check_treats_a_non_temporary_home_as_real(monkeypatch):
    monkeypatch.setenv("HOME", tempfile.gettempdir())
    assert "HOME" not in parent_isolation_problems()
    monkeypatch.setenv("HOME", "/var/empty/not-a-temporary-home")  # only resolved, never touched
    assert "HOME" in parent_isolation_problems()


def test_in_process_tripwire_is_armed_unless_this_process_is_isolated():
    armed = any(isinstance(finder, InProcessRuntimeImportGuard) for finder in sys.meta_path)
    assert armed == bool(parent_isolation_problems())
