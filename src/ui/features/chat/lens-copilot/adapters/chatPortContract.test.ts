import { describe, expect, it } from "vitest";
import type { ChatPort } from "@/ports";
import { chatPortToContract } from "./chatPortContract";

function port(overrides: Partial<ChatPort> = {}): ChatPort {
  const base = {
    activeModel: null,
    activeProfile: null,
    activeSessionMeta: { id: "s1", title: "Session", provider: "openai", scaffolds: [], created_at: 0, updated_at: 0, is_current: true },
    apiMode: "stream",
    bootError: null,
    chatHydrationStatus: "idle",
    chatProjectionMode: "current_surface",
    chatViewport: null,
    inFlight: false,
    messages: [],
    overseerStatus: null,
    pagination: null,
    pendingMessages: [],
    ready: true,
    rows: [],
    sessionId: "s1",
    snapshot: null,
    status: "ready",
    toolCalls: [],
    branchFromMessage: async () => {},
    continueSession: async () => {},
    editMessage: async () => {},
    invokeScaffold: async () => null,
    listRewindSnapshots: async () => [],
    newChat: async () => {},
    rememberViewport: () => {},
    removeQueuedMessage: () => {},
    rewindTo: async () => {},
    selectSession: async () => {},
    sendMessage: async () => {},
    steerMessage: async () => {},
    sendQueuedMessages: async () => {},
    setApiMode: async () => {},
    setChatProjectionMode: () => {},
    setModel: async () => {},
    stop: async () => {},
    switchProfile: async () => {},
    refreshContext: async () => null,
    refreshProfiles: async () => {},
  } satisfies ChatPort;
  return { ...base, ...overrides } as ChatPort;
}

describe("chatPortToContract", () => {
  it("forwards runtime-owned durable pagination", async () => {
    let loads = 0;
    const contract = chatPortToContract(
      port({
        pagination: {
          hasBefore: true,
          loadingBefore: false,
          loadBefore: () => {
            loads += 1;
          },
        },
      }),
      { chatId: "surface-1", scope: "primary" },
    );

    expect(contract.core.transcript.pagination?.hasBefore).toBe(true);
    await contract.core.transcript.pagination?.loadBefore();
    expect(loads).toBe(1);
  });

  it("preserves explicit session, rows, tools, lifecycle, and submit", async () => {
    const sent: unknown[] = [];
    const contract = chatPortToContract(port({
      rows: [{ id: "m1", kind: "message", role: "user", content: "hi", timestamp: 1 }],
      toolCalls: [{ id: "tc1", kind: "tool_call", name: "shell", params: {}, status: "running", timestamp: 2 }],
      sendMessage: async (input) => {
        sent.push(input);
      },
    }), {
      chatId: "surface-1",
      scope: "primary",
      surfaceId: "surface-1",
    });

    expect(contract.core.identity.sessionId).toBe("s1");
    expect(contract.core.transcript.rows).toHaveLength(1);
    expect(contract.addOns.tools.available).toBe(true);
    if (contract.addOns.tools.available) {
      expect(contract.addOns.tools.toolCalls[0]?.id).toBe("tc1");
    }

    await contract.core.composer.submit({ text: "hello", mode: "stream" });
    expect(sent).toEqual([{ text: "hello", mode: "stream" }]);
  });

  it("carries chatBinding in contract identity when provided", () => {
    const contract = chatPortToContract(port(), {
      chatId: "surface-bound",
      scope: "primary",
      surfaceId: "surface-bound",
      chatBinding: {
        resolverId: "egregore.session",
        target: { sessionId: "s_side" },
      },
    });

    expect(contract.core.identity.chatBinding).toEqual({
      resolverId: "egregore.session",
      target: { sessionId: "s_side" },
    });
  });

  it("declares native core chat image attachments available", () => {
    const contract = chatPortToContract(port(), {
      chatId: "surface-1",
      scope: "primary",
      surfaceId: "surface-1",
    });

    expect(contract.addOns.attachments).toMatchObject({
      available: true,
      kinds: ["image", "file"],
    });
  });

  it("projects the native steer capability into the shared composer", async () => {
    const steered: unknown[] = [];
    const contract = chatPortToContract(
      port({
        steerMessage: async (input) => {
          steered.push(input);
        },
      }),
      {
        chatId: "surface-1",
        scope: "primary",
        surfaceId: "surface-1",
      },
    );

    await contract.core.composer.steer?.({ text: "change direction" });
    expect(steered).toEqual([{ text: "change direction" }]);
  });
});
