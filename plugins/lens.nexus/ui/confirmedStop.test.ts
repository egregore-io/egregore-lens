// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const LANE = { agentId: "a_1", sessionId: "s_1" };
const gatewayUrl = "http://127.0.0.1:4100";
const open: NexusUi[] = [];
afterEach(() => open.splice(0).forEach((ui) => ui.dispose()));

/** A chat whose agent is in a turn, and what Nexus answers to a stop. */
async function working(answer: object) {
  const answers: Record<string, unknown> = {
    status: { configured: true, connected: true, gatewayUrl, recordingMode: "gateway", sourceGeneration: "g", writeAuthenticated: true, localOperatorName: "Me", localOperatorProject: "p" },
    members: { members: [{ name: "one", ...LANE, agent: "claude", presence: "busy", turnActive: true }] }, threads: { threads: [] },
    interrupt: { sessionId: LANE.sessionId, ...answer },
  };
  const ui = new NexusUi({
    backend: { invoke: vi.fn(async (verb: string) => answers[verb] ?? {}) }, events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} }, fail: vi.fn(),
  } as unknown as PluginContext);
  open.push(ui);
  await ui.store.refresh();
  const lane = ui.sessionLaneKey("one", LANE);
  let seq = 0;
  const says = (state: "nativeOpen" | "verifiedIdle", revision: number) => ui.sessionStream.apply({
    session: "one", laneKey: lane, runtimeSessionId: LANE.sessionId, op: "queue_snapshot", queueSequence: ++seq, commands: [],
    observation: { sessionId: LANE.sessionId, state, owner: "o", revision, steerCapability: "none" },
  } as never);
  says("nativeOpen", 5);
  const works = () => ui.sessionStream.getSnapshot(lane).turnActive;
  expect(works()).toBe(true);
  return { says, works, stop: () => ui.interruptSession("one", "stop-1", LANE) };
}

it("takes a turn that Nexus says it interrupted as over, until it names a newer one", async () => {
  const chat = await working({ interrupted: true });
  await chat.stop();
  expect(chat.works()).toBe(false);
  // It goes on naming the same turn as open, while only helpers run.
  chat.says("nativeOpen", 5);
  expect(chat.works()).toBe(false);
  chat.says("nativeOpen", 6);
  expect(chat.works()).toBe(true);
});

it("goes on working when Nexus says that it did not interrupt", async () => {
  const chat = await working({ interrupted: false });
  expect(await chat.stop()).toEqual({ interrupted: false });
  expect(chat.works()).toBe(true);
});
