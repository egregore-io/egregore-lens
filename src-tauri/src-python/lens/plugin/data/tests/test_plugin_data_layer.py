"""Comprehensive unit & integration tests for the Lens Plugin Data Layer (C24 / T-1326)."""

from __future__ import annotations

import json
import os
import sqlite3
import stat
from pathlib import Path

import pytest

from lens.plugin.data import (
    CollectionNotFoundError,
    DataAccessDeniedError,
    DataLayer,
    DataLayerError,
    ExportNotFoundError,
    Filter,
    ImmutableEventError,
    Index,
    InvalidFilterError,
    LensEvent,
    LensExtension,
    LensLink,
    LensRecord,
    OrderBy,
    Ref,
    RevisionConflictError,
    StoreNotFoundError,
    kernel_store_id,
    open_headless_data_layer,
    parse_manifest_data,
    plugin_store_id,
    where_ext,
)
from lens.plugin.data.declarations import CollectionDecl, StoreDecl, registry_db_path, store_db_path
from lens.plugin.gate import PluginGateError
from lens.plugin.host import BackendHost
from lens.plugin.loader import load_bundled_plugins
from lens.plugin.manifest import PluginManifest, load_manifest


class SampleItem(LensRecord):
    __store__ = "main"
    __collection__ = "items"
    __indexes__ = [Index("status", "priority"), Index("code", unique=True)]
    __extensible__ = True

    title: str
    status: str = "todo"
    priority: int = 1
    code: str | None = None


class SampleLink(LensLink):
    __store__ = "main"
    __collection__ = "links"

    note: str = ""


class SampleEvent(LensEvent):
    __store__ = "main"
    __collection__ = "events"


class ProjectOverlay(LensExtension):
    __target_plugin__ = "lens.alpha"
    __target_collection__ = "items"
    __target_store__ = "main"
    __index_paths__ = ["projectId", "trackId"]

    projectId: str
    trackId: str | None = None
    priorityOverride: int | None = None


def _alpha_raw_data(extra_collections: list[dict] | None = None) -> dict:
    cols = [
        {
            "name": "items",
            "base": "LensRecord",
            "extensible": True,
            "indexes": [["status", "updated_at"]],
            "writableBy": ["lens.beta"],
        },
        {
            "name": "private_notes",
            "base": "LensRecord",
            "extensible": False,
            "writableBy": [],
        },
        {"name": "links", "base": "LensLink"},
        {"name": "events", "base": "LensEvent"},
        {"name": "prefs", "base": "LensKV"},
    ]
    if extra_collections:
        cols.extend(extra_collections)
    return {
        "stores": [
            {
                "slug": "main",
                "durability": "product",
                "collections": cols,
                "exports": [
                    {
                        "name": "items.all",
                        "collection": "items",
                        "mode": "read",
                        "allow": ["*"],
                    },
                    {
                        "name": "items.restricted",
                        "collection": "items",
                        "mode": "read",
                        "allow": ["lens.beta"],
                    },
                ],
            }
        ]
    }


def _register_alpha_and_beta(tmp_path: Path) -> DataLayer:
    layer = DataLayer(tmp_path)
    alpha_decl = parse_manifest_data("lens.alpha", _alpha_raw_data(), ["storage:data"])
    assert alpha_decl is not None
    layer.register_manifest_data(alpha_decl)

    beta_decl = parse_manifest_data(
        "lens.beta",
        {
            "stores": [
                {
                    "slug": "cache",
                    "durability": "rebuildable",
                    "collections": [{"name": "items", "base": "LensRecord"}],
                }
            ],
            "extensions": [
                {
                    "targetPlugin": "lens.alpha",
                    "targetCollection": "items",
                    "targetStore": "main",
                    "indexPaths": ["projectId", "trackId"],
                }
            ],
        },
        ["storage:data"],
        requires=["lens.alpha"],
    )
    assert beta_decl is not None
    layer.register_manifest_data(beta_decl)
    return layer


def test_c24_naming_permissions_and_zero_path_exposure(tmp_path: Path) -> None:
    assert plugin_store_id("lens.alpha", "main") == "lens.plugins.lens.alpha.main"
    assert kernel_store_id("registry") == "lens.kernel.registry"
    with pytest.raises(ValueError):
        plugin_store_id("badid", "main")
    with pytest.raises(ValueError):
        plugin_store_id("lens.alpha", "Bad_Slug")

    layer = _register_alpha_and_beta(tmp_path)

    reg_path = registry_db_path(tmp_path)
    alpha_path = store_db_path(tmp_path, "lens.alpha", "main")
    beta_path = store_db_path(tmp_path, "lens.beta", "cache")
    assert reg_path.is_file()
    assert alpha_path.is_file()
    assert beta_path.is_file()

    if os.name == "posix":
        assert stat.S_IMODE(reg_path.stat().st_mode) == 0o600
        assert stat.S_IMODE(alpha_path.stat().st_mode) == 0o600
        assert stat.S_IMODE(alpha_path.parent.stat().st_mode) == 0o700

    # RegisteredStoreInfo and StoreCheckReport never expose filesystem paths.
    stores = layer.list_stores()
    assert {s.store_id for s in stores} == {
        "lens.plugins.lens.alpha.main",
        "lens.plugins.lens.beta.cache",
    }
    for info in stores:
        dumped = json.dumps(info.model_dump())
        assert str(tmp_path) not in dumped
        assert ".db" not in dumped


def test_record_link_event_kv_crud_cas_and_immutability(tmp_path: Path) -> None:
    layer = _register_alpha_and_beta(tmp_path)
    alpha = layer.for_plugin("lens.alpha")

    # LensRecord CRUD + CAS + structured query
    items = alpha.collection(SampleItem)
    a = items.create(SampleItem(title="Ship data layer", status="todo", priority=2, code="A1"))
    b = items.create(SampleItem(title="Audit boundary", status="done", priority=5, code="B1"))
    assert a.id.startswith("rec_")
    assert a.revision == 1
    assert items.get(a.id) == a

    updated = items.update(a.id, expected_revision=1, status="in_progress", priority=3)
    assert updated.revision == 2
    assert updated.status == "in_progress"
    assert updated.priority == 3

    with pytest.raises(RevisionConflictError) as conflict:
        items.update(a.id, expected_revision=1, status="done")
    assert conflict.value.expected_revision == 1
    assert conflict.value.actual_revision == 2

    found = items.query(
        filters=[Filter("priority", "gte", 3), Filter("title", "contains", "layer")],
        order_by=[OrderBy("priority", desc=True)],
    )
    assert [r.id for r in found] == [a.id]

    in_res = items.query(filters=[Filter("status", "in", ["done", "in_progress"])], order_by=[OrderBy("priority", desc=True)])
    assert [r.id for r in in_res] == [b.id, a.id]

    with pytest.raises(InvalidFilterError):
        Filter("status; DROP TABLE col_items", "eq", "todo")

    # LensLink CRUD + Ref
    links = alpha.collection(SampleLink)
    lnk = links.create(
        SampleLink(
            from_id=a.id,
            to=Ref(type="document", ref="docs/contracts/plugin-database.md", version="v1"),
            kind="documented_by",
            note="ratified spec",
        )
    )
    assert lnk.id.startswith("lnk_")
    by_to = links.query(filters=[Filter("to.ref", "prefix", "docs/contracts/")])
    assert [r.id for r in by_to] == [lnk.id]

    # LensEvent append-only + idempotency + DB-level immutability triggers
    events = alpha.collection(SampleEvent)
    e1 = events.append(
        SampleEvent(
            subject_kind="item",
            subject_id=a.id,
            kind="status_changed",
            by="alice",
            body="Moved to in_progress",
            payload={"from": "todo", "to": "in_progress"},
            idempotency_key="idem-1",
        )
    )
    e1_dup = events.append(
        SampleEvent(
            subject_kind="item",
            subject_id=a.id,
            kind="status_changed",
            by="alice",
            body="Duplicate ignored",
            idempotency_key="idem-1",
        )
    )
    assert e1_dup.id == e1.id
    with pytest.raises(ImmutableEventError):
        events.update(e1.id, expected_revision=1, body="tampered")
    with pytest.raises(ImmutableEventError):
        events.delete(e1.id)

    # Verify SQLite triggers themselves abort raw UPDATE/DELETE on LensEvent.
    raw_conn = sqlite3.connect(str(store_db_path(tmp_path, "lens.alpha", "main")))
    try:
        with pytest.raises(sqlite3.IntegrityError, match="immutable"):
            raw_conn.execute("UPDATE col_events SET body = 'hack' WHERE id = ?", (e1.id,))
        with pytest.raises(sqlite3.IntegrityError, match="immutable"):
            raw_conn.execute("DELETE FROM col_events WHERE id = ?", (e1.id,))
    finally:
        raw_conn.close()

    # LensKV
    prefs = alpha.kv("prefs")
    assert prefs.get("theme", "dark") == "dark"
    prefs.set("ui.theme", "light")
    prefs.set("ui.density", "compact")
    prefs.set("other", 42)
    assert prefs.get("ui.theme") == "light"
    assert prefs.list(prefix="ui.") == {"ui.density": "compact", "ui.theme": "light"}
    assert prefs.delete("ui.theme") is True
    assert prefs.delete("ui.theme") is False

    # Delete with CAS
    with pytest.raises(RevisionConflictError):
        items.delete(b.id, expected_revision=99)
    assert items.delete(b.id, expected_revision=1) is True
    assert items.get(b.id) is None


def test_extensions_where_ext_and_disable_preserves_data(tmp_path: Path) -> None:
    layer = _register_alpha_and_beta(tmp_path)
    alpha = layer.for_plugin("lens.alpha")
    beta = layer.for_plugin("lens.beta", actor="beta-agent")

    rec1 = alpha.collection(SampleItem).create(SampleItem(title="Task one"))
    rec2 = alpha.collection(SampleItem).create(SampleItem(title="Task two"))

    ext_handle = beta.extension(ProjectOverlay)
    attached = ext_handle.set(rec1.id, ProjectOverlay(projectId="proj-1", trackId="trk-9", priorityOverride=1))
    assert attached.entity_id == rec1.id
    assert attached.plugin_id == "lens.beta"
    assert attached.revision == 1

    # Hydrated record includes attached extension payload.
    loaded = alpha.collection(SampleItem).get(rec1.id)
    assert loaded is not None
    assert loaded.extensions["lens.beta"]["projectId"] == "proj-1"

    # Indexed extension query via where_ext finds only rec1.
    matched = alpha.collection(SampleItem).query(
        ext_filters=[where_ext("lens.beta", "projectId", eq="proj-1")]
    )
    assert [r.id for r in matched] == [rec1.id]

    # Non-extensible collection refuses extension attachment.
    class BadExt(LensExtension):
        __target_plugin__ = "lens.alpha"
        __target_collection__ = "private_notes"
        __target_store__ = "main"
        tag: str

    with pytest.raises(DataLayerError, match="not extensible"):
        beta.extension(BadExt).set(rec2.id, BadExt(tag="x"))

    # Disabling lens.alpha keeps product store data and extension rows intact.
    layer.set_plugin_state("lens.alpha", "disabled")
    assert alpha.collection(SampleItem).get(rec1.id) is not None
    assert ext_handle.get(rec1.id) is not None


def test_atomic_transaction_commit_and_rollback(tmp_path: Path) -> None:
    layer = _register_alpha_and_beta(tmp_path)
    alpha = layer.for_plugin("lens.alpha")

    with alpha.transaction(store="main") as tx:
        created = tx.collection(SampleItem).create(SampleItem(title="Atomic ok"))
        tx.collection(SampleEvent).append(
            SampleEvent(subject_kind="item", subject_id=created.id, kind="created", body="ok")
        )
        tx.kv("prefs").set("last_id", created.id)

    assert alpha.collection(SampleItem).get(created.id) is not None
    assert alpha.kv("prefs").get("last_id") == created.id

    with pytest.raises(RuntimeError, match="boom"):
        with alpha.transaction(store="main") as tx:
            tx.collection(SampleItem).create(SampleItem(title="Should rollback"))
            tx.kv("prefs").set("last_id", "rolled-back")
            raise RuntimeError("boom")

    assert [r.title for r in alpha.collection(SampleItem).list()] == ["Atomic ok"]
    assert alpha.kv("prefs").get("last_id") == created.id


def test_cross_plugin_access_exports_grants_and_immutable_audit_log(tmp_path: Path) -> None:
    layer = _register_alpha_and_beta(tmp_path)
    alpha = layer.for_plugin("lens.alpha")
    beta = layer.for_plugin("lens.beta", actor="beta-worker")
    gamma = layer.for_plugin("lens.gamma", actor="gamma-worker")

    created = alpha.collection(SampleItem).create(SampleItem(title="Shared item"))
    sid = plugin_store_id("lens.alpha", "main")

    # Export read allowed for beta, restricted export denied for gamma.
    assert beta.export("lens.alpha", "items.restricted").get(created.id) is not None
    with pytest.raises(DataAccessDeniedError):
        gamma.export("lens.alpha", "items.restricted")
    with pytest.raises(ExportNotFoundError):
        beta.export("lens.alpha", "missing.export")

    # Cross-plugin write allowed for beta (listed in writableBy), denied for gamma.
    beta.store(sid).collection(SampleItem).update(created.id, expected_revision=1, status="in_review")
    with pytest.raises(DataAccessDeniedError):
        gamma.store(sid).collection(SampleItem).update(created.id, expected_revision=2, status="done")

    # Explicit grant revocation blocks beta reads.
    layer.set_grant("lens.beta", sid, "read", False)
    with pytest.raises(DataAccessDeniedError):
        beta.export("lens.alpha", "items.all")

    # Audit log recorded cross-plugin operations and is immutable at SQLite level.
    audits = layer.list_audit_events(store_id=sid)
    assert any(a.caller_plugin == "lens.beta" and a.op == "update" for a in audits)
    assert any(a.caller_plugin == "lens.beta" and a.op == "export.get:items.restricted" for a in audits)

    reg_conn = sqlite3.connect(str(registry_db_path(tmp_path)))
    try:
        with pytest.raises(sqlite3.IntegrityError, match="immutable"):
            reg_conn.execute("DELETE FROM audit_log")
    finally:
        reg_conn.close()


def test_additive_migration_search_check_backup_and_headless(tmp_path: Path) -> None:
    layer = _register_alpha_and_beta(tmp_path)
    alpha = layer.for_plugin("lens.alpha")
    sid = plugin_store_id("lens.alpha", "main")

    rec = alpha.collection(SampleItem).create(SampleItem(title="Quantum banana report"))

    # Additive migration adds a new collection without dropping existing data.
    updated_decl = parse_manifest_data(
        "lens.alpha",
        _alpha_raw_data(extra_collections=[{"name": "bookmarks", "base": "LensRecord"}]),
        ["storage:data"],
    )
    assert updated_decl is not None
    infos = layer.register_manifest_data(updated_decl)
    assert infos[0].schema_version == 2
    assert alpha.collection(SampleItem).get(rec.id) is not None

    # Lens-wide search finds across stores without leaking paths.
    hits = layer.search("banana")
    assert len(hits) == 1
    assert hits[0].store_id == sid
    assert hits[0].id == rec.id

    # Integrity check and backup are audited.
    report = layer.check_store(sid, actor="operator")
    assert report.integrity_ok is True
    assert report.collections["items"] == 1
    assert report.schema_version == 2

    backup_dir = tmp_path / "backups"
    backup_name = layer.backup_store(sid, backup_dir, actor="operator")
    backup_file = backup_dir / backup_name
    assert backup_file.is_file()
    if os.name == "posix":
        assert stat.S_IMODE(backup_file.stat().st_mode) == 0o600

    # Headless opener reads the same registered store cleanly.
    headless = open_headless_data_layer(tmp_path)
    assert headless.for_plugin("lens.alpha").collection(SampleItem).get(rec.id) is not None

    # Kernel store registration uses lens.kernel.<slug>.db.
    kstore = StoreDecl(
        slug="audit-extra",
        store_id=kernel_store_id("audit-extra"),
        durability="product",
        collections=(CollectionDecl(name="entries", base="LensEvent"),),
    )
    kinfo = layer.register_kernel_store(kstore)
    assert kinfo.store_id == "lens.kernel.audit-extra"
    assert store_db_path(tmp_path, "core", "audit-extra").is_file()


def test_loader_auto_registers_and_gates_host_data(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    data_home = tmp_path / "data-home"
    plugins_dir = tmp_path / "plugins"
    monkeypatch.setenv("LENS_DATA_HOME", str(data_home))

    # Good plugin declaring storage:data + data block
    good_dir = plugins_dir / "lens.datatest"
    pkg_dir = good_dir / "datatest_pkg"
    pkg_dir.mkdir(parents=True)
    (good_dir / "lens-plugin.json").write_text(
        json.dumps(
            {
                "id": "lens.datatest",
                "name": "Data Test",
                "version": "0.1.0",
                "capabilities": ["storage:data"],
                "backend": {"kind": "python", "module": "datatest_pkg.backend"},
                "data": {
                    "stores": [
                        {
                            "slug": "main",
                            "durability": "product",
                            "collections": [{"name": "notes", "base": "LensRecord"}],
                        }
                    ]
                },
            }
        ),
        encoding="utf-8",
    )
    (pkg_dir / "__init__.py").write_text("", encoding="utf-8")
    (pkg_dir / "backend.py").write_text(
        """
from lens.plugin.data import LensRecord

class Note(LensRecord):
    __store__ = "main"
    __collection__ = "notes"
    text: str

def register(host):
    host.data.collection(Note).create(Note(text="auto-registered"))
""",
        encoding="utf-8",
    )

    # Bad plugin declaring data without storage:data fails the gate alone
    bad_dir = plugins_dir / "lens.badcap"
    bad_dir.mkdir(parents=True)
    (bad_dir / "lens-plugin.json").write_text(
        json.dumps(
            {
                "id": "lens.badcap",
                "name": "Bad Cap",
                "version": "0.1.0",
                "capabilities": [],
                "data": {
                    "stores": [
                        {
                            "slug": "main",
                            "durability": "product",
                            "collections": [{"name": "notes", "base": "LensRecord"}],
                        }
                    ]
                },
            }
        ),
        encoding="utf-8",
    )

    layer = DataLayer(data_home)
    reg = load_bundled_plugins(plugins_dir, data_layer=layer)
    good = reg.get("lens.datatest")
    bad = reg.get("lens.badcap")
    assert good is not None and good.ok is True
    assert bad is not None and bad.ok is False
    assert "storage:data" in (bad.error or "")

    # Store was created and populated during register(host).
    class Note(LensRecord):
        __store__ = "main"
        __collection__ = "notes"
        text: str

    notes = layer.for_plugin("lens.datatest").collection(Note).list()
    assert [n.text for n in notes] == ["auto-registered"]

    # BackendHost without storage:data refuses host.data.
    manifest_no_cap = PluginManifest.model_validate(
        {"id": "lens.nocap", "name": "No Cap", "version": "0.1.0", "capabilities": []}
    )
    host_no_cap = BackendHost(manifest_no_cap, data_layer=layer)
    with pytest.raises(PluginGateError, match="storage:data"):
        _ = host_no_cap.data


def test_shared_data_manifest_fixtures_in_python(tmp_path: Path) -> None:
    repo_root = Path(__file__).resolve().parents[6]
    fixtures_dir = repo_root / "src" / "plugin" / "schema" / "fixtures"
    data_fixtures = sorted(fixtures_dir.glob("*data*.json"))
    assert len(data_fixtures) >= 5

    for fixture_path in data_fixtures:
        fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
        plugin_dir = tmp_path / fixture["name"] / fixture["folder"]
        plugin_dir.mkdir(parents=True)
        (plugin_dir / "lens-plugin.json").write_text(json.dumps(fixture["raw"]), encoding="utf-8")
        if fixture["valid"]:
            loaded = load_manifest(plugin_dir)
            assert loaded.id == fixture["folder"]
        else:
            with pytest.raises(PluginGateError) as exc:
                load_manifest(plugin_dir)
            for expected in fixture.get("errorContains", []):
                assert expected in str(exc.value)


def test_search_grants_stale_export_kernel_writes_and_typed_updates(tmp_path: Path) -> None:
    from pydantic import BaseModel

    class NestedMeta(BaseModel):
        tag: str
        score: int

    class RichItem(LensRecord):
        __store__ = "main"
        __collection__ = "items"

        title: str
        meta: NestedMeta | None = None

    layer = _register_alpha_and_beta(tmp_path)
    alpha = layer.for_plugin("lens.alpha")
    beta = layer.for_plugin("lens.beta", actor="beta-worker")
    sid = plugin_store_id("lens.alpha", "main")

    # 1. Typed LensLink Ref update and nested BaseModel record patch serialize & persist cleanly.
    rec = alpha.collection(RichItem).create(
        RichItem(title="Searchable comet", meta=NestedMeta(tag="v1", score=1))
    )
    updated_rec = alpha.collection(RichItem).update(
        rec.id, expected_revision=1, meta=NestedMeta(tag="v2", score=9)
    )
    assert updated_rec.meta == NestedMeta(tag="v2", score=9)
    reloaded_rec = alpha.collection(RichItem).get(rec.id)
    assert reloaded_rec is not None and reloaded_rec.meta == NestedMeta(tag="v2", score=9)

    lnk = alpha.collection(SampleLink).create(
        SampleLink(
            from_id=rec.id,
            to=Ref(type="document", ref="old.md", version="v1"),
            kind="documented_by",
        )
    )
    updated_lnk = alpha.collection(SampleLink).update(
        lnk.id,
        expected_revision=1,
        to=Ref(type="document", ref="new.md", version="v2"),
    )
    assert updated_lnk.revision == 2
    assert updated_lnk.to == Ref(type="document", ref="new.md", version="v2")
    reloaded_lnk = alpha.collection(SampleLink).get(lnk.id)
    assert reloaded_lnk is not None
    assert reloaded_lnk.to == Ref(type="document", ref="new.md", version="v2")

    # 2. Cross-plugin search audits hits and respects read grant revocation.
    hits_before = beta.search("comet")
    assert len(hits_before) == 1 and hits_before[0].store_id == sid
    audits = layer.list_audit_events(store_id=sid, caller_plugin="lens.beta")
    assert any(a.op == "search" and rec.id in a.entity_ids for a in audits)

    # Obtain ExportReadHandle BEFORE revoking read grant; stale handle must fail after revocation.
    stale_export = beta.export("lens.alpha", "items.all")
    assert stale_export.get(rec.id) is not None
    layer.set_grant("lens.beta", sid, "read", False)
    assert beta.search("comet") == []
    with pytest.raises(DataAccessDeniedError):
        stale_export.get(rec.id)
    with pytest.raises(DataAccessDeniedError):
        stale_export.query()

    # 3. Cross-plugin transaction() checks write grants before acquiring write_session.
    layer.set_grant("lens.beta", sid, "write", False)
    with pytest.raises(DataAccessDeniedError):
        with beta.transaction(store_id=sid):
            pass

    # 4. Kernel stores fail closed on non-core writes unless explicitly listed in writable_by.
    kstore = StoreDecl(
        slug="kernel-ro",
        store_id=kernel_store_id("kernel-ro"),
        durability="product",
        collections=(CollectionDecl(name="items", base="LensRecord"),),
    )
    kinfo = layer.register_kernel_store(kstore)

    class KernelItem(LensRecord):
        __collection__ = "items"
        title: str

    with pytest.raises(DataAccessDeniedError):
        beta.store(kinfo.store_id).collection(KernelItem).create(KernelItem(title="forbid"))
    with pytest.raises(DataAccessDeniedError):
        with beta.transaction(store_id=kinfo.store_id):
            pass
    # Kernel itself can write freely.
    core_api = layer.for_plugin("lens.core")
    krec = core_api.store(kinfo.store_id).collection(KernelItem).create(KernelItem(title="ok"))
    assert krec.title == "ok"

    # 5. Extension hydration chunks >1000 entity_ids safely past SQLITE_MAX_VARIABLE_NUMBER.
    with alpha.transaction(store="main") as tx:
        col = tx.collection(RichItem)
        for idx in range(1050):
            col.create(RichItem(title=f"bulk-{idx}"))
    bulk_rows = alpha.collection(RichItem).list()
    assert len(bulk_rows) >= 1051
