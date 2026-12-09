from __future__ import annotations

import ast
from pathlib import Path


PACKAGE = Path(__file__).parents[1] / "lens_nexus"
INTEGRATION_PACKAGE = Path(__file__).parents[1] / "lens_nexus_plugin"
HARNESS_PACKAGE = INTEGRATION_PACKAGE / "harnesses"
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
MOVED_INTEGRATION_PATHS = (
    PACKAGE / "artifact_reader.py",
    PACKAGE / "artifacts.py",
    PACKAGE / "harnesses",
    PACKAGE / "pact_projection.py",
    PACKAGE / "pact_recorder.py",
    PACKAGE / "pactbin2_projection.py",
    PACKAGE / "payload_bounds.py",
    PACKAGE / "session_projection.py",
    PACKAGE / "terminal.py",
)
FORBIDDEN_MODEL_AUTHORITY_IDENTIFIERS = {
    "MODEL_ADAPTER",
    "SessionModelAdapter",
    "StructuredCommandModelAdapter",
    "UnsupportedSessionModelAdapter",
    "adapter_for_harness",
}
FORBIDDEN_NATIVE_MODEL_COMMANDS = {
    "model/list",
    "set_model",
    "switch_model",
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


def test_integration_modules_live_outside_portable_package() -> None:
    assert [
        str(path.relative_to(PACKAGE.parent))
        for path in MOVED_INTEGRATION_PATHS
        if path.is_file()
        or (path.is_dir() and any(path.rglob("*.py")))
    ] == []


def test_lens_production_defines_no_harness_model_authority() -> None:
    assert not (HARNESS_PACKAGE / "base.py").exists()
    assert not (HARNESS_PACKAGE / "registry.py").exists()
    violations: list[str] = []
    tests_root = INTEGRATION_PACKAGE / "tests"
    for path in _python_files(INTEGRATION_PACKAGE):
        if path.is_relative_to(tests_root):
            continue
        tree = ast.parse(path.read_text(), filename=str(path))
        for node in ast.walk(tree):
            identifier: str | None = None
            if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                identifier = node.name
            elif isinstance(node, ast.Name):
                identifier = node.id
            elif isinstance(node, ast.Attribute):
                identifier = node.attr
            elif isinstance(node, ast.alias):
                identifier = node.asname or node.name.rsplit(".", 1)[-1]
            if identifier in FORBIDDEN_MODEL_AUTHORITY_IDENTIFIERS:
                violations.append(f"{path}:{node.lineno}: {identifier}")
            if (
                isinstance(node, ast.Constant)
                and isinstance(node.value, str)
                and node.value in FORBIDDEN_NATIVE_MODEL_COMMANDS
            ):
                violations.append(f"{path}:{node.lineno}: {node.value}")
            if isinstance(node, (ast.Assign, ast.AnnAssign)):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                target_names = [
                    target.id for target in targets if isinstance(target, ast.Name)
                ]
                if any("MODEL" in name.upper() for name in target_names) and isinstance(
                    node.value, (ast.List, ast.Tuple, ast.Set, ast.Dict)
                ):
                    violations.append(
                        f"{path}:{node.lineno}: static model collection"
                    )
    assert violations == []
