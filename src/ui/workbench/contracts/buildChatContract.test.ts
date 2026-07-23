import { describe, expect, it } from "vitest";
import { buildChatContract, buildChatContractForSurface } from ".";
import type { SurfaceInstance } from "../protocol";

function chatSurface(partial: Partial<SurfaceInstance> = {}): SurfaceInstance {
  return {
    id: partial.id ?? "chat-surface",
    kind: "chat",
    title: partial.title ?? "Chat",
    closePolicy: partial.closePolicy ?? "close-leaf",
    regionAffinity: partial.regionAffinity ?? "main",
    ...(partial.chatBinding !== undefined
      ? { chatBinding: partial.chatBinding }
      : {}),
    ...(partial.sessionId !== undefined
      ? { sessionId: partial.sessionId }
      : {}),
  };
}

describe("chat contract builder", () => {
  it("builds a stable chat core for tiled chat surfaces", () => {
    const chat = buildChatContractForSurface(
      chatSurface({ id: "chat-main", sessionId: "session-1" }),
      "tile",
    );

    expect(chat.core.identity.chatId).toBe("chat-main");
    expect(chat.core.identity.scope).toBe("primary");
    expect(chat.core.identity.sessionId).toBe("session-1");
    expect(chat.core.transcript.messages).toEqual([]);
    expect(chat.core.composer.readonly).toBe(true);
    expect(chat.addOns.profile.available).toBe(false);
    expect(chat.addOns.custom).toEqual([]);
  });

  it("marks floating chat surfaces with a floating scope", () => {
    const chat = buildChatContractForSurface(chatSurface(), "floating");

    expect(chat.core.identity.scope).toBe("floating");
  });

  it("includes chatBinding in chat identity without inventing a session id", () => {
    const chat = buildChatContractForSurface(
      chatSurface({
        id: "surface-bound",
        regionAffinity: "right",
        chatBinding: {
          resolverId: "egregore.session",
          target: { sessionId: "s_side" },
        },
      }),
    );

    expect(chat.core.identity.chatBinding).toEqual({
      resolverId: "egregore.session",
      target: { sessionId: "s_side" },
    });
    expect(chat.core.identity.sessionId).toBeNull();
  });

  it("carries a chat-scoped model catalog without naming its provider source", async () => {
    const base = buildChatContractForSurface(
      chatSurface({ id: "session-models", sessionId: "session-1" }),
      "tile",
    );
    const listModelGroups = async () => [
      {
        provider: "runtime-catalog",
        available: true,
        models: [
          {
            id: "runtime-catalog:model-1",
            label: "Model 1",
            model: "model-1",
          },
        ],
      },
    ];

    const chat = buildChatContract({
      ...base,
      addOns: {
        ...base.addOns,
        profile: {
          available: true,
          activeModel: null,
          desiredModel: {
            provider: "runtime-catalog:model-1",
            reasoningEffort: "auto",
          },
          activeProfile: null,
          apiMode: "stream",
          listModelGroups,
          refreshProfiles: () => undefined,
          setApiMode: () => undefined,
          setModel: () => undefined,
          switchProfile: () => undefined,
        },
      },
    });

    expect(chat.addOns.profile.available).toBe(true);
    if (!chat.addOns.profile.available) throw new Error("profile unavailable");
    expect(chat.addOns.profile.listModelGroups).toBe(listModelGroups);
    expect(chat.addOns.profile.desiredModel).toEqual({
      provider: "runtime-catalog:model-1",
      reasoningEffort: "auto",
    });
    await expect(chat.addOns.profile.listModelGroups?.()).resolves.toEqual(
      await listModelGroups(),
    );
  });
});
