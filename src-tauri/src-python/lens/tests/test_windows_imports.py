"""Exercise a cold desktop import without the Unix APIs missing on Windows."""

import builtins
import importlib
import os
from pathlib import Path
import signal
import subprocess
import sys
import traceback
from types import ModuleType


def _probe():
    root = Path(__file__).resolve().parents[4]
    packages = [root / "src-tauri/src-python/lens"]
    packages.extend(sorted(init.parent for init in (root / "plugins").glob("*/*/__init__.py")))
    assert {"lens", "lens_nexus", "lens_nexus_plugin"} <= {p.name for p in packages}
    sys.path[:0] = sorted({str(p.parent) for p in packages})
    # platformdirs selects a Unix backend from the actual interpreter.
    # Let that dependency finish loading before removing the host's UID.
    import platformdirs  # noqa: F401

    # Force missing imports even if a dependency already loaded the module.
    for name in ("fcntl", "termios", "resource", "pwd", "grp", "pty"):
        sys.modules[name] = None
    for name in ("getuid", "geteuid", "getgid", "getegid", "fchmod", "killpg", "getpgrp", "nice", "openpty"):
        if hasattr(os, name):
            delattr(os, name)
    if hasattr(signal, "SIGKILL"):
        del signal.SIGKILL
    # Only Lens sees the Windows platform flags. The Linux interpreter and
    # dependencies such as pathlib must continue to use their native backend.
    packages_by_name = {p.name for p in packages}
    facades = {}
    for module, key, value in ((os, "name", "nt"), (sys, "platform", "win32")):
        facade = ModuleType(module.__name__)
        vars(facade).update(vars(module))
        setattr(facade, key, value)
        facades[module.__name__] = facade
    for name in ("O_DIRECTORY", "O_NOFOLLOW", "O_NONBLOCK", "O_CLOEXEC", "getgroups", "fchown", "fork", "setsid"):
        vars(facades["os"]).pop(name, None)
    original_import = builtins.__import__

    def windows_import(name, globals=None, locals=None, fromlist=(), level=0):
        owner = (globals or {}).get("__name__", "").partition(".")[0]
        if not level and name in facades and owner in packages_by_name:
            return facades[name]
        return original_import(name, globals, locals, fromlist, level)

    builtins.__import__ = windows_import
    failures = []
    for package in packages:
        for path in sorted(package.rglob("*.py")):
            parts = path.relative_to(package.parent).with_suffix("").parts
            if "tests" in parts or path.name == "conftest.py" or path.name.startswith("test_"):
                continue
            module = ".".join(parts[:-1] if parts[-1] == "__init__" else parts)
            try:
                imported = importlib.import_module(module)
                if Path(imported.__file__).resolve() != path.resolve():
                    raise ImportError("Loaded another installation")
            except (Exception, SystemExit) as error:
                traceback.print_exc()
                failures.append(f"{module}: {type(error).__name__}: {error}")
    if failures:
        raise AssertionError("\n".join(failures))


def test_windows_imports():
    result = subprocess.run(
        [sys.executable, "-I", "-B", __file__], capture_output=True, text=True, timeout=90,
    )
    assert result.returncode == 0, result.stderr


def test_catalog_cache_without_fchmod(tmp_path, monkeypatch):
    from lens.provider_catalog import _write_catalog_cache, _read_catalog_cache_file

    monkeypatch.delattr(os, "fchmod", raising=False)
    cache = tmp_path / "models.json"
    groups = [{"provider": "example", "models": []}]
    _write_catalog_cache(cache, groups, updated_at=123)
    assert _read_catalog_cache_file(cache) == (123, groups)


def test_document_checks_require_safe_directory_access(tmp_path, monkeypatch):
    import pytest
    from lens.project_document_watch import PageChecks

    monkeypatch.delattr(os, "O_DIRECTORY", raising=False)
    with pytest.raises(OSError, match="unavailable"):
        PageChecks(tmp_path).poll()


if __name__ == "__main__":
    _probe()
