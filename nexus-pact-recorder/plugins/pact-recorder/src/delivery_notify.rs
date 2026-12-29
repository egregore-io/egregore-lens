// SPDX-License-Identifier: MIT
//! Non-blocking daemon IPC notifier for committed PACT `user_input` records
//! and reliable, minimized, terminal-only git tool attribution events on `pact.tool_events`.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_PROXY_QUEUE_SIZE: usize = 256;
const MAX_TOOL_SPOOL_ENTRIES: usize = 2048;
const MAX_PENDING_TOOL_INPUTS: usize = 512;
const MAX_EMITTED_TOOL_IDS: usize = 2048;
const SOCKET_TIMEOUT_MS: u64 = 500;
const MAX_FRAME_LEN: usize = 16 * 1024 * 1024;
const MAX_TOOL_COMMAND_BYTES: usize = 2048;
const MAX_TOOL_CWD_BYTES: usize = 512;
const MAX_TOOL_STDOUT_BYTES: usize = 512;
const TOOL_BUS_TTL_MS: u64 = 86_400_000;
const INITIAL_RETRY_BACKOFF_MS: u64 = 100;
const MAX_RETRY_BACKOFF_MS: u64 = 5_000;

pub const PACT_TOOL_EVENTS_CHANNEL: &str = "pact.tool_events";
pub const BOARD_TOOL_BUS_CONSUMER: &str = "lens-board-attribution";
const TOOL_BUS_SPOOL_FILENAME: &str = ".tool-bus-outbox.jsonl";

const SHELL_TOOL_NAMES: &[&str] = &[
    "shell",
    "run_command",
    "bash",
    "exec_command",
    "shell_command",
    "terminal",
    "cmd",
    "command",
    "execute_command",
];

const ACTIVE_STATUSES: &[&str] = &[
    "in_progress",
    "pending",
    "running",
    "started",
    "queued",
    "streaming",
    "calling",
];

const COMPLETED_STATUSES: &[&str] = &["completed", "done", "ok", "success", "succeeded"];
const FAILED_STATUSES: &[&str] = &["failed", "error", "errored", "cancelled", "canceled"];

const GIT_ATTRIBUTION_SUBCOMMANDS: &[&str] = &[
    "worktree",
    "checkout",
    "switch",
    "branch",
    "commit",
    "merge",
    "rebase",
    "cherry-pick",
    "push",
    "pull",
    "reset",
    "clone",
    "init",
    "tag",
    "stash",
];

pub fn default_daemon_endpoint_path() -> PathBuf {
    if let Ok(explicit) = std::env::var("NEXUS_DAEMON_IPC_ENDPOINT") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(nexus_home) = std::env::var("NEXUS_HOME") {
        let trimmed = nexus_home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("daemon-ipc-endpoint.json");
        }
    }
    let home = std::env::var("HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("USERPROFILE")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or_else(|| std::env::temp_dir().to_string_lossy().into_owned());
    PathBuf::from(home)
        .join(".nexus")
        .join("daemon-ipc-endpoint.json")
}

fn load_daemon_endpoint(path: &Path) -> Option<(String, String)> {
    let raw = std::fs::read_to_string(path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let sock = parsed.get("path")?.as_str()?.trim();
    let token = parsed.get("token")?.as_str()?.trim();
    if sock.is_empty() || token.is_empty() {
        return None;
    }
    Some((sock.to_string(), token.to_string()))
}

fn encode_daemon_ipc_query(token: &str, method: &str, params: &Value) -> Option<Vec<u8>> {
    let req = json!({
        "version": 1,
        "token": token,
        "requestId": format!("pact-{}", uuid::Uuid::new_v4().simple()),
        "caller": {
            "name": "pact-recorder",
            "project": "default",
            "kind": "human",
            "locality": "local",
            "sessionId": "local-operator",
            "access": "local-operator",
            "tier": "admin",
        },
        "call": {
            "mode": "query",
            "method": method,
            "params": params,
        }
    });
    let payload = serde_json::to_vec(&req).ok()?;
    if payload.len() > MAX_FRAME_LEN {
        return None;
    }
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(&payload);
    Some(frame)
}

enum IpcCallOutcome {
    Ok(Value),
    PermanentError(i64),
    TransientError,
}

fn is_permanent_rpc_error_code(code: i64) -> bool {
    matches!(code, -32602 | -32004 | -32006 | 400 | 409 | 422)
}

#[cfg(unix)]
fn send_frame_and_read_reply(
    sock_path: &str,
    frame: &[u8],
    await_reply: bool,
) -> std::result::Result<Option<Vec<u8>>, ()> {
    let mut stream = UnixStream::connect(sock_path).map_err(|_| ())?;
    let _ = stream.set_write_timeout(Some(Duration::from_millis(SOCKET_TIMEOUT_MS)));
    let _ = stream.set_read_timeout(Some(Duration::from_millis(SOCKET_TIMEOUT_MS)));
    stream.write_all(frame).map_err(|_| ())?;
    let _ = stream.shutdown(std::net::Shutdown::Write);
    if !await_reply {
        return Ok(None);
    }
    let mut len_buf = [0u8; 4];
    stream.read_exact(&mut len_buf).map_err(|_| ())?;
    let resp_len = u32::from_be_bytes(len_buf) as usize;
    if resp_len == 0 || resp_len > MAX_FRAME_LEN {
        return Err(());
    }
    let mut resp_buf = vec![0u8; resp_len];
    stream.read_exact(&mut resp_buf).map_err(|_| ())?;
    Ok(Some(resp_buf))
}

#[cfg(windows)]
fn send_frame_and_read_reply(
    pipe_path: &str,
    frame: &[u8],
    await_reply: bool,
) -> std::result::Result<Option<Vec<u8>>, ()> {
    use std::fs::OpenOptions;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Pipes::WaitNamedPipeW;

    let wide: Vec<u16> = std::ffi::OsStr::new(pipe_path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // Best-effort wait up to `SOCKET_TIMEOUT_MS` for a busy named pipe instance.
    let _ = unsafe { WaitNamedPipeW(wide.as_ptr(), SOCKET_TIMEOUT_MS as u32) };

    let mut pipe = OpenOptions::new()
        .read(true)
        .write(true)
        .open(pipe_path)
        .map_err(|_| ())?;
    pipe.write_all(frame).map_err(|_| ())?;
    pipe.flush().map_err(|_| ())?;
    if !await_reply {
        return Ok(None);
    }
    let mut len_buf = [0u8; 4];
    pipe.read_exact(&mut len_buf).map_err(|_| ())?;
    let resp_len = u32::from_be_bytes(len_buf) as usize;
    if resp_len == 0 || resp_len > MAX_FRAME_LEN {
        return Err(());
    }
    let mut resp_buf = vec![0u8; resp_len];
    pipe.read_exact(&mut resp_buf).map_err(|_| ())?;
    Ok(Some(resp_buf))
}

fn send_ipc_query_outcome(
    endpoint_path: &Path,
    method: &str,
    params: &Value,
    await_reply: bool,
) -> IpcCallOutcome {
    let Some((sock_path, token)) = load_daemon_endpoint(endpoint_path) else {
        return IpcCallOutcome::TransientError;
    };
    let Some(frame) = encode_daemon_ipc_query(&token, method, params) else {
        return IpcCallOutcome::TransientError;
    };
    let Ok(maybe_resp) = send_frame_and_read_reply(&sock_path, &frame, await_reply) else {
        return IpcCallOutcome::TransientError;
    };
    let Some(resp_buf) = maybe_resp else {
        return IpcCallOutcome::Ok(Value::Null);
    };
    let Ok(resp) = serde_json::from_slice::<Value>(&resp_buf) else {
        return IpcCallOutcome::TransientError;
    };
    if let Some(err) = resp.get("error").filter(|e| !e.is_null()) {
        if let Some(code) = err.get("code").and_then(Value::as_i64) {
            if is_permanent_rpc_error_code(code) {
                return IpcCallOutcome::PermanentError(code);
            }
        }
        return IpcCallOutcome::TransientError;
    }
    IpcCallOutcome::Ok(resp.get("result").cloned().unwrap_or(Value::Null))
}

fn send_ipc_query_result(
    endpoint_path: &Path,
    method: &str,
    params: &Value,
    await_reply: bool,
) -> Option<Value> {
    match send_ipc_query_outcome(endpoint_path, method, params, await_reply) {
        IpcCallOutcome::Ok(v) => Some(v),
        IpcCallOutcome::PermanentError(_) | IpcCallOutcome::TransientError => None,
    }
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

fn is_shell_tool_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    SHELL_TOOL_NAMES.contains(&lower.as_str())
}

fn is_active_status(status: &str) -> bool {
    let lower = status.trim().to_ascii_lowercase();
    ACTIVE_STATUSES.contains(&lower.as_str())
}

fn is_completed_status(status: &str) -> bool {
    let lower = status.trim().to_ascii_lowercase();
    COMPLETED_STATUSES.contains(&lower.as_str())
}

fn is_failed_status(status: &str) -> bool {
    let lower = status.trim().to_ascii_lowercase();
    FAILED_STATUSES.contains(&lower.as_str())
}

fn split_shell_clauses(cmd: &str) -> Vec<String> {
    let mut clauses = Vec::new();
    let mut current = String::new();
    let mut chars = cmd.chars().peekable();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;

    while let Some(c) = chars.next() {
        if escaped {
            current.push(c);
            escaped = false;
            continue;
        }
        if c == '\\' && !in_single {
            current.push(c);
            escaped = true;
            continue;
        }
        if c == '\'' && !in_double {
            in_single = !in_single;
            current.push(c);
            continue;
        }
        if c == '"' && !in_single {
            in_double = !in_double;
            current.push(c);
            continue;
        }
        if !in_single && !in_double {
            if c == ';' || c == '\n' {
                let trimmed = current.trim();
                if !trimmed.is_empty() {
                    clauses.push(trimmed.to_string());
                }
                current.clear();
                continue;
            }
            if c == '&' && chars.peek() == Some(&'&') {
                chars.next();
                let trimmed = current.trim();
                if !trimmed.is_empty() {
                    clauses.push(trimmed.to_string());
                }
                current.clear();
                continue;
            }
            if c == '|' {
                if chars.peek() == Some(&'|') {
                    chars.next();
                }
                let trimmed = current.trim();
                if !trimmed.is_empty() {
                    clauses.push(trimmed.to_string());
                }
                current.clear();
                continue;
            }
        }
        current.push(c);
    }
    let trimmed = current.trim();
    if !trimmed.is_empty() {
        clauses.push(trimmed.to_string());
    }
    clauses
}

fn is_shell_env_assignment(tok: &str) -> bool {
    let Some((name, _)) = tok.split_once('=') else {
        return false;
    };
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
        && name
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
}

fn extract_git_attribution_clause(clause: &str) -> Option<String> {
    let tokens: Vec<&str> = clause.split_whitespace().collect();
    let mut start = 0;
    while start < tokens.len() && is_shell_env_assignment(tokens[start]) {
        start += 1;
    }
    if start >= tokens.len() {
        return None;
    }
    let bin = tokens[start];
    if bin != "git" && !bin.ends_with("/git") {
        return None;
    }
    // Locate git subcommand, skipping known global flags.
    let mut i = start + 1;
    while i < tokens.len() {
        let t = tokens[i];
        if matches!(t, "-C" | "-c" | "--git-dir" | "--work-tree" | "--namespace" | "--config-env") {
            i += 2;
            continue;
        }
        if t.starts_with('-') {
            i += 1;
            continue;
        }
        let sub = t.to_ascii_lowercase();
        if GIT_ATTRIBUTION_SUBCOMMANDS.contains(&sub.as_str()) {
            return Some(tokens[start..].join(" "));
        }
        return None;
    }
    None
}

/// Extract ONLY git attribution clauses from a (possibly compound) shell command,
/// dropping all non-git clauses and leading env assignments so unrelated secrets never leak.
fn extract_git_attribution_clauses(cmd: &str) -> Option<String> {
    let kept: Vec<String> = split_shell_clauses(cmd)
        .into_iter()
        .filter_map(|c| extract_git_attribution_clause(&c))
        .collect();
    if kept.is_empty() {
        None
    } else {
        Some(kept.join(" && "))
    }
}

fn redact_url_credentials_in_token(tok: &str) -> String {
    let Some(scheme_pos) = tok.find("://") else {
        return tok.to_string();
    };
    let after_scheme = scheme_pos + 3;
    let rest = &tok[after_scheme..];
    // Find the first '@' before any path separator '/' or whitespace.
    let path_end = rest.find('/').unwrap_or(rest.len());
    let authority = &rest[..path_end];
    let Some(at_pos) = authority.rfind('@') else {
        return tok.to_string();
    };
    let prefix = &tok[..after_scheme];
    let host_and_rest = &rest[at_pos + 1..];
    format!("{prefix}[REDACTED]@{host_and_rest}")
}

fn redact_embedded_token_prefixes(tok: &str) -> String {
    const PREFIXES: &[&str] = &[
        "sk-",
        "nx_",
        "nxrelay_",
        "ghp_",
        "gho_",
        "xoxb-",
        "xoxp-",
        "AIza",
    ];
    let mut current = tok.to_string();
    for prefix in PREFIXES {
        while let Some(pos) = current.find(prefix) {
            let tail = &current[pos..];
            let end_offset = tail
                .find(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-' && c != '.')
                .unwrap_or(tail.len());
            if end_offset <= prefix.len() {
                break;
            }
            let mut next = String::with_capacity(current.len());
            next.push_str(&current[..pos]);
            next.push_str("[REDACTED_TOKEN]");
            next.push_str(&current[pos + end_offset..]);
            current = next;
        }
    }
    current
}

fn redact_secrets_line(line: &str) -> String {
    // Strip PEM blocks if present inline.
    if line.contains("BEGIN") && line.contains("PRIVATE KEY") {
        return "[REDACTED_PEM]".to_string();
    }
    let mut out = Vec::new();
    let tokens: Vec<&str> = line.split_whitespace().collect();
    let mut i = 0;
    while i < tokens.len() {
        let tok = tokens[i];
        let lower = tok.to_ascii_lowercase();

        // Bearer <token>
        if lower == "bearer" && i + 1 < tokens.len() {
            out.push("Bearer".to_string());
            out.push("[REDACTED]".to_string());
            i += 2;
            continue;
        }

        // CLI secret / user credential flags: --token <val>, -u <cred>, --user <cred>
        let is_secret_flag_bare = matches!(
            lower.as_str(),
            "-u"
                | "--user"
                | "--token"
                | "--password"
                | "--passwd"
                | "--secret"
                | "--api-key"
                | "--api_key"
                | "--auth-token"
                | "--auth_token"
        );
        if is_secret_flag_bare && i + 1 < tokens.len() {
            out.push(tok.to_string());
            out.push("[REDACTED]".to_string());
            i += 2;
            continue;
        }
        // Compact -uuser:pass form
        if tok.starts_with("-u") && tok.len() > 2 && !tok.starts_with("--") {
            out.push("-u[REDACTED]".to_string());
            i += 1;
            continue;
        }
        if let Some((flag, _val)) = tok.split_once('=') {
            let flag_lower = flag.to_ascii_lowercase();
            let flag_is_secret = flag_lower == "--user"
                || flag_lower.contains("token")
                || flag_lower.contains("secret")
                || flag_lower.contains("password")
                || flag_lower.contains("passwd")
                || flag_lower.contains("api_key")
                || flag_lower.contains("api-key")
                || flag_lower.contains("private_key")
                || flag_lower.contains("auth_key")
                || flag_lower.contains("cookie");
            if flag_is_secret {
                out.push(format!("{flag}=[REDACTED]"));
                i += 1;
                continue;
            }
        }

        // Authorization:/Cookie: headers
        if lower.starts_with("authorization:") || lower.starts_with("cookie:") {
            if let Some((hdr, _)) = tok.split_once(':') {
                out.push(format!("{hdr}:[REDACTED]"));
                i += 1;
                continue;
            }
        }

        // URL credentials + quoted/embedded token prefixes anywhere in token
        let sanitized = redact_embedded_token_prefixes(&redact_url_credentials_in_token(tok));
        out.push(sanitized);
        i += 1;
    }
    out.join(" ")
}

fn redact_secrets(text: &str) -> String {
    let mut lines = Vec::new();
    let mut in_pem = false;
    for raw_line in text.lines() {
        let upper = raw_line.to_ascii_uppercase();
        if upper.contains("-----BEGIN ") && upper.contains("PRIVATE KEY-----") {
            in_pem = true;
            lines.push("[REDACTED_PEM]".to_string());
            continue;
        }
        if in_pem {
            if upper.contains("-----END ") && upper.contains("PRIVATE KEY-----") {
                in_pem = false;
            }
            continue;
        }
        lines.push(redact_secrets_line(raw_line));
    }
    lines.join("\n")
}

fn filter_git_relevant_stdout(stdout: &str) -> Option<String> {
    let mut kept = Vec::new();
    for raw_line in stdout.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        let is_git_fact = (trimmed.starts_with('[') && trimmed.contains(']'))
            || lower.starts_with("preparing worktree")
            || lower.starts_with("switched to ")
            || lower.starts_with("already on ")
            || lower.starts_with("head is now at ")
            || lower.starts_with("created branch ")
            || lower.starts_with("deleted branch ")
            || lower.starts_with("updating ")
            || lower.starts_with("fast-forward")
            || lower.starts_with("merge made")
            || lower.starts_with("removing worktree")
            || lower.starts_with("fatal:")
            || lower.starts_with("error:");
        if is_git_fact {
            kept.push(redact_secrets_line(trimmed));
        }
    }
    if kept.is_empty() {
        return None;
    }
    Some(truncate_utf8(&kept.join("\n"), MAX_TOOL_STDOUT_BYTES))
}

fn parse_exit_code_from_text(text: &str) -> Option<i64> {
    for prefix in [
        "command exited with code",
        "exit code:",
        "exit code",
        "process exited with code",
    ] {
        let lower = text.to_ascii_lowercase();
        if let Some(pos) = lower.find(prefix) {
            let after = text[pos + prefix.len()..].trim_start();
            let num_str: String = after
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '-')
                .collect();
            if let Ok(code) = num_str.parse::<i64>() {
                return Some(code);
            }
        }
    }
    None
}

fn extract_command_and_cwd(data: &serde_json::Map<String, Value>) -> (Option<String>, Option<String>) {
    let input_val = data.get("input");
    let input_obj = input_val.and_then(Value::as_object);

    let command = data
        .get("command")
        .or_else(|| data.get("cmd"))
        .or_else(|| {
            input_obj.and_then(|i| {
                i.get("command")
                    .or_else(|| i.get("cmd"))
                    .or_else(|| i.get("CommandLine"))
                    .or_else(|| i.get("command_line"))
            })
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            input_obj
                .and_then(|i| i.get("args").or_else(|| i.get("argv")))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            input_val
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        });

    let cwd = data
        .get("cwd")
        .or_else(|| {
            input_obj.and_then(|i| {
                i.get("cwd")
                    .or_else(|| i.get("workdir"))
                    .or_else(|| i.get("workingDirectory"))
            })
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    (command, cwd)
}

fn flatten_output_text(val: Option<&Value>) -> String {
    let Some(v) = val else {
        return String::new();
    };
    match v {
        Value::String(s) => s.clone(),
        Value::Object(map) => {
            let mut parts = Vec::new();
            for key in ["stdout", "output", "text", "stderr", "error", "message"] {
                if let Some(s) = map.get(key).and_then(Value::as_str) {
                    if !s.trim().is_empty() {
                        parts.push(s.to_string());
                    }
                }
            }
            parts.join("\n")
        }
        Value::Array(arr) => arr
            .iter()
            .filter_map(|item| {
                item.as_str()
                    .map(ToString::to_string)
                    .or_else(|| item.get("text").and_then(Value::as_str).map(ToString::to_string))
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

#[derive(Clone, Debug)]
struct PendingToolInput {
    tool: Option<String>,
    command: String,
    cwd: Option<String>,
}

/// Stateful per-runner extractor that joins split `tool_call` (active input) + terminal
/// `tool_result` rows by tool ID across `record` and `record_batch` calls, skipping active
/// rows and preserving terminal exit codes / failure status (parity with `pact_git_reader.py`).
#[derive(Default)]
pub struct ToolBusExtractor {
    pending: HashMap<String, PendingToolInput>,
    order: VecDeque<String>,
    emitted: HashSet<String>,
    emitted_order: VecDeque<String>,
}

impl ToolBusExtractor {
    pub fn new() -> Self {
        Self::default()
    }

    fn mark_emitted(&mut self, key: String) -> bool {
        if !self.emitted.insert(key.clone()) {
            return false;
        }
        self.emitted_order.push_back(key);
        while self.emitted.len() > MAX_EMITTED_TOOL_IDS {
            if let Some(oldest) = self.emitted_order.pop_front() {
                self.emitted.remove(&oldest);
            } else {
                break;
            }
        }
        true
    }

    fn cache_pending(&mut self, key: String, entry: PendingToolInput) {
        if !self.pending.contains_key(&key) {
            self.order.push_back(key.clone());
        }
        self.pending.insert(key, entry);
        while self.pending.len() > MAX_PENDING_TOOL_INPUTS {
            if let Some(oldest) = self.order.pop_front() {
                self.pending.remove(&oldest);
            } else {
                break;
            }
        }
    }

    fn take_pending(&mut self, key: &str) -> Option<PendingToolInput> {
        let removed = self.pending.remove(key);
        if removed.is_some() {
            self.order.retain(|k| k != key);
        }
        removed
    }

    pub fn extract(&mut self, binding: &Value, events: &[Value]) -> Vec<Value> {
        let Some(agent_id) = binding
            .get("agentId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Vec::new();
        };
        let Some(session_id) = binding
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Vec::new();
        };
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mut out = Vec::new();

        for (idx, ev) in events.iter().enumerate() {
            let Some(doc) = ev.get("document").and_then(Value::as_object) else {
                continue;
            };
            let kind = doc.get("kind").and_then(Value::as_str).unwrap_or("");
            if !matches!(
                kind,
                "tool_call"
                    | "tool_result"
                    | "tool_use"
                    | "cmd.exec"
                    | "command.exec"
                    | "shell_exec"
            ) {
                continue;
            }
            let Some(data) = doc.get("data").and_then(Value::as_object) else {
                continue;
            };

            let tool_id = data
                .get("callId")
                .or_else(|| data.get("toolUseId"))
                .or_else(|| data.get("tool_use_id"))
                .or_else(|| data.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let raw_tool = data
                .get("tool")
                .or_else(|| data.get("name"))
                .or_else(|| data.get("toolName"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let status = data
                .get("status")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");

            let (row_cmd, row_cwd) = extract_command_and_cwd(data);
            let pending_key = tool_id.map(|tid| format!("{agent_id}:{tid}"));

            // Cache command/cwd on active or input rows so split terminal rows join cleanly.
            if let (Some(pkey), Some(cmd)) = (&pending_key, &row_cmd) {
                let prev_tool = self.pending.get(pkey).and_then(|p| p.tool.clone());
                self.cache_pending(
                    pkey.clone(),
                    PendingToolInput {
                        tool: raw_tool.clone().or(prev_tool),
                        command: redact_secrets(cmd),
                        cwd: row_cwd.as_deref().map(redact_secrets),
                    },
                );
            }

            // NEVER emit while status is active/non-terminal.
            if is_active_status(status) {
                continue;
            }

            let raw_output = {
                let a = flatten_output_text(data.get("output"));
                if !a.is_empty() {
                    a
                } else {
                    let b = flatten_output_text(data.get("stdout"));
                    if !b.is_empty() {
                        b
                    } else {
                        flatten_output_text(data.get("content"))
                    }
                }
            };

            let explicit_exit = data
                .get("exitCode")
                .or_else(|| data.get("exit_code"))
                .or_else(|| {
                    data.get("output")
                        .and_then(Value::as_object)
                        .and_then(|o| o.get("exitCode").or_else(|| o.get("exit_code")))
                })
                .and_then(Value::as_i64);
            let is_error_flag = data
                .get("isError")
                .or_else(|| data.get("is_error"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let exit_code = explicit_exit
                .or_else(|| parse_exit_code_from_text(&raw_output))
                .or_else(|| {
                    if is_error_flag || is_failed_status(status) {
                        Some(1)
                    } else if is_completed_status(status) {
                        Some(0)
                    } else {
                        None
                    }
                });

            let is_terminal = is_completed_status(status)
                || is_failed_status(status)
                || kind == "tool_result"
                || exit_code.is_some()
                || !raw_output.trim().is_empty();
            if !is_terminal {
                continue;
            }

            let cached = pending_key.as_deref().and_then(|k| self.take_pending(k));
            let eff_tool = raw_tool.or_else(|| cached.as_ref().and_then(|c| c.tool.clone()));
            let command = row_cmd
                .as_deref()
                .map(redact_secrets)
                .or_else(|| cached.as_ref().map(|c| c.command.clone()));
            let cwd = row_cwd
                .as_deref()
                .map(redact_secrets)
                .or_else(|| cached.as_ref().and_then(|c| c.cwd.clone()));

            if let Some(t) = &eff_tool {
                if !is_shell_tool_name(t) {
                    continue;
                }
            }
            let Some(raw_command) = command.filter(|s| !s.trim().is_empty()) else {
                continue;
            };
            let Some(git_only_command) = extract_git_attribution_clauses(&raw_command) else {
                continue;
            };
            let command = redact_secrets(&git_only_command);

            // Strict publish-once per (agent_id, tool_id) so duplicate terminal rows never
            // reuse an idempotencyKey with a mutated timestampMs/stdout payload.
            if let Some(pkey) = pending_key {
                if !self.mark_emitted(pkey) {
                    continue;
                }
            }

            let ts_ms = data
                .get("timestampMs")
                .or_else(|| doc.get("ts"))
                .and_then(Value::as_u64)
                .unwrap_or(now_ms);
            let inv_id = ev
                .get("invocationId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("unknown");
            let idem_key = match tool_id {
                Some(tid) => format!("pact-bus:{agent_id}:{tid}"),
                None => format!("pact-bus:{inv_id}:{idx}"),
            };

            let mut payload = serde_json::Map::new();
            payload.insert(
                "command".to_string(),
                json!(truncate_utf8(&command, MAX_TOOL_COMMAND_BYTES)),
            );
            if let Some(git_stdout) = filter_git_relevant_stdout(&raw_output) {
                payload.insert("stdout".to_string(), json!(git_stdout));
            }

            let mut env = serde_json::Map::new();
            env.insert("schemaVersion".to_string(), json!(1));
            env.insert("idempotencyKey".to_string(), json!(idem_key));
            env.insert("timestampMs".to_string(), json!(ts_ms));
            env.insert("source".to_string(), json!("pact.bus"));
            env.insert("agentId".to_string(), json!(agent_id));
            env.insert("sessionId".to_string(), json!(session_id));
            env.insert("kind".to_string(), json!("cmd.exec"));
            if let Some(code) = exit_code {
                env.insert("exitCode".to_string(), json!(code));
            }
            if let Some(dir) = cwd.filter(|s| !s.is_empty()) {
                env.insert(
                    "cwd".to_string(),
                    json!(truncate_utf8(&dir, MAX_TOOL_CWD_BYTES)),
                );
            }
            env.insert("payload".to_string(), Value::Object(payload));
            out.push(Value::Object(env));
        }

        out
    }
}

#[cfg(test)]
pub fn extract_tool_bus_events(binding: &Value, events: &[Value]) -> Vec<Value> {
    let mut extractor = ToolBusExtractor::new();
    extractor.extract(binding, events)
}

pub fn extract_user_input_notifications(binding: &Value, events: &[Value]) -> Vec<Value> {
    let Some(agent_id) = binding
        .get("agentId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Vec::new();
    };
    let Some(session_id) = binding
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Vec::new();
    };
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let mut out = Vec::new();
    for ev in events {
        let Some(doc) = ev.get("document").and_then(Value::as_object) else {
            continue;
        };
        if doc.get("kind").and_then(Value::as_str) != Some("user_input") {
            continue;
        }
        let Some(data) = doc.get("data").and_then(Value::as_object) else {
            continue;
        };
        let Some(client_message_id) = data
            .get("clientMessageId")
            .or_else(|| data.get("client_message_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let trace_id = data
            .get("traceId")
            .or_else(|| data.get("trace_id"))
            .or_else(|| ev.get("traceId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let mut payload = serde_json::Map::new();
        payload.insert("kind".to_string(), json!("pact_recorded"));
        payload.insert("tier".to_string(), json!("pact"));
        payload.insert("agentId".to_string(), json!(agent_id));
        payload.insert("sessionId".to_string(), json!(session_id));
        payload.insert("clientMessageId".to_string(), json!(client_message_id));
        if let Some(tid) = trace_id {
            payload.insert("traceId".to_string(), json!(tid));
        }
        payload.insert("ts".to_string(), json!(now_ms));
        out.push(Value::Object(payload));
    }
    out
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SpooledToolEvent {
    idempotency_key: String,
    payload_b64: String,
}

struct ToolBusSpool {
    path: PathBuf,
    entries: VecDeque<SpooledToolEvent>,
}

impl ToolBusSpool {
    fn open(path: PathBuf) -> Self {
        let mut entries = VecDeque::new();
        if let Ok(meta) = std::fs::symlink_metadata(&path) {
            if !meta.file_type().is_symlink() && meta.file_type().is_file() {
                if let Ok(raw) = std::fs::read_to_string(&path) {
                    for line in raw.lines() {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let Ok(entry) = serde_json::from_str::<SpooledToolEvent>(trimmed) {
                            entries.push_back(entry);
                        }
                    }
                }
            }
        }
        while entries.len() > MAX_TOOL_SPOOL_ENTRIES {
            entries.pop_front();
        }
        Self { path, entries }
    }

    fn push(&mut self, event: &Value) {
        let Some(idem_key) = event
            .get("idempotencyKey")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        let Ok(raw) = serde_json::to_vec(event) else {
            return;
        };
        let entry = SpooledToolEvent {
            idempotency_key: idem_key.to_string(),
            payload_b64: base64_encode(&raw),
        };
        if self
            .entries
            .iter()
            .any(|e| e.idempotency_key == entry.idempotency_key)
        {
            return;
        }
        if self.entries.len() >= MAX_TOOL_SPOOL_ENTRIES {
            self.entries.pop_front();
        }
        self.entries.push_back(entry);
        let _ = self.persist();
    }

    fn peek(&self) -> Option<SpooledToolEvent> {
        self.entries.front().cloned()
    }

    fn ack_front(&mut self, idempotency_key: &str) {
        if self
            .entries
            .front()
            .is_some_and(|e| e.idempotency_key == idempotency_key)
        {
            self.entries.pop_front();
            let _ = self.persist();
        }
    }

    fn persist(&self) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if let Ok(meta) = std::fs::symlink_metadata(&self.path) {
            if meta.file_type().is_symlink() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "refusing symlink spool path",
                ));
            }
        }
        let tmp_path = self.path.with_extension(format!(
            "tmp.{}.{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let mut f: File = crate::storage::open_private_new_file(&tmp_path)?;
        for entry in &self.entries {
            if let Ok(line) = serde_json::to_string(entry) {
                writeln!(f, "{line}")?;
            }
        }
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp_path, &self.path)?;
        Ok(())
    }
}

fn ensure_tool_bus_destination(endpoint_path: &Path) -> bool {
    let reg = send_ipc_query_result(
        endpoint_path,
        "bus.register",
        &json!({ "name": BOARD_TOOL_BUS_CONSUMER }),
        true,
    );
    if reg.is_none() {
        return false;
    }
    let created = send_ipc_query_result(
        endpoint_path,
        "bus.create",
        &json!({
            "channel": PACT_TOOL_EVENTS_CHANNEL,
            "channelType": "normal",
        }),
        true,
    );
    if created.is_none() {
        return false;
    }
    let sub = send_ipc_query_result(
        endpoint_path,
        "bus.subscribe",
        &json!({
            "channel": PACT_TOOL_EVENTS_CHANNEL,
            "name": BOARD_TOOL_BUS_CONSUMER,
        }),
        true,
    );
    sub.is_some()
}

pub struct PactDeliveryNotifier {
    proxy_tx: Option<SyncSender<Value>>,
    proxy_handle: Option<JoinHandle<()>>,
    tool_spool: Arc<Mutex<ToolBusSpool>>,
    tool_wake_tx: Option<SyncSender<()>>,
    tool_stop: Arc<AtomicBool>,
    tool_handle: Option<JoinHandle<()>>,
}

impl PactDeliveryNotifier {
    pub fn start_with_spool_dir(spool_dir: &Path) -> Self {
        Self::start_with_endpoint_and_spool(
            default_daemon_endpoint_path(),
            spool_dir.join(TOOL_BUS_SPOOL_FILENAME),
        )
    }

    pub fn start_with_endpoint_and_spool(endpoint_path: PathBuf, spool_path: PathBuf) -> Self {
        // Dedicated proxy.event worker so tool bus backpressure can NEVER starve proxy.event.
        let (proxy_tx, proxy_rx) = mpsc::sync_channel::<Value>(MAX_PROXY_QUEUE_SIZE);
        let proxy_endpoint = endpoint_path.clone();
        let proxy_handle = thread::Builder::new()
            .name("pact-proxy-notify".to_string())
            .spawn(move || {
                while let Ok(ev) = proxy_rx.recv() {
                    let _ = send_ipc_query_result(&proxy_endpoint, "proxy.event", &ev, false);
                }
            })
            .ok();

        // Dedicated durable-spool tool bus worker with destination ensure + top-level idempotencyKey.
        let tool_spool = Arc::new(Mutex::new(ToolBusSpool::open(spool_path)));
        let (tool_wake_tx, tool_wake_rx) = mpsc::sync_channel::<()>(16);
        let tool_stop = Arc::new(AtomicBool::new(false));
        let worker_spool = Arc::clone(&tool_spool);
        let worker_stop = Arc::clone(&tool_stop);
        let tool_handle = thread::Builder::new()
            .name("pact-tool-bus-relay".to_string())
            .spawn(move || {
                let mut destination_ready = false;
                let mut backoff_ms = INITIAL_RETRY_BACKOFF_MS;
                loop {
                    // Drain all spooled events while destination is reachable.
                    let mut had_pending_failure = false;
                    loop {
                        let next = {
                            let guard = worker_spool.lock().unwrap();
                            guard.peek()
                        };
                        let Some(entry) = next else {
                            backoff_ms = INITIAL_RETRY_BACKOFF_MS;
                            break;
                        };
                        if !destination_ready {
                            if !ensure_tool_bus_destination(&endpoint_path) {
                                had_pending_failure = true;
                                break;
                            }
                            destination_ready = true;
                        }
                        let send_params = json!({
                            "channel": PACT_TOOL_EVENTS_CHANNEL,
                            "payload": entry.payload_b64,
                            "ttlMs": TOOL_BUS_TTL_MS,
                            "idempotencyKey": entry.idempotency_key,
                        });
                        match send_ipc_query_outcome(
                            &endpoint_path,
                            "bus.send",
                            &send_params,
                            true,
                        ) {
                            IpcCallOutcome::Ok(res)
                                if res
                                    .get("fanout")
                                    .and_then(Value::as_u64)
                                    .is_some_and(|fanout| fanout >= 1) =>
                            {
                                let mut guard = worker_spool.lock().unwrap();
                                guard.ack_front(&entry.idempotency_key);
                                backoff_ms = INITIAL_RETRY_BACKOFF_MS;
                            }
                            IpcCallOutcome::PermanentError(_code) => {
                                // Drop permanently rejected / 409 Conflict poison entry so it
                                // never head-of-line deadlocks subsequent valid spool entries.
                                let mut guard = worker_spool.lock().unwrap();
                                guard.ack_front(&entry.idempotency_key);
                                backoff_ms = INITIAL_RETRY_BACKOFF_MS;
                            }
                            IpcCallOutcome::Ok(_) | IpcCallOutcome::TransientError => {
                                // Daemon restarted, unreachable, or subscriber vanished (fanout == 0).
                                destination_ready = false;
                                had_pending_failure = true;
                                break;
                            }
                        }
                    }

                    if worker_stop.load(Ordering::Acquire) {
                        // On shutdown, stop once queue is empty or daemon is unreachable.
                        break;
                    }

                    if had_pending_failure {
                        match tool_wake_rx.recv_timeout(Duration::from_millis(backoff_ms)) {
                            Ok(()) => {
                                // Drain any coalesced wakes.
                                while tool_wake_rx.try_recv().is_ok() {}
                            }
                            Err(RecvTimeoutError::Timeout) => {
                                backoff_ms = (backoff_ms * 2).min(MAX_RETRY_BACKOFF_MS);
                            }
                            Err(RecvTimeoutError::Disconnected) => break,
                        }
                    } else {
                        match tool_wake_rx.recv() {
                            Ok(()) => {
                                while tool_wake_rx.try_recv().is_ok() {}
                            }
                            Err(_) => break,
                        }
                    }
                }
            })
            .ok();

        // Trigger initial startup drain in case the spool had pending entries from a prior run.
        let _ = tool_wake_tx.try_send(());

        Self {
            proxy_tx: Some(proxy_tx),
            proxy_handle,
            tool_spool,
            tool_wake_tx: Some(tool_wake_tx),
            tool_stop,
            tool_handle,
        }
    }

    pub fn notify(&self, event: Value) {
        if let Some(tx) = &self.proxy_tx {
            // Best-effort non-blocking send; never block PACT recording.
            let _ = tx.try_send(event);
        }
    }

    pub fn publish_tool_event(&self, event: Value) {
        {
            let mut guard = self.tool_spool.lock().unwrap();
            guard.push(&event);
        }
        if let Some(tx) = &self.tool_wake_tx {
            let _ = tx.try_send(());
        }
    }
}

impl Drop for PactDeliveryNotifier {
    fn drop(&mut self) {
        self.proxy_tx.take();
        if let Some(handle) = self.proxy_handle.take() {
            let _ = handle.join();
        }
        self.tool_stop.store(true, Ordering::Release);
        self.tool_wake_tx.take();
        if let Some(handle) = self.tool_handle.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::net::UnixListener;

    #[test]
    fn extractor_joins_split_active_input_and_terminal_result_and_preserves_failure_status() {
        let binding = json!({ "agentId": "a_worker", "sessionId": "s_worker" });
        let mut extractor = ToolBusExtractor::new();

        // Batch 1: active tool_call with command, NO terminal output -> MUST NOT emit.
        let first_batch = vec![
            json!({
                "invocationId": "inv_1",
                "document": {
                    "kind": "tool_call",
                    "ts": 1_700_000_001_000u64,
                    "data": {
                        "id": "call_split_ok",
                        "tool": "run_command",
                        "status": "in_progress",
                        "input": {
                            "command": "git worktree add -b feat/demo-worktree /tmp/wt-demo main",
                            "cwd": "/tmp/repo"
                        }
                    }
                }
            }),
            json!({
                "invocationId": "inv_2",
                "document": {
                    "kind": "tool_call",
                    "ts": 1_700_000_002_000u64,
                    "data": {
                        "id": "call_rm_fail",
                        "tool": "bash",
                        "status": "running",
                        "input": {
                            "command": "git worktree remove /tmp/wt-demo",
                            "cwd": "/tmp/repo"
                        }
                    }
                }
            }),
            // Non-git command with secrets -> must NEVER emit even when completed.
            json!({
                "invocationId": "inv_3",
                "document": {
                    "kind": "tool_result",
                    "ts": 1_700_000_003_000u64,
                    "data": {
                        "id": "call_secret",
                        "tool": "bash",
                        "status": "completed",
                        "command": "curl -H 'Authorization: Bearer sk-secret12345678' https://example.com",
                        "output": "SUPER_SECRET_BODY",
                        "exitCode": 0
                    }
                }
            }),
        ];
        assert!(
            extractor.extract(&binding, &first_batch).is_empty(),
            "active rows and non-git commands must not emit"
        );

        // Batch 2: terminal tool_result rows lacking command (joined via tool_id).
        let second_batch = vec![
            json!({
                "invocationId": "inv_4",
                "document": {
                    "kind": "tool_result",
                    "ts": 1_700_000_004_000u64,
                    "data": {
                        "id": "call_split_ok",
                        "status": "completed",
                        "output": "Preparing worktree (new branch 'feat/demo-worktree')\nUNRELATED_NOISE_LINE",
                        "exitCode": 0
                    }
                }
            }),
            json!({
                "invocationId": "inv_5",
                "document": {
                    "kind": "tool_result",
                    "ts": 1_700_000_005_000u64,
                    "data": {
                        "id": "call_rm_fail",
                        "status": "failed",
                        "output": "fatal: '/tmp/wt-demo' contains modified or untracked files"
                    }
                }
            }),
        ];
        let out = extractor.extract(&binding, &second_batch);
        assert_eq!(out.len(), 2);

        assert_eq!(out[0]["idempotencyKey"], json!("pact-bus:a_worker:call_split_ok"));
        assert_eq!(out[0]["exitCode"], json!(0));
        assert_eq!(out[0]["cwd"], json!("/tmp/repo"));
        assert_eq!(
            out[0]["payload"]["command"],
            json!("git worktree add -b feat/demo-worktree /tmp/wt-demo main")
        );
        // Arbitrary non-git stdout line stripped; git fact line preserved.
        let stdout0 = out[0]["payload"]["stdout"].as_str().unwrap();
        assert!(stdout0.contains("Preparing worktree"));
        assert!(!stdout0.contains("UNRELATED_NOISE_LINE"));

        // Failed git worktree remove preserves non-zero exitCode.
        assert_eq!(out[1]["idempotencyKey"], json!("pact-bus:a_worker:call_rm_fail"));
        assert_eq!(out[1]["exitCode"], json!(1));
        assert_eq!(
            out[1]["payload"]["command"],
            json!("git worktree remove /tmp/wt-demo")
        );
    }

    #[cfg(unix)]
    #[test]
    fn durable_spool_recovers_after_offline_daemon_and_sends_top_level_idempotency_key() {
        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("daemon.sock");
        let ep_path = dir.path().join("daemon-ipc-endpoint.json");
        let spool_path = dir.path().join(TOOL_BUS_SPOOL_FILENAME);
        std::fs::write(
            &ep_path,
            json!({
                "version": 1,
                "path": sock_path.to_str().unwrap(),
                "token": "tok-test",
                "daemonBootId": "boot-1"
            })
            .to_string(),
        )
        .unwrap();

        let event = json!({
            "schemaVersion": 1,
            "idempotencyKey": "pact-bus:a_worker:call_1",
            "timestampMs": 1_700_000_000_000u64,
            "source": "pact.bus",
            "agentId": "a_worker",
            "sessionId": "s_worker",
            "kind": "cmd.exec",
            "exitCode": 0,
            "payload": { "command": "git commit -m 'demo fix'" }
        });

        // 1. Daemon is offline: publish_tool_event persists to durable spool, drop notifier (simulate restart).
        {
            let notifier = PactDeliveryNotifier::start_with_endpoint_and_spool(
                ep_path.clone(),
                spool_path.clone(),
            );
            notifier.publish_tool_event(event.clone());
            thread::sleep(Duration::from_millis(50));
        }
        let spooled = std::fs::read_to_string(&spool_path).expect("spool persisted");
        assert!(spooled.contains("pact-bus:a_worker:call_1"));

        // 2. Start mock daemon; first bus.send returns fanout:0 (forces retry), second returns fanout:1.
        let listener = UnixListener::bind(&sock_path).expect("bind mock daemon");
        let received = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let rec_clone = Arc::clone(&received);
        let server = thread::spawn(move || {
            let mut send_calls = 0usize;
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let mut len_buf = [0u8; 4];
                if stream.read_exact(&mut len_buf).is_err() {
                    continue;
                }
                let n = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; n];
                if stream.read_exact(&mut body).is_err() {
                    continue;
                }
                let req: Value = serde_json::from_slice(&body).unwrap();
                let req_id = req["requestId"].as_str().unwrap().to_string();
                let method = req["call"]["method"].as_str().unwrap().to_string();
                let params = req["call"]["params"].clone();
                rec_clone.lock().unwrap().push((method.clone(), params));

                let result = if method == "bus.send" {
                    send_calls += 1;
                    if send_calls == 1 {
                        json!({"id": "m1", "messageId": "m1", "fanout": 0})
                    } else {
                        json!({"id": "m1", "messageId": "m1", "fanout": 1})
                    }
                } else {
                    json!({"ok": true})
                };
                let resp = json!({"version": 1, "requestId": req_id, "result": result});
                let resp_bytes = serde_json::to_vec(&resp).unwrap();
                let _ = stream.write_all(&(resp_bytes.len() as u32).to_be_bytes());
                let _ = stream.write_all(&resp_bytes);
                if send_calls >= 2 {
                    break;
                }
            }
        });

        // 3. Restart notifier: automatically replays durable spool, retries fanout:0, succeeds on fanout:1.
        let notifier = PactDeliveryNotifier::start_with_endpoint_and_spool(
            ep_path.clone(),
            spool_path.clone(),
        );
        for _ in 0..40 {
            if std::fs::read_to_string(&spool_path)
                .unwrap_or_default()
                .trim()
                .is_empty()
            {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        drop(notifier);
        let _ = server.join();

        assert!(
            std::fs::read_to_string(&spool_path)
                .unwrap_or_default()
                .trim()
                .is_empty(),
            "spool should be empty after fanout>=1 delivery"
        );
        let calls = received.lock().unwrap();
        assert!(calls.iter().any(|(m, _)| m == "bus.register"));
        assert!(calls.iter().any(|(m, _)| m == "bus.create"));
        assert!(calls.iter().any(|(m, _)| m == "bus.subscribe"));
        let sends: Vec<&Value> = calls
            .iter()
            .filter(|(m, _)| m == "bus.send")
            .map(|(_, p)| p)
            .collect();
        assert_eq!(sends.len(), 2);
        assert_eq!(sends[0]["idempotencyKey"], json!("pact-bus:a_worker:call_1"));
        assert_eq!(sends[0]["payload"], sends[1]["payload"]);
        assert_eq!(sends[0]["idempotencyKey"], sends[1]["idempotencyKey"]);
    }

    #[test]
    fn extractor_enforces_publish_once_strips_non_git_clauses_and_redacts_urls_and_quoted_tokens() {
        let binding = json!({ "agentId": "a_worker", "sessionId": "s_worker" });
        let mut extractor = ToolBusExtractor::new();

        // 1. Compound non-git command with `git status` + `echo commit` MUST NOT emit.
        let non_git_compound = vec![json!({
            "invocationId": "inv_10",
            "document": {
                "kind": "tool_result",
                "ts": 1_700_000_010_000u64,
                "data": {
                    "id": "call_compound_skip",
                    "tool": "bash",
                    "status": "completed",
                    "command": "curl -u admin:supersecret https://api.example.com && git status && echo commit",
                    "exitCode": 0
                }
            }
        })];
        assert!(extractor.extract(&binding, &non_git_compound).is_empty());

        // 2. Compound command with secret non-git clause + git clone with URL creds & quoted tokens:
        //    ONLY the redacted git clause is emitted; non-git clause & env assignment stripped.
        let mixed = vec![json!({
            "invocationId": "inv_11",
            "document": {
                "kind": "tool_result",
                "ts": 1_700_000_011_000u64,
                "data": {
                    "id": "call_dup_id",
                    "tool": "bash",
                    "status": "completed",
                    "command": "SECRET_KEY=topsecret curl -u alice:pw123 https://api.example.com && git clone https://ghp_1234567890abcdef@github.com/org/repo.git && git commit -m \"ref sk-9876543210abcdef and nx_secretvalue999\"",
                    "exitCode": 0
                }
            }
        })];
        let out1 = extractor.extract(&binding, &mixed);
        assert_eq!(out1.len(), 1);
        let cmd = out1[0]["payload"]["command"].as_str().unwrap();
        assert!(!cmd.contains("curl"));
        assert!(!cmd.contains("alice:pw123"));
        assert!(!cmd.contains("topsecret"));
        assert!(!cmd.contains("ghp_1234567890abcdef"));
        assert!(!cmd.contains("sk-9876543210abcdef"));
        assert!(!cmd.contains("nx_secretvalue999"));
        assert!(cmd.contains("git clone https://[REDACTED]@github.com/org/repo.git"));
        assert!(cmd.contains("[REDACTED_TOKEN]"));

        // 3. Second terminal row with SAME (agent_id, tool_id) and mutated timestamp/stdout -> ignored (publish-once)!
        let dup_terminal = vec![json!({
            "invocationId": "inv_12",
            "document": {
                "kind": "tool_result",
                "ts": 1_700_000_099_000u64,
                "data": {
                    "id": "call_dup_id",
                    "tool": "bash",
                    "status": "completed",
                    "command": "git commit -m 'different payload'",
                    "exitCode": 0
                }
            }
        })];
        assert!(
            extractor.extract(&binding, &dup_terminal).is_empty(),
            "duplicate terminal row for same (agent_id, tool_id) must be suppressed"
        );

        // 4. Direct redaction checks for user:pass URLs and -u/--user flags.
        assert_eq!(
            redact_secrets_line("git push https://bob:s3cr3t@git.example.com/repo.git"),
            "git push https://[REDACTED]@git.example.com/repo.git"
        );
        assert_eq!(
            redact_secrets_line("cmd -u alice:pw --user=bob:pw2 --user carol:pw3"),
            "cmd -u [REDACTED] --user=[REDACTED] --user [REDACTED]"
        );
    }

    #[cfg(unix)]
    #[test]
    fn permanent_conflict_poison_entry_is_dropped_without_head_of_line_deadlocking_spool() {
        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("daemon.sock");
        let ep_path = dir.path().join("daemon-ipc-endpoint.json");
        let spool_path = dir.path().join(TOOL_BUS_SPOOL_FILENAME);
        std::fs::write(
            &ep_path,
            json!({
                "version": 1,
                "path": sock_path.to_str().unwrap(),
                "token": "tok-test",
                "daemonBootId": "boot-conflict"
            })
            .to_string(),
        )
        .unwrap();

        let listener = UnixListener::bind(&sock_path).expect("bind mock daemon");
        let delivered_keys = Arc::new(Mutex::new(Vec::<String>::new()));
        let dk_clone = Arc::clone(&delivered_keys);
        let server = thread::spawn(move || {
            let mut sends = 0usize;
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let mut len_buf = [0u8; 4];
                if stream.read_exact(&mut len_buf).is_err() {
                    continue;
                }
                let n = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; n];
                if stream.read_exact(&mut body).is_err() {
                    continue;
                }
                let req: Value = serde_json::from_slice(&body).unwrap();
                let req_id = req["requestId"].as_str().unwrap().to_string();
                let method = req["call"]["method"].as_str().unwrap().to_string();
                let params = req["call"]["params"].clone();

                let resp = if method == "bus.send" {
                    sends += 1;
                    let key = params["idempotencyKey"].as_str().unwrap_or("").to_string();
                    if key == "pact-bus:poison" {
                        json!({
                            "version": 1,
                            "requestId": req_id,
                            "error": { "code": -32004, "message": "idempotency key conflict" }
                        })
                    } else {
                        dk_clone.lock().unwrap().push(key);
                        json!({
                            "version": 1,
                            "requestId": req_id,
                            "result": { "id": "m2", "messageId": "m2", "fanout": 1 }
                        })
                    }
                } else {
                    json!({ "version": 1, "requestId": req_id, "result": { "ok": true } })
                };
                let resp_bytes = serde_json::to_vec(&resp).unwrap();
                let _ = stream.write_all(&(resp_bytes.len() as u32).to_be_bytes());
                let _ = stream.write_all(&resp_bytes);
                if sends >= 2 {
                    break;
                }
            }
        });

        let notifier = PactDeliveryNotifier::start_with_endpoint_and_spool(
            ep_path.clone(),
            spool_path.clone(),
        );
        notifier.publish_tool_event(json!({
            "schemaVersion": 1,
            "idempotencyKey": "pact-bus:poison",
            "source": "pact.bus",
            "agentId": "a_worker",
            "sessionId": "s_worker",
            "kind": "cmd.exec",
            "payload": { "command": "git commit -m 'poison'" }
        }));
        notifier.publish_tool_event(json!({
            "schemaVersion": 1,
            "idempotencyKey": "pact-bus:good_after_poison",
            "source": "pact.bus",
            "agentId": "a_worker",
            "sessionId": "s_worker",
            "kind": "cmd.exec",
            "payload": { "command": "git commit -m 'good'" }
        }));

        for _ in 0..40 {
            if delivered_keys.lock().unwrap().contains(&"pact-bus:good_after_poison".to_string()) {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        drop(notifier);
        let _ = server.join();

        assert_eq!(
            *delivered_keys.lock().unwrap(),
            vec!["pact-bus:good_after_poison".to_string()]
        );
        assert!(
            std::fs::read_to_string(&spool_path)
                .unwrap_or_default()
                .trim()
                .is_empty(),
            "spool should be empty after dropping poison entry and delivering good entry"
        );
    }

    #[cfg(unix)]
    #[test]
    fn preexisting_outbox_drains_exactly_once_and_proxy_event_reaches_explicit_endpoint() {
        use std::os::unix::net::UnixListener;

        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("daemon-ipc.sock");
        let ep_path = dir.path().join("daemon-ipc-endpoint.json");
        let spool_path = dir.path().join(TOOL_BUS_SPOOL_FILENAME);

        // Pre-populate .tool-bus-outbox.jsonl as if accumulated while hook-runner had no endpoint.
        let mut pre_spool = ToolBusSpool::open(spool_path.clone());
        for idx in 1..=3 {
            pre_spool.push(&json!({
                "schemaVersion": 1,
                "idempotencyKey": format!("pact-bus:preexisting:{idx}"),
                "source": "pact.bus",
                "agentId": "a_worker",
                "sessionId": "s_worker",
                "kind": "cmd.exec",
                "payload": { "command": format!("git checkout -b fix/pre-{idx}") }
            }));
        }
        drop(pre_spool);
        assert_eq!(
            std::fs::read_to_string(&spool_path)
                .expect("preexisting spool")
                .lines()
                .count(),
            3
        );

        let listener = UnixListener::bind(&sock_path).expect("bind unix sock");
        listener
            .set_nonblocking(true)
            .expect("set nonblocking listener");
        std::fs::write(
            &ep_path,
            json!({ "path": sock_path, "token": "tok-preexisting" }).to_string(),
        )
        .expect("write endpoint");

        let delivered_bus_keys = Arc::new(Mutex::new(Vec::<String>::new()));
        let delivered_proxy_ids = Arc::new(Mutex::new(Vec::<String>::new()));
        let stop_server = Arc::new(AtomicBool::new(false));
        let srv_bus = Arc::clone(&delivered_bus_keys);
        let srv_proxy = Arc::clone(&delivered_proxy_ids);
        let srv_stop = Arc::clone(&stop_server);
        let server = thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while !srv_stop.load(Ordering::Acquire) && std::time::Instant::now() < deadline {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let mut len_buf = [0u8; 4];
                        if stream.read_exact(&mut len_buf).is_err() {
                            continue;
                        }
                        let len = u32::from_be_bytes(len_buf) as usize;
                        let mut body = vec![0u8; len];
                        if stream.read_exact(&mut body).is_err() {
                            continue;
                        }
                        let req: Value = serde_json::from_slice(&body).expect("parse req");
                        let method = req["call"]["method"].as_str().unwrap_or("");
                        let params = &req["call"]["params"];
                        if method == "bus.send" {
                            if let Some(k) = params["idempotencyKey"].as_str() {
                                srv_bus.lock().unwrap().push(k.to_string());
                            }
                            let resp = serde_json::to_vec(&json!({
                                "version": 1,
                                "requestId": req["requestId"],
                                "result": { "fanout": 1, "admitted": true }
                            }))
                            .unwrap();
                            let _ = stream.write_all(&(resp.len() as u32).to_be_bytes());
                            let _ = stream.write_all(&resp);
                        } else if method == "proxy.event" {
                            if let Some(cid) = params["clientMessageId"].as_str() {
                                srv_proxy.lock().unwrap().push(cid.to_string());
                            }
                        } else {
                            let resp = serde_json::to_vec(&json!({
                                "version": 1,
                                "requestId": req["requestId"],
                                "result": { "ok": true }
                            }))
                            .unwrap();
                            let _ = stream.write_all(&(resp.len() as u32).to_be_bytes());
                            let _ = stream.write_all(&resp);
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        // First boot with explicit endpoint: drains all 3 pre-existing spool entries + delivers proxy.event.
        let notifier1 = PactDeliveryNotifier::start_with_endpoint_and_spool(
            ep_path.clone(),
            spool_path.clone(),
        );
        notifier1.notify(json!({
            "kind": "pact_recorded",
            "tier": "pact",
            "agentId": "a_worker",
            "sessionId": "s_worker",
            "clientMessageId": "cm_proxy_1",
            "ts": 1000
        }));

        for _ in 0..60 {
            if delivered_bus_keys.lock().unwrap().len() == 3
                && delivered_proxy_ids.lock().unwrap().len() == 1
            {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        drop(notifier1);

        // Verify spool is now empty and a second restart produces zero duplicate bus.send calls.
        assert!(
            std::fs::read_to_string(&spool_path)
                .unwrap_or_default()
                .trim()
                .is_empty(),
            "spool must be empty after initial startup drain"
        );
        let notifier2 = PactDeliveryNotifier::start_with_endpoint_and_spool(
            ep_path.clone(),
            spool_path.clone(),
        );
        thread::sleep(Duration::from_millis(150));
        drop(notifier2);

        stop_server.store(true, Ordering::Release);
        let _ = server.join();

        assert_eq!(
            *delivered_bus_keys.lock().unwrap(),
            vec![
                "pact-bus:preexisting:1".to_string(),
                "pact-bus:preexisting:2".to_string(),
                "pact-bus:preexisting:3".to_string(),
            ]
        );
        assert_eq!(
            *delivered_proxy_ids.lock().unwrap(),
            vec!["cm_proxy_1".to_string()]
        );
    }
}
