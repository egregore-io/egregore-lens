// @vitest-environment jsdom
import { Profiler } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeChannelIntroTurn, NEXUS_CHANNEL_INTRO_KIND } from "../channelIntro";
import { ChannelMessageTurn, NEXUS_CHANNEL_MESSAGE_KIND } from "../channelMessage";
import type { PluginContext } from "../plugin-api";
import { NexusUi } from "../runtime";
import { makeConversation } from "./Conversation";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntimeOptional: () => null,
}));

const gateway = "http://127.0.0.1:4100";
const trishaAuth = { agentId: "a_trisha", sessionId: "s_trisha" };
const bobAuth = { agentId: "a_bob", sessionId: "s_bob" };
const disposers: Array<() => void> = [];
const browserTimeouts = new Set<number>();

let observerDisconnects = 0;
let mutationDisconnects = 0;

beforeEach(() => {
  observerDisconnects = 0;
  mutationDisconnects = 0;
  const browser: Window = window;
  const nativeSetTimeout = browser.setTimeout.bind(browser);
  vi.spyOn(browser, "setTimeout").mockImplementation((...args) => {
    const id = nativeSetTimeout(...args);
    browserTimeouts.add(id);
    return id;
  });
  disposers.push(registerChatRowRenderer(NEXUS_CHANNEL_MESSAGE_KIND, ChannelMessageTurn));
  disposers.push(registerChatRowRenderer(NEXUS_CHANNEL_INTRO_KIND, makeChannelIntroTurn(null)));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {
        observerDisconnects += 1;
      }
    },
  );
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {
        mutationDisconnects += 1;
      }
      takeRecords() {
        return [];
      }
    },
  );
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  for (const id of browserTimeouts) window.clearTimeout(id);
  browserTimeouts.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function setupConversationHarness() {
  let bobPresence = "online";
  let bobWork: string | null = null;
  const ctx = {
    backend: {
      invoke: vi.fn(async (verb: string) => {
        if (verb === "status") {
          return {
            configured: true,
            connected: true,
            writeAuthenticated: true,
            gatewayUrl: gateway,
            recordingMode: "gateway",
          };
        }
        if (verb === "members") {
          return {
            members: [
              {
                name: "trisha",
                ...trishaAuth,
                agent: "claude",
                kind: "agent",
                presence: "online",
                currentWork: null,
              },
              {
                name: "bob",
                ...bobAuth,
                agent: "codex",
                kind: "agent",
                presence: bobPresence,
                currentWork: bobWork,
              },
            ],
          };
        }
        if (verb === "threads") return { threads: [] };
        if (verb === "runtimes") return { runtimes: [] };
        if (verb === "queue_snapshot") {
          return { sessionId: trishaAuth.sessionId, commands: [] };
        }
        if (verb === "observe_tail") {
          return { live: true, turnActive: false, events: [] };
        }
        if (verb === "session_transcript") {
          return {
            events: [],
            head: { root_id: "file-trisha", revision: 0 },
            cursors: { before: null, after: null },
            has_before: false,
            has_after: false,
          };
        }
        if (verb === "submission_recovery") {
          return {
            sessionId: trishaAuth.sessionId,
            sourceGeneration: "g",
            entries: [],
            dismissed: [],
          };
        }
        if (verb === "history") return { messages: [] };
        return {};
      }),
    },
    events: { on: () => () => {} },
    storage: {
      get: (_key: string, fallback: unknown) => fallback,
      set: async () => {},
    },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();

  return {
    ui,
    setBobState(presence: string, work: string | null) {
      bobPresence = presence;
      bobWork = work;
    },
  };
}

async function setupDmConversationHarness(initialMembersError: string | null) {
  let membersError: string | null = initialMembersError;
  let dmHistoryLoads = 0;
  let dmMessages: Array<{
    messageId: string;
    from: string;
    when: number;
    summary: string | null;
    body: string;
  }> = [];
  const ctx = {
    backend: {
      invoke: vi.fn(async (verb: string) => {
        if (verb === "status") {
          return {
            configured: true,
            connected: true,
            writeAuthenticated: true,
            gatewayUrl: gateway,
            recordingMode: "gateway",
            localOperatorName: "trisha",
            localOperatorProject: "p1",
          };
        }
        if (verb === "members") {
          if (membersError) {
            throw new Error(membersError);
          }
          return {
            members: [
              {
                name: "trisha",
                ...trishaAuth,
                agent: "claude",
                kind: "agent",
                presence: "online",
                currentWork: null,
              },
              {
                name: "bob",
                ...bobAuth,
                agent: "codex",
                kind: "agent",
                presence: "online",
                currentWork: null,
              },
            ],
          };
        }
        if (verb === "threads") return { threads: [] };
        if (verb === "runtimes") return { runtimes: [] };
        if (verb === "channel_roster") {
          return {
            members: [
              { name: "trisha", kind: "agent", agentId: trishaAuth.agentId },
              { name: "bob", kind: "agent", agentId: bobAuth.agentId },
            ],
          };
        }
        if (verb === "dm_history") {
          dmHistoryLoads += 1;
          return { entries: dmMessages };
        }
        return {};
      }),
    },
    events: { on: () => () => {} },
    storage: {
      get: (_key: string, fallback: unknown) => fallback,
      set: async () => {},
    },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();

  return {
    ui,
    getDmHistoryLoads: () => dmHistoryLoads,
    setMembersError(nextError: string | null) {
      membersError = nextError;
    },
    setDmMessages(
      nextMessages: Array<{
        messageId: string;
        from: string;
        when: number;
        summary: string | null;
        body: string;
      }>,
    ) {
      dmMessages = nextMessages;
    },
  };
}

describe("T-1082 Conversation re-render & LaneInbox observer stability", () => {
  it("isolates open Conversation from unrelated lane stream commits and unrelated member updates", async () => {
    const { ui, setBobState } = await setupConversationHarness();
    const trishaKey = ui.sessionLaneKey("trisha", trishaAuth);
    const bobKey = ui.sessionLaneKey("bob", bobAuth);
    ui.sessionStream.bindRuntimeSession(trishaKey, trishaAuth.sessionId);
    ui.sessionStream.bindRuntimeSession(bobKey, bobAuth.sessionId);
    ui.sessionStream.seed(
      trishaKey,
      [
        {
          id: "dm-delivery-1",
          messageId: "m_inbox_1",
          role: "agent",
          from: "bob",
          when: 100,
          text: "[dm from bob] Review ready",
          settled: true,
          sourceSeq: "1",
        },
        {
          id: "trisha-msg-1",
          messageId: "trisha-msg-1",
          role: "agent",
          from: "trisha",
          when: 200,
          text: "Starting review",
          sourceSeq: "2",
        },
      ],
      false,
    );

    const resolveIdentitySpy = vi.spyOn(ui, "resolveConversationIdentity");
    const onRender = vi.fn();
    const Conversation = makeConversation(ui);

    render(
      <Profiler id="conversation" onRender={onRender}>
        <Conversation
          params={{ mode: "session", target: "trisha", ...trishaAuth }}
          active={true}
          updateParams={() => {}}
        />
      </Profiler>,
    );
    await act(async () => {});

    expect(screen.getByText("Starting review")).toBeTruthy();
    onRender.mockClear();
    resolveIdentitySpy.mockClear();
    observerDisconnects = 0;
    mutationDisconnects = 0;

    // 1. Unrelated lane stream commits on bob's lane cause 0 re-renders on trisha's Conversation.
    act(() => {
      ui.sessionStream.apply({
        session: "bob",
        laneKey: bobKey,
        op: "upsert",
        row: { id: "bob-1", messageId: "bob-1", role: "agent", when: 300, text: "bob chunk" },
      });
      ui.sessionStream.apply({
        session: "bob",
        laneKey: bobKey,
        op: "turn_active",
        turnActive: true,
      });
    });
    expect(onRender).not.toHaveBeenCalled();

    // 2. Unrelated snapshot.members update (bob becomes busy) must NOT recompute conversationIdentity
    //    or tear down LaneInbox observers.
    setBobState("busy", "running checks");
    await act(async () => {
      await ui.store.refresh();
    });
    expect(resolveIdentitySpy).not.toHaveBeenCalled();
    expect(mutationDisconnects).toBe(0);

    // 3. Streaming text delta on trisha's open conversation updates the active row without
    //    tearing down LaneInbox's MutationObserver (inboxLandings + inboxItems remain stable).
    onRender.mockClear();
    mutationDisconnects = 0;
    observerDisconnects = 0;
    act(() => {
      ui.sessionStream.apply({
        session: "trisha",
        laneKey: trishaKey,
        op: "append_text",
        rowId: "trisha-msg-1",
        delta: " now.",
      });
    });
    expect(screen.getByText("Starting review now.")).toBeTruthy();
    expect(onRender).toHaveBeenCalled();
    expect(mutationDisconnects).toBe(0);
  });

  it("recomputes dmVerification on snapshot.errors.members fail->recover and recover->fail with identical retained members and epochs", async () => {
    const { ui, getDmHistoryLoads, setMembersError, setDmMessages } =
      await setupDmConversationHarness(null);
    const initialSnap = ui.store.getSnapshot();
    const initialMembers = initialSnap.members;
    const initialSourceEpoch = initialSnap.sourceEpoch;
    const initialRosterEpoch = initialSnap.rosterEpoch;

    // Introduce a members read error while retaining identical members & epochs.
    setMembersError("HTTP 403 roster denied");
    await act(async () => {
      await ui.store.refresh();
    });
    const failedSnap = ui.store.getSnapshot();
    expect(failedSnap.errors.members).toContain("HTTP 403 roster denied");
    expect(failedSnap.members).toBe(initialMembers);
    expect(failedSnap.sourceEpoch).toBe(initialSourceEpoch);
    expect(failedSnap.rosterEpoch).toBe(initialRosterEpoch);

    const Conversation = makeConversation(ui);
    render(
      <Conversation
        params={{
          mode: "dm",
          target: "bob",
          gatewayUrl: gateway,
          ...bobAuth,
        }}
        active={true}
        updateParams={() => {}}
      />,
    );
    await act(async () => {});

    const refreshingText =
      "Roster is refreshing; recipient cannot be verified yet. Nothing was sent.";
    expect(screen.getByText(refreshingText)).toBeTruthy();
    expect(getDmHistoryLoads()).toBe(0);

    // Inbound DM event arrives while roster is failing: live-load remains blocked.
    setDmMessages([
      {
        messageId: "dm-1",
        from: "bob",
        when: 1000,
        summary: null,
        body: "Recovered DM message",
      },
    ]);
    act(() => {
      ui.store.applyBusEvent({
        kind: "message",
        dm: "bob",
        from: "bob",
        gatewayUrl: gateway,
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(getDmHistoryLoads()).toBe(0);

    // 1. fail -> recover: errors.members clears with identical retained members & epochs.
    setMembersError(null);
    await act(async () => {
      await ui.store.refresh();
    });
    const recoveredSnap = ui.store.getSnapshot();
    expect(recoveredSnap.errors.members).toBeUndefined();
    expect(recoveredSnap.members).toBe(initialMembers);
    expect(recoveredSnap.sourceEpoch).toBe(initialSourceEpoch);
    expect(recoveredSnap.rosterEpoch).toBe(initialRosterEpoch);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(screen.queryByText(refreshingText)).toBeNull();
    expect(getDmHistoryLoads()).toBeGreaterThan(0);
    expect(screen.getByText("Recovered DM message")).toBeTruthy();

    // 2. recover -> fail: errors.members returns with identical retained members & epochs.
    const loadsBeforeSecondFailure = getDmHistoryLoads();
    setMembersError("HTTP 500 roster schema invalid");
    await act(async () => {
      await ui.store.refresh();
    });
    const failedAgainSnap = ui.store.getSnapshot();
    expect(failedAgainSnap.errors.members).toContain("HTTP 500 roster schema invalid");
    expect(failedAgainSnap.members).toBe(initialMembers);
    expect(failedAgainSnap.sourceEpoch).toBe(initialSourceEpoch);
    expect(failedAgainSnap.rosterEpoch).toBe(initialRosterEpoch);

    expect(screen.getByText(refreshingText)).toBeTruthy();

    // Live-load is blocked again while errors.members is set.
    act(() => {
      ui.store.applyBusEvent({
        kind: "message",
        dm: "bob",
        from: "bob",
        gatewayUrl: gateway,
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(getDmHistoryLoads()).toBe(loadsBeforeSecondFailure);
  });

  it("T-1082 v4: preserves session list-item reply buttons and Quote/Copy action row across preferSavedBody, 10s followSavedHistory, WS reconnect redraw, and store/queue/turn_active rerenders", async () => {
    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    let bobPresence = "online";
    const earlierTool = { id: "tool-before-1", name: "Bash", status: "done", args: "{}", result: "ok" };
    let tailResponse: Record<string, unknown> = {
      live: true,
      turnActive: false,
      events: [
        {
          id: "tool:tool-before-1",
          role: "tool",
          when: 900,
          text: "",
          tool: earlierTool,
        },
        {
          id: "occ-trisha-list-1",
          occurrenceId: "occ-trisha-list-1",
          messageId: "m_7cd00660",
          role: "agent",
          from: "trisha",
          when: 1000,
          text: "Checklist:\n\n1. Verify anchor\n2. Keep controls",
          settled: true,
          sourceSeq: "conn1:10",
        },
      ],
    };
    let transcriptResponse: Record<string, unknown> = {
      events: [],
      head: { root_id: "file-trisha", revision: 0 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    };

    const hookEvent = (revision: number, document: { kind: string; data: Record<string, unknown> }, when: number) => ({
      id: `nexus-hook:v1:${revision}`,
      occurrenceId: `nexus-hook:v1:${revision}`,
      messageId: null,
      role: "evidence",
      when,
      text: `Saved evidence · ${document.kind}`,
      tool: null,
      evidence: {
        binding: { gateway, ...trishaAuth },
        recordingId: "rec-trisha",
        nativeVersion: { fileIdentity: "file-trisha", branchId: "main", revision: 100 },
        kind: document.kind,
        label: "agent hook observation",
        entry: {
          revision,
          ordinal: 0,
          branch_id: "main",
          record: {
            schema: "nexus.recording.hook.v1",
            kind: "nexus.recording.hook.v1",
            record_id: `hook_${revision}`,
            payload: { version: 1, binding: { gateway, ...trishaAuth }, event: { document } },
          },
        },
      },
    });

    const ctx = {
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") {
            return {
              configured: true,
              connected: true,
              writeAuthenticated: true,
              gatewayUrl: gateway,
              recordingMode: "gateway",
              localOperatorName: "earl",
              localOperatorProject: "p1",
            };
          }
          if (verb === "members") {
            return {
              members: [
                {
                  name: "trisha",
                  ...trishaAuth,
                  agent: "claude",
                  kind: "local.agent",
                  presence: "online",
                  currentWork: null,
                },
                {
                  name: "bob",
                  ...bobAuth,
                  agent: "codex",
                  kind: "local.agent",
                  presence: bobPresence,
                  currentWork: null,
                },
              ],
            };
          }
          if (verb === "threads") return { threads: [] };
          if (verb === "runtimes") return { runtimes: [] };
          if (verb === "queue_snapshot") {
            return { sessionId: trishaAuth.sessionId, commands: [] };
          }
          if (verb === "observe_tail") return tailResponse;
          if (verb === "session_transcript") return transcriptResponse;
          if (verb === "submission_recovery") {
            return {
              sessionId: trishaAuth.sessionId,
              sourceGeneration: "g",
              entries: [],
              dismissed: [],
            };
          }
          if (verb === "agent_command_catalog") return { commands: [] };
          if (verb === "agent_skills") return { skills: [] };
          if (verb === "model_catalog") return { choices: [] };
          return {};
        }),
      },
      events: { on: () => () => {} },
      storage: {
        get: (_key: string, fallback: unknown) => fallback,
        set: async () => {},
      },
      fail: vi.fn(),
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    disposers.push(() => ui.dispose());
    await ui.store.refresh();

    const trishaKey = ui.sessionLaneKey("trisha", trishaAuth);
    const Conversation = makeConversation(ui);
    render(
      <Conversation
        params={{ mode: "session", target: "trisha", gatewayUrl: gateway, ...trishaAuth }}
        active={true}
        updateParams={() => {}}
      />,
    );

    const assertBothControlsPresent = async () => {
      await waitFor(() => {
        expect(screen.getAllByRole("button", { name: /^Reply to item / }).length).toBe(2);
        expect(screen.getByRole("button", { name: "Quote message" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy();
      });
    };

    await assertBothControlsPresent();

    // (a) session_transcript anchored merge (`preferSavedBody` with CRLF / trailing newline + turn_end)
    transcriptResponse = {
      events: [
        hookEvent(1, { kind: "tool_call", data: { id: "tool-before-1", tool: "Bash", status: "completed" } }, 900),
        hookEvent(
          2,
          { kind: "text", data: { itemId: "m_7cd00660", text: "Checklist:\r\n\r\n1. Verify anchor\r\n2. Keep controls\n" } },
          1000,
        ),
        hookEvent(3, { kind: "turn_end", data: { reason: "completed" } }, 1001),
      ],
      head: { root_id: "file-trisha", revision: 3 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    };
    await act(async () => {
      await ui.bootstrapSession("trisha", trishaAuth.sessionId, true, trishaAuth);
    });
    await assertBothControlsPresent();

    // (b) 10s followSavedHistory transition (`followingHistory: true` when saved advances past live)
    transcriptResponse = {
      events: [
        hookEvent(1, { kind: "tool_call", data: { id: "tool-before-1", tool: "Bash", status: "completed" } }, 900),
        hookEvent(
          2,
          { kind: "text", data: { itemId: "m_7cd00660", text: "Checklist:\r\n\r\n1. Verify anchor\r\n2. Keep controls\n" } },
          1000,
        ),
        hookEvent(3, { kind: "turn_end", data: { reason: "completed" } }, 1001),
        hookEvent(4, { kind: "tool_call", data: { id: "tool-after-1", tool: "Bash", status: "completed" } }, 1002),
      ],
      head: { root_id: "file-trisha", revision: 4 },
      cursors: { before: null, after: null },
      has_before: false,
      has_after: false,
    };
    await act(async () => {
      await ui.bootstrapSession("trisha", trishaAuth.sessionId, true, trishaAuth);
    });
    fakeNow += 12_000;
    await act(async () => {
      await ui.bootstrapSession("trisha", trishaAuth.sessionId, true, trishaAuth);
    });
    expect(ui.sessionFollowingHistory(trishaKey)).toBe(true);
    await assertBothControlsPresent();

    // (c) WS reconnect observe_tail redraw without `settled: true` and with reset `sourceSeq`
    tailResponse = {
      live: true,
      turnActive: false,
      events: [
        {
          id: "tool:tool-before-1",
          role: "tool",
          when: 900,
          text: "",
          tool: earlierTool,
        },
        {
          id: "occ-trisha-list-1",
          occurrenceId: "occ-trisha-list-1",
          messageId: "m_7cd00660",
          role: "agent",
          from: "trisha",
          when: 1000,
          text: "Checklist:\n\n1. Verify anchor\n2. Keep controls",
          sourceSeq: "conn2:1",
        },
        {
          id: "tool:tool-after-1",
          role: "tool",
          when: 1002,
          text: "",
          tool: { id: "tool-after-1", name: "Bash", status: "done", args: "{}", result: "ok" },
        },
      ],
    };
    await act(async () => {
      await ui.bootstrapSession("trisha", trishaAuth.sessionId, true, trishaAuth);
    });
    expect(ui.sessionFollowingHistory(trishaKey)).toBe(false);
    await assertBothControlsPresent();

    // (d) Unrelated store.refresh(), queue_snapshot, and turn_active re-renders
    bobPresence = "busy";
    await act(async () => {
      await ui.store.refresh();
      ui.sessionStream.apply({
        session: "trisha",
        laneKey: trishaKey,
        op: "queue_snapshot",
        queueSequence: 1,
        queueRevision: 1,
        commands: [],
      });
      ui.sessionStream.apply({
        session: "trisha",
        laneKey: trishaKey,
        op: "turn_active",
        turnActive: true,
      });
      ui.sessionStream.apply({
        session: "trisha",
        laneKey: trishaKey,
        op: "turn_active",
        turnActive: false,
      });
    });
    await assertBothControlsPresent();
  });

  it("T-1082 v4: recovers DM and Thread controls across Ctrl+R sourceEpoch 0->1 and isStaleSourceRead race", async () => {
    for (const laneMode of ["dm", "thread"] as const) {
      let staleHistoryOnce = true;
      let staleRosterOnce = true;
      let releaseFleet!: () => void;
      const fleetGate = new Promise<void>((resolve) => {
        releaseFleet = resolve;
      });

      const body = "Options:\n\n1. Keep bound read\n2. Retry stale read";
      const ctx = {
        backend: {
          invoke: vi.fn(async (verb: string, args?: Record<string, unknown>) => {
            if (verb === "status") {
              return {
                configured: true,
                connected: true,
                writeAuthenticated: true,
                gatewayUrl: gateway,
                recordingMode: "gateway",
                localOperatorName: "earl",
                localOperatorProject: "p1",
              };
            }
            if (verb === "members") {
              await fleetGate;
              return {
                members: [
                  {
                    name: "bob",
                    ...bobAuth,
                    agent: "codex",
                    kind: "local.agent",
                    presence: "online",
                    currentWork: null,
                  },
                ],
              };
            }
            if (verb === "threads") {
              await fleetGate;
              return {
                threads: [{ name: "general", threadId: "t_general", members: ["earl", "bob"], lastAt: 1000 }],
              };
            }
            if (verb === "runtimes") return { runtimes: [] };
            if (verb === "channel_roster") {
              if (!args?.expectedGatewayUrl) throw new Error("unbound");
              if (staleRosterOnce) {
                staleRosterOnce = false;
                throw new Error("Gateway source scope changed; discard stale read");
              }
              return {
                members: [
                  { name: "bob", agentId: bobAuth.agentId, sessionId: bobAuth.sessionId, agent: "codex", kind: "local.agent" },
                ],
              };
            }
            if (verb === "dm_history" || verb === "thread_history") {
              if (args?.expectedGatewayUrl && staleHistoryOnce) {
                staleHistoryOnce = false;
                throw new Error("Gateway source scope changed; discard stale read");
              }
              return {
                entries: [
                  {
                    messageId: `m_${laneMode}_1`,
                    from: "bob",
                    when: 1000,
                    summary: null,
                    body,
                  },
                ],
              };
            }
            if (verb === "thread_metadata") return { metadata: {} };
            return {};
          }),
        },
        events: { on: () => () => {} },
        storage: {
          get: (_key: string, fallback: unknown) => fallback,
          set: async () => {},
        },
        fail: vi.fn(),
        chatPlane: createChatPlaneContract(),
      } as unknown as PluginContext;

      const ui = new NexusUi(ctx);
      disposers.push(() => ui.dispose());
      const Conversation = makeConversation(ui);
      const view = render(
        <Conversation
          params={
            laneMode === "dm"
              ? { mode: "dm", target: "bob", gatewayUrl: gateway, ...bobAuth }
              : { mode: "thread", target: "general", gatewayUrl: gateway, threadId: "t_general" }
          }
          active={true}
          updateParams={() => {}}
        />,
      );

      // Ctrl+R: localStatus resolves before store.refresh()'s fleet read completes (sourceEpoch 0 -> 1),
      // while initial bound reads hit isStaleSourceRead.
      await act(async () => {});
      releaseFleet();
      await act(async () => {
        await ui.store.refresh();
      });

      await waitFor(() => {
        expect(screen.getAllByRole("button", { name: /^Reply to item / }).length).toBe(2);
        expect(screen.getByRole("button", { name: laneMode === "thread" ? "Reply to message" : "Quote message" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy();
      });

      // Survives subsequent store.refresh() and inbound bus event re-renders.
      await act(async () => {
        await ui.store.refresh();
        ui.store.applyBusEvent(
          laneMode === "dm"
            ? { kind: "message", dm: "bob", from: "bob", gatewayUrl: gateway }
            : { kind: "message", thread: "general", from: "bob", gatewayUrl: gateway },
        );
      });

      await waitFor(() => {
        expect(screen.getAllByRole("button", { name: /^Reply to item / }).length).toBe(2);
        expect(screen.getByRole("button", { name: laneMode === "thread" ? "Reply to message" : "Quote message" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy();
      });

      view.unmount();
    }
  });

  it("T-1082 v4: negative authority preservation suppresses interactive controls for deleted thread, unreachable remote peer, offline gateway, and unanchored/streaming rows", async () => {
    // 1. Unanchored/streaming assistant rows in a session lane never gain list-item reply buttons.
    {
      const { ui } = await setupConversationHarness();
      const trishaKey = ui.sessionLaneKey("trisha", trishaAuth);
      ui.sessionStream.bindRuntimeSession(trishaKey, trishaAuth.sessionId);
      ui.sessionStream.seed(
        trishaKey,
        [
          {
            id: "streaming-row",
            messageId: "m_streaming_neg",
            role: "agent",
            from: "trisha",
            when: 100,
            text: "Streaming:\n\n1. Item one",
            settled: false,
            sourceSeq: "1",
          },
          {
            id: "nexus-occurrence:v1:unanchored-synthetic",
            messageId: "nexus-occurrence:v1:unanchored-synthetic",
            role: "agent",
            from: "trisha",
            when: 200,
            text: "Unanchored:\n\n1. Item two",
            settled: true,
            sourceSeq: "2",
          },
        ],
        true,
      );
      const Conversation = makeConversation(ui);
      const view = render(
        <Conversation
          params={{ mode: "session", target: "trisha", ...trishaAuth }}
          active={true}
          updateParams={() => {}}
        />,
      );
      await waitFor(() => expect(screen.getByText("Item one")).toBeTruthy());
      expect(screen.queryAllByRole("button", { name: /^Reply to item / })).toHaveLength(0);
      view.unmount();
    }

    // 2. Genuinely deleted thread suppresses Reply/Quote/Copy/list-item controls.
    {
      let threadsList = [{ name: "ephemeral", threadId: "t_eph", members: ["earl", "bob"], lastAt: 1000 }];
      const ctx = {
        backend: {
          invoke: vi.fn(async (verb: string) => {
            if (verb === "status") {
              return {
                configured: true,
                connected: true,
                writeAuthenticated: true,
                gatewayUrl: gateway,
                recordingMode: "gateway",
                localOperatorName: "earl",
                localOperatorProject: "p1",
              };
            }
            if (verb === "members") {
              return {
                members: [{ name: "bob", ...bobAuth, agent: "codex", kind: "local.agent", presence: "online" }],
              };
            }
            if (verb === "threads") return { threads: threadsList };
            if (verb === "runtimes") return { runtimes: [] };
            if (verb === "channel_roster") {
              return { members: [{ name: "bob", ...bobAuth, agent: "codex", kind: "local.agent" }] };
            }
            if (verb === "thread_history") {
              return {
                entries: [{ messageId: "m_del_1", from: "bob", when: 1000, summary: null, body: "Items:\n\n1. Alpha" }],
              };
            }
            if (verb === "thread_metadata") return { metadata: {} };
            return {};
          }),
        },
        events: { on: () => () => {} },
        storage: { get: (_k: string, f: unknown) => f, set: async () => {} },
        fail: vi.fn(),
        chatPlane: createChatPlaneContract(),
      } as unknown as PluginContext;
      const ui = new NexusUi(ctx);
      disposers.push(() => ui.dispose());
      await ui.store.refresh();
      const Conversation = makeConversation(ui);
      const view = render(
        <Conversation
          params={{ mode: "thread", target: "ephemeral", gatewayUrl: gateway, threadId: "t_eph" }}
          active={true}
          updateParams={() => {}}
        />,
      );
      await waitFor(() => {
        expect(screen.getAllByRole("button", { name: /^Reply to item / })).toHaveLength(1);
        expect(screen.getByRole("button", { name: "Reply to message" })).toBeTruthy();
      });

      threadsList = [];
      await act(async () => {
        await ui.store.refresh();
      });
      await waitFor(() => {
        expect(screen.getByTestId("nexus-thread-deleted")).toBeTruthy();
        expect(screen.queryAllByRole("button", { name: /^Reply to item / })).toHaveLength(0);
        expect(screen.queryByRole("button", { name: "Reply to message" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Copy message" })).toBeNull();
      });
      view.unmount();
    }

    // 3. Genuinely unreachable remote peer suppresses interactive reply/quote/comment controls.
    {
      const ctx = {
        backend: {
          invoke: vi.fn(async (verb: string) => {
            if (verb === "status") {
              return {
                configured: true,
                connected: true,
                writeAuthenticated: true,
                gatewayUrl: gateway,
                recordingMode: "gateway",
                localOperatorName: "earl",
                localOperatorProject: "p1",
              };
            }
            if (verb === "members") {
              return {
                members: [
                  {
                    name: "remote-bob",
                    agentId: "a_rbob",
                    sessionId: "s_rbob",
                    node: "remote-node",
                    agent: "codex",
                    kind: "remote.agent",
                    presence: "unreachable",
                  },
                ],
              };
            }
            if (verb === "threads") return { threads: [] };
            if (verb === "runtimes") return { runtimes: [] };
            if (verb === "channel_roster") {
              return {
                members: [{ name: "remote-bob", agentId: "a_rbob", sessionId: "s_rbob", agent: "codex", kind: "remote.agent" }],
              };
            }
            if (verb === "dm_history") {
              return {
                entries: [{ messageId: "m_rem_1", from: "remote-bob", when: 1000, summary: null, body: "Remote:\n\n1. Beta" }],
              };
            }
            return {};
          }),
        },
        events: { on: () => () => {} },
        storage: { get: (_k: string, f: unknown) => f, set: async () => {} },
        fail: vi.fn(),
        chatPlane: createChatPlaneContract(),
      } as unknown as PluginContext;
      const ui = new NexusUi(ctx);
      disposers.push(() => ui.dispose());
      await ui.store.refresh();
      const Conversation = makeConversation(ui);
      const view = render(
        <Conversation
          params={{ mode: "dm", target: "remote-bob", gatewayUrl: gateway, agentId: "a_rbob", sessionId: "s_rbob", node: "remote-node" }}
          active={true}
          updateParams={() => {}}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("nexus-remote-unreachable-banner")).toBeTruthy();
      });
      expect(screen.queryAllByRole("button", { name: /^Reply to item / })).toHaveLength(0);
      expect(screen.queryByRole("button", { name: "Quote message" })).toBeNull();
      view.unmount();
    }

    // 4. Offline gateway suppresses interactive reply/quote/comment controls.
    {
      let gatewayReachable = true;
      const ctx = {
        backend: {
          invoke: vi.fn(async (verb: string) => {
            if (verb === "status") {
              if (!gatewayReachable) {
                throw new Error(`nexus gateway unreachable at ${gateway}`);
              }
              return {
                configured: true,
                connected: true,
                writeAuthenticated: true,
                gatewayUrl: gateway,
                recordingMode: "gateway",
                localOperatorName: "earl",
                localOperatorProject: "p1",
              };
            }
            if (verb === "members") {
              return {
                members: [{ name: "bob", ...bobAuth, agent: "codex", kind: "local.agent", presence: "online" }],
              };
            }
            if (verb === "threads") {
              return {
                threads: [{ name: "offline-ch", threadId: "t_off", members: ["earl", "bob"], lastAt: 1000 }],
              };
            }
            if (verb === "runtimes") return { runtimes: [] };
            if (verb === "channel_roster") {
              return { members: [{ name: "bob", ...bobAuth, agent: "codex", kind: "local.agent" }] };
            }
            if (verb === "thread_history") {
              return {
                entries: [{ messageId: "m_off_1", from: "bob", when: 1000, summary: null, body: "Offline check:\n\n1. Gamma" }],
              };
            }
            if (verb === "thread_metadata") return { metadata: {} };
            return {};
          }),
        },
        events: { on: () => () => {} },
        storage: { get: (_k: string, f: unknown) => f, set: async () => {} },
        fail: vi.fn(),
        chatPlane: createChatPlaneContract(),
      } as unknown as PluginContext;
      const ui = new NexusUi(ctx);
      disposers.push(() => ui.dispose());
      await ui.store.refresh();
      const Conversation = makeConversation(ui);
      const view = render(
        <Conversation
          params={{ mode: "thread", target: "offline-ch", gatewayUrl: gateway, threadId: "t_off" }}
          active={true}
          updateParams={() => {}}
        />,
      );
      await waitFor(() => {
        expect(screen.getAllByRole("button", { name: /^Reply to item / })).toHaveLength(1);
        expect(screen.getByRole("button", { name: "Reply to message" })).toBeTruthy();
      });

      gatewayReachable = false;
      await act(async () => {
        await ui.store.refresh();
      });
      await waitFor(() => {
        expect(ui.store.getSnapshot().gatewayOffline).toBe(true);
      });
      expect(screen.queryAllByRole("button", { name: /^Reply to item / })).toHaveLength(0);
      expect(screen.queryByRole("button", { name: "Reply to message" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Copy message" })).toBeNull();
      view.unmount();
    }
  });
});
