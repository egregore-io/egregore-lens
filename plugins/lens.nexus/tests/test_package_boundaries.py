from __future__ import annotations

import ast
from pathlib import Path


PACKAGE = Path(__file__).parents[1] / "lens_nexus"
PORTABLE_PATHS = (
    PACKAGE / "__init__.py",
    PACKAGE / "client.py",
    PACKAGE / "config.py",
    PACKAGE / "errors.py",
    PACKAGE / "transport",
    PACKAGE / "models",
    PACKAGE / "resources",
)
FORBIDDEN_ROOTS = {
    "lens",
    "lens_nexus_plugin",
    "pact",
    "pactree",
    "pytauri",
}
FORBIDDEN_LOCAL_MODULES = {
    "lens_nexus.artifact_reader",
    "lens_nexus.artifacts",
    "lens_nexus.backend",
    "lens_nexus.harnesses",
    "lens_nexus.observe",
    "lens_nexus.pact_projection",
    "lens_nexus.pact_recorder",
    "lens_nexus.pactbin2_projection",
    "lens_nexus.schemas",
    "lens_nexus.session_projection",
    "lens_nexus.terminal",
}


def _python_files(path: Path):
    if path.is_file():
        yield path
    elif path.is_dir():
        yield from sorted(path.rglob("*.py"))


def test_portable_client_modules_have_no_integration_imports() -> None:
    violations: list[str] = []
    for root in PORTABLE_PATHS:
        for path in _python_files(root):
            tree = ast.parse(path.read_text(), filename=str(path))
            for node in ast.walk(tree):
                names: list[str] = []
                if isinstance(node, ast.Import):
                    names = [alias.name for alias in node.names]
                elif isinstance(node, ast.ImportFrom) and node.module:
                    names = [node.module]
                for name in names:
                    top = name.split(".", 1)[0]
                    if top in FORBIDDEN_ROOTS or any(
                        name == local or name.startswith(f"{local}.")
                        for local in FORBIDDEN_LOCAL_MODULES
                    ):
                        violations.append(f"{path}:{node.lineno}: {name}")
    assert violations == []
