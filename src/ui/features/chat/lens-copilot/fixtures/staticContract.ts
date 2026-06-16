import type { ChatContract } from "@/ui/workbench/contracts";
import { buildChatContract, createUnavailableChatAddOns } from "@/ui/workbench/contracts";

export function createStaticLensCopilotContract(
  overrides: Partial<ChatContract["core"]> = {},
): ChatContract {
  const addOns = createUnavailableChatAddOns("static fixture");
  return buildChatContract({
    core: {
      identity: {
        chatId: "fixture-chat",
        scope: "primary",
        sessionId: "fixture-session",
        surfaceId: "fixture-surface",
      },
      transcript: {
        hydrationStatus: "idle",
        projectionMode: "current_surface",
        viewport: null,
        messages: [
          { id: "u1", role: "user", content: "hello", timestamp: 1 },
          { id: "a1", role: "assistant", content: "hi from Lens", timestamp: 2 },
        ],
        rows: [
          { id: "u1", kind: "message", role: "user", content: "hello", timestamp: 1 },
          { id: "a1", kind: "message", role: "assistant", content: "hi from Lens", timestamp: 2 },
        ],
        toolCalls: [],
        snapshot: null,
      },
      composer: {
        mode: "stream",
        readonly: false,
        submit() {},
        stop() {},
      },
      lifecycle: {
        status: "ready",
        ready: true,
        inFlight: false,
        bootError: null,
        activeSessionMeta: null,
      },
      ...overrides,
    },
    addOns,
  });
}
