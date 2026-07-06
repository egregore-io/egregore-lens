// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  selectSession: vi.fn(),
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
    apiMode: "stream",
    bootError: null,
    chatHydrationStatus: "idle",
    chatProjectionMode: "current_surface",
    chatViewport: null,
    inFlight: false,
    messages: [],
    overseerStatus: null,
    pendingMessages: [],
    readonlyBranchView: null,
    ready: true,
    rows: [],
    selectSession: chatPortState.selectSession,
    sessionId: chatPortState.sessionId,
    snapshot: chatPortState.snapshot,
    status: "ready",
    toolCalls: [],
    branchFromMessage: vi.fn(),
    continueSession: vi.fn(),
    editMessage: vi.fn(),
    invokeScaffold: vi.fn(),
    listRewindSnapshots: vi.fn(),
    newChat: vi.fn(),
    refreshContext: vi.fn(),
    refreshProfiles: vi.fn(),
    rememberViewport: vi.fn(),
    removeQueuedMessage: vi.fn(),
    rewindTo: vi.fn(),
    sendMessage: vi.fn(),
    sendQueuedMessages: vi.fn(),
    setApiMode: vi.fn(),
    setModel: vi.fn(),
    stop: vi.fn(),
    switchProfile: vi.fn(),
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
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    chatPortState.activeSessionMeta = null;
    chatPortState.sessionId = null;
    chatPortState.selectSession.mockClear();
    chatPortState.snapshot = null;
  });
  afterEach(cleanup);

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
      "src/ui/features/chat/chat-shell.css",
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

  it("does not select the global session for a pane-scoped egregore session binding", () => {
    render(
      <ChatSurface
        active
        pane={{
          id: "bound-pane",
          slot: "right",
          chrome: "inspector",
          kind: "chat",
          title: "Bound",
          active: true,
          chatBinding: {
            resolverId: "egregore.session",
            target: { sessionId: "s_side" },
          },
        }}
        paneId="bound-pane"
      />,
    );

    expect(chatPortState.selectSession).not.toHaveBeenCalled();
  });

  it("does not fall back an unknown binding to the ambient current session", () => {
    chatPortState.sessionId = "ambient-session";

    render(
      <ChatSurface
        active
        pane={{
          id: "unknown-bound-pane",
          slot: "right",
          chrome: "inspector",
          kind: "chat",
          title: "Unknown",
          active: true,
          chatBinding: {
            resolverId: "lens.unknown.target",
            target: { id: "x" },
          },
        }}
        paneId="unknown-bound-pane"
      />,
    );

    expect(chatPortState.selectSession).not.toHaveBeenCalled();
    expect(document.body.innerHTML).toContain("Unresolved chat binding");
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
      "src/ui/features/chat/ChatPanel.tsx",
      "utf8",
    );
    const surfaceSource = readFileSync(
      "src/ui/features/chat/ChatSurface.tsx",
      "utf8",
    );
    const footerSource = readFileSync(
      "src/ui/features/chat/FooterStatusBar.tsx",
      "utf8",
    );

    expect(panelSource).not.toContain("belowComposer");
    expect(panelSource).not.toContain("statusDock");
    expect(surfaceSource).not.toContain("BottomStatusBar");
    expect(panelSource).not.toContain("useChatPort");
    expect(footerSource).not.toContain("useChatPort");
  });
});
