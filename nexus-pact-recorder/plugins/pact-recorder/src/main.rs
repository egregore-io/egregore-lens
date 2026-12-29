// SPDX-License-Identifier: MIT
//! Rust PACT recorder plugin for Nexus.
//! Links `pactree` directly with zero Python and zero `egregore` dependencies.

mod codec;
mod compaction;
mod delivery_notify;
mod gap;
mod history;
mod hook_runner;
mod hook_service;
mod protocol;
mod storage;

use clap::{Parser, Subcommand};
use std::path::PathBuf;

#[derive(Parser)]
#[command(
    name = "nexus-pact-recorder",
    version = concat!(env!("CARGO_PKG_VERSION"), " (pactree ", env!("PACTREE_COMMIT"), ")")
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Gateway-owned output hook JSONL runner.
    #[command(name = "hook-runner", alias = "hook_runner")]
    HookRunner {
        #[arg(long)]
        root: PathBuf,
        #[arg(long)]
        gateway: String,
        #[arg(long)]
        generation: String,
        #[arg(long = "max-open-lanes", default_value_t = hook_runner::DEFAULT_MAX_OPEN_LANES)]
        max_open_lanes: usize,
    },
    /// Bounded read-only history/status/gaps worker.
    #[command(name = "hook-service", alias = "hook_service")]
    HookService {
        #[arg(long)]
        root: PathBuf,
        #[arg(long = "read-only")]
        read_only: bool,
    },
    /// Process-lifetime kernel fence for Gateway recording root ownership.
    #[command(name = "root-fence", alias = "root_fence")]
    RootFence {
        #[arg(long)]
        root: PathBuf,
        #[arg(long = "lock-file")]
        lock_file: String,
    },
    /// Plugin lifecycle hooks.
    #[command(name = "on-enable")]
    OnEnable {
        #[arg(long, default_value_t = false)]
        yes: bool,
    },
    #[command(name = "on-disable")]
    OnDisable {
        #[arg(long, default_value_t = false)]
        yes: bool,
    },
    #[command(name = "on-upgrade")]
    OnUpgrade {
        #[arg(long)]
        from: Option<String>,
        #[arg(long)]
        to: Option<String>,
        #[arg(long, default_value_t = false)]
        yes: bool,
    },
    #[command(name = "on-remove")]
    OnRemove {
        #[arg(long, default_value_t = false)]
        yes: bool,
        #[arg(long, default_value_t = false)]
        purge: bool,
    },
}

fn refuse_agent_session_caller() {
    for var in [
        "NEXUS_CLIENT_KEY",
        "NEXUS_AGENT_ID",
        "NEXUS_SESSION_ID",
        "NEXUS_RUNTIME_ID",
    ] {
        if std::env::var(var)
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
        {
            eprintln!("nexus-pact-recorder: refused invocation from agent session ({var} is set)");
            std::process::exit(1);
        }
    }
}

fn main() {
    refuse_agent_session_caller();
    let cli = Cli::parse();
    let code = match cli.command {
        Commands::HookRunner {
            root,
            gateway,
            generation,
            max_open_lanes,
        } => hook_runner::run_hook_runner(&root, &gateway, &generation, max_open_lanes),
        Commands::HookService { root, read_only } => {
            if !read_only {
                eprintln!("hook-service requires --read-only");
                2
            } else {
                hook_service::run_hook_service(&root)
            }
        }
        Commands::RootFence { root, lock_file } => storage::run_root_fence(&root, &lock_file),
        Commands::OnEnable { .. }
        | Commands::OnDisable { .. }
        | Commands::OnUpgrade { .. }
        | Commands::OnRemove { .. } => 0,
    };
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_binding() -> serde_json::Value {
        json!({
            "gateway": "http://127.0.0.1:4100",
            "agentId": "agent_alpha",
            "sessionId": "sess_01",
        })
    }

    fn sample_event(inv_id: &str, text: &str) -> serde_json::Value {
        json!({
            "protocol": codec::HOOK_PROTOCOL,
            "invocationId": inv_id,
            "binding": {
                "agentId": "agent_alpha",
                "runtimeId": "rt_01",
                "sessionId": "sess_01",
            },
            "document": {
                "kind": "text",
                "data": { "text": text },
            }
        })
    }

    #[test]
    fn canonical_json_matches_python_ensure_ascii_and_sort_keys() {
        let v = json!({
            "b": "hello \u{1F600} café",
            "a": [1, true, null],
        });
        let encoded = String::from_utf8(protocol::encode_response(&v).unwrap()).unwrap();
        assert_eq!(
            encoded,
            "{\"a\":[1,true,null],\"b\":\"hello \\ud83d\\ude00 caf\\u00e9\"}\n"
        );
    }

    #[test]
    fn write_and_read_history_status_gaps_roundtrip_via_pactree() {
        let tmp = tempfile::tempdir().unwrap();
        storage::set_private_dir_permissions(tmp.path());
        let binding = sample_binding();

        let mut rec = storage::AgentHookRecorder::open_or_create(
            tmp.path(),
            "http://127.0.0.1:4100",
            "agent_alpha",
            "gen_1",
        )
        .unwrap();

        let first_reply = rec.record(&binding, &sample_event("inv_1", "first message")).unwrap();
        assert_eq!(first_reply["status"], "committed");
        // Exact retry is idempotent.
        let duplicate_reply = rec.record(&binding, &sample_event("inv_1", "first message")).unwrap();
        assert_eq!(duplicate_reply["status"], "already_committed");

        let second_reply = rec
            .record_batch(
                &binding,
                &[
                    sample_event("inv_2", "second"),
                    sample_event("inv_3", "third"),
                ],
                Some("cp_3"),
            )
            .unwrap();
        assert_eq!(second_reply["status"], "committed");

        // Record a gap marker as well.
        let g = rec
            .record_gap(
                &binding,
                &json!({
                    "gapId": "gap_1",
                    "fromSeq": 10,
                    "toSeq": 12,
                    "missedCount": 3,
                    "fromMs": 1000,
                    "toMs": 2000,
                    "reason": "rolled_off",
                }),
                Some("cp_4"),
            )
            .unwrap();
        assert_eq!(g["status"], "committed");

        drop(rec);

        // Read back via read-only hook_service.
        let hist = history::read_history(
            tmp.path(),
            &binding,
            &json!({ "cursor": null, "direction": "before", "limit": 10 }),
        )
        .unwrap();
        let records = hist["records"].as_array().unwrap();
        assert_eq!(records.len(), 3);
        assert_eq!(
            records[0]["record"]["payload"]["event"]["document"]["data"]["text"],
            "first message"
        );
        assert_eq!(
            records[2]["record"]["payload"]["event"]["document"]["data"]["text"],
            "third"
        );

        let st = history::read_status(tmp.path(), &binding).unwrap();
        assert_eq!(st["exists"], true);
        assert_eq!(st["hasRecords"], true);

        let gaps = history::read_gaps(tmp.path(), &binding).unwrap();
        assert_eq!(gaps["totalMissed"], 3);
        assert_eq!(gaps["unresolvedCount"], 1);
    }

    #[test]
    fn large_event_chunks_and_decodes_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        storage::set_private_dir_permissions(tmp.path());
        let binding = sample_binding();
        let big_text = "x".repeat(600 * 1024);

        let mut rec = storage::AgentHookRecorder::open_or_create(
            tmp.path(),
            "http://127.0.0.1:4100",
            "agent_alpha",
            "gen_big",
        )
        .unwrap();
        let r = rec.record(&binding, &sample_event("inv_big", &big_text)).unwrap();
        assert_eq!(r["status"], "committed");
        drop(rec);

        let hist = history::read_history(
            tmp.path(),
            &binding,
            &json!({ "cursor": null, "direction": "before", "limit": 5 }),
        )
        .unwrap();
        let records = hist["records"].as_array().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(
            records[0]["hook"]["document"]["data"]["text"].as_str().unwrap().len(),
            600 * 1024
        );
    }

    #[test]
    fn delivery_notify_is_body_free_and_includes_client_message_id_trace_id_and_ts() {
        let binding = sample_binding();
        let ev = json!({
            "protocol": codec::HOOK_PROTOCOL,
            "invocationId": "inv_u1",
            "binding": {
                "agentId": "agent_alpha",
                "runtimeId": "rt_01",
                "sessionId": "sess_01",
            },
            "document": {
                "kind": "user_input",
                "data": {
                    "text": "SUPER_SECRET_PROMPT_BODY",
                    "clientMessageId": "cm_123",
                    "traceId": "tr_456",
                },
            }
        });
        let notes = delivery_notify::extract_user_input_notifications(&binding, &[ev]);
        assert_eq!(notes.len(), 1);
        let n = &notes[0];
        assert_eq!(n["kind"], "pact_recorded");
        assert_eq!(n["tier"], "pact");
        assert_eq!(n["agentId"], "agent_alpha");
        assert_eq!(n["sessionId"], "sess_01");
        assert_eq!(n["clientMessageId"], "cm_123");
        assert_eq!(n["traceId"], "tr_456");
        assert!(n["ts"].as_u64().unwrap_or(0) > 0);
        assert!(n.get("textPreview").is_none());
        assert!(!n.to_string().contains("SUPER_SECRET_PROMPT_BODY"));
    }

    #[test]
    fn lifecycle_hook_cli_accepts_core_registry_argv() {
        for argv in [
            &["nexus-pact-recorder", "on-enable"][..],
            &["nexus-pact-recorder", "on-enable", "--yes"][..],
            &["nexus-pact-recorder", "on-disable"][..],
            &["nexus-pact-recorder", "on-disable", "--yes"][..],
            &["nexus-pact-recorder", "on-upgrade", "--from", "0.1.0", "--to", "0.2.0"][..],
            &["nexus-pact-recorder", "on-upgrade", "--from", "0.1.0", "--to", "0.2.0", "--yes"][..],
            &["nexus-pact-recorder", "on-remove"][..],
            &["nexus-pact-recorder", "on-remove", "--yes", "--purge"][..],
        ] {
            Cli::try_parse_from(argv)
                .unwrap_or_else(|err| panic!("failed to parse lifecycle argv {argv:?}: {err}"));
        }
    }

    fn sample_event_with_data(inv_id: &str, kind: &str, data: serde_json::Value) -> serde_json::Value {
        json!({
            "protocol": codec::HOOK_PROTOCOL,
            "invocationId": inv_id,
            "binding": {
                "agentId": "agent_alpha",
                "runtimeId": "rt_01",
                "sessionId": "sess_01",
            },
            "document": {
                "kind": kind,
                "data": data,
            }
        })
    }

    #[test]
    fn backdated_turns_stamp_source_created_at_and_keep_write_time_separate() {
        // Reproduces the back-dated turn caveat: 3 back-dated turns (30/20/10 min in the past)
        // recorded late during a recorder backlog must surface their source event time in
        // `created_at_ns`/`created_at_ms` while preserving the PACT commit write time separately in
        // `recorded_at_ns`/`recorded_at_ms`.
        let tmp = tempfile::tempdir().unwrap();
        storage::set_private_dir_permissions(tmp.path());
        let binding = sample_binding();

        let t1_user_ms: u64 = 1_797_840_425_000; // 16:07:05 PHT (08:07:05Z)
        let t1_asst_ms: u64 = 1_797_840_429_000; // +4s
        let t2_user_ms: u64 = 1_797_841_025_000; // 16:17:05 PHT
        let t2_asst_ms: u64 = 1_797_841_029_000; // +4s
        let t3_user_ms: u64 = 1_797_841_625_000; // 16:27:05 PHT
        let t3_asst_ms: u64 = 1_797_841_629_000; // +4s

        let mut rec = storage::AgentHookRecorder::open_or_create(
            tmp.path(),
            "http://127.0.0.1:4100",
            "agent_alpha",
            "gen_backlog",
        )
        .unwrap();

        let first_event = sample_event_with_data(
            "inv_t1_u",
            "user_input",
            json!({ "text": "prompt 1", "createdAt": t1_user_ms }),
        );
        let first_reply = rec.record(&binding, &first_event).unwrap();
        assert_eq!(first_reply["status"], "committed");
        // Exact retry remains idempotent with source-stamped created_at_ns.
        let retry_reply = rec.record(&binding, &first_event).unwrap();
        assert_eq!(retry_reply["status"], "already_committed");

        let batch = vec![
            sample_event_with_data(
                "inv_t1_a",
                "text",
                json!({ "text": "reply 1", "createdAt": t1_asst_ms }),
            ),
            sample_event_with_data(
                "inv_t2_u",
                "user_input",
                json!({ "text": "prompt 2", "at": t2_user_ms }),
            ),
            sample_event_with_data(
                "inv_t2_a",
                "text",
                json!({ "text": "reply 2", "timestamp": "2026-12-21T08:17:09Z" }),
            ),
            sample_event_with_data(
                "inv_t3_u",
                "user_input",
                json!({ "text": "prompt 3", "at": "2026-12-21T16:27:05+08:00" }),
            ),
            sample_event_with_data(
                "inv_t3_a",
                "text",
                json!({ "text": "reply 3", "created_at": t3_asst_ms }),
            ),
            // No source timestamp -> falls back cleanly to PACT write time.
            sample_event("inv_no_ts", "unstamped live row"),
        ];
        let rb = rec.record_batch(&binding, &batch, Some("cp_backlog")).unwrap();
        assert_eq!(rb["status"], "committed");
        drop(rec);

        let hist = history::read_history(
            tmp.path(),
            &binding,
            &json!({ "cursor": null, "direction": "before", "limit": 20 }),
        )
        .unwrap();
        let records = hist["records"].as_array().unwrap();
        assert_eq!(records.len(), 7);

        let expected_ms = [
            t1_user_ms, t1_asst_ms, t2_user_ms, t2_asst_ms, t3_user_ms, t3_asst_ms,
        ];
        for (idx, &exp_ms) in expected_ms.iter().enumerate() {
            let row = &records[idx];
            let exp_ns = (exp_ms * 1_000_000).to_string();
            assert_eq!(row["created_at_ms"].as_u64(), Some(exp_ms), "row {idx} outer created_at_ms");
            assert_eq!(row["created_at_ns"].as_str(), Some(exp_ns.as_str()), "row {idx} outer created_at_ns");
            assert_eq!(row["record"]["created_at_ms"].as_u64(), Some(exp_ms), "row {idx} inner created_at_ms");
            assert_eq!(row["record"]["created_at_ns"].as_str(), Some(exp_ns.as_str()), "row {idx} inner created_at_ns");

            let rec_ms = row["recorded_at_ms"].as_u64().expect("recorded_at_ms present");
            let rec_ns: u64 = row["recorded_at_ns"]
                .as_str()
                .expect("recorded_at_ns wire string")
                .parse()
                .unwrap();
            assert_eq!(row["record"]["recorded_at_ms"].as_u64(), Some(rec_ms));
            assert_eq!(row["record"]["recorded_at_ns"].as_str(), row["recorded_at_ns"].as_str());
            assert_eq!(rec_ns / 1_000_000, rec_ms);
            assert!(
                rec_ms > exp_ms,
                "write time ({rec_ms}) must be strictly later than back-dated event time ({exp_ms})"
            );
        }

        // All rows committed in the same batch share the same revision write time.
        let batch_write_ns = records[1]["recorded_at_ns"].as_str().unwrap();
        for idx in 2..=6 {
            assert_eq!(records[idx]["recorded_at_ns"].as_str(), Some(batch_write_ns));
        }

        // Unstamped row falls back to write time (<= its commit receipt timestamp).
        let fallback_ns: u64 = records[6]["created_at_ns"].as_str().unwrap().parse().unwrap();
        let fallback_rec_ns: u64 = records[6]["recorded_at_ns"].as_str().unwrap().parse().unwrap();
        assert!(fallback_ns > t3_asst_ms * 1_000_000);
        assert!(fallback_rec_ns >= fallback_ns);
    }

    #[test]
    fn large_chunked_backdated_event_preserves_source_created_at_and_separate_recorded_at() {
        let tmp = tempfile::tempdir().unwrap();
        storage::set_private_dir_permissions(tmp.path());
        let binding = sample_binding();
        let source_ms: u64 = 1_797_840_425_000;
        let big_text = "y".repeat(600 * 1024);

        let mut rec = storage::AgentHookRecorder::open_or_create(
            tmp.path(),
            "http://127.0.0.1:4100",
            "agent_alpha",
            "gen_big_ts",
        )
        .unwrap();
        let ev = sample_event_with_data(
            "inv_big_ts",
            "text",
            json!({ "text": big_text, "createdAt": source_ms }),
        );
        let r = rec.record(&binding, &ev).unwrap();
        assert_eq!(r["status"], "committed");
        drop(rec);

        let hist = history::read_history(
            tmp.path(),
            &binding,
            &json!({ "cursor": null, "direction": "before", "limit": 5 }),
        )
        .unwrap();
        let row = &hist["records"][0];
        assert_eq!(row["created_at_ms"].as_u64(), Some(source_ms));
        assert_eq!(
            row["created_at_ns"].as_str(),
            Some((source_ms * 1_000_000).to_string().as_str())
        );
        assert!(row["recorded_at_ms"].as_u64().unwrap() > source_ms);
        assert_eq!(
            row["hook"]["document"]["data"]["text"].as_str().unwrap().len(),
            600 * 1024
        );
    }

    #[test]
    fn extract_event_created_at_ns_handles_formats_and_rejects_malformed_values() {
        // Priority: createdAt > at > timestamp > nativePosition.tsMs
        let ev = sample_event_with_data(
            "inv_p",
            "text",
            json!({
                "text": "hi",
                "createdAt": 1_700_000_111_000u64,
                "at": 1_700_000_222_000u64,
                "timestamp": "2026-01-01T00:00:00Z",
            }),
        );
        assert_eq!(
            codec::extract_event_created_at_ns(&ev),
            Some(1_700_000_111_000_000_000)
        );

        // RFC 3339 fractional nanoseconds + offset
        let ev_rfc = sample_event_with_data(
            "inv_rfc",
            "text",
            json!({ "text": "hi", "at": "2026-12-21T16:07:05.123456789+08:00" }),
        );
        assert_eq!(
            codec::extract_event_created_at_ns(&ev_rfc),
            Some(1_797_840_425_123_456_789)
        );

        // Unix seconds (10-digit)
        let ev_sec = sample_event_with_data(
            "inv_sec",
            "text",
            json!({ "text": "hi", "at": 1_797_840_425u64 }),
        );
        assert_eq!(
            codec::extract_event_created_at_ns(&ev_sec),
            Some(1_797_840_425_000_000_000)
        );

        // nativePosition.tsMs fallback
        let ev_np = sample_event_with_data(
            "inv_np",
            "delivery_status",
            json!({ "nativePosition": { "tsMs": 1_700_000_333_000u64 } }),
        );
        assert_eq!(
            codec::extract_event_created_at_ns(&ev_np),
            Some(1_700_000_333_000_000_000)
        );

        // Malformed values fail closed to None (and bool never coerces to 1).
        for bad in [
            json!(true),
            json!(false),
            json!(0),
            json!(-500),
            json!("not-a-timestamp"),
            json!("2026-02-29T00:00:00Z"), // 2026 is not a leap year
            json!("1969-12-31T23:59:59Z"),
            json!(null),
            json!([]),
        ] {
            let ev_bad = sample_event_with_data(
                "inv_bad",
                "text",
                json!({ "text": "hi", "createdAt": bad }),
            );
            assert_eq!(codec::extract_event_created_at_ns(&ev_bad), None, "bad={bad}");
        }
    }
}
