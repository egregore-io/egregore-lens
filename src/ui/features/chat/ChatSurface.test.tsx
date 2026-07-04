import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const chatPortState = vi.hoisted(() => ({
  activeSessionMeta: null as {
    id: string;
    title: string;
    provider: string;
    scaffolds: string[];
    created_at: number;
    updated_at: number;
    total_input_tokens?: number | null;
    total_output_tokens?: number | null;
    total_tokens?: number | null;
    is_current: boolean;
  } | null,
  sessionId: null as string | null,
  snapshot: null as { usage?: { loaded?: number | null; total?: number | null } } | null,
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
    activeSessionMeta: chatPortState.activeSessionMeta,
    auxLaneState: {},
    bootError: null,
    chatHydrationStatus: "idle",
    inFlight: false,
    overseerStatus: null,
    readonlyBranchView: null,
    ready: true,
    selectSession: vi.fn(),
    sessionId: chatPortState.sessionId,
    snapshot: chatPortState.snapshot,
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
  chatPortToContract: (chat: {
    activeModel: unknown;
    activeProfile: unknown;
    activeSessionMeta: typeof chatPortState.activeSessionMeta;
    auxLaneState: Record<string, unknown>;
    bootError: string | null;
    chatHydrationStatus: string;
    inFlight: boolean;
    overseerStatus: unknown;
    ready: boolean;
    sessionId: string | null;
    snapshot: typeof chatPortState.snapshot;
  }) => ({
    core: {
      identity: {
        chatId: "chat",
        scope: "primary",
        sessionId: chat.sessionId,
      },
      transcript: {
        hydrationStatus: chat.chatHydrationStatus,
        messages: [],
        projectionMode: "current_surface",
        rememberViewport: vi.fn(),
        rows: [],
        snapshot: chat.snapshot,
        toolCalls: [],
        viewport: null,
      },
      composer: {
        mode: "stream",
        readonly: false,
        submit: vi.fn(),
      },
      lifecycle: {
        activeSessionMeta: chat.activeSessionMeta,
        bootError: chat.bootError,
        inFlight: chat.inFlight,
        ready: chat.ready,
        status: chat.ready ? "ready" : "booting",
      },
    },
    addOns: {
      attachments: { available: false },
      auxiliaries: {
        available: true,
        auxLaneState: chat.auxLaneState,
        overseerStatus: chat.overseerStatus,
        readonlyBranchView: null,
      },
      context: {
        available: true,
        refreshContext: vi.fn(),
        snapshot: chat.snapshot,
      },
      controlRequests: { available: false },
      custom: [],
      history: { available: false },
      profile: {
        available: true,
        activeModel: chat.activeModel,
        activeProfile: chat.activeProfile,
        apiMode: "stream",
        refreshProfiles: vi.fn(),
        setApiMode: vi.fn(),
        setModel: vi.fn(),
        switchProfile: vi.fn(),
      },
      queue: { available: false },
      reasoning: { available: false },
      scaffolds: { available: false },
      tools: { available: false },
      voice: { available: false },
    },
  }),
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
    chatPortState.activeSessionMeta = null;
    chatPortState.sessionId = null;
    chatPortState.snapshot = null;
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

  it("falls back to lifetime tokens when the current context estimate is not loaded yet", () => {
    chatPortState.sessionId = "session-1";
    chatPortState.activeSessionMeta = {
      id: "session-1",
      title: "Token session",
      provider: "opencode:claude-haiku-4-5",
      scaffolds: [],
      created_at: 0,
      updated_at: 0,
      total_input_tokens: 1200,
      total_output_tokens: 300,
      total_tokens: 1500,
      is_current: true,
    };

    const html = renderToStaticMarkup(<ChatSurface />);

    expect(html).toContain("tokens 1.50k");
    expect(html).toContain(
      "Current context: not loaded; showing lifetime session total (1,500 tokens)",
    );
    expect(html).not.toContain("tokens —");
  });

  it("routes the standard footer through the footer contract instead of arbitrary slots", () => {
    const panelSource = readFileSync(
      new URL("./ChatPanel.tsx", import.meta.url),
      "utf8",
    );
    const surfaceSource = readFileSync(
      new URL("./ChatSurface.tsx", import.meta.url),
      "utf8",
    );
    const footerSource = readFileSync(
      new URL("./FooterStatusBar.tsx", import.meta.url),
      "utf8",
    );

    expect(panelSource).not.toContain("belowComposer");
    expect(panelSource).not.toContain("statusDock");
    expect(surfaceSource).not.toContain("BottomStatusBar");
    expect(panelSource).not.toContain("useChatPort");
    expect(footerSource).not.toContain("useChatPort");
  });
});
