use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;

pub fn projection_from_json_str(
    pact_json: &str,
    session_id: Option<&str>,
    row_source: &str,
) -> Result<String, String> {
    let value: Value =
        serde_json::from_str(pact_json).map_err(|e| format!("failed to decode Pact JSON: {e}"))?;
    projection_json(&value, session_id, None, row_source, None)
}

pub fn projection_from_file(
    path: &str,
    session_id: Option<&str>,
    row_source: &str,
) -> Result<String, String> {
    let path_ref = Path::new(path);
    let is_binary_pact = path_ref.extension().and_then(|ext| ext.to_str()) == Some("pact");
    let mut storage_meta = None;
    let value = if is_binary_pact {
        let projected =
            pact::file_format::file_projection_json(path_ref, None, None, 4096, None, None)
                .map_err(|e| format!("failed to project Pact file: {e}"))?;
        storage_meta = pact::file_format::file_fast_open_summary_json(path_ref)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
        serde_json::from_str::<Value>(&projected)
            .map_err(|e| format!("failed to decode projected Pact JSON: {e}"))?
    } else {
        let bytes =
            std::fs::read(path_ref).map_err(|e| format!("failed to read Pact file: {e}"))?;
        serde_json::from_slice(&bytes)
            .or_else(|_| rmp_serde::from_slice(&bytes))
            .map_err(|e| format!("failed to decode Pact file: {e}"))?
    };
    projection_json(&value, session_id, Some(path), row_source, storage_meta)
}

pub fn projection_window_from_json_str(
    pact_json: &str,
    session_id: Option<&str>,
    anchor_row_id: Option<&str>,
    anchor_seq: Option<u64>,
    direction: &str,
    limit: usize,
    row_source: &str,
) -> Result<String, String> {
    let projection = projection_from_json_str(pact_json, session_id, row_source)?;
    let value: Value = serde_json::from_str(&projection)
        .map_err(|e| format!("failed to decode projection JSON: {e}"))?;
    projection_window_json(&value, anchor_row_id, anchor_seq, direction, limit)
}

pub fn projection_window_from_file(
    path: &str,
    session_id: Option<&str>,
    anchor_row_id: Option<&str>,
    anchor_seq: Option<u64>,
    direction: &str,
    limit: usize,
    row_source: &str,
) -> Result<String, String> {
    let projection = projection_from_file(path, session_id, row_source)?;
    let value: Value = serde_json::from_str(&projection)
        .map_err(|e| format!("failed to decode projection JSON: {e}"))?;
    projection_window_json(&value, anchor_row_id, anchor_seq, direction, limit)
}

pub fn pact_stream_from_file(
    path: &str,
    session_id: Option<&str>,
    mode: &str,
    branch_id: Option<&str>,
    revision: Option<u64>,
    anchor_row_id: Option<&str>,
    anchor_seq: Option<u64>,
    direction: &str,
    limit: usize,
) -> Result<String, String> {
    let normalized_mode = match mode.trim() {
        "" | "current" | "current_surface" | "current-surface" | "context_head"
        | "context-head" | "head" => "current_surface",
        "activity" | "activity_surface" | "activity-surface" | "timeline" => {
            "activity_surface"
        }
        "live" | "live_surface" | "live-surface" => "activity_surface",
        other => {
            return Err(format!(
                "unsupported stream mode {other:?}; expected current_surface, activity_surface, or live_surface"
            ))
        }
    };
    let path_ref = Path::new(path);
    let raw = pact::file_format::file_stream_json(
        path_ref,
        normalized_mode,
        branch_id,
        revision,
        anchor_row_id,
        anchor_seq,
        direction,
        limit,
        4096,
    )
    .map_err(|e| format!("failed to stream Pact file: {e}"))?;
    let mut value: Value =
        serde_json::from_str(&raw).map_err(|e| format!("failed to decode Pact stream: {e}"))?;
    if let Some(object) = value.as_object_mut() {
        object.insert("schema".to_string(), Value::from("pact.stream.v1"));
        object.insert("mode".to_string(), Value::from(normalized_mode));
        object.insert(
            "session_id".to_string(),
            session_id.map(Value::from).unwrap_or(Value::Null),
        );
    }
    serde_json::to_string(&value).map_err(|e| format!("failed to encode Pact stream: {e}"))
}

pub fn tool_rows_from_json_str(pact_json: &str, row_source: &str) -> Result<String, String> {
    let value: Value =
        serde_json::from_str(pact_json).map_err(|e| format!("failed to decode Pact JSON: {e}"))?;
    let rows = project_tool_rows(&value, row_source);
    serde_json::to_string(&rows).map_err(|e| format!("failed to encode tool rows: {e}"))
}

pub fn tool_rows_from_file(path: &str, row_source: &str) -> Result<String, String> {
    let projection = projection_from_file(path, None, row_source)?;
    let value: Value = serde_json::from_str(&projection)
        .map_err(|e| format!("failed to decode projection JSON: {e}"))?;
    serde_json::to_string(value.get("tool_rows").unwrap_or(&Value::Array(Vec::new())))
        .map_err(|e| format!("failed to encode tool rows: {e}"))
}

fn projection_json(
    pact_tree: &Value,
    session_id: Option<&str>,
    pact_path: Option<&str>,
    row_source: &str,
    storage_meta: Option<Value>,
) -> Result<String, String> {
    let cycle = max_attr_u64(pact_tree, "cycle");
    let revision = max_attr_u64(pact_tree, "revision")
        .or_else(|| max_attr_u64(pact_tree, "transaction_index"));
    let branch_id = branch_id(pact_tree).unwrap_or_else(|| "main".to_string());
    let envelope = json!({
        "schema": "lens.ui_projection.v1",
        "session_id": session_id,
        "branch_id": branch_id,
        "cycle": cycle,
        "revision": revision,
        "base": Value::Null,
        "head": {
            "pact_path": pact_path,
            "created_at_ms": max_created_ms(pact_tree),
        },
        "chat_rows": project_chat_rows(pact_tree),
        "tool_rows": project_tool_rows(pact_tree, row_source),
        "surfaces": project_surfaces(pact_tree),
        "context": {
            "message_turn_first_seen": message_turn_first_seen(pact_tree),
            "indexes": {
                "storage": storage_meta,
            },
            "warnings": [],
        },
        "related_branches": project_related_branches(pact_tree, &branch_id),
    });
    serde_json::to_string(&envelope).map_err(|e| format!("failed to encode projection: {e}"))
}

fn projection_window_json(
    projection: &Value,
    anchor_row_id: Option<&str>,
    anchor_seq: Option<u64>,
    direction: &str,
    limit: usize,
) -> Result<String, String> {
    let rows = merged_projection_rows(projection);
    let limit = limit.clamp(1, 500);
    let anchor_index = anchor_row_id
        .and_then(|id| {
            rows.iter()
                .position(|row| row.get("row_id").and_then(Value::as_str) == Some(id))
        })
        .or_else(|| {
            anchor_seq.and_then(|seq| {
                rows.iter()
                    .position(|row| row.get("seq").and_then(Value::as_u64) == Some(seq))
            })
        });
    let direction = direction.trim().to_lowercase();
    let (start, end) = match (direction.as_str(), anchor_index) {
        ("before" | "up", Some(index)) => {
            let start = index.saturating_sub(limit);
            (start, index)
        }
        ("after" | "down", Some(index)) => {
            let start = (index + 1).min(rows.len());
            (start, (start + limit).min(rows.len()))
        }
        ("around", Some(index)) => {
            let before = limit / 2;
            let start = index.saturating_sub(before);
            (start, (start + limit).min(rows.len()))
        }
        ("after" | "down", None) => (0, limit.min(rows.len())),
        _ => {
            let start = rows.len().saturating_sub(limit);
            (start, rows.len())
        }
    };
    let window_rows = rows[start..end].to_vec();
    let first = window_rows.first();
    let last = window_rows.last();
    let envelope = json!({
        "schema": "lens.projection_window.v1",
        "session_id": projection.get("session_id").cloned().unwrap_or(Value::Null),
        "branch_id": projection.get("branch_id").cloned().unwrap_or(Value::Null),
        "cycle": projection.get("cycle").cloned().unwrap_or(Value::Null),
        "revision": projection.get("revision").cloned().unwrap_or(Value::Null),
        "surface": "chat",
        "direction": direction,
        "anchor": {
            "row_id": anchor_row_id,
            "seq": anchor_seq,
        },
        "rows": window_rows,
        "cursors": {
            "before": first.and_then(row_cursor),
            "after": last.and_then(row_cursor),
        },
        "has_before": start > 0,
        "has_after": end < rows.len(),
    });
    serde_json::to_string(&envelope).map_err(|e| format!("failed to encode projection window: {e}"))
}

fn merged_projection_rows(projection: &Value) -> Vec<Value> {
    let messages: Vec<Value> = projection
        .get("chat_rows")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let tools: Vec<Value> = projection
        .get("tool_rows")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let cycle = projection.get("cycle").cloned().unwrap_or(Value::Null);
    let revision = projection.get("revision").cloned().unwrap_or(Value::Null);
    let session_id = projection.get("session_id").cloned().unwrap_or(Value::Null);
    let mut rows: Vec<(i64, i64, String, Value)> = Vec::new();

    for (index, message) in messages.iter().enumerate() {
        let id = string_field(message, "id").unwrap_or_else(|| format!("message-{index}"));
        let timestamp = message
            .get("timestamp")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let row_id = format!("chat:message:{id}");
        let mut row = Map::new();
        row.insert("row_id".to_string(), Value::from(row_id.clone()));
        row.insert("session_id".to_string(), session_id.clone());
        row.insert("surface".to_string(), Value::from("chat"));
        row.insert("kind".to_string(), Value::from("message"));
        row.insert("payload".to_string(), json!({"message": message}));
        row.insert("created_at_ms".to_string(), Value::from(timestamp));
        row.insert("updated_at_ms".to_string(), Value::from(timestamp));
        row.insert("cycle".to_string(), cycle.clone());
        row.insert("revision".to_string(), revision.clone());
        rows.push((
            ((index as i64) + 1) * 10,
            timestamp,
            row_id,
            Value::Object(row),
        ));
    }

    for (index, tool) in tools.iter().enumerate() {
        let id = string_field(tool, "id").unwrap_or_else(|| format!("tool-{index}"));
        let timestamp = tool.get("timestamp").and_then(Value::as_i64).unwrap_or(0);
        let row_id = format!("chat:tool_call:{id}");
        let anchor_count = tool.get("anchorMessageCount").and_then(Value::as_i64);
        let order = anchor_count
            .map(|count| count * 10 + 1)
            .unwrap_or(((messages.len() + index + 1) as i64) * 10 + 1);
        let mut row = Map::new();
        row.insert("row_id".to_string(), Value::from(row_id.clone()));
        row.insert("session_id".to_string(), session_id.clone());
        row.insert("surface".to_string(), Value::from("chat"));
        row.insert("kind".to_string(), Value::from("tool_call"));
        row.insert("payload".to_string(), json!({"tool_call": tool}));
        row.insert("created_at_ms".to_string(), Value::from(timestamp));
        row.insert("updated_at_ms".to_string(), Value::from(timestamp));
        row.insert("cycle".to_string(), cycle.clone());
        row.insert("revision".to_string(), revision.clone());
        rows.push((order, timestamp, row_id, Value::Object(row)));
    }

    rows.sort_by(|left, right| {
        left.0
            .cmp(&right.0)
            .then(left.1.cmp(&right.1))
            .then(left.2.cmp(&right.2))
    });
    rows.into_iter()
        .enumerate()
        .map(|(index, (_, _, _, mut row))| {
            if let Some(map) = row.as_object_mut() {
                let seq = (index + 1) as u64;
                map.insert("seq".to_string(), Value::from(seq));
                let cursor = json!({
                    "cycle": map.get("cycle").cloned().unwrap_or(Value::Null),
                    "revision": map.get("revision").cloned().unwrap_or(Value::Null),
                    "row_id": map.get("row_id").cloned().unwrap_or(Value::Null),
                    "seq": seq,
                });
                map.insert("cursor".to_string(), cursor);
            }
            row
        })
        .collect()
}

fn row_cursor(row: &Value) -> Option<Value> {
    row.get("cursor").cloned().or_else(|| {
        Some(json!({
            "cycle": row.get("cycle").cloned().unwrap_or(Value::Null),
            "revision": row.get("revision").cloned().unwrap_or(Value::Null),
            "row_id": row.get("row_id").cloned().unwrap_or(Value::Null),
            "seq": row.get("seq").cloned().unwrap_or(Value::Null),
        }))
    })
}

fn project_tool_rows(pact_tree: &Value, row_source: &str) -> Vec<Value> {
    if !pact_tree.is_object() {
        return Vec::new();
    }

    let mut results_by_tool_call_id: HashMap<String, Value> = HashMap::new();
    let mut results_by_parent_id: HashMap<String, Value> = HashMap::new();
    collect_result_nodes(
        pact_tree,
        &mut results_by_tool_call_id,
        &mut results_by_parent_id,
    );

    let mut rows = Vec::new();
    let mut seen_call_nodes = HashSet::new();
    let (anchor_before, anchor_after) = visible_anchor_counts_by_turn(pact_tree);
    for turn in message_turns_from_pact(pact_tree) {
        let turn_id = stable_node_identity(&turn);
        let (anchor_message_count, anchor_message_id) = if turn_has_visible_message(&turn) {
            anchor_after.get(&turn_id).cloned().unwrap_or((None, None))
        } else {
            anchor_before.get(&turn_id).cloned().unwrap_or((None, None))
        };
        visit_call_nodes(
            &turn,
            row_source,
            &results_by_tool_call_id,
            &results_by_parent_id,
            &mut seen_call_nodes,
            &mut rows,
            anchor_message_id,
            anchor_message_count,
        );
    }
    visit_call_nodes(
        pact_tree,
        row_source,
        &results_by_tool_call_id,
        &results_by_parent_id,
        &mut seen_call_nodes,
        &mut rows,
        None,
        None,
    );

    rows.sort_by_key(|row| {
        (
            row.get("timestamp").and_then(Value::as_i64).unwrap_or(0),
            row.get("sequence").and_then(Value::as_i64).unwrap_or(0),
        )
    });
    let rows = drop_shadow_path_rows(rows);
    let mut rows = drop_shadow_generic_tool_rows(rows);
    for (index, row) in rows.iter_mut().enumerate() {
        if let Some(map) = row.as_object_mut() {
            map.insert("sequence".to_string(), Value::from(index as i64));
        }
    }
    rows
}

fn project_chat_rows(pact_tree: &Value) -> Vec<Value> {
    if !pact_tree.is_object() {
        return Vec::new();
    }

    let mut rows = Vec::new();
    for (index, turn) in message_turns_from_pact(pact_tree).iter().enumerate() {
        let role = turn_role(turn).to_lowercase();
        if role != "user" && role != "assistant" {
            continue;
        }

        let base_timestamp = node_created_ms(turn, index as i64);
        let text = extract_turn_text(turn);
        if !text.is_empty() && !is_tool_call_placeholder_text(&text) {
            let mut row = Map::new();
            row.insert(
                "id".to_string(),
                Value::from(string_field(turn, "id").unwrap_or_else(|| format!("turn-{index}"))),
            );
            row.insert("role".to_string(), Value::from(role.clone()));
            row.insert("content".to_string(), Value::from(text));
            row.insert("timestamp".to_string(), Value::from(base_timestamp));
            row.insert("metadata".to_string(), metadata_from_node(turn));
            rows.push(Value::Object(row));
        }

        for (xml_index, node) in worker_visible_xml_nodes(turn).iter().enumerate() {
            let Some((xml_content, render_kind, xml_kind)) = render_worker_visible_xml_node(node)
            else {
                continue;
            };
            let mut row = Map::new();
            row.insert(
                "id".to_string(),
                Value::from(string_field(node, "id").unwrap_or_else(|| {
                    let turn_id =
                        string_field(turn, "id").unwrap_or_else(|| format!("turn-{index}"));
                    format!("{turn_id}-xml-{xml_index}")
                })),
            );
            row.insert("role".to_string(), Value::from("assistant"));
            row.insert("content".to_string(), Value::from(xml_content));
            row.insert(
                "timestamp".to_string(),
                Value::from(node_created_ms(node, base_timestamp + xml_index as i64 + 1)),
            );
            row.insert("metadata".to_string(), metadata_from_node(node));
            row.insert("chat_kind".to_string(), Value::from("worker_chat"));
            row.insert("render_kind".to_string(), Value::from(render_kind));
            row.insert("xml_kind".to_string(), Value::from(xml_kind));
            rows.push(Value::Object(row));
        }
    }
    rows
}

fn project_surfaces(pact_tree: &Value) -> Vec<Value> {
    let mut surfaces = Vec::new();
    for component in component_records(pact_tree) {
        let Some(component_map) = component.as_object() else {
            continue;
        };
        let component_id = string_field(&component, "component_id");
        let kind = string_field(&component, "kind").unwrap_or_else(|| "component".to_string());
        let id = component_id.clone().unwrap_or_else(|| kind.clone());
        let projection = component
            .get("projection")
            .filter(|value| value.is_object())
            .cloned()
            .unwrap_or_else(|| Value::Object(Map::new()));
        let state = component
            .get("state")
            .filter(|value| value.is_object())
            .cloned()
            .unwrap_or_else(|| Value::Object(Map::new()));
        let title = projection
            .get("title")
            .or_else(|| projection.get("summary"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| id.clone());
        let content = projection.get("content").cloned().unwrap_or(Value::Null);

        let mut component_summary = Map::new();
        for key in [
            "component_id",
            "kind",
            "owner",
            "branch_id",
            "revision",
            "lifecycle",
            "sizes",
            "current_state_ref",
            "current_projection_ref",
            "external_refs",
            "aux",
        ] {
            if let Some(value) = component_map.get(key) {
                component_summary.insert(key.to_string(), value.clone());
            }
        }

        let mut row = Map::new();
        row.insert("id".to_string(), Value::from(id));
        row.insert("kind".to_string(), Value::from(kind));
        row.insert("title".to_string(), Value::from(title));
        row.insert("content".to_string(), content);
        row.insert("state".to_string(), state);
        row.insert("projection".to_string(), projection);
        row.insert("component".to_string(), Value::Object(component_summary));
        surfaces.push(Value::Object(row));
    }

    surfaces.sort_by_key(|surface| {
        (
            surface
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            surface
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        )
    });
    surfaces
}

fn project_related_branches(pact_tree: &Value, current_branch_id: &str) -> Vec<Value> {
    let mut related = Vec::new();
    let mut seen = HashSet::new();
    if let Some(branches) = pact_tree.get("branches").and_then(Value::as_object) {
        for (branch_key, branch) in branches {
            let id = string_field(branch, "branch_id").unwrap_or_else(|| branch_key.clone());
            if id == current_branch_id || !seen.insert(id.clone()) {
                continue;
            }
            let mut row = Map::new();
            row.insert("branch_id".to_string(), Value::from(id));
            row.insert(
                "parent_branch_id".to_string(),
                branch
                    .get("parent_branch_id")
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            row.insert(
                "head_revision".to_string(),
                branch
                    .get("head_revision")
                    .or_else(|| branch.get("revision"))
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            row.insert("is_current".to_string(), Value::from(false));
            for key in ["fork_ref", "base_ref", "aux", "metadata"] {
                if let Some(value) = branch.get(key) {
                    row.insert(key.to_string(), value.clone());
                }
            }
            related.push(Value::Object(row));
        }
    }

    visit_values(pact_tree, &mut |value| {
        let Some(refs) = value.get("branch_refs").and_then(Value::as_array) else {
            return;
        };
        for branch_ref in refs {
            let id =
                string_field(branch_ref, "branch_id").or_else(|| string_field(branch_ref, "id"));
            let Some(id) = id else {
                continue;
            };
            if id == current_branch_id || !seen.insert(id.clone()) {
                continue;
            }
            let mut row = Map::new();
            row.insert("branch_id".to_string(), Value::from(id));
            row.insert("ref".to_string(), branch_ref.clone());
            row.insert("is_current".to_string(), Value::from(false));
            related.push(Value::Object(row));
        }
    });

    related.sort_by_key(|row| {
        row.get("branch_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    });
    related
}

fn message_turn_first_seen(pact_tree: &Value) -> Value {
    let mut index = Map::new();
    visit_values(pact_tree, &mut |value| {
        let Some(nodes) = value.get("nodes").and_then(Value::as_object) else {
            return;
        };
        let Some(first_seen) = value.get("first_seen").and_then(Value::as_object) else {
            return;
        };
        for (node_id, node) in nodes {
            if !node.is_object() || node_type(node).as_deref() != Some("message_turn") {
                continue;
            }
            let turn_id = string_field(node, "id").unwrap_or_else(|| node_id.to_string());
            let attrs = node.get("attrs").and_then(Value::as_object);
            let role = turn_role(node);
            let mut row = Map::new();
            row.insert("message_turn_id".to_string(), Value::from(turn_id.clone()));
            row.insert(
                "role".to_string(),
                if role == "user" || role == "assistant" {
                    Value::from(role)
                } else {
                    Value::Null
                },
            );
            row.insert(
                "depth".to_string(),
                node.get("pact_depth")
                    .or_else(|| node.get("depth"))
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            row.insert(
                "cycle".to_string(),
                attrs
                    .and_then(|attrs| attrs.get("cycle"))
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            row.insert(
                "first_seen_revision".to_string(),
                first_seen.get(&turn_id).cloned().unwrap_or(Value::Null),
            );
            row.insert("first_seen_snapshot".to_string(), Value::Null);
            row.insert("first_seen_snapshot_index".to_string(), Value::Null);
            row.insert("first_seen_position".to_string(), Value::Null);
            row.insert(
                "timestamp".to_string(),
                attrs
                    .and_then(|attrs| attrs.get("created_at_iso"))
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            row.insert(
                "parent_id".to_string(),
                node.get("parent_id").cloned().unwrap_or(Value::Null),
            );
            index.insert(turn_id, Value::Object(row));
        }
    });
    Value::Object(index)
}

fn component_records(pact_tree: &Value) -> Vec<Value> {
    let mut components = Vec::new();
    visit_values(pact_tree, &mut |value| {
        let Some(items) = value.get("components").and_then(Value::as_array) else {
            return;
        };
        components.extend(items.iter().filter(|item| item.is_object()).cloned());
    });
    components
}

type AnchorMap = HashMap<String, (Option<i64>, Option<String>)>;

fn visible_anchor_counts_by_turn(pact_tree: &Value) -> (AnchorMap, AnchorMap) {
    let mut before = HashMap::new();
    let mut after = HashMap::new();
    let mut visible_count = 0_i64;
    let mut last_visible_id: Option<String> = None;

    for (index, turn) in message_turns_from_pact(pact_tree).iter().enumerate() {
        let turn_id = stable_node_identity(turn);
        before.insert(
            turn_id.clone(),
            (Some(visible_count), last_visible_id.clone()),
        );

        let role = turn_role(turn).to_lowercase();
        if role == "user" || role == "assistant" {
            let text = extract_turn_text(turn);
            if !text.is_empty() && !is_tool_call_placeholder_text(&text) {
                visible_count += 1;
                last_visible_id =
                    Some(string_field(turn, "id").unwrap_or_else(|| format!("turn-{index}")));
            }
            for (xml_index, node) in worker_visible_xml_nodes(turn).iter().enumerate() {
                if render_worker_visible_xml_node(node).is_none() {
                    continue;
                }
                visible_count += 1;
                last_visible_id = Some(string_field(node, "id").unwrap_or_else(|| {
                    let turn_id =
                        string_field(turn, "id").unwrap_or_else(|| format!("turn-{index}"));
                    format!("{turn_id}-xml-{xml_index}")
                }));
            }
        }

        after.insert(turn_id, (Some(visible_count), last_visible_id.clone()));
    }

    (before, after)
}

fn turn_has_visible_message(turn: &Value) -> bool {
    let role = turn_role(turn).to_lowercase();
    if role != "user" && role != "assistant" {
        return false;
    }
    let text = extract_turn_text(turn);
    if !text.is_empty() && !is_tool_call_placeholder_text(&text) {
        return true;
    }
    worker_visible_xml_nodes(turn)
        .iter()
        .any(|node| render_worker_visible_xml_node(node).is_some())
}

fn message_turns_from_pact(pact_tree: &Value) -> Vec<Value> {
    let mut historical = Vec::new();
    let mut active = None;
    let mut seen_historical = HashSet::new();
    collect_message_turns(
        pact_tree,
        &mut historical,
        &mut active,
        &mut seen_historical,
    );
    historical.sort_by_key(message_turn_order_key);
    if let Some(active_turn) = active {
        let active_id = stable_node_identity(&active_turn);
        if !seen_historical.contains(&active_id) {
            historical.push(active_turn);
        }
    }
    historical
}

fn collect_message_turns(
    node: &Value,
    historical: &mut Vec<Value>,
    active: &mut Option<Value>,
    seen_historical: &mut HashSet<String>,
) {
    if !node.is_object() {
        return;
    }
    let node_type = node_type(node).unwrap_or_default();
    if node_type == "^ah" || node_type == "active_message" {
        if active.is_none() {
            *active = Some(node.clone());
        }
        return;
    }
    if node_type == "message_turn" {
        let identity = stable_node_identity(node);
        if seen_historical.insert(identity) {
            historical.push(node.clone());
        }
        return;
    }
    for child in pact_child_nodes(node) {
        collect_message_turns(child, historical, active, seen_historical);
    }
}

fn message_turn_order_key(node: &Value) -> (i64, i64, i64) {
    let depth = int_field(node, "pact_depth")
        .or_else(|| int_field(node, "depth"))
        .unwrap_or(0);
    let created = node
        .get("created_at_ns")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if depth > 0 {
        (0, -depth, created)
    } else if depth == 0 {
        (1, 0, created)
    } else {
        (2, depth, created)
    }
}

fn turn_role(node: &Value) -> String {
    string_field(node, "role")
        .or_else(|| attr_string(node, "role"))
        .unwrap_or_default()
}

fn is_tool_or_host_operation_node(node: &Value) -> bool {
    // These are host-emitted node-kind strings already present in committed
    // artifacts. Lens interprets them here; Pact substrate stays vocabulary-free.
    if matches!(
        node_type(node).as_deref(),
        Some("tool_call" | "scaffold_call" | "tool_result" | "scaffold_result")
    ) {
        return true;
    }
    node.get("org")
        .and_then(Value::as_object)
        .and_then(|org| org.get("scaffold"))
        .and_then(Value::as_str)
        == Some("true")
}

fn is_worker_visible_xml_node(node: &Value) -> bool {
    let node_type = node_type(node).unwrap_or_default();
    if node_type == "internal_thought"
        || node_type == "internal_thoughts"
        || node_type == "notification"
    {
        return true;
    }
    let kind = node
        .get("metadata")
        .and_then(Value::as_object)
        .and_then(|metadata| metadata.get("kind").or_else(|| metadata.get("type")))
        .and_then(Value::as_str)
        .unwrap_or("");
    kind == "internal_thought" || kind == "internal_thoughts" || kind == "notification"
}

fn extract_node_text(node: &Value) -> String {
    if !node.is_object() || is_tool_or_host_operation_node(node) {
        return String::new();
    }
    if let Some(content) = node.get("content").and_then(Value::as_str) {
        if !content.is_empty() {
            return content.to_string();
        }
    }
    if let Some(text) = node
        .get("org")
        .and_then(Value::as_object)
        .and_then(|org| org.get("text"))
        .and_then(Value::as_str)
    {
        if !text.is_empty() {
            return text.to_string();
        }
    }
    for child in pact_child_nodes(node) {
        let found = extract_node_text(child);
        if !found.is_empty() {
            return found;
        }
    }
    String::new()
}

fn extract_turn_text(turn: &Value) -> String {
    fn visit(node: &Value, root_id: usize) -> String {
        if !node.is_object() {
            return String::new();
        }
        let is_root = (node as *const Value as usize) == root_id;
        if is_tool_or_host_operation_node(node) || (!is_root && is_worker_visible_xml_node(node)) {
            return String::new();
        }
        if let Some(content) = node.get("content").and_then(Value::as_str) {
            if !content.is_empty() {
                return content.to_string();
            }
        }
        for child in pact_child_nodes(node) {
            let found = visit(child, root_id);
            if !found.is_empty() {
                return found;
            }
        }
        String::new()
    }

    visit(turn, turn as *const Value as usize)
}

fn worker_visible_xml_nodes(turn: &Value) -> Vec<Value> {
    fn visit(node: &Value, root_id: usize, out: &mut Vec<Value>) {
        if !node.is_object() || is_tool_or_host_operation_node(node) {
            return;
        }
        let is_root = (node as *const Value as usize) == root_id;
        if !is_root && is_worker_visible_xml_node(node) {
            out.push(node.clone());
            return;
        }
        for child in pact_child_nodes(node) {
            visit(child, root_id, out);
        }
    }

    let mut nodes = Vec::new();
    visit(turn, turn as *const Value as usize, &mut nodes);
    nodes
}

fn render_worker_visible_xml_node(node: &Value) -> Option<(String, &'static str, &'static str)> {
    let content = extract_node_text(node);
    if content.trim().is_empty() {
        return None;
    }
    let node_type = node_type(node).unwrap_or_default();
    if node_type == "internal_thought" || node_type == "internal_thoughts" {
        return Some((
            wrap_internal_thought(&content),
            "internal_thought",
            "internal_thoughts",
        ));
    }
    if node_type == "notification" {
        return Some((wrap_notification(&content), "notification", "notification"));
    }
    let kind = node
        .get("metadata")
        .and_then(Value::as_object)
        .and_then(|metadata| metadata.get("kind").or_else(|| metadata.get("type")))
        .and_then(Value::as_str)
        .unwrap_or("");
    if kind == "internal_thought" || kind == "internal_thoughts" {
        return Some((
            wrap_internal_thought(&content),
            "internal_thought",
            "internal_thoughts",
        ));
    }
    if kind == "notification" {
        return Some((wrap_notification(&content), "notification", "notification"));
    }
    None
}

fn wrap_internal_thought(content: &str) -> String {
    let stripped = content.trim();
    if contains_case_insensitive(stripped, "<internal_thought") {
        return stripped.to_string();
    }
    format!(
        "<internal_thoughts>\n{}\n</internal_thoughts>",
        escape_xml_text(stripped)
    )
}

fn wrap_notification(content: &str) -> String {
    let stripped = content.trim();
    if contains_case_insensitive(stripped, "<notification") {
        return stripped.to_string();
    }
    format!(
        "<notification>\n{}\n</notification>",
        escape_xml_text(stripped)
    )
}

fn contains_case_insensitive(haystack: &str, needle: &str) -> bool {
    haystack.to_lowercase().contains(&needle.to_lowercase())
}

fn escape_xml_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#x27;")
}

fn is_tool_call_placeholder_text(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.starts_with("[Tool Call:")
        && trimmed.ends_with(']')
        && trimmed.matches('[').count() == 1
        && trimmed.matches(']').count() == 1
}

fn metadata_from_node(node: &Value) -> Value {
    node.get("metadata")
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or_else(|| Value::Object(Map::new()))
}

fn collect_result_nodes(
    node: &Value,
    by_tool_call_id: &mut HashMap<String, Value>,
    by_parent_id: &mut HashMap<String, Value>,
) {
    if !node.is_object() {
        return;
    }
    if matches!(
        node_type(node).as_deref(),
        Some("tool_result" | "scaffold_result")
    ) {
        let tool_call_id = tool_call_id_from_node(node);
        if !tool_call_id.is_empty() {
            by_tool_call_id
                .entry(tool_call_id)
                .or_insert_with(|| node.clone());
        }
        if let Some(parent_id) = string_field(node, "parent_id") {
            by_parent_id
                .entry(parent_id)
                .or_insert_with(|| node.clone());
        }
    }
    for child in pact_child_nodes(node) {
        collect_result_nodes(child, by_tool_call_id, by_parent_id);
    }
}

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
    string_field(node, "nodeType").or_else(|| string_field(node, "type"))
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
