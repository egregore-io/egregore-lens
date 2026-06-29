fn visit_call_nodes(
    node: &Value,
    row_source: &str,
    results_by_tool_call_id: &HashMap<String, Value>,
    results_by_parent_id: &HashMap<String, Value>,
    seen_call_nodes: &mut HashSet<String>,
    rows: &mut Vec<Value>,
    anchor_message_id: Option<String>,
    anchor_message_count: Option<i64>,
) {
    if !node.is_object() {
        return;
    }
    if matches!(
        node_type(node).as_deref(),
        Some("tool_call" | "scaffold_call")
    ) {
        append_tool_row(
            node,
            row_source,
            results_by_tool_call_id,
            results_by_parent_id,
            seen_call_nodes,
            rows,
            anchor_message_id.clone(),
            anchor_message_count,
        );
    }
    for child in pact_child_nodes(node) {
        visit_call_nodes(
            child,
            row_source,
            results_by_tool_call_id,
            results_by_parent_id,
            seen_call_nodes,
            rows,
            anchor_message_id.clone(),
            anchor_message_count,
        );
    }
}

fn append_tool_row(
    node: &Value,
    row_source: &str,
    results_by_tool_call_id: &HashMap<String, Value>,
    results_by_parent_id: &HashMap<String, Value>,
    seen_call_nodes: &mut HashSet<String>,
    rows: &mut Vec<Value>,
    anchor_message_id: Option<String>,
    anchor_message_count: Option<i64>,
) {
    let node_id = string_field(node, "id").unwrap_or_default();
    if !node_id.is_empty() && !seen_call_nodes.insert(node_id.clone()) {
        return;
    }

    let params = params_from_node(node);
    let result_node = first_result_for(node, results_by_tool_call_id, results_by_parent_id);
    let (status, error) = tool_status_from_result(result_node.as_ref());
    let tool_call_id = tool_call_id_from_node(node);
    let name = tool_name_from_node(node, &params, result_node.as_ref());
    let index = rows.len() as i64;
    let mut row = Map::new();
    row.insert(
        "id".to_string(),
        Value::from(if !node_id.is_empty() {
            node_id
        } else if !tool_call_id.is_empty() {
            tool_call_id.clone()
        } else {
            format!("pact-tool-{index}")
        }),
    );
    row.insert("kind".to_string(), Value::from("tool_call"));
    row.insert("name".to_string(), Value::from(name));
    row.insert("params".to_string(), params);
    row.insert("status".to_string(), Value::from(status));
    row.insert(
        "result".to_string(),
        result_node
            .as_ref()
            .map(tool_result_payload)
            .unwrap_or(Value::Null),
    );
    row.insert(
        "error".to_string(),
        error.map(Value::from).unwrap_or(Value::Null),
    );
    row.insert(
        "timestamp".to_string(),
        Value::from(node_created_ms(node, index)),
    );
    row.insert(
        "anchorMessageId".to_string(),
        anchor_message_id.map(Value::from).unwrap_or(Value::Null),
    );
    row.insert(
        "anchorMessageCount".to_string(),
        anchor_message_count.map(Value::from).unwrap_or(Value::Null),
    );
    row.insert(
        "toolCallId".to_string(),
        if tool_call_id.is_empty() {
            Value::Null
        } else {
            Value::from(tool_call_id)
        },
    );
    row.insert("sequence".to_string(), Value::from(index));
    row.insert("rowSource".to_string(), Value::from(row_source));
    rows.push(Value::Object(row));
}

fn first_result_for(
    call_node: &Value,
    results_by_tool_call_id: &HashMap<String, Value>,
    results_by_parent_id: &HashMap<String, Value>,
) -> Option<Value> {
    for child in pact_child_nodes(call_node) {
        if matches!(
            node_type(child).as_deref(),
            Some("tool_result" | "scaffold_result")
        ) {
            return Some(child.clone());
        }
    }

    let tool_call_id = tool_call_id_from_node(call_node);
    if !tool_call_id.is_empty() {
        if let Some(node) = results_by_tool_call_id.get(&tool_call_id) {
            return Some(node.clone());
        }
    }

    if let Some(node_id) = string_field(call_node, "id") {
        if let Some(node) = results_by_parent_id.get(&node_id) {
            return Some(node.clone());
        }
    }
    None
}

fn pact_child_nodes(node: &Value) -> Vec<&Value> {
    let mut children = Vec::new();
    if let Some(items) = node.get("children").and_then(Value::as_array) {
        children.extend(items.iter().filter(|item| item.is_object()));
    }
    if let Some(branches) = node.get("branches").and_then(Value::as_object) {
        children.extend(branches.values().filter(|item| item.is_object()));
    }
    if let Some(current) = node.get("current").filter(|item| item.is_object()) {
        children.push(current);
    }
    if let Some(branch) = node.get("branch").filter(|item| item.is_object()) {
        children.push(branch);
    }
    if let Some(nodes) = node.get("nodes").and_then(Value::as_object) {
        children.extend(nodes.values().filter(|item| item.is_object()));
    }
    children
}

fn node_type(node: &Value) -> Option<String> {
    string_field(node, "nodeType")
        .or_else(|| string_field(node, "componentType"))
        .or_else(|| string_field(node, "type"))
}

fn string_field(node: &Value, key: &str) -> Option<String> {
    node.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn int_field(node: &Value, key: &str) -> Option<i64> {
    if let Some(value) = node.get(key).and_then(Value::as_i64) {
        return Some(value);
    }
    node.get(key)
        .and_then(Value::as_str)
        .and_then(|value| value.trim().parse::<i64>().ok())
}

fn attr_string(node: &Value, key: &str) -> Option<String> {
    node.get("attrs")
        .and_then(Value::as_object)
        .and_then(|attrs| attrs.get(key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn stable_node_identity(node: &Value) -> String {
    string_field(node, "id").unwrap_or_else(|| stable_json(node))
}

fn tool_call_id_from_node(node: &Value) -> String {
    if let Some(value) = string_field(node, "tool_call_id") {
        return value;
    }
    if let Some(value) = attr_string(node, "tool_call_id") {
        return value;
    }
    if let Some(tags) = node.get("tags").and_then(Value::as_str) {
        for tag in tags.split(',') {
            let tag = tag.trim();
            if let Some(value) = tag.strip_prefix("tool_id:") {
                let value = value.trim();
                if !value.is_empty() {
                    return value.to_string();
                }
            }
        }
    }
    string_field(node, "id").unwrap_or_default()
}

fn params_from_node(node: &Value) -> Value {
    if let Some(value) = node.get("parameters").filter(|value| value.is_object()) {
        return value.clone();
    }
    if let Some(value) = node
        .get("attrs")
        .and_then(Value::as_object)
        .and_then(|attrs| attrs.get("parameters"))
        .filter(|value| value.is_object())
    {
        return value.clone();
    }
    if let Some(content) = node.get("content").and_then(Value::as_str) {
        if let Ok(value) = serde_json::from_str::<Value>(content) {
            if value.is_object() {
                return value;
            }
        }
    }
    Value::Object(Map::new())
}

fn tool_result_payload(result_node: &Value) -> Value {
    result_node
        .get("content")
        .or_else(|| result_node.get("result"))
        .cloned()
        .unwrap_or_else(|| result_node.clone())
}

fn tool_status_from_result(result_node: Option<&Value>) -> (&'static str, Option<String>) {
    let Some(result_node) = result_node else {
        return ("running", None);
    };
    let status_text = string_field(result_node, "status")
        .or_else(|| attr_string(result_node, "status"))
        .unwrap_or_default()
        .to_lowercase();
    let explicit_failure = result_node.get("ok").and_then(Value::as_bool) == Some(false)
        || result_node.get("success").and_then(Value::as_bool) == Some(false)
        || result_node
            .get("attrs")
            .and_then(Value::as_object)
            .and_then(|attrs| attrs.get("ok").or_else(|| attrs.get("success")))
            .and_then(Value::as_bool)
            == Some(false)
        || matches!(status_text.as_str(), "error" | "failed" | "failure");
    let error = string_field(result_node, "error")
        .or_else(|| attr_string(result_node, "error"))
        .or_else(|| {
            result_node
                .get("content")
                .and_then(Value::as_str)
                .filter(|content| explicit_failure && !content.trim().is_empty())
                .map(str::to_string)
        });
    if explicit_failure || error.is_some() {
        ("error", error)
    } else {
        ("done", None)
    }
}

fn tool_name_from_node(node: &Value, params: &Value, result_node: Option<&Value>) -> String {
    for value in [
        string_field(node, "tool_name"),
        string_field(node, "operation_name"),
        string_field(node, "scaffold_type"),
        attr_string(node, "tool_name"),
        attr_string(node, "operation_name"),
        attr_string(node, "scaffold_type"),
        params
            .get("tool_name")
            .and_then(Value::as_str)
            .map(str::to_string),
        params
            .get("operation_name")
            .and_then(Value::as_str)
            .map(str::to_string),
        params
            .get("scaffold_type")
            .and_then(Value::as_str)
            .map(str::to_string),
    ]
    .into_iter()
    .flatten()
    {
        let value = value.trim();
        if !value.is_empty() {
            return value.to_string();
        }
    }

    if let Some(Value::String(text)) = result_node.map(tool_result_payload) {
        if let Some(value) = quoted_attr(&text, "tool_name") {
            return value;
        }
    }
    if params.get("command").is_some() || params.get("cmd").is_some() {
        return "shell_execute".to_string();
    }
    if params.get("path").is_some() || params.get("paths").is_some() {
        return "file_manager".to_string();
    }
    "tool".to_string()
}

fn quoted_attr(text: &str, attr: &str) -> Option<String> {
    for quote in ['"', '\''] {
        let needle = format!("{attr}={quote}");
        if let Some(start) = text.find(&needle) {
            let value_start = start + needle.len();
            if let Some(end) = text[value_start..].find(quote) {
                return Some(text[value_start..value_start + end].to_string());
            }
        }
    }
    None
}

fn node_created_ms(node: &Value, fallback: i64) -> i64 {
    node.get("created_at_ns")
        .and_then(Value::as_i64)
        .filter(|value| *value > 0)
        .map(|value| value / 1_000_000)
        .unwrap_or(fallback)
}

fn drop_shadow_path_rows(rows: Vec<Value>) -> Vec<Value> {
    let specific_paths: Vec<String> = rows
        .iter()
        .filter_map(|row| {
            let name = row.get("name").and_then(Value::as_str).unwrap_or("");
            if name == "file_manager" || !name.starts_with("file_manager") {
                return None;
            }
            path_from_tool_params(row.get("params")?)
        })
        .collect();
    if specific_paths.is_empty() {
        return rows;
    }
    rows.into_iter()
        .filter(|row| {
            if row.get("name").and_then(Value::as_str) != Some("file_manager") {
                return true;
            }
            let Some(path) = row.get("params").and_then(path_from_tool_params) else {
                return true;
            };
            !specific_paths
                .iter()
                .any(|specific| paths_refer_to_same_file(&path, specific))
        })
        .collect()
}

fn drop_shadow_generic_tool_rows(rows: Vec<Value>) -> Vec<Value> {
    let mut concrete_signatures = HashSet::new();
    for row in &rows {
        if row.get("name").and_then(Value::as_str) == Some("tool") {
            continue;
        }
        if let Some(signature) = row.get("params").map(stable_json) {
            if signature != "{}" && signature != "null" {
                concrete_signatures.insert(signature);
            }
        }
    }
    if concrete_signatures.is_empty() {
        return rows;
    }
    rows.into_iter()
        .filter(|row| {
            if row.get("name").and_then(Value::as_str) != Some("tool") {
                return true;
            }
            let signature = row.get("params").map(stable_json).unwrap_or_default();
            !concrete_signatures.contains(&signature)
        })
        .collect()
}

fn path_from_tool_params(params: &Value) -> Option<String> {
    for key in ["path", "file", "target", "target_path"] {
        if let Some(value) = params.get(key).and_then(Value::as_str) {
            let value = normalise_tool_path(value);
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

fn normalise_tool_path(path: &str) -> String {
    path.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string()
}

fn paths_refer_to_same_file(left: &str, right: &str) -> bool {
    let left = normalise_tool_path(left);
    let right = normalise_tool_path(right);
    !left.is_empty()
        && !right.is_empty()
        && (left == right
            || left.ends_with(&format!("/{right}"))
            || right.ends_with(&format!("/{left}")))
}

fn stable_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<_> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|key| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(key).unwrap(),
                        stable_json(&map[key])
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(stable_json).collect();
            format!("[{}]", parts.join(","))
        }
        _ => serde_json::to_string(value).unwrap_or_else(|_| "null".to_string()),
    }
}

fn branch_id(value: &Value) -> Option<String> {
    if let Some(branch_id) = string_field(value, "branch_id") {
        return Some(branch_id);
    }
    value
        .get("current_branch_id")
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn max_created_ms(value: &Value) -> Option<i64> {
    let mut max_ns = None;
    visit_values(value, &mut |node| {
        if let Some(ns) = node.get("created_at_ns").and_then(Value::as_i64) {
            max_ns = Some(max_ns.map_or(ns, |existing: i64| existing.max(ns)));
        }
    });
    max_ns.map(|ns| ns / 1_000_000)
}

fn max_attr_u64(value: &Value, key: &str) -> Option<u64> {
    let mut max_value = None;
    visit_values(value, &mut |node| {
        if let Some(value) = node.get(key).and_then(Value::as_u64) {
            max_value = Some(max_value.map_or(value, |existing: u64| existing.max(value)));
        }
        if let Some(value) = node
            .get("attrs")
            .and_then(Value::as_object)
            .and_then(|attrs| attrs.get(key))
            .and_then(Value::as_u64)
        {
            max_value = Some(max_value.map_or(value, |existing: u64| existing.max(value)));
        }
    });
    max_value
}

fn visit_values(value: &Value, visitor: &mut impl FnMut(&Value)) {
    visitor(value);
    match value {
        Value::Object(map) => {
            for child in map.values() {
                visit_values(child, visitor);
            }
        }
        Value::Array(items) => {
            for child in items {
                visit_values(child, visitor);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn node_map_fixture() -> Value {
        serde_json::json!({
            "branches": {
                "main": {
                    "current": {
                        "nodes": {
                            "call-node": {
                                "id": "call-node",
                                "nodeType": "scaffold_call",
                                "type": "scaffold_call",
                                "attrs": {
                                    "tool_call_id": "call_close_many",
                                    "tool_name": "file_manager_close_many",
                                    "parameters": {"paths": ["/repo/a.py", "/repo/b.py"]},
                                    "cycle": 7
                                },
                                "created_at_ns": 1_000_000
                            },
                            "result-node": {
                                "id": "result-node",
                                "nodeType": "scaffold_result",
                                "type": "scaffold_result",
                                "content": "Closed 2 file(s): ['/repo/a.py', '/repo/b.py']",
                                "attrs": {
                                    "tool_call_id": "call_close_many",
                                    "tool_name": "file_manager_close_many",
                                    "success": true,
                                    "cycle": 7
                                },
                                "created_at_ns": 2_000_000
                            }
                        }
                    }
                }
            }
        })
    }

    #[test]
    fn projection_pairs_tool_results_from_node_map() {
        let raw = projection_json(&node_map_fixture(), Some("session_1"), None, "pact", None)
            .expect("projection");
        let projection: Value = serde_json::from_str(&raw).expect("projection json");
        let rows = projection["tool_rows"].as_array().expect("tool rows");

        assert_eq!(projection["schema"], "lens.ui_projection.v1");
        assert_eq!(projection["session_id"], "session_1");
        assert_eq!(projection["cycle"], 7);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["name"], "file_manager_close_many");
        assert_eq!(rows[0]["toolCallId"], "call_close_many");
        assert_eq!(rows[0]["status"], "done");
        assert!(rows[0]["result"]
            .as_str()
            .unwrap()
            .contains("Closed 2 file"));
    }

    #[test]
    fn tool_rows_remain_projected_from_committed_history() {
        let rows = project_tool_rows(&node_map_fixture(), "pact");

        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["status"], "done");
    }

    #[test]
    fn projection_materializes_chat_rows_without_tool_placeholders() {
        let tree = serde_json::json!({
            "nodeType": "root",
            "children": [{
                "nodeType": "seq",
                "children": [{
                    "nodeType": "message_turn",
                    "id": "turn-user",
                    "role": "user",
                    "depth": 2,
                    "created_at_ns": 1_000_000,
                    "content": "hello"
                }, {
                    "nodeType": "message_turn",
                    "id": "turn-tool-only",
                    "role": "assistant",
                    "depth": 1,
                    "created_at_ns": 2_000_000,
                    "content": "[Tool Call: file_manager_read]"
                }, {
                    "nodeType": "message_turn",
                    "id": "turn-assistant",
                    "role": "assistant",
                    "depth": 0,
                    "created_at_ns": 3_000_000,
                    "children": [{
                        "nodeType": "message_container",
                        "children": [{
                            "nodeType": "text_content",
                            "content": "I am still working."
                        }, {
                            "nodeType": "internal_thoughts",
                            "id": "thought-worker",
                            "content": "Run the build before summarizing.",
                            "created_at_ns": 3_000_001
                        }]
                    }]
                }]
            }]
        });

        let raw =
            projection_json(&tree, Some("session_chat"), None, "pact", None).expect("projection");
        let projection: Value = serde_json::from_str(&raw).expect("projection json");
        let rows = projection["chat_rows"].as_array().expect("chat rows");

        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["id"], "turn-user");
        assert_eq!(rows[0]["role"], "user");
        assert_eq!(rows[0]["content"], "hello");
        assert_eq!(rows[1]["id"], "turn-assistant");
        assert_eq!(rows[1]["content"], "I am still working.");
        assert_eq!(rows[2]["id"], "thought-worker");
        assert_eq!(rows[2]["role"], "assistant");
        assert_eq!(rows[2]["render_kind"], "internal_thought");
        assert_eq!(rows[2]["xml_kind"], "internal_thoughts");
        assert!(rows[2]["content"]
            .as_str()
            .unwrap()
            .contains("<internal_thoughts>"));
    }

    #[test]
    fn projection_materializes_reasoning_before_assistant_reply() {
        let tree = serde_json::json!({
            "nodeType": "root",
            "children": [{
                "nodeType": "message_turn",
                "id": "turn-assistant",
                "role": "assistant",
                "depth": 0,
                "created_at_ns": 1_000_000,
                "children": [{
                    "nodeType": "message_container",
                    "children": [{
                        "id": "reasoning-1",
                        "nodeType": "reasoning_content",
                        "componentType": "reasoning_content",
                        "content": "The user has just greeted me.",
                        "created_at_ns": 1_000_001
                    }, {
                        "id": "text-1",
                        "nodeType": "text_content",
                        "componentType": "text_content",
                        "content": "Hello! I'm ready to help.",
                        "created_at_ns": 1_000_002
                    }]
                }]
            }]
        });

        let raw =
            projection_json(&tree, Some("session_chat"), None, "pact", None).expect("projection");
        let projection: Value = serde_json::from_str(&raw).expect("projection json");
        let rows = projection["chat_rows"].as_array().expect("chat rows");

        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["id"], "reasoning-1");
        assert_eq!(rows[0]["role"], "assistant");
        assert_eq!(rows[0]["content"], "The user has just greeted me.");
        assert_eq!(rows[0]["render_kind"], "provider_reasoning");
        assert_eq!(rows[0]["xml_kind"], "none");
        assert_eq!(rows[1]["id"], "turn-assistant");
        assert_eq!(rows[1]["role"], "assistant");
        assert_eq!(rows[1]["content"], "Hello! I'm ready to help.");
        assert!(rows[1].get("render_kind").is_none());
    }

    #[test]
    fn projection_materializes_opaque_reasoning_without_message_text() {
        let tree = serde_json::json!({
            "nodeType": "root",
            "children": [{
                "nodeType": "message_turn",
                "id": "turn-assistant",
                "role": "assistant",
                "depth": 0,
                "created_at_ns": 1_000_000,
                "children": [{
                    "nodeType": "message_container",
                    "children": [{
                        "id": "reasoning-opaque",
                        "metadata": {
                            "kind": "reasoning",
                            "visibility": "opaque"
                        },
                        "created_at_ns": 1_000_001
                    }, {
                        "id": "text-1",
                        "nodeType": "text_content",
                        "componentType": "text_content",
                        "content": "Visible reply.",
                        "created_at_ns": 1_000_002
                    }]
                }]
            }]
        });

        let raw =
            projection_json(&tree, Some("session_chat"), None, "pact", None).expect("projection");
        let projection: Value = serde_json::from_str(&raw).expect("projection json");
        let rows = projection["chat_rows"].as_array().expect("chat rows");

        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["id"], "reasoning-opaque");
        assert_eq!(rows[0]["content"], "opaque");
        assert_eq!(rows[0]["render_kind"], "provider_reasoning_opaque");
        assert_eq!(rows[0]["xml_kind"], "none");
        assert_eq!(rows[1]["content"], "Visible reply.");
    }

    #[test]
    fn projection_materializes_active_message_rows() {
        let tree = serde_json::json!({
            "nodeType": "root",
            "children": [{
                "nodeType": "active_message",
                "id": "active-user",
                "role": "user",
                "depth": 0,
                "created_at_ns": 1_000_000,
                "children": [{
                    "nodeType": "message_container",
                    "children": [{
                        "nodeType": "text_content",
                        "content": "Hello from active"
                    }]
                }]
            }]
        });

        let raw =
            projection_json(&tree, Some("session_chat"), None, "pact", None).expect("projection");
        let projection: Value = serde_json::from_str(&raw).expect("projection json");
        let rows = projection["chat_rows"].as_array().expect("chat rows");

        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "active-user");
        assert_eq!(rows[0]["role"], "user");
        assert_eq!(rows[0]["content"], "Hello from active");
    }

    #[test]
    fn projection_anchors_tool_rows_to_visible_chat_rows() {
        let tree = serde_json::json!({
            "nodeType": "root",
            "children": [{
                "nodeType": "message_turn",
                "id": "turn-assistant",
                "role": "assistant",
                "depth": 0,
                "created_at_ns": 1_000_000,
                "children": [{
                    "nodeType": "text_content",
                    "content": "I will inspect that."
                }, {
                    "id": "call-node",
                    "nodeType": "tool_call",
                    "type": "tool_call",
                    "tool_call_id": "call_1",
                    "tool_name": "tool_alpha",
                    "parameters": {"path": "/repo/a.py"},
                    "created_at_ns": 2_000_000
                }, {
                    "id": "result-node",
                    "nodeType": "tool_result",
                    "type": "tool_result",
                    "tool_call_id": "call_1",
                    "content": "ok",
                    "created_at_ns": 3_000_000
                }]
            }]
        });

        let raw =
            projection_json(&tree, Some("session_chat"), None, "pact", None).expect("projection");
        let projection: Value = serde_json::from_str(&raw).expect("projection json");
        let rows = projection["tool_rows"].as_array().expect("tool rows");

        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["anchorMessageId"], "turn-assistant");
        assert_eq!(rows[0]["anchorMessageCount"], 1);
        assert_eq!(rows[0]["status"], "done");
    }

    #[test]
    fn projection_marks_failed_tool_results_as_errors() {
        let tree = serde_json::json!({
            "nodeType": "root",
            "children": [{
                "nodeType": "message_turn",
                "id": "turn-assistant",
                "role": "assistant",
                "depth": 0,
                "content": "Checking.",
                "children": [{
                    "id": "call-node",
                    "nodeType": "tool_call",
                    "tool_call_id": "call_failed",
                    "tool_name": "tool_alpha",
                    "parameters": {"path": "/repo/missing.py"}
                }, {
                    "id": "result-node",
                    "nodeType": "tool_result",
                    "tool_call_id": "call_failed",
                    "content": "file not found",
                    "attrs": {"success": false}
                }]
            }]
        });

        let raw =
            projection_json(&tree, Some("session_failed"), None, "pact", None).expect("projection");
        let projection: Value = serde_json::from_str(&raw).expect("projection json");
        let rows = projection["tool_rows"].as_array().expect("tool rows");

        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["status"], "error");
        assert_eq!(rows[0]["error"], "file not found");
    }

    #[test]
    fn projection_materializes_generic_component_surfaces() {
        let tree = serde_json::json!({
            "schema": "pact.file.projection.v1",
            "components": [{
                "component_id": "cmp_file_index",
                "kind": "component:file_index",
                "branch_id": "main",
                "revision": 2,
                "lifecycle": "active",
                "state": {"open_files": ["README.md"]},
                "projection": {"view": "summary_row", "summary": "README.md"},
                "current_state_ref": {"content_ref": "state_1"},
                "current_projection_ref": {"content_ref": "projection_1"}
            }]
        });

        let raw = projection_json(&tree, Some("session_surface"), None, "pact", None)
            .expect("projection");
        let projection: Value = serde_json::from_str(&raw).expect("projection json");
        let surfaces = projection["surfaces"].as_array().expect("surfaces");

        assert_eq!(surfaces.len(), 1);
        assert_eq!(surfaces[0]["id"], "cmp_file_index");
        assert_eq!(surfaces[0]["kind"], "component:file_index");
        assert_eq!(surfaces[0]["title"], "README.md");
        assert_eq!(surfaces[0]["state"]["open_files"][0], "README.md");
        assert_eq!(
            surfaces[0]["component"]["current_state_ref"]["content_ref"],
            "state_1"
        );
    }

    #[test]
    fn projection_materializes_large_component_surface_state() {
        let large_content = "x".repeat(12_000);
        let tree = serde_json::json!({
            "schema": "pact.file.projection.v1",
            "components": [{
                "component_id": "cmp_large",
                "kind": "component:large_surface",
                "branch_id": "main",
                "revision": 9,
                "state": {"bytes": large_content.len()},
                "projection": {"summary": "large", "content": large_content}
            }]
        });

        let raw = projection_json(&tree, Some("session_surface"), None, "pact", None)
            .expect("projection");
        let projection: Value = serde_json::from_str(&raw).expect("projection json");
        let surfaces = projection["surfaces"].as_array().expect("surfaces");

        assert_eq!(surfaces.len(), 1);
        assert_eq!(surfaces[0]["id"], "cmp_large");
        assert_eq!(
            surfaces[0]["projection"]["content"].as_str().unwrap().len(),
            12_000
        );
    }

    #[test]
    fn projection_materializes_related_branches_generically() {
        let tree = serde_json::json!({
            "current_branch_id": "main",
            "branches": {
                "main": {
                    "branch_id": "main",
                    "head_revision": 2
                },
                "branch_b": {
                    "branch_id": "branch_b",
                    "parent_branch_id": "main",
                    "head_revision": 3,
                    "aux": {"label": "side view"}
                }
            }
        });

        let raw = projection_json(&tree, Some("session_branches"), None, "pact", None)
            .expect("projection");
        let projection: Value = serde_json::from_str(&raw).expect("projection json");
        let branches = projection["related_branches"]
            .as_array()
            .expect("related branches");

        assert_eq!(branches.len(), 1);
        assert_eq!(branches[0]["branch_id"], "branch_b");
        assert_eq!(branches[0]["parent_branch_id"], "main");
        assert_eq!(branches[0]["head_revision"], 3);
    }

    #[test]
    fn projection_window_returns_stable_chat_cursors() {
        let tree = serde_json::json!({
            "nodeType": "root",
            "children": [{
                "nodeType": "message_turn",
                "id": "turn-user",
                "role": "user",
                "depth": 1,
                "content": "hello",
                "attrs": {"cycle": 4, "revision": 4}
            }, {
                "nodeType": "message_turn",
                "id": "turn-assistant",
                "role": "assistant",
                "depth": 0,
                "content": "hi",
                "attrs": {"cycle": 5, "revision": 5},
                "children": [{
                    "id": "call-node",
                    "nodeType": "tool_call",
                    "tool_call_id": "call_1",
                    "tool_name": "tool_alpha",
                    "parameters": {}
                }, {
                    "id": "result-node",
                    "nodeType": "tool_result",
                    "tool_call_id": "call_1",
                    "content": "ok"
                }]
            }]
        });
        let projection =
            projection_json(&tree, Some("session_window"), None, "pact", None).expect("projection");
        let value: Value = serde_json::from_str(&projection).expect("projection json");
        let raw = projection_window_json(&value, Some("chat:message:turn-user"), None, "after", 2)
            .expect("window");
        let window: Value = serde_json::from_str(&raw).expect("window json");
        let rows = window["rows"].as_array().expect("rows");

        assert_eq!(window["schema"], "lens.projection_window.v1");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["row_id"], "chat:message:turn-assistant");
        assert_eq!(rows[1]["row_id"], "chat:tool_call:call-node");
        assert_eq!(rows[1]["cursor"]["revision"], 5);
        assert_eq!(
            window["cursors"]["after"]["row_id"],
            "chat:tool_call:call-node"
        );
    }

    #[test]
    fn projection_reads_binary_pact_file() {
        let tree = r#"{
            "id":"root",
            "nodeType":"root",
            "children":[{
                "id":"turn",
                "nodeType":"message_turn",
                "type":"message_turn",
                "attrs":{"cycle":3},
                "children":[{
                    "id":"call",
                    "nodeType":"tool_call",
                    "type":"tool_call",
                    "tool_call_id":"call_1",
                    "tool_name":"tool_alpha",
                    "parameters":{"path":"/repo/a.py"},
                    "attrs":{"cycle":3}
                },{
                    "id":"result",
                    "nodeType":"tool_result",
                    "type":"tool_result",
                    "tool_call_id":"call_1",
                    "content":"ok",
                    "attrs":{"cycle":3}
                }]
            }]
        }"#;
        let root_store =
            pact::store::new_root_store_json(tree, Some("main"), 8).expect("root store");
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("lens_projection_{nanos}.pact"));
        pact::file_format::file_create_from_root_store_json(&path, &root_store, 8)
            .expect("write pact");

        let raw = projection_from_file(path.to_str().expect("path"), Some("session_2"), "pact")
            .expect("projection from file");
        let projection: Value = serde_json::from_str(&raw).expect("projection json");
        let rows = projection["tool_rows"].as_array().expect("tool rows");

        assert_eq!(projection["schema"], "lens.ui_projection.v1");
        assert_eq!(projection["session_id"], "session_2");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["toolCallId"], "call_1");
        assert_eq!(rows[0]["status"], "done");
        assert_eq!(
            projection["context"]["message_turn_first_seen"]["turn"]["message_turn_id"],
            "turn"
        );
        assert_eq!(
            projection["context"]["indexes"]["storage"]["schema"],
            "pact.fast_open.v1"
        );
        assert!(
            projection["context"]["indexes"]["storage"]["file_bytes"]
                .as_u64()
                .unwrap()
                > 0
        );

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn projection_rejects_component_snapshot_records_in_binary_pact_file() {
        let root = r#"{"id":"root","nodeType":"root","children":[]}"#;
        let root_store =
            pact::store::new_root_store_json(root, Some("main"), 1).expect("root store");
        let components = r#"{
          "components": [{
            "component_id": "cmp_file_index",
            "root_id": "root",
            "branch_id": "main",
            "kind": "component:file_index",
            "owner": "branch:main",
            "schema_version": 1,
            "current_state_ref": {"content_ref":"state_1"},
            "current_projection_ref": {"content_ref":"projection_1"},
            "revision": 2,
            "lifecycle": "active",
            "aux": {"mount":"file_index"}
          }],
          "transactions": [],
          "payloads": {
            "state_1": {"kind":"component.state","payload":{"open_files":["README.md"]}},
            "projection_1": {"kind":"component.projection","payload":{"view":"summary_row","summary":"README.md"}}
          }
        }"#;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("lens_projection_components_{nanos}.pact"));
        let result = pact::file_format::file_create_from_root_store_with_components_json(
            &path,
            &root_store,
            components,
            8,
        );

        let error = result.expect_err("component snapshots are not canonical Pact v0 storage");
        assert!(error
            .to_string()
            .contains("component snapshot records are not part of Pact v0 storage"));

        let _ = std::fs::remove_file(path);
    }
}
