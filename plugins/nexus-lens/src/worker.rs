use crate::socket_server::EventHub;
use crate::{Error, Result, database::Store};
use serde_json::{Value, json};
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};

const METHODS: [&str; 5] = ["read", "batch", "receipt", "changes", "tables"];

pub fn run(store: &mut Store, input: impl BufRead, mut output: impl Write) -> std::io::Result<()> {
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let req: Value = serde_json::from_str(&line).unwrap_or_default();
        writeln!(output, "{}", answer(store, &req))?;
        output.flush()?;
    }
    Ok(())
}

pub fn run_shared(
    store: Arc<Mutex<Store>>,
    hub: Option<Arc<EventHub>>,
    input: impl BufRead,
    mut output: impl Write,
) -> std::io::Result<()> {
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let req: Value = serde_json::from_str(&line).unwrap_or_default();
        let resp = {
            let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
            answer(&mut guard, &req)
        };
        if let Some(ref h) = hub
            && let Some(pos) = resp["result"]["savedPosition"].as_i64()
        {
            let subject = if req["method"] == "lens.messages" || req["method"] == "lens.settled" {
                json!("incoming_messages")
            } else {
                req["params"]["arguments"]["subject"].clone()
            };
            h.publish_event(
                "data.saved",
                json!({
                    "plugin": "lens",
                    "subject": subject,
                    "savedPosition": pos,
                    "revision": resp["result"]["revision"],
                }),
            );
        }
        writeln!(output, "{resp}")?;
        output.flush()?;
    }
    Ok(())
}

pub fn answer(store: &mut Store, req: &Value) -> Value {
    let mut response = json!({"jsonrpc":"2.0","id":req["id"]});
    match dispatch(store, &req["method"], &req["params"]) {
        Ok(result) => response["result"] = result,
        Err(Error::Refused(kind, message)) => {
            response["result"] = json!({"refused":message,"kind":kind})
        }
        Err(Error::Unavailable(message)) => {
            response["error"] = json!({"code":-32603,"message":message})
        }
    }
    response
}

fn dispatch(store: &mut Store, method: &Value, p: &Value) -> Result<Value> {
    if method == "lens.messages" {
        return store.keep_messages(p);
    }
    if method == "lens.settled" {
        return store.keep_settled(p);
    }
    if method == "lens.live" {
        return Ok(json!({"ok": true}));
    }
    let operator = p["isOperator"] == true && p["callerAgentId"].is_null();
    if p["action"] == "list" {
        let tools: Vec<_> = METHODS
            .iter()
            .filter(|_| operator)
            .map(|m| {
                json!({
                    "name":format!("lens__{m}"),"description":format!("Local Lens storage: {m}"),
                    "inputSchema":{"type":"object","additionalProperties":true}
                })
            })
            .collect();
        return Ok(json!({"tools":tools}));
    }
    if !operator {
        return Err(Error::Refused(
            "forbidden",
            "requires the local operator".into(),
        ));
    }
    if p["action"] != "call" {
        return Err(Error::invalid("unknown action"));
    }
    let method = p["tool"]
        .as_str()
        .and_then(|s| s.strip_prefix("lens__"))
        .ok_or_else(|| Error::invalid("unknown tool"))?;
    store.request(method, &p["arguments"])
}
