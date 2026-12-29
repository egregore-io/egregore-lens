// @vitest-environment jsdom
// Repro for reopened (base: main c5e4e95a6):
// Restored linked session pane on cold boot / page reload races Conversation's
// private localStatus against NexusStore.snapshot.status (null until members/threads
// finish), causing:
// (1) With cached fleet members hydrated while snapshot.status === null:
//       bootstrapSession hits cached memberForAgent, skips store.refresh(), and
//       rejects at laneSourceCurrent() with "This conversation is linked on another
//       Gateway", permanently showing the red banner and never calling observe_tail.
// (2) With or without cache: retainSessionObserver fires while
//       snapshot.status === null, returns a no-op cleanup, and its useEffect deps
//       never re-run once snapshot.status connects — leaving sessionObserverRefs
//       empty and the 2s Gateway history poll permanently dead.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeConversation } from "./components/Conversation";
import {
  flushNexusStatusCacheNow,
  resetNexusStatusCacheForTest,
  viewerCacheKey,
  writeCachedFleetStatus,
} from "./nexusStatusCache";
import type { NexusStatus } from "./model";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import { NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn } from "./recordingEvidence";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const GW = "http://127.0.0.1:4100";
const AGENT_IDS = {
  agentId: "a_s_2222222200025865b5f9a91c2944b4f4",
  sessionId: "s_01234567000362983e6b3eff47989095",
};
const RESTORED_PARAMS = {
  mode: "session",
  target: "planner",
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
  sourceGeneration: "gen-reload",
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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHarness(member = AGENT_MEMBER, runtimes: unknown[] = [], status: NexusStatus = STATUS_CONNECTED) {
  const membersDeferred = createDeferred<{ members: (typeof AGENT_MEMBER)[] }>();
  const threadsDeferred = createDeferred<{ threads: unknown[] }>();
  const runtimesDeferred = createDeferred<{ runtimes: unknown[] }>();

  let releaseRoster = false;
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") return status;
    if (verb === "members") {
      return releaseRoster ? { members: [member] } : membersDeferred.promise;
    }
    if (verb === "threads") {
      return releaseRoster ? { threads: [] } : threadsDeferred.promise;
    }
    if (verb === "runtimes") {
      return releaseRoster ? { runtimes } : runtimesDeferred.promise;
    }
    if (verb === "models") return {};
    if (verb === "session_transcript_cached") return null;
    if (verb === "queue_snapshot") {
      return {
        target: "planner",
        sessionId: AGENT_IDS.sessionId,
        commands: [],
        seq: 0,
        revision: 0,
        sourceGeneration: STATUS_CONNECTED.sourceGeneration,
      };
    }
    if (verb === "observe_tail") {
      return {
        events: [
          {
            id: "live-reply-1",
            role: "agent",
            when: 1000,
            text: "Latest live reply from planner",
            sourceSeq: "100",
            settled: true,
          },
        ],
        live: true,
        activityLive: true,
        turnActive: false,
        sourceGeneration: STATUS_CONNECTED.sourceGeneration,
      };
    }
    if (verb === "session_transcript") {
      return {
        events: [],
        head: { rootId: "root-1", revision: 10 },
        has_before: false,
        has_after: false,
        cursors: { before: null, after: null },
      };
    }
    return {};
  });

  const ctx = {
    backend: { invoke },
    nav: { openSurface: vi.fn() },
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

  const completeInitialRoster = async () => {
    releaseRoster = true;
    membersDeferred.resolve({ members: [member] });
    threadsDeferred.resolve({ threads: [] });
    runtimesDeferred.resolve({ runtimes });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  return { ui, invoke, completeInitialRoster };
}

describe("restored linked session pane on cold boot / page reload", () => {
  it("opens a saved HTTP tab on the first bridge roster without an existing node mapping", async () => {
    const nodeId = "node_local";
    const { ui } = makeHarness(AGENT_MEMBER, [], {
      ...STATUS_CONNECTED, gatewayUrl: "bridge://local", localGatewayUrl: GW, recordingMode: "bridge",
    });
    await ui.store.refresh();
    ui.store.applyBridgeRoster({
      bootId: "boot_local", liveSeq: 1,
      viewer: { nodeId, localOperatorName: "Supervisor", localOperatorProject: "egregore" },
      members: [{ ...AGENT_MEMBER, presence: "online" }], runtimes: [], openQuestionsByAgent: {},
    });
    const Conversation = makeConversation(ui);
    render(<Conversation params={RESTORED_PARAMS} active updateParams={() => {}} />);
    expect(await screen.findByPlaceholderText(/Message planner/)).toBeTruthy();
    expect(screen.queryByTestId("nexus-linked-source-unavailable")).toBeNull();
  });

  it.each([false, true])("restored working indicator respects exact runtime liveness (active: %s)", async (active) => {
    const { ui, completeInitialRoster } = makeHarness({ ...AGENT_MEMBER, presence: "offline" }, active ? [{
      agentId: AGENT_IDS.agentId, runtimeId: AGENT_IDS.sessionId, active: true, presence: "busy", harness: "claude",
    }] : []);
    const Conversation = makeConversation(ui);
    const refresh = ui.store.refresh();
    await completeInitialRoster();
    await refresh;
    render(<Conversation params={RESTORED_PARAMS} active updateParams={() => {}} />);
    await screen.findByPlaceholderText(/Message planner/);
    const laneKey = ui.sessionLaneKey("planner", { ...AGENT_IDS, gatewayUrl: GW });
    act(() => ui.sessionStream.apply({ session: "planner", laneKey, op: "turn_active", turnActive: true }));
    expect(ui.sessionStream.getSnapshot(laneKey).turnActive).toBe(true);
    expect(screen.getByPlaceholderText(active ? /Queue a follow-up for planner/ : /Message planner/)).toBeTruthy();
  });

  it("with fleet cache populated: must not show 'linked on another Gateway' banner and must start observe_tail + retain observer once store connects", async () => {
    // Seed localStorage fleet cache (exact state after normal session before reload/restart).
    writeCachedFleetStatus(
      GW,
      { members: [AGENT_MEMBER], threads: [], runtimes: [] },
      viewerCacheKey(STATUS_CONNECTED),
    );
    flushNexusStatusCacheNow();
    resetNexusStatusCacheForTest(); // reload reads back from localStorage

    const { ui, invoke, completeInitialRoster } = makeHarness();
    const Conversation = makeConversation(ui);

    // Start store refresh (status resolves, hydrates cached members while snapshot.status is still null).
    const refreshPromise = ui.store.refresh();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Mount restored planner pane while snapshot.status is still null and members came from the local cache.
    render(<Conversation params={RESTORED_PARAMS} active updateParams={() => {}} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Now the initial roster read finishes and snapshot.status becomes connected.
    await completeInitialRoster();
    await act(async () => {
      await refreshPromise;
      await Promise.resolve();
      await Promise.resolve();
    });

    const laneKey = ui.sessionLaneKey("planner", {
      ...AGENT_IDS,
      gatewayUrl: GW,
    });
    const observeTailCalls = invoke.mock.calls.filter(([v]) => v === "observe_tail");
    const banner = screen.queryByText(/This chat belongs to another Nexus/i)?.textContent ?? null;

    expect({
      banner,
      observeTailStarted: observeTailCalls.length > 0,
      laneObserved: ui.isSessionLaneObserved(laneKey),
      activeLaneTarget: ui.activeLane()?.target ?? null,
    }).toEqual({
      banner: null,
      observeTailStarted: true,
      laneObserved: true,
      activeLaneTarget: "planner",
    });
  });

  it("even without fleet cache: must retain observer (and arm 2s history poll) after localStatus wins race against store.refresh()", async () => {
    const { ui, invoke, completeInitialRoster } = makeHarness();
    const Conversation = makeConversation(ui);

    // Start store refresh with empty cache (snapshot.status === null, members === []).
    const refreshPromise = ui.store.refresh();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Mount restored planner pane: private localStatus resolves connected while store.snapshot.status is still null.
    render(<Conversation params={RESTORED_PARAMS} active updateParams={() => {}} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Finish initial store refresh: snapshot.status is now connected.
    await completeInitialRoster();
    await act(async () => {
      await refreshPromise;
      await Promise.resolve();
      await Promise.resolve();
    });

    const laneKey = ui.sessionLaneKey("planner", {
      ...AGENT_IDS,
      gatewayUrl: GW,
    });
    const observeTailCalls = invoke.mock.calls.filter(([v]) => v === "observe_tail");
    const banner = screen.queryByText(/This chat belongs to another Nexus/i)?.textContent ?? null;

    expect({
      banner,
      observeTailStarted: observeTailCalls.length > 0,
      laneObserved: ui.isSessionLaneObserved(laneKey),
      activeLaneTarget: ui.activeLane()?.target ?? null,
    }).toEqual({
      banner: null,
      observeTailStarted: true,
      laneObserved: true,
      activeLaneTarget: "planner",
    });
  });

  it("direct bootstrapSession with cached fleet members while snapshot.status === null waits for store.refresh() instead of rejecting as another Gateway", async () => {
    writeCachedFleetStatus(
      GW,
      { members: [AGENT_MEMBER], threads: [], runtimes: [] },
      viewerCacheKey(STATUS_CONNECTED),
    );
    flushNexusStatusCacheNow();
    resetNexusStatusCacheForTest();

    const { ui, invoke, completeInitialRoster } = makeHarness();
    const refreshPromise = ui.store.refresh();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ui.store.getSnapshot().status).toBeNull();
    expect(ui.store.getSnapshot().members.length).toBeGreaterThan(0);

    const bootstrapPromise = ui.bootstrapSession("planner", AGENT_IDS.sessionId, true, {
      ...AGENT_IDS,
      gatewayUrl: GW,
    });
    await completeInitialRoster();
    await refreshPromise;
    await expect(bootstrapPromise).resolves.toBeUndefined();
    expect(invoke.mock.calls.some(([v]) => v === "observe_tail")).toBe(true);
  });
});
