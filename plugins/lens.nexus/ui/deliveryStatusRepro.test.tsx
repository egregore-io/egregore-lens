// @vitest-environment jsdom
// Repro for reopened (Operator's delivery-status rule + peer TH-513 (a)-(c)):
// A sent user bubble may only show delivered once the harness has accepted it
// as a turn AND it is still in the conversation. If it is later rewound or
// cancelled (e.g. Escape before reply -> PACT turn_end interrupted and/or
// retroactive cancelled queue transition -32004), the bubble must flip to
// "Not delivered" with a working "Resend" action — never stay looking delivered
// and never vanish from the conversation.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeConversation } from "./components/Conversation";
import { resetNexusStatusCacheForTest } from "./nexusStatusCache";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import { NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn } from "./recordingEvidence";
import type { NexusStreamRow } from "./sessionStreamStore";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const GW = "http://127.0.0.1:4100";
const AGENT_IDS = {
  agentId: "a_s_2222222200025865b5f9a91c2944b4f4",
  sessionId: "s_01234567000362983e6b3eff47989095",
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
  sourceGeneration: "gen-delivery",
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
        revision: Math.max(revision, 58790),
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
  queueCommands?: unknown[];
  losePromptReplyFor?: string;
  holdPromptReply?: { message: string; until: Promise<void> };
  refusePromptFor?: string;
} = {}) {
  const sentPrompts: Array<Record<string, unknown>> = [];
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    if (verb === "status") return STATUS_CONNECTED;
    if (verb === "members") return { members: [AGENT_MEMBER] };
    if (verb === "threads") return { threads: [] };
    if (verb === "runtimes") return { runtimes: [] };
    if (verb === "models") return {};
    if (verb === "session_transcript_cached") return null;
    if (verb === "queue_snapshot") {
      return {
        target: "planner",
        sessionId: AGENT_IDS.sessionId,
        commands: options.queueCommands ?? [],
        revision: 4,
        seq: 25520,
        steerCapability: "none",
      };
    }
    if (verb === "session_transcript") {
      return {
        target: "planner",
        sessionId: AGENT_IDS.sessionId,
        events: options.savedEvents ?? [],
        has_before: false,
        has_after: false,
        cursors: { before: null, after: null },
        head: { root_id: "root-planner", revision: 58790 },
        recording_mode: "gateway",
      };
    }
    if (verb === "observe_tail") {
      return {
        target: "planner",
        sessionId: AGENT_IDS.sessionId,
        events: options.liveEvents ?? [],
        turnActive: false,
      };
    }
    if (verb === "send_prompt" || verb === "send" || verb === "prompt") {
      sentPrompts.push({ verb, ...args });
      const order = sentPrompts.length;
      const hold = options.holdPromptReply;
      if (hold && hold.message === args.message) await hold.until;
      if (options.losePromptReplyFor === args.message) throw new Error("reply lost after dispatch");
      if (options.refusePromptFor === args.message) {
        return {
          disposition: "rejected_before_submission",
          clientMessageId: args.clientMessageId,
          sessionId: AGENT_IDS.sessionId,
          error: "Older retry refused",
        };
      }
      return {
        ok: true,
        accepted: true,
        disposition: "acknowledged",
        clientMessageId: args.clientMessageId,
        sessionId: AGENT_IDS.sessionId,
        sourceGeneration: STATUS_CONNECTED.sourceGeneration,
        receipt: {
          commandId: `cmd_resent_${order}`,
          clientMessageId: args.clientMessageId,
          sessionId: AGENT_IDS.sessionId,
          state: "queued",
          revision: 1,
          seq: 25600 + order,
        },
      };
    }
    if (verb === "list_commands") return { commands: [] };
    if (verb === "list_queue_dismissals") return { dismissals: [] };
    if (verb === "agent_runtime") return { runtime: null };
    if (verb === "hitl_status") return { pending: [] };
    if (verb === "hook_requests") return { requests: [] };
    return {};
  });

  const ctx = {
    pluginId: "lens.nexus",
    backend: {
      invoke,
      subscribe: vi.fn(() => () => {}),
    },
    events: { on: () => () => {} },
    nav: { openSurface: vi.fn() },
    storage: {
      get: (_key: string, fallback: unknown) => fallback,
      set: async () => {},
    },
    chatPlane: createChatPlaneContract(),
    workspace: {
      openSurface: vi.fn(),
      closeSurface: vi.fn(),
      focusSurface: vi.fn(),
    },
    notifications: { push: vi.fn() },
    settings: { get: vi.fn(), set: vi.fn() },
    fail: vi.fn(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  return { ui, invoke, sentPrompts };
}

describe("a sent bubble shows delivered only once the harness accepts it", () => {
  it("PACT user_input + PACT turn_end(interrupted) flips bubble to Not delivered with Resend and never vanishes", async () => {
    const interruptedCid = "lens:nexus:planner:mxepwm20:7dxp6ffd";
    const deliveredCid = "lens:nexus:planner:mxepwm21:good1234";
    const savedEvents = [
      savedHookEvent(
        58787,
        {
          kind: "user_input",
          data: {
            text: "just now I noticed a redraw problem",
            clientMessageId: interruptedCid,
          },
        },
        1765200001000,
      ),
      savedHookEvent(
        58788,
        {
          kind: "turn_end",
          data: {
            clientMessageId: interruptedCid,
            reason: "interrupted",
            status: "interrupted",
          },
        },
        1765200005000,
      ),
      savedHookEvent(
        58789,
        {
          kind: "user_input",
          data: {
            text: "to now",
            clientMessageId: deliveredCid,
          },
        },
        1765200006000,
      ),
      savedHookEvent(
        58790,
        {
          kind: "text",
          data: { text: "Looking into it now.", itemId: "item-ok-1" },
        },
        1765200007000,
      ),
      savedHookEvent(
        58791,
        {
          kind: "turn_end",
          data: { reason: "completed" },
        },
        1765200008000,
      ),
    ];

    const { ui, sentPrompts } = makeUi({ savedEvents });
    await ui.store.refresh();

    await ui.bootstrapSession("planner", AGENT_IDS.sessionId, true, AUTHORITY);

    const rows = ui.sessionConversationRows("planner", "Supervisor", AUTHORITY);
    const interruptedRow = rows.find((r) => r.body.includes("redraw problem"));
    const deliveredRow = rows.find((r) => r.body === "to now");

    expect(interruptedRow).toBeDefined();
    expect(interruptedRow?.clientMessageId).toBe(interruptedCid);
    expect(interruptedRow?.deliveryStatus).toBe("not_delivered");
    expect(deliveredRow?.clientMessageId).toBe(deliveredCid);
    expect(deliveredRow?.deliveryStatus).toBeUndefined();

    // Render full Conversation and verify bubble shows "Not delivered" + working "Resend"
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
      expect(screen.getByText("just now I noticed a redraw problem")).toBeTruthy();
    });

    // Bubble must NOT vanish and must show "Interrupted before reply" + "Resend"
    expect(screen.getAllByText("Interrupted before reply")).toHaveLength(1);
    const resendButton = screen.getByRole("button", { name: /Resend/i });
    expect(resendButton).toBeTruthy();

    await act(async () => {
      fireEvent.click(resendButton);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    });

    await waitFor(() => {
      expect(sentPrompts.length).toBeGreaterThan(0);
    });
    expect(sentPrompts[0]?.message).toBe("just now I noticed a redraw problem");
    expect(sentPrompts[0]?.clientMessageId).not.toBe(interruptedCid);
  });

  it("retroactive cancelled queue transition (-32004) flips existing live or PACT user bubble to Not delivered + Resend instead of vanishing", async () => {
    const cid = "lens:nexus:planner:mxepwm20:retro999";
    const savedEvents = [
      savedHookEvent(
        58787,
        {
          kind: "user_input",
          data: {
            text: "Prompt accepted then retroactively cancelled",
            clientMessageId: cid,
          },
        },
        1765200010000,
      ),
    ];

    const { ui } = makeUi({ savedEvents });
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
      expect(
        screen.getByText("Prompt accepted then retroactively cancelled"),
      ).toBeTruthy();
    });
    expect(screen.queryByText(/Not delivered|Interrupted before reply|Cancelled before reply/i)).toBeNull();

    // Gateway emits retroactive queue_transition: completed -> cancelled (-32004)
    const laneKey = ui.sessionLaneKey("planner", AUTHORITY);
    await act(async () => {
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: AGENT_IDS.sessionId,
        op: "queue_transition",
        queueRevision: 5,
        queueSequence: 25532,
        command: {
          commandId: "cmd_21a25d8b",
          clientMessageId: cid,
          sessionId: AGENT_IDS.sessionId,
          text: "Prompt accepted then retroactively cancelled",
          state: "cancelled",
          createdAt: 1765200010000,
          revision: 5,
          sequence: 25532,
          errorCode: -32004,
          error: "prompt interrupted before reply",
          correlationOwned: true,
        },
      });
    });

    await waitFor(() => {
      // Must NOT vanish; must flip to Not delivered + Resend
      expect(
        screen.getByText("Prompt accepted then retroactively cancelled"),
      ).toBeTruthy();
      expect(screen.getByText("Cancelled before reply")).toBeTruthy();
      expect(screen.getByRole("button", { name: /Resend/i })).toBeTruthy();
    });
  });

  it("pending queued prompt (not yet accepted as a turn) is withheld from delivered transcript bubbles even when matched by PACT clientMessageId", async () => {
    const queuedCid = "lens:nexus:planner:mxepwm20:queued01";
    const savedEvents = [
      savedHookEvent(
        58790,
        {
          kind: "user_input",
          data: {
            text: "Still queued in gateway",
            clientMessageId: queuedCid,
          },
        },
        1765200020000,
      ),
    ];

    const { ui } = makeUi({
      savedEvents,
      queueCommands: [
        {
          commandId: "cmd_queued_1",
          clientMessageId: queuedCid,
          sessionId: AGENT_IDS.sessionId,
          text: "Still queued in gateway",
          state: "queued",
          createdAt: 1765200020000,
          revision: 1,
          sequence: 25540,
          correlationOwned: true,
        },
      ],
    });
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

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Queued prompt must NOT render as a delivered user bubble in the transcript
    const bubbles = document.querySelectorAll(".lens-chat-user-bubble");
    const matchingBubble = [...bubbles].find((el) =>
      el.textContent?.includes("Still queued in gateway"),
    );
    expect(matchingBubble).toBeUndefined();
  });

  it("unrelated interrupted turn_end or normal completed turn_end never marks other user bubbles as Not delivered", async () => {
    const savedEvents = [
      savedHookEvent(
        10,
        {
          kind: "user_input",
          data: { text: "First question", clientMessageId: "cid-first" },
        },
        10000,
      ),
      savedHookEvent(
        11,
        { kind: "text", data: { text: "First answer", itemId: "a-1" } },
        11000,
      ),
      savedHookEvent(
        12,
        {
          kind: "turn_end",
          data: { reason: "interrupted", status: "interrupted" },
        },
        12000,
      ),
      savedHookEvent(
        13,
        {
          kind: "user_input",
          data: { text: "Second question", clientMessageId: "cid-second" },
        },
        13000,
      ),
      savedHookEvent(
        14,
        {
          kind: "turn_end",
          data: {
            clientMessageId: "cid-nonexistent",
            reason: "interrupted",
            status: "interrupted",
          },
        },
        14000,
      ),
    ];

    const { ui } = makeUi({ savedEvents });
    await ui.store.refresh();
    await ui.bootstrapSession("planner", AGENT_IDS.sessionId, true, AUTHORITY);

    const rows = ui.sessionConversationRows("planner", "Supervisor", AUTHORITY);
    const first = rows.find((r) => r.body === "First question");
    const second = rows.find((r) => r.body === "Second question");
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first?.deliveryStatus).toBeUndefined();
    expect(second?.deliveryStatus).toBeUndefined();
  });

  it("live-only operator bubble flipped by retroactive cancelled queue transition stays visible as Not delivered + Resend", async () => {
    const cid = "lens:nexus:planner:mxepwm22:liveonly";
    const { ui } = makeUi({
      savedEvents: [],
      liveEvents: [
        {
          id: `live-op-${cid}`,
          occurrenceId: `occ-${cid}`,
          messageId: cid,
          role: "operator",
          when: 1765200030000,
          text: "Live prompt later cancelled",
          tool: null,
          settled: true,
        },
      ],
    });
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
      expect(screen.getByText("Live prompt later cancelled")).toBeTruthy();
    });

    const laneKey = ui.sessionLaneKey("planner", AUTHORITY);
    await act(async () => {
      ui.sessionStream.apply({
        session: laneKey,
        runtimeSessionId: AGENT_IDS.sessionId,
        op: "queue_transition",
        queueRevision: 6,
        queueSequence: 25550,
        command: {
          commandId: "cmd_live_cancel",
          clientMessageId: cid,
          sessionId: AGENT_IDS.sessionId,
          text: "Live prompt later cancelled",
          state: "cancelled",
          createdAt: 1765200030000,
          revision: 6,
          sequence: 25550,
          errorCode: -32004,
          error: "prompt interrupted before reply",
          correlationOwned: true,
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Live prompt later cancelled")).toBeTruthy();
      expect(screen.getByText("Cancelled before reply")).toBeTruthy();
      expect(screen.getByRole("button", { name: /Resend/i })).toBeTruthy();
    });
  });

  it("mixed live + saved anchored merge preserves PACT turn_end(interrupted) Not delivered state on the merged user bubble", async () => {
    const cid = "lens:nexus:planner:mxepwm23:mixed01";
    const { ui } = makeUi({
      savedEvents: [
        savedHookEvent(
          58800,
          {
            kind: "user_input",
            data: { text: "Mixed live+saved interrupted prompt", clientMessageId: cid },
          },
          1765200040000,
        ),
        savedHookEvent(
          58801,
          {
            kind: "turn_end",
            data: { clientMessageId: cid, reason: "interrupted", status: "interrupted" },
          },
          1765200041000,
        ),
      ],
      liveEvents: [
        {
          id: `live-op-${cid}`,
          occurrenceId: `occ-${cid}`,
          messageId: cid,
          role: "operator",
          when: 1765200040000,
          text: "Mixed live+saved interrupted prompt",
          tool: null,
          settled: true,
        },
      ],
    });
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
      expect(screen.getByText("Mixed live+saved interrupted prompt")).toBeTruthy();
      expect(screen.getByText("Interrupted before reply")).toBeTruthy();
      expect(screen.getByRole("button", { name: /Resend/i })).toBeTruthy();
    });
  });

  it("provider Retry requires a unique original input and never substitutes the latest prompt", async () => {
    const { ui, sentPrompts } = makeUi({
      savedEvents: [
        savedHookEvent(58901, {
          kind: "user_input", data: { text: "Original request", clientMessageId: "original" },
        }, 1765200050000),
        savedHookEvent(58902, {
          kind: "user_input", data: { text: "Later request", clientMessageId: "later" },
        }, 1765200051000),
      ],
    });
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "session", target: "planner", ...AUTHORITY }}
      active close={() => {}} updateParams={() => {}} />);
    await screen.findByText("Later request");
    const fail = (clientMessageIds: string[], ts: number) => act(() => {
      ui.sessionStream.apply({
        session: ui.sessionLaneKey("planner", AUTHORITY),
        runtimeSessionId: AGENT_IDS.sessionId,
        op: "delivery_status",
        delivery: {
          kind: "proxy_error", stage: "failed", tier: "proxy", state: "failed",
          sessionId: AGENT_IDS.sessionId, clientMessageIds, ts, midStream: true,
          errorKind: "network", reason: "Connection dropped",
        },
      });
    });
    fail(["original", "later"], 1765200052000);
    const retry = () => screen.getByRole("button", { name: "Retry failed turn" });
    expect(retry().hasAttribute("disabled")).toBe(true);
    fail(["missing"], 1765200053000);
    expect(retry().hasAttribute("disabled")).toBe(true);
    fail(["original"], 1765200054000);
    fireEvent.click(retry());
    expect(sentPrompts).toHaveLength(0);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    });
    expect(sentPrompts.map(({ message }) => message)).toEqual(["Original request"]);
  });

  it("fresh Send leaves a restored interrupted prompt available for explicit Resend", async () => {
    const interruptedCid = "lens:nexus:planner:interrupted:stopped1";
    const savedEvents = [
      savedHookEvent(
        59001,
        {
          kind: "user_input",
          data: {
            text: "laright checking",
            clientMessageId: interruptedCid,
          },
        },
        1765200050000,
      ),
      savedHookEvent(
        59002,
        {
          kind: "turn_end",
          data: {
            reason: "interrupted",
            clientMessageId: interruptedCid,
          },
        },
        1765200051000,
      ),
    ];

    const { ui, sentPrompts } = makeUi({ savedEvents });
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
      expect(screen.getByText("laright checking")).toBeTruthy();
      expect(screen.getByText("Interrupted before reply")).toBeTruthy();
      expect(screen.getByRole("button", { name: /Resend/i })).toBeTruthy();
    });

    // User types a follow-up message and sends instead of clicking manual Resend.
    const textbox = screen.getByRole("textbox");
    fireEvent.change(textbox, { target: { value: "there?" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });

    expect(sentPrompts.map(({ message }) => message)).toEqual(["there?"]);
    expect(screen.getByText("Interrupted before reply")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Resend/i })).toBeTruthy();
  });

  it.each([false, true])("a fresh send does not wait for an interrupted prompt retry reply (refused: %s)", async (refused) => {
    const interruptedCid = "lens:nexus:planner:interrupted:stopped1";
    const savedEvents = [
      savedHookEvent(
        59001,
        {
          kind: "user_input",
          data: {
            text: "laright checking",
            clientMessageId: interruptedCid,
          },
        },
        1765200050000,
      ),
      savedHookEvent(
        59002,
        {
          kind: "turn_end",
          data: {
            reason: "interrupted",
            clientMessageId: interruptedCid,
          },
        },
        1765200051000,
      ),
    ];

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { ui, sentPrompts } = makeUi({
      savedEvents, holdPromptReply: { message: "laright checking", until: held },
      ...(refused ? { refusePromptFor: "laright checking" } : {}),
    });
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
      expect(screen.getByText("laright checking")).toBeTruthy();
      expect(screen.getByText("Interrupted before reply")).toBeTruthy();
      expect(screen.getByRole("button", { name: /Resend/i })).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Resend/i }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    });
    const textbox = screen.getByRole("textbox");
    fireEvent.change(textbox, { target: { value: "there?" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });

    try {
      // while pending ("sending"), the fresh send lives in the composer aux bar
      // (never as a transcript bubble) and dispatches immediately without waiting on the retry.
      expect(sentPrompts.map(({ message }) => message)).toEqual(["laright checking", "there?"]);
      expect(screen.getByTestId("durable-command-queue").textContent).toContain("there?");
      expect(screen.queryByText("there?", { selector: ".lens-chat-user-text" })).toBeNull();
      expect((textbox as HTMLTextAreaElement).value).toBe("");
    } finally {
      await act(async () => release());
    }
    expect(sentPrompts.map(({ message }) => message)).toEqual(["laright checking", "there?"]);
    expect((textbox as HTMLTextAreaElement).value).toBe("");
    if (refused) {
      const original = ui.sessionConversationRows("planner", ui.identityName(), AUTHORITY)
        .find((row) => row.clientMessageId === interruptedCid);
      expect(original?.deliveryStatus).toBe("not_delivered");
    }
  });

  it("a lost resend reply must not erase the original interrupted status", async () => {
    const interruptedCid = "lens:nexus:planner:interrupted:stopped1";
    const savedEvents = [
      savedHookEvent(
        59001,
        {
          kind: "user_input",
          data: {
            text: "laright checking",
            clientMessageId: interruptedCid,
          },
        },
        1765200050000,
      ),
      savedHookEvent(
        59002,
        {
          kind: "turn_end",
          data: {
            reason: "interrupted",
            clientMessageId: interruptedCid,
          },
        },
        1765200051000,
      ),
    ];

    const { ui, sentPrompts } = makeUi({ savedEvents, losePromptReplyFor: "laright checking" });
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
      expect(screen.getByText("laright checking")).toBeTruthy();
      expect(screen.getByText("Interrupted before reply")).toBeTruthy();
      expect(screen.getByRole("button", { name: /Resend/i })).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Resend/i }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    });
    const textbox = screen.getByRole("textbox");
    fireEvent.change(textbox, { target: { value: "there?" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });

    await waitFor(() => {
      expect(sentPrompts).toHaveLength(2);
    });
    expect(sentPrompts[0]?.message).toBe("laright checking");
    expect(sentPrompts[0]?.clientMessageId).not.toBe(interruptedCid);
    expect(sentPrompts[1]?.message).toBe("there?");

    // The resend ran through recovery, but the receipt was lost. Only its own
    // queue row may become uncertain; the previously interrupted original
    // must not silently turn into a delivered-looking bubble.
    const original = ui.sessionConversationRows("planner", ui.identityName(), AUTHORITY)
      .find((row) => row.clientMessageId === interruptedCid);
    expect(original).toBeDefined();
    expect(original?.deliveryStatus).toBe("not_delivered");
  });

  it("control: an older interrupted message before an assistant reply is not auto-resent on a later send", async () => {
    const oldInterruptedCid = "lens:nexus:planner:interrupted:old1";
    const savedEvents = [
      savedHookEvent(
        59101,
        {
          kind: "user_input",
          data: {
            text: "old stopped message",
            clientMessageId: oldInterruptedCid,
          },
        },
        1765200060000,
      ),
      savedHookEvent(
        59102,
        {
          kind: "turn_end",
          data: {
            reason: "interrupted",
            clientMessageId: oldInterruptedCid,
          },
        },
        1765200061000,
      ),
      savedHookEvent(
        59103,
        {
          kind: "text",
          data: {
            text: "assistant already moved on",
          },
        },
        1765200062000,
      ),
    ];

    const { ui, sentPrompts } = makeUi({ savedEvents });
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
      expect(screen.getByText("assistant already moved on")).toBeTruthy();
    });

    const textbox = screen.getByRole("textbox");
    fireEvent.change(textbox, { target: { value: "fresh topic" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });

    await waitFor(() => {
      expect(sentPrompts).toHaveLength(1);
    });
    expect(sentPrompts[0]?.message).toBe("fresh topic");
  });
});
