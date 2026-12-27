// @vitest-environment jsdom
// Chats stay visible during a Gateway restart (desktop and phone):
// local cache of the last K messages, marked as cached while offline/loading,
// then reconciled cleanly by message id with zero duplicates, zero reordering,
// and edits/deletes applied.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileDisconnect } from "@/lib/mobileDisconnect";
import type { NexusConversationRow } from "./chatContract";
import {
  LOCAL_CHAT_CACHE_LIMIT,
  LocalChatCache,
  conversationCacheKey,
  reconcileCachedConversationRows,
} from "./localChatCache";
import type { NexusStatus } from "./model";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { makeConversation } from "./components/Conversation";

const mobileState = vi.hoisted(() => ({
  bridge: false,
  status: "connected" as "connecting" | "connected" | "reconnecting" | "disconnected",
  listeners: new Set<() => void>(),
  phoneCacheActive: false,
  phoneStore: new Map<string, unknown>(),
}));

vi.mock("@/runtime/mobile", () => ({
  hasMobileBridge: () => mobileState.bridge,
  getMobileConnectionStatus: () => mobileState.status,
  subscribeMobileConnection: (listener: () => void) => {
    mobileState.listeners.add(listener);
    return () => {
      mobileState.listeners.delete(listener);
    };
  },
}));

vi.mock("@/lib/phoneCache", () => ({
  phoneCacheActive: () => mobileState.phoneCacheActive,
  phoneRead: async <T,>(key: string): Promise<T | undefined> =>
    mobileState.phoneStore.get(key) as T | undefined,
  phoneWrite: async (key: string, value: unknown): Promise<void> => {
    if (value === undefined) mobileState.phoneStore.delete(key);
    else mobileState.phoneStore.set(key, value);
  },
  subscribePhoneCacheReset: () => () => {},
}));

const gateway = "http://127.0.0.1:4100";
const authority = { agentId: "a_checker", sessionId: "s_checker", gatewayUrl: gateway };
const member = { ...authority, name: "checker", agent: "claude", presence: "online" };
const baseViewer: NexusStatus = {
  configured: true,
  connected: true,
  gatewayUrl: gateway,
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
  mobileState.bridge = false;
  mobileState.status = "connected";
  mobileState.listeners.clear();
  mobileState.phoneCacheActive = false;
  mobileState.phoneStore.clear();
  vi.useRealTimers();
});

function row(id: string, body: string, when = 1, author = "checker"): NexusConversationRow {
  return {
    key: `row:${id}`,
    messageId: id,
    author,
    authorKind: author === "principal" ? "human" : "agent",
    sessionId: null,
    mine: author === "principal",
    body,
    when,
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

vi.mock("@/ui/features/chat/ChatPanel", () => ({
  ChatPanel: ({
    contract,
    header,
    composer,
  }: {
    contract: { messages?: Array<{ id: string; body: string }> };
    header?: React.ReactNode;
    composer?: React.ReactNode;
  }) => (
    <div data-testid="mock-chat-panel" data-has-composer={composer != null ? "true" : "false"}>
      {header}
      <ul data-testid="mock-chat-messages">
        {(contract?.messages ?? []).map((msg) => (
          <li key={msg.id} data-testid="mock-chat-message">
            {msg.body}
          </li>
        ))}
      </ul>
    </div>
  ),
}));

function createHarness() {
  const diskCache = new Map<string, Record<string, unknown>>();
  let status: NexusStatus = { ...baseViewer };
  let sessionEvents = [streamEvent("m1", "hello from checker", 1), streamEvent("m2", "second message", 2)];
  let dmEntries = [
    { messageId: "dm-1", from: "checker", when: 1, body: "dm first" },
    { messageId: "dm-2", from: "principal", when: 2, body: "dm reply" },
  ];
  let threadEntries = [
    { messageId: "th-1", from: "checker", when: 1, body: "channel hello" },
    { messageId: "th-2", from: "coordinator", when: 2, body: "channel update" },
  ];
  let gatewayDown = false;
  let mobileDisconnectError = false;
  let delayDm: Promise<void> | null = null;

  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    if (verb === "chat_cache_read") {
      const key = `${args.expectedGatewayUrl}\0${args.kind}\0${args.conversationKey}`;
      return diskCache.get(key) ?? null;
    }
    if (verb === "chat_cache_write") {
      const key = `${args.expectedGatewayUrl}\0${args.kind}\0${args.conversationKey}`;
      const list = Array.isArray(args.messages) ? args.messages.slice(-LOCAL_CHAT_CACHE_LIMIT) : [];
      diskCache.set(key, {
        cached: true,
        kind: args.kind,
        conversationKey: args.conversationKey,
        target: args.target,
        agentId: args.agentId ?? null,
        sessionId: args.sessionId ?? null,
        updatedAt: Date.now(),
        viewer: {
          gatewayUrl: gateway,
          localOperatorName: status.localOperatorName ?? "principal",
          localOperatorProject: status.localOperatorProject ?? "default",
        },
        messages: list,
      });
      return { ok: true, storedCount: list.length };
    }
    if (verb === "chat_cache_clear") {
      diskCache.clear();
      return { ok: true, cleared: 1 };
    }
    if (mobileDisconnectError) {
      throw new MobileDisconnect(true);
    }
    if (verb === "status") {
      if (gatewayDown) {
        return {
          configured: false,
          connected: false,
          offlineGatewayUrl: gateway,
          error: "no healthy nexus gateway — candidates tried: discovery: http://127.0.0.1:4100 (stale — pid not alive)",
        };
      }
      return status;
    }
    if (gatewayDown) {
      throw new Error(`nexus gateway unreachable at ${gateway}: connection refused`);
    }
    if (verb === "members") return { members: [member] };
    if (verb === "threads") return { threads: [{ name: "general", threadId: "th_general", members: [] }] };
    if (verb === "runtimes") return { runtimes: [] };
    if (verb === "channel_roster") return { members: [member] };
    if (verb === "queue_snapshot") return { sessionId: authority.sessionId, commands: [] };
    if (verb === "submission_recovery") {
      return { sessionId: authority.sessionId, sourceGeneration: status.sourceGeneration, entries: [], dismissed: [] };
    }
    if (verb === "observe_tail") {
      return { live: true, events: [], sourceGeneration: status.sourceGeneration };
    }
    if (verb === "session_transcript") {
      return {
        mode: "replace",
        events: sessionEvents,
        head: { root_id: "root-1", revision: sessionEvents.length },
        cursors: { before: null, after: { row_id: `c-${sessionEvents.length}` } },
        has_before: false,
        has_after: false,
      };
    }
    if (verb === "dm_history") {
      if (delayDm) await delayDm;
      return { entries: dmEntries };
    }
    if (verb === "thread_history") {
      return { gatewayUrl: gateway, mode: "replace", entries: threadEntries };
    }
    if (verb === "thread_history_cached" || verb === "session_transcript_cached") {
      return null;
    }
    return {};
  });

  const ui = new NexusUi({
    backend: { invoke },
    chatPlane: makeChatPlane(),
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    events: { on: () => () => {} },
    nav: { openSurface: vi.fn() },
    fail: vi.fn(),
  } as unknown as PluginContext);
  uis.push(ui);

  return {
    ui,
    invoke,
    diskCache,
    setStatus: (next: NexusStatus) => { status = next; },
    setGatewayDown: (down: boolean) => { gatewayDown = down; },
    setMobileDisconnect: (flag: boolean) => { mobileDisconnectError = flag; },
    setSessionEvents: (events: ReturnType<typeof streamEvent>[]) => { sessionEvents = events; },
    setDmEntries: (entries: typeof dmEntries) => { dmEntries = entries; },
    setThreadEntries: (entries: typeof threadEntries) => { threadEntries = entries; },
    setDelayDm: (p: Promise<void> | null) => { delayDm = p; },
  };
}

describe("local chat cache and reconciliation", () => {
  it("reconciles by message id with zero duplicates, preserved order, edits and deletes", () => {
    const cached = [
      row("m1", "first", 1),
      row("m2", "second-cached", 2),
      row("m3", "deleted-upstream", 3),
    ];
    const live = [
      row("m1", "first", 1),
      row("m2", "second-corrected", 2),
      row("m2", "second-corrected", 2),
      row("m4", "new-after-restart", 4),
    ];
    const reconciled = reconcileCachedConversationRows(cached, live, { mode: "replace" });
    expect(reconciled.map((r) => [r.messageId, r.body])).toEqual([
      ["m1", "first"],
      ["m2", "second-corrected"],
      ["m4", "new-after-restart"],
    ]);
    // Unchanged row preserves object identity.
    expect(reconciled[0]).toBe(cached[0]);
  });

  it("caps stored messages at K=50 and evicts oldest conversations under LRU bounds", () => {
    const cache = new LocalChatCache(null, {
      limit: 50,
      maxConversations: 2,
      writeDebounceMs: 0,
    });
    const viewer = {
      gatewayUrl: gateway,
      localOperatorName: "principal",
      localOperatorProject: "default",
    };
    const rows = Array.from({ length: 70 }, (_, idx) => row(`m${idx}`, `msg ${idx}`, idx));
    cache.write(viewer, { mode: "thread", target: "t1" }, rows, { immediate: true });
    const peeked = cache.peek(viewer, { mode: "thread", target: "t1" });
    expect(peeked?.messages).toHaveLength(50);
    expect(peeked?.messages[0]?.messageId).toBe("m20");
    expect(peeked?.messages[49]?.messageId).toBe("m69");

    // Adding t2 and t3 evicts LRU t1.
    cache.write(viewer, { mode: "thread", target: "t2" }, [row("a", "a")], { immediate: true });
    cache.write(viewer, { mode: "thread", target: "t3" }, [row("b", "b")], { immediate: true });
    expect(cache.peek(viewer, { mode: "thread", target: "t1" })).toBeNull();
    expect(cache.peek(viewer, { mode: "thread", target: "t3" })?.messages).toHaveLength(1);
    cache.dispose();
  });

  it("Desktop acceptance: open session chat stays visible during Gateway restart (with sourceGeneration rotation), marked cached, then reconciles with no duplicates", async () => {
    const h = createHarness();
    await h.ui.store.refresh();

    const Conversation = makeConversation(h.ui);
    render(
      <Conversation
        params={{ mode: "session", target: "checker", ...authority }}
        active
        updateParams={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId("mock-chat-message").map((n) => n.textContent)).toEqual([
        "hello from checker",
        "second message",
      ]);
    });
    expect(screen.queryByTestId("nexus-cached-history-banner")).toBeNull();

    // Restart the Gateway (process goes offline, then returns with a NEW sourceGeneration).
    h.setGatewayDown(true);
    await act(async () => {
      await h.ui.store.refresh();
    });

    expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);
    // Messages stay visible throughout the restart and are clearly marked as cached.
    expect(screen.getAllByTestId("mock-chat-message").map((n) => n.textContent)).toEqual([
      "hello from checker",
      "second message",
    ]);
    expect(screen.getByTestId("nexus-cached-history-banner").textContent).toMatch(/Cached/i);
    // desktop has no phone link to wait for: the cached chat stays read-only.
    expect(screen.getByTestId("mock-chat-panel").dataset.hasComposer).toBe("false");

    // Gateway comes back with a rotated sourceGeneration ("gen-2"), one edited message, and one new message.
    h.setGatewayDown(false);
    h.setStatus({ ...baseViewer, sourceGeneration: "gen-2" });
    h.setSessionEvents([
      streamEvent("m1", "hello from checker", 1),
      streamEvent("m2", "second message (edited)", 2),
      streamEvent("m3", "reply after restart", 3),
    ]);
    await act(async () => {
      await h.ui.store.refresh();
    });

    expect(h.ui.store.getSnapshot().gatewayOffline).toBe(false);
    await waitFor(() => {
      expect(screen.getAllByTestId("mock-chat-message").map((n) => n.textContent)).toEqual([
        "hello from checker",
        "second message (edited)",
        "reply after restart",
      ]);
    });
    // Cached badge clears once reconciled with live history.
    expect(screen.queryByTestId("nexus-cached-history-banner")).toBeNull();
  });

  it("Desktop DM acceptance: cached DM shows instantly on open (marked cached), stays visible during Gateway restart, and reconciles edits/deletes on recovery", async () => {
    const h = createHarness();
    // Pre-populate Lens's own disk cache (simulating a previously opened DM).
    const dmKey = conversationCacheKey({ mode: "dm", target: "checker", agentId: authority.agentId });
    h.diskCache.set(`${gateway}\0dm\0${dmKey}`, {
      cached: true,
      kind: "dm",
      conversationKey: dmKey,
      target: "checker",
      agentId: authority.agentId,
      updatedAt: Date.now() - 5000,
      viewer: { gatewayUrl: gateway, localOperatorName: "principal", localOperatorProject: "default" },
      messages: [
        row("dm-1", "dm cached old", 1, "checker"),
        row("dm-deleted", "deleted while offline", 2, "checker"),
      ],
    });

    await h.ui.store.refresh();
    let releaseDm!: () => void;
    h.setDelayDm(new Promise<void>((resolve) => { releaseDm = resolve; }));

    const Conversation = makeConversation(h.ui);
    render(
      <Conversation
        params={{ mode: "dm", target: "checker", gatewayUrl: gateway }}
        active
        updateParams={() => {}}
      />,
    );

    // Paints cached messages immediately while live dm_history is in flight, marked as cached.
    await waitFor(() => {
      expect(screen.getAllByTestId("mock-chat-message").map((n) => n.textContent)).toEqual([
        "dm cached old",
        "deleted while offline",
      ]);
    });
    expect(screen.getByTestId("nexus-cached-history-banner").textContent).toMatch(/Cached/i);

    // Live DM history resolves: dm-1 edited, dm-deleted removed, dm-2 added.
    h.setDmEntries([
      { messageId: "dm-1", from: "checker", when: 1, body: "dm live corrected" },
      { messageId: "dm-2", from: "principal", when: 3, body: "dm reply" },
    ]);
    await act(async () => {
      releaseDm();
    });
    await waitFor(() => {
      expect(screen.getAllByTestId("mock-chat-message").map((n) => n.textContent)).toEqual([
        "dm live corrected",
        "dm reply",
      ]);
    });
    expect(screen.queryByTestId("nexus-cached-history-banner")).toBeNull();

    // Gateway restarts while DM is open -> DM stays visible (never blanks) & marked cached.
    h.setDelayDm(null);
    h.setGatewayDown(true);
    await act(async () => {
      await h.ui.store.refresh();
    });
    expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);
    expect(screen.getAllByTestId("mock-chat-message").map((n) => n.textContent)).toEqual([
      "dm live corrected",
      "dm reply",
    ]);
    expect(screen.getByTestId("nexus-cached-history-banner").textContent).toMatch(/Cached/i);

    // Gateway comes back -> DM automatically reconciles with new message, zero duplicates.
    h.setGatewayDown(false);
    h.setStatus({ ...baseViewer, sourceGeneration: "gen-2" });
    h.setDmEntries([
      { messageId: "dm-1", from: "checker", when: 1, body: "dm live corrected" },
      { messageId: "dm-2", from: "principal", when: 3, body: "dm reply" },
      { messageId: "dm-3", from: "checker", when: 4, body: "back online" },
    ]);
    await act(async () => {
      await h.ui.store.refresh();
    });
    await waitFor(() => {
      expect(screen.getAllByTestId("mock-chat-message").map((n) => n.textContent)).toEqual([
        "dm live corrected",
        "dm reply",
        "back online",
      ]);
    });
    expect(screen.queryByTestId("nexus-cached-history-banner")).toBeNull();
  });

  it("Phone acceptance: open chat stays visible across Gateway restart / mobile WebSocket disconnect, marked cached, then reconciles with no duplicates", async () => {
    mobileState.bridge = true;
    mobileState.phoneCacheActive = true;
    mobileState.status = "connected";

    const h = createHarness();
    await h.ui.store.refresh();

    const Conversation = makeConversation(h.ui);
    render(
      <Conversation
        params={{ mode: "thread", target: "general", gatewayUrl: gateway }}
        active
        updateParams={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId("mock-chat-message").map((n) => n.textContent)).toEqual([
        "channel hello",
        "channel update",
      ]);
    });
    expect(screen.queryByTestId("nexus-cached-history-banner")).toBeNull();

    // Gateway restarts -> phone WebSocket drops into "reconnecting" & invokes reject with MobileDisconnect.
    h.setMobileDisconnect(true);
    await act(async () => {
      mobileState.status = "reconnecting";
      for (const listener of mobileState.listeners) listener();
    });
    // Even if a store refresh fires during the disconnect, MobileDisconnect never blanks the chat.
    await act(async () => {
      await h.ui.store.refresh();
    });
    expect(h.ui.store.getSnapshot().gatewayOffline).toBe(true);
    expect(screen.getAllByTestId("mock-chat-message").map((n) => n.textContent)).toEqual([
      "channel hello",
      "channel update",
    ]);
    expect(screen.getByTestId("nexus-cached-history-banner").textContent).toMatch(/Cached/i);
    // the cached chat keeps its composer while the phone reconnects, so Send can hold.
    expect(screen.getByTestId("mock-chat-panel").dataset.hasComposer).toBe("true");

    // Gateway recovers -> phone WebSocket reconnects -> reconciles cleanly with no duplicates.
    h.setMobileDisconnect(false);
    h.setStatus({ ...baseViewer, sourceGeneration: "gen-phone-2" });
    h.setThreadEntries([
      { messageId: "th-1", from: "checker", when: 1, body: "channel hello" },
      { messageId: "th-2", from: "coordinator", when: 2, body: "channel update" },
      { messageId: "th-3", from: "checker", when: 3, body: "post-restart channel msg" },
    ]);
    await act(async () => {
      mobileState.status = "connected";
      for (const listener of mobileState.listeners) listener();
    });

    await waitFor(() => {
      expect(h.ui.store.getSnapshot().gatewayOffline).toBe(false);
      expect(screen.getAllByTestId("mock-chat-message").map((n) => n.textContent)).toEqual([
        "channel hello",
        "channel update",
        "post-restart channel msg",
      ]);
    });
    expect(screen.queryByTestId("nexus-cached-history-banner")).toBeNull();
  });
});
