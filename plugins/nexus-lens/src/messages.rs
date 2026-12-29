//! Keeps messages sent by agents to the person at this computer (`message.accepted`)
//! and delivery settlement notices (`message.settled`) in one shared letter box table
//! (`incoming_messages`) inside `lens.db`, so Lens hears of commits via `data.saved`.

use crate::{Error, Result};
use rusqlite::{Transaction, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

pub const TABLE: &str = "incoming_messages";
pub const SUBJECT: &str = "incoming_messages";
pub const OPERATION: &str = "message.accepted";
pub const SETTLED_OPERATION: &str = "message.settled";
pub const KIND_MESSAGE: &str = "message";
pub const KIND_SETTLED: &str = "settled";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HookMessage {
    message_id: String,
    from: HookSender,
    to: HookRecipients,
    #[serde(default)]
    answers: Vec<String>,
    body: String,
    created_at: i64,
}

#[derive(Debug, Deserialize)]
struct HookSender {
    id: String,
}

#[derive(Debug, Deserialize)]
struct HookRecipients {
    ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HookSettled {
    message_id: String,
    recipient: HookRecipient,
    outcome: String,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    code: Option<String>,
    settled_at: i64,
}

#[derive(Debug, Deserialize)]
struct HookRecipient {
    id: String,
}

const CREATE_TABLE_SQL: &str = "CREATE TABLE IF NOT EXISTS incoming_messages (
    position INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL DEFAULT 'message',
    message_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    answers_json TEXT NOT NULL,
    body TEXT NOT NULL,
    outcome TEXT,
    reason TEXT,
    code TEXT,
    created_at_ms INTEGER NOT NULL,
    received_at_ms INTEGER NOT NULL,
    _writer TEXT NOT NULL
);";

pub fn initialize_table(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'incoming_messages')",
        [],
        |r| r.get(0),
    )?;
    if !exists {
        return tx.execute_batch(CREATE_TABLE_SQL);
    }
    let has_entry_key: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('incoming_messages') WHERE name = 'entry_key')",
        [],
        |r| r.get(0),
    )?;
    if has_entry_key {
        return Ok(());
    }
    tx.execute_batch(
        "CREATE TABLE incoming_messages_migrated (
            position INTEGER PRIMARY KEY AUTOINCREMENT,
            entry_key TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL DEFAULT 'message',
            message_id TEXT NOT NULL,
            sender TEXT NOT NULL,
            recipient TEXT NOT NULL,
            answers_json TEXT NOT NULL,
            body TEXT NOT NULL,
            outcome TEXT,
            reason TEXT,
            code TEXT,
            created_at_ms INTEGER NOT NULL,
            received_at_ms INTEGER NOT NULL,
            _writer TEXT NOT NULL
        );
        INSERT INTO incoming_messages_migrated
            (position, entry_key, kind, message_id, sender, recipient, answers_json, body,
             outcome, reason, code, created_at_ms, received_at_ms, _writer)
        SELECT position, 'message:' || message_id, 'message', message_id, sender, recipient,
               answers_json, body, NULL, NULL, NULL, created_at_ms, received_at_ms, _writer
        FROM incoming_messages;
        DROP TABLE incoming_messages;
        ALTER TABLE incoming_messages_migrated RENAME TO incoming_messages;",
    )
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn record_commit(
    tx: &Transaction<'_>,
    operation: &str,
    kept_keys: &[String],
    writer: &str,
    now_ms: i64,
) -> rusqlite::Result<i64> {
    let kept = kept_keys.len() as u64;
    let actual_rev: i64 = tx.query_row(
        "SELECT coalesce(max(revision), 0) FROM _commits WHERE subject = ?1",
        [SUBJECT],
        |r| r.get(0),
    )?;
    let next_rev = actual_rev + 1;
    let mutation = format!("hook:{operation}:{next_rev}:{}", kept_keys[0]);
    let digest = format!(
        "{:x}",
        Sha256::digest(json!(["hook", operation, kept_keys]).to_string())
    );
    let counts = json!([kept]).to_string();
    tx.execute(
        "INSERT INTO _commits(subject, revision, mutation, digest, operation, writer, visibility, committed, counts)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'shared', ?7, ?8)",
        params![
            SUBJECT,
            next_rev,
            mutation,
            digest,
            operation,
            writer,
            now_ms,
            counts,
        ],
    )?;
    Ok(tx.last_insert_rowid())
}

/// Inserts qualifying messages into `incoming_messages` and records a single
/// `_commits` entry for `subject = "incoming_messages"` when at least one new
/// message was stored. Returns `(kept_count, saved_position_if_written)`.
pub fn keep_in_tx(
    tx: &Transaction<'_>,
    params: &Value,
    writer: &str,
    now_ms: i64,
) -> Result<(u64, Option<i64>)> {
    let messages: Vec<HookMessage> = serde_json::from_value(params["messages"].clone())
        .map_err(|err| Error::Unavailable(format!("cannot understand the messages: {err}")))?;

    let mut kept_keys: Vec<String> = Vec::new();
    for msg in &messages {
        let mid = msg.message_id.trim();
        if mid.is_empty() || !msg.from.id.starts_with("a_") {
            continue;
        }
        let Some(recipient) = msg.to.ids.iter().find(|id| id.starts_with("h_")) else {
            continue;
        };
        let entry_key = format!("{KIND_MESSAGE}:{mid}");
        let already: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM incoming_messages WHERE entry_key = ?1)",
            params![entry_key],
            |r| r.get(0),
        )?;
        if already {
            continue;
        }
        let answers_json =
            serde_json::to_string(&msg.answers).unwrap_or_else(|_| "[]".to_string());
        let changed = tx.execute(
            "INSERT INTO incoming_messages
                (entry_key, kind, message_id, sender, recipient, answers_json, body,
                 outcome, reason, code, created_at_ms, received_at_ms, _writer)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, NULL, NULL, ?8, ?9, ?10)
             ON CONFLICT(entry_key) DO NOTHING",
            params![
                entry_key,
                KIND_MESSAGE,
                mid,
                msg.from.id.as_str(),
                recipient.as_str(),
                answers_json,
                msg.body.as_str(),
                msg.created_at,
                now_ms,
                writer,
            ],
        )?;
        if changed > 0 {
            kept_keys.push(mid.to_string());
        }
    }

    if kept_keys.is_empty() {
        return Ok((0, None));
    }
    let kept = kept_keys.len() as u64;
    let seq = record_commit(tx, OPERATION, &kept_keys, writer, now_ms)?;
    Ok((kept, Some(seq)))
}

/// Inserts qualifying delivery settlement notices into `incoming_messages` (`kind = 'settled'`)
/// and records a single `_commits` entry for `subject = "incoming_messages"` when at least one
/// new settlement was stored. Returns `(kept_count, saved_position_if_written)`.
pub fn keep_settled_in_tx(
    tx: &Transaction<'_>,
    params: &Value,
    writer: &str,
    now_ms: i64,
) -> Result<(u64, Option<i64>)> {
    let settled: Vec<HookSettled> = serde_json::from_value(params["settled"].clone())
        .map_err(|err| Error::Unavailable(format!("cannot understand the settlements: {err}")))?;

    let mut kept_keys: Vec<String> = Vec::new();
    for item in &settled {
        let mid = item.message_id.trim();
        let recipient = item.recipient.id.trim();
        let outcome = item.outcome.trim();
        if mid.is_empty()
            || recipient.is_empty()
            || !matches!(outcome, "delivered" | "failed" | "refused" | "unknown")
        {
            continue;
        }
        let entry_key = format!("{KIND_SETTLED}:{mid}:{recipient}:{outcome}");
        let already: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM incoming_messages WHERE entry_key = ?1)",
            params![entry_key],
            |r| r.get(0),
        )?;
        if already {
            continue;
        }
        let reason = item
            .reason
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let code = item
            .code
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let changed = tx.execute(
            "INSERT INTO incoming_messages
                (entry_key, kind, message_id, sender, recipient, answers_json, body,
                 outcome, reason, code, created_at_ms, received_at_ms, _writer)
             VALUES (?1, ?2, ?3, '', ?4, '[]', '', ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(entry_key) DO NOTHING",
            params![
                entry_key,
                KIND_SETTLED,
                mid,
                recipient,
                outcome,
                reason,
                code,
                item.settled_at,
                now_ms,
                writer,
            ],
        )?;
        if changed > 0 {
            kept_keys.push(entry_key);
        }
    }

    if kept_keys.is_empty() {
        return Ok((0, None));
    }
    let kept = kept_keys.len() as u64;
    let seq = record_commit(tx, SETTLED_OPERATION, &kept_keys, writer, now_ms)?;
    Ok((kept, Some(seq)))
}
