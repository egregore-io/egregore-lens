// SPDX-License-Identifier: MIT
//! Dedicated multi-threaded local read server hosted inside the long-lived `hook-runner` process.
//!
//! Serves read-only `history`, `status`, and `gaps` queries on dedicated reader threads with
//! per-thread cached `PactFileReadHandle`s anchored to the last committed revision, so reads
//! never contend with the writer thread and Nexus never spawns a subprocess per read.

use crate::history::ReadHandleCache;
use crate::hook_service::handle_hook_service_request_cached;
use crate::protocol::{
    RecorderError, decode_json, encode_response, err_response, ok_response, read_frame,
    validate_identifier,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub const RECORDER_READ_ENDPOINT_FILENAME: &str = "recorder-read-endpoint.json";
const RECORDER_READ_SOCKET_FILENAME: &str = "recorder-read.sock";
const MAX_CONCURRENT_READERS: usize = 8;
const CLIENT_IO_TIMEOUT: Duration = Duration::from_secs(30);
const ACCEPT_POLL_INTERVAL: Duration = Duration::from_millis(25);
#[cfg(unix)]
const MAX_UNIX_SOCK_PATH_BYTES: usize = 96;

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn root_digest_hex(root: &Path) -> String {
    let canonical = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let digest = Sha256::digest(canonical.to_string_lossy().as_bytes());
    hex::encode(&digest[..8])
}

fn write_endpoint_descriptor(
    root: &Path,
    transport: &str,
    address: &str,
    token: &str,
    generation: &str,
) -> io::Result<()> {
    let payload = json!({
        "version": 1,
        "transport": transport,
        "address": address,
        "token": token,
        "generation": generation,
        "pid": std::process::id(),
    });
    let bytes = serde_json::to_vec(&payload)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let endpoint_path = root.join(RECORDER_READ_ENDPOINT_FILENAME);
    let tmp_path = root.join(format!(
        ".{RECORDER_READ_ENDPOINT_FILENAME}.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    {
        #[cfg(unix)]
        let mut f = {
            use std::os::unix::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)?
        };
        #[cfg(not(unix))]
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp_path, &endpoint_path)?;
    Ok(())
}

fn remove_endpoint_if_owned(root: &Path, generation: &str) {
    let endpoint_path = root.join(RECORDER_READ_ENDPOINT_FILENAME);
    let owned = fs::read(&endpoint_path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .is_some_and(|v| v.get("generation").and_then(Value::as_str) == Some(generation));
    if owned {
        let _ = fs::remove_file(&endpoint_path);
    }
}

fn serve_read_connection<S: Read + Write>(
    root: &Path,
    expected_token: &str,
    shutdown: &AtomicBool,
    mut stream: S,
) {
    let mut cache = ReadHandleCache::default();
    let mut reader = BufReader::new(&mut stream);

    loop {
        if shutdown.load(Ordering::Acquire) {
            break;
        }
        let raw = match read_frame(&mut reader) {
            Ok(Some(bytes)) => bytes,
            Ok(None) | Err(_) => break,
        };
        if !raw.ends_with(b"\n") {
            break;
        }

        let mut request_id: Option<String> = None;
        let resp_val = match decode_json(&raw) {
            Ok(mut req) => {
                if let Some(id) = req
                    .get("request_id")
                    .and_then(Value::as_str)
                    .map(|s| s.to_string())
                {
                    if validate_identifier(&Value::String(id.clone()), false).is_ok() {
                        request_id = Some(id);
                    }
                }
                let supplied_token = req
                    .as_object_mut()
                    .and_then(|obj| obj.remove("token"))
                    .and_then(|v| v.as_str().map(str::to_string));
                match supplied_token {
                    Some(ref tok) if constant_time_eq(tok.as_bytes(), expected_token.as_bytes()) => {
                        match handle_hook_service_request_cached(root, &req, &mut cache) {
                            Ok(res) => ok_response(request_id.as_deref(), res),
                            Err(err) => err_response(request_id.as_deref(), &err),
                        }
                    }
                    _ => err_response(request_id.as_deref(), &RecorderError::new("unauthorized")),
                }
            }
            Err(err) => err_response(None, &err),
        };

        let wire = match encode_response(&resp_val) {
            Ok(b) => b,
            Err(err) => encode_response(&err_response(request_id.as_deref(), &err))
                .unwrap_or_else(|_| b"{\"ok\":false,\"version\":1}\n".to_vec()),
        };
        let writer = reader.get_mut();
        if writer.write_all(&wire).is_err() || writer.flush().is_err() {
            break;
        }
    }
}

/// Lifetime guard for the persistent read server hosted inside `hook-runner`.
pub struct ReadServerGuard {
    root: PathBuf,
    generation: String,
    socket_path: Option<PathBuf>,
    #[cfg(windows)]
    pipe_name: String,
    shutdown: Arc<AtomicBool>,
    acceptor: Option<JoinHandle<()>>,
}

impl Drop for ReadServerGuard {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        #[cfg(windows)]
        {
            // Wake blocking `ConnectNamedPipe` so the acceptor thread exits promptly.
            let _ = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&self.pipe_name);
        }
        if let Some(handle) = self.acceptor.take() {
            let _ = handle.join();
        }
        if let Some(ref sock) = self.socket_path {
            let _ = fs::remove_file(sock);
        }
        remove_endpoint_if_owned(&self.root, &self.generation);
    }
}

#[cfg(unix)]
fn choose_unix_socket_path(root: &Path) -> io::Result<PathBuf> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let direct = root.join(RECORDER_READ_SOCKET_FILENAME);
    if direct.as_os_str().len() <= MAX_UNIX_SOCK_PATH_BYTES {
        return Ok(direct);
    }
    let uid = unsafe { libc::geteuid() };
    let fallback_dir = std::env::temp_dir().join(format!("nexus-rr-{uid}"));
    if let Err(err) = fs::create_dir_all(&fallback_dir) {
        return Err(err);
    }
    let _ = fs::set_permissions(&fallback_dir, fs::Permissions::from_mode(0o700));
    let meta = fs::symlink_metadata(&fallback_dir)?;
    if meta.file_type().is_symlink()
        || !meta.is_dir()
        || meta.uid() != uid
        || (meta.mode() & 0o077) != 0
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "unsafe private socket directory",
        ));
    }
    Ok(fallback_dir.join(format!("rr-{}.sock", root_digest_hex(root))))
}

#[cfg(unix)]
impl ReadServerGuard {
    pub fn start(root: &Path, generation: &str) -> Option<Self> {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::net::UnixListener;

        let sock_path = match choose_unix_socket_path(root) {
            Ok(p) => p,
            Err(err) => {
                eprintln!("nexus-pact-recorder: read server path failed: {err}");
                return None;
            }
        };
        if let Ok(meta) = fs::symlink_metadata(&sock_path) {
            if !meta.file_type().is_symlink() {
                let _ = fs::remove_file(&sock_path);
            }
        }
        let listener = match UnixListener::bind(&sock_path) {
            Ok(l) => l,
            Err(err) => {
                eprintln!("nexus-pact-recorder: read server bind failed: {err}");
                return None;
            }
        };
        if fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600)).is_err()
            || listener.set_nonblocking(true).is_err()
        {
            let _ = fs::remove_file(&sock_path);
            return None;
        }
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let address = sock_path.to_string_lossy().into_owned();
        if let Err(err) = write_endpoint_descriptor(root, "unix", &address, &token, generation) {
            eprintln!("nexus-pact-recorder: read server descriptor write failed: {err}");
            let _ = fs::remove_file(&sock_path);
            return None;
        }

        let shutdown = Arc::new(AtomicBool::new(false));
        let active_readers = Arc::new(AtomicUsize::new(0));
        let root_owned = root.to_path_buf();
        let shutdown_bg = Arc::clone(&shutdown);
        let active_bg = Arc::clone(&active_readers);
        let token_bg = token;

        let acceptor = thread::Builder::new()
            .name("pact-read-accept".to_string())
            .spawn(move || {
                while !shutdown_bg.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            if active_bg.load(Ordering::Acquire) >= MAX_CONCURRENT_READERS {
                                drop(stream);
                                continue;
                            }
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(CLIENT_IO_TIMEOUT));
                            let _ = stream.set_write_timeout(Some(CLIENT_IO_TIMEOUT));
                            active_bg.fetch_add(1, Ordering::AcqRel);
                            let root_w = root_owned.clone();
                            let tok_w = token_bg.clone();
                            let shut_w = Arc::clone(&shutdown_bg);
                            let active_w = Arc::clone(&active_bg);
                            let spawned = thread::Builder::new()
                                .name("pact-read-worker".to_string())
                                .spawn(move || {
                                    serve_read_connection(&root_w, &tok_w, &shut_w, stream);
                                    active_w.fetch_sub(1, Ordering::AcqRel);
                                });
                            if spawned.is_err() {
                                active_bg.fetch_sub(1, Ordering::AcqRel);
                            }
                        }
                        Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                            thread::sleep(ACCEPT_POLL_INTERVAL);
                        }
                        Err(_) => {
                            if shutdown_bg.load(Ordering::Acquire) {
                                break;
                            }
                            thread::sleep(ACCEPT_POLL_INTERVAL);
                        }
                    }
                }
            })
            .ok()?;

        Some(Self {
            root: root.to_path_buf(),
            generation: generation.to_string(),
            socket_path: Some(sock_path),
            shutdown,
            acceptor: Some(acceptor),
        })
    }
}

#[cfg(windows)]
impl ReadServerGuard {
    pub fn start(root: &Path, generation: &str) -> Option<Self> {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::io::{FromRawHandle, RawHandle};
        use windows_sys::Win32::Foundation::{CloseHandle, ERROR_PIPE_CONNECTED, GetLastError, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX};
        use windows_sys::Win32::System::Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_TYPE_BYTE, PIPE_WAIT,
        };

        let pipe_name = format!(r"\\.\pipe\nexus-recorder-read-{}", root_digest_hex(root));
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        if write_endpoint_descriptor(root, "pipe", &pipe_name, &token, generation).is_err() {
            return None;
        }
        let shutdown = Arc::new(AtomicBool::new(false));
        let active_readers = Arc::new(AtomicUsize::new(0));
        let root_owned = root.to_path_buf();
        let shutdown_bg = Arc::clone(&shutdown);
        let active_bg = Arc::clone(&active_readers);
        let token_bg = token;
        let pipe_bg = pipe_name.clone();

        let acceptor = thread::Builder::new()
            .name("pact-read-accept".to_string())
            .spawn(move || {
                let wide: Vec<u16> = OsStr::new(&pipe_bg)
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect();
                let mut first = true;
                while !shutdown_bg.load(Ordering::Acquire) {
                    let open_mode = PIPE_ACCESS_DUPLEX
                        | if first { FILE_FLAG_FIRST_PIPE_INSTANCE } else { 0 };
                    first = false;
                    let handle = unsafe {
                        CreateNamedPipeW(
                            wide.as_ptr(),
                            open_mode,
                            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                            MAX_CONCURRENT_READERS as u32,
                            64 * 1024,
                            64 * 1024,
                            0,
                            std::ptr::null(),
                        )
                    };
                    if handle == INVALID_HANDLE_VALUE {
                        thread::sleep(ACCEPT_POLL_INTERVAL);
                        continue;
                    }
                    let ok = unsafe { ConnectNamedPipe(handle, std::ptr::null_mut()) };
                    let connected = ok != 0 || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED;
                    if !connected || shutdown_bg.load(Ordering::Acquire) {
                        unsafe { CloseHandle(handle) };
                        continue;
                    }
                    if active_bg.load(Ordering::Acquire) >= MAX_CONCURRENT_READERS {
                        unsafe { CloseHandle(handle) };
                        continue;
                    }
                    active_bg.fetch_add(1, Ordering::AcqRel);
                    let file = unsafe { fs::File::from_raw_handle(handle as RawHandle) };
                    let root_w = root_owned.clone();
                    let tok_w = token_bg.clone();
                    let shut_w = Arc::clone(&shutdown_bg);
                    let active_w = Arc::clone(&active_bg);
                    let spawned = thread::Builder::new()
                        .name("pact-read-worker".to_string())
                        .spawn(move || {
                            serve_read_connection(&root_w, &tok_w, &shut_w, file);
                            active_w.fetch_sub(1, Ordering::AcqRel);
                        });
                    if spawned.is_err() {
                        active_bg.fetch_sub(1, Ordering::AcqRel);
                    }
                }
            })
            .ok()?;

        Some(Self {
            root: root.to_path_buf(),
            generation: generation.to_string(),
            socket_path: None,
            pipe_name,
            shutdown,
            acceptor: Some(acceptor),
        })
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::codec::HOOK_PROTOCOL;
    use crate::storage::AgentHookRecorder;
    use std::io::BufRead;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixStream;
    use std::time::Instant;

    fn send_socket_req(
        stream: &mut UnixStream,
        reader: &mut BufReader<UnixStream>,
        req: &Value,
    ) -> Value {
        let mut bytes = serde_json::to_vec(req).unwrap();
        bytes.push(b'\n');
        stream.write_all(&bytes).unwrap();
        stream.flush().unwrap();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        serde_json::from_str(line.trim()).unwrap()
    }

    #[test]
    fn persistent_read_server_serves_live_appends_rejects_bad_token_and_reads_10k_turn_fast() {
        let tmp = tempfile::tempdir().unwrap();
        fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let gw = "http://127.0.0.1:4100";
        let binding = json!({
            "gateway": gw,
            "agentId": "agent-perf",
            "sessionId": "session-perf",
        });

        let guard = ReadServerGuard::start(tmp.path(), "gen-read-1").expect("start read server");
        let ep_bytes = fs::read(tmp.path().join(RECORDER_READ_ENDPOINT_FILENAME)).unwrap();
        let ep: Value = serde_json::from_slice(&ep_bytes).unwrap();
        let addr = ep["address"].as_str().unwrap().to_string();
        let tok = ep["token"].as_str().unwrap().to_string();

        let mut writer = AgentHookRecorder::open_or_create(tmp.path(), gw, "agent-perf", "gen-read-1")
            .expect("open writer");

        // Write 10,000 records for one single long turn in 100-event batches.
        let mut seq = 1u64;
        for batch_idx in 0..100u64 {
            let mut events = Vec::with_capacity(100);
            for _ in 0..100 {
                let kind = if seq == 1 {
                    "user_input"
                } else if seq == 10_000 {
                    "turn_end"
                } else {
                    "text"
                };
                let data = if seq == 1 {
                    json!({ "turnId": "turn-long", "pieceSeq": seq, "text": "start prompt" })
                } else if seq == 10_000 {
                    json!({ "turnId": "turn-long", "pieceSeq": seq, "pieceCount": 10_000 })
                } else {
                    json!({ "turnId": "turn-long", "pieceSeq": seq, "text": format!("chunk {seq}") })
                };
                events.push(json!({
                    "protocol": HOOK_PROTOCOL,
                    "invocationId": format!("inv-{seq}"),
                    "binding": {
                        "agentId": "agent-perf",
                        "runtimeId": "rt-1",
                        "sessionId": "session-perf",
                    },
                    "document": { "kind": kind, "data": data },
                }));
                seq += 1;
            }
            writer
                .record_batch(&binding, &events, Some(&format!("cp-{batch_idx}")))
                .unwrap();
        }

        let mut stream = UnixStream::connect(&addr).unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());

        // Unauthorized token is rejected immediately.
        let unauth = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-bad",
                "token": "wrong-token",
                "op": "history",
                "binding": binding,
                "query": { "cursor": null, "direction": "before", "limit": 60 },
            }),
        );
        assert_eq!(unauth["ok"], false);
        assert_eq!(unauth["error"]["code"], "unauthorized");

        // Warm handle cache once, then measure first page + second page of a 10,000-record turn.
        let warm = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-warm",
                "token": tok,
                "op": "history",
                "binding": binding,
                "query": { "cursor": null, "direction": "before", "limit": 60 },
            }),
        );
        assert_eq!(warm["ok"], true);
        assert_eq!(warm["result"]["records"].as_array().unwrap().len(), 60);
        assert_eq!(warm["result"]["has_before"], true);

        let t_first = Instant::now();
        let first = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-1",
                "token": tok,
                "op": "history",
                "binding": binding,
                "query": { "cursor": null, "direction": "before", "limit": 60 },
            }),
        );
        let first_elapsed = t_first.elapsed();
        assert_eq!(first["ok"], true);
        assert_eq!(first["result"]["records"].as_array().unwrap().len(), 60);
        assert_eq!(first["result"]["has_before"], true);
        let before_cursor = first["result"]["before"].as_str().unwrap().to_string();

        let t_second = Instant::now();
        let second = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-2",
                "token": tok,
                "op": "history",
                "binding": binding,
                "query": { "cursor": before_cursor, "direction": "before", "limit": 60 },
            }),
        );
        let second_elapsed = t_second.elapsed();
        assert_eq!(second["ok"], true);
        assert_eq!(second["result"]["records"].as_array().unwrap().len(), 60);
        eprintln!(
            "10k-turn persistent read timings: first={:?}, second={:?}",
            first_elapsed, second_elapsed
        );
        let page_budget = if cfg!(debug_assertions) {
            Duration::from_millis(500)
        } else {
            Duration::from_millis(100)
        };
        assert!(
            first_elapsed < page_budget,
            "cached persistent reader first page exceeded budget {:?}, took {:?}",
            page_budget,
            first_elapsed
        );
        assert!(
            second_elapsed < page_budget,
            "cached persistent reader second page exceeded budget {:?}, took {:?}",
            page_budget,
            second_elapsed
        );

        // Live append while reader handle is cached must be visible immediately on the next read!
        let live_ev = json!({
            "protocol": HOOK_PROTOCOL,
            "invocationId": "inv-10001",
            "binding": {
                "agentId": "agent-perf",
                "runtimeId": "rt-1",
                "sessionId": "session-perf",
            },
            "document": {
                "kind": "user_input",
                "data": { "turnId": "turn-new", "pieceSeq": 1, "text": "just sent" },
            },
        });
        writer.record_batch(&binding, &[live_ev], Some("cp-live")).unwrap();
        let refreshed = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-3",
                "token": tok,
                "op": "history",
                "binding": binding,
                "query": { "cursor": null, "direction": "before", "limit": 1 },
            }),
        );
        assert_eq!(refreshed["ok"], true);
        assert_eq!(
            refreshed["result"]["records"][0]["record"]["payload"]["event"]["document"]["data"]["text"],
            "just sent"
        );

        // Clean shutdown removes endpoint file.
        drop(reader);
        drop(stream);
        drop(guard);
        assert!(!tmp.path().join(RECORDER_READ_ENDPOINT_FILENAME).exists());
    }
}
