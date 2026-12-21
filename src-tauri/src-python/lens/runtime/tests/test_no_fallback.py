"""Phase 8 no-fallback audit — the bridge-era antipatterns stay dead.

Executable guard (Operator: treat any compat shim as a defect). Greps the lens tree
for the machinery the rebuild removed, asserts a single command registry, and
holds the R5 seam invariant (``egregore_adapter`` never imports ``lens.domains``).
Fails the build the moment one reappears.
"""

from __future__ import annotations

import re
from pathlib import Path

LENS_ROOT = Path(__file__).resolve().parents[2]  # …/src-python/lens
_SELF = Path(__file__).resolve()

#: Patterns that must never reappear: the exec-loaded shard machinery + the
#: globals()/vars()-splat dynamic-registration antipatterns the bridge used.
BANNED: tuple[str, ...] = (
    r"load_bridge_shard",
    r"sync_bridge_shard_namespaces",
    r"_BridgeModule",
    r"exec\(compile",
    r"register_command_wrappers",
    r"\{\*\*globals\(\)",
    r"\bvars\([a-z_]+\)\s*\}",
)


def _py_files():
    for path in sorted(LENS_ROOT.rglob("*.py")):
        if path.resolve() == _SELF:
            continue  # this audit names the banned patterns as data
        if "__pycache__" in path.parts:
            continue
        yield path


def test_no_banned_patterns():
    compiled = [(pat, re.compile(pat)) for pat in BANNED]
    hits: list[str] = []
    for path in _py_files():
        text = path.read_text(encoding="utf-8", errors="ignore")
        for lineno, line in enumerate(text.splitlines(), 1):
            for pat, rx in compiled:
                if rx.search(line):
                    hits.append(
                        f"{path.relative_to(LENS_ROOT)}:{lineno}: /{pat}/ :: {line.strip()}"
                    )
    assert not hits, "banned bridge-era patterns reappeared:\n" + "\n".join(hits)


def test_single_command_registry():
    """Exactly one command registry exists (no parallel dispatch tables)."""
    rx = re.compile(r"^_REGISTRY\s*[:=]")
    decls: list[str] = []
    for path in _py_files():
        text = path.read_text(encoding="utf-8", errors="ignore")
        for lineno, line in enumerate(text.splitlines(), 1):
            if rx.match(line):
                decls.append(f"{path.relative_to(LENS_ROOT)}:{lineno}")
    assert len(decls) == 1, f"expected exactly one _REGISTRY, found: {decls}"


def test_adapter_never_imports_domains():
    """R5 seam: ``egregore_adapter`` is THE egregore seam and must not depend on
    ``lens.domains`` (no cycle). Domains depend on the adapter, never the reverse.
    """
    adapter = LENS_ROOT / "runtime" / "egregore_adapter"
    rx = re.compile(r"(from|import)\s+lens\.domains\b")
    offenders: list[str] = []
    for path in sorted(adapter.rglob("*.py")):
        if "__pycache__" in path.parts:
            continue
        text = path.read_text(encoding="utf-8", errors="ignore")
        for lineno, line in enumerate(text.splitlines(), 1):
            if rx.search(line):
                offenders.append(f"{path.relative_to(LENS_ROOT)}:{lineno}: {line.strip()}")
    assert not offenders, (
        "egregore_adapter imports lens.domains (R5 violation):\n" + "\n".join(offenders)
    )
