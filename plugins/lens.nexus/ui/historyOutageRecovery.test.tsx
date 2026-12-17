// @vitest-environment jsdom
import { fleetLanesFrom } from "./nexusLanes.testShim";
import { act, cleanup, render, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

// T-973: "Could not load history for <agent>: nexus gateway not configured"
// (gateway.json missing) must clear once discovery recovers and a durable read
// succeeds / new rows arrive for that lane, without a click or remount. A
// lane's banner never clears because ANOTHER lane recovered.

const gateway = "http://127.0.0.1:7101";
const firstSession = { agentId: "a_one", sessionId: "s_one" };
const secondSession = { agentId: "a_two", sessionId: "s_two" };
const NOT_CONFIGURED =
  "nexus gateway not configured — set LENS_NEXUS_GATEWAY_URL, run `nexus gateway`";
const sessions: NexusUi[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  sessions.splice(0).forEach(ui => ui.dispose());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function workbench() {
  // Per-agent outage: which lanes' history reads still see no gateway.json.
  const server = { unconfigured: new Set(["Alpha", "Bravo"]), rows: ["original"] };
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    if (verb === "status") {
      return { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway",
        writeAuthenticated: true, localOperatorName: "viewer", localOperatorProject: "default" };
    }
    if (verb === "thread_history_cached") return { entries: [] };
    if (verb === "session_transcript_cached") return null;
    if (verb === "members" || verb === "channel_roster") {
      return { members: [
        { name: "Alpha", ...firstSession, kind: "local.agent", agent: "codex", presence: "online" },
        { name: "Bravo", ...secondSession, kind: "local.agent", agent: "codex", presence: "online" },
      ] };
    }
    if (verb === "threads") return { threads: [] };
    const name = String(args.name ?? args.target ?? "");
    const lane = name === "Bravo" ? secondSession : firstSession;
    if (verb === "queue_snapshot") return { target: name, sessionId: lane.sessionId, commands: [] };
    if (verb === "observe_tail") return { events: [], turnActive: false, live: true };
    if (verb === "session_transcript") {
      if (server.unconfigured.has(name)) throw new Error(NOT_CONFIGURED);
      return {
        events: server.rows.map((id, index) => ({ id: `${name}-${id}`, role: "agent", when: index + 1,
          text: `${name} history ${id}` })),
        head: { root_id: "file", revision: server.rows.length }, cursors: {},
        has_before: false, has_after: false,
      };
    }
    if (verb === "submission_recovery") return { sessionId: lane.sessionId, entries: [], dismissed: [] };
    return {};
  });
  const listeners = new Map<string, (payload: unknown) => void>();
  const events = { on: (stream: string, listener: (payload: unknown) => void) => {
    listeners.set(stream, listener);
    return () => { listeners.delete(stream); };
  } };
  let pushSeq = 0;
  // Gateway announces new durable rows for one lane (transcript head push).
  const pushRows = async (name: string) => {
    const lane = name === "Bravo" ? secondSession : firstSession;
    await act(async () => {
      listeners.get("session-stream")?.({ session: name, gateway, agentId: lane.agentId,
        runtimeSessionId: lane.sessionId, op: "transcript_updated", latestSeq: ++pushSeq });
      await vi.advanceTimersByTimeAsync(50);
    });
  };
  const ui = new NexusUi({
    backend: { invoke }, events, lanes: fleetLanesFrom(events),
    storage: { get: (_: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(), chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext);
  sessions.push(ui);
  await ui.store.refresh();
  const Conversation = makeConversation(ui);
  const view = render(<>
    <section aria-label="Alpha pane">
      <Conversation active params={{ mode: "session", target: "Alpha", gatewayUrl: gateway, ...firstSession }} updateParams={() => {}} />
    </section>
    <section aria-label="Bravo pane">
      <Conversation active params={{ mode: "session", target: "Bravo", gatewayUrl: gateway, ...secondSession }} updateParams={() => {}} />
    </section>
  </>);
  await act(async () => { await vi.advanceTimersByTimeAsync(25); });
  const pane = (name: string) => within(view.getByRole("region", { name: `${name} pane` }));
  return { ui, server, pane, pushRows };
}

it("clears the not-configured history banner once the lane's history reads again, and only for that lane", async () => {
  const { server, pane, pushRows } = await workbench();
  for (const name of ["Alpha", "Bravo"]) {
    const alert = pane(name).getByRole("alert");
    expect(alert.textContent).toContain(`Could not load history for ${name}`);
    expect(alert.textContent).toContain("nexus gateway not configured");
  }

  // Discovery recovers for Alpha only (gateway.json reappears) and new rows land.
  server.unconfigured.delete("Alpha");
  server.rows = ["original", "after recovery"];
  // Background schedule only: no Retry click, no remount, no explicit refresh.
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  await pushRows("Alpha");
  await pushRows("Bravo");

  expect(pane("Alpha").getByText("Alpha history after recovery")).toBeTruthy();
  expect(pane("Alpha").queryByRole("alert")).toBeNull();
  // Bravo's outage is still real; Alpha's recovery must not clear it.
  expect(pane("Bravo").getByRole("alert").textContent).toContain("nexus gateway not configured");
});
