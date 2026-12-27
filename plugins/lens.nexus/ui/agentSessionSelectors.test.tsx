// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerTicketOpener } from "@/plugin/ticketOpenDoor";
import { useBundledBoardIntegration } from "@/ui/features/projects/bundledBoard";
import type { AgentChatTarget } from "./agentSessionFacts";
import {
  openChatBrief,
  openChatInbox,
  openChatProfile,
  openChatTicket,
} from "./chatHeaderCardCommands";
import { resetChatHeaderCardPreferencesCacheForTest, useChatHeaderCardPreferences } from "./chatHeaderCardPreferencesStore";
import { registerInboxOpener } from "./inboxHeaderSlot";
import { agentAttentionEndpoint, reportLaneAttention } from "./laneAttention";
import type { InboxReads } from "./laneInbox";
import type { NexusMember, NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";
import { NexusSessionStreamStore, type NexusStreamRow } from "./sessionStreamStore";
import type { NexusSnapshot } from "./store";
import { useChatHeaderCard } from "./useChatHeaderCard";

vi.mock("@/ui/features/projects/bundledBoard", () => ({
  useBundledBoardIntegration: vi.fn(),
}));

function assertSerializableData(value: unknown, path = "root"): void {
  if (typeof value === "function") {
    throw new Error(`Unexpected function inside serializable fact at ${path}`);
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSerializableData(item, `${path}[${index}]`));
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    assertSerializableData(nested, `${path}.${key}`);
  }
}

function makeStoresHarness(options?: {
  members?: NexusMember[];
  runtimes?: NexusRuntime[];
  offline?: boolean;
}) {
  const storeListeners = new Set<() => void>();
  let snapshot: NexusSnapshot = {
    status: {
      connected: !options?.offline,
      gatewayUrl: "http://local-test",
    } as NexusSnapshot["status"],
    gatewayOffline: Boolean(options?.offline),
    threads: [],
    members: options?.members ?? [
      {
        agentId: "agent-primary",
        name: "Builder",
        agent: "claude",
        sessionId: "session-primary",
        role: null,
        presence: "busy",
        currentWork: "Building selectors",
        subagents: [
          {
            id: "sub-1",
            who: "Researcher",
            task: "Scanning files",
            startedAt: 1_000,
            live: true,
          },
        ],
      },
    ],
    runtimes: options?.runtimes ?? [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };

  const streamListeners = new Set<() => void>();
  const rowsByLane = new Map<string, Map<string, NexusStreamRow>>();
  const revByLane = new Map<string, number>();
  const artifactRevByLane = new Map<string, number>();

  const inboxListeners = new Set<() => void>();
  const inboxReadsByKey = new Map<string, InboxReads>();

  const openSurface = vi.fn();
  const openAgentBrief = vi.fn();

  const ui = {
    store: {
      subscribe: (listener: () => void) => {
        storeListeners.add(listener);
        return () => storeListeners.delete(listener);
      },
      getSnapshot: () => snapshot,
    },
    sessionStream: {
      subscribe: (listener: () => void) => {
        streamListeners.add(listener);
        return () => streamListeners.delete(listener);
      },
      getSnapshot: (laneKey: string) => ({
        rows: rowsByLane.get(laneKey) ?? new Map<string, NexusStreamRow>(),
        revision: revByLane.get(laneKey) ?? 0,
      }),
      getArtifactRevision: (laneKey: string) => artifactRevByLane.get(laneKey) ?? 0,
    },
    inbox: {
      subscribe: (listener: () => void) => {
        inboxListeners.add(listener);
        return () => inboxListeners.delete(listener);
      },
      get: (agentId: string, sessionId: string) =>
        inboxReadsByKey.get(`${agentId}:${sessionId}`) ?? null,
    },
    ctx: {
      nav: { openSurface },
    },
    openAgentBrief,
  } as unknown as NexusUi;

  return {
    ui,
    openSurface,
    openAgentBrief,
    setSnapshot(next: Partial<NexusSnapshot>) {
      snapshot = { ...snapshot, ...next };
      for (const listener of [...storeListeners]) listener();
    },
    pushStreamRows(
      laneKey: string,
      rows: Map<string, NexusStreamRow>,
      artifactChanged = false,
    ) {
      rowsByLane.set(laneKey, rows);
      revByLane.set(laneKey, (revByLane.get(laneKey) ?? 0) + 1);
      if (artifactChanged) {
        artifactRevByLane.set(laneKey, (artifactRevByLane.get(laneKey) ?? 0) + 1);
      }
      for (const listener of [...streamListeners]) listener();
    },
    setInboxReads(agentId: string, sessionId: string, reads: InboxReads) {
      inboxReadsByKey.set(`${agentId}:${sessionId}`, reads);
      for (const listener of [...inboxListeners]) listener();
    },
  };
}

const LANE_KEY = JSON.stringify(["local", "agent", "session-primary", "local"]);

function makeTarget(overrides: Partial<AgentChatTarget> = {}): AgentChatTarget {
  return {
    laneKey: LANE_KEY,
    agentId: "agent-primary",
    sessionId: "session-primary",
    name: "Builder",
    gatewayUrl: "http://local-test",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  resetChatHeaderCardPreferencesCacheForTest();
  vi.mocked(useBundledBoardIntegration).mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("shared agent session selectors and useChatHeaderCard", () => {
  it("reads pure serializable facts UP from existing stores without LaneInboxPanel mounted, with zero timers and no reload on reopen", () => {
    vi.useFakeTimers();
    const harness = makeStoresHarness();
    let boardRows: Array<Record<string, unknown>> = [
      {
        id: "item-1",
        ref: "WORK-1",
        title: "First active item",
        status: "in_progress",
        updatedAt: 20,
        assignee: { id: "agent-primary" },
        egregoreProjectId: "project-a",
      },
    ];
    const boardListeners = new Set<() => void>();
    const refresh = vi.fn(async () => boardRows);
    vi.mocked(useBundledBoardIntegration).mockReturnValue({
      actionItems: {
        getSnapshot: () => boardRows,
        subscribe: (listener: () => void) => {
          boardListeners.add(listener);
          return () => boardListeners.delete(listener);
        },
        readStatus: () => ({ state: "current" }),
        refresh,
      },
    } as never);

    harness.setInboxReads("agent-primary", "session-primary", {
      since: 500,
      read: new Set(),
      dismissed: new Set(),
    });
    harness.pushStreamRows(
      LANE_KEY,
      new Map<string, NexusStreamRow>([
        [
          "r1",
          {
            role: "operator",
            when: 1_000,
            text: '<nexus from="Reviewer" kind="agent" scope="dm" id="m_1">Ready to inspect</nexus>',
          },
        ],
        [
          "r2",
          {
            role: "agent",
            when: 1_100,
            text: "",
            tool: {
              id: "t1",
              name: "edit",
              status: "done",
              args: JSON.stringify({ file_path: "src/card.tsx" }),
              result: "ok",
            },
          },
        ],
      ]),
      true,
    );

    const { result, unmount } = renderHook(() =>
      useChatHeaderCard(harness.ui, makeTarget()),
    );

    // Zero timers scheduled and zero refreshes when shared Action Board store already has a snapshot.
    expect(vi.getTimerCount()).toBe(0);
    expect(refresh).not.toHaveBeenCalled();

    // Every fact returned is pure serializable data with ZERO functions.
    assertSerializableData({
      agent: result.current.agent,
      context: result.current.context,
      files: result.current.files,
      tickets: result.current.tickets,
      helpers: result.current.helpers,
      inbox: result.current.inbox,
      shell: result.current.shell,
    });

    // Facts come straight from existing stores even with no LaneInboxPanel mounted.
    expect(result.current.agent.name).toBe("Builder");
    expect(result.current.agent.status).toEqual({
      tone: "working",
      label: "Working",
      workingSince: null,
    });
    expect(result.current.files.map((f) => f.name)).toEqual(["card.tsx"]);
    expect(result.current.helpers.map((h) => h.name)).toEqual(["Researcher"]);
    expect(result.current.inbox).toEqual({
      known: true,
      count: 1,
      unreadCount: 1,
      preview: "Reviewer: Ready to inspect",
    });
    expect(result.current.tickets).toMatchObject({ available: true, status: "ready" });
    if (result.current.tickets.available) {
      expect(result.current.tickets.items.map((t) => t.ref)).toEqual(["WORK-1"]);
    }

    // Live attention event flips status to waiting without prop-pushing.
    const endpointId = agentAttentionEndpoint("http://local-test", {
      agentId: "agent-primary",
      sessionId: "session-primary",
    })!;
    let releaseAttention: (() => void) | undefined;
    try {
      act(() => {
        releaseAttention = reportLaneAttention(endpointId, "waiting");
      });
      expect(result.current.agent.status).toEqual({
        tone: "waiting",
        label: "Waits for you",
        workingSince: null,
      });
    } finally {
      act(() => releaseAttention?.());
    }

    // Live Action Board event updates tickets in place without reloading.
    act(() => {
      boardRows = [
        ...boardRows,
        {
          id: "item-2",
          ref: "WORK-2",
          title: "Follow-up task",
          status: "todo",
          updatedAt: 30,
          assignee: { id: "agent-primary" },
          egregoreProjectId: "project-a",
        },
      ];
      for (const listener of boardListeners) listener();
    });
    if (result.current.tickets.available) {
      expect(result.current.tickets.items.map((t) => t.ref)).toEqual(["WORK-1", "WORK-2"]);
    }

    // Reopening does not reload the shared ticket store.
    unmount();
    const reopened = renderHook(() => useChatHeaderCard(harness.ui, makeTarget()));
    expect(refresh).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    reopened.unmount();
  });

  it("does not loop when target is constructed inline on every render", () => {
    vi.mocked(useBundledBoardIntegration).mockReturnValue(undefined);
    const harness = makeStoresHarness();
    let renders = 0;

    function Probe() {
      renders += 1;
      if (renders > 10) {
        throw new Error("Render loop detected");
      }
      const view = useChatHeaderCard(harness.ui, { ...makeTarget() });
      return <div>{view.agent.name}</div>;
    }

    const view = render(<Probe />);
    expect(renders).toBe(1);

    // Re-rendering with a fresh target object produces exactly one extra render, never a loop.
    view.rerender(<Probe />);
    expect(renders).toBe(2);
  });

  it("keeps the first consumer receiving live inbox updates after a second consumer for the same chat unmounts", () => {
    vi.mocked(useBundledBoardIntegration).mockReturnValue(undefined);
    const harness = makeStoresHarness();
    harness.setInboxReads("agent-primary", "session-primary", {
      since: 500,
      read: new Set(),
      dismissed: new Set(),
    });

    const first = renderHook(() => useChatHeaderCard(harness.ui, makeTarget()));
    const second = renderHook(() => useChatHeaderCard(harness.ui, makeTarget()));

    expect(first.result.current.inbox.count).toBe(0);
    expect(second.result.current.inbox.count).toBe(0);

    // Unmount the second consumer for the exact same chat.
    second.unmount();

    // Push 3 inbox deliveries into the shared sessionStream store.
    act(() => {
      harness.pushStreamRows(
        LANE_KEY,
        new Map<string, NexusStreamRow>([
          [
            "r1",
            {
              role: "operator",
              when: 1_000,
              text: '<nexus from="Peer" kind="agent" scope="dm" id="m_1">One</nexus>',
            },
          ],
          [
            "r2",
            {
              role: "operator",
              when: 2_000,
              text: '<nexus from="Peer" kind="agent" scope="dm" id="m_2">Two</nexus>',
            },
          ],
          [
            "r3",
            {
              role: "operator",
              when: 3_000,
              text: '<nexus from="Coordinator" kind="agent" scope="dm" id="m_3">Three</nexus>',
            },
          ],
        ]),
      );
    });

    // The surviving consumer still receives every event cleanly.
    expect(first.result.current.inbox.count).toBe(3);
    expect(first.result.current.inbox.unreadCount).toBe(3);
    expect(first.result.current.inbox.preview).toBe("Coordinator: Three");
    first.unmount();
  });

  it("shares card-own preferences across consumers and executes commands separately from facts", () => {
    vi.mocked(useBundledBoardIntegration).mockReturnValue(undefined);
    vi.stubGlobal("lensElectron", { localShells: false });
    const harness = makeStoresHarness();

    const cardHook = renderHook(() => useChatHeaderCard(harness.ui, makeTarget()));
    const otherConsumer = renderHook(() => useChatHeaderCardPreferences(LANE_KEY));

    expect(cardHook.result.current.tickets).toEqual({ available: false });
    expect(cardHook.result.current.shell.offered).toBe(false);
    expect(otherConsumer.result.current.pinned).toBe(false);

    act(() => {
      cardHook.result.current.prefActions.setExpanded(true);
      cardHook.result.current.prefActions.togglePinned();
    });

    expect(otherConsumer.result.current).toMatchObject({ expanded: true, pinned: true });

    // Commands live apart from facts and execute cleanly.
    const openInboxSpy = vi.fn();
    const removeInbox = registerInboxOpener("session-primary", openInboxSpy);
    const openTicketSpy = vi.fn(() => "rail" as const);
    const removeTicket = registerTicketOpener(openTicketSpy);
    try {
      openChatInbox("session-primary");
      expect(openInboxSpy).toHaveBeenCalledTimes(1);

      const anchor = document.createElement("button");
      openChatTicket(
        harness.ui,
        { id: "item-1", ref: "WORK-1", title: "Task", active: true },
        anchor,
      );
      expect(openTicketSpy).toHaveBeenCalledWith("item-1", "rail", anchor, undefined);

      openChatProfile(harness.ui, makeTarget());
      expect(harness.openSurface).toHaveBeenCalledWith(
        "nexus",
        expect.objectContaining({ view: "profile", agentId: "agent-primary" }),
        { title: "Nexus" },
      );

      openChatBrief(harness.ui, makeTarget());
      expect(harness.openAgentBrief).toHaveBeenCalledWith(
        "Builder",
        expect.objectContaining({ agentId: "agent-primary", sessionId: "session-primary" }),
      );
    } finally {
      removeInbox();
      removeTicket();
    }
  });

  it("reports loading across every consumer while tickets have not been read yet", () => {
    const refresh = vi.fn(() => new Promise(() => undefined));
    const actionItems = {
      getSnapshot: () => undefined,
      subscribe: () => () => undefined,
      refresh,
      readStatus: () => undefined,
    };
    vi.mocked(useBundledBoardIntegration).mockReturnValue({ actionItems } as never);
    const harness = makeStoresHarness();

    const first = renderHook(() => useChatHeaderCard(harness.ui, makeTarget()));
    const second = renderHook(() => useChatHeaderCard(harness.ui, makeTarget()));
    expect(first.result.current.tickets).toMatchObject({ available: true, status: "loading" });
    expect(second.result.current.tickets).toMatchObject({ available: true, status: "loading" });
    expect(refresh).toHaveBeenCalledTimes(1);
    first.unmount();
    second.unmount();
  });

  it("stays unavailable after a failed ticket read and retries on reopen instead of claiming empty ready", async () => {
    let shouldFail = true;
    let snapshot: Array<Record<string, unknown>> | undefined;
    const listeners = new Set<() => void>();
    const refresh = vi.fn(async () => {
      if (shouldFail) throw new Error("away");
      snapshot = [
        {
          id: "item-1",
          ref: "WORK-1",
          title: "Recovered ticket",
          status: "in_progress",
          updatedAt: 50,
          assignee: { id: "agent-primary" },
          egregoreProjectId: "project-a",
        },
      ];
      for (const listener of listeners) listener();
      return snapshot;
    });
    const actionItems = {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      refresh,
      readStatus: () => undefined,
    };
    vi.mocked(useBundledBoardIntegration).mockReturnValue({ actionItems } as never);
    const harness = makeStoresHarness();

    const first = renderHook(() => useChatHeaderCard(harness.ui, makeTarget()));
    await act(async () => undefined);
    expect(first.result.current.tickets).toMatchObject({ available: true, status: "unavailable" });
    first.unmount();

    // Reopening retries the failed read; while failing it must never claim ready.
    const second = renderHook(() => useChatHeaderCard(harness.ui, makeTarget()));
    await act(async () => undefined);
    expect(second.result.current.tickets).not.toMatchObject({ status: "ready" });
    expect(second.result.current.tickets).toMatchObject({ available: true, status: "unavailable" });
    expect(refresh).toHaveBeenCalledTimes(2);
    second.unmount();

    // Once the source recovers on a later reopen, it transitions to ready with rows.
    shouldFail = false;
    const third = renderHook(() => useChatHeaderCard(harness.ui, makeTarget()));
    await act(async () => undefined);
    expect(third.result.current.tickets).toMatchObject({ available: true, status: "ready" });
    if (third.result.current.tickets.available) {
      expect(third.result.current.tickets.items.map((item) => item.ref)).toEqual(["WORK-1"]);
    }
    third.unmount();
  });

  it("never binds a vanished agent by name when another agent shares that name", () => {
    vi.mocked(useBundledBoardIntegration).mockReturnValue(undefined);
    const harness = makeStoresHarness({
      members: [
        {
          agentId: "agent-other",
          name: "Builder",
          agent: "claude",
          sessionId: "session-other",
          role: null,
          presence: "busy",
          currentWork: "Something else",
        } as NexusMember,
      ],
    });
    const { result } = renderHook(() => useChatHeaderCard(harness.ui, makeTarget()));
    expect(result.current.agent.agentId).toBe("agent-primary");
    expect(result.current.agent.currentWork).toBeNull();
    expect(result.current.agent.status.tone).toBe("unknown");
  });

  it("does not re-render or rescan inbox on streamed agent text deltas", () => {
    vi.mocked(useBundledBoardIntegration).mockReturnValue(undefined);
    const stream = new NexusSessionStreamStore();
    const harness = makeStoresHarness();
    const uiWithRealStream = {
      ...harness.ui,
      sessionStream: stream,
    } as unknown as NexusUi;

    let renders = 0;
    function Probe() {
      renders += 1;
      const view = useChatHeaderCard(uiWithRealStream, makeTarget());
      return <div>{view.inbox.count}</div>;
    }

    render(<Probe />);
    expect(renders).toBe(1);
    expect(stream.getInboxRevision(LANE_KEY)).toBe(0);

    // Seed an agent reply row and stream text deltas: inbox revision and card renders stay flat.
    act(() => {
      stream.apply({
        session: LANE_KEY,
        op: "upsert",
        row: { id: "reply-1", role: "agent", when: 1_000, text: "Hello" },
      });
      stream.apply({
        session: LANE_KEY,
        op: "append_text",
        rowId: "reply-1",
        delta: " world",
      });
      stream.apply({
        session: LANE_KEY,
        op: "append_text",
        rowId: "reply-1",
        delta: "!",
      });
    });
    expect(stream.getInboxRevision(LANE_KEY)).toBe(0);
    expect(renders).toBe(1);

    // Pushing an actual Nexus delivery bumps inbox revision and updates the card once.
    act(() => {
      stream.apply({
        session: LANE_KEY,
        op: "upsert",
        row: {
          id: "deliv-1",
          role: "operator",
          when: 2_000,
          text: '<nexus from="Reviewer" kind="agent" scope="dm" id="m_99">Check this</nexus>',
        },
      });
    });
    expect(stream.getInboxRevision(LANE_KEY)).toBe(1);
    expect(renders).toBe(2);
  });
});
