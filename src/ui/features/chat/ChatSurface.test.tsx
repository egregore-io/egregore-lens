import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const chatPortState = vi.hoisted(() => ({
  sessionId: null as string | null,
}));

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({
    activeModel: { provider: "egregore" },
    activeProfile: {
      bundle: {
        agent_settings: {},
        name: "Default",
        scaffolds: [],
      },
    },
    activeSessionMeta: null,
    auxLaneState: {},
    bootError: null,
    chatHydrationStatus: "idle",
    inFlight: false,
    overseerStatus: null,
    readonlyBranchView: null,
    ready: true,
    selectSession: vi.fn(),
    sessionId: chatPortState.sessionId,
    snapshot: null,
  }),
}));

vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
  useNavigation: () => ({
    reconcile: vi.fn(),
    to: vi.fn(),
  }),
}));

vi.mock("@/stores/session/sessions/runtime/turnStallStore", () => ({
  useTurnStalled: () => false,
}));

vi.mock("./composer/Composer", () => ({
  Composer: () => <div data-testid="mock-composer" />,
}));

vi.mock("./lens-copilot", () => ({
  LensChatHistory: ({ className }: { className?: string }) => (
    <section className={className} data-testid="mock-history" />
  ),
  chatPortToContract: () => ({ chatId: "chat" }),
}));

vi.mock("./conciergeWikiLinks", () => ({
  useConciergeWikiMarkdown: () => ({
    assistantMarkdownComponents: undefined,
    assistantMarkdownTransform: undefined,
  }),
}));

import { ChatSurface } from "./ChatSurface";

describe("ChatSurface", () => {
  beforeEach(() => {
    chatPortState.sessionId = null;
  });

  it("renders a decorative sigil watermark behind the chat pane", () => {
    const html = renderToStaticMarkup(<ChatSurface />);

    expect(html).toContain("lens-chat-shell-watermark");
    expect(html).not.toContain("data-chat-watermark-controls");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("lens-chat-shell-history");
  });

  it("uses the Egregore wordmark as the empty draft title", () => {
    const html = renderToStaticMarkup(<ChatSurface />);

    expect(html).toContain('src="/egregore-wordmark-white.png"');
    expect(html).toContain('alt="Egregore"');
    expect(html).not.toContain("Start a new conversation");
  });

  it("does not render the decorative sigil once a chat session exists", () => {
    chatPortState.sessionId = "session-1";

    const html = renderToStaticMarkup(<ChatSurface />);

    expect(html).not.toContain("lens-chat-shell-watermark");
    expect(html).toContain("lens-chat-shell-history");
  });
});
