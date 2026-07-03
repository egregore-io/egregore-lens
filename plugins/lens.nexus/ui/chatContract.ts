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
 * role stays layout-only. THREAD rows render as `channel_message` — the
 * Slack-style single-flow kind (Owner's direction: channels flow in one
 * thread, no user/assistant sides). SESSION rows keep the 1:1 bubbles. */
export function toChatMessage(row: NexusConversationRow): ChatMessage {
  return {
    id: row.key,
    role: row.mine ? "user" : "assistant",
    content: row.body,
    timestamp: row.when,
    // renderKind is DERIVED by the kernel from identity.presentation —
    // plugins declare the mode once (liv's field), never hand-tag rows.
    metadata: {
      author: {
        id: row.sessionId ?? row.author,
        name: row.author,
        kind: row.authorKind === "human" ? "human" : "agent",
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
  }));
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
        submit: (input: ChatInput) => {
          const text = input.text.trim();
          if (text) void options.onSubmit(text);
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
