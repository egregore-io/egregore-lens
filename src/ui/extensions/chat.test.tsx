import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildChatContract,
  createUnavailableChatAddOns,
} from "@/ui/workbench/contracts";
import { ExtensionAssistantComposer } from "./chat";

describe("ExtensionAssistantComposer", () => {
  it("can render from a ChatContract core with explicit unavailable add-ons", () => {
    const chat = buildChatContract({
      core: {
        identity: {
          chatId: "assistant-chat",
          scope: "extension-assistant",
          sessionId: "session-123456789",
          surfaceId: "surface-assistant",
        },
        transcript: {
          hydrationStatus: "idle",
          messages: [
            {
              id: "m1",
              role: "user",
              content: "Capture this",
              timestamp: 1,
            },
          ],
          projectionMode: "current_surface",
          rows: [],
          snapshot: null,
          toolCalls: [],
          viewport: null,
        },
        composer: {
          mode: "stream",
          placeholder: "Ask through contract",
          readonly: false,
          submit() {},
        },
        lifecycle: {
          activeSessionMeta: null,
          bootError: null,
          inFlight: false,
          ready: true,
          status: "ready",
        },
      },
      addOns: createUnavailableChatAddOns("assistant add-on unavailable"),
    });

    const markup = renderToStaticMarkup(
      <ExtensionAssistantComposer chat={chat} />,
    );

    expect(chat.addOns.profile.available).toBe(false);
    expect(chat.core.identity.scope).toBe("extension-assistant");
    expect(markup).toContain('placeholder="Ask through contract"');
    expect(markup).toContain("lens-ext-composer-textarea");
  });
});
