"""Actual-binding append receipts plus injected native-boundary failures."""
from copy import deepcopy
import importlib
from types import SimpleNamespace

import pactree
import pytest


def module():
    name = "lens_nexus_plugin.pact.append_writer"
    assert importlib.util.find_spec(name) is not None, "bounded append adapter is missing"
    return importlib.import_module(name)


def rows(row_id="r1", text="hello", role="user"):
    return [{"row_id": row_id, "role": role,
             "parts": [{"componentType": "text_content", "content": text}],
             "aux": {"source_row_id": row_id, "when_ms": 123}}]


class InjectedError(Exception):
    def __init__(self, category, actual=None):
        super().__init__(category)
        self.category = category
        self.actual = actual


class EngineProxy:
    PACT_APPEND_CAPABILITY = "pact.append.v1"

    def __init__(self, fault=None, mutate_receipt=None, changed_identity=False):
        self.fault = fault
        self.mutate_receipt = mutate_receipt
        self.changed_identity = changed_identity
        self.opens = 0
        self.requests = []

    def open_handle(self, *args, **kwargs):
        return pactree.open_handle(*args, **kwargs)

    def open_append_writer(self, *args, **kwargs):
        assert kwargs == {"branch_id": "main", "derived_depth": True}
        self.opens += 1
        native = pactree.open_append_writer(*args, **kwargs)
        owner = self

        class WriterProxy:
            def __getattr__(self, key):
                return getattr(native, key)

            def version(self):
                value = native.version()
                if owner.changed_identity and owner.opens > 1:
                    value["file_identity"] = "a" * 64
                return value

            def append_batch(self, request):
                owner.requests.append(deepcopy(request))
                if owner.fault:
                    owner.fault(native, request, len(owner.requests))
                result = native.append_batch(request)
                if owner.mutate_receipt:
                    owner.mutate_receipt(result)
                return result

        return WriterProxy()


def test_lazy_open_requires_capability(tmp_path):
    path = tmp_path / "missing.pact"
    writer = module().AppendWriter(path, engine=SimpleNamespace())
    assert not path.exists()
    with pytest.raises(Exception, match="capability|unavailable"):
        writer.append("a", rows(), "c1")
    assert not path.exists()


def test_actual_roundtrip_null_receipt_and_read_only_cursor(tmp_path):
    path = tmp_path / "session.pact"
    writer = module().AppendWriter(path)
    assert not path.exists()
    assert writer.latest_receipt() is None
    receipt = writer.append("a", rows(), None)
    assert receipt["batch_id"] == "a"
    assert receipt["row_ids"] == ["r1"]
    assert writer.latest_receipt() == receipt
    assert writer.checkpoint() is None
    writer.close()
    assert module().native_cursor(path) == receipt
    reader = pactree.open_handle(path)
    try:
        assert reader.info()["revision"] == 1
        assert any(row.get("role") == "user" for row in reader.stream()["rows"])
    finally:
        reader.close()


def test_restart_exact_old_batch_retry_uses_original_predecessor(tmp_path):
    path = tmp_path / "session.pact"
    writer = module().AppendWriter(path)
    first = writer.append("a", rows(), "c1")
    writer.append("b", rows("r2"), "c2")
    writer.close()
    reopened = module().AppendWriter(path)
    assert reopened.append("a", rows(), "c1") == first
    assert reopened.checkpoint() == "c2"
    reopened.close()


def test_derived_depth_upgrade_keeps_receipts_and_indexed_depths(tmp_path):
    path = tmp_path / "session.pact"
    old_rows = rows("old-user") + rows("old-agent", "old answer", "assistant")
    native = pactree.open_append_writer(path, derived_depth=False)
    old_receipt = native.append_batch({
        "source": "lens", "batch_id": "old", "messages": old_rows,
        "expected": native.version(), "previous_checkpoint": None, "checkpoint": "c1",
    })["receipt"]
    native.close()

    writer = module().AppendWriter(path, engine=EngineProxy())
    assert writer.latest_receipt() == old_receipt
    new_rows = rows("new-user") + rows("new-agent", "new answer", "assistant")
    receipt = writer.append("new", new_rows, "c2")
    writer.close()

    reopened = module().AppendWriter(path, engine=EngineProxy())
    assert reopened.append("old", old_rows, "c1") == old_receipt
    assert reopened.latest_receipt() == receipt
    assert reopened.checkpoint() == "c2"
    reopened.close()
    with pactree.open_handle(path) as reader:
        page = reader.stream(mode="message_surface", direction="before", limit=10)
        assert len(page["rows"]) == 4
        for index, row in enumerate(page["rows"]):
            assert row["payload"]["pact_depth"] == 3 - index
            assert all(child["pact_depth"] == 3 - index
                       for child in row["payload"]["children"])
        assert page["rows"][-1]["payload"]["children"][0]["content"] == "new answer"


def test_same_ids_changed_content_is_not_durable(tmp_path):
    writer = module().AppendWriter(tmp_path / "session.pact")
    writer.append("a", rows(), "c1")
    with pytest.raises(Exception):
        writer.append("a", rows(text="changed"), "c1")
    with pytest.raises(Exception, match="pending|unresolved|predecessor"):
        writer.append("b", rows("r2"), "c2")
    assert writer.checkpoint() == "c1"
    writer.close()


def test_invalid_row_keeps_whole_batch_and_blocks_successor(tmp_path):
    writer = module().AppendWriter(tmp_path / "session.pact")
    batch = rows() + rows("bad", role="invalid")
    with pytest.raises(Exception):
        writer.append("a", batch, "c1")
    with pytest.raises(Exception):
        writer.append("a", rows(), "c1")
    with pytest.raises(Exception, match="pending|unresolved|predecessor"):
        writer.append("b", rows("r2"), "c2")
    assert writer.latest_receipt() is None
    writer.close()


@pytest.mark.parametrize("committed", [True, False])
def test_lost_outcome_reopens_then_exactly_retries(tmp_path, committed):
    def fault(native, request, count):
        if count == 1:
            if committed:
                native.append_batch(request)
            raise InjectedError("outcome_unknown")
    engine = EngineProxy(fault=fault)
    writer = module().AppendWriter(tmp_path / "session.pact", engine=engine)
    receipt = writer.append("a", rows(), "c1")
    assert receipt["checkpoint"] == "c1"
    assert engine.opens == 2
    assert len(engine.requests) == 2
    requests = [{k: v for k, v in request.items() if k != "expected"}
                for request in engine.requests]
    assert requests[0] == requests[1]
    assert writer.latest_receipt() == receipt
    writer.close()


def test_lost_outcome_changed_file_identity_never_retries(tmp_path):
    engine = EngineProxy(fault=lambda *args: (_ for _ in ()).throw(
        InjectedError("outcome_unknown")), changed_identity=True)
    writer = module().AppendWriter(tmp_path / "session.pact", engine=engine)
    with pytest.raises(Exception, match="identity|file"):
        writer.append("a", rows(), "c1")
    assert len(engine.requests) == 1
    writer.close()


@pytest.mark.parametrize("same_source", [False, True])
def test_conflict_only_refreshes_expected_when_source_receipt_unchanged(tmp_path, same_source):
    def fault(native, request, count):
        if count == 1:
            other = {**deepcopy(request), "source": "lens" if same_source else "other",
                     "batch_id": "interloper", "checkpoint": None,
                     "messages": rows("interloper")}
            native.append_batch(other)
            raise InjectedError("conflict", native.version())
    engine = EngineProxy(fault=fault)
    writer = module().AppendWriter(tmp_path / "session.pact", engine=engine)
    if same_source:
        with pytest.raises(Exception):
            writer.append("a", rows(), "c1")
        assert len(engine.requests) == 1
        assert writer.latest_receipt()["batch_id"] == "interloper"
    else:
        assert writer.append("a", rows(), "c1")["batch_id"] == "a"
        assert len(engine.requests) == 2
        assert engine.requests[0]["previous_checkpoint"] is None
        assert engine.requests[1]["previous_checkpoint"] is None
        assert engine.requests[0]["expected"] != engine.requests[1]["expected"]
    writer.close()


@pytest.mark.parametrize("category", ["invalid_input", "unsupported_semantics",
    "idempotency_conflict", "corrupt", "format_limit", "resource_unavailable", "rejected_io"])
def test_native_errors_remain_errors_without_row_dropping(tmp_path, category):
    engine = EngineProxy(fault=lambda *args: (_ for _ in ()).throw(InjectedError(category)))
    writer = module().AppendWriter(tmp_path / "session.pact", engine=engine)
    with pytest.raises(InjectedError):
        writer.append("a", rows(), "c1")
    with pytest.raises(Exception):
        writer.append("b", rows("r2"), "c2")
    assert len(engine.requests) == 1
    assert writer.latest_receipt() is None
    writer.close()


@pytest.mark.parametrize("field,value", [
    ("source", "foreign"), ("batch_id", "foreign"), ("checkpoint", "wrong"),
    ("row_ids", ["r2", "r1"]), ("request_digest", "bogus"),
    ("version", {"file_identity": "b" * 64, "branch_id": "main", "generation": 2, "revision": 1}),
])
def test_malformed_receipt_does_not_settle_pending_batch(tmp_path, field, value):
    engine = EngineProxy(mutate_receipt=lambda outcome: outcome["receipt"].update({field: value}))
    writer = module().AppendWriter(tmp_path / "session.pact", engine=engine)
    with pytest.raises(Exception):
        writer.append("a", rows(), "c1")
    with pytest.raises(Exception, match="pending|unresolved|predecessor"):
        writer.append("b", rows("r2"), "c2")
    assert len(engine.requests) == 1
    writer.close()


def test_unknown_retry_budget_is_bounded_and_batch_remains_frozen(tmp_path):
    engine = EngineProxy(fault=lambda *args: (_ for _ in ()).throw(InjectedError("outcome_unknown")))
    writer = module().AppendWriter(tmp_path / "session.pact", engine=engine)
    batch = rows()
    with pytest.raises(Exception):
        writer.append("a", batch, "c1")
    assert 1 < len(engine.requests) <= 3
    batch[0]["parts"][0]["content"] = "mutated"
    with pytest.raises(Exception):
        writer.append("a", batch, "c1")
    assert len(engine.requests) <= 3
    writer.close()


def test_read_only_cursor_scans_beyond_first_page(tmp_path):
    path = tmp_path / "session.pact"
    writer = pactree.open_append_writer(path)
    receipt = writer.append_batch({"source": "lens", "batch_id": "a",
        "expected": writer.version(), "previous_checkpoint": None,
        "checkpoint": "c1", "messages": rows()})["receipt"]
    for index in range(90):
        writer.append_batch({"source": "other", "batch_id": f"b{index}",
            "expected": writer.version(), "previous_checkpoint": None,
            "checkpoint": None, "messages": rows(f"other{index}")})
    writer.close()
    assert module().native_cursor(path) == receipt


def test_read_only_cursor_never_creates_missing_file(tmp_path):
    path = tmp_path / "absent.pact"
    assert module().native_cursor(path) is None
    assert not path.exists()


def test_open_failure_still_retains_the_first_batch(tmp_path):
    engine = EngineProxy()
    engine.PACT_APPEND_CAPABILITY = "wrong"
    writer = module().AppendWriter(tmp_path / "session.pact", engine=engine)
    with pytest.raises(Exception):
        writer.append("a", rows(), "c1")
    engine.PACT_APPEND_CAPABILITY = "pact.append.v1"
    with pytest.raises(Exception, match="pending|unresolved|predecessor"):
        writer.append("b", rows("r2"), "c2")
    assert writer.append("a", rows(), "c1")["batch_id"] == "a"
    writer.close()


def test_read_only_cursor_does_not_treat_stat_error_as_absence(tmp_path, monkeypatch):
    from pathlib import Path
    path = tmp_path / "session.pact"
    original = Path.stat
    def denied(self, *args, **kwargs):
        if self == path:
            raise PermissionError("denied")
        return original(self, *args, **kwargs)
    monkeypatch.setattr(Path, "stat", denied)
    with pytest.raises(PermissionError):
        module().native_cursor(path)


def test_namespaced_source_receipts_do_not_leak_between_observers(tmp_path):
    path = tmp_path / "session.pact"
    writer = module().AppendWriter(path, source="lens:binding-a")
    receipt = writer.append("a", rows(), None)
    assert receipt["source"] == "lens:binding-a"
    writer.close()
    assert module().native_cursor(path, source="lens:binding-a") == receipt
    assert module().native_cursor(path, source="lens:binding-b") is None


def test_receipt_page_failure_propagates_and_closes_read_handle(tmp_path):
    path = tmp_path / "session.pact"
    writer = module().AppendWriter(path)
    writer.append("a", rows(), "c1")
    writer.close()
    native = pactree.open_handle(path)
    class Reader:
        def info(self):
            return native.info()
        def extensions(self, **kwargs):
            raise OSError("indexed read failed")
        def close(self):
            native.close()
    engine = SimpleNamespace(open_handle=lambda *args, **kwargs: Reader())
    with pytest.raises(OSError, match="indexed read failed"):
        module().native_cursor(path, engine=engine)
    assert native.closed
