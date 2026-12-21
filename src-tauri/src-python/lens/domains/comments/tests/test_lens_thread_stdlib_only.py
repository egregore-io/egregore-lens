"""Agents run lens_thread.py / lens_links.py with a bare system ``python3 -I``.

Those interpreters have no site-packages, so no pydantic. slice 3
(b044daca0) routed their SQLite opens through ``lens.plugin.data``, whose
package import reaches ``generated_schema`` -> pydantic, and every agent
``history``/``list``/``open`` broke with ModuleNotFoundError. These tests run
the scripts under an interpreter that cannot see third-party packages
(``-I -S``, and the system ``/usr/bin/python3 -I`` when it has no pydantic).
"""
from __future__ import annotations

import ast
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from lens.domains.comments.tests.test_comment_admission import append, open_thread, store, task  # noqa: F401
from lens.domains.comments.tests.test_lens_thread import _ensure_reply_ingress

PY_ROOT = Path(__file__).resolve().parents[4]
THREAD_SCRIPT = PY_ROOT / "lens" / "domains" / "comments" / "lens_thread.py"
LINKS_SCRIPT = PY_ROOT / "lens" / "domains" / "projects" / "lens_links.py"
SYSTEM_PYTHON = Path("/usr/bin/python3")


def _system_python_without_pydantic() -> bool:
    if not SYSTEM_PYTHON.exists():
        return False
    probe = subprocess.run(
        [str(SYSTEM_PYTHON), "-I", "-c", "import importlib.util as u; print(u.find_spec('pydantic') is None)"],
        capture_output=True, text=True, timeout=20, check=False,
    )
    return probe.stdout.strip() == "True"


INTERPRETERS = [
    pytest.param([sys.executable, "-I", "-S"], id="no-site"),
    pytest.param(
        [str(SYSTEM_PYTHON), "-I"], id="system-python3",
        marks=pytest.mark.skipif(not _system_python_without_pydantic(), reason="no pydantic-free /usr/bin/python3"),
    ),
]

# Records every module the script itself imported and fails the run if any of them
# is lens.plugin.* or outside the stdlib and the lens package.
_CLOSURE_WRAPPER = """
import runpy, sys
script = sys.argv[1]
sys.argv = sys.argv[1:]
before = set(sys.modules)  # site/.pth modules of the system python are not the script's
try:
    runpy.run_path(script, run_name="__main__")
except SystemExit as exc:
    code = exc.code
else:
    code = 0
bad = sorted(
    name for name in set(sys.modules) - before
    if name.startswith("lens.plugin")
    or name.split(".")[0] not in sys.stdlib_module_names | {"lens", "__main__", "__mp_main__"}
)
if bad:
    sys.stderr.write("NON-STDLIB IMPORTS: " + ",".join(bad) + "\\n")
    raise SystemExit(97)
raise SystemExit(code)
"""


def _run(python: list[str], script: Path, home: Path, *args: str, stdin: str = "") -> subprocess.CompletedProcess[str]:
    is_reply = "reply" in args
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(home), "NEXUS_NAME": "auditor"}
    command = [*python, "-c", _CLOSURE_WRAPPER, str(script), "--home", str(home), *args]
    if is_reply:
        with _ensure_reply_ingress(home):
            return subprocess.run(command, input=stdin, text=True, capture_output=True, timeout=30, check=False, env=env)
    return subprocess.run(command, input=stdin, text=True, capture_output=True, timeout=30, check=False, env=env)


def _assert_ok(result: subprocess.CompletedProcess[str]) -> None:
    assert "ModuleNotFoundError" not in result.stderr, result.stderr
    assert "NON-STDLIB IMPORTS" not in result.stderr, result.stderr
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("python", INTERPRETERS)
def test_thread_open_list_reply_history_run_without_pydantic(store, python):  # noqa: F811
    work = task()
    first = append(open_thread(work.id).id, "Please review")
    home = store["home"]

    listed = _run(python, THREAD_SCRIPT, home, "list", work.ref)
    _assert_ok(listed)
    discussion = listed.stdout.split("\t", 1)[0]
    assert discussion.startswith(f"{work.ref}/TH-")

    opened = _run(python, THREAD_SCRIPT, home, "open", work.ref, "Rollout plan")
    _assert_ok(opened)
    assert opened.stdout.strip().startswith(f"{work.ref}/TH-")

    replied = _run(python, THREAD_SCRIPT, home, "reply", discussion, stdin="Looks good\n")
    _assert_ok(replied)
    assert replied.stdout.splitlines() == [f"Replied on {discussion}."]

    history = _run(python, THREAD_SCRIPT, home, "history", discussion)
    _assert_ok(history)
    context, *entries = [json.loads(line) for line in history.stdout.splitlines()]
    assert context["thread"] == discussion
    assert context["reply"].startswith("python3 -I ")
    assert [(e["speaker"], e["payload"]["content"]) for e in entries] == [
        ("user", first.body), ("auditor", "Looks good\n"),
    ]


@pytest.mark.parametrize("python", INTERPRETERS)
def test_links_list_runs_without_pydantic(store, python):  # noqa: F811
    work = task()
    listed = _run(python, LINKS_SCRIPT, store["home"], "list", work.ref)
    _assert_ok(listed)


def _module_level_imports(path: Path, package: str):
    """Imports that run when ``path`` is imported: module and class bodies,
    including if/try blocks, but not function bodies or ``if TYPE_CHECKING``."""

    def walk(body):
        for node in body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            if isinstance(node, ast.If) and "TYPE_CHECKING" in ast.unparse(node.test):
                yield from walk(node.orelse)
                continue
            yield node
            for field in ("body", "orelse", "finalbody", "handlers"):
                yield from walk(getattr(node, field, None) or [])

    for node in walk(ast.parse(path.read_text(encoding="utf-8")).body):
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield alias.name
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                base = package.split(".")[: len(package.split(".")) - node.level + 1]
                module = ".".join(base + ([node.module] if node.module else []))
            else:
                module = node.module or ""
            yield module
            for alias in node.names:
                yield f"{module}.{alias.name}"


def _lens_module_file(name: str) -> Path | None:
    candidate = PY_ROOT.joinpath(*name.split("."))
    if (candidate / "__init__.py").is_file():
        return candidate / "__init__.py"
    if candidate.with_suffix(".py").is_file():
        return candidate.with_suffix(".py")
    return None


@pytest.mark.parametrize("script", [THREAD_SCRIPT, LINKS_SCRIPT], ids=lambda p: p.name)
def test_import_time_closure_is_stdlib_and_lens_only(script):
    seen: set[Path] = set()
    todo: list[tuple[Path, str]] = [(script, "__main__")]
    offenders: list[str] = []
    while todo:
        path, name = todo.pop()
        if path in seen:
            continue
        seen.add(path)
        package = name if path.name == "__init__.py" else name.rpartition(".")[0]
        for module in _module_level_imports(path, package):
            top = module.split(".")[0]
            if module.startswith("lens.plugin"):
                offenders.append(f"{path.relative_to(PY_ROOT)} -> {module}")
            elif top == "lens":
                parts = module.split(".")
                for i in range(1, len(parts) + 1):
                    found = _lens_module_file(".".join(parts[:i]))
                    if found is not None:
                        todo.append((found, ".".join(parts[:i])))
            elif top not in sys.stdlib_module_names and top != "__future__":
                offenders.append(f"{path.relative_to(PY_ROOT)} -> {module}")
    assert offenders == [], offenders
