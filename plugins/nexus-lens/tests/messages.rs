use nexus_lens::{
    database::Store,
    messages::{OPERATION, SUBJECT, TABLE},
    worker,
};
use serde_json::{Value, json};
use tempfile::tempdir;

fn hook_call(messages: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "lens.messages",
        "params": { "messages": messages }
    })
}

fn tool_call(method: &str, args: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "lens.functions",
        "params": {
            "action": "call",
            "isOperator": true,
            "callerAgentId": null,
            "tool": format!("lens__{method}"),
            "arguments": args
        }
    })
}

fn msg(id: &str, from: &str, to: &[&str], answers: &[&str], body: &str, created_at: i64) -> Value {
    json!({
        "messageId": id,
        "scope": "dm",
        "from": { "id": from, "kind": if from.starts_with("a_") { "agent" } else { "operator" } },
        "to": { "ids": to, "threadId": null, "topic": null },
        "answers": answers,
        "summary": null,
        "body": body,
        "autoReply": false,
        "createdAt": created_at
    })
}

#[test]
fn keeps_agent_to_person_messages_once_and_emits_commit_and_saved_position() {
    let home = tempdir().unwrap();
    let mut store = Store::open(home.path()).unwrap();

    let m1 = msg("m_101", "a_agent1", &["h_operator"], &["m_100"], "fixed it", 1_700_000_000_001);
    let m2 = msg("m_102", "a_agent2", &["h_operator"], &[], "heads up", 1_700_000_000_002);
    let agent_to_agent = msg("m_103", "a_agent1", &["a_agent2"], &["m_100"], "private", 1_700_000_000_003);
    let person_to_agent = msg("m_104", "h_operator", &["a_agent1"], &[], "please check", 1_700_000_000_004);

    let first_reply = worker::answer(
        &mut store,
        &hook_call(json!([m1.clone(), agent_to_agent, person_to_agent])),
    );
    assert!(first_reply.get("error").is_none(), "{first_reply}");
    assert_eq!(first_reply["result"]["kept"], 1);
    let pos1 = first_reply["result"]["savedPosition"].as_i64().unwrap();
    assert_eq!(pos1, 1);

    // Delivering the exact same message again is a no-op with no spurious commit.
    let dup = worker::answer(&mut store, &hook_call(json!([m1.clone()])));
    assert!(dup.get("error").is_none(), "{dup}");
    assert_eq!(dup["result"]["kept"], 0);
    assert!(dup["result"].get("savedPosition").is_none());

    // Delivering duplicate + one new message stores only the new one.
    let second_reply = worker::answer(&mut store, &hook_call(json!([m1, m2])));
    assert_eq!(second_reply["result"]["kept"], 1);
    let pos2 = second_reply["result"]["savedPosition"].as_i64().unwrap();
    assert_eq!(pos2, 2);

    // Lens reads changes on subject "incoming_messages".
    let ch = worker::answer(
        &mut store,
        &tool_call("changes", json!({"subject": SUBJECT, "afterSeq": 0})),
    );
    let events = ch["result"]["events"].as_array().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["operation"], OPERATION);
    assert_eq!(events[1]["revision"], 2);

    // Lens reads rows ordered by position.
    let read = worker::answer(
        &mut store,
        &tool_call(
            "read",
            json!({
                "subject": SUBJECT,
                "table": TABLE,
                "filter": [{"col": "position", "op": "gt", "value": 0}],
                "orderBy": [{"col": "position", "dir": "asc"}]
            }),
        ),
    );
    let rows = read["result"]["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["position"], 1);
    assert_eq!(rows[0]["message_id"], "m_101");
    assert_eq!(rows[0]["sender"], "a_agent1");
    assert_eq!(rows[0]["recipient"], "h_operator");
    assert_eq!(rows[0]["answers_json"], r#"["m_100"]"#);
    assert_eq!(rows[0]["body"], "fixed it");
    assert_eq!(rows[0]["created_at_ms"], 1_700_000_000_001i64);
    assert_eq!(rows[0]["_writer"], "operator");
    assert_eq!(rows[1]["position"], 2);
    assert_eq!(rows[1]["message_id"], "m_102");
    assert_eq!(rows[1]["answers_json"], "[]");

    // Lens deletes a filed row via lens__batch on subject "incoming_messages" with expectedRevision.
    let rev = read["result"]["revision"].as_i64().unwrap();
    assert_eq!(rev, 2);
    let del = worker::answer(
        &mut store,
        &tool_call(
            "batch",
            json!({
                "subject": SUBJECT,
                "mutationId": "lens:taken:m_101",
                "expectedRevision": rev,
                "operation": "incoming_messages.taken",
                "operations": [{
                    "table": TABLE,
                    "op": "delete",
                    "filter": [{"col": "message_id", "op": "eq", "value": "m_101"}]
                }]
            }),
        ),
    );
    assert!(del.get("error").is_none(), "{del}");
    assert_eq!(del["result"]["operationChanges"], json!([1]));
    assert_eq!(del["result"]["revision"], 3);

    // A subsequent message gets position 3 (AUTOINCREMENT never reuses deleted positions).
    let m3 = msg("m_105", "a_agent1", &["h_operator"], &["m_104"], "after delete", 1_700_000_000_005);
    let after_delete_reply = worker::answer(&mut store, &hook_call(json!([m3])));
    assert_eq!(after_delete_reply["result"]["kept"], 1);

    let read2 = worker::answer(
        &mut store,
        &tool_call(
            "read",
            json!({
                "subject": SUBJECT,
                "table": TABLE,
                "orderBy": [{"col": "position", "dir": "asc"}]
            }),
        ),
    );
    let rows2 = read2["result"]["rows"].as_array().unwrap();
    assert_eq!(rows2.len(), 2);
    assert_eq!(rows2[0]["position"], 2);
    assert_eq!(rows2[1]["position"], 3);
    assert_eq!(rows2[1]["message_id"], "m_105");
}

#[test]
fn messages_stay_until_lens_deletes_them_and_reopen_preserves_them() {
    let home = tempdir().unwrap();
    {
        let mut store = Store::open(home.path()).unwrap();
        let old = msg("m_old", "a_agent1", &["h_operator"], &[], "stays until taken", 1_700_000_000_000);
        let kept_reply = store
            .keep_messages_at(&json!({"messages": [old]}), 1_700_000_000_000)
            .unwrap();
        assert_eq!(kept_reply["kept"], 1);
    }

    // Reopen much later: message is still there until Lens deletes it.
    let mut store = Store::open(home.path()).unwrap();
    let read = store
        .request(
            "read",
            &json!({"subject": SUBJECT, "table": TABLE, "orderBy": [{"col": "position", "dir": "asc"}]}),
        )
        .unwrap();
    let rows = read["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["message_id"], "m_old");
    assert_eq!(rows[0]["position"], 1);

    // Lens deletes it once taken -> letter box is now empty.
    let del = store
        .request(
            "batch",
            &json!({
                "subject": SUBJECT,
                "mutationId": "lens:taken:m_old",
                "expectedRevision": read["revision"],
                "operation": "incoming_messages.taken",
                "operations": [{
                    "table": TABLE,
                    "op": "delete",
                    "filter": [{"col": "message_id", "op": "eq", "value": "m_old"}]
                }]
            }),
        )
        .unwrap();
    assert_eq!(del["operationChanges"], json!([1]));

    let after = store
        .request(
            "read",
            &json!({"subject": SUBJECT, "table": TABLE}),
        )
        .unwrap();
    assert_eq!(after["rows"], json!([]));
}

#[test]
fn malformed_hook_payload_returns_unavailable_error() {
    let home = tempdir().unwrap();
    let mut store = Store::open(home.path()).unwrap();
    let res = worker::answer(
        &mut store,
        &json!({"jsonrpc": "2.0", "id": 9, "method": "lens.messages", "params": {"wrong": true}}),
    );
    assert!(res.get("error").is_some(), "{res}");
    let res_settled = worker::answer(
        &mut store,
        &json!({"jsonrpc": "2.0", "id": 10, "method": "lens.settled", "params": {"wrong": true}}),
    );
    assert!(res_settled.get("error").is_some(), "{res_settled}");
}

#[test]
fn keeps_settled_entries_in_shared_letter_box_with_kind_and_dedup() {
    let home = tempdir().unwrap();
    let mut store = Store::open(home.path()).unwrap();

    let s1 = json!({
        "messageId": "m_200",
        "recipient": { "id": "a_scout" },
        "outcome": "unknown",
        "reason": "native response source readiness timed out",
        "code": "completion_timeout",
        "settledAt": 1_700_000_030_000i64
    });
    let s2 = json!({
        "messageId": "m_200",
        "recipient": { "id": "a_other" },
        "outcome": "refused",
        "reason": "recipient was removed",
        "code": "recipient_purged",
        "settledAt": 1_700_000_031_000i64
    });
    let invalid = json!({
        "messageId": "m_200",
        "recipient": { "id": "a_bad" },
        "outcome": "bogus",
        "settledAt": 1_700_000_032_000i64
    });

    let settled_reply = worker::answer(
        &mut store,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "lens.settled",
            "params": { "settled": [s1.clone(), s2, invalid] }
        }),
    );
    assert!(settled_reply.get("error").is_none(), "{settled_reply}");
    assert_eq!(settled_reply["result"]["kept"], 2);
    assert_eq!(settled_reply["result"]["savedPosition"], 1);

    // Duplicate delivery is a no-op with no spurious commit.
    let dup = worker::answer(
        &mut store,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "lens.settled",
            "params": { "settled": [s1] }
        }),
    );
    assert!(dup.get("error").is_none(), "{dup}");
    assert_eq!(dup["result"]["kept"], 0);
    assert!(dup["result"].get("savedPosition").is_none());

    let read = worker::answer(
        &mut store,
        &tool_call(
            "read",
            json!({
                "subject": SUBJECT,
                "table": TABLE,
                "orderBy": [{"col": "position", "dir": "asc"}]
            }),
        ),
    );
    let rows = read["result"]["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["kind"], "settled");
    assert_eq!(rows[0]["message_id"], "m_200");
    assert_eq!(rows[0]["recipient"], "a_scout");
    assert_eq!(rows[0]["outcome"], "unknown");
    assert_eq!(rows[0]["reason"], "native response source readiness timed out");
    assert_eq!(rows[0]["code"], "completion_timeout");
    assert_eq!(rows[1]["kind"], "settled");
    assert_eq!(rows[1]["recipient"], "a_other");
    assert_eq!(rows[1]["outcome"], "refused");
}

#[test]
fn migrates_legacy_incoming_messages_table_preserving_rows_and_allowing_settled() {
    let home = tempdir().unwrap();
    let dir = home.path().join("lens-bridge");
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("lens.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE incoming_messages (
                position INTEGER PRIMARY KEY AUTOINCREMENT,
                message_id TEXT NOT NULL UNIQUE,
                sender TEXT NOT NULL,
                recipient TEXT NOT NULL,
                answers_json TEXT NOT NULL,
                body TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL,
                received_at_ms INTEGER NOT NULL,
                _writer TEXT NOT NULL
            );
            INSERT INTO incoming_messages
                (position, message_id, sender, recipient, answers_json, body, created_at_ms, received_at_ms, _writer)
            VALUES (7, 'm_same', 'a_agent1', 'h_operator', '[]', 'hello', 1000, 1001, 'operator');",
        )
        .unwrap();
    }

    let mut store = Store::open(home.path()).unwrap();
    let r = worker::answer(
        &mut store,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "lens.settled",
            "params": {
                "settled": [{
                    "messageId": "m_same",
                    "recipient": { "id": "a_agent1" },
                    "outcome": "delivered",
                    "settledAt": 1002
                }]
            }
        }),
    );
    assert!(r.get("error").is_none(), "{r}");
    assert_eq!(r["result"]["kept"], 1);

    let read = store
        .request(
            "read",
            &json!({
                "subject": SUBJECT,
                "table": TABLE,
                "orderBy": [{"col": "position", "dir": "asc"}]
            }),
        )
        .unwrap();
    let rows = read["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["position"], 7);
    assert_eq!(rows[0]["kind"], "message");
    assert_eq!(rows[0]["message_id"], "m_same");
    assert_eq!(rows[1]["kind"], "settled");
    assert_eq!(rows[1]["message_id"], "m_same");
    assert_eq!(rows[1]["outcome"], "delivered");
}
