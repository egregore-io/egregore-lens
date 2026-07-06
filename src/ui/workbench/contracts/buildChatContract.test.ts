import { describe, expect, it } from "vitest";
import { buildChatContractForSurface } from ".";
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
    ...(partial.sessionId !== undefined ? { sessionId: partial.sessionId } : {}),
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
});
