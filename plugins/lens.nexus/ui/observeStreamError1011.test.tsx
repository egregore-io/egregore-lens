// @vitest-environment jsdom
// Observe 1011 loop (r11 + Nexus .72): the observe reader parks after N
// identical Gateway 1011 closes and the chat shows a stream error with one
// Retry; a Dispatching send settles from the daemon's command transition
// (submission recovery, HTTP) even while observe is down.
import { fleetLanesFrom } from "./nexusLanes.testShim";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const gateway = "http://127.0.0.1:4100";
const LANE = { agentId: "a_coordinator", sessionId: "s_coordinator" };
const sessions: NexusUi[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  sessions.splice(0).forEach((ui) => ui.dispose());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(options: {
  observeDown?: boolean;
  prompt?: (args: Record<string, unknown>) => unknown;
  recovery?: (args: Record<string, unknown>) => unknown;
  retryFails?: boolean;
} = {}) {
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    if (verb === "status") {
      return { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway",
        sourceGeneration: "gen-1", writeAuthenticated: true, localOperatorName: "Principal", localOperatorProject: "default" };
    }
    if (verb === "thread_history_cached") return { entries: [] };
    if (verb === "session_transcript_cached") return null;
    if (verb === "members" || verb === "channel_roster") {
      return { members: [{ name: "coordinator", ...LANE, kind: "local.agent", agent: "claude", presence: "online" }] };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "queue_snapshot") {
      return { target: "coordinator", sessionId: LANE.sessionId, sourceGeneration: "gen-1", commands: [] };
    }
    if (verb === "observe_tail") {
      if (options.observeDown) throw new Error("observe websocket ended (code 1011: boom)");
      return { events: [], turnActive: false, live: true };
    }
    if (verb === "session_transcript") {
      return { events: [], head: { root_id: "file", revision: 0 }, cursors: {}, has_before: false, has_after: false };
    }
    if (verb === "submission_recovery") {
      if (options.recovery) return options.recovery(args);
      return { sessionId: LANE.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
    }
    if (verb === "observe_retry" && options.retryFails) throw new Error("offline");
    if (verb === "prompt" && options.prompt) return options.prompt(args);
    return {};
  });
  const listeners = new Map<string, (payload: unknown) => void>();
  const events = { on: (stream: string, listener: (payload: unknown) => void) => {
    listeners.set(stream, listener);
    return () => { listeners.delete(stream); };
  } };
  const ui = new NexusUi({
    backend: { invoke }, events, lanes: fleetLanesFrom(events),
    storage: { get: (_: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(), chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext);
  sessions.push(ui);
  const emit = async (payload: Record<string, unknown>) => {
    await act(async () => {
      listeners.get("session-stream")?.({ session: "coordinator", gateway, ...LANE,
        runtimeSessionId: LANE.sessionId, ...payload });
      await vi.advanceTimersByTimeAsync(50);
    });
  };
  return { ui, invoke, emit };
}

it("shows the stream error with the close reason and Retry restarts observe once", async () => {
  const { ui, invoke, emit } = setup();
  await ui.store.refresh();
  const Conversation = makeConversation(ui);
  const view = render(
    <Conversation active params={{ mode: "session", target: "coordinator", gatewayUrl: gateway, ...LANE }} updateParams={() => {}} />,
  );
  await act(async () => { await vi.advanceTimersByTimeAsync(25); });
  expect(view.queryByTestId("observe-stream-error")).toBeNull();

  await emit({ op: "stream_error", active: true, closeCode: 1011,
    closeReason: "TypeError: frame.kind is undefined", count: 3 });

  const notice = view.getByTestId("observe-stream-error");
  expect(notice.getAttribute("role")).toBe("alert");
  expect(notice.textContent).toContain("TypeError: frame.kind is undefined");
  const retry = within(notice).getByRole("button", { name: "Retry" });
  await act(async () => {
    fireEvent.click(retry);
    await vi.advanceTimersByTimeAsync(25);
  });

  const retries = invoke.mock.calls.filter(([verb]) => verb === "observe_retry");
  expect(retries).toHaveLength(1);
  expect(retries[0]![1]).toMatchObject({ name: "coordinator", ...LANE, gateway });
  expect(view.queryByTestId("observe-stream-error")).toBeNull();

  // Event-driven only: nothing retries again on its own.
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(invoke.mock.calls.filter(([verb]) => verb === "observe_retry")).toHaveLength(1);
});

it("settles a Dispatching send from the daemon's command transition while observe is down", async () => {
  // The daemon's own command ledger, read over HTTP by submission recovery
  // (independent of the observe socket). The send is typed into the headed
  // TUI ("started") and completes a few seconds later.
  const journal = new Map<string, { text: string; createdAt: number }>();
  let daemonState: "started" | "completed" = "started";
  let promptedAt = 0;
  let asked = 0;
  const { ui } = setup({
    observeDown: true,
    prompt: (args) => {
      const cid = String(args.clientMessageId);
      journal.set(cid, { text: String(args.message), createdAt: Date.now() });
      promptedAt = Date.now();
      return {
        disposition: "acknowledged", sessionId: LANE.sessionId, clientMessageId: cid,
        sourceGeneration: "gen-1",
        receipt: { commandId: "cmd-1", clientMessageId: cid, sessionId: LANE.sessionId,
          state: "started", seq: 3, revision: 2 },
      };
    },
    recovery: (args) => {
      const wanted = (args.named as string[] | undefined) ?? [];
      asked += 1;
      if (promptedAt && Date.now() - promptedAt >= 4_000) daemonState = "completed";
      return {
        sessionId: LANE.sessionId, sourceGeneration: "gen-1", dismissed: [],
        entries: [...journal].filter(([cid]) => wanted.includes(cid)).map(([cid, record]) => ({
          clientMessageId: cid, text: record.text, createdAt: record.createdAt, operation: "prompt",
          status: "accepted", lookupSequence: daemonState === "completed" ? 4 : 3,
          lookupRevision: daemonState === "completed" ? 3 : 2,
          command: { commandId: "cmd-1", clientMessageId: cid, sessionId: LANE.sessionId,
            text: record.text, state: daemonState, mode: "queue",
            seq: daemonState === "completed" ? 4 : 3, revision: daemonState === "completed" ? 3 : 2,
            correlationOwned: true, createdAt: record.createdAt },
        })),
      };
    },
  });
  await ui.store.refresh();
  const unobserve = ui.retainSessionObserver("coordinator", LANE.sessionId, LANE);
  await ui.bootstrapSession("coordinator", LANE.sessionId, true, LANE).catch(() => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(25); });

  await act(async () => {
    await ui.send("session", "coordinator", "was there a delay?", {
      clientMessageId: "cm-delay-1",
      sessionAuthority: LANE,
    });
    await vi.advanceTimersByTimeAsync(25);
  });
  const queued = () => ui.queueProjection("coordinator", LANE).messages
    .filter((m) => m.content === "was there a delay?");
  expect(queued()).toHaveLength(1);
  expect(queued()[0]!.deliveryEvidence).toBe("dispatching");

  // No observe frame ever arrives; the daemon's completed transition settles it.
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(queued()).toHaveLength(0);
  const mine = ui.sessionConversationRows("coordinator", "Principal", LANE)
    .filter((row) => row.body === "was there a delay?");
  expect(mine.length).toBeLessThanOrEqual(1);
  // It is done, so nobody asks any more.
  const before = asked;
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  expect(asked).toBe(before);
  unobserve();
});

it("keeps the stream error and its Retry when the retry request itself fails", async () => {
  const { ui, invoke, emit } = setup({ retryFails: true });
  await ui.store.refresh();
  const Conversation = makeConversation(ui);
  const view = render(
    <Conversation active params={{ mode: "session", target: "coordinator", gatewayUrl: gateway, ...LANE }} updateParams={() => {}} />,
  );
  await act(async () => { await vi.advanceTimersByTimeAsync(25); });
  await emit({ op: "stream_error", active: true, closeCode: 1011,
    closeReason: "TypeError: frame.kind is undefined", count: 3 });

  const retry = within(view.getByTestId("observe-stream-error")).getByRole("button", { name: "Retry" });
  await act(async () => {
    fireEvent.click(retry);
    await vi.advanceTimersByTimeAsync(25);
  });

  expect(invoke.mock.calls.filter(([verb]) => verb === "observe_retry")).toHaveLength(1);
  const notice = view.getByTestId("observe-stream-error");
  expect(within(notice).getByRole("button", { name: "Retry" })).toBeTruthy();
});
