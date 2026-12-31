// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { PluginContext } from "./plugin-api";
import { NexusUi, type NexusSessionLaneAuthority } from "./runtime";
import { SessionOutgoingRows } from "./sessionOutgoing";
import type { NexusConversationRow } from "./chatContract";
import { makeConversation } from "./components/Conversation";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const GATEWAY = "http://127.0.0.1:4100";
const AUTHORITY: NexusSessionLaneAuthority = {
  agentId: "a_planner",
  sessionId: "s_planner",
};

function savedUserInput(revision: number, clientMessageId: string, text: string) {
  const id = `nexus-hook:v1:rev-${revision}`;
  const document = { kind: "user_input", data: { clientMessageId, text } };
  return {
    id,
    occurrenceId: id,
    messageId: null,
    role: "evidence",
    when: 0,
    tool: null,
    text: `Saved evidence · user_input\n${JSON.stringify({ document })}`,
    evidence: {
      binding: { gateway: GATEWAY, ...AUTHORITY },
      recordingId: "rec-planner",
      nativeVersion: {
        fileIdentity: "root-1",
        branchId: "main",
        revision,
      },
      entry: {
        revision,
        ordinal: 0,
        branch_id: "main",
        record: {
          schema: "nexus.recording.hook.v1",
          kind: "nexus.recording.hook.v1",
          record_id: `rec-${revision}`,
          payload: {
            version: 1,
            binding: { gateway: GATEWAY, ...AUTHORITY },
            generation: "gen-1",
            event: {
              protocol: "nexus.agent-hook/v1",
              invocationId: `inv-${revision}`,
              binding: { ...AUTHORITY, runtimeId: AUTHORITY.sessionId },
              document,
            },
          },
        },
      },
      kind: "user_input",
    },
  };
}

describe("cursor_reset catch-up, transient hydrate recovery, reveal refresh, outgoing placement & withholding", () => {
  const instances: NexusUi[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    instances.splice(0).forEach((ui) => ui.dispose());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function setupHarness() {
    let savedEvents: unknown[] = [];
    let historyReadImpl: () => Promise<unknown> = async () => ({
      events: savedEvents,
      head: { root_id: "root-1", revision: savedEvents.length || 1 },
      cursors: {},
      has_before: false,
      has_after: false,
      recording_warning: null,
    });
    const listeners = new Map<string, (payload: unknown) => void>();
    const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}): Promise<unknown> => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: GATEWAY,
          recordingMode: "gateway",
          localOperatorName: "Supervisor",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [{ name: "planner", ...AUTHORITY, agent: "claude", presence: "online" }],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "queue_snapshot") return { sessionId: args.sessionId, commands: [] };
      if (verb === "observe_tail") {
        return { events: [], turnActive: false, activityLive: true, live: true };
      }
      if (verb === "session_transcript") return historyReadImpl();
      return {};
    });
    const fail = vi.fn();
    const ctx = {
      backend: { invoke },
      fail,
      events: {
        on: (stream: string, listener: (payload: unknown) => void) => {
          listeners.set(stream, listener);
          return () => { listeners.delete(stream); };
        },
      },
      storage: { get: (_k: string, fallback: unknown) => fallback, set: async () => {} },
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    instances.push(ui);
    const emit = (payload: unknown) => listeners.get("session-stream")?.(payload);
    const historyReads = () => invoke.mock.calls.filter(([v]) => v === "session_transcript");
    return {
      ui,
      invoke,
      fail,
      emit,
      historyReads,
      setSavedEvents: (ev: unknown[]) => { savedEvents = ev; },
      setHistoryImpl: (fn: () => Promise<unknown>) => { historyReadImpl = fn; },
    };
  }

  it("triggers saved history catch-up immediately on cursor_reset to heal missed live ranges", async () => {
    const { ui, emit, historyReads, setSavedEvents } = setupHarness();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("planner", AUTHORITY.sessionId, AUTHORITY);
    await ui.bootstrapSession("planner", AUTHORITY.sessionId, true, AUTHORITY);
    expect(historyReads()).toHaveLength(1);

    setSavedEvents([
      savedUserInput(14039, "lens:nexus:planner:mxn5lqz4:lvn7aa0v", "My messages don't render. Sometimes."),
    ]);
    emit({
      session: "planner",
      gateway: GATEWAY,
      agentId: AUTHORITY.agentId,
      runtimeSessionId: AUTHORITY.sessionId,
      op: "cursor_reset",
    });
    await vi.advanceTimersByTimeAsync(20);

    expect(historyReads()).toHaveLength(2);
    const rows = ui.sessionConversationRows("planner", "Supervisor", AUTHORITY);
    expect(rows.some((r) => r.mine && r.body.includes("My messages don't render. Sometimes."))).toBe(true);
    release();
  });

  it("recovers automatically after a transient hydrate error instead of wedging future pushes", async () => {
    const { ui, emit, fail, historyReads, setSavedEvents, setHistoryImpl } = setupHarness();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("planner", AUTHORITY.sessionId, AUTHORITY);

    setHistoryImpl(async () => {
      throw new Error("HTTP 503 Service Unavailable");
    });
    emit({
      session: "planner",
      gateway: GATEWAY,
      agentId: AUTHORITY.agentId,
      runtimeSessionId: AUTHORITY.sessionId,
      op: "transcript_updated",
      latestSeq: 1,
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(historyReads()).toHaveLength(1);
    expect(fail).not.toHaveBeenCalled();

    // During 2s transient backoff, duplicate pushes don't hot-loop.
    emit({
      session: "planner",
      gateway: GATEWAY,
      agentId: AUTHORITY.agentId,
      runtimeSessionId: AUTHORITY.sessionId,
      op: "transcript_updated",
      latestSeq: 2,
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(historyReads()).toHaveLength(1);

    // After transient backoff expires, the bounded auto-retry recovers cleanly
    // without waiting for another push, and subsequent pushes remain unwedged.
    setSavedEvents([savedUserInput(10, "cm-recovered", "Recovered after 503")]);
    setHistoryImpl(async () => ({
      events: [savedUserInput(10, "cm-recovered", "Recovered after 503")],
      head: { root_id: "root-1", revision: 10 },
      cursors: {},
      has_before: false,
      has_after: false,
      recording_warning: null,
    }));
    await vi.advanceTimersByTimeAsync(2_100);
    expect(historyReads()).toHaveLength(2);
    const recoveredRows = ui.sessionConversationRows("planner", "Supervisor", AUTHORITY);
    expect(recoveredRows.some((r) => r.mine && r.body === "Recovered after 503")).toBe(true);

    emit({
      session: "planner",
      gateway: GATEWAY,
      agentId: AUTHORITY.agentId,
      runtimeSessionId: AUTHORITY.sessionId,
      op: "transcript_updated",
      latestSeq: 3,
    });
    await vi.advanceTimersByTimeAsync(20);

    expect(historyReads()).toHaveLength(3);
    const rows = ui.sessionConversationRows("planner", "Supervisor", AUTHORITY);
    expect(rows.some((r) => r.mine && r.body === "Recovered after 503")).toBe(true);
    release();
  });

  it("refreshes a kept-mounted session lane when revealed via refreshSessionOnReveal", async () => {
    const { ui, historyReads, setSavedEvents } = setupHarness();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("planner", AUTHORITY.sessionId, AUTHORITY);
    await ui.bootstrapSession("planner", AUTHORITY.sessionId, true, AUTHORITY);
    expect(historyReads()).toHaveLength(1);

    setSavedEvents([savedUserInput(20, "cm-hidden", "Arrived while hidden")]);
    ui.refreshSessionOnReveal("planner", AUTHORITY);
    await vi.advanceTimersByTimeAsync(20);

    expect(historyReads()).toHaveLength(2);
    const rows = ui.sessionConversationRows("planner", "Supervisor", AUTHORITY);
    expect(rows.some((r) => r.mine && r.body === "Arrived while hidden")).toBe(true);
    release();
  });

  it("never splices an outgoing bubble above replayed live rows with newer reconnect timestamps", () => {
    const outgoing = new SessionOutgoingRows();
    const lane = "local|planner";
    const oldRow: NexusConversationRow = {
      key: "live-old-1",
      author: "planner",
      authorKind: "claude",
      sessionId: "s_planner",
      mine: false,
      body: "Earlier reply",
      when: 1000,
      messageId: "m-old-1",
    };

    vi.setSystemTime(2000);
    outgoing.begin(lane, {
      clientMessageId: "cm-sent-1",
      gateway: GATEWAY,
      agentId: AUTHORITY.agentId,
      sessionId: AUTHORITY.sessionId,
      text: "My sent message",
      canonical: [oldRow],
      isCurrent: () => true,
    });
    // while still "sending", lives in pendingAuxMessages, not transcript.
    expect(outgoing.pendingAuxMessages(lane).map((r) => r.clientMessageId)).toEqual(["cm-sent-1"]);
    expect(outgoing.pendingAuxMessages(lane)[0]?.dismissible).toBe(false);
    outgoing.confirmTier(lane, "cm-sent-1", "hook");

    // Simulate cursor-less reconnect replay: 20 historical live rows re-stamped with
    // when = 9000 (> local.when = 2000) and rotated keys/markers that no longer match anchors.
    const replayed: NexusConversationRow[] = Array.from({ length: 20 }, (_, i) => ({
      key: `replayed-${i}`,
      author: "planner",
      authorKind: "claude",
      sessionId: "s_planner",
      mine: false,
      body: `Replayed ${i}`,
      when: 9000 + i,
      occurrenceId: `nexus-occurrence:v1:replayed-${i}`,
    }));

    // 1. Before canonical echo arrives: must stay at the tail, NEVER spliced at index 0.
    const beforeEcho = outgoing.project(lane, replayed, "Supervisor");
    expect(beforeEcho.at(-1)?.clientMessageId).toBe("cm-sent-1");
    expect(beforeEcho.at(-1)?.body).toBe("My sent message");

    // A bare echo with a later arrival timestamp belongs after the replay.
    const withEcho: NexusConversationRow[] = [
      ...replayed.slice(0, 18),
      {
        key: "echo-row",
        author: "Supervisor",
        authorKind: "human",
        sessionId: "s_planner",
        mine: true,
        body: "My sent message",
        when: 9500,
        clientMessageId: "cm-sent-1",
      },
      ...replayed.slice(18),
    ];
    const bare = outgoing.project(lane, withEcho, "Supervisor");
    expect(bare.at(-1)?.clientMessageId).toBe("cm-sent-1");
    expect(bare).toHaveLength(replayed.length + 1);

    // A canonical position from the stream outranks the reconnect timestamps.
    withEcho[18]!.order = { kind: "arrival", tsMs: 9500, beforeAnchor: replayed[18]!.key, placeByOrder: true };
    const projectedWithEcho = outgoing.project(lane, withEcho, "Supervisor");
    expect(projectedWithEcho[18]?.clientMessageId).toBe("cm-sent-1");
    expect(projectedWithEcho.filter((r) => r.clientMessageId === "cm-sent-1")).toHaveLength(1);
  });

  it("does not withhold a canonical user row when sessionOutgoing was cleared and queue tray does not show it", async () => {
    const { ui, setSavedEvents } = setupHarness();
    const cid = "lens:nexus:planner:mxn5lqz4:claimed01";
    setSavedEvents([savedUserInput(30, cid, "Visible even without outgoing row")]);
    await ui.store.refresh();

    // Simulate a claimed command where sessionOutgoing was wiped (e.g. clearKeptSessions / other device)
    // and queueProjection no longer shows a tray item because the transcript already has the input.
    const key = ui.sessionLaneKey("planner", AUTHORITY);
    ui.sessionStream.apply({
      session: "planner",
      laneKey: key,
      runtimeSessionId: AUTHORITY.sessionId,
      op: "queue_transition",
      command: {
        commandId: "cmd_claimed_1",
        clientMessageId: cid,
        sessionId: AUTHORITY.sessionId,
        text: "Visible even without outgoing row",
        state: "claimed",
        createdAt: 1000,
        revision: 1,
        sequence: 1,
        correlationOwned: true,
      },
    });
    expect(ui.sessionOutgoing.hasProjected(key, cid)).toBe(false);

    const Conversation = makeConversation(ui);
    render(
      <Conversation
        params={{ mode: "session", target: "planner", ...AUTHORITY }}
        active
        close={() => {}}
        updateParams={() => {}}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30);
    });

    const bodyText = document.body.textContent ?? "";
    expect(bodyText).toContain("Visible even without outgoing row");
  });

  it("places an echoed outgoing message at its canonical position instead of yanking it back to a stale pre-turn anchor", () => {
    const outgoing = new SessionOutgoingRows();
    const lane = "local|Drafter";
    const runningTool: NexusConversationRow = {
      key: "tool-1",
      author: "Drafter",
      authorKind: "codex",
      sessionId: "s_drafter",
      mine: false,
      body: "",
      when: 1000,
      tool: { id: "call-1", name: "shell", status: "running", args: "{}", result: "" },
    };

    vi.setSystemTime(2000);
    outgoing.begin(lane, {
      clientMessageId: "cm-queued-1",
      gateway: GATEWAY,
      agentId: AUTHORITY.agentId,
      sessionId: "s_drafter",
      text: "Follow-up after turn",
      canonical: [runningTool],
      isCurrent: () => true,
    });
    outgoing.confirmTier(lane, "cm-queued-1", "hook");

    // The turn finishes with a reply, and only then does the harness consume the
    // follow-up at canonical index 2. Stale pre-turn anchor `call-1` must NOT
    // yank the echoed message back above `turnReply`.
    const turnReply: NexusConversationRow = {
      key: "reply-1",
      author: "Drafter",
      authorKind: "codex",
      sessionId: "s_drafter",
      mine: false,
      body: "Turn finished",
      when: 3000,
      messageId: "m-reply-1",
    };
    const echoedUser: NexusConversationRow = {
      key: "echo-1",
      author: "Supervisor",
      authorKind: "human",
      sessionId: "s_drafter",
      mine: true,
      body: "Follow-up after turn",
      when: 4000,
      clientMessageId: "cm-queued-1",
    };
    const projected = outgoing.project(lane, [runningTool, turnReply, echoedUser], "Supervisor");
    expect(projected.map((r) => r.key)).toEqual(["tool-1", "reply-1", "outgoing:cm-queued-1"]);
  });

  it("suppresses the local Sent transcript bubble while the same message is actively shown in the queue tray", () => {
    const outgoing = new SessionOutgoingRows();
    const lane = "local|Drafter";
    const prior: NexusConversationRow = {
      key: "reply-0",
      author: "Drafter",
      authorKind: "codex",
      sessionId: "s_drafter",
      mine: false,
      body: "Working",
      when: 1000,
      messageId: "m-reply-0",
    };

    vi.setSystemTime(2000);
    outgoing.begin(lane, {
      clientMessageId: "cm-tray-1",
      gateway: GATEWAY,
      agentId: AUTHORITY.agentId,
      sessionId: "s_drafter",
      text: "Queued follow-up",
      canonical: [prior],
      isCurrent: () => true,
    });
    // while "sending", lives in aux bar only; once confirmed "sent",
    // queue-tray suppression still hides the transcript bubble until dequeued.
    expect(outgoing.pendingAuxMessages(lane).map((r) => r.clientMessageId)).toEqual(["cm-tray-1"]);
    outgoing.confirmTier(lane, "cm-tray-1", "hook");

    const whileQueued = outgoing.project(
      lane,
      [prior],
      "Supervisor",
      undefined,
      new Set(["cm-tray-1"]),
    );
    expect(whileQueued.map((r) => r.key)).toEqual(["reply-0"]);

    const afterDequeued = outgoing.project(
      lane,
      [prior],
      "Supervisor",
      undefined,
      new Set(),
    );
    expect(afterDequeued.map((r) => r.key)).toEqual(["reply-0", "outgoing:cm-tray-1"]);
  });

  it("never dumps older delivered outgoing messages at the bottom when they scroll out of the live window on chat switch", () => {
    const outgoing = new SessionOutgoingRows();
    const lane = "local|Drafter";
    const oldAnchor: NexusConversationRow = {
      key: "old-reply-1153",
      author: "Drafter",
      authorKind: "codex",
      sessionId: "s_drafter",
      mine: false,
      body: "Reply at 11:53",
      when: 1000,
      messageId: "m-old-1153",
    };

    vi.setSystemTime(2000);
    outgoing.begin(lane, {
      clientMessageId: "cm-old-1",
      gateway: GATEWAY,
      agentId: AUTHORITY.agentId,
      sessionId: "s_drafter",
      text: "alright drafter what do you know about the rail",
      canonical: [oldAnchor],
      isCurrent: () => true,
    });
    outgoing.confirmRecorded(lane, "cm-old-1", "alright drafter what do you know about the rail");

    // Later (e.g. after switching chats), the bounded live window only holds
    // newer rows from 12:30; neither `old-reply-1153` nor `cm-old-1` is in it.
    const newerWindow: NexusConversationRow[] = [
      {
        key: "new-reply-1230",
        author: "Drafter",
        authorKind: "codex",
        sessionId: "s_drafter",
        mine: false,
        body: "Latest reply at 12:30",
        when: 9000,
        messageId: "m-new-1230",
      },
    ];
    const projected = outgoing.project(lane, newerWindow, "Supervisor");
    expect(projected.map((r) => r.key)).toEqual(["new-reply-1230"]);
  });
});
