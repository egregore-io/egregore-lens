import {
  parseNexusAttachmentRefs,
  stripNexusAttachmentBlock,
} from "@/ui/features/chat/attachments/NexusAttachmentBlock";
import { messageOwnText, parseMessageSegments } from "@/ui/features/chat/quotes/chatQuotes";

const EVIDENCE_PREFIX = /^Saved evidence\s*·\s*[a-z0-9_.-]+\s*·[^\n]+\n(\{[\s\S]*)$/;
const HOOK_PROTOCOL = "nexus.agent-hook/v1";

function parseJsonObject(candidate: string): Record<string, unknown> | null {
  const trimmed = candidate.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Inspects a candidate that starts with `{` and failed complete JSON.parse.
 * Returns true ONLY when:
 * 1. The root `{` is genuinely unclosed (truncated before a matching `}` —
 *    never a complete JSON object followed by explanatory prose), AND
 * 2. A top-level property `"protocol"` (at root brace depth 1, never nested)
 *    has the exact string value `"nexus.agent-hook/v1"`.
 */
function scanTruncatedRootJson(candidate: string): {
  truncatedObject: boolean;
  hasTopLevelHookProtocol: boolean;
} {
  const trimmed = candidate.trim();
  if (!trimmed.startsWith("{")) {
    return { truncatedObject: false, hasTopLevelHookProtocol: false };
  }

  let i = 0;
  let depth = 0;
  let sawTopLevelKey = false;
  let sawTopLevelProtocol = false;
  let expectingKey = false;
  let lastTopLevelKey: string | null = null;
  let expectingTopLevelValue = false;

  const readJsonString = (start: number): { value: string; next: number } | null => {
    let idx = start + 1;
    let out = "";
    while (idx < trimmed.length) {
      const ch = trimmed[idx]!;
      if (ch === "\\") {
        if (idx + 1 >= trimmed.length) return null;
        const esc = trimmed[idx + 1]!;
        if (esc === "u") {
          const hex = trimmed.slice(idx + 2, idx + 6);
          if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          out += String.fromCharCode(Number.parseInt(hex, 16));
          idx += 6;
          continue;
        }
        out +=
          esc === "n"
            ? "\n"
            : esc === "r"
              ? "\r"
              : esc === "t"
                ? "\t"
                : esc;
        idx += 2;
        continue;
      }
      if (ch === '"') {
        return { value: out, next: idx + 1 };
      }
      out += ch;
      idx += 1;
    }
    return null;
  };

  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === '"') {
      const str = readJsonString(i);
      if (!str) break;
      if (depth === 1) {
        if (expectingKey) {
          lastTopLevelKey = str.value;
          sawTopLevelKey = true;
          expectingKey = false;
        } else if (expectingTopLevelValue) {
          if (lastTopLevelKey === "protocol" && str.value === HOOK_PROTOCOL) {
            sawTopLevelProtocol = true;
          }
          expectingTopLevelValue = false;
          lastTopLevelKey = null;
        }
      }
      i = str.next;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      if (depth === 1) {
        expectingKey = true;
        expectingTopLevelValue = false;
        lastTopLevelKey = null;
      } else if (depth === 2 && expectingTopLevelValue) {
        expectingTopLevelValue = false;
        lastTopLevelKey = null;
      }
      i += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        // Root object closed before end (or complete object that failed JSON.parse):
        // either JSON + trailing prose or non-truncated syntax — NOT a truncated envelope.
        return { truncatedObject: false, hasTopLevelHookProtocol: false };
      }
      i += 1;
      continue;
    }
    if (ch === "[") {
      depth += 1;
      if (depth === 2 && expectingTopLevelValue) {
        expectingTopLevelValue = false;
        lastTopLevelKey = null;
      }
      i += 1;
      continue;
    }
    if (ch === "]") {
      depth -= 1;
      if (depth <= 0) {
        return { truncatedObject: false, hasTopLevelHookProtocol: false };
      }
      i += 1;
      continue;
    }
    if (depth === 1) {
      if (ch === ":") {
        if (lastTopLevelKey !== null) expectingTopLevelValue = true;
      } else if (ch === ",") {
        expectingKey = true;
        expectingTopLevelValue = false;
        lastTopLevelKey = null;
      } else if (expectingTopLevelValue) {
        expectingTopLevelValue = false;
        lastTopLevelKey = null;
      }
    }
    i += 1;
  }

  return {
    truncatedObject: depth > 0 && sawTopLevelKey,
    hasTopLevelHookProtocol: depth > 0 && sawTopLevelProtocol,
  };
}

function isTruncatedTopLevelHookEnvelope(candidate: string): boolean {
  return scanTruncatedRootJson(candidate).hasTopLevelHookProtocol;
}

function decodeHookEnvelope(
  obj: Record<string, unknown>,
): { handled: true; text: string | null } | { handled: false } {
  if (obj.protocol !== HOOK_PROTOCOL) return { handled: false };
  const doc = obj.document;
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { handled: false };
  }
  const kind = (doc as Record<string, unknown>).kind;
  if (typeof kind !== "string" || !kind.trim()) {
    return { handled: false };
  }
  const data = (doc as Record<string, unknown>).data;
  if (
    (kind === "text" || kind === "user_input") &&
    data &&
    typeof data === "object" &&
    !Array.isArray(data)
  ) {
    const text = (data as Record<string, unknown>).text;
    if (typeof text === "string" && text.trim()) {
      return { handled: true, text };
    }
  }
  return { handled: true, text: null };
}

/**
 * Decodes positively identified `nexus.agent-hook/v1` envelopes and
 * `Saved evidence · ...` wrappers so peek cards never dump protocol JSON as
 * plain text, while preserving ordinary messages containing JSON examples or
 * JSON followed by prose.
 *
 * Returns:
 * - `string`: human-readable message text to render
 * - `null`: non-conversational protocol/evidence payload that must be suppressed
 */
export function decodePeekMessageText(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 1. "Saved evidence · <kind> · <label>\n{...}" wrapper from gateway_recording.py
  const evidenceMatch = EVIDENCE_PREFIX.exec(trimmed);
  if (evidenceMatch?.[1]) {
    const parsed = parseJsonObject(evidenceMatch[1]);
    if (parsed) {
      const hook = decodeHookEnvelope(parsed);
      if (hook.handled) return hook.text;
      // Complete structured gateway evidence wrapper is recording telemetry, not chat prose.
      return null;
    }
    // Only suppress unparseable evidence JSON when genuinely truncated (no closing brace + prose).
    if (scanTruncatedRootJson(evidenceMatch[1]).truncatedObject) return null;
  }

  // 2. Bare JSON nexus.agent-hook/v1 envelope (complete or genuinely truncated at top level)
  const direct = parseJsonObject(trimmed);
  if (direct) {
    const hook = decodeHookEnvelope(direct);
    if (hook.handled) return hook.text;
  } else if (isTruncatedTopLevelHookEnvelope(trimmed)) {
    return null;
  }

  return raw;
}

/**
 * Compact plain-text preview for collapsed peek buttons where interactive
 * nested buttons/chips are disallowed by HTML accessibility rules.
 */
export function peekPreviewSnippet(
  raw: string,
  maxChars = 240,
  options?: { alreadyDecoded?: boolean },
): string {
  const decoded = options?.alreadyDecoded ? raw : decodePeekMessageText(raw);
  if (!decoded) return "";
  const attachments = parseNexusAttachmentRefs(decoded);
  const stripped = stripNexusAttachmentBlock(decoded);
  const body = messageOwnText(stripped);
  const quotes = parseMessageSegments(stripped).flatMap((segment) => (segment.kind === "quote" ? [segment.quote] : []));
  const source = body.trim() || quotes.map((q) => q.text).join(" ").trim() || stripped.trim();
  if (!source && attachments.length > 0) {
    const label =
      attachments.length === 1
        ? `Attachment: ${attachments[0]!.label}`
        : `${attachments.length} attachments`;
    return label.length <= maxChars ? label : `${label.slice(0, maxChars - 1).trimEnd()}…`;
  }
  const compact = source
    .replace(/```[\s\S]*?```/g, (block) => {
      const inner = block.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "").trim();
      return inner || "[code]";
    })
    .replace(/^\s*>\s?/gm, "")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1).trimEnd()}…`;
}

export function peekMarkdownMode(streaming: boolean): "static" | "streaming" {
  return streaming ? "streaming" : "static";
}
