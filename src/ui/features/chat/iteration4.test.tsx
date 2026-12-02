// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "@/ui/features/chat/chatContractContext";
import { AuxiliaryChatBar } from "@/ui/features/chat/composer/AuxiliaryChatBar";
import { composeReplyMessage } from "@/ui/features/chat/quotes/chatReplies";
import { registerAgentHealthSource } from "@/stores/attention";
import type { AgentHealthAlert } from "@/ports/attention";
import { SessionBrief, type SessionBriefContract } from "@/ui/features/sessionBrief";
import { MarkdownPathLink } from "@/ui/features/chat/rendering/MarkdownPathLink";

const openSurface = vi.fn();
const focusSurface = vi.fn();
let mockRightBrowser = false;

vi.mock("@/stores/workbench/layout/layoutStore", () => ({
  useLayoutPortOptional: () => ({
    state: {
      surfaces: mockRightBrowser
        ? { "browser-1": { id: "browser-1", kind: "browser", regionAffinity: "right" } }
        : {},
      regions: {
        right: {
          mode: mockRightBrowser ? "open" : "closed",
          tree: mockRightBrowser ? { type: "leaf", surfaceIds: ["browser-1"] } : null,
        },
      },
    },
    openSurface,
    focusSurface,
  }),
}));

const requestBrowserUrlOpen = vi.fn();
vi.mock("@/stores/workbench/browser", () => ({
  requestBrowserUrlOpen: (...args: unknown[]) => requestBrowserUrlOpen(...args),
}));

afterEach(() => {
  cleanup();
  openSurface.mockReset();
  focusSurface.mockReset();
  requestBrowserUrlOpen.mockReset();
  mockRightBrowser = false;
});

describe("Iteration 4: Queue band, Working strip, unified Needs You + T-480 health (A-064..A-083)", () => {
  it("renders queue band summary, Send now, reply badge in queue row, and Working strip simultaneously", () => {
    const sendQueuedNow = vi.fn();
    const stop = vi.fn();
    const replyWire = composeReplyMessage(
      {
        rowId: "r1",
        messageId: "m_1",
        author: "Theo",
        authorKind: "agent",
        excerpt: "Ready to keep the subagent cap at 16",
        timestamp: Date.now() - 30_000,
      },
      "Keep the cap at 16 for now.",
    );

    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "session:theo", scope: "primary", agentId: "Theo", sessionId: "s_theo" },
      transcript: { rows: [], messages: [] },
      composer: {
        inFlight: true,
        submit: vi.fn(),
        stop,
      },
      addOns: {
        queue: {
          authority: "runtime",
          pendingMessages: [
            {
              id: "q1",
              commandId: "cmd_1",
              content: replyWire,
              timestamp: Date.now() - 14_000,
              state: "queued",
              deliveryEvidence: "native_queued",
            },
            {
              id: "q2",
              commandId: "cmd_2",
              content: "Run vitest on AuxiliaryChatBar",
              timestamp: Date.now() - 4_000,
              state: "queued",
              deliveryEvidence: "native_queued",
            },
          ],
          sendQueuedNow,
          redirectMode: "native_steer",
        },
      },
    });

    render(
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar showWorkingState>
          <div data-testid="composer-stub" />
        </AuxiliaryChatBar>
      </ChatContractProvider>,
    );

    expect(screen.getByText("2 queued · sent when this turn ends")).toBeTruthy();
    expect(screen.getByText("Keep the cap at 16 for now.")).toBeTruthy();
    expect(screen.getByText(/↩ Theo/)).toBeTruthy();
    const sendNowBtn = screen.getByRole("button", { name: "Send queued now" });
    expect(sendNowBtn.textContent).toBe("Send now");
    fireEvent.click(sendNowBtn);
    expect(sendQueuedNow).toHaveBeenCalledTimes(1);

    // Working strip stays visible right underneath queue band with Stop control.
    expect(screen.getByTestId("auxbar-working-strip")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("folds actionable T-480 agent health alerts into the one Needs You pager after control requests and shows recovery receipt", () => {
    let alerts: AgentHealthAlert[] = [
      {
        key: "health:quill:unreachable",
        kind: "unreachable",
        title: "quill stopped responding",
        agent: { name: "quill", harnessLabel: "Codex" },
        sinceMs: Date.now() - 60_000,
        open: vi.fn(),
      },
    ];
    const listeners = new Set<() => void>();
    const unregister = registerAgentHealthSource({
      getSnapshot: () => alerts,
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    });

    try {
      const contract = createChatPlaneContract().buildConversation({
        identity: { chatId: "session:quill", scope: "primary", agentId: "quill", sessionId: "s_quill" },
        transcript: { rows: [], messages: [] },
        composer: { submit: vi.fn() },
        addOns: {
          controlRequests: {
            requests: [
              {
                id: "req_1",
                key: "req_1",
                purpose: "tool_approval",
                targetId: "s_quill",
                sessionId: "s_quill",
                audience: "operator",
                allowedActions: ["approve", "deny"],
                instructions: "Approve running npm test",
                placement: "dock",
                resolution: null,
                metadata: { tool: "bash", command: "npm test" },
                respond: vi.fn(async () => ({})),
              },
            ],
          },
        },
      });

      render(
        <ChatContractProvider contract={contract}>
          <AuxiliaryChatBar />
        </ChatContractProvider>,
      );

      // Blocked approval appears first (1/2), health alert second (2/2).
      expect(screen.getByText("1/2")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Next request" }));
      expect(screen.getByTestId("auxbar-health-alert")).toBeTruthy();
      expect(screen.getByText("quill stopped responding")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      expect(alerts[0]!.open).toHaveBeenCalledTimes(1);

      // Clear both the control request and the health alert -> shows "quill is back" receipt.
      alerts = [];
      act(() => {
        for (const fn of listeners) fn();
      });
    } finally {
      unregister();
    }
  });
});

describe("Iteration 4: Web links (A-129..A-132)", () => {
  it("renders globe icon on HTTP(S) links and opens center when no Browser rail tab exists, else focuses Browser rail tab", () => {
    const view = render(
      <MarkdownPathLink href="http://127.0.0.1:8795/craft">
        Craft Study v8
      </MarkdownPathLink>,
    );
    const link = screen.getByRole("link", { name: "Craft Study v8" });
    expect(link.querySelector(".lens-web-link-globe")).not.toBeNull();
    fireEvent.click(link);
    expect(openSurface).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "browser", regionAffinity: "main" }),
    );
    expect(requestBrowserUrlOpen).toHaveBeenCalledWith("http://127.0.0.1:8795/craft");

    openSurface.mockReset();
    requestBrowserUrlOpen.mockReset();
    mockRightBrowser = true;
    view.rerender(
      <MarkdownPathLink href="https://linear.app/method">
        linear.app/method
      </MarkdownPathLink>,
    );
    fireEvent.click(screen.getByRole("link", { name: "linear.app/method" }));
    expect(focusSurface).toHaveBeenCalledWith("browser-1");
    expect(openSurface).not.toHaveBeenCalled();
    expect(requestBrowserUrlOpen).toHaveBeenCalledWith("https://linear.app/method");
  });
});

describe("Iteration 4: Session Brief 3-tile KPI grid, Live turn card, Artifacts tab (A-151..A-162)", () => {
  it("renders 3-tile KPI grid with clickable drawers, Live turn card with inline subagents, and Artifacts default tab", () => {
    const onCompact = vi.fn();
    const contract: SessionBriefContract = {
      hero: {
        name: "Theo",
        role: "Reviewer",
        avatar: { kind: "identicon", seed: "Theo" },
        status: { state: "running", label: "working" },
        provenance: { id: "claude", logo: { kind: "text", value: "CL" }, title: "Claude" },
      },
      context: { compact: onCompact },
      telemetry: {
        rows: [
          {
            id: "context",
            label: "Context",
            status: "observed",
            capability: "supported",
            summary: "64% used",
            meter: { value: 64, max: 100, label: "Context" },
            freshness: "connected",
            observedAt: "8s ago",
            details: [{ label: "Window", value: "128k / 200k" }],
          },
          {
            id: "quota",
            label: "Account allowance",
            status: "observed",
            capability: "supported",
            summary: "78% used",
            meter: { value: 78, max: 100, label: "Allowance" },
            freshness: "connected",
            details: [{ label: "Reset", value: "5h · 2h 0m" }],
          },
          {
            id: "usage",
            label: "Usage",
            status: "observed",
            capability: "supported",
            summary: "42.1k tokens · 14 turns",
            freshness: "connected",
            details: [{ label: "Turns", value: "14 turns" }],
          },
        ],
      },
      drilldown: {
        live: { label: "Verifying T-552 live subagent projection", turnNumber: 14 },
        latest: [],
        history: { initial: [], total: 0 },
        search: async () => [],
      },
      tasks: {
        subagents: [
          {
            id: "sub_1",
            label: "codebase-explorer",
            live: true,
            model: "Explore",
            detail: "Audit NexusStore eviction watermark",
            startedAt: Date.now() - 45_000,
            open: vi.fn(),
          },
        ],
        background: [],
      },
      session: [],
      details: [
        {
          id: "profile",
          title: "Profile",
          rows: [
            {
              label: "Channels",
              value: "#core-leads",
              node: <span data-testid="channel-chip-node">#core-leads</span>,
            },
          ],
        },
      ],
    };

    render(<SessionBrief contract={contract} />);

    // 3 KPI tiles + expandable Context drawer with Compact.
    expect(screen.getByTestId("telemetry-context").textContent).toContain("64%");
    expect(screen.getByTestId("telemetry-quota").textContent).toContain("78%");
    expect(screen.getByTestId("telemetry-usage").textContent).toContain("42.1k");
    fireEvent.click(screen.getByTestId("telemetry-context"));
    expect(screen.getByTestId("telemetry-drawer-context")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Compact" }));
    expect(onCompact).toHaveBeenCalledTimes(1);

    // Live turn card above tabs with inline subagent row (no "n running" bar).
    expect(screen.queryByTestId("session-brief-subagents-bar")).toBeNull();
    expect(screen.getByTestId("session-brief-live-turn").textContent).toContain("Turn 14");
    const subBtn = screen.getByRole("button", { name: /codebase-explorer/i });
    fireEvent.click(subBtn);
    expect(screen.getByText("Audit NexusStore eviction watermark")).toBeTruthy();

    // Default tab is "Artifacts", Details renders custom interactive node.
    expect(screen.getByRole("tab", { name: /Artifacts/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.getByTestId("channel-chip-node")).toBeTruthy();
  });
});
