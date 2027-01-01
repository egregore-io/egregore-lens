//! Verify fresh operator proofs against Nexus and the kernel socket peer.
//! The local transport credential conveys no operator authority.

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
    peer_pid: Option<u32>,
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
            peer_pid: None,
            transport_token: Some(transport_token),
        }
    }

    pub fn agent(name: String, daemon_boot_id: String) -> Self {
        Self {
            kind: CallerKind::Agent,
            name,
            daemon_boot_id,
            peer_pid: None,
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
        return Err(Error::Unavailable(
            "empty Nexus daemon endpoint path".into(),
        ));
    }
    Ok(ep)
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
        cgroup.contains("nexus-mux-")
            || cgroup.contains("nexus-agent-")
            || cgroup.contains("nexus-acp-")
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
    fn verify_request(&self, identity: &ConnectionIdentity, _req: &Value) -> Result<()> {
        self.check_boot_id(identity)
    }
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

fn verify_peer(ep: &DaemonEndpoint, pid: Option<u32>, proof: &Value, target: Value) -> Result<()> {
    let pid = pid
        .filter(|p| *p != 0)
        .ok_or_else(|| Error::Refused("unauthorized", "socket peer unavailable".into()))?;
    if !proof.is_object() || ep.daemon_boot_id.is_empty() {
        return Err(Error::Refused(
            "unauthorized",
            "operator proof required".into(),
        ));
    }
    let answer = exchange_daemon_ipc(
        &ep.path,
        &ep.token,
        "operator",
        json!({
            "mode":"query", "method":"local.operator.proof.verify",
            "params":{"action":"bridge.connect", "target":target, "operatorProof":proof}
        }),
    )?;
    let result = &answer["result"];
    if answer.get("error").is_some()
        || result["ok"] != true
        || result["valid"] != true
        || result["action"] != "bridge.connect"
        || result["daemonBootId"].as_str() != Some(ep.daemon_boot_id.as_str())
        || result["pid"].as_u64() != Some(u64::from(pid))
    {
        return Err(Error::Refused(
            "unauthorized",
            "invalid_signature or peer mismatch".into(),
        ));
    }
    Ok(())
}

impl NexusAuthority for RealNexusAuthority {
    fn verify_hello(&self, auth: &Value, peer_pid: Option<u32>) -> Result<ConnectionIdentity> {
        let ep = read_daemon_endpoint(&self.home)?;
        let kind = auth["kind"].as_str().unwrap_or("agent");
        let name = auth["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(if kind == "operator" {
                "operator"
            } else {
                "agent"
            })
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

        verify_peer(
            &ep,
            peer_pid,
            &auth["operatorProof"],
            json!({"action":"bridge.connect"}),
        )?;
        let mut identity = ConnectionIdentity::operator(name, ep.daemon_boot_id, ep.token);
        identity.peer_pid = peer_pid;
        Ok(identity)
    }

    fn check_boot_id(&self, identity: &ConnectionIdentity) -> Result<()> {
        let ep = read_daemon_endpoint(&self.home)?;
        if ep.daemon_boot_id.is_empty() || ep.daemon_boot_id != identity.daemon_boot_id {
            return Err(Error::Refused(
                "nexus_restarted",
                "Nexus restarted; reconnect with fresh proof".into(),
            ));
        }
        Ok(())
    }

    fn verify_request(&self, identity: &ConnectionIdentity, req: &Value) -> Result<()> {
        let ep = read_daemon_endpoint(&self.home)?;
        if ep.daemon_boot_id != identity.daemon_boot_id {
            return Err(Error::Refused(
                "nexus_restarted",
                "Nexus restarted; reconnect with fresh proof".into(),
            ));
        }
        verify_peer(
            &ep,
            identity.peer_pid,
            &req["operatorProof"],
            json!({"method":req["method"], "params":req["params"]}),
        )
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
            let msg = err["message"]
                .as_str()
                .unwrap_or("Nexus refused the command")
                .to_string();
            return Err(Error::Refused("nexus_error", msg));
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

fn next_request_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    format!("bridge-{pid}-{n}")
}
