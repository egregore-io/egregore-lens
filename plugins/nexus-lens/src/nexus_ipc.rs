//! One-time caller proof verification and command forwarding to the local Nexus
//! daemon over `daemon-ipc.sock`.
//!
//! Security model:
//! - `daemon-ipc-endpoint.json`'s `token` is a shared local IPC transport token
//!   (readable by local agents) and is NEVER accepted as operator proof.
//! - Operator proof MUST be Nexus's per-boot operator secret (`nx_op_...`),
//!   verified in constant time against Nexus's `local.operator.token` RPC.
//! - On Linux, `SO_PEERCRED` peer PID is also checked against `/proc/<pid>/cgroup`
//!   so no managed Nexus agent scope can ever claim operator authority.
//! - Tokens stay in memory only and are never logged or written to disk.

use crate::{Error, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

const MAX_FRAME: usize = 16 * 1024 * 1024;
const IPC_TIMEOUT: Duration = Duration::from_secs(10);
const FORWARD_IPC_TIMEOUT: Duration = Duration::from_secs(35);
const OPERATOR_SECRET_PREFIX: &str = "nx_op_";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallerKind {
    Operator,
    Agent,
}

/// Verified per-connection identity held in memory for the life of the connection.
/// `Debug` is implemented manually so the secret token is never printed.
#[derive(Clone)]
pub struct ConnectionIdentity {
    pub kind: CallerKind,
    pub name: String,
    pub daemon_boot_id: String,
    transport_token: Option<String>,
}

impl std::fmt::Debug for ConnectionIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectionIdentity")
            .field("kind", &self.kind)
            .field("name", &self.name)
            .field("daemon_boot_id", &self.daemon_boot_id)
            .field("has_token", &self.transport_token.is_some())
            .finish()
    }
}

impl ConnectionIdentity {
    pub fn operator(name: String, daemon_boot_id: String, transport_token: String) -> Self {
        Self {
            kind: CallerKind::Operator,
            name,
            daemon_boot_id,
            transport_token: Some(transport_token),
        }
    }

    pub fn agent(name: String, daemon_boot_id: String) -> Self {
        Self {
            kind: CallerKind::Agent,
            name,
            daemon_boot_id,
            transport_token: None,
        }
    }

    pub fn is_operator(&self) -> bool {
        self.kind == CallerKind::Operator
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonEndpoint {
    pub path: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub daemon_boot_id: String,
}

pub fn read_daemon_endpoint(home: &Path) -> Result<DaemonEndpoint> {
    let file = home.join("daemon-ipc-endpoint.json");
    let raw = fs::read_to_string(&file)
        .map_err(|_| Error::Unavailable("local Nexus daemon endpoint unavailable".into()))?;
    let ep: DaemonEndpoint = serde_json::from_str(&raw)
        .map_err(|_| Error::Unavailable("invalid Nexus daemon endpoint metadata".into()))?;
    if ep.path.is_empty() {
        return Err(Error::Unavailable("empty Nexus daemon endpoint path".into()));
    }
    Ok(ep)
}

/// Constant-time byte slice equality for comparing operator proof secrets.
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Returns `true` when `pid` belongs to a managed Nexus agent cgroup scope.
pub fn peer_is_managed_agent(pid: Option<u32>) -> bool {
    #[cfg(target_os = "linux")]
    {
        let Some(p) = pid else {
            return false;
        };
        let Ok(cgroup) = fs::read_to_string(format!("/proc/{p}/cgroup")) else {
            return false;
        };
        cgroup.contains("nexus-mux-") || cgroup.contains("nexus-agent-")
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        false
    }
}

/// Trait allowing unit tests to plug in a deterministic verifier/forwarder while
/// production uses the real Nexus `daemon-ipc.sock`.
pub trait NexusAuthority: Send + Sync {
    fn verify_hello(&self, auth: &Value, peer_pid: Option<u32>) -> Result<ConnectionIdentity>;
    fn check_boot_id(&self, identity: &ConnectionIdentity) -> Result<()>;
    fn forward_call(&self, identity: &ConnectionIdentity, call: Value) -> Result<Value>;
}

pub struct RealNexusAuthority {
    home: std::path::PathBuf,
}

impl RealNexusAuthority {
    pub fn new(home: impl Into<std::path::PathBuf>) -> Self {
        Self { home: home.into() }
    }
}

impl NexusAuthority for RealNexusAuthority {
    fn verify_hello(&self, auth: &Value, peer_pid: Option<u32>) -> Result<ConnectionIdentity> {
        let ep = read_daemon_endpoint(&self.home)?;
        let kind = auth["kind"].as_str().unwrap_or("agent");
        let name = auth["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(if kind == "operator" { "operator" } else { "agent" })
            .to_string();

        if peer_is_managed_agent(peer_pid) {
            if kind == "operator" {
                eprintln!(
                    "lens-bridge: refused operator claim from managed agent peer pid={peer_pid:?}"
                );
                return Err(Error::Refused(
                    "unauthorized",
                    "managed agent peer cannot claim operator authority".into(),
                ));
            }
            return Ok(ConnectionIdentity::agent(name, ep.daemon_boot_id));
        }

        if kind != "operator" {
            return Ok(ConnectionIdentity::agent(name, ep.daemon_boot_id));
        }

        // Preferred path: signed per-boot operator proof verified directly by Nexus
        // via `local.operator.proof.verify` (zero shared secret).
        if let Some(proof) = auth.get("operatorProof").filter(|v| !v.is_null()) {
            let target = auth
                .get("target")
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({"action": "bridge.connect"}));
            let answer = exchange_daemon_ipc(
                &ep.path,
                &ep.token,
                "operator",
                json!({
                    "mode": "query",
                    "method": "local.operator.proof.verify",
                    "params": {
                        "action": "bridge.connect",
                        "target": target,
                        "operatorProof": proof,
                    }
                }),
            )?;
            if let Some(err) = answer.get("error") {
                let code = err["data"]["code"]
                    .as_str()
                    .or_else(|| err["code"].as_str())
                    .unwrap_or("forbidden");
                let msg = err["message"]
                    .as_str()
                    .unwrap_or("Nexus refused the operator proof");
                eprintln!(
                    "lens-bridge: refused operator proof hello (code={code}, pid={peer_pid:?})"
                );
                return Err(Error::Refused("unauthorized", format!("{code}: {msg}")));
            }
            let valid = answer["result"]["ok"].as_bool().unwrap_or(false)
                && answer["result"]["valid"].as_bool().unwrap_or(false);
            if !valid {
                eprintln!(
                    "lens-bridge: refused operator proof hello (not valid, pid={peer_pid:?})"
                );
                return Err(Error::Refused(
                    "unauthorized",
                    "Nexus did not validate the operator proof".into(),
                ));
            }
            let boot_id = answer["result"]["daemonBootId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or(ep.daemon_boot_id);
            return Ok(ConnectionIdentity::operator(name, boot_id, ep.token));
        }

        let client_secret = auth["token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                eprintln!("lens-bridge: refused operator hello (missing proof secret)");
                Error::Refused("unauthorized", "operator proof secret required".into())
            })?;

        // Never accept the shared daemon-ipc-endpoint.json transport token as operator proof.
        if !client_secret.starts_with(OPERATOR_SECRET_PREFIX)
            || (!ep.token.is_empty() && ct_eq(client_secret.as_bytes(), ep.token.as_bytes()))
        {
            eprintln!(
                "lens-bridge: refused operator hello (non-operator token rejected, pid={peer_pid:?})"
            );
            return Err(Error::Refused(
                "unauthorized",
                "valid per-boot operator secret (nx_op_...) required".into(),
            ));
        }

        // Fetch Nexus's real per-boot operator secret via local.operator.token and compare in constant time.
        let answer = exchange_daemon_ipc(
            &ep.path,
            &ep.token,
            "operator",
            json!({
                "mode": "query",
                "method": "local.operator.token",
                "params": {}
            }),
        )?;
        let Some(expected_secret) = answer
            .get("result")
            .and_then(|r| r.get("token"))
            .and_then(Value::as_str)
            .filter(|s| s.starts_with(OPERATOR_SECRET_PREFIX))
        else {
            eprintln!("lens-bridge: refused operator hello (Nexus operator secret unavailable)");
            return Err(Error::Refused(
                "unauthorized",
                "Nexus operator secret unavailable".into(),
            ));
        };

        if !ct_eq(client_secret.as_bytes(), expected_secret.as_bytes()) {
            eprintln!(
                "lens-bridge: refused operator hello (operator proof mismatch, pid={peer_pid:?})"
            );
            return Err(Error::Refused(
                "unauthorized",
                "Nexus refused the operator proof".into(),
            ));
        }

        Ok(ConnectionIdentity::operator(
            name,
            ep.daemon_boot_id,
            ep.token,
        ))
    }

    fn check_boot_id(&self, identity: &ConnectionIdentity) -> Result<()> {
        if identity.daemon_boot_id.is_empty() {
            return Ok(());
        }
        // If daemon-ipc-endpoint.json is transiently absent during a Nexus restart,
        // do not block local lens.db reads; once a new boot ID appears, invalidate.
        let Ok(ep) = read_daemon_endpoint(&self.home) else {
            return Ok(());
        };
        if !ep.daemon_boot_id.is_empty() && ep.daemon_boot_id != identity.daemon_boot_id {
            return Err(Error::Refused(
                "nexus_restarted",
                "Nexus restarted; reconnect with fresh proof".into(),
            ));
        }
        Ok(())
    }

    fn forward_call(&self, identity: &ConnectionIdentity, call: Value) -> Result<Value> {
        if !identity.is_operator() {
            return Err(Error::Refused(
                "forbidden",
                "requires the local operator".into(),
            ));
        }
        let ep = read_daemon_endpoint(&self.home)?;
        if !identity.daemon_boot_id.is_empty()
            && !ep.daemon_boot_id.is_empty()
            && ep.daemon_boot_id != identity.daemon_boot_id
        {
            return Err(Error::Refused(
                "nexus_restarted",
                "Nexus restarted; reconnect with fresh proof".into(),
            ));
        }
        let token = identity
            .transport_token
            .as_deref()
            .ok_or_else(|| Error::Refused("unauthorized", "missing operator proof".into()))?;
        let answer = exchange_daemon_ipc_with_timeout(
            &ep.path,
            token,
            &identity.name,
            call,
            FORWARD_IPC_TIMEOUT,
        )?;
        if let Some(err) = answer.get("error") {
            return Err(map_daemon_ipc_error(err));
        }
        Ok(answer.get("result").cloned().unwrap_or(Value::Null))
    }
}

fn exchange_on_stream<S: Read + Write>(
    stream: &mut S,
    token: &str,
    name: &str,
    call: Value,
) -> Result<Value> {
    let req_id = next_request_id();
    let envelope = json!({
        "version": 1,
        "token": token,
        "requestId": req_id,
        "caller": {
            "name": name,
            "project": "default",
            "sessionId": "local-operator",
            "runtimeId": "local-operator",
            "kind": "human",
            "locality": "local",
            "tier": "admin"
        },
        "call": call,
    });
    let body = serde_json::to_vec(&envelope)
        .map_err(|_| Error::invalid("cannot encode Nexus IPC request"))?;
    if body.len() > MAX_FRAME {
        return Err(Error::invalid("Nexus IPC request exceeds frame limit"));
    }

    let len_prefix = (body.len() as u32).to_be_bytes();
    stream
        .write_all(&len_prefix)
        .and_then(|_| stream.write_all(&body))
        .map_err(|_| Error::Unavailable("failed sending request to Nexus".into()))?;

    let mut hdr = [0u8; 4];
    stream
        .read_exact(&mut hdr)
        .map_err(|_| Error::Unavailable("Nexus closed connection".into()))?;
    let resp_len = u32::from_be_bytes(hdr) as usize;
    if resp_len == 0 || resp_len > MAX_FRAME {
        return Err(Error::Unavailable("unexpected Nexus IPC frame size".into()));
    }
    let mut buf = vec![0u8; resp_len];
    stream
        .read_exact(&mut buf)
        .map_err(|_| Error::Unavailable("Nexus closed connection mid-frame".into()))?;
    serde_json::from_slice(&buf)
        .map_err(|_| Error::Unavailable("malformed Nexus IPC response".into()))
}

fn exchange_daemon_ipc(path: &str, token: &str, name: &str, call: Value) -> Result<Value> {
    exchange_daemon_ipc_with_timeout(path, token, name, call, IPC_TIMEOUT)
}

pub(crate) fn exchange_daemon_ipc_with_timeout(
    path: &str,
    token: &str,
    name: &str,
    call: Value,
    timeout: Duration,
) -> Result<Value> {
    #[cfg(unix)]
    {
        use std::os::unix::net::UnixStream;
        let mut stream = UnixStream::connect(path)
            .map_err(|_| Error::Unavailable("local Nexus daemon unavailable".into()))?;
        let _ = stream.set_read_timeout(Some(timeout));
        let _ = stream.set_write_timeout(Some(timeout));
        exchange_on_stream(&mut stream, token, name, call)
    }
    #[cfg(windows)]
    {
        let mut stream = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .map_err(|_| Error::Unavailable("local Nexus daemon unavailable".into()))?;
        let _ = timeout;
        exchange_on_stream(&mut stream, token, name, call)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (path, token, name, call, timeout);
        Err(Error::Unavailable(
            "local Nexus IPC transport is unsupported on this platform".into(),
        ))
    }
}

fn map_daemon_ipc_error(err: &Value) -> Error {
    let msg = err["message"]
        .as_str()
        .unwrap_or("Nexus refused the command")
        .to_string();
    let reason = err["data"]["reason"].as_str();
    let kind = match (err["code"].as_i64(), reason) {
        (Some(-32016), _) | (_, Some("recordings_not_initialized")) => {
            "recordings_not_initialized"
        }
        _ => "nexus_error",
    };
    Error::Refused(kind, msg)
}

fn next_request_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    format!("bridge-{pid}-{n}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_recordings_not_initialized_by_code_or_reason() {
        match map_daemon_ipc_error(&json!({"code": -32016, "message": "any wording"})) {
            Error::Refused(kind, msg) => {
                assert_eq!(kind, "recordings_not_initialized");
                assert_eq!(msg, "any wording");
            }
            other => panic!("unexpected error: {other:?}"),
        }
        match map_daemon_ipc_error(&json!({
            "code": -32603,
            "message": "any wording",
            "data": { "reason": "recordings_not_initialized" }
        })) {
            Error::Refused(kind, _) => assert_eq!(kind, "recordings_not_initialized"),
            other => panic!("unexpected error: {other:?}"),
        }
        match map_daemon_ipc_error(&json!({
            "code": -32603,
            "message": "PACT history unavailable: the recordings folder or its hooks directory is missing or unreadable"
        })) {
            Error::Refused(kind, _) => assert_eq!(kind, "nexus_error"),
            other => panic!("unexpected error: {other:?}"),
        }
    }
}
