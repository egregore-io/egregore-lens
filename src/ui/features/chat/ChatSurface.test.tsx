import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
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

    expect(html).toContain("lens-chat-shell-empty-wordmark-shell");
    expect(html).toContain('aria-label="Egregore"');
    expect(html).toContain('role="img"');
    expect(html).not.toContain('src="/egregore-wordmark-white.png"');
    expect(html).not.toContain("Start a new conversation");
  });

  it("defines a slow one-shot left-to-right shimmer for the empty draft wordmark", () => {
    const css = readFileSync(
      new URL("./chat-shell.css", import.meta.url),
      "utf8",
    );

    expect(css).toContain(".lens-chat-shell-empty-wordmark-shell::after");
    expect(css).toContain("@keyframes lens-wordmark-shimmer-ltr");
    expect(css).toContain("translateX(-140%)");
    expect(css).toContain("translateX(140%)");
    expect(css).toContain("lens-wordmark-shimmer-ltr 5.6s");
    expect(css).toContain("0.35s 1 both");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
  });

  it("does not render the decorative sigil once a chat session exists", () => {
    chatPortState.sessionId = "session-1";

    const html = renderToStaticMarkup(<ChatSurface />);

    expect(html).not.toContain("lens-chat-shell-watermark");
    expect(html).toContain("lens-chat-shell-history");
  });
});
