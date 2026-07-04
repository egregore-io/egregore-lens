"""Phase 8 — every backend→frontend signal rides a typed seam.

After the A3 fix, change-notifications flow through ``EventEmitter`` as AG-UI
``CustomEvent``s (the ``agui`` channel). This guard fails if any module reaches
past the seam to emit a raw ``app_handle.emit(channel, dict)`` / pytauri
``Emitter`` call — the lens-custom-channel antipattern the rebuild removed.
``EventEmitter(...).emit(typed_event)`` is the correct, allowed call (it IS the
seam); only the raw handle/Emitter forms are forbidden.

Allowed seams (excluded below):
- ``runtime/events/emitter.py`` — THE AG-UI output seam (encodes to ``agui``).
- ``log_bridge.py`` — the out-of-band diagnostic ``log`` channel, deliberately
  separate from AG-UI domain events.
- ``electron_bridge.py`` — the Electron transport: ``ElectronAppHandle.emit`` is
  the app_handle the seams above write through (pytauri ``Emitter`` equivalent).
"""

from __future__ import annotations

import re
from pathlib import Path

LENS_ROOT = Path(__file__).resolve().parents[2]  # …/src-python/lens
_SELF = Path(__file__).resolve()

#: Modules permitted to touch a raw frontend emit (the seams).
_ALLOWED = {
    (LENS_ROOT / "runtime" / "events" / "emitter.py").resolve(),
    (LENS_ROOT / "log_bridge.py").resolve(),
    # The Electron transport: ElectronAppHandle.emit IS the app_handle that the
    # EventEmitter / log seams write through (the pytauri Emitter equivalent).
    (LENS_ROOT / "electron_bridge.py").resolve(),
    # The bus endpoint is a deliberate SECOND frontend lane, not a bypass:
    # raw {kind, payload} bus facts on per-subscriber "bus:<id>" channels
    # (the push counterpart of get_scaffold_state; sibling of the AG-UI
    # relay). Its frames are allowlisted by kind and are not AG-UI events,
    # so the EventEmitter encoder is the wrong seam for it. Ruled a
    # recognized seam (Owner, 2026-07-04).
    (LENS_ROOT / "runtime" / "egregore_adapter" / "bus_endpoint.py").resolve(),
}

#: Raw frontend emits: pytauri ``Emitter.emit*`` (the ``\b`` excludes
#: ``EventEmitter``) and the conventional raw ``app_handle.emit(`` handle.
_RAW_EMIT = re.compile(r"\bEmitter\.emit|app_handle\.emit")


def _py_files():
    for path in sorted(LENS_ROOT.rglob("*.py")):
        rp = path.resolve()
        if rp == _SELF or rp in _ALLOWED:
            continue
        if "__pycache__" in path.parts or "tests" in path.parts:
            continue
        yield path


def test_no_raw_frontend_emit_outside_seam():
    offenders: list[str] = []
    for path in _py_files():
        text = path.read_text(encoding="utf-8", errors="ignore")
        for lineno, line in enumerate(text.splitlines(), 1):
            if _RAW_EMIT.search(line):
                offenders.append(f"{path.relative_to(LENS_ROOT)}:{lineno}: {line.strip()}")
    assert not offenders, (
        "raw frontend emit outside the EventEmitter/log seam — route it through "
        "EventEmitter as a typed AG-UI event (or emit_change):\n" + "\n".join(offenders)
    )
