import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { isPromptAfterRefusal, promptIdAfterRefusal, wasRefusedWithoutTurn } from "./refusedSteer";
import { NexusUi } from "./runtime";

const STEER = "lens:nexus:worker:k1:abcdefgh";
const PROMPT = `${STEER}:prompt`;
const LANE = { agentId: "a_1", sessionId: "s_1" };
type Args = Record<string, unknown>;

async function mount(answers: Record<string, unknown>) {
  const invoke = vi.fn(async (verb: string, args?: unknown): Promise<unknown> => {
    const answer = answers[verb];
    if (answer instanceof Error) throw answer;
    if (typeof answer === "function") return answer(args);
    if (answer !== undefined) return answer;
    if (verb === "session_transcript") return { events: [], total: 0 };
    if (verb === "submission_recovery") return { sessionId: "s_1", sourceGeneration: "source", entries: [], dismissed: [] };
    throw new Error(`unexpected verb ${verb}`);
  });
  const kv = new Map<string, unknown>();
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    backend: { invoke }, nav: { openSurface: vi.fn() }, events: { on: () => () => undefined }, fail: vi.fn(),
    storage: { has: (k: string) => kv.has(k), get: (k: string, fallback?: unknown) => kv.has(k) ? kv.get(k) : fallback,
      set: async (k: string, v: unknown) => void kv.set(k, v), delete: async (k: string) => void kv.delete(k),
      keys: () => [...kv.keys()], clear: async () => kv.clear() },
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  await ui.store.refresh();
  ui.sessionStream.bindRuntimeSession("worker", "s_1");
  const rows = () => ui.sessionOutgoing.project("worker", [], "me").map((row) =>
    [row.clientMessageId, row.outgoingStatus, row.outgoingRetryable, row.outgoingReason]);
  const sent = (verb: string) => invoke.mock.calls.filter(([name]) => name === verb).map(([, args]) => args as Args);
  return { ui, invoke, rows, sent };
}

const CONNECTED = {
  status: { configured: true, connected: true, gatewayUrl: "http://g", writeAuthenticated: true },
  threads: { threads: [] },
  members: { members: [{ ...LANE, name: "worker", agent: "some-program", role: null, presence: "online", currentWork: null }] },
};
const refused = (args: Args) => ({ disposition: "refused_no_turn", clientMessageId: args.clientMessageId, sessionId: "s_1" });
const receipt = (state: string) => (args: Args) => ({ disposition: "acknowledged", sessionId: "s_1", clientMessageId: args.clientMessageId,
  receipt: { commandId: `cmd-${String(args.clientMessageId)}`, clientMessageId: args.clientMessageId, sessionId: "s_1", state, revision: 2, seq: 9 } });
const failedSteer = (extra: Args = {}) => ({ commandId: "cmd-steer", clientMessageId: STEER, sessionId: "s_1", text: "hello", state: "failed" as const,
  mode: "redirect", createdAt: 1, revision: 2, sequence: 5, error: "no active turn to steer", errorCode: -32006, correlationOwned: true, ...extra });

it("makes one ID from a refused one, within Nexus's limit", () => {
  expect(promptIdAfterRefusal(STEER)).toBe(PROMPT);
  expect(isPromptAfterRefusal(PROMPT)).toBe(true);
  expect(isPromptAfterRefusal(STEER)).toBe(false);
  expect(promptIdAfterRefusal("a".repeat(249))).toHaveLength(256);
  expect(promptIdAfterRefusal("a".repeat(250))).toBeNull();
  expect(promptIdAfterRefusal("ü".repeat(125))).toBeNull();
});

it.each([
  [{}, true], [{ errorCode: -32011 }, false], [{ errorCode: undefined }, false], [{ mode: "queue" }, false],
  [{ state: "saving" }, false], [{ correlationOwned: false }, false], [{ deliveryEvidence: "terminal_uncertain" }, false],
])("takes only Nexus's own record for a refusal: %j", (extra, expected) => {
  expect(wasRefusedWithoutTurn(failedSteer(extra) as Parameters<typeof wasRefusedWithoutTurn>[0])).toBe(expected);
});

describe("a steer that met no turn", () => {
  it("goes once as a prompt, and never shows as failed", async () => {
    let answer!: (value: unknown) => void;
    const { ui, rows, sent } = await mount({ ...CONNECTED, prompt: receipt("queued"),
      steer: () => new Promise((resolve) => { answer = resolve; }) });
    const seen = new Set<unknown>();
    ui.sessionOutgoing.subscribe(() => { for (const { row } of (ui.sessionOutgoing as any).rows.values()) seen.add(row.status); });
    const sending = ui.steerSession("worker", "hello", STEER);
    await Promise.resolve();
    // Nexus's push about the refused command is faster than the answer.
    ui.sessionStream.apply({ session: "worker", runtimeSessionId: "s_1", op: "queue_transition",
      command: failedSteer(), queueSequence: 5, correlationCurrent: true } as any);
    answer(refused({ clientMessageId: STEER }));
    await sending;
    expect(sent("steer")).toHaveLength(1);
    expect(sent("prompt")).toEqual([expect.objectContaining({ message: "hello", clientMessageId: PROMPT, retry: true })]);
    expect(seen.has("failed")).toBe(false);
    expect((ui.sessionOutgoing as any).rows.size).toBe(1);
    expect(rows().every(([id]) => id === PROMPT)).toBe(true);
    expect(ui.sessionStream.isQueueCommandDismissed("worker", "cmd-steer")).toBe(true);
    ui.dispose();
  });

  it.each([
    ["no answer", new Error("timed out")],
    ["an unknown result", { disposition: "ack_pending_uncertain", clientMessageId: STEER, sessionId: "s_1" }],
    ["a refusal in words only", new Error("no active turn to steer")],
    ["another message's refusal", { disposition: "refused_no_turn", clientMessageId: "other", sessionId: "s_1" }],
    ["another session's refusal", { disposition: "refused_no_turn", clientMessageId: STEER, sessionId: "s_2" }],
  ])("is not sent again after %s", async (_name, steer) => {
    const { ui, sent } = await mount({ ...CONNECTED, steer, prompt: receipt("queued") });
    await ui.steerSession("worker", "hello", STEER);
    expect(sent("prompt")).toEqual([]);
    ui.dispose();
  });

  it("goes as the same prompt when it is retried later", async () => {
    const { ui, sent } = await mount({ ...CONNECTED, prompt: receipt("queued") });
    ui.sessionStream.apply({ session: "worker", runtimeSessionId: "s_1", op: "queue_transition",
      command: failedSteer(), queueSequence: 5, correlationCurrent: true } as any);
    await ui.retryQueuedMessage("worker", "cmd-steer");
    expect(sent("prompt")).toEqual([expect.objectContaining({ clientMessageId: PROMPT, message: "hello" })]);
    ui.dispose();
  });

  it("keeps an unknown one from being retried", async () => {
    const { ui, sent } = await mount({ ...CONNECTED, prompt: receipt("queued") });
    ui.sessionStream.apply({ session: "worker", runtimeSessionId: "s_1", op: "queue_transition",
      command: failedSteer({ errorCode: -32011, deliveryEvidence: "terminal_uncertain" }), queueSequence: 5, correlationCurrent: true } as any);
    await expect(ui.retryQueuedMessage("worker", "cmd-steer")).rejects.toThrow("unconfirmed");
    expect(sent("prompt")).toEqual([]);
    ui.dispose();
  });
});

it("shows one message after a restart, not a failed one and a sent one", async () => {
  // What Nexus still lists, and what the backend kept of the refusal.
  const { ui } = await mount({ ...CONNECTED,
    submission_recovery: { sessionId: "s_1", sourceGeneration: "source", entries: [],
      dismissed: [{ commandId: "cmd-steer", clientMessageId: STEER, evidence: "other" }] },
    queue_snapshot: { sourceGeneration: "source", target: "worker", sessionId: "s_1", turnActive: false, steerCapability: "none",
      seq: 9, revision: 2, commands: [
        { ...failedSteer(), seq: 5 },
        { commandId: "cmd-prompt", clientMessageId: PROMPT, sessionId: "s_1", text: "hello", state: "queued", mode: "queue",
          seq: 9, revision: 2, createdAt: 2, correlationOwned: true },
      ] } });
  await ui.refreshQueueProjection("worker");
  (ui as unknown as { startSubmissionRecovery(target: string): void }).startSubmissionRecovery("worker");
  const shown = () => ui.queueProjection("worker").messages.map((message) => message.clientMessageId);
  await vi.waitFor(() => expect(shown()).toEqual([PROMPT]));
  ui.dispose();
});

it("counts an ok that returns a failed command as not sent", async () => {
  const { ui, rows } = await mount({ ...CONNECTED, prompt: receipt("failed") });
  await ui.send("session", "worker", "hello", { clientMessageId: "one" });
  expect(rows()).toEqual([["one", "failed", expect.anything(), "Nexus did not send this message"]]);
  expect(ui.awaitedAnswers.get("worker")).toBeUndefined();
  ui.dispose();
});
