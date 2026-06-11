import type { ContextSnapshot } from "@/lib/types";
import {
  numberValue,
  objectValue,
  stringValue,
  truncateDebugText,
} from "../helpers";

export interface NormalizedPactStats {
  nodeCount: number;
  blobCount: number;
  originalBytes: number;
  normalizedBytes: number;
}

export function orderedPactChildrenForDisplay(children: unknown[]): unknown[] {
  const ordered: unknown[] = [];
  let messageRun: unknown[] = [];

  const flushMessageRun = () => {
    if (messageRun.length === 0) return;
    ordered.push(
      ...messageRun.sort((left, right) => {
        const leftRecord = objectValue(left);
        const rightRecord = objectValue(right);
        const leftDepth = leftRecord ? pactTurnDepth(leftRecord) : null;
        const rightDepth = rightRecord ? pactTurnDepth(rightRecord) : null;
        if (leftDepth == null || rightDepth == null) return 0;
        return rightDepth - leftDepth;
      }),
    );
    messageRun = [];
  };

  for (const child of children) {
    const record = objectValue(child);
    if (record && isPactMessageTurnNode(record)) {
      messageRun.push(child);
      continue;
    }
    flushMessageRun();
    ordered.push(child);
  }
  flushMessageRun();
  return ordered;
}

export function pactTurnDepth(turn: Record<string, unknown>): number | null {
  const rawDepth = turn.depth ?? turn.pactDepth ?? turn.pact_depth;
  if (typeof rawDepth === "number" && Number.isFinite(rawDepth))
    return rawDepth;
  if (typeof rawDepth === "string" && rawDepth.trim() !== "") {
    const parsed = Number(rawDepth);
    if (Number.isFinite(parsed)) return parsed;
  }
  const nodeType = stringValue(turn.componentType) ?? stringValue(turn.nodeType) ?? stringValue(turn.type);
  if (nodeType === "^ah") return 0;
  return null;
}

export function isPactMessageTurnNode(node: Record<string, unknown>): boolean {
  const nodeType = stringValue(node.componentType) ?? stringValue(node.nodeType) ?? stringValue(node.type);
  return (
    nodeType === "message_turn" ||
    nodeType === "^ah" ||
    nodeType === "MessageTurn"
  );
}

export function extractNormalizedPactStats(
  value: unknown,
): NormalizedPactStats | null {
  if (!value || typeof value !== "object") return null;
  const stats = (value as { stats?: unknown }).stats;
  if (!stats || typeof stats !== "object") return null;
  const record = stats as Record<string, unknown>;
  const nodeCount = numberValue(record.node_count);
  const blobCount = numberValue(record.blob_count);
  const originalBytes = numberValue(record.original_bytes);
  const normalizedBytes = numberValue(record.normalized_bytes);
  if (nodeCount == null || blobCount == null) {
    return null;
  }
  return {
    nodeCount,
    blobCount,
    originalBytes: originalBytes ?? 0,
    normalizedBytes: normalizedBytes ?? 0,
  };
}

export function formatPactDebugValue(
  debug: ContextSnapshot["context_debug"],
  maxChars: number,
): string {
  if (!debug) return "";
  if (typeof debug.pact_xml === "string" && debug.pact_xml.trim()) {
    return truncateDebugText(debug.pact_xml, maxChars);
  }
  if (debug.pact == null) return "";
  return truncateDebugText(renderPactXml(debug.pact), maxChars);
}

export function renderPactXml(value: unknown, root = true): string {
  if (!value || typeof value !== "object") return "";
  const lines: string[] = [];
  renderPactXmlNode(value as Record<string, unknown>, lines, 0, root);
  return lines.join("\n");
}

export function renderPactXmlNode(
  node: Record<string, unknown>,
  lines: string[],
  depth: number,
  root = false,
) {
  const indent = "  ".repeat(depth);
  const name = pactElementName(node, root);
  const attrs = pactAttributes(node);
  const children = orderedPactChildrenForDisplay(
    Array.isArray(node.children) ? node.children : [],
  );
  const content = typeof node.content === "string" ? node.content : "";
  const org = typeof node.org === "string" ? node.org : "";
  const truncatedChildren =
    typeof node.children_truncated === "number" ? node.children_truncated : 0;

  if (children.length === 0 && !content && !org && truncatedChildren === 0) {
    lines.push(`${indent}<${name}${attrs} />`);
    return;
  }

  lines.push(`${indent}<${name}${attrs}>`);
  if (org) {
    lines.push(`${indent}  <Org>${escapeXmlText(org)}</Org>`);
  }
  if (content) {
    for (const line of escapeXmlText(content).split("\n")) {
      lines.push(`${indent}  ${line}`);
    }
  }
  for (const child of children) {
    if (child && typeof child === "object") {
      renderPactXmlNode(child as Record<string, unknown>, lines, depth + 1);
    }
  }
  if (truncatedChildren > 0) {
    lines.push(
      `${indent}  <!-- ${truncatedChildren} children omitted from snapshot -->`,
    );
  }
  lines.push(`${indent}</${name}>`);
}

export function pactElementName(
  node: Record<string, unknown>,
  root: boolean,
): string {
  if (root) return "ContextRoot";
  const nodeType = stringValue(node.componentType) ?? stringValue(node.nodeType);
  if (nodeType) return pactNameFromType(nodeType);
  const scaffold = stringValue(node.scaffold);
  if (scaffold) {
    const base = pactNameFromType(scaffold);
    return base.endsWith("Scaffold") ? base : `${base}Scaffold`;
  }
  const type = stringValue(node.type);
  if (type) return pactNameFromType(type);
  return "Component";
}

export function pactNameFromType(raw: string): string {
  const normalized = raw.replace(/^\^/, "");
  const mapped: Record<string, string> = {
    root: "ContextRoot",
    pact_root: "ContextRoot",
    Context: "ContextRoot",
    sys: "SystemHeader",
    system_header: "SystemHeader",
    seq: "ConversationHistory",
    ah: "ActiveMessage",
    message_turn: "MessageTurn",
    MessageTurn: "MessageTurn",
    message_container: "MessageContainer",
    MessageContainer: "MessageContainer",
    text: "TextContext",
    text_content: "TextContext",
    TextContent: "TextContext",
    tool_call: "ToolCall",
    ToolCall: "ToolCall",
    tool_result: "ToolResult",
    ToolResult: "ToolResult",
    overseer: "Overseer",
    overseer_section: "Section",
    overseer_field: "Field",
  };
  if (mapped[normalized]) return mapped[normalized];
  return toPascalCase(normalized);
}

export function toPascalCase(value: string): string {
  const cleaned = value
    .replace(/Component$/, "")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim();
  if (!cleaned) return "Component";
  const compact = cleaned
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  const safe = compact.replace(/[^A-Za-z0-9_]/g, "");
  return /^[A-Za-z_]/.test(safe) ? safe : `Component${safe}`;
}

export function pactAttributes(node: Record<string, unknown>): string {
  const attrs = pactAttributeEntries(node).map(
    ([key, value]) => `${key}="${escapeXmlAttribute(value)}"`,
  );
  return attrs.length ? ` ${attrs.join(" ")}` : "";
}

export function pactAttributeEntries(
  node: Record<string, unknown>,
): Array<[string, string]> {
  const attrKeys = [
    "nodeType",
    "type",
    "id",
    "index",
    "parent_id",
    "coord",
    "offset",
    "relative_offset",
    "depth",
    "pact_depth",
    "message_sequence",
    "role",
    "configured",
    "enabled",
    "mounted",
    "provider",
    "model",
    "provider_string",
    "reasoning_effort",
    "root_id",
    "peer_id",
    "editable_prompt_path",
    "count",
    "kind",
    "event_id",
    "branch_id",
    "session_id",
    "run_id",
    "target_branch_id",
    "target_session_id",
    "target_run_id",
    "goal_id",
    "scaffold_id",
    "operation",
    "scaffold",
    "ttl",
    "cad",
    "cycle",
    "cycle_age",
    "message_cycle",
    "active",
    "priority",
    "key",
    "tags",
    "created_at_iso",
    "created_at_ns",
    "creation_index",
    "content_chars",
  ];
  return attrKeys
    .map((key) => {
      const value = xmlAttributeValue(node[key]);
      return value == null ? null : ([key, value] as [string, string]);
    })
    .filter((entry): entry is [string, string] => Boolean(entry));
}

export function xmlAttributeValue(value: unknown): string | null {
  if (value == null || value === "" || value === false) return null;
  let text: string;
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    text = value.map(String).join(",");
  } else if (typeof value === "object") {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  } else {
    text = String(value);
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

export function pactNameColor(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("system")) return "lens-explorer-token-system";
  if (lower.includes("scaffold") || lower.includes("notes"))
    return "lens-explorer-token-scaffold";
  if (lower.includes("tool")) return "lens-explorer-token-tool";
  if (lower.includes("message") || lower.includes("conversation")) {
    return "lens-explorer-token-message";
  }
  if (lower.includes("text") || lower.includes("content"))
    return "lens-explorer-token-text";
  return "lens-explorer-token-default";
}

export function summarizePactNode(
  node: Record<string, unknown>,
  childCount: number,
  content: string,
  org: string,
  truncatedChildren: number,
): string {
  const parts: string[] = [];
  const age = stringValue(node.cycle_age);
  const ttl = stringValue(node.ttl);
  const cad = stringValue(node.cad);
  const messageCycle = stringValue(node.message_cycle);
  if (age && age !== "0") {
    parts.push(`age ${age}`);
  }
  if (ttl) {
    parts.push(`ttl ${ttl}`);
  }
  if (cad) {
    parts.push(`cad ${cad}`);
  }
  if (messageCycle && messageCycle !== "0") {
    parts.push(`m${messageCycle}`);
  }
  if (childCount > 0) {
    parts.push(`${childCount} ${childCount === 1 ? "child" : "children"}`);
  }
  if (content) {
    parts.push(`${content.length} chars`);
  }
  if (org) {
    parts.push("org");
  }
  if (truncatedChildren > 0) {
    parts.push(`+${truncatedChildren} hidden`);
  }
  return parts.join(" · ");
}

export function pactCycleTone(cycleValue: unknown): {
  border: string;
  badge: string;
  label: string | null;
} {
  const parsed =
    typeof cycleValue === "number"
      ? cycleValue
      : typeof cycleValue === "string" && cycleValue.trim()
        ? Number(cycleValue)
        : NaN;
  if (!Number.isFinite(parsed)) {
    return {
      border: "lens-explorer-cycle-border-none",
      badge: "lens-explorer-cycle-badge-none",
      label: null,
    };
  }
  const cycle = Math.trunc(parsed);
  const tones = [
    {
      border: "lens-explorer-cycle-border-0",
      badge: "lens-explorer-cycle-badge-0",
    },
    {
      border: "lens-explorer-cycle-border-1",
      badge: "lens-explorer-cycle-badge-1",
    },
    {
      border: "lens-explorer-cycle-border-2",
      badge: "lens-explorer-cycle-badge-2",
    },
    {
      border: "lens-explorer-cycle-border-3",
      badge: "lens-explorer-cycle-badge-3",
    },
    {
      border: "lens-explorer-cycle-border-4",
      badge: "lens-explorer-cycle-badge-4",
    },
  ];
  return {
    ...tones[Math.abs(cycle) % tones.length],
    label: `c${cycle}`,
  };
}

export function pactNodeKey(
  node: Record<string, unknown>,
  index: number,
): string {
  return (
    stringValue(node.id) ??
    `${stringValue(node.type) ?? stringValue(node.componentType) ?? stringValue(node.nodeType) ?? "node"}-${index}`
  );
}

export function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
