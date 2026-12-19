"""Tests for T-1896 Slice 1: Lens storage standard (registry, swappable backend, retention, versioning, relational door)."""
from __future__ import annotations

import time
from pathlib import Path
from typing import Any

import pytest

from lens.plugin.data import (
    BackendUnavailableError,
    CollectionDecl,
    DataAccessDeniedError,
    DataLayer,
    FileDecl,
    LensRecord,
    PostgresDataBackend,
    StorageBackend,
    StoreDecl,
    create_storage_backend,
    is_kernel_compatible,
    parse_manifest_data,
    plugin_store_id,
)
from lens.plugin.gate import PluginGateError
from lens.plugin.generated_schema import schema_violation_for_raw


class _Note(LensRecord):
    __store__ = "notes"
    __collection__ = "notes"
    title: str
    body: str = ""


def test_manifest_storage_standard_fields_and_files(tmp_path: Path) -> None:
    raw_manifest = {
        "id": "lens.nexus",
        "name": "Nexus",
        "version": "0.1.0",
        "kernel": ">=1 <2",
        "capabilities": ["storage:data"],
        "data": {
            "stores": [
                {
                    "slug": "state",
                    "durability": "product",
                    "storageClass": "durable",
                    "retention": "keep",
                    "schemaVersion": 2,
                    "sharedAccess": "read",
                    "tables": ["asks", "read_marks", "approval_rules"],
                },
                {
                    "slug": "cache",
                    "durability": "rebuildable",
                    "storageClass": "cache",
                    "retention": "24h",
                    "collections": [
                        {"name": "snapshots", "base": "LensRecord", "retention": "24h", "vectorDim": 4},
                    ],
                },
            ],
            "files": [
                {
                    "name": "lens-transport.db",
                    "storageClass": "transport",
                    "retention": "24h",
                    "description": "Lens event lane transport over Nexus (no long-term Nexus storage).",
                }
            ],
        },
    }
    assert schema_violation_for_raw("lens.nexus", raw_manifest) is None

    decl = parse_manifest_data(
        "lens.nexus",
        raw_manifest["data"],
        raw_manifest["capabilities"],
        kernel_range=raw_manifest["kernel"],
    )
    assert decl is not None
    assert len(decl.stores) == 2
    assert decl.stores[0].tables == ("asks", "read_marks", "approval_rules")
    assert decl.stores[0].shared_access == "read"
    assert decl.stores[1].collections[0].vector_dim == 4
    assert len(decl.files) == 1
    assert decl.files[0].name == "lens-transport.db"

    layer = DataLayer(tmp_path)
    layer.register_manifest_data(decl)

    stores = layer.list_stores(owner_plugin="lens.nexus")
    assert [s.slug for s in stores] == ["cache", "state"]
    assert stores[0].storage_class == "cache"
    assert stores[0].retention == "24h"
    assert stores[1].tables == ["asks", "read_marks", "approval_rules"]
    assert stores[1].kernel_range == ">=1 <2"

    cols = layer.list_collections(owner_plugin="lens.nexus")
    col_names = {c.collection: c for c in cols}
    assert col_names["asks"].base == "relational"
    assert col_names["snapshots"].retention == "24h"
    assert col_names["snapshots"].vector_dim == 4

    files = layer.list_files(owner_plugin="lens.nexus")
    assert len(files) == 1
    assert files[0].name == "lens-transport.db"
    assert files[0].storage_class == "transport"

    # Invalid retention fails gate loudly.
    bad = dict(raw_manifest, data={"stores": [{"slug": "bad", "durability": "product", "retention": "forever", "tables": ["t"]}]})
    assert schema_violation_for_raw("lens.nexus", bad) is not None
    with pytest.raises(PluginGateError):
        parse_manifest_data("lens.nexus", bad["data"], ["storage:data"])


def test_swappable_backend_protocol_and_postgres_adapter(tmp_path: Path) -> None:
    sqlite_backend = create_storage_backend(tmp_path, backend="sqlite")
    assert isinstance(sqlite_backend, StorageBackend)
    assert sqlite_backend.backend_kind == "sqlite"
    assert sqlite_backend.implemented is True

    pg = create_storage_backend(tmp_path, backend="postgres", dsn="postgresql://user:pass@db.local:5432/lens")
    assert isinstance(pg, PostgresDataBackend)
    assert pg.backend_kind == "postgres"
    assert pg.implemented is False
    assert pg.fts_strategy == "tsvector"
    assert pg.vector_strategy == "pgvector"
    with pytest.raises(BackendUnavailableError, match="not implemented"):
        pg.list_stores()

    with pytest.raises(BackendUnavailableError, match="not implemented"):
        create_storage_backend(tmp_path, backend="postgres", dsn="")

    with pytest.raises(BackendUnavailableError, match="Unsupported"):
        create_storage_backend(tmp_path, backend="oracle")

    # Injecting a custom backend into DataLayer works with zero SQLite coupling.
    layer = DataLayer(tmp_path, backend=sqlite_backend)
    assert layer.backend_kind == "sqlite"


def test_vector_search_and_retention_pruning(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    emitted: list[dict[str, Any]] = []
    monkeypatch.setattr("lens.plugin.data.engine.emit_lens_nexus_event", lambda **kw: emitted.append(kw))

    layer = DataLayer(tmp_path)
    decl = parse_manifest_data(
        "lens.notes",
        {
            "stores": [
                {
                    "slug": "notes",
                    "durability": "product",
                    "retention": "keep",
                    "collections": [
                        {"name": "notes", "base": "LensRecord", "retention": "keep", "vectorDim": 3},
                        {"name": "ephemeral", "base": "LensRecord", "retention": "24h", "vectorDim": 3},
                    ],
                }
            ]
        },
        ["storage:data"],
        kernel_range=">=1 <2",
    )
    assert decl is not None
    layer.register_manifest_data(decl)

    api = layer.for_plugin("lens.notes")
    notes_col = api.collection(_Note, name="notes")
    eph_col = api.collection(_Note, name="ephemeral")

    n1 = notes_col.create(_Note(title="Storage architecture"))
    n2 = notes_col.create(_Note(title="Grocery list"))
    e1 = eph_col.create(_Note(title="Old cache entry"))
    e2 = eph_col.create(_Note(title="Fresh cache entry"))

    notes_col.upsert_vector(n1.id, [1.0, 0.0, 0.0], metadata={"tag": "arch"})
    notes_col.upsert_vector(n2.id, [0.0, 1.0, 0.0], metadata={"tag": "other"})
    eph_col.upsert_vector(e1.id, [1.0, 0.0, 0.0])

    # Wrong vector dimension is rejected.
    with pytest.raises(Exception, match="vectorDim"):
        notes_col.upsert_vector(n1.id, [1.0, 0.0])

    hits = notes_col.search_vectors([0.9, 0.1, 0.0], limit=2)
    assert [h.id for h in hits] == [n1.id, n2.id]
    assert hits[0].score > hits[1].score
    assert hits[0].metadata == {"tag": "arch"}

    # Backdate both n1 (keep) and e1 (24h) by 3 days via internal engine write_session.
    from lens.plugin.data.engine import _table_name

    old_ts = time.time() - (3 * 24 * 3600)
    sid = plugin_store_id("lens.notes", "notes")
    with layer._engine.write_session(sid) as conn:
        conn.execute(f"UPDATE {_table_name('LensRecord', 'notes')} SET updated_at = ? WHERE id = ?", (old_ts, n1.id))
        conn.execute(f"UPDATE {_table_name('LensRecord', 'ephemeral')} SET updated_at = ? WHERE id = ?", (old_ts, e1.id))

    report = layer.prune_retention(batch_size=50)
    assert report.rows_deleted == 1
    assert report.by_store == {sid: 1}
    # Keep collection row is NEVER deleted; fresh 24h row survives; expired 24h row + its vector are gone.
    assert notes_col.get(n1.id) is not None
    assert eph_col.get(e1.id) is None
    assert eph_col.get(e2.id) is not None
    assert eph_col.search_vectors([1.0, 0.0, 0.0]) == []
    assert any(e.get("event") == "data.retention.pruned" for e in emitted)


def test_kernel_version_reconcile_disables_out_of_range_and_preserves_data(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    emitted: list[dict[str, Any]] = []
    monkeypatch.setattr("lens.plugin.data.engine.emit_lens_nexus_event", lambda **kw: emitted.append(kw))

    assert is_kernel_compatible(">=1 <2", "1.0.0") is True
    assert is_kernel_compatible(">=1 <2", "1.9.4") is True
    assert is_kernel_compatible(">=1 <2", "2.0.0") is False
    assert is_kernel_compatible(">=2 <3", "1.0.0") is False

    layer = DataLayer(tmp_path)
    decl = parse_manifest_data(
        "lens.notes",
        {"stores": [{"slug": "notes", "durability": "product", "collections": [{"name": "notes", "base": "LensRecord"}]}]},
        ["storage:data"],
        kernel_range=">=1 <2",
    )
    assert decl is not None
    layer.register_manifest_data(decl)
    saved = layer.for_plugin("lens.notes").collection(_Note).create(_Note(title="Keep my data"))

    # Simulate Lens kernel upgrade to 2.0.0 -> plugin disabled, data preserved!
    disabled = layer.reconcile_kernel_version("2.0.0")
    assert disabled == ["lens.notes"]
    info = layer.list_stores(owner_plugin="lens.notes")[0]
    assert info.state == "disabled"
    assert layer.for_plugin("lens.notes").collection(_Note).get(saved.id) is not None
    assert any(e.get("event") == "data.plugin.version_mismatch" for e in emitted)


def test_relational_door_enforces_ownership_shared_access_and_migrations(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    emitted: list[dict[str, Any]] = []
    monkeypatch.setattr("lens.plugin.data.engine.emit_lens_nexus_event", lambda **kw: emitted.append(kw))

    layer = DataLayer(tmp_path)
    priv_info = layer.register_relational_store(
        "lens.alpha",
        "private",
        tables=("items",),
        shared_access="none",
    )
    shared_info = layer.register_relational_store(
        "lens.alpha",
        "shared",
        tables=("views",),
        shared_access="read",
    )

    alpha_priv = layer.for_plugin("lens.alpha").relational("private")
    ran = alpha_priv.migrate(
        2,
        lambda conn: conn.execute("CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, val TEXT)"),
    )
    assert ran is True
    assert alpha_priv.schema_version == 2
    # Idempotent re-run does not re-execute migration.
    assert alpha_priv.migrate(2, lambda _c: (_ for _ in ()).throw(AssertionError("should not rerun"))) is False
    assert any(e.get("event") == "data.store.migrated" for e in emitted)

    with alpha_priv.connect(mode="rw") as conn:
        conn.execute("INSERT INTO items (id, val) VALUES ('k1', 'secret')")

    alpha_shared = layer.for_plugin("lens.alpha").relational("shared")
    with alpha_shared.connect(mode="rw") as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS views (id TEXT PRIMARY KEY, val TEXT)")
        conn.execute("INSERT INTO views (id, val) VALUES ('v1', 'public')")

    # Non-owner beta is denied on private store (both rw and ro).
    beta_priv = layer.relational(priv_info.store_id, caller_plugin="lens.beta", actor="beta")
    with pytest.raises(DataAccessDeniedError):
        with beta_priv.connect(mode="ro"):
            pass
    with pytest.raises(DataAccessDeniedError):
        with beta_priv.connect(mode="rw"):
            pass

    # Non-owner beta CAN read shared_access='read' store (read-only enforced + audited), but CANNOT write.
    beta_shared = layer.relational(shared_info.store_id, caller_plugin="lens.beta", actor="beta")
    with pytest.raises(DataAccessDeniedError):
        with beta_shared.connect(mode="rw"):
            pass
    with beta_shared.connect(mode="ro") as conn:
        row = conn.execute("SELECT val FROM views WHERE id = 'v1'").fetchone()
        assert row[0] == "public"
        with pytest.raises(Exception):
            conn.execute("INSERT INTO views (id, val) VALUES ('v2', 'hack')")

    audits = layer.list_audit_events(store_id=shared_info.store_id, caller_plugin="lens.beta")
    assert any(a.op == "relational.open:ro" for a in audits)
    assert any(e.get("event") == "data.access_denied" for e in emitted)


def test_lens_nexus_manifest_declares_stores_and_transport_file(tmp_path: Path) -> None:
    from lens.plugin.manifest import load_manifest

    repo_root = Path(__file__).resolve().parents[6]
    manifest = load_manifest(repo_root / "plugins" / "lens.nexus")
    assert "storage:data" in manifest.capabilities
    decl = parse_manifest_data(
        manifest.id,
        manifest.data,
        manifest.capabilities,
        manifest.requires,
        kernel_range=manifest.kernel or "",
    )
    assert decl is not None
    layer = DataLayer(tmp_path)
    layer.register_manifest_data(decl)

    stores = {s.slug: s for s in layer.list_stores(owner_plugin="lens.nexus")}
    assert {
        "asks",
        "approval-rules",
        "read-marks",
        "submission-inspection",
        "chat-cache",
        "channel-history",
        "lane-history",
        "loops-schedule",
        "loops-worker",
        "loops-companion",
    }.issubset(stores.keys())

    # Lens Nexus plugin declares no long-term Nexus storage, only lens-transport.db.
    files = layer.list_files(owner_plugin="lens.nexus")
    assert [f.name for f in files] == ["lens-transport.db"]
    assert files[0].storage_class == "transport"
    assert files[0].retention == "24h"


def test_legacy_plugin_sqlite_adoption_preserves_data(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import sqlite3

    emitted: list[dict[str, Any]] = []
    monkeypatch.setattr("lens.plugin.data.engine.emit_lens_nexus_event", lambda **kw: emitted.append(kw))

    legacy_dir = tmp_path / "plugins" / "lens.nexus"
    legacy_dir.mkdir(parents=True, exist_ok=True)
    legacy_db = legacy_dir / "rail-read-marks.sqlite3"
    conn = sqlite3.connect(str(legacy_db))
    try:
        conn.execute("CREATE TABLE read_marks (k TEXT PRIMARY KEY, v TEXT)")
        conn.execute("INSERT INTO read_marks (k, v) VALUES ('chan:general', 'anchor-42')")
        conn.commit()
    finally:
        conn.close()

    layer = DataLayer(tmp_path)
    decl = parse_manifest_data(
        "lens.nexus",
        {
            "stores": [
                {
                    "slug": "read-marks",
                    "durability": "product",
                    "storageClass": "durable",
                    "retention": "keep",
                    "tables": ["read_marks"],
                }
            ]
        },
        ["storage:data"],
        kernel_range=">=1 <2",
    )
    assert decl is not None
    layer.register_manifest_data(decl)

    handle = layer.for_plugin("lens.nexus").relational("read-marks")
    with handle.connect(mode="ro") as adopted:
        row = adopted.execute("SELECT v FROM read_marks WHERE k = 'chan:general'").fetchone()
        assert row is not None and row[0] == "anchor-42"
    assert any(e.get("event") == "data.store.adopted" for e in emitted)


def test_no_direct_sqlite_connect_bypasses_repo_wide() -> None:
    """T-1896 CI conformance guard: every SQLite connection across Lens core,
    domains, and bundled plugins must flow through ``lens.plugin.data.engine``."""
    import re

    repo_root = Path(__file__).resolve().parents[6]
    offenders: list[str] = []
    pattern = re.compile(r"\bsqlite3\.connect\s*\(")
    roots = [
        repo_root / "plugins",
        repo_root / "src-tauri" / "src-python" / "lens",
    ]
    for root in roots:
        for py_file in root.rglob("*.py"):
            rel = py_file.relative_to(repo_root).as_posix()
            if "/tests/" in rel or rel.endswith("lens/plugin/data/engine.py"):
                continue
            for lineno, line in enumerate(py_file.read_text(encoding="utf-8").splitlines(), start=1):
                if "standalone-companion-only" in line:
                    continue
                if pattern.search(line):
                    offenders.append(f"{rel}:{lineno}")
    assert offenders == [], f"Direct sqlite3.connect bypasses found outside data engine: {offenders}"


def test_legacy_adoption_fail_closed_retry_and_concurrent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T-1896 r1: legacy adoption fails closed (keeps legacy file authoritative,
    never creates empty canonical DB), retries cleanly on next registration,
    and serializes concurrent adopters with unique staging files."""
    import os
    import sqlite3
    from concurrent.futures import ThreadPoolExecutor
    from lens.plugin.data.declarations import store_db_path

    emitted: list[dict[str, Any]] = []
    monkeypatch.setattr("lens.plugin.data.engine.emit_lens_nexus_event", lambda **kw: emitted.append(kw))

    legacy_dir = tmp_path / "plugins" / "lens.nexus"
    legacy_dir.mkdir(parents=True, exist_ok=True)
    legacy_db = legacy_dir / "rail-read-marks.sqlite3"
    conn = sqlite3.connect(str(legacy_db))
    try:
        conn.execute("CREATE TABLE read_marks (k TEXT PRIMARY KEY, v TEXT)")
        conn.execute("INSERT INTO read_marks (k, v) VALUES ('chan:ops', 'anchor-99')")
        conn.commit()
    finally:
        conn.close()

    decl = parse_manifest_data(
        "lens.nexus",
        {
            "stores": [
                {
                    "slug": "read-marks",
                    "durability": "product",
                    "storageClass": "durable",
                    "retention": "keep",
                    "tables": ["read_marks"],
                }
            ]
        },
        ["storage:data"],
        kernel_range=">=1 <2",
    )
    assert decl is not None
    canonical = store_db_path(tmp_path, "lens.nexus", "read-marks")

    # 1. Inject failure during adoption: must fail closed -> canonical NOT created,
    #    no stray temp files, legacy file stays authoritative so reads still see anchor-99.
    real_link = os.link
    monkeypatch.setattr(
        "lens.plugin.data.engine.os.link",
        lambda *_a, **_kw: (_ for _ in ()).throw(PermissionError("simulated link failure")),
    )
    monkeypatch.setattr(
        "lens.plugin.data.engine.os.replace",
        lambda *_a, **_kw: (_ for _ in ()).throw(PermissionError("simulated replace failure")),
    )
    layer = DataLayer(tmp_path)
    layer.register_manifest_data(decl)
    assert not canonical.exists(), "failed adoption must NOT create an empty canonical DB"
    assert not list(canonical.parent.glob("*.adopt.*.tmp"))
    assert any(e.get("event") == "data.store.adopt_failed" for e in emitted)

    # Legacy data remains readable through BackendHost.data!
    handle = layer.for_plugin("lens.nexus").relational("read-marks")
    with handle.connect(mode="ro") as conn_ro:
        assert conn_ro.execute("SELECT v FROM read_marks WHERE k = 'chan:ops'").fetchone()[0] == "anchor-99"

    # 2. Clear failure and re-register: adoption retries, verifies integrity, promotes canonical.
    emitted.clear()
    monkeypatch.setattr("lens.plugin.data.engine.os.link", real_link)
    layer.register_manifest_data(decl)
    assert canonical.is_file()
    assert not list(canonical.parent.glob("*.adopt.*.tmp"))
    assert any(e.get("event") == "data.store.adopted" for e in emitted)
    handle2 = layer.for_plugin("lens.nexus").relational("read-marks")
    with handle2.connect(mode="ro") as conn_ro2:
        assert conn_ro2.execute("SELECT v FROM read_marks WHERE k = 'chan:ops'").fetchone()[0] == "anchor-99"

    # 3. Concurrent adoption across 6 threads on a second legacy store: serialized, no clobber, 1 adopt event.
    emitted.clear()
    rules_legacy = legacy_dir / "approval-rules.sqlite3"
    rconn = sqlite3.connect(str(rules_legacy))
    try:
        rconn.execute("CREATE TABLE rules (id TEXT PRIMARY KEY, label TEXT)")
        rconn.executemany("INSERT INTO rules (id, label) VALUES (?, ?)", [(f"r-{i}", f"rule-{i}") for i in range(10)])
        rconn.commit()
    finally:
        rconn.close()

    rules_decl = parse_manifest_data(
        "lens.nexus",
        {
            "stores": [
                {
                    "slug": "approval-rules",
                    "durability": "product",
                    "storageClass": "durable",
                    "retention": "keep",
                    "tables": ["rules"],
                }
            ]
        },
        ["storage:data"],
        kernel_range=">=1 <2",
    )
    assert rules_decl is not None

    def _register_once(_idx: int) -> str:
        res = layer.register_manifest_data(rules_decl)
        return res[0].store_id

    with ThreadPoolExecutor(max_workers=6) as pool:
        sids = list(pool.map(_register_once, range(6)))
    assert len(set(sids)) == 1
    rules_canonical = store_db_path(tmp_path, "lens.nexus", "approval-rules")
    assert rules_canonical.is_file()
    assert not list(rules_canonical.parent.glob("*.adopt.*.tmp"))
    adopted_events = [e for e in emitted if e.get("event") == "data.store.adopted"]
    assert len(adopted_events) == 1
    with layer.for_plugin("lens.nexus").relational("approval-rules").connect(mode="ro") as check_conn:
        assert check_conn.execute("SELECT COUNT(*) FROM rules").fetchone()[0] == 10


def test_shared_write_requires_explicit_grant(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T-1896 r1: non-owner writes on a shared_access='read_write' store MUST be
    denied when no grant row exists, allowed only after explicit grant=True, and
    denied again when revoked."""
    emitted: list[dict[str, Any]] = []
    monkeypatch.setattr("lens.plugin.data.engine.emit_lens_nexus_event", lambda **kw: emitted.append(kw))

    layer = DataLayer(tmp_path)
    info = layer.register_relational_store(
        "lens.alpha",
        "collab",
        tables=("items",),
        shared_access="read_write",
    )
    with layer.for_plugin("lens.alpha").relational("collab").connect(mode="rw") as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, val TEXT)")

    beta = layer.relational(info.store_id, caller_plugin="lens.beta", actor="beta")
    # 1. Absent grant row -> DENIED!
    with pytest.raises(DataAccessDeniedError, match="explicit write grant"):
        with beta.connect(mode="rw"):
            pass
    assert any(
        e.get("event") == "data.access_denied" and e.get("data", {}).get("reason") == "missing_grant"
        for e in emitted
    )

    # 2. Explicit grant -> ALLOWED and audited!
    layer.set_grant("lens.beta", info.store_id, "write", True)
    with beta.connect(mode="rw") as conn:
        conn.execute("INSERT INTO items (id, val) VALUES ('i1', 'granted')")
    with layer.for_plugin("lens.alpha").relational("collab").connect(mode="ro") as rconn:
        assert rconn.execute("SELECT val FROM items WHERE id = 'i1'").fetchone()[0] == "granted"

    # 3. Revoked grant -> DENIED again!
    layer.set_grant("lens.beta", info.store_id, "write", False)
    with pytest.raises(DataAccessDeniedError):
        with beta.connect(mode="rw"):
            pass


def test_asks_bind_and_first_read_off_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T-1896 r1: lens.nexus register(host) binds lens.nexus/asks to its canonical
    BackendHost.data store (no store_rebind conflict), preserves adopted legacy asks
    on first asks_list read, and executes SQLite init/prune/read off the asyncio loop."""
    import asyncio
    import json
    import sqlite3
    import sys
    from lens.bus import LaneBus
    from lens.bus.declarations import parse_manifest_lanes
    from lens.plugin.host import BackendHost
    from lens.plugin.manifest import load_manifest
    from lens.runtime.command import _REGISTRY

    repo_root = Path(__file__).resolve().parents[6]
    nexus_dir = repo_root / "plugins" / "lens.nexus"
    if str(nexus_dir) not in sys.path:
        sys.path.insert(0, str(nexus_dir))

    # Seed a legacy asks.sqlite3 with one open ask before plugin registration.
    legacy_dir = tmp_path / "plugins" / "lens.nexus"
    legacy_dir.mkdir(parents=True, exist_ok=True)
    legacy_asks = legacy_dir / "asks.sqlite3"
    now_ms = int(time.time() * 1000)
    record = {
        "askKey": "http://127.0.0.1:4100|a_1|s_1|req_1",
        "requestId": "req_1",
        "gatewayUrl": "http://127.0.0.1:4100",
        "agentId": "a_1",
        "sessionId": "s_1",
        "method": "session/request_permission",
        "kind": "permission",
        "state": "open",
        "createdAtMs": now_ms,
    }
    lconn = sqlite3.connect(str(legacy_asks))
    try:
        lconn.execute(
            """
            CREATE TABLE asks (
                ask_key TEXT PRIMARY KEY,
                gateway_url TEXT NOT NULL,
                agent_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                request_id TEXT NOT NULL,
                state TEXT NOT NULL,
                body TEXT NOT NULL,
                last_seq INTEGER NOT NULL DEFAULT 0,
                updated_ms INTEGER NOT NULL,
                settled_ms INTEGER
            )
            """
        )
        lconn.execute(
            "INSERT INTO asks VALUES (?, ?, ?, ?, ?, 'open', ?, 1, ?, NULL)",
            (
                record["askKey"],
                record["gatewayUrl"],
                record["agentId"],
                record["sessionId"],
                record["requestId"],
                json.dumps(record),
                now_ms,
            ),
        )
        lconn.commit()
    finally:
        lconn.close()

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    manifest = load_manifest(nexus_dir)
    bus = LaneBus(tmp_path, deliver="sync")
    layer = DataLayer(tmp_path)
    saved_registry = dict(_REGISTRY)
    try:
        lanes, uses = parse_manifest_lanes(manifest.id, manifest.lanes, manifest.lane_uses)
        bus.registry.register(manifest.id, lanes, uses)
        decl = parse_manifest_data(
            manifest.id,
            manifest.data,
            manifest.capabilities,
            manifest.requires,
            kernel_range=manifest.kernel or "",
        )
        assert decl is not None
        layer.register_manifest_data(decl)

        host = BackendHost(manifest, lane_bus=bus, data_layer=layer)
        host._data_registered = True

        from lens_nexus_plugin import backend as nexus_backend_mod
        from lens_nexus_plugin.asks import AsksLedger, LANE_ASKS

        # Clear nexus.* wires so register(host) can bind cleanly in isolation.
        for k in [k for k in _REGISTRY if k.startswith("nexus.")]:
            _REGISTRY.pop(k, None)

        nexus_backend_mod.register(host)
        bound = bus.bound_store(LANE_ASKS)
        assert bound is not None
        assert bound.name == "lens.plugins.lens.nexus.asks.db"

        # Wrap AsksLedger.__init__ with a small sleep to prove asks_list runs it off the event loop!
        real_init = AsksLedger.__init__
        init_thread_ids: list[int] = []

        def _slow_init(self, *args, **kwargs):
            import threading as _th

            init_thread_ids.append(_th.get_ident())
            time.sleep(0.05)
            return real_init(self, *args, **kwargs)

        monkeypatch.setattr(AsksLedger, "__init__", _slow_init)

        # Invoke the registered nexus.asks_list command asynchronously and verify loop stays responsive.
        async def _call() -> tuple[Any, int, int]:
            import threading as _th

            loop_tid = _th.get_ident()
            ticks = 0
            done = asyncio.Event()

            async def _hb() -> None:
                nonlocal ticks
                while not done.is_set():
                    ticks += 1
                    await asyncio.sleep(0.005)

            hb = asyncio.create_task(_hb())
            try:
                from lens.runtime.command import dispatch

                res = await dispatch("nexus.asks_list", {"afterSeq": 0}, object())
            finally:
                done.set()
                await hb
            return res, ticks, loop_tid

        res, ticks, loop_tid = asyncio.run(_call())
        dumped = res.model_dump(by_alias=True) if hasattr(res, "model_dump") else res
        assert len(dumped["records"]) == 1
        assert dumped["records"][0]["requestId"] == "req_1"
        assert init_thread_ids and init_thread_ids[0] != loop_tid
        assert ticks >= 2
    finally:
        _REGISTRY.clear()
        _REGISTRY.update(saved_registry)
        bus.close()


def _seed_legacy_read_marks(tmp_path: Path, value: str = "anchor-99") -> tuple[Path, Path, Any]:
    import sqlite3
    from lens.plugin.data.declarations import store_db_path

    legacy_dir = tmp_path / "plugins" / "lens.nexus"
    legacy_dir.mkdir(parents=True, exist_ok=True)
    legacy_db = legacy_dir / "rail-read-marks.sqlite3"
    conn = sqlite3.connect(str(legacy_db))
    try:
        conn.execute("CREATE TABLE read_marks (k TEXT PRIMARY KEY, v TEXT)")
        conn.execute("INSERT INTO read_marks (k, v) VALUES ('chan:ops', ?)", (value,))
        conn.commit()
    finally:
        conn.close()

    decl = parse_manifest_data(
        "lens.nexus",
        {
            "stores": [
                {
                    "slug": "read-marks",
                    "durability": "product",
                    "storageClass": "durable",
                    "retention": "keep",
                    "tables": ["read_marks"],
                }
            ]
        },
        ["storage:data"],
        kernel_range=">=1 <2",
    )
    assert decl is not None
    canonical = store_db_path(tmp_path, "lens.nexus", "read-marks")
    return legacy_db, canonical, decl


def test_adoption_publication_final_on_cleanup_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T-1896 r2/r3 probe 1: once os.link publishes canonical, publication is final —
    a post-publish staging unlink failure logs adopt_cleanup_failed, renames legacy to
    <name>.migrated, and NEVER reverts back to the legacy path."""
    emitted: list[dict[str, Any]] = []
    monkeypatch.setattr("lens.plugin.data.engine.emit_lens_nexus_event", lambda **kw: emitted.append(kw))
    legacy_db, canonical, decl = _seed_legacy_read_marks(tmp_path)

    real_unlink = Path.unlink

    def fail_cleanup_once(path: Path, *args: Any, **kwargs: Any) -> None:
        if ".adopt." in path.name and canonical.exists():
            monkeypatch.setattr(Path, "unlink", real_unlink)
            raise OSError("cleanup failed after successful link")
        return real_unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", fail_cleanup_once)

    layer = DataLayer(tmp_path)
    layer.register_manifest_data(decl)
    assert canonical.exists()
    assert not legacy_db.exists()
    assert legacy_db.with_name(f"{legacy_db.name}.migrated").exists()
    assert any(e.get("event") == "data.store.adopt_cleanup_failed" for e in emitted)
    assert any(e.get("event") == "data.store.legacy_renamed" for e in emitted)
    assert any(e.get("event") == "data.store.adopted" for e in emitted)

    with layer.for_plugin("lens.nexus").relational("read-marks").connect(mode="rw") as db:
        db.execute("UPDATE read_marks SET v = 'new'")
        db.commit()

    other = DataLayer(tmp_path)
    other.register_manifest_data(decl)
    with other.for_plugin("lens.nexus").relational("read-marks").connect(mode="ro") as db:
        assert db.execute("SELECT v FROM read_marks").fetchone()[0] == "new"


def test_stale_engine_reresolves_after_startup_adoption(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T-1896 r2/r3 probe 2: if engine A fell back after a transient publish failure and
    engine B later adopts and renames legacy -> .migrated, engine A re-resolves stale
    cached paths (both new and pre-held handles) to canonical on open."""
    import os

    emitted: list[dict[str, Any]] = []
    monkeypatch.setattr("lens.plugin.data.engine.emit_lens_nexus_event", lambda **kw: emitted.append(kw))
    legacy_db, canonical, decl = _seed_legacy_read_marks(tmp_path)

    layer = DataLayer(tmp_path)
    with monkeypatch.context() as m:
        def _fail(*args: Any, **kwargs: Any) -> None:
            raise PermissionError("transient")

        m.setattr(os, "link", _fail)
        m.setattr(os, "replace", _fail)
        layer.register_manifest_data(decl)
    assert not canonical.exists()
    assert legacy_db.exists()

    preheld_handle = layer.for_plugin("lens.nexus").relational("read-marks")

    other = DataLayer(tmp_path)
    outcomes = other.adopt_legacy_stores_at_startup()
    assert outcomes.get("lens.nexus/read-marks") == "adopted"
    # Second startup call on same engine is a no-op (runs once).
    assert other.adopt_legacy_stores_at_startup() == {}
    other.register_manifest_data(decl)
    assert canonical.exists()
    assert not legacy_db.exists()
    assert legacy_db.with_name(f"{legacy_db.name}.migrated").exists()

    with layer.for_plugin("lens.nexus").relational("read-marks").connect(mode="rw") as db:
        db.execute("UPDATE read_marks SET v = 'new'")
        db.commit()
    assert any(e.get("event") == "data.store.path_refreshed" for e in emitted)

    with other.for_plugin("lens.nexus").relational("read-marks").connect(mode="ro") as db:
        assert db.execute("SELECT v FROM read_marks").fetchone()[0] == "new"

    with preheld_handle.connect(mode="rw") as db:
        db.execute("UPDATE read_marks SET v = 'new-via-preheld'")
        db.commit()
    with other.for_plugin("lens.nexus").relational("read-marks").connect(mode="ro") as db:
        assert db.execute("SELECT v FROM read_marks").fetchone()[0] == "new-via-preheld"


def test_refuses_adoption_while_legacy_open_and_preserves_pragmas_and_queued_writes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T-1896 r3 probes 3 & 5 (Tester's test_legacy_reader + test_queued rewritten for
    startup-once exclusive adoption):
    - When another connection/process holds the legacy DB open, adoption refuses
      immediately (reason=legacy_in_use) without creating canonical or renaming legacy.
    - The open legacy connection still serves SELECT, PRAGMA table_info, and UPDATE
      (no live authorizer fence breaking read-only pragmas or splitting writes).
    - Once the legacy connection closes, the next startup adoption captures the
      committed 'queued' update in canonical and renames legacy -> <name>.migrated.
    """
    import os
    import sqlite3

    emitted: list[dict[str, Any]] = []
    monkeypatch.setattr("lens.plugin.data.engine.emit_lens_nexus_event", lambda **kw: emitted.append(kw))
    legacy_db, canonical, decl = _seed_legacy_read_marks(tmp_path)

    # Simulate Engine A on legacy fallback holding an open connection (WAL mode).
    layer = DataLayer(tmp_path)
    with monkeypatch.context() as m:
        def _fail(*args: Any, **kwargs: Any) -> None:
            raise PermissionError("transient")

        m.setattr(os, "link", _fail)
        m.setattr(os, "replace", _fail)
        layer.register_manifest_data(decl)
    assert not canonical.exists()

    with layer.for_plugin("lens.nexus").relational("read-marks").connect(mode="rw") as db:
        # Another process/engine attempts startup adoption while db is open -> MUST REFUSE!
        other = DataLayer(tmp_path)
        outcomes = other.adopt_legacy_stores_at_startup()
        assert outcomes.get("lens.nexus/read-marks") == "deferred"
        assert not canonical.exists()
        assert legacy_db.exists()
        assert any(
            e.get("event") == "data.store.adopt_failed"
            and e.get("data", {}).get("reason") == "legacy_in_use"
            for e in emitted
        )

        # Open legacy connection still works cleanly for SELECT, PRAGMA table_info, and UPDATE.
        assert db.execute("SELECT v FROM read_marks").fetchone()[0] == "anchor-99"
        assert db.execute("PRAGMA table_info(read_marks)").fetchall()
        db.execute("UPDATE read_marks SET v = 'queued'")
        db.commit()

    # Now no connection holds legacy_db open -> startup adoption succeeds and preserves 'queued'.
    final_layer = DataLayer(tmp_path)
    final_outcomes = final_layer.adopt_legacy_stores_at_startup()
    assert final_outcomes.get("lens.nexus/read-marks") == "adopted"
    assert canonical.exists()
    assert not legacy_db.exists()
    migrated = legacy_db.with_name(f"{legacy_db.name}.migrated")
    assert migrated.exists()
    with sqlite3.connect(str(canonical)) as check:
        assert check.execute("SELECT v FROM read_marks").fetchone()[0] == "queued"


def test_migrated_rollback_copy_stays_writable_for_downgrade(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T-1896 r3 probe 4 (Tester's test_downgrade rewritten for .migrated rename design):
    After adoption, legacy is renamed to <name>.migrated with NO read-only chmod.
    A downgrade that restores <name>.migrated back to the legacy path can read and
    write it immediately without OperationalError."""
    import os
    import sqlite3

    emitted: list[dict[str, Any]] = []
    monkeypatch.setattr("lens.plugin.data.engine.emit_lens_nexus_event", lambda **kw: emitted.append(kw))
    legacy_db, canonical, decl = _seed_legacy_read_marks(tmp_path)
    orig_mode = legacy_db.stat().st_mode & 0o777

    layer = DataLayer(tmp_path)
    outcomes = layer.adopt_legacy_stores_at_startup()
    assert outcomes.get("lens.nexus/read-marks") == "adopted"
    layer.register_manifest_data(decl)

    migrated = legacy_db.with_name(f"{legacy_db.name}.migrated")
    assert canonical.exists()
    assert not legacy_db.exists()
    assert migrated.exists()
    assert (migrated.stat().st_mode & 0o777) == orig_mode
    assert os.access(migrated, os.W_OK)

    # Downgrade restores the .migrated rollback copy back to legacy path and writes to it.
    os.rename(migrated, legacy_db)
    with sqlite3.connect(str(legacy_db)) as old:
        old.execute("UPDATE read_marks SET v = 'changed'")
        old.commit()
        assert old.execute("SELECT v FROM read_marks").fetchone()[0] == "changed"


