// @vitest-environment jsdom
// after an idle auto compaction ends, the lane drops its "Compacting
// context" chip, shows the context ring and the terminal door again, and an
// auto compaction is never labelled "manual".
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { resetSurfaceHeadersForTest } from "@/ui/workbench/frame/surfaceHeader";
import { makeConversation } from "./components/Conversation";
import { makeFramedConversation } from "./laneHeader";
import type { PluginContext, SurfaceRenderProps } from "./plugin-api";
import { describeDesigns, plusRows, type Design } from "@/testing/composerDesigns";
import { NexusUi } from "./runtime";
import {
  COMPACTION_STALE_TIMEOUT_MS,
  NexusSessionStreamStore,
  type NexusSessionStreamMutation,
} from "./sessionStreamStore";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));
vi.mock("@/ui/terminal/TerminalPane", () => ({
  TerminalPane: () => <div data-testid="terminal-pane-stub" />,
}));

const gateway = "http://127.0.0.1:7777";
const ids = { agentId: "a_helper", sessionId: "s_helper" };
const authority = { ...ids, gatewayUrl: gateway };
const autoEpisode = { operationId: "cmp_idle_auto", source: "claude-hook", trigger: "auto" } as const;
const manualEpisode = { operationId: "cmp_manual", source: "claude-hook", trigger: "manual" } as const;
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  resetSurfaceHeadersForTest();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mountAgentLane() {
  const runtimes = [
    { agentId: ids.agentId, runtimeId: ids.sessionId, active: true, harness: "claude", transport: "pty", presence: "online" },
  ];
  const invoke = vi.fn(async (verb: string) => {
    switch (verb) {
      case "status": return { configured: true, connected: true, gatewayUrl: gateway, writeAuthenticated: true, recordingMode: "gateway" };
      case "members": return { members: [{ name: "HELPER", ...ids, agent: "claude", presence: "online" }] };
      case "runtimes":
      case "agent_runtimes": return { runtimes };
      case "threads": return { threads: [] };
      case "observe_tail": return { events: [], turnActive: false };
      case "session_transcript": return { events: [] };
      case "queue_snapshot": return { target: "HELPER", sessionId: ids.sessionId, commands: [], seq: 0, revision: 0 };
      case "commands": return { harness: "claude", catalogVersion: "t", commands: [] };
      default: return {};
    }
  });
  const ctx = {
    backend: { invoke },
    events: { on: () => () => {} },
    nav: { openSurface: vi.fn() },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  const Framed = makeFramedConversation(ui, makeConversation(ui));
  const params = { mode: "session", target: "HELPER", ...authority };
  render(
    <SurfaceFrame frameKey="lane-helper" placement="main" title="HELPER" policy={() => ({ placement: "main", title: "HELPER", handlers: {} })}>
      <Framed {...({ params, active: true, updateParams: () => {} } as unknown as SurfaceRenderProps)} />
    </SurfaceFrame>,
  );
  await act(async () => {});
  const key = ui.sessionLaneKey("HELPER", authority);
  const apply = (mutation: Omit<NexusSessionStreamMutation, "session" | "laneKey">) =>
    act(() => ui.sessionStream.apply({ ...mutation, session: "HELPER", laneKey: key } as NexusSessionStreamMutation));
  return { ui, key, apply };
}

/** The limits and the terminal are in reach: on the bar today, in the plus menu of the framed composer. */
async function expectControls(design: Design) {
  if (design === "framed") {
    await waitFor(async () => expect(await plusRows()).toMatch(/Context and limits.*terminal/i));
    return;
  }
  await waitFor(() => expect(screen.queryByTestId("composer-terminal-door")).not.toBeNull());
  expect(document.querySelector(".lens-composer-usage-ring")).not.toBeNull();
}
const compactingChips = () => [
  ...screen.queryAllByTestId("nexus-compacting-composer-cue"),
  ...screen.queryAllByTestId("nexus-compacting-strip").filter((el) => el.getAttribute("data-state") === "active"),
];

describeDesigns("the lane after an idle auto compaction", (design) => {
  it("an idle auto compaction start then its completion: the chip is gone, the ring and terminal door are shown", async () => {
    const { apply } = await mountAgentLane();
    await expectControls(design);

    apply({ op: "compaction_state", state: "active", compaction: { ...autoEpisode, phase: "started" } });
    expect(compactingChips().length).toBeGreaterThan(0);

    apply({ op: "compaction_state", state: "completed", compaction: { ...autoEpisode, phase: "ended" } });
    expect(compactingChips()).toHaveLength(0);
    expect(screen.queryByText("Compacting context")).toBeNull();
    await expectControls(design);
  });

  it("an ended idle episode replayed by a reattach snapshot does not bring the chip back", async () => {
    const { apply } = await mountAgentLane();
    apply({ op: "compaction_state", state: "active", compaction: { ...autoEpisode, phase: "started" } });
    apply({ op: "compaction_state", state: "completed", compaction: { ...autoEpisode, phase: "ended" } });
    // A later display clear (any source), then the source re-announces the same unsettled episode.
    apply({ op: "compaction_state", state: "cleared", reason: "cleared", compaction: { ...autoEpisode, phase: "cleared" } });
    apply({ op: "compaction_state", state: "active", compactionStartObserved: false, compaction: { ...autoEpisode, phase: "started" } });
    expect(compactingChips()).toHaveLength(0);
    await expectControls(design);
  });

  it("an auto trigger is never labelled manual", async () => {
    const { apply } = await mountAgentLane();
    apply({ op: "compaction_state", state: "active", compaction: { ...autoEpisode, phase: "started" } });
    const cue = screen.getByTestId("nexus-compacting-composer-cue");
    expect(cue.getAttribute("title")).toBe("Compacting context · auto");
    expect(cue.textContent).toContain("auto");
    const strip = screen.getByTestId("nexus-compacting-strip");
    expect(strip.getAttribute("title")).toBe("Compacting context · auto");
    expect(document.body.textContent).not.toContain("manual");
    expect(document.body.innerHTML).not.toContain("· manual");
  });

  it("a manual compaction still shows manual while it is live", async () => {
    const { apply } = await mountAgentLane();
    apply({ op: "compaction_state", state: "active", compaction: { ...manualEpisode, phase: "started" } });
    const cue = screen.getByTestId("nexus-compacting-composer-cue");
    expect(cue.getAttribute("title")).toBe("Compacting context · manual");
    expect(cue.textContent).toContain("manual");
    expect(screen.getByTestId("nexus-compacting-strip").getAttribute("title")).toBe("Compacting context · manual");
    apply({ op: "compaction_state", state: "completed", compaction: { ...manualEpisode, phase: "ended" } });
    expect(compactingChips()).toHaveLength(0);
  });
});

describe("the episode ends on its evidence and stays ended", () => {
  const lane = "lane-helper";
  const start = (store: NexusSessionStreamStore, observed = true) =>
    store.apply({ op: "compaction_state", session: lane, state: "active",
      ...(observed ? {} : { compactionStartObserved: false }),
      compaction: { ...autoEpisode, phase: "started" } } as NexusSessionStreamMutation);

  it("completion ends the idle auto episode with its auto trigger", () => {
    const store = new NexusSessionStreamStore();
    start(store);
    expect(store.getSnapshot(lane).compaction.active?.trigger).toBe("auto");
    store.apply({ op: "compaction_state", session: lane, state: "completed",
      compaction: { operationId: autoEpisode.operationId, source: autoEpisode.source, phase: "ended" } } as NexusSessionStreamMutation);
    expect(store.getSnapshot(lane).compaction.active).toBeNull();
    expect(store.getSnapshot(lane).compaction.lastCompleted?.trigger).toBe("auto");
  });

  it("a missed completion ends at the bounded ceiling, and a replayed start of that episode cannot reopen it", () => {
    vi.useFakeTimers();
    const store = new NexusSessionStreamStore();
    start(store);
    vi.advanceTimersByTime(COMPACTION_STALE_TIMEOUT_MS + 1);
    expect(store.getSnapshot(lane).compaction.active).toBeNull();
    start(store, false);
    expect(store.getSnapshot(lane).compaction.active).toBeNull();
    // A new episode is still shown.
    store.apply({ op: "compaction_state", session: lane, state: "active",
      compaction: { ...autoEpisode, operationId: "cmp_next", phase: "started" } } as NexusSessionStreamMutation);
    expect(store.getSnapshot(lane).compaction.active?.operationId).toBe("cmp_next");
    store.dispose();
  });

  it("an episode only lost to a disconnect is still recovered by its re-announcement", () => {
    const store = new NexusSessionStreamStore();
    start(store);
    store.apply({ op: "compaction_state", session: lane, state: "cleared", reason: "disconnect" } as NexusSessionStreamMutation);
    expect(store.getSnapshot(lane).compaction.active).toBeNull();
    start(store, false);
    expect(store.getSnapshot(lane).compaction.active?.operationId).toBe(autoEpisode.operationId);
  });
});

describe("the ended-episode memory is bounded and retired with its lane", () => {
  const key = { ...autoEpisode, phase: "started" as const };
  const startOn = (store: NexusSessionStreamStore, lane: string, operationId: string = autoEpisode.operationId, observed = true) =>
    store.apply({ op: "compaction_state", session: lane, state: "active",
      ...(observed ? {} : { compactionStartObserved: false }),
      compaction: { ...key, operationId } } as NexusSessionStreamMutation);
  const endOn = (store: NexusSessionStreamStore, lane: string, operationId: string = autoEpisode.operationId) =>
    store.apply({ op: "compaction_state", session: lane, state: "completed",
      compaction: { operationId, source: autoEpisode.source, phase: "ended" } } as NexusSessionStreamMutation);
  const clearDisplay = (store: NexusSessionStreamStore, lane: string) =>
    store.apply({ op: "compaction_state", session: lane, state: "cleared", reason: "disconnect" } as NexusSessionStreamMutation);

  it("the same lane keeps suppressing a replay across a remount (transcript eviction) and a disconnect", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("lane-a", "s_a");
    startOn(store, "lane-a");
    endOn(store, "lane-a");
    store.evictTranscriptCache("lane-a");
    clearDisplay(store, "lane-a");
    startOn(store, "lane-a", autoEpisode.operationId, false);
    expect(store.getSnapshot("lane-a").compaction.active).toBeNull();
  });

  it("a discarded lane identity does not keep its tombstones", () => {
    const store = new NexusSessionStreamStore();
    startOn(store, "lane-a");
    endOn(store, "lane-a");
    store.discard("lane-a");
    expect(store.endedCompactionMemoryForTests().lanes).toBe(0);
    startOn(store, "lane-a");
    expect(store.getSnapshot("lane-a").compaction.active?.operationId).toBe(autoEpisode.operationId);
  });

  it("a replacement runtime session does not inherit the old session's tombstones", () => {
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("lane-a", "s_old");
    startOn(store, "lane-a");
    endOn(store, "lane-a");
    store.bindRuntimeSession("lane-a", "s_new");
    startOn(store, "lane-a");
    expect(store.getSnapshot("lane-a").compaction.active?.operationId).toBe(autoEpisode.operationId);
  });

  it("holds a bounded number of lanes and of keys per lane", () => {
    const store = new NexusSessionStreamStore();
    for (let lane = 0; lane < 300; lane += 1) endOn(store, `lane-${lane}`, `cmp-${lane}`);
    for (let index = 0; index < 100; index += 1) endOn(store, "lane-busy", `busy-${index}`);
    const memory = store.endedCompactionMemoryForTests();
    expect(memory.lanes).toBeLessThanOrEqual(128);
    expect(memory.keys).toBeLessThanOrEqual(128 * 32);
    // The most recently ended lane still suppresses its latest replay.
    startOn(store, "lane-busy", "busy-99", false);
    expect(store.getSnapshot("lane-busy").compaction.active).toBeNull();
    // Its oldest keys aged out of the per-lane bound.
    startOn(store, "lane-busy", "busy-0", false);
    expect(store.getSnapshot("lane-busy").compaction.active?.operationId).toBe("busy-0");
  });
});
