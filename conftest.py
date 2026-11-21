"""Refuse ordinary pytest runs: the Lens Python tests run through scripts/test-python.

Importing Lens or Egregore writes to the user's real data and log directories
at import time, so the tests must start inside an environment that the
launcher isolated before Python started. This outermost conftest (the root
pyproject.toml makes this directory pytest's rootdir for every invocation in
the repository) loads the stdlib-only guard by file path from this checkout
and refuses, before any other conftest or test module is imported, unless the
process really is isolated. It also pins this worktree's src-tauri/src-python
ahead of editable installs and checks the imported ``lens`` came from it.

It runs after pytest and any installed pytest plugins have started, so it
cannot protect against them: only the launcher can, because it isolates the
process first. It guards against accidents, not against code running as the
same user.
"""

import importlib.util
from pathlib import Path

_TREE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location(
    "_lens_pytest_sandbox_guard", _TREE / "scripts" / "pytest_sandbox_guard.py"
)
_guard = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_guard)
_guard.enforce(_TREE)


def _refuse_foreign_lens():
    found = _guard.imported_lens_problems(_TREE)
    if found:
        import pytest

        pytest.exit(_guard.refusal_message(_TREE, found), returncode=_guard.REFUSED_EXIT)


def pytest_sessionstart(session):
    _refuse_foreign_lens()
    _guard.refuse_unowned_basetemp(session.config)  # before any fixture deletes it


def pytest_collection_finish(session):
    _refuse_foreign_lens()
