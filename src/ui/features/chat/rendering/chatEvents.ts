// What a chat row tells when it is neither words nor a step: a background task that
// ended, a report, a notice, a comment. Whoever owns a kind of row says what happened;
// how it is drawn is decided in one place, the same for all of them.
import type { ChatStreamRow } from "@/lib/types";

export type ChatEventKind =
  | "task" | "command" | "helper" | "message" | "comment" | "notice" | "reminder" | "watcher" | "routine"
  | "compaction" | "model" | "clear";

export type ChatEvent = {
  kind: ChatEventKind;
  /** What it is about, first in the line. */
  name: string;
  /** How it went. Nothing, when it simply went well. */
  says?: string;
  state?: "running" | "stopped" | "failed";
  tookMs?: number;
  /** Show received text literally with no actions. */
  plain?: boolean;
  /** Markdown that opens under the line. */
  text?: string;
  /** It is short and is what one reads: open from the start. */
  shown?: boolean;
  facts?: readonly (readonly [label: string, value: string])[];
  /** The row as it came. */
  source?: string;
  originalNote?: boolean;
  /** Where one goes from here. */
  goes?: { label: string; title?: string; run(): void };
  /** The session of a helper that can be looked into. */
  inspects?: string;
  /** It came by itself and began a turn, rather than in the middle of one. */
  starts?: boolean;
  /** It always has a line of its own, also in the middle of the work. */
  own?: boolean;
};

type Message = Extract<ChatStreamRow, { kind: "message" }>;
export type DescribeChatEvent = (row: Pick<Message, "content" | "metadata" | "timestamp">) => readonly ChatEvent[] | null;

/** Rows of Lens itself that stood in boxes of their own. */
export const BUILT_IN_EVENTS: Partial<Record<string, DescribeChatEvent>> = {
  worker_context_copy: ({ content }) => [{ kind: "notice", name: "What the helper was given", text: content }],
  peer_ingress: ({ content }) => [{ kind: "message", name: "Message to the one who watches", text: content }],
  unknown_xml: ({ content, metadata }) => [{
    kind: "notice", name: typeof metadata?.noteLabel === "string" ? metadata.noteLabel : "Program note",
    text: content, originalNote: true,
    source: typeof metadata?.sourceText === "string" ? metadata.sourceText : undefined,
  }],
  tool_request: ({ content }) => [{ kind: "notice", name: "A request to a tool", text: content }],
  tool_response: ({ content }) => [{ kind: "notice", name: "An answer from a tool", text: content }],
  tool_summary: ({ content }) => [{ kind: "notice", name: "What the tools did", text: content }],
};

type Auxiliary = Extract<ChatStreamRow, { kind: "auxiliary" }>;

export function describeAuxiliary(item: Auxiliary): readonly ChatEvent[] {
  const result = item.result ?? {};
  const session = [item.branchSessionId, result.auxiliary_session_id, result.auxiliary_branch_id, result.branch_session_id]
    .find((id): id is string => typeof id === "string" && Boolean(id.trim()));
  return [{
    kind: "helper", name: item.name, inspects: session,
    ...(item.status === "running" || item.status === "error" ? { state: item.status === "error" ? "failed" as const : "running" as const } : {}),
    says: item.status === "skipped" ? "skipped" : item.detail ?? undefined,
    text: [item.summary, item.reason, item.error].filter(Boolean).join("\n\n"),
  }];
}
