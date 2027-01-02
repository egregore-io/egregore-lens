// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelLanes } from "../../plugins/lens.nexus/ui/channelHistoryLane";

describe("phone Reconnecting… indicator and open chat resume", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    document.body.innerHTML = "";
    document.head.innerHTML = "";
    delete document.documentElement.dataset.lensMobile;
    delete document.documentElement.dataset.lensPhone;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows a calm 'Reconnecting…' status bar immediately on disconnect and hides it on reconnect", async () => {
    let status: "connecting" | "connected" | "reconnecting" | "disconnected" = "connecting";
    const listeners = new Set<() => void>();
    const setStatus = (next: typeof status) => {
      status = next;
      for (const fn of listeners) fn();
    };

    vi.doMock("@/runtime/mobile", () => ({
      getMobileConnectionStatus: () => status,
      getMobileConnectionDetail: () => ({ status, offline: false, refused: false }),
      hasInterruptedSend: () => false,
      installMobileTransport: () => Promise.resolve(),
      isMobileAuthRequired: () => false,
      retryMobileConnection: vi.fn(),
      subscribeMobileConnection: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    }));
    vi.doMock("./phoneViewport", () => ({ installPhoneViewport: vi.fn() }));

    const { connectWorkbench } = await import("./mobileEntry");
    await connectWorkbench();

    const bar = document.body.querySelector<HTMLElement>("aside.lens-connection");
    expect(bar).toBeTruthy();
    const message = bar!.querySelector<HTMLElement>("span")!;

    setStatus("connected");
    expect(bar!.hidden).toBe(true);

    // On disconnect -> reconnecting: visible immediately with "Reconnecting…" (no 2.5s delay, not hidden).
    setStatus("reconnecting");
    expect(bar!.hidden).toBe(false);
    expect(bar!.dataset.state).toBe("reconnecting");
    expect(message.hidden).toBe(false);
    expect(message.textContent).toBe("Your phone lost its connection, trying again");

    // on reconnect it says Connected briefly, then hides.
    setStatus("connected");
    expect(message.textContent).toBe("Connected");
    expect(bar!.hidden).toBe(false);
    vi.advanceTimersByTime(3000);
    expect(bar!.hidden).toBe(true);
  });

  it("ChannelLanes.syncAll catches up missed messages on reconnect with zero duplicates", async () => {
    let serverEntries = [
      { messageId: "m1", from: "verifier", body: "before drop", when: 1000 },
    ];
    let rev = 1;
    const lanes = new ChannelLanes({
      cached: async () => [],
      sync: async (_name, gatewayUrl) => ({
        gatewayUrl,
        mode: "replace",
        entries: [...serverEntries],
      }),
      before: async (_name, gatewayUrl) => ({ gatewayUrl, entries: [], hasBefore: false }),
      revision: () => rev,
      entryKey: (e) => String(e.messageId ?? ""),
    });

    const lane = lanes.lane("http://127.0.0.1:4100", "general");
    await lane.open();
    expect(lane.getSnapshot().entries.map(e => e.messageId)).toEqual(["m1"]);

    // While disconnected, a new message arrives on the server.
    serverEntries = [
      { messageId: "m1", from: "verifier", body: "before drop", when: 1000 },
      { messageId: "m2", from: "triage", body: "arrived during outage", when: 2000 },
    ];
    rev = 2;

    // Reconnect triggers syncAll(): catches up m2 without duplicating m1.
    lanes.syncAll();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(lane.getSnapshot().entries.map(e => e.messageId)).toEqual(["m1", "m2"]);

    // Repeated syncAll() remains strictly idempotent (zero duplicates).
    lanes.syncAll();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(lane.getSnapshot().entries.map(e => e.messageId)).toEqual(["m1", "m2"]);
  });

  it("NexusUi resumes an open agent chat on mobile reconnect after transient disconnect cooldown with zero lost or duplicated messages", async () => {
    let mobileStatus: "connecting" | "connected" | "reconnecting" | "disconnected" = "connected";
    const mobileListeners = new Set<() => void>();
    const setMobileStatus = (next: typeof mobileStatus) => {
      mobileStatus = next;
      for (const fn of mobileListeners) fn();
    };

    vi.doMock("@/runtime/mobile", () => ({
      getMobileConnectionStatus: () => mobileStatus,
      hasMobileBridge: () => true,
      hasInterruptedSend: () => false,
      installMobileTransport: () => Promise.resolve(),
      isMobileAuthRequired: () => false,
      retryMobileConnection: vi.fn(),
      subscribeMobileConnection: (fn: () => void) => {
        mobileListeners.add(fn);
        return () => mobileListeners.delete(fn);
      },
    }));

    const { NexusUi } = await import("../../plugins/lens.nexus/ui/runtime");
    const gateway = "http://gateway";
    const target = { agentId: "a_one", sessionId: "s_one" };
    let transcriptEvents = [
      { id: "msg-1", role: "agent", text: "before drop", when: 1000, seq: 1 },
    ];
    let revision = 1;
    let disconnectTranscript = false;

    const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}): Promise<unknown> => {
      if (verb === "status") return { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway" };
      if (verb === "members") return { members: [{ name: "one", ...target, agent: "codex", presence: "online" }] };
      if (verb === "threads") return { threads: [] };
      if (verb === "queue_snapshot") return { sessionId: args.sessionId, commands: [] };
      if (verb === "observe_tail") return { events: [], turnActive: false, activityLive: false };
      if (verb === "session_transcript") {
        if (disconnectTranscript) {
          throw Object.assign(new Error("Lens disconnected."), { code: "LENS_DISCONNECTED" });
        }
        return {
          events: transcriptEvents,
          head: { root_id: "file", revision },
          cursors: {},
          has_before: false,
          has_after: false,
          recording_warning: null,
        };
      }
      return {};
    });

    const ctx = {
      backend: { invoke },
      fail: vi.fn(),
      events: { on: () => () => {} },
      storage: { get: (_k: string, fallback: unknown) => fallback, set: async () => {} },
    } as never;

    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      ui.retainSessionObserver("one", target.sessionId, target);
      await ui.bootstrapSession("one", target.sessionId, true, target);
      expect(ui.sessionConversationRows("one", "me", target).map(r => r.body)).toEqual(["before drop"]);

      // Simulate relay drop + a failed history read during outage + a new message arriving while disconnected.
      disconnectTranscript = true;
      setMobileStatus("reconnecting");
      transcriptEvents = [
        { id: "msg-1", role: "agent", text: "before drop", when: 1000, seq: 1 },
        { id: "msg-2", role: "agent", text: "arrived during outage", when: 2000, seq: 2 },
      ];
      revision = 2;

      // Relay restores -> mobile transitions reconnecting -> connected; chat auto-resumes with no manual refresh.
      disconnectTranscript = false;
      setMobileStatus("connected");
      await vi.advanceTimersByTimeAsync(50);

      const bodies = ui.sessionConversationRows("one", "me", target).map(r => r.body);
      expect(bodies).toEqual(["before drop", "arrived during outage"]);
    } finally {
      ui.dispose();
    }
  });
});
