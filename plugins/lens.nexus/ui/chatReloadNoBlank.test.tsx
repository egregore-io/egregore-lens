// @vitest-environment jsdom
// Forced history reloads, transient reload errors, session re-resolves,
// and remounts keep the current transcript visible until fresh data arrives
// (stale-while-revalidate) with zero blank frames, while preserving isolation
// across conversation switches, Gateway switches, and authoritative empty states.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusStatus } from "./model";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { makeConversation } from "./components/Conversation";

const renderLog = vi.hoisted(() => ({
  counts: [] as number[],
}));

vi.mock("@/ui/features/chat/ChatPanel", () => ({
  ChatPanel: ({
    contract,
    header,
    transcriptReady = true,
    transcriptRefreshPending,
    transcriptFallback,
  }: {
    contract: { messages?: Array<{ id: string; body: string }> };
    header?: React.ReactNode;
    transcriptReady?: boolean;
    transcriptRefreshPending?: boolean;
    transcriptFallback?: React.ReactNode;
  }) => {
    const messages = contract?.messages ?? [];
    renderLog.counts.push(messages.length);
    return (
      <div data-testid="mock-chat-panel" data-refresh={String(transcriptRefreshPending)} data-transcript-ready={String(transcriptReady)}>
        {header}
        {transcriptReady ? (
          <ul data-testid="mock-chat-messages">
            {messages.map((msg) => (
              <li key={msg.id} data-testid="mock-chat-message">
                {msg.body}
              </li>
            ))}
          </ul>
        ) : (
          transcriptFallback ?? null
        )}
      </div>
    );
  },
}));

const GW_A = "http://127.0.0.1:4100";
const GW_B = "http://127.0.0.1:4200";
const baseAuthority = { agentId: "a_checker", sessionId: "s_checker", gatewayUrl: GW_A };
const baseMember = { ...baseAuthority, name: "checker", agent: "claude", presence: "online" };
const baseStatus: NexusStatus = {
  configured: true,
  connected: true,
  gatewayUrl: GW_A,
  recordingMode: "gateway",
  localOperatorName: "principal",
  localOperatorProject: "default",
  writeAuthenticated: true,
  sourceGeneration: "gen-1",
};

const uis: NexusUi[] = [];
afterEach(() => {
  cleanup();
  for (const ui of uis.splice(0)) ui.dispose();
  renderLog.counts = [];
});

function makeChatPlane() {
  return {
    buildConversation: (input: {
      identity: { chatId: string };
      transcript?: { messages?: Array<{ id: string; content?: string; sender?: string }> };
      composer?: { readonly?: boolean; onSubmit?: (payload: unknown) => Promise<void> };
    }) => ({
      core: {
        identity: input.identity,
        composer: {
          readonly: Boolean(input.composer?.readonly),
          onSubmit: input.composer?.onSubmit ?? (async () => {}),
        },
      },
      messages: (input.transcript?.messages ?? []).map((m) => ({
        id: m.id,
        body: m.content ?? "",
        sender: m.sender ?? "",
      })),
    }),
  };
}

function streamEvent(id: string, text: string, when = 1) {
  return {
    id,
    occurrenceId: id,
    messageId: id,
    role: "agent",
    when,
    text,
  };
}

function savedEvidenceEvent(revision: number, text: string) {
  const isUser = revision % 2 === 1;
  return {
    id: `nexus-evidence:v1:${revision}`,
    occurrenceId: `nexus-evidence:v1:${revision}`,
    messageId: `msg-${revision}`,
    role: isUser ? "operator" : "agent",
    when: revision * 1000,
    text,
    evidence: {
      binding: { gateway: GW_A, agentId: baseAuthority.agentId, sessionId: baseAuthority.sessionId },
      recordingId: "rec-1",
      nativeVersion: { fileIdentity: "root-1", branchId: "main", revision },
      kind: isUser ? "user_input" : "text",
      label: "saved",
      entry: {
        revision,
        ordinal: 0,
        branch_id: "main",
        record: {
          schema: "nexus.recording.hook.v1",
          record_id: `rec-ev-${revision}`,
          payload: {
            event: {
              document: isUser
                ? { kind: "user_input", data: { clientMessageId: `msg-${revision}`, text } }
                : { kind: "text", data: { id: `msg-${revision}`, text } },
            },
          },
        },
      },
    },
  };
}

function createHarness() {
  const diskCache = new Map<string, Record<string, unknown>>();
  const state = {
    status: { ...baseStatus } as NexusStatus,
    members: [baseMember] as Array<Record<string, unknown>>,
    threads: [{ name: "Nexus", threadId: "th_nexus", members: ["checker", "principal"], lastAt: 1 }],
    dmByTarget: {
      checker: [
        { messageId: "dm-1", from: "checker", when: 1, body: "dm first" },
        { messageId: "dm-2", from: "principal", when: 2, body: "dm second" },
      ],
      coordinator: [
        { messageId: "dm-t1", from: "coordinator", when: 1, body: "coordinator dm" },
      ],
    } as Record<string, Array<{ messageId: string; from: string; when: number; body: string }>>,
    threadByGateway: {
      [GW_A]: [
        { messageId: "ch-1", from: "checker", when: 1, body: "channel on A" },
      ],
      [GW_B]: [
        { messageId: "ch-b1", from: "checker", when: 1, body: "channel on B" },
      ],
    } as Record<string, Array<{ messageId: string; from: string; when: number; body: string }>>,
    sessionEvents: [
      streamEvent("s-1", "session hello", 1),
      streamEvent("s-2", "session world", 2),
    ] as Array<Record<string, unknown>>,
    tailEvents: [] as Array<Record<string, unknown>>,
    tailUnchanged: false,
    dmError: null as string | null,
    holdDm: null as Promise<void> | null,
    holdThread: null as Promise<void> | null,
    holdSession: null as Promise<void> | null,
  };

  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    if (verb === "chat_cache_write") {
      const k = `${String(args.kind)}:${String(args.conversationKey)}`;
      diskCache.set(k, {
        cached: true,
        kind: args.kind,
        conversationKey: args.conversationKey,
        target: args.target,
        agentId: args.agentId ?? null,
        sessionId: args.sessionId ?? null,
        updatedAt: Date.now(),
        viewer: {
          gatewayUrl: state.status.gatewayUrl,
          localOperatorName: state.status.localOperatorName,
          localOperatorProject: state.status.localOperatorProject,
        },
        messages: args.messages,
      });
      return { ok: true };
    }
    if (verb === "chat_cache_read") {
      const k = `${String(args.kind)}:${String(args.conversationKey)}`;
      return { entry: diskCache.get(k) ?? null };
    }
    if (verb === "chat_cache_clear") {
      diskCache.clear();
      return { ok: true };
    }
    if (verb === "status") return { ...state.status };
    if (verb === "members") return { members: state.members };
    if (verb === "threads") return { threads: state.threads };
    if (verb === "runtimes") return { runtimes: [] };
    if (verb === "channel_roster") return { members: state.members };
    if (verb === "dm_history") {
      if (state.holdDm) await state.holdDm;
      if (state.dmError) throw new Error(state.dmError);
      const name = String(args.name ?? "checker");
      return { entries: state.dmByTarget[name] ?? [] };
    }
    if (verb === "thread_history_cached") {
      return { entries: [] };
    }
    if (verb === "thread_history") {
      if (state.holdThread) await state.holdThread;
      const gw = String(args.expectedGatewayUrl ?? state.status.gatewayUrl ?? GW_A);
      return {
        gatewayUrl: gw,
        mode: "replace",
        entries: state.threadByGateway[gw] ?? [],
      };
    }
    if (verb === "session_transcript") {
      if (state.holdSession) await state.holdSession;
      return {
        events: state.sessionEvents,
        head: { root_id: "root-1", revision: Math.max(1, state.sessionEvents.length) },
        cursors: { before: null, after: null },
        has_before: false,
        has_after: false,
        mode: "replace",
      };
    }
    if (verb === "observe_tail") {
      if (state.holdSession) await state.holdSession;
      return {
        events: state.tailUnchanged ? [] : state.tailEvents,
        tailUnchanged: state.tailUnchanged,
        tailRevision: "tail-1",
        turnActive: false,
        sourceGeneration: state.status.sourceGeneration,
      };
    }
    if (verb === "queue_snapshot") {
      return {
        sessionId: baseAuthority.sessionId,
        commands: [],
        sourceGeneration: state.status.sourceGeneration,
      };
    }
    return {};
  });

  const ctx = {
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: makeChatPlane(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  uis.push(ui);
  return { ui, state, invoke };
}

describe("stale-while-revalidate reloads and remounts never blank the transcript", () => {
  it("DM forced reload and transient failure keep current rows visible with zero blank frames", async () => {
    const { ui, state } = createHarness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "dm", target: "checker" }} active updateParams={() => {}} />);

    await waitFor(() => {
      expect(screen.getByText("dm first")).toBeTruthy();
      expect(screen.getByText("dm second")).toBeTruthy();
    });

    // Clear render count log after initial hydration; no render from here may hit 0.
    renderLog.counts = [];

    // 1. Forced reload that fails transiently must keep previous rows visible.
    state.dmError = "temporary timeout";
    await act(async () => {
      ui.store.applyBusEvent({ kind: "message", dm: "checker", from: "checker" });
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(screen.getByText("dm first")).toBeTruthy();
    expect(screen.getByText("dm second")).toBeTruthy();
    expect(renderLog.counts.every((n) => n >= 2)).toBe(true);

    // 2. Subsequent reload that is slow (in flight) then returns updated rows keeps rows visible throughout.
    state.dmError = null;
    let releaseDm!: () => void;
    state.holdDm = new Promise<void>((resolve) => { releaseDm = resolve; });
    state.dmByTarget.checker = [
      ...state.dmByTarget.checker!,
      { messageId: "dm-3", from: "checker", when: 3, body: "dm third" },
    ];
    await act(async () => {
      ui.store.applyBusEvent({ kind: "message", dm: "checker", from: "checker" });
      await new Promise((r) => setTimeout(r, 40));
    });
    // Still visible while reload is pending
    expect(screen.getByText("dm first")).toBeTruthy();
    expect(renderLog.counts.every((n) => n >= 2)).toBe(true);

    await act(async () => {
      state.holdDm = null;
      releaseDm();
    });
    await waitFor(() => {
      expect(screen.getByText("dm third")).toBeTruthy();
    });
    expect(renderLog.counts.every((n) => n >= 2)).toBe(true);
  });

  it("DM remount shows previous messages on frame 0 even while reload is in flight (including without operator metadata)", async () => {
    const { ui, state } = createHarness();
    // Simulate environment where localCacheViewer is unavailable (e.g. read-only / no operator metadata)
    state.status = {
      ...baseStatus,
      localOperatorName: null,
      localOperatorProject: null,
      writeAuthenticated: false,
    };
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    const first = render(<Conversation params={{ mode: "dm", target: "checker" }} active updateParams={() => {}} />);
    await waitFor(() => {
      expect(screen.getByText("dm first")).toBeTruthy();
    });

    // Unmount and remount while dm_history is held in flight
    first.unmount();
    renderLog.counts = [];
    let releaseDm!: () => void;
    state.holdDm = new Promise<void>((resolve) => { releaseDm = resolve; });

    render(<Conversation params={{ mode: "dm", target: "checker" }} active updateParams={() => {}} />);
    // Frame 0 MUST already display the previous rows (zero blank frames!)
    expect(screen.getByText("dm first")).toBeTruthy();
    expect(screen.getByText("dm second")).toBeTruthy();
    expect(renderLog.counts.length).toBeGreaterThan(0);
    expect(renderLog.counts.every((n) => n >= 2)).toBe(true);

    await act(async () => {
      state.holdDm = null;
      releaseDm();
    });
    expect(renderLog.counts.every((n) => n >= 2)).toBe(true);
  });

  it("DM switching to another recipient clears prior rows immediately (no cross-chat bleed)", async () => {
    const { ui, state } = createHarness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    const view = render(<Conversation params={{ mode: "dm", target: "checker" }} active updateParams={() => {}} />);
    await waitFor(() => {
      expect(screen.getByText("dm first")).toBeTruthy();
    });

    let releaseHeldDm!: () => void;
    state.holdDm = new Promise<void>((resolve) => { releaseHeldDm = resolve; });
    view.rerender(<Conversation params={{ mode: "dm", target: "coordinator" }} active updateParams={() => {}} />);
    await waitFor(() => {
      expect(screen.queryByText("dm first")).toBeNull();
    });

    await act(async () => {
      state.holdDm = null;
      releaseHeldDm();
    });
    await waitFor(() => {
      expect(screen.getByText("coordinator dm")).toBeTruthy();
    });
  });

  it("oversized (>100-row) session unmount caches tail for offline fallback while online remount shows skeleton then paints settled rows once", async () => {
    const { ui, state } = createHarness();
    // 115 saved rows with no intermediate page cut triggers trimClosedLaneToWarmWindow === "oversized"
    state.sessionEvents = Array.from({ length: 115 }, (_, idx) =>
      savedEvidenceEvent(idx + 1, `saved message ${idx + 1}`),
    );
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    const first = render(
      <Conversation
        params={{ mode: "session", target: "checker", agentId: baseAuthority.agentId, sessionId: baseAuthority.sessionId, gatewayUrl: GW_A }}
        active
        updateParams={() => {}}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("saved message 115")).toBeTruthy();
    });

    // Unmount and flush microtask so oversized eviction runs on sessionStream
    // while still caching the tail in localChatCache for offline recovery.
    first.unmount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const laneKey = ui.sessionLaneKey("checker", baseAuthority);
    expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(0);
    await waitFor(() => {
      expect(
        ui.peekLocalChatCache(
          { mode: "session", target: "checker", agentId: baseAuthority.agentId, sessionId: baseAuthority.sessionId },
          GW_A,
        )?.messages.length ?? 0,
      ).toBeGreaterThan(0);
    });

    // Online remount while live session_transcript is held in flight:
    // show Obsidian Void skeleton (no empty state, no stale cached-then-replaced flip),
    // then paint the settled rows in one commit once hydration completes.
    renderLog.counts = [];
    let releaseSession!: () => void;
    state.holdSession = new Promise<void>((resolve) => { releaseSession = resolve; });

    render(
      <Conversation
        params={{ mode: "session", target: "checker", agentId: baseAuthority.agentId, sessionId: baseAuthority.sessionId, gatewayUrl: GW_A }}
        active
        updateParams={() => {}}
      />,
    );
    expect(screen.getByTestId("chat-transcript-skeleton")).toBeTruthy();
    expect(screen.queryByTestId("nexus-cached-history-banner")).toBeNull();
    expect(screen.queryByTestId("mock-chat-messages")).toBeNull();

    await act(async () => {
      state.holdSession = null;
      releaseSession();
    });
    await waitFor(() => {
      expect(screen.getByText("saved message 115")).toBeTruthy();
    });
    expect(screen.queryByTestId("chat-transcript-skeleton")).toBeNull();
  });

  it("holds a returning session until the fresh reply joins the mounted rows", async () => {
    const { ui, state } = createHarness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    const panel = (active: boolean) => <Conversation
      params={{ mode: "session", target: "checker", ...baseAuthority }}
      active={active} updateParams={() => {}} />;
    const view = render(panel(true));
    await screen.findByText("session world");
    view.rerender(panel(false));
    let release!: () => void;
    state.holdSession = new Promise<void>(resolve => { release = resolve; });
    state.sessionEvents.push(streamEvent("s-3", "fresh reply", 3));
    view.rerender(panel(true));
    expect(screen.getByText("session world")).toBeTruthy();
    expect(screen.getByTestId("mock-chat-panel").dataset.refresh).toBe("true");
    await act(async () => { release(); });
    await screen.findByText("fresh reply");
    expect(screen.getByTestId("mock-chat-panel").dataset.refresh).toBe("false");
  });

  it("forced session reload with tailUnchanged and empty reload never blanks visible rows", async () => {
    const { ui, state } = createHarness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(
      <Conversation
        params={{ mode: "session", target: "checker", agentId: baseAuthority.agentId, sessionId: baseAuthority.sessionId, gatewayUrl: GW_A }}
        active
        updateParams={() => {}}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("session hello")).toBeTruthy();
      expect(screen.getByText("session world")).toBeTruthy();
    });

    renderLog.counts = [];
    // Simulate a forced reload where observe_tail says tailUnchanged: true and session_transcript returns []
    state.tailUnchanged = true;
    state.sessionEvents = [];
    await act(async () => {
      ui.refreshSessionOnReveal("checker", baseAuthority);
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(screen.getByText("session hello")).toBeTruthy();
    expect(screen.getByText("session world")).toBeTruthy();
    expect(renderLog.counts.every((n) => n >= 2)).toBe(true);
  });

  it("unbound session keeps ChatPanel mounted and visible during transient roster re-resolve", async () => {
    const { ui, state } = createHarness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "session", target: "checker" }} active updateParams={() => {}} />);
    await waitFor(() => {
      expect(screen.getByText("session hello")).toBeTruthy();
    });

    renderLog.counts = [];
    // Simulate a transient roster refresh where the member temporarily vanishes, then returns
    state.members = [];
    await act(async () => {
      await ui.store.refresh();
    });
    expect(screen.queryByText(/Resolving the exact Nexus session/i)).toBeNull();
    expect(screen.getByText("session hello")).toBeTruthy();
    expect(renderLog.counts.every((n) => n >= 2)).toBe(true);

    state.members = [baseMember];
    await act(async () => {
      await ui.store.refresh();
    });
    expect(screen.getByText("session hello")).toBeTruthy();
    expect(renderLog.counts.every((n) => n >= 2)).toBe(true);
  });

  it("channel forced reload keeps rows visible, while switching Gateway A -> B clears A's rows immediately", async () => {
    const { ui, state } = createHarness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    await waitFor(() => {
      expect(screen.getByText("channel on A")).toBeTruthy();
    });

    renderLog.counts = [];
    // Forced channel reload in flight must not blank
    let releaseThread!: () => void;
    state.holdThread = new Promise<void>((resolve) => { releaseThread = resolve; });
    state.threadByGateway[GW_A] = [
      ...state.threadByGateway[GW_A]!,
      { messageId: "ch-2", from: "coordinator", when: 2, body: "channel second on A" },
    ];
    await act(async () => {
      ui.store.applyBusEvent({ kind: "message", thread: "Nexus" });
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(screen.getByText("channel on A")).toBeTruthy();
    expect(renderLog.counts.every((n) => n >= 1)).toBe(true);

    await act(async () => {
      state.holdThread = null;
      releaseThread();
    });
    await waitFor(() => {
      expect(screen.getByText("channel second on A")).toBeTruthy();
    });
    expect(renderLog.counts.every((n) => n >= 1)).toBe(true);

    // Switching Gateway A -> B MUST clear A's rows immediately (isolation preserved)
    let releaseB!: () => void;
    state.holdThread = new Promise<void>((resolve) => { releaseB = resolve; });
    state.status = { ...baseStatus, gatewayUrl: GW_B, sourceGeneration: "gen-b" };
    await act(async () => {
      await ui.store.refresh();
    });
    expect(screen.queryByText("channel on A")).toBeNull();

    await act(async () => {
      state.holdThread = null;
      releaseB();
    });
    await waitFor(() => {
      expect(screen.getByText("channel on B")).toBeTruthy();
    });
  });
});
