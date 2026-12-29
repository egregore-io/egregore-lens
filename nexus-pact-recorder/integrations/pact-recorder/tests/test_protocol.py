# SPDX-License-Identifier: MIT
import importlib.util
import io
import json
import unittest


class PackageContract(unittest.TestCase):
    def test_protocol_package_exists(self):
        self.assertIsNotNone(importlib.util.find_spec("nexus_pact_recorder"),
                             "the optional recorder package must exist")


def envelope(**extra):
    return {"version": 1, "request_id": "req-1", "op": "status", **extra}


@unittest.skipUnless(importlib.util.find_spec("nexus_pact_recorder"), "package not implemented")
class ProtocolTests(unittest.TestCase):
    def setUp(self):
        from nexus_pact_recorder import protocol
        self.p = protocol

    def parse(self, value):
        return self.p.parse_request(json.dumps(value).encode() + b"\n")

    def test_closed_envelopes_and_strict_scalar_types(self):
        self.assertEqual(self.parse(envelope()), envelope())
        for changes in ({"version": True}, {"version": 1.0}, {"version": 2},
                        {"op": "delete"}, {"extra": 1}, {"request_id": ""},
                        {"request_id": "x" * 129}, {"request_id": "../secret"}):
            with self.subTest(changes=changes), self.assertRaises(self.p.RecorderError):
                self.parse(envelope(**changes))
        for rid in ("..", "a/b", "a\\b", ".", "CON", "a:"):
            with self.subTest(rid=rid), self.assertRaises(self.p.RecorderError):
                self.parse(envelope(op="open", recording_id=rid, source="gateway", create=True))
        with self.assertRaises(self.p.RecorderError):
            self.parse(envelope(op="open", recording_id="safe", source="gateway", create=1))

    def test_bad_json_duplicate_keys_overflow_and_nonfinite_are_rejected(self):
        for raw in (b"{", b"[]\n", b"\xff\n", b'{"version":1,"version":1}\n',
                    b'{"n":NaN}\n', b'{"n":Infinity}\n', b'{"n":1e999}\n',
                    b'{"n":18446744073709551616}\n', b'{"n":"\\ud800"}\n'):
            with self.subTest(raw=raw), self.assertRaises(self.p.RecorderError):
                self.p.parse_request(raw)

    def test_invalid_unicode_nested_in_native_payload_is_rejected(self):
        batch = {"source": "gateway", "batch_id": "b1", "expected": {
            "file_identity": "a" * 64, "generation": 0, "branch_id": "main", "revision": 0},
            "previous_checkpoint": None, "checkpoint": None,
            "messages": [{"row_id": "r1", "role": "user", "parts": [
                {"componentType": "text_content", "content": "hello"}], "aux": {"x": "\ud800"}}]}
        with self.assertRaises(self.p.RecorderError):
            self.parse(envelope(op="append", batch=batch))

    def test_input_and_output_include_newline_in_limit(self):
        raw = json.dumps(envelope()).encode()
        exact = raw + b" " * (self.p.MAX_FRAME_BYTES - len(raw) - 1) + b"\n"
        self.assertEqual(self.p.parse_request(exact), envelope())
        with self.assertRaises(self.p.RecorderError):
            self.p.parse_request(exact + b"\n")
        with self.assertRaises(self.p.RecorderError):
            self.p.encode_response({"x": "x" * self.p.MAX_FRAME_BYTES})
        class Bounded(io.BytesIO):
            def readline(inner, size=-1):
                self.assertGreater(size, 0)
                self.assertLessEqual(size, self.p.MAX_FRAME_BYTES + 1)
                return super().readline(size)
        with self.assertRaises(self.p.RecorderError):
            self.p.read_frame(Bounded(b"x" * (self.p.MAX_FRAME_BYTES + 1)))

    def test_batch_and_nested_version_fields_are_closed(self):
        batch = {"source": "gateway", "batch_id": "b1", "expected": {
            "file_identity": "a" * 64, "generation": 0, "branch_id": "main", "revision": 0},
            "previous_checkpoint": None, "checkpoint": None,
            "messages": [{"row_id": "r1", "role": "user", "parts": [
                {"componentType": "text_content", "content": "hello"}], "aux": {}}]}
        self.parse(envelope(op="append", batch=batch))
        for key, value in (("source", True), ("extra", 1), ("checkpoint", 1)):
            with self.subTest(key=key), self.assertRaises(self.p.RecorderError):
                self.parse(envelope(op="append", batch={**batch, key: value}))
        for value in (True, -1, 1.0, 2 ** 64):
            changed = {**batch, "expected": {**batch["expected"], "revision": value}}
            with self.subTest(value=value), self.assertRaises(self.p.RecorderError):
                self.parse(envelope(op="append", batch=changed))

    def test_checkpoint_bound_and_native_receipt_row_bound(self):
        message = {"row_id": "r1", "role": "user", "parts": [
            {"componentType": "text_content", "content": "hello"}], "aux": {}}
        batch = {"source": "gateway", "batch_id": "b1", "expected": {
            "file_identity": "a" * 64, "generation": 0, "branch_id": "main", "revision": 0},
            "previous_checkpoint": None, "checkpoint": None, "messages": [message]}
        for checkpoint in ("", "a/b", "\n\x00", "é" * 2048):
            self.assertEqual(self.parse(envelope(op="append", batch={**batch, "checkpoint": checkpoint}))["batch"]["checkpoint"], checkpoint)
        with self.assertRaises(self.p.RecorderError):
            self.parse(envelope(op="append", batch={**batch, "checkpoint": "é" * 2049}))

    def test_more_than_native_receipt_row_capacity_is_rejected(self):
        message = {"row_id": "r1", "role": "user", "parts": [
            {"componentType": "text_content", "content": "hello"}], "aux": {}}
        batch = {"source": "gateway", "batch_id": "b1", "expected": {
            "file_identity": "a" * 64, "generation": 0, "branch_id": "main", "revision": 0},
            "previous_checkpoint": None, "checkpoint": None, "messages": [message]}
        rows = [{**message, "row_id": "r" + str(index)} for index in range(16_383)]
        self.parse(envelope(op="append", batch={**batch, "messages": rows[:16_382]}))
        with self.assertRaises(self.p.RecorderError):
            self.parse(envelope(op="append", batch={**batch, "messages": rows}))

    def test_neutral_record_accepts_optional_created_at_ns_and_rejects_bad_or_unknown_fields(self):
        record = {
            "schema": "s1",
            "kind": "k1",
            "record_id": "r1",
            "payload": {"text": "hi"},
            "content_refs": [],
            "external_refs": [],
            "index_keys": ["idx1"],
        }
        batch = {
            "source": "gateway",
            "batch_id": "b1",
            "expected": {"file_identity": "a" * 64, "generation": 0, "branch_id": "main", "revision": 0},
            "previous_checkpoint": None,
            "checkpoint": None,
            "records": [record],
        }
        # Without created_at_ns: accepted.
        self.parse(envelope(op="append", batch=batch))
        # With valid non-negative int created_at_ns: accepted and preserved.
        for valid_ts in (0, 1_700_000_000_000_000_000):
            parsed = self.parse(envelope(op="append", batch={**batch, "records": [{**record, "created_at_ns": valid_ts}]}))
            self.assertEqual(parsed["batch"]["records"][0]["created_at_ns"], valid_ts)
        # Invalid created_at_ns values are rejected.
        for bad_ts in (True, False, -1, 1.5, "123", None, 2 ** 64):
            with self.subTest(bad_ts=bad_ts), self.assertRaises(self.p.RecorderError):
                self.parse(envelope(op="append", batch={**batch, "records": [{**record, "created_at_ns": bad_ts}]}))
        # Unknown extra fields remain strictly rejected.
        with self.assertRaises(self.p.RecorderError):
            self.parse(envelope(op="append", batch={**batch, "records": [{**record, "unknown_field": 1}]}))


if __name__ == "__main__":
    unittest.main()
