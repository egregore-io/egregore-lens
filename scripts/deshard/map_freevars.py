#!/usr/bin/env python3
"""Map hidden free-variable dependencies in the Lens bridge modules.

The remaining bridge modules still use two compatibility mechanisms:

- bridge implementation modules are loaded with host globals injected;
- some bridge implementation modules still compose section files.

This script makes those implicit dependencies explicit enough to plan the next
imports. It is static analysis only: it does not import Lens and does not mutate
runtime state.
"""

from __future__ import annotations

import ast
import builtins
import json
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
LENS_ROOT = REPO_ROOT / "src-tauri/src-python/lens"
REPORT_JSON = REPO_ROOT / "internal/plans/bridge-module-deshard-freevars.json"
REPORT_MD = REPO_ROOT / "internal/plans/bridge-module-deshard-depgraph.md"

BUILTINS = set(dir(builtins)) | {"__file__", "__name__", "__doc__", "self", "cls"}

SECTION_GROUPS = {
    "sessions": {
        "parent": "bridge_parts/sessions.py",
        "sections": "bridge_parts/sessions_parts",
    },
    "profiles": {
        "parent": "bridge_parts/profiles.py",
        "sections": "bridge_parts/profiles_parts",
    },
    "session_runner": {
        "parent": "bridge_parts/session_runner.py",
        "sections": "bridge_parts/session_runner_parts",
    },
}

REAL_PACKAGES = {
    "context_artifact_reader": "context_artifact_reader",
    "mcp_server": "mcp/server",
}

BRIDGE_MODULES = [
    "scaffolds",
    "session_runner",
    "sessions",
    "action_items",
    "display_shape",
    "profiles",
    "agents",
]


def _target_names(node: ast.AST) -> set[str]:
    if isinstance(node, ast.Name):
        return {node.id}
    if isinstance(node, (ast.Tuple, ast.List)):
        names: set[str] = set()
        for elt in node.elts:
            names.update(_target_names(elt))
        return names
    if isinstance(node, ast.Starred):
        return _target_names(node.value)
    return set()


class NameCollector(ast.NodeVisitor):
    def __init__(self) -> None:
        self.bound: set[str] = set()
        self.loaded: set[str] = set()

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self.bound.add(node.name)
        self._bind_args(node.args)
        self.generic_visit(node)

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        self.bound.add(node.name)
        self._bind_args(node.args)
        self.generic_visit(node)

    def visit_Lambda(self, node: ast.Lambda) -> None:
        self._bind_args(node.args)
        self.generic_visit(node)

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        self.bound.add(node.name)
        self.generic_visit(node)

    def visit_Import(self, node: ast.Import) -> None:
        for alias in node.names:
            self.bound.add((alias.asname or alias.name).split(".")[0])

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        for alias in node.names:
            self.bound.add((alias.asname or alias.name).split(".")[0])

    def visit_Assign(self, node: ast.Assign) -> None:
        for target in node.targets:
            self.bound.update(_target_names(target))
        self.generic_visit(node)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        self.bound.update(_target_names(node.target))
        self.generic_visit(node)

    def visit_AugAssign(self, node: ast.AugAssign) -> None:
        self.bound.update(_target_names(node.target))
        self.generic_visit(node)

    def visit_For(self, node: ast.For) -> None:
        self.bound.update(_target_names(node.target))
        self.generic_visit(node)

    def visit_AsyncFor(self, node: ast.AsyncFor) -> None:
        self.bound.update(_target_names(node.target))
        self.generic_visit(node)

    def visit_With(self, node: ast.With) -> None:
        for item in node.items:
            if item.optional_vars is not None:
                self.bound.update(_target_names(item.optional_vars))
        self.generic_visit(node)

    def visit_AsyncWith(self, node: ast.AsyncWith) -> None:
        for item in node.items:
            if item.optional_vars is not None:
                self.bound.update(_target_names(item.optional_vars))
        self.generic_visit(node)

    def visit_ExceptHandler(self, node: ast.ExceptHandler) -> None:
        if node.name:
            self.bound.add(node.name)
        self.generic_visit(node)

    def visit_NamedExpr(self, node: ast.NamedExpr) -> None:
        self.bound.update(_target_names(node.target))
        self.generic_visit(node)

    def visit_ListComp(self, node: ast.ListComp) -> None:
        self._bind_comprehension(node.generators)
        self.generic_visit(node)

    def visit_SetComp(self, node: ast.SetComp) -> None:
        self._bind_comprehension(node.generators)
        self.generic_visit(node)

    def visit_DictComp(self, node: ast.DictComp) -> None:
        self._bind_comprehension(node.generators)
        self.generic_visit(node)

    def visit_GeneratorExp(self, node: ast.GeneratorExp) -> None:
        self._bind_comprehension(node.generators)
        self.generic_visit(node)

    def visit_MatchAs(self, node: ast.MatchAs) -> None:
        if node.name:
            self.bound.add(node.name)
        self.generic_visit(node)

    def visit_MatchMapping(self, node: ast.MatchMapping) -> None:
        for name in node.rest or ():
            self.bound.add(name)
        self.generic_visit(node)

    def visit_Global(self, node: ast.Global) -> None:
        self.bound.update(node.names)

    def visit_Nonlocal(self, node: ast.Nonlocal) -> None:
        self.bound.update(node.names)

    def visit_Name(self, node: ast.Name) -> None:
        if isinstance(node.ctx, ast.Load):
            self.loaded.add(node.id)

    def _bind_args(self, args: ast.arguments) -> None:
        all_args = [*args.posonlyargs, *args.args, *args.kwonlyargs]
        if args.vararg is not None:
            all_args.append(args.vararg)
        if args.kwarg is not None:
            all_args.append(args.kwarg)
        for arg in all_args:
            self.bound.add(arg.arg)

    def _bind_comprehension(self, generators: list[ast.comprehension]) -> None:
        for generator in generators:
            self.bound.update(_target_names(generator.target))


def _top_level_provides(tree: ast.Module) -> set[str]:
    provided: set[str] = set()
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            provided.add(node.name)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                provided.add((alias.asname or alias.name).split(".")[0])
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                provided.update(_target_names(target))
        elif isinstance(node, ast.AnnAssign):
            provided.update(_target_names(node.target))
    return provided


def _module_record(group: str, role: str, path: Path) -> dict[str, Any]:
    tree = ast.parse(path.read_text(encoding="utf-8"), str(path))
    collector = NameCollector()
    collector.visit(tree)
    return {
        "group": group,
        "role": role,
        "path": str(path.relative_to(REPO_ROOT)),
        "provides": sorted(_top_level_provides(tree)),
        "bound": sorted(collector.bound),
        "loaded": sorted(collector.loaded),
        "free": sorted(collector.loaded - collector.bound - BUILTINS),
    }


def _collect_records() -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    for group, config in SECTION_GROUPS.items():
        parent = LENS_ROOT / config["parent"]
        records.append(_module_record(group, "parent", parent))
        section_dir = LENS_ROOT / config["sections"]
        for path in sorted(section_dir.glob("*.py")):
            if path.name != "__init__.py":
                records.append(_module_record(group, "section", path))
    for group, package_path in REAL_PACKAGES.items():
        package_dir = LENS_ROOT / package_path
        for path in sorted(package_dir.glob("*.py")):
            records.append(_module_record(group, "module", path))
    for module in BRIDGE_MODULES:
        records.append(_module_record("bridge", module, LENS_ROOT / "bridge_parts" / f"{module}.py"))
    records.append(_module_record("bridge", "host", LENS_ROOT / "bridge.py"))
    return records


def _classify(records: list[dict[str, Any]]) -> dict[str, Any]:
    provides_by_path = {record["path"]: set(record["provides"]) for record in records}
    bridge_host = next(record for record in records if record["group"] == "bridge" and record["role"] == "host")
    host_provides = set(bridge_host["provides"])
    bridge_providers: dict[str, set[str]] = defaultdict(set)
    group_providers: dict[str, dict[str, set[str]]] = defaultdict(lambda: defaultdict(set))

    for record in records:
        path = record["path"]
        for name in provides_by_path[path]:
            group_providers[record["group"]][name].add(path)
            if record["group"] == "bridge" and record["role"] != "host":
                bridge_providers[name].add(path)

    classified: dict[str, Any] = {}
    kernel_counter: Counter[str] = Counter()
    for record in records:
        path = record["path"]
        group = record["group"]
        free = set(record["free"])
        sibling_names: list[str] = []
        host_names: list[str] = []
        bridge_names: list[str] = []
        unknown_names: list[str] = []
        self_names = provides_by_path[path]
        for name in sorted(free):
            group_sources = group_providers[group].get(name, set()) - {path}
            bridge_sources = bridge_providers.get(name, set()) - {path}
            if group_sources:
                sibling_names.append(name)
            elif name in host_provides and name not in self_names:
                host_names.append(name)
                kernel_counter[name] += 1
            elif bridge_sources:
                bridge_names.append(name)
            else:
                unknown_names.append(name)
        classified[path] = {
            "group": group,
            "role": record["role"],
            "free": sorted(free),
            "from_sibling": sibling_names,
            "from_bridge_host": host_names,
            "from_bridge_module": bridge_names,
            "unknown": unknown_names,
        }
    shared_kernel = [
        {"name": name, "uses": count}
        for name, count in kernel_counter.most_common()
        if count >= 2
    ]
    return {"files": classified, "shared_kernel_candidates": shared_kernel}


def _write_markdown(classified: dict[str, Any]) -> None:
    files = classified["files"]
    lines: list[str] = [
        "# Bridge Module De-shard Dependency Graph",
        "",
        "Generated by `scripts/deshard/map_freevars.py` from the current worktree.",
        "",
        "This is static evidence only. Names listed under host or sibling columns",
        "are candidates for explicit imports or shared-kernel extraction.",
        "",
        "## Shared Kernel Candidates",
        "",
    ]
    kernel = classified["shared_kernel_candidates"]
    if kernel:
        lines.extend(f"- `{item['name']}`: {item['uses']} static uses" for item in kernel[:80])
    else:
        lines.append("- None detected.")
    lines.extend(["", "## Per-Module Free Variables", ""])
    for path, info in sorted(files.items()):
        lines.append(f"### `{path}`")
        lines.append("")
        lines.append(
            f"- group: `{info['group']}`; role: `{info['role']}`; free names: {len(info['free'])}"
        )
        for key, label in (
            ("from_sibling", "sibling/module"),
            ("from_bridge_host", "bridge host"),
            ("from_bridge_module", "other bridge module"),
            ("unknown", "unknown"),
        ):
            names = info[key]
            if names:
                preview = ", ".join(f"`{name}`" for name in names[:60])
                suffix = " ..." if len(names) > 60 else ""
                lines.append(f"- {label}: {preview}{suffix}")
        lines.append("")
    REPORT_MD.write_text("\n".join(lines), encoding="utf-8")


def main() -> None:
    records = _collect_records()
    classified = _classify(records)
    payload = {
        "schema": "lens.bridge_module_deshard.freevars.v1",
        "records": records,
        "classified": classified,
    }
    REPORT_JSON.write_text(json.dumps(payload, indent=2, sort_keys=True), encoding="utf-8")
    _write_markdown(classified)
    print(f"wrote {REPORT_JSON.relative_to(REPO_ROOT)}")
    print(f"wrote {REPORT_MD.relative_to(REPO_ROOT)}")


if __name__ == "__main__":
    main()
