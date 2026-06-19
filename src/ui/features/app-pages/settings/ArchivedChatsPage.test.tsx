import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createMockChatPort } from "@/ports";
import { ArchivedTranscriptView } from "./ArchivedChatsPage";

describe("archived transcript renders via LensChatHistory", () => {
  it("renders a readonly mock port through ArchivedTranscriptView (the migrated component)", () => {
    const messages = [
      { id: "m1", role: "user" as const, content: "hello", timestamp: 1 },
      { id: "m2", role: "assistant" as const, content: "hi back", timestamp: 2 },
    ];
    const chat = createMockChatPort({
      sessionId: "arch-1",
      status: "readonly",
      ready: true,
      messages,
      // rows must be populated so chatRowsToRenderableTurns sees hasItems=true
      // and skips the EmptyState path (EmptyState calls useChatPort() via a hook)
      rows: messages.map((m) => ({ ...m, kind: "message" as const })),
    });
    const html = renderToStaticMarkup(<ArchivedTranscriptView chat={chat} />);
    expect(html).toContain("lens-copilot"); // LensChatHistory's output marker
  });
});
