"""Phase 2: context-explorer artifact path (no live runtime)."""
import asyncio

from lens.domains.context_explorer.service import ContextExplorerService
from lens.runtime.command import _REGISTRY
from lens.schemas import ContextExplorerSnapshotArgs, RewindSnapshotsArgs, SessionScopedArgs

MOD = "lens.domains.context_explorer.service"


def test_registers_namespace():
    ContextExplorerService()
    assert {"context.snapshot", "context.rewinds", "context.resolve_rewind", "context.live"} <= set(_REGISTRY)


def test_artifact_path_when_no_runtime(monkeypatch):
    monkeypatch.setattr(f"{MOD}._runtime_for_optional", lambda sid: None)
    monkeypatch.setattr(f"{MOD}.context_explorer_snapshot_from_artifacts", lambda sid, sel, **k: {"from": "artifacts", "selector": sel})
    monkeypatch.setattr(f"{MOD}.list_rewind_snapshots_from_artifacts", lambda sid, **k: [])
    svc = ContextExplorerService()
    loop = asyncio.new_event_loop()
    snap = loop.run_until_complete(svc.snapshot(ContextExplorerSnapshotArgs(session_id="s1", selector="current"), object()))
    assert snap == {"from": "artifacts", "selector": "current"}
    rw = loop.run_until_complete(svc.rewinds(RewindSnapshotsArgs(session_id="s1"), object()))
    assert rw.snapshots == []


def test_live_empty_without_runtime(monkeypatch):
    monkeypatch.setattr(f"{MOD}._runtime_for_optional", lambda sid: None)
    svc = ContextExplorerService()
    out = asyncio.new_event_loop().run_until_complete(svc.live(SessionScopedArgs(session_id="s1"), object()))
    assert out["episode"] == 0 and out["active"] is None
