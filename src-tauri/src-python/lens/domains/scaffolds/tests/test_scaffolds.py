"""Phase 3: scaffolds domain — standalone registry listing (no agent)."""
import asyncio

from lens.domains.scaffolds.service import ScaffoldsService
from lens.runtime.command import _REGISTRY


def test_registers_namespace():
    ScaffoldsService()
    assert {"scaffolds.list", "scaffolds.providers"} <= set(_REGISTRY)


def test_list_returns_builtin_scaffolds(monkeypatch):
    monkeypatch.setattr("lens.domains.scaffolds.registry.install_frontend_log_handler", lambda *a, **k: None)
    svc = ScaffoldsService()
    res = asyncio.new_event_loop().run_until_complete(svc.list(object()))
    assert len(res.scaffolds) >= 1  # the egregore builtins are registered standalone
