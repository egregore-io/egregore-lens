from __future__ import annotations

import logging
import sys
import types

from lens.domains.scaffolds import registry
from lens.domains.scaffolds.registry import _instantiate_scaffolds


def test_shell_tool_management_config_reaches_shell_constructor():
    scaffolds = _instantiate_scaffolds(
        ["shell"],
        configs={"shell": {"tool_management": "managed"}},
        session_id="test-session",
    )

    assert len(scaffolds) == 1
    assert getattr(scaffolds[0], "_tool_management") == "managed"


def test_shell_backend_fallback_logs_warning_not_error(monkeypatch, caplog):
    class FailingTauriShellBackend:
        def __init__(self):
            raise RuntimeError("not running inside the desktop shell")

    monkeypatch.setitem(
        sys.modules,
        "lens.domains.scaffolds.tauri_shell_backend",
        types.SimpleNamespace(TauriShellBackend=FailingTauriShellBackend),
    )
    caplog.set_level(logging.INFO, logger=registry.__name__)

    shell = registry._make_shell()

    assert shell is not None
    shell_records = [
        record
        for record in caplog.records
        if record.name == registry.__name__ and "[shell]" in record.getMessage()
    ]
    assert not [record for record in shell_records if record.levelno >= logging.ERROR]
    assert any(
        record.levelno == logging.WARNING
        and "falling back to SubprocessBackend" in record.getMessage()
        for record in shell_records
    )
