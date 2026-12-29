#![cfg(unix)]

use nexus_lens::live_stream::LiveBridge;
use nexus_lens::socket_server::EventHub;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use tempfile::tempdir;

#[test]
fn rejects_anonymous_turn_pieces_and_keeps_incomplete_receipts_in_memory() {
    let home = tempdir().unwrap();
    let legacy_dir = home.path().join("lens-bridge").join("live-wal");
    std::fs::create_dir_all(&legacy_dir).unwrap();
    std::fs::write(legacy_dir.join("stale.wal"), b"{\"old\":true}\n").unwrap();

    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    assert!(!legacy_dir.exists(), "legacy live-wal dir must be deleted on startup");

    // Anonymous turn piece missing turnId must never allocate a buffer entry.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_1",
        "liveSeq": 1,
        "agentId": "a_1",
        "sessionId": "s_1",
        "occurredAt": 1000,
        "data": {"pieceKind": "text", "turnId": null, "payload": {"text": "anon"}}
    }));
    assert!(live.wal.read_all_open(&HashMap::new()).is_empty());

    // Valid turn piece stays buffered in memory.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_1",
        "liveSeq": 2,
        "agentId": "a_1",
        "sessionId": "s_keep",
        "occurredAt": 1001,
        "data": {"pieceKind": "text", "turnId": "t_keep", "pieceSeq": 1, "payload": {"text": "hello"}}
    }));
    assert_eq!(live.wal.read_all_open(&HashMap::new()).len(), 1);

    // Incomplete, dropped, or anonymous receipts must not prematurely drop the open turn buffer.
    for receipt in [
        json!({"event": "live.turn_recorded", "bootId": "boot_1", "liveSeq": 3, "sessionId": "s_keep", "turnId": "t_keep", "complete": false, "dropped": false}),
        json!({"event": "live.turn_recorded", "bootId": "boot_1", "liveSeq": 4, "sessionId": "s_keep", "turnId": "t_keep", "complete": true, "dropped": true}),
        json!({"event": "live.turn_recorded", "bootId": "boot_1", "liveSeq": 5, "sessionId": "s_keep", "complete": true, "dropped": false}),
        json!({"event": "live.turn_recorded", "bootId": "boot_1", "liveSeq": 6, "sessionId": "s_keep", "turnId": "t_other", "complete": true, "dropped": false}),
    ] {
        live.ingest_core_frame(receipt);
    }
    assert_eq!(live.wal.read_all_open(&HashMap::new()).len(), 1);

    // Complete matching receipt drops the buffer and blocks late frames.
    live.ingest_core_frame(json!({
        "event": "live.turn_recorded",
        "bootId": "boot_1",
        "liveSeq": 7,
        "sessionId": "s_keep",
        "turnId": "t_keep",
        "complete": true,
        "dropped": false
    }));
    assert!(live.wal.read_all_open(&HashMap::new()).is_empty());

    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_1",
        "liveSeq": 8,
        "agentId": "a_1",
        "sessionId": "s_keep",
        "occurredAt": 1002,
        "data": {"pieceKind": "text", "turnId": "t_keep", "pieceSeq": 2, "payload": {"text": "late"}}
    }));
    assert!(live.wal.read_all_open(&HashMap::new()).is_empty());
    assert!(!legacy_dir.exists(), "must never recreate live-wal dir");
}
