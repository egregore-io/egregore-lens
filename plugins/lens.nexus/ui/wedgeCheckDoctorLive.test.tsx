// @vitest-environment jsdom
/** The live doctor, not stale client facts, drives a local session's band:
 * B (maintainer's "No output for 98h · queued 3") and C (old mux host after an upgrade). */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionWedgeCheckBand } from "./components/WedgeCheckStrip";
import { _resetAttachedTerminalSnapshotsForTest } from "./terminalProvider";
import { PREVIOUS_BUILD_NOTE } from "./wedgeCheck";

const NOW_MS = 1_797_841_814_573;

/** Exact `nexus agents doctor --json --name maintainer` entry read from Operator's live stack (read-only). */
const LIVE_DOCTOR_REPORT = {
  agentId: "a_s_0123456700864604a190cede60dc6fe1",
  name: "runner",
  sessionId: "s_01234567008732b19691b40b188b5409",
  harness: "agy",
  transport: "acp",
  registryActive: true,
  registryPresence: "busy",
  registrySessionPresence: "busy",
  registryOsPid: 925040,
  observedPidAlive: true,
  backendBound: true,
  acpLive: true,
  acpPhase: "Ready",
  activeTurn: false,
  inputHealth: "healthy",
  promptReadiness: "ready",
  promptReady: true,
  quotaExhausted: false,
  pendingDeliveries: 0,
  injectingDeliveries: 0,
  deliveryStalled: false,
  discrepancies: ["busy_without_active_turn"],
  healthy: false,
};
const LIVE_DOCTOR_AGENT = { agentId: LIVE_DOCTOR_REPORT.agentId, sessionId: LIVE_DOCTOR_REPORT.sessionId, gatewayUrl: "http://127.0.0.1:4100" };

beforeEach(() => {
  _resetAttachedTerminalSnapshotsForTest();
  vi.useFakeTimers({ toFake: ["Date"], now: NOW_MS });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

/** Three stale client-side queue entries and a 98h-old start: the old fallback's "No output for 98h · queued 3". */
const staleStream = {
  rows: new Map(),
  queueCommands: new Map([1, 2, 3].map(n => [`q${n}`, { commandId: `q${n}`, state: "queued", createdAt: NOW_MS - 98 * 3600 * 1000 } as never])),
  deliveryEvents: new Map(),
  turnActive: false,
} as never;

function band(doctor: (args: Record<string, unknown>) => unknown, props: { active?: boolean; session?: typeof LIVE_DOCTOR_AGENT; harness?: string; transport?: string } = {}) {
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => (verb === "agent_doctor" ? doctor(args) : { ok: true }));
  const session = props.session ?? LIVE_DOCTOR_AGENT;
  const ui = {
    ctx: { backend: { invoke } },
    refreshQueueProjection: vi.fn(async () => {}),
    createSessionMessageId: () => "cm_1",
    interruptSession: vi.fn(async () => {}),
    runAgentLifecycleAction: vi.fn(async () => {}),
  } as never;
  render(
    <SessionWedgeCheckBand
      ui={ui}
      target="runner"
      sessionAuthority={session}
      laneMember={{ agentId: session.agentId, name: "runner", sessionId: session.sessionId, agent: props.harness ?? "agy", presence: "busy" } as never}
      runtime={{ harness: props.harness ?? "agy", transport: props.transport ?? "acp", presence: "busy", active: true, startedAt: NOW_MS - 98 * 3600 * 1000 }}
      streamSnapshot={staleStream}
      liveSubagentsCount={0}
      pendingHitlCount={0}
      active={props.active ?? true}
    />,
  );
  return invoke;
}

it("B: an agy agent's live doctor shape in an unfocused pane is still read, and the stale 98h/queued banner never shows", async () => {
  const invoke = band(() => ({ available: true, checkedAtMs: NOW_MS, healthy: false, agent: LIVE_DOCTOR_REPORT, agents: [LIVE_DOCTOR_REPORT] }), { active: false });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_doctor", expect.objectContaining({ sessionId: LIVE_DOCTOR_AGENT.sessionId }), { read: true }));
  const strip = await screen.findByTestId("wedge-check-strip");
  expect(strip.textContent).toContain("agy is marked busy with no active turn");
  expect(strip.textContent).not.toContain("No output for");
  expect(strip.textContent).not.toContain("queued: 3");
});

it("B: a doctor that answers without this session says so instead of the stale banner", async () => {
  band(() => ({ available: true, checkedAtMs: NOW_MS, healthy: true, agent: null, agents: [] }));
  const strip = await screen.findByTestId("wedge-check-strip");
  expect(strip.textContent).toContain("Agent health check unavailable (no matching session)");
  expect(strip.textContent).not.toContain("No output for");
});

it("B: an unavailable doctor shows its reason instead of the stale banner", async () => {
  band(() => ({ available: false, reason: "daemon_ipc_unavailable" }));
  const strip = await screen.findByTestId("wedge-check-strip");
  expect(strip.textContent).toContain("Agent health check unavailable (daemon ipc unavailable)");
  expect(strip.textContent).not.toContain("No output for");
});

it("C: an old mux host after an upgrade is an info note, not a health alarm", async () => {
  const headed = {
    ...LIVE_DOCTOR_REPORT, harness: "claude", transport: "pty", registryPresence: "online", acpLive: undefined,
    discrepancies: ["mux_host_build_mismatch"], healthy: false,
  };
  band(() => ({ available: true, checkedAtMs: NOW_MS, healthy: false, agent: headed, agents: [headed] }), { harness: "claude", transport: "pty" });
  const strip = await screen.findByTestId("wedge-check-strip");
  expect(strip.getAttribute("data-tone")).toBe("info");
  expect(strip.getAttribute("data-verdict")).toBe("plain_fact");
  expect(strip.textContent).toContain(PREVIOUS_BUILD_NOTE);
  expect(strip.textContent).not.toContain("Health check");
  expect(screen.queryByTestId("wedge-check-badge")).toBeNull();
});

it("C: with a real fault too, the fault leads and the old build is only a fact", async () => {
  const both = { ...LIVE_DOCTOR_REPORT, discrepancies: ["mux_host_build_mismatch", "busy_without_active_turn"] };
  band(() => ({ available: true, checkedAtMs: NOW_MS, healthy: false, agent: both, agents: [both] }));
  const strip = await screen.findByTestId("wedge-check-strip");
  expect(strip.getAttribute("data-tone")).toBeNull();
  expect(strip.textContent).toContain("agy is marked busy with no active turn");
  expect(strip.textContent).toContain("previous Nexus build (restart to update)");
});

it("D: headed Claude mid-turn with no_prompt_anchor never shows a false Wedged band (keeps old-build info note only)", async () => {
  const claudeBusy = {
    ...LIVE_DOCTOR_REPORT,
    harness: "claude",
    transport: "pty",
    registryPresence: "busy",
    acpLive: undefined,
    activeTurn: true,
    promptReadiness: "not_ready:no_prompt_anchor",
    promptReady: false,
    discrepancies: ["mux_host_build_mismatch", "prompt_not_ready:no_prompt_anchor"],
    healthy: false,
  };
  band(() => ({ available: true, checkedAtMs: NOW_MS, healthy: false, agent: claudeBusy, agents: [claudeBusy] }), {
    harness: "claude",
    transport: "pty",
  });
  const strip = await screen.findByTestId("wedge-check-strip");
  expect(strip.getAttribute("data-verdict")).toBe("plain_fact");
  expect(strip.getAttribute("data-tone")).toBe("info");
  expect(strip.textContent).toContain(PREVIOUS_BUILD_NOTE);
  expect(screen.queryByTestId("wedge-check-badge")).toBeNull();
});

it("D: headed Claude with idle no_prompt_anchor (no blocking dialog) stays plain_fact, never confirmed_wedged", async () => {
  const claudeRedraw = {
    ...LIVE_DOCTOR_REPORT,
    harness: "claude",
    transport: "pty",
    registryPresence: "online",
    acpLive: undefined,
    activeTurn: false,
    promptReadiness: "not_ready:no_prompt_anchor",
    promptReady: false,
    discrepancies: ["prompt_not_ready:no_prompt_anchor"],
    healthy: false,
  };
  band(() => ({ available: true, checkedAtMs: NOW_MS, healthy: false, agent: claudeRedraw, agents: [claudeRedraw] }), {
    harness: "claude",
    transport: "pty",
  });
  const strip = await screen.findByTestId("wedge-check-strip");
  expect(strip.getAttribute("data-verdict")).toBe("plain_fact");
  expect(screen.queryByTestId("wedge-check-badge")).toBeNull();
});

it("D: headed Claude with a genuine blocking_dialog still reports confirmed_wedged", async () => {
  const claudeDialog = {
    ...LIVE_DOCTOR_REPORT,
    harness: "claude",
    transport: "pty",
    registryPresence: "busy",
    acpLive: undefined,
    activeTurn: true,
    promptReadiness: "not_ready:blocking_dialog:a native dialog is asking for a choice",
    promptReady: false,
    discrepancies: ["prompt_not_ready:blocking_dialog:a native dialog is asking for a choice"],
    healthy: false,
  };
  band(() => ({ available: true, checkedAtMs: NOW_MS, healthy: false, agent: claudeDialog, agents: [claudeDialog] }), {
    harness: "claude",
    transport: "pty",
  });
  const strip = await screen.findByTestId("wedge-check-strip");
  expect(strip.getAttribute("data-verdict")).toBe("confirmed_wedged");
  expect(screen.getByTestId("wedge-check-badge").textContent).toContain("Wedged");
});

it("D: headed Claude transient busy_without_active_turn on turn start never flashes Wedged and clears on one-shot re-check", async () => {
  vi.useFakeTimers({ now: NOW_MS });
  let calls = 0;
  const transient = {
    ...LIVE_DOCTOR_REPORT,
    harness: "claude",
    transport: "pty",
    registryPresence: "busy",
    acpLive: undefined,
    activeTurn: false,
    discrepancies: ["busy_without_active_turn"],
    healthy: false,
  };
  const settled = {
    ...transient,
    activeTurn: true,
    discrepancies: [],
    healthy: true,
  };
  const invoke = band(
    () => {
      calls += 1;
      const agent = calls === 1 ? transient : settled;
      return { available: true, checkedAtMs: NOW_MS, healthy: agent.healthy, agent, agents: [agent] };
    },
    { harness: "claude", transport: "pty" },
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  // Held during the single 1500ms confirmation window so no false Wedged flashes on turn start.
  expect(screen.queryByTestId("wedge-check-strip")).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1600);
  });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId("wedge-check-strip")).toBeNull();
});

it("D: headed Claude persistent busy_without_active_turn still surfaces Wedged after one-shot confirmation", async () => {
  vi.useFakeTimers({ now: NOW_MS });
  const stuck = {
    ...LIVE_DOCTOR_REPORT,
    harness: "claude",
    transport: "pty",
    registryPresence: "busy",
    acpLive: undefined,
    activeTurn: false,
    discrepancies: ["busy_without_active_turn"],
    healthy: false,
  };
  const invoke = band(
    () => ({ available: true, checkedAtMs: NOW_MS, healthy: false, agent: stuck, agents: [stuck] }),
    { harness: "claude", transport: "pty" },
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1600);
  });
  expect(invoke).toHaveBeenCalledTimes(2);
  const strip = screen.getByTestId("wedge-check-strip");
  expect(strip.getAttribute("data-verdict")).toBe("confirmed_wedged");
  expect(screen.getByTestId("wedge-check-badge").textContent).toContain("Wedged");
});

it("clears the band after delivery recovers even while doctor remembers a stall", async () => {
  const agent = {
    ...LIVE_DOCTOR_REPORT, registryPresence: "online", registrySessionPresence: "online",
    healthy: true, deliveryStalled: true, discrepancies: [],
  };
  const invoke = band(() => ({ available: true, checkedAtMs: NOW_MS, healthy: true, agent, agents: [agent] }));
  expect(invoke).toHaveBeenCalledWith("agent_doctor", expect.anything(), { read: true });
  await act(async () => { await Promise.resolve(); });
  expect(screen.queryByTestId("wedge-check-strip")).toBeNull();
});

it.each([
  { deliveryStalled: true, pendingDeliveries: 1, discrepancies: [] },
  { deliveryStalled: true, injectingDeliveries: 1, discrepancies: [] },
  { deliveryStalled: false, discrepancies: ["delivery_stalled"] },
])("keeps a current delivery stall visible with %o", async (evidence) => {
  const agent = { ...LIVE_DOCTOR_REPORT, ...evidence };
  band(() => ({ available: true, checkedAtMs: NOW_MS, healthy: false, agent, agents: [agent] }));
  expect((await screen.findByTestId("wedge-check-strip")).textContent).toContain("Message delivery stalled");
});
