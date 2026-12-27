"""The bundled Nexus SDK occupies only one part of the egregore namespace."""

import importlib.machinery
import importlib.util
import sys

import pytest

from lens import appspace
from lens.domains.profiles.store import ProfileStore
from lens.domains.projects.docs import _emit_project_doc_bus_fact


@pytest.mark.parametrize("sdk_only", [False, True])
def test_no_chat_runtime_with_or_without_the_sdk(tmp_path, monkeypatch, sdk_only):
    if sdk_only:
        (tmp_path / "egregore" / "nexus").mkdir(parents=True)
        spec = importlib.machinery.PathFinder.find_spec("egregore", [str(tmp_path)])
        namespace = importlib.util.module_from_spec(spec)
    else:
        namespace = None
    monkeypatch.setitem(sys.modules, "egregore", namespace)
    monkeypatch.setitem(sys.modules, "egregore.core", None)
    monkeypatch.setitem(sys.modules, "egregore.core.bus", None)
    monkeypatch.setattr(appspace, "_EGREGORE_APPSPACE", None)
    monkeypatch.setattr(appspace, "declare_environment", lambda: None)

    assert not appspace.is_egregore_available()
    with pytest.raises(appspace.EgregoreUnavailableError):
        appspace.configure_egregore_appspace()
    store = ProfileStore.for_root(tmp_path)
    assert not store.sync_to_egregore
    with pytest.raises(ImportError):
        store._egregore_profiles()
    _emit_project_doc_bus_fact(kind="doc", project_id="local", doc_kind="docs", slug="test")
