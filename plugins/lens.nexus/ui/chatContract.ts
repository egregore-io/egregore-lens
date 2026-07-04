// nexus conversation → ChatContract: the SINGLE-RENDERER mapping. The
// conversation surface renders through LensChatHistory (the real Lens chat
// plane) — no custom presenter exists in this plugin.
//
// This adapter is also the working prototype of the P1-8 `ctx.chatPlane`
// member shape: a plugin hands the kernel a transcript + a submit handler
// and the kernel renders it with the house chat surface.
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
} from "@/ui/workbench/contracts";
import type { ChatInput } from "@/ports/chat/ChatPort";
import type { ChatMessage, ChatStreamRow } from "@/lib/types";
import type { ConversationMode } from "./runtime";
import { NEXUS_CHANNEL_MESSAGE_KIND } from "./channelMessage";
import { NEXUS_CHANNEL_INTRO_KIND } from "./channelIntro";

export type NexusConversationRow = {
  key: string;
  author: string;
  authorKind: string;
  sessionId: string | null;
  mine: boolean;
  when: number;
  body: string;
};

/** liv's blessed shape (chat-plane ruling): metadata.author = WHO;
 * role stays layout-only. SESSION rows keep the 1:1 bubbles. */
export function toChatMessage(row: NexusConversationRow): ChatMessage {
  return {
    id: row.key,
    role: row.mine ? "user" : "assistant",
    content: row.body,
    timestamp: row.when,
    metadata: {
      author: {
        id: row.sessionId ?? row.author,
        name: row.author,
        kind: row.authorKind === "human" ? "human" : "agent",
        // The RAW harness (claude/codex/opencode/egregore/human/other) —
        // authorKind verbatim. The avatar renders the harness mark from this;
        // `kind` above stays the core two-value taxonomy.
        harness: row.authorKind,
        sessionChip: row.mine
          ? "operator"
          : [
              row.authorKind !== "human" ? row.authorKind : null,
              row.sessionId ? row.sessionId.slice(0, 10) : null,
            ]
              .filter(Boolean)
              .join(" · "),
      },
      source: "nexus",
    },
  };
}

export function buildNexusChatContract(options: {
  mode: ConversationMode;
  target: string;
  operatorName: string;
  rows: readonly NexusConversationRow[];
  inFlight: boolean;
  onSubmit: (text: string) => Promise<void>;
}): ChatContract {
  const messages = options.rows.map(toChatMessage);
  const rows: ChatStreamRow[] = messages.map((message) => ({
    ...message,
    kind: "message" as const,
    ...(options.mode === "thread"
      ? { renderKind: NEXUS_CHANNEL_MESSAGE_KIND }
      : {}),
  }));
  // Thread transcripts open with the channel intro hero (#39) — a plugin
  // render kind, sorted strictly before the earliest real message.
  if (options.mode === "thread") {
    const firstWhen = options.rows[0]?.when ?? 1;
    rows.unshift({
      id: `nexus-intro:${options.target}`,
      role: "assistant",
      content: "",
      timestamp: firstWhen - 1,
      kind: "message" as const,
      renderKind: NEXUS_CHANNEL_INTRO_KIND,
      metadata: { channel: options.target, source: "nexus" },
    });
  }
  return buildChatContract({
    core: {
      identity: {
        chatId: `nexus:${options.mode}:${options.target}`,
        scope: "primary",
        presentation: options.mode === "thread" ? "thread" : "conversation",
        sessionId: `nexus:${options.target}`,
        surfaceId: `nexus-conversation:${options.target}`,
      },
      transcript: {
        hydrationStatus: "idle",
        projectionMode: "current_surface",
        viewport: null,
        messages,
        rows,
        toolCalls: [],
        snapshot: null,
      },
      composer: {
        mode: "stream",
        readonly: false,
        placeholder:
          options.mode === "session"
            ? `Prompt session — injects a turn into ${options.target}'s session…`
            : `Message # ${options.target}…`,
        submit: async (input: ChatInput) => {
          const text = input.text.trim();
          if (input.attachments?.length) {
            throw new Error(
              "Nexus conversations do not support attachments yet.",
            );
          }
          if (text) await options.onSubmit(text);
        },
        stop() {},
      },
      lifecycle: {
        status: "ready",
        ready: true,
        inFlight: options.inFlight,
        bootError: null,
        activeSessionMeta: null,
      },
    },
    addOns: {
      ...createUnavailableChatAddOns(
        "nexus conversations carry no session add-ons",
      ),
      // Thread mode only: the posting-identity chip in the house composer
      // (liv's addOns.custom ruling). SESSION lanes are regular chats —
      // no nexus chrome, no identity chip (Owner's ruling).
      custom:
        options.mode === "thread"
          ? [
              {
                id: "nexus-identity",
                label: `posting as ${options.operatorName}`,
                capability: { available: true },
              },
            ]
          : [],
    },
  });
}
