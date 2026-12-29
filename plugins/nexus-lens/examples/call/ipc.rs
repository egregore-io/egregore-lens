//! Calls to the Nexus daemon on this computer: one connection, one request, one answer.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use nexus_lens::{Error, Result};

const PROTOCOL_VERSION: u32 = 1;
const ENDPOINT_FILE: &str = "daemon-ipc-endpoint.json";
#[cfg(unix)]
const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

#[derive(Deserialize)]
struct Endpoint {
    version: u32,
    path: PathBuf,
    token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Request<'a> {
    version: u32,
    token: &'a str,
    request_id: String,
    caller: Option<Value>,
    call: Value,
}

#[derive(Deserialize)]
struct Response {
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: Option<Value>,
}

/// The folder of the Nexus this program belongs to.
pub fn nexus_home() -> Result<PathBuf> {
    if let Some(home) = std::env::var_os("NEXUS_HOME").filter(|home| !home.is_empty()) {
        return Ok(home.into());
    }
    std::env::home_dir()
        .map(|home| home.join(".nexus"))
        .ok_or_else(|| Error::Unavailable("no home folder".into()))
}

/// Calls a function of an enabled plugin with the authority of the person at this computer.
/// Nexus checks that authority itself and refuses a process that belongs to an agent.
/// `for_agent` names the agent on whose behalf the call is made.
pub fn call_plugin(
    nexus_home: &Path,
    function: &str,
    arguments: &Value,
    for_agent: Option<&str>,
) -> Result<Value> {
    let mut params = json!({ "tool": function, "arguments": arguments });
    if let Some(agent) = for_agent {
        params["forAgentId"] = agent.into();
    }
    let operator = json!({
        "name": "operator",
        "project": "default",
        "sessionId": "local-operator",
        "runtimeId": "local-operator",
        "kind": "human",
        "locality": "local",
        "tier": "admin",
    });
    let mut answer = query(nexus_home, Some(operator), "plugin.mcp.call_tool", params)?;
    Ok(answer["result"].take())
}

/// Sends one query to the daemon.
pub fn query(
    nexus_home: &Path,
    caller: Option<Value>,
    method: &str,
    params: Value,
) -> Result<Value> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let file = nexus_home.join(ENDPOINT_FILE);
    let raw = std::fs::read(&file)
        .map_err(|err| Error::Unavailable(format!("cannot read {}: {err}", file.display())))?;
    let endpoint: Endpoint = serde_json::from_slice(&raw)
        .map_err(|err| Error::Unavailable(format!("cannot understand {ENDPOINT_FILE}: {err}")))?;
    if endpoint.version != PROTOCOL_VERSION {
        return Err(Error::Unavailable(format!(
            "Nexus speaks version {} of its protocol, not {PROTOCOL_VERSION}",
            endpoint.version
        )));
    }
    let request = Request {
        version: PROTOCOL_VERSION,
        token: &endpoint.token,
        request_id: format!(
            "lens-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ),
        caller,
        call: json!({ "mode": "query", "method": method, "params": params }),
    };
    let body = serde_json::to_vec(&request)
        .map_err(|err| Error::Unavailable(format!("cannot write the request: {err}")))?;
    let answer = exchange(&endpoint.path, &body)?;
    let answer: Response = serde_json::from_slice(&answer)
        .map_err(|err| Error::Unavailable(format!("cannot understand the answer: {err}")))?;
    if let Some(error) = answer.error {
        return Err(Error::Unavailable(format!(
            "{method} failed ({}): {}",
            error["code"],
            error["message"].as_str().unwrap_or("no reason given")
        )));
    }
    Ok(answer.result.unwrap_or(Value::Null))
}

#[cfg(unix)]
fn exchange(socket: &Path, body: &[u8]) -> Result<Vec<u8>> {
    use std::io::{Read, Write};
    use std::time::Duration;

    let run = || -> std::io::Result<Vec<u8>> {
        let mut stream = std::os::unix::net::UnixStream::connect(socket)?;
        stream.set_read_timeout(Some(Duration::from_secs(10)))?;
        stream.set_write_timeout(Some(Duration::from_secs(10)))?;
        let size = u32::try_from(body.len()).map_err(std::io::Error::other)?;
        stream.write_all(&size.to_be_bytes())?;
        stream.write_all(body)?;
        let mut size = [0u8; 4];
        stream.read_exact(&mut size)?;
        let size = u32::from_be_bytes(size) as usize;
        if size > MAX_FRAME_BYTES {
            return Err(std::io::Error::other("the answer is too large"));
        }
        let mut answer = vec![0u8; size];
        stream.read_exact(&mut answer)?;
        Ok(answer)
    };
    run().map_err(|err| Error::Unavailable(format!("cannot reach Nexus: {err}")))
}

#[cfg(not(unix))]
fn exchange(_socket: &Path, _body: &[u8]) -> Result<Vec<u8>> {
    Err(Error::Unavailable(
        "only Unix sockets are supported so far".into(),
    ))
}
