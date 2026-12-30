// @vitest-environment jsdom
// pressing Stop must preserve the order Operator typed messages in
// (an interrupted prompt must never jump below a newer prompt), and resending
// an interrupted prompt explicitly must reuse/collapse
// into the same row, never rendering a duplicate.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeConversation } from "./components/Conversation";
import { resetNexusStatusCacheForTest } from "./nexusStatusCache";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import { NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn } from "./recordingEvidence";
import type { NexusQueueCommand, NexusStreamRow } from "./sessionStreamStore";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const GW = "http://127.0.0.1:4100";
const AGENT_IDS = {
  agentId: "a_s_planner",
  sessionId: "s_planner",
};
const AUTHORITY = {
  ...AGENT_IDS,
  gatewayUrl: GW,
};
const STATUS_CONNECTED = {
  configured: true,
  connected: true,
  writeAuthenticated: true,
  gatewayUrl: GW,
  recordingMode: "gateway" as const,
  localOperatorName: "Supervisor",
  localOperatorProject: "egregore",
  sourceGeneration: "gen-stop-order",
};
const AGENT_MEMBER = {
  name: "planner",
  ...AGENT_IDS,
  agent: "claude",
  role: "agent",
  presence: "online",
  currentWork: null,
};

const disposers: Array<() => void> = [];
const instances: NexusUi[] = [];

beforeEach(() => {
  window.localStorage.clear();
  resetNexusStatusCacheForTest();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  disposers.push(
    registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn),
  );
});

afterEach(() => {
  cleanup();
  for (const ui of instances.splice(0)) ui.dispose();
  for (const dispose of disposers.splice(0)) dispose();
  resetNexusStatusCacheForTest();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function savedHookEvent(
  revision: number,
  document: { kind: string; data: Record<string, unknown> },
  when = revision * 1000,
): NexusStreamRow {
  const id = `nexus-hook:v1:rev-${revision}`;
  return {
    id,
    occurrenceId: id,
    messageId: null,
    role: "evidence",
    when,
    tool: null,
    text: `Saved evidence · ${document.kind}\n${JSON.stringify({ document })}`,
    evidence: {
      binding: { gateway: GW, ...AGENT_IDS },
      recordingId: "rec-planner",
      nativeVersion: {
        fileIdentity: "root-planner",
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
            binding: { gateway: GW, ...AGENT_IDS },
            generation: "gen-1",
            event: {
              protocol: "nexus.agent-hook/v1",
              invocationId: `inv-${revision}`,
              binding: {
                agentId: AGENT_IDS.agentId,
                runtimeId: AGENT_IDS.sessionId,
                sessionId: AGENT_IDS.sessionId,
              },
              document,
            },
          },
        },
      },
      kind: document.kind,
      label: "agent hook observation",
    },
  };
}

function makeUi(options: {
  savedEvents?: NexusStreamRow[];
  liveEvents?: NexusStreamRow[];
  queueCommands?: NexusQueueCommand[];
  emitAcceptedLiveRow?: boolean;
}) {
  const savedEvents = [...(options.savedEvents ?? [])];
  const liveEvents = [...(options.liveEvents ?? [])];
  const queueCommands = [...(options.queueCommands ?? [])];
  const sentPrompts: Array<{ message: string; clientMessageId?: string }> = [];
  let uiRef: NexusUi | null = null;
  let cmdSeq = 100;

  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (verb === "status") return STATUS_CONNECTED;
    if (verb === "interrupt") return { sessionId: AGENT_IDS.sessionId, interrupted: true };
    if (verb === "members") return { members: [AGENT_MEMBER] };
    if (verb === "threads") return { threads: [] };
    if (verb === "dm_history") return { messages: [] };
    if (verb === "session_transcript") {
      return {
        target: "planner",
        sessionId: AGENT_IDS.sessionId,
        events: savedEvents,
        head: { root_id: "root-planner", revision: 59500 },
        cursors: { before: null, after: null },
        has_before: false,
        has_after: false,
        recording_mode: "gateway",
      };
    }
    if (verb === "observe_tail") {
      return {
        target: "planner",
        sessionId: AGENT_IDS.sessionId,
        live: true,
        turnActive: false,
        events: liveEvents,
      };
    }
    if (verb === "queue_snapshot") {
      return {
        target: "planner",
        sessionId: args?.sessionId ?? AGENT_IDS.sessionId,
        revision: 4,
        seq: 25520,
        steerCapability: "none",
        commands: queueCommands,
      };
    }
    if (verb === "submission_recovery") {
      return {
        sessionId: args?.sessionId ?? AGENT_IDS.sessionId,
        sourceGeneration: STATUS_CONNECTED.sourceGeneration,
        entries: [],
        dismissed: [],
      };
    }
    if (verb === "send_prompt" || verb === "send" || verb === "prompt") {
      const message = String(args?.message ?? "");
      const clientMessageId =
        typeof args?.clientMessageId === "string" ? args.clientMessageId : undefined;
      sentPrompts.push({ message, clientMessageId });
      cmdSeq += 1;
      const commandId = `cmd-accepted-${cmdSeq}`;
      const seq = 25600 + cmdSeq;
      if (options.emitAcceptedLiveRow && uiRef && clientMessageId) {
        const lane = uiRef.sessionLaneKey("planner", AUTHORITY);
        queueMicrotask(() => {
          uiRef?.sessionStream.apply({
            session: lane,
            op: "queue_transition",
            correlationCurrent: true,
            queueSequence: seq + 1,
            queueRevision: seq + 1,
            runtimeSessionId: AGENT_IDS.sessionId,
            command: {
              commandId,
              clientMessageId,
              sessionId: AGENT_IDS.sessionId,
              text: message,
              state: "completed",
              mode: "queue",
              createdAt: 1765200100000 + cmdSeq * 1000,
              sequence: seq + 1,
              revision: 2,
              correlationOwned: true,
            },
          });
          uiRef?.sessionStream.apply({
            session: lane,
            op: "upsert",
            row: {
              id: `live-op-${clientMessageId}`,
              occurrenceId: `occ-${clientMessageId}`,
              messageId: clientMessageId,
              role: "operator",
              when: 1765200100000 + cmdSeq * 1000,
              text: message,
              tool: null,
              settled: true,
            },
          });
        });
      }
      return {
        ok: true,
        accepted: true,
        disposition: "acknowledged",
        clientMessageId,
        sessionId: AGENT_IDS.sessionId,
        receipt: {
          commandId,
          clientMessageId,
          sessionId: AGENT_IDS.sessionId,
          state: "queued",
          revision: 1,
          seq,
        },
      };
    }
    if (verb === "runtimes") return { runtimes: [] };
    if (verb === "models") return {};
    if (verb === "session_transcript_cached") return null;
    if (verb === "list_commands") return { commands: [] };
    if (verb === "list_queue_dismissals") return { dismissals: [] };
    if (verb === "agent_runtime") return { runtime: null };
    if (verb === "hitl_status") return { pending: [] };
    if (verb === "hook_requests") return { requests: [] };
    return {};
  });

  const ctx = {
    pluginId: "lens.nexus",
    backend: { invoke, subscribe: vi.fn(() => () => {}) },
    events: { on: () => () => {} },
    nav: { openSurface: vi.fn() },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    chatPlane: createChatPlaneContract(),
    workspace: { openSurface: vi.fn(), closeSurface: vi.fn(), focusSurface: vi.fn() },
    notifications: { push: vi.fn() },
    settings: { get: vi.fn(), set: vi.fn() },
    fail: vi.fn(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  uiRef = ui;
  instances.push(ui);
  const lane = ui.sessionLaneKey("planner", AUTHORITY);
  return { ui, lane, sentPrompts };
}

describe("Stop order preservation and single-row Resend deduplication", () => {
  it("keeps an interrupted live message above a newer saved message even when live/saved timestamps do not separate them", () => {
    const cidA = "lens:nexus:planner:stopped:msgA";
    const cidB = "lens:nexus:planner:stopped:msgB";
    const { ui, lane } = makeUi({});
    ui.sessionStream.bindRuntimeSession(lane, AGENT_IDS.sessionId);

    // Prompt A arrived live (interrupted by Stop, never written to Claude JSONL).
    // Its live row has when=0 (or coarse/missing timestamp), while its queue command
    // was created BEFORE Prompt B.
    ui.sessionStream.apply({
      session: lane,
      op: "upsert",
      row: {
        id: `live-${cidA}`,
        occurrenceId: `occ-${cidA}`,
        messageId: cidA,
        role: "operator",
        when: 0,
        text: "that is the whole point of nexus",
        tool: null,
        settled: true,
      },
    });
    // Prompt B arrived after Stop and was persisted to saved transcript.
    ui.sessionStream.apply({
      session: lane,
      op: "upsert",
      row: savedHookEvent(
        10,
        { kind: "user_input", data: { text: "and lens", clientMessageId: cidB } },
        1765200020000,
      ),
    });
    ui.sessionStream.apply({
      session: lane,
      op: "queue_snapshot",
      queueSequence: 20,
      queueRevision: 20,
      correlationCurrent: true,
      runtimeSessionId: AGENT_IDS.sessionId,
      commands: [
        {
          commandId: "cmd-a",
          clientMessageId: cidA,
          sessionId: AGENT_IDS.sessionId,
          text: "that is the whole point of nexus",
          state: "cancelled",
          error: "prompt interrupted before reply",
          errorCode: -32004,
          errorReason: "interrupted",
          mode: "queue",
          createdAt: 1765200010000,
          sequence: 10,
          revision: 2,
          correlationOwned: true,
        },
        {
          commandId: "cmd-b",
          clientMessageId: cidB,
          sessionId: AGENT_IDS.sessionId,
          text: "and lens",
          state: "completed",
          mode: "queue",
          createdAt: 1765200020000,
          sequence: 20,
          revision: 2,
          correlationOwned: true,
        },
      ],
    });

    const userBodies = ui
      .sessionConversationRows("planner", "Supervisor", AUTHORITY)
      .filter((row) => row.mine && !row.tool && !row.channel && !row.evidence)
      .map((row) => row.body);

    expect(userBodies).toEqual(["that is the whole point of nexus", "and lens"]);
  });

  it("manual Resend collapses into the same row instead of rendering the resent message twice", async () => {
    const cidA = "lens:nexus:planner:stopped:resend-once";
    const savedEvents = [
      savedHookEvent(
        59201,
        { kind: "user_input", data: { text: "resend me once", clientMessageId: cidA } },
        1765200050000,
      ),
      savedHookEvent(
        59202,
        { kind: "turn_end", data: { reason: "interrupted", clientMessageId: cidA } },
        1765200051000,
      ),
    ];

    const { ui, sentPrompts } = makeUi({ savedEvents, emitAcceptedLiveRow: true });
    await ui.store.refresh();

    const Conversation = makeConversation(ui);
    render(
      <Conversation
        params={{ mode: "session", target: "planner", ...AUTHORITY }}
        active
        close={() => {}}
        updateParams={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByText("resend me once")).toHaveLength(1);
      expect(screen.getByRole("button", { name: /Resend/i })).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Resend/i }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    });

    await waitFor(() => {
      expect(sentPrompts).toHaveLength(1);
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Resend/i })).toBeNull();
    });

    const userRows = ui
      .sessionConversationRows("planner", "Supervisor", AUTHORITY)
      .filter((row) => row.mine && !row.tool && !row.channel && !row.evidence);
    expect(userRows.map((row) => row.body)).toEqual(["resend me once"]);
    expect(screen.getAllByText("resend me once")).toHaveLength(1);
  });

  it("keeps Resend available when the accepted replacement is also interrupted", async () => {
    const cidA = "lens:nexus:planner:stopped:resend-once";
    const savedEvents = [
      savedHookEvent(
        59201,
        { kind: "user_input", data: { text: "resend me once", clientMessageId: cidA } },
        1765200050000,
      ),
      savedHookEvent(
        59202,
        { kind: "turn_end", data: { reason: "interrupted", clientMessageId: cidA } },
        1765200051000,
      ),
    ];

    const { ui, lane, sentPrompts } = makeUi({ savedEvents, emitAcceptedLiveRow: true });
    await ui.store.refresh();

    const Conversation = makeConversation(ui);
    render(
      <Conversation
        params={{ mode: "session", target: "planner", ...AUTHORITY }}
        active
        close={() => {}}
        updateParams={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByText("resend me once")).toHaveLength(1);
      expect(screen.getByRole("button", { name: /Resend/i })).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Resend/i }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    });

    await waitFor(() => {
      expect(sentPrompts).toHaveLength(1);
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Resend/i })).toBeNull();
    });

    const replacement = sentPrompts[0]?.clientMessageId;
    expect(replacement).toBeTruthy();
    act(() => {
      ui.sessionStream.apply({
        session: lane,
        op: "upsert",
        row: savedHookEvent(
          59203,
          { kind: "turn_end", data: { reason: "interrupted", clientMessageId: replacement } },
          1765200300000,
        ),
      });
    });

    const userRows = ui
      .sessionConversationRows("planner", "Supervisor", AUTHORITY)
      .filter((row) => row.mine && !row.tool && !row.channel && !row.evidence);
    expect(userRows.map((row) => row.body)).toEqual(["resend me once"]);
    expect(userRows[0]?.deliveryStatus).toBe("not_delivered");
    expect(screen.getByRole("button", { name: /Resend/i })).toBeTruthy();
  });

  it("immediate Send after Stop sends only the new prompt and keeps Resend on the stopped one", async () => {
    const { ui, lane, sentPrompts } = makeUi({ emitAcceptedLiveRow: true });
    await ui.store.refresh();

    const Conversation = makeConversation(ui);
    render(
      <Conversation
        params={{ mode: "session", target: "planner", ...AUTHORITY }}
        active
        close={() => {}}
        updateParams={() => {}}
      />,
    );

    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "first prompt" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    const clientMessageId = sentPrompts[0]?.clientMessageId;
    expect(clientMessageId).toBeTruthy();
    act(() => {
      ui.sessionStream.apply({ session: lane, op: "turn_active", turnActive: true });
    });
    const stop = await screen.findByRole("button", { name: "Stop" });
    await act(async () => { fireEvent.click(stop); });
    act(() => {
      ui.sessionStream.apply({
        session: lane,
        op: "upsert",
        row: savedHookEvent(
          59302,
          { kind: "turn_end", data: { reason: "interrupted", clientMessageId } },
          1765200201500,
        ),
      });
    });
    await waitFor(() => {
      expect(screen.getAllByText("first prompt")).toHaveLength(1);
      expect(screen.getByRole("button", { name: /Resend/i })).toBeTruthy();
    });

    const textbox = screen.getByRole("textbox");
    fireEvent.change(textbox, { target: { value: "second prompt" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });

    await waitFor(() => {
      expect(sentPrompts.map(({ message }) => message)).toEqual([
        "first prompt", "second prompt",
      ]);
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Resend/i })).toBeTruthy();
    });

    const userRows = ui
      .sessionConversationRows("planner", "Supervisor", AUTHORITY)
      .filter((row) => row.mine && !row.tool && !row.channel && !row.evidence);
    expect(userRows.map((row) => row.body)).toEqual(["first prompt", "second prompt"]);
    expect(screen.getAllByText("first prompt")).toHaveLength(1);
    expect(screen.getAllByText("second prompt")).toHaveLength(1);
  });

  it("control: two normal (non-interrupted) user messages with identical text both remain visible", () => {
    const { ui, lane } = makeUi({});
    ui.sessionStream.bindRuntimeSession(lane, AGENT_IDS.sessionId);
    ui.sessionStream.apply({
      session: lane,
      op: "upsert",
      row: savedHookEvent(
        1,
        { kind: "user_input", data: { text: "ok", clientMessageId: "cm-ok-1" } },
        1765200001000,
      ),
    });
    ui.sessionStream.apply({
      session: lane,
      op: "upsert",
      row: savedHookEvent(
        2,
        { kind: "user_input", data: { text: "ok", clientMessageId: "cm-ok-2" } },
        1765200002000,
      ),
    });

    const userBodies = ui
      .sessionConversationRows("planner", "Supervisor", AUTHORITY)
      .filter((row) => row.mine && !row.tool && !row.channel && !row.evidence)
      .map((row) => row.body);
    expect(userBodies).toEqual(["ok", "ok"]);
  });
});
