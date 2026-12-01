import { stripNexusAttachmentBlock } from "@/ui/features/chat/attachments/NexusAttachmentBlock";
import { parseQuotedMessage } from "@/ui/features/chat/quotes/chatQuotes";

const EVIDENCE_PREFIX = /^Saved evidence\s*·[^\n]*\n(\{[\s\S]*)$/;
const HOOK_PROTOCOL = "nexus.agent-hook/v1";
const TRUNCATED_HOOK_PREFIX = /^\{[\s\S]*"protocol"\s*:\s*"nexus\.agent-hook\/v1"/;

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

function decodeHookEnvelope(obj: Record<string, unknown>): { handled: true; text: string | null } | { handled: false } {
  if (obj.protocol !== HOOK_PROTOCOL) return { handled: false };
  const doc = obj.document;
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { handled: true, text: null };
  }
  const kind = typeof (doc as Record<string, unknown>).kind === "string"
    ? String((doc as Record<string, unknown>).kind)
    : "";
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
 * Decodes raw `nexus.agent-hook/v1` envelopes and `Saved evidence · ...` wrappers
 * so peek cards never dump protocol JSON as plain text.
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
      // Any structured gateway evidence wrapper is recording telemetry, not chat prose.
      return null;
    }
    // Truncated evidence wrapper JSON: suppress raw telemetry rather than dumping JSON.
    if (evidenceMatch[1].trimStart().startsWith("{")) return null;
  }

  // 2. Bare JSON nexus.agent-hook/v1 envelope (complete or upstream-truncated)
  const direct = parseJsonObject(trimmed);
  if (direct) {
    const hook = decodeHookEnvelope(direct);
    if (hook.handled) return hook.text;
  } else if (TRUNCATED_HOOK_PREFIX.test(trimmed)) {
    return null;
  }

  return raw;
}

/**
 * Compact plain-text preview for collapsed peek buttons where interactive
 * nested buttons/chips are disallowed by HTML accessibility rules.
 */
export function peekPreviewSnippet(raw: string, maxChars = 240): string {
  const decoded = decodePeekMessageText(raw);
  if (!decoded) return "";
  const stripped = stripNexusAttachmentBlock(decoded);
  const { quotes, body } = parseQuotedMessage(stripped);
  const source = body.trim() || quotes.map((q) => q.text).join(" ").trim() || stripped.trim();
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
