// SPDX-License-Identifier: MIT
//! Dedicated multi-threaded local read server hosted inside the long-lived `hook-runner` process.
//!
//! Serves read-only `history`, `status`, and `gaps` queries on dedicated reader threads with
//! per-thread cached `PactFileReadHandle`s anchored to the last committed revision, so reads
//! never contend with the writer thread and Nexus never spawns a subprocess per read.
//!
//! Authorization is strictly capability-based: the parent daemon privately delivers an off-disk
//! 32-byte HMAC secret over `hook-runner`'s inherited stdin pipe, and every read request must
//! carry a daemon-issued, expiring, single-use replay-protected grant bound to `generation`,
//! `gateway`, `agentId`, `sessionId`, `op`, and `requestId`. No secret or token is written to
//! disk in `recorder-read-endpoint.json`, and the recorder serves only the exact binding
//! authorized in the verified grant.

use crate::history::ReadHandleCache;
use crate::hook_service::handle_hook_service_request_cached;
use crate::protocol::{
    RecorderError, decode_json, encode_response, err_response, ok_response, read_frame,
    validate_identifier,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const RECORDER_READ_ENDPOINT_FILENAME: &str = "recorder-read-endpoint.json";
const RECORDER_READ_SOCKET_FILENAME: &str = "recorder-read.sock";
const MAX_CONCURRENT_READERS: usize = 8;
const CLIENT_IO_TIMEOUT: Duration = Duration::from_secs(30);
const ACCEPT_POLL_INTERVAL: Duration = Duration::from_millis(25);
const MAX_GRANT_TTL_MS: u64 = 60_000;
const MAX_TRACKED_NONCES: usize = 4_096;
const READ_GRANT_DOMAIN: &[u8] = b"nexus.pact.read_grant.v1\0";
#[cfg(unix)]
const MAX_UNIX_SOCK_PATH_BYTES: usize = 96;

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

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

/// Standard RFC 2104 HMAC-SHA256 built over `sha2::Sha256`.
pub fn hmac_sha256(key: &[u8; 32], message: &[u8]) -> [u8; 32] {
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for (i, &b) in key.iter().enumerate() {
        ipad[i] ^= b;
        opad[i] ^= b;
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let out = outer.finalize();
    let mut mac = [0u8; 32];
    mac.copy_from_slice(&out);
    mac
}

pub fn build_grant_mac_message(
    generation: &str,
    gateway: &str,
    agent_id: &str,
    session_id: &str,
    op: &str,
    request_id: &str,
    exp_ms: u64,
    nonce: &str,
) -> Vec<u8> {
    let exp_str = exp_ms.to_string();
    let mut msg = Vec::with_capacity(
        READ_GRANT_DOMAIN.len()
            + generation.len()
            + gateway.len()
            + agent_id.len()
            + session_id.len()
            + op.len()
            + request_id.len()
            + exp_str.len()
            + nonce.len()
            + 8,
    );
    msg.extend_from_slice(READ_GRANT_DOMAIN);
    for field in [
        generation,
        gateway,
        agent_id,
        session_id,
        op,
        request_id,
        exp_str.as_str(),
        nonce,
    ] {
        msg.extend_from_slice(field.as_bytes());
        msg.push(0);
    }
    msg
}

struct ReadGrantVerifier {
    generation: String,
    secret: [u8; 32],
    seen_nonces: Mutex<HashMap<String, u64>>,
}

impl ReadGrantVerifier {
    fn new(generation: String, secret: [u8; 32]) -> Self {
        Self {
            generation,
            secret,
            seen_nonces: Mutex::new(HashMap::new()),
        }
    }

    /// Verify a daemon-issued read grant and return the authoritative `(gateway, agentId, sessionId)`
    /// binding decided by Nexus. Rejects missing/malformed grants, wrong generation, expired or
    /// oversized TTL, mismatched binding/op/requestId, bad MAC, or replayed nonce.
    fn verify_request(&self, req: &Value) -> Result<Value, RecorderError> {
        let unauth = || RecorderError::new("unauthorized");
        let obj = req.as_object().ok_or_else(unauth)?;
        let req_id = obj.get("request_id").and_then(Value::as_str).ok_or_else(unauth)?;
        let req_op = obj.get("op").and_then(Value::as_str).ok_or_else(unauth)?;
        if !matches!(req_op, "history" | "status" | "gaps") {
            return Err(RecorderError::new("read_only"));
        }

        let grant = obj
            .get("grant")
            .and_then(Value::as_object)
            .ok_or_else(unauth)?;
        if grant.get("version").and_then(Value::as_u64) != Some(1) {
            return Err(unauth());
        }
        let g_gen = grant.get("generation").and_then(Value::as_str).ok_or_else(unauth)?;
        let g_gw = grant.get("gateway").and_then(Value::as_str).ok_or_else(unauth)?;
        let g_aid = grant.get("agentId").and_then(Value::as_str).ok_or_else(unauth)?;
        let g_sid = grant.get("sessionId").and_then(Value::as_str).ok_or_else(unauth)?;
        let g_op = grant.get("op").and_then(Value::as_str).ok_or_else(unauth)?;
        let g_req_id = grant.get("requestId").and_then(Value::as_str).ok_or_else(unauth)?;
        let g_exp_ms = grant.get("expMs").and_then(Value::as_u64).ok_or_else(unauth)?;
        let g_nonce = grant.get("nonce").and_then(Value::as_str).ok_or_else(unauth)?;
        let g_mac_hex = grant.get("mac").and_then(Value::as_str).ok_or_else(unauth)?;

        if g_gw.is_empty()
            || g_aid.is_empty()
            || g_sid.is_empty()
            || g_nonce.len() < 16
            || g_nonce.len() > 128
            || g_mac_hex.len() != 64
        {
            return Err(unauth());
        }
        if !constant_time_eq(g_gen.as_bytes(), self.generation.as_bytes()) {
            return Err(unauth());
        }
        if g_op != req_op || g_req_id != req_id {
            return Err(unauth());
        }
        let now_ms = now_epoch_ms();
        if g_exp_ms < now_ms || g_exp_ms.saturating_sub(now_ms) > MAX_GRANT_TTL_MS {
            return Err(unauth());
        }

        // If the request includes a `binding` field, it must match the signed grant verbatim;
        // the recorder never serves any target outside the grant's authoritative decision.
        if let Some(binding) = obj.get("binding") {
            let b_obj = binding.as_object().ok_or_else(unauth)?;
            let b_gw = b_obj.get("gateway").and_then(Value::as_str).unwrap_or("");
            let b_aid = b_obj.get("agentId").and_then(Value::as_str).unwrap_or("");
            let b_sid = b_obj.get("sessionId").and_then(Value::as_str).unwrap_or("");
            if b_gw != g_gw || b_aid != g_aid || b_sid != g_sid {
                return Err(unauth());
            }
        }

        let provided_mac = hex::decode(g_mac_hex).map_err(|_| unauth())?;
        let msg = build_grant_mac_message(
            g_gen, g_gw, g_aid, g_sid, g_op, g_req_id, g_exp_ms, g_nonce,
        );
        let expected_mac = hmac_sha256(&self.secret, &msg);
        if !constant_time_eq(&provided_mac, &expected_mac) {
            return Err(unauth());
        }

        // Single-use replay protection: reject any repeated nonce within its expiry window.
        let mut nonces = self.seen_nonces.lock().map_err(|_| unauth())?;
        nonces.retain(|_, &mut exp| exp >= now_ms);
        if nonces.contains_key(g_nonce) {
            return Err(unauth());
        }
        if nonces.len() >= MAX_TRACKED_NONCES {
            if let Some(oldest_key) = nonces
                .iter()
                .min_by_key(|(_, exp)| *exp)
                .map(|(k, _)| k.clone())
            {
                nonces.remove(&oldest_key);
            }
        }
        nonces.insert(g_nonce.to_string(), g_exp_ms);

        Ok(json!({
            "gateway": g_gw,
            "agentId": g_aid,
            "sessionId": g_sid,
        }))
    }
}

fn root_digest_hex(root: &Path) -> String {
    let canonical = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let digest = Sha256::digest(canonical.to_string_lossy().as_bytes());
    hex::encode(&digest[..8])
}

/// Publish only the local transport address and generation metadata; never write any auth secret
/// or shared bearer token to disk.
fn write_endpoint_descriptor(
    root: &Path,
    transport: &str,
    address: &str,
    generation: &str,
) -> io::Result<()> {
    let payload = json!({
        "version": 1,
        "transport": transport,
        "address": address,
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
    verifier: &ReadGrantVerifier,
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
                match verifier.verify_request(&req) {
                    Ok(authorized_binding) => {
                        if let Some(obj) = req.as_object_mut() {
                            obj.remove("grant");
                            obj.remove("token");
                            obj.insert("binding".to_string(), authorized_binding);
                        }
                        match handle_hook_service_request_cached(root, &req, &mut cache) {
                            Ok(res) => ok_response(request_id.as_deref(), res),
                            Err(err) => err_response(request_id.as_deref(), &err),
                        }
                    }
                    Err(err) => err_response(request_id.as_deref(), &err),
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
    acceptor_done: Arc<AtomicBool>,
    acceptor: Option<JoinHandle<()>>,
}

impl Drop for ReadServerGuard {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        #[cfg(windows)]
        {
            // Repeatedly nudge the blocking Windows named pipe acceptor with a bounded timeout so
            // shutdown never hangs even if an early wake open raced before `CreateNamedPipeW`.
            let deadline = std::time::Instant::now() + Duration::from_millis(500);
            while !self.acceptor_done.load(Ordering::Acquire)
                && std::time::Instant::now() < deadline
            {
                let _ = fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&self.pipe_name);
                if self.acceptor_done.load(Ordering::Acquire) {
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
        }
        if let Some(handle) = self.acceptor.take() {
            #[cfg(windows)]
            {
                if self.acceptor_done.load(Ordering::Acquire) {
                    let _ = handle.join();
                }
            }
            #[cfg(not(windows))]
            {
                let _ = handle.join();
            }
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
    pub fn start_with_secret(root: &Path, generation: &str, secret: [u8; 32]) -> Option<Self> {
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
        let address = sock_path.to_string_lossy().into_owned();
        if let Err(err) = write_endpoint_descriptor(root, "unix", &address, generation) {
            eprintln!("nexus-pact-recorder: read server descriptor write failed: {err}");
            let _ = fs::remove_file(&sock_path);
            return None;
        }

        let shutdown = Arc::new(AtomicBool::new(false));
        let acceptor_done = Arc::new(AtomicBool::new(false));
        let active_readers = Arc::new(AtomicUsize::new(0));
        let verifier = Arc::new(ReadGrantVerifier::new(generation.to_string(), secret));
        let root_owned = root.to_path_buf();
        let shutdown_bg = Arc::clone(&shutdown);
        let done_bg = Arc::clone(&acceptor_done);
        let active_bg = Arc::clone(&active_readers);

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
                            let ver_w = Arc::clone(&verifier);
                            let shut_w = Arc::clone(&shutdown_bg);
                            let active_w = Arc::clone(&active_bg);
                            let spawned = thread::Builder::new()
                                .name("pact-read-worker".to_string())
                                .spawn(move || {
                                    serve_read_connection(&root_w, &ver_w, &shut_w, stream);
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
                done_bg.store(true, Ordering::Release);
            })
            .ok()?;

        Some(Self {
            root: root.to_path_buf(),
            generation: generation.to_string(),
            socket_path: Some(sock_path),
            shutdown,
            acceptor_done,
            acceptor: Some(acceptor),
        })
    }
}

#[cfg(windows)]
impl ReadServerGuard {
    pub fn start_with_secret(root: &Path, generation: &str, secret: [u8; 32]) -> Option<Self> {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::io::{FromRawHandle, RawHandle};
        use windows_sys::Win32::Foundation::{
            CloseHandle, ERROR_PIPE_CONNECTED, GetLastError, INVALID_HANDLE_VALUE,
        };
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
        };
        use windows_sys::Win32::System::Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_TYPE_BYTE, PIPE_WAIT,
        };

        let pipe_name = format!(r"\\.\pipe\nexus-recorder-read-{}", root_digest_hex(root));
        if write_endpoint_descriptor(root, "pipe", &pipe_name, generation).is_err() {
            return None;
        }
        let shutdown = Arc::new(AtomicBool::new(false));
        let acceptor_done = Arc::new(AtomicBool::new(false));
        let active_readers = Arc::new(AtomicUsize::new(0));
        let verifier = Arc::new(ReadGrantVerifier::new(generation.to_string(), secret));
        let root_owned = root.to_path_buf();
        let shutdown_bg = Arc::clone(&shutdown);
        let done_bg = Arc::clone(&acceptor_done);
        let active_bg = Arc::clone(&active_readers);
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
                            PIPE_TYPE_BYTE
                                | PIPE_READMODE_BYTE
                                | PIPE_WAIT
                                | PIPE_REJECT_REMOTE_CLIENTS,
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
                    if shutdown_bg.load(Ordering::Acquire) {
                        unsafe { CloseHandle(handle) };
                        break;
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
                    let ver_w = Arc::clone(&verifier);
                    let shut_w = Arc::clone(&shutdown_bg);
                    let active_w = Arc::clone(&active_bg);
                    let spawned = thread::Builder::new()
                        .name("pact-read-worker".to_string())
                        .spawn(move || {
                            serve_read_connection(&root_w, &ver_w, &shut_w, file);
                            active_w.fetch_sub(1, Ordering::AcqRel);
                        });
                    if spawned.is_err() {
                        active_bg.fetch_sub(1, Ordering::AcqRel);
                    }
                }
                done_bg.store(true, Ordering::Release);
            })
            .ok()?;

        Some(Self {
            root: root.to_path_buf(),
            generation: generation.to_string(),
            socket_path: None,
            pipe_name,
            shutdown,
            acceptor_done,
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
        let mut wire = serde_json::to_vec(req).unwrap();
        wire.push(b'\n');
        stream.write_all(&wire).unwrap();
        stream.flush().unwrap();
        let mut line = String::new();
        let n = reader.read_line(&mut line).unwrap();
        assert!(n > 0, "unexpected EOF from read server");
        serde_json::from_str(line.trim()).unwrap()
    }

    fn sign_grant(
        secret: &[u8; 32],
        generation: &str,
        gateway: &str,
        agent_id: &str,
        session_id: &str,
        op: &str,
        request_id: &str,
        exp_ms: u64,
        nonce: &str,
    ) -> Value {
        let msg = build_grant_mac_message(
            generation, gateway, agent_id, session_id, op, request_id, exp_ms, nonce,
        );
        let mac = hex::encode(hmac_sha256(secret, &msg));
        json!({
            "version": 1,
            "generation": generation,
            "gateway": gateway,
            "agentId": agent_id,
            "sessionId": session_id,
            "op": op,
            "requestId": request_id,
            "expMs": exp_ms,
            "nonce": nonce,
            "mac": mac,
        })
    }

    #[test]
    fn persistent_read_server_enforces_signed_grants_replays_live_appends_and_reads_10k_turn_fast() {
        let tmp = tempfile::tempdir().unwrap();
        fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let gw = "http://127.0.0.1:4100";
        let binding = json!({
            "gateway": gw,
            "agentId": "agent-perf",
            "sessionId": "session-perf",
        });
        let secret = [0x42u8; 32];
        let generation = "gen-read-1";

        let _guard =
            ReadServerGuard::start_with_secret(tmp.path(), generation, secret).expect("start server");
        let ep_bytes = fs::read(tmp.path().join(RECORDER_READ_ENDPOINT_FILENAME)).unwrap();
        let ep: Value = serde_json::from_slice(&ep_bytes).unwrap();
        assert_eq!(ep["transport"], "unix");
        assert_eq!(ep["generation"], generation);
        assert!(
            ep.get("token").is_none() && ep.get("secret").is_none(),
            "endpoint descriptor on disk must never carry a bearer token or secret"
        );
        let addr = ep["address"].as_str().unwrap().to_string();

        let mut writer =
            AgentHookRecorder::open_or_create(tmp.path(), gw, "agent-perf", generation)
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
        let exp_valid = || now_epoch_ms() + 30_000;

        // 1. Missing grant, wrong secret, expired grant, wrong generation, and target/op/reqId
        //    mismatches are ALL rejected with `unauthorized`.
        let missing = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-no-grant",
                "op": "history",
                "binding": binding,
                "query": { "cursor": null, "direction": "before", "limit": 60 },
            }),
        );
        assert_eq!(missing["ok"], false);
        assert_eq!(missing["error"]["code"], "unauthorized");

        let wrong_secret = [0x99u8; 32];
        let bad_mac = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-bad-mac",
                "grant": sign_grant(&wrong_secret, generation, gw, "agent-perf", "session-perf", "history", "req-bad-mac", exp_valid(), "nonce-bad-mac-0001"),
                "op": "history",
                "binding": binding,
                "query": { "cursor": null, "direction": "before", "limit": 60 },
            }),
        );
        assert_eq!(bad_mac["error"]["code"], "unauthorized");

        let expired = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-expired",
                "grant": sign_grant(&secret, generation, gw, "agent-perf", "session-perf", "history", "req-expired", now_epoch_ms().saturating_sub(1_000), "nonce-expired-0001"),
                "op": "history",
                "binding": binding,
                "query": { "cursor": null, "direction": "before", "limit": 60 },
            }),
        );
        assert_eq!(expired["error"]["code"], "unauthorized");

        let cross_agent_mismatch = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-mismatch-agent",
                "grant": sign_grant(&secret, generation, gw, "agent-other", "session-perf", "history", "req-mismatch-agent", exp_valid(), "nonce-mismatch-0001"),
                "op": "history",
                "binding": binding,
                "query": { "cursor": null, "direction": "before", "limit": 60 },
            }),
        );
        assert_eq!(cross_agent_mismatch["error"]["code"], "unauthorized");

        let wrong_gen = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-wrong-gen",
                "grant": sign_grant(&secret, "gen-other", gw, "agent-perf", "session-perf", "history", "req-wrong-gen", exp_valid(), "nonce-wronggen-0001"),
                "op": "history",
                "binding": binding,
                "query": { "cursor": null, "direction": "before", "limit": 60 },
            }),
        );
        assert_eq!(wrong_gen["error"]["code"], "unauthorized");

        // 2. Warm handle cache with a valid single-use grant, then verify replaying the exact
        //    same grant is rejected!
        let warm_grant = sign_grant(
            &secret,
            generation,
            gw,
            "agent-perf",
            "session-perf",
            "history",
            "req-warm",
            exp_valid(),
            "nonce-warm-single-use-1",
        );
        let warm = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-warm",
                "grant": warm_grant,
                "op": "history",
                "binding": binding,
                "query": { "cursor": null, "direction": "before", "limit": 60 },
            }),
        );
        assert_eq!(warm["ok"], true);
        assert_eq!(warm["result"]["records"].as_array().unwrap().len(), 60);

        let replayed = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-warm",
                "grant": warm_grant,
                "op": "history",
                "binding": binding,
                "query": { "cursor": null, "direction": "before", "limit": 60 },
            }),
        );
        assert_eq!(replayed["ok"], false);
        assert_eq!(replayed["error"]["code"], "unauthorized");

        // 3. Measure first page and second page of the 10,000-record turn on warm handle.
        let t_first = Instant::now();
        let first = send_socket_req(
            &mut stream,
            &mut reader,
            &json!({
                "version": 1,
                "request_id": "req-1",
                "grant": sign_grant(&secret, generation, gw, "agent-perf", "session-perf", "history", "req-1", exp_valid(), "nonce-page-first-0001"),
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
                "grant": sign_grant(&secret, generation, gw, "agent-perf", "session-perf", "history", "req-2", exp_valid(), "nonce-page-second-0001"),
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

        // 4. Overlapping append publication while reader handle is cached must be visible
        //    immediately via `PactFileReadHandle::refresh()` (not relying on file metadata alone).
        for live_idx in 1..=2u64 {
            let live_ev = json!({
                "protocol": HOOK_PROTOCOL,
                "invocationId": format!("inv-live-{live_idx}"),
                "binding": {
                    "agentId": "agent-perf",
                    "runtimeId": "rt-1",
                    "sessionId": "session-perf",
                },
                "document": {
                    "kind": "user_input",
                    "data": {
                        "turnId": format!("turn-live-{live_idx}"),
                        "pieceSeq": 1,
                        "text": format!("just sent {live_idx}"),
                    },
                },
            });
            writer
                .record_batch(&binding, &[live_ev], Some(&format!("cp-live-{live_idx}")))
                .unwrap();
            let req_id = format!("req-live-{live_idx}");
            let nonce = format!("nonce-live-refresh-{live_idx:04}");
            let refreshed = send_socket_req(
                &mut stream,
                &mut reader,
                &json!({
                    "version": 1,
                    "request_id": req_id,
                    "grant": sign_grant(&secret, generation, gw, "agent-perf", "session-perf", "history", &req_id, exp_valid(), &nonce),
                    "op": "history",
                    "binding": binding,
                    "query": { "cursor": null, "direction": "before", "limit": 1 },
                }),
            );
            assert_eq!(refreshed["ok"], true);
            assert_eq!(
                refreshed["result"]["records"][0]["record"]["payload"]["event"]["document"]["data"]["text"],
                format!("just sent {live_idx}")
            );
        }
    }
}
