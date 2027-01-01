// @vitest-environment jsdom
// Conversation error and recording banners must be dismissible,
// deduplicated, and placed inside ChatPanel's header slot below the floating
// app header (never clipped behind it).
import quick from "../../tests/fixtures/quick_refusal_mutations.json";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { LayoutPort } from "@/ports";
import { DEFAULT_HEADER_CHROME } from "@/ui/workbench/contracts";
import { TileFrame } from "@/ui/workbench/layout/TileFrame";
import { TiledRegion } from "@/ui/workbench/layout/TiledRegion";
import { afterFailure, FREE_LIMIT, ownedTurn, TURNS } from "../refusal.fixtures";
import { announceKeyChange } from "../opencodeKeys";
import {
  createDefaultLayout,
  createIdFactory,
  splitSurface,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import {
  agentLifecycleTargetKey,
  type AgentLifecycleOperation,
} from "../agentLifecycle";
import { makeConversation } from "./Conversation";
import { retireIdleRuntimeWatchesForTests } from "../runtimeWatchHub";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import type { ReactNode } from "react";

/** A chat seated in the right rail's frame (story 2: the inset comes
 *  from the frame it sits in, never from a placement-derived "side" role). */
function InRail({ children }: { children: ReactNode }) {
  return (
    <SurfaceFrame
      frameKey="rail-chat"
      placement="rail"
      title="one"
      policy={() => ({ placement: "rail", title: "one", handlers: {} })}
    >
      {children}
    </SurfaceFrame>
  );
}
import {
  acpSignInFailure,
  bannerDismissKey,
  formatLoadErrorBanner,
  formatModelRetryBanner,
  formatRecordingWarningBanner,
  pruneDismissedCategory,
  recordingWarningErrorDetail,
  resolveConversationBanners,
} from "./conversationBanners";
import { NewChannelModal, formatNewChannelError } from "./NewChannelModal";
import { NexusUi } from "../runtime";
import type { NexusRuntime } from "../model";
import type { PluginContext } from "../plugin-api";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const authority = { agentId: "agent", sessionId: "session" };
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mountConversation(options: {
  warning?: string | null;
  historyError?: string | null;
  empty?: boolean;
  signedOut?: boolean;
  /** The tail read says that the last turn failed before anybody was there. */
  turnError?: string;
  /** Kept from before Lens was closed: the lines of that chat and when its last turn failed. */
  kept?: { events: object[]; at: number };
  /** The saved history, and the failed turns that only Lens kept. */
  saved?: { events: object[]; failedTurns?: { after: string | null; row: object }[] };
  /** The page before that one. */
  earlier?: object;
  /** The live read brings nothing: the agent is not running yet. */
  unobserved?: boolean;
  /** The roster still calls the agent busy. */
  busy?: boolean;
  remote?: boolean;
  /** This Nexus takes keys for OpenCode. */
  keys?: boolean;
  /** The message that started this agent. */
  first?: string;
  recordingFallback?: boolean;
  runtime?: NexusRuntime;
  lifecycle?: { id: string; startedAt: number };
} = {}) {
  let currentWarning: string | null = options.warning ?? null;
  let currentHistoryError: string | null = options.historyError ?? null;
  let fleet: NexusRuntime[] = options.runtime ? [options.runtime] : [];
  let watchId: string | undefined;
  let consumeWatch: ((event: unknown) => void) | undefined;
  let consumeSessionStream: ((event: unknown) => void) | undefined;
  let transcriptSeq = 0;
  const ctx = {
    backend: {
      invoke: vi.fn(async (verb: string, args?: { watchId?: string }) => {
        if (verb === "status") {
          return {
            configured: true,
            connected: true,
            writeAuthenticated: !options.signedOut,
            gatewayUrl: "http://gateway",
            recordingMode: "gateway",
            ...(options.lifecycle ? { agentLifecycleAuthorized: true } : {}),
          };
        }
        if (verb === "opencode_keys" && options.keys) return { sourceGeneration: "one", installed: true, providers: [] };
        if (verb === "members") {
          return {
            members: [{ name: "one", ...authority, agent: options.runtime?.harness ?? "claude", presence: options.runtime?.presence ?? "online",
              ...(options.busy && { presence: "busy", turnActive: true }),
              ...(options.remote && { remote: true, node: "studio" }) }],
          };
        }
        if (verb === "accounts_login_harnesses") return { harnesses: [
          { harness: "claude", modes: ["browser"] }, { harness: "codex", modes: ["browser"] },
        ] };
        if (verb === "threads") return { threads: [] };
        if (verb === "runtimes") return { runtimes: fleet };
        if (verb === "runtime_watch") watchId = args?.watchId;
        if (verb === "agent_lifecycle_submit") {
          return { commandId: "cmd_watch", status: "pending", createdAt: 100, revision: 1, seq: 1 };
        }
        if (verb === "agent_lifecycle_status") {
          return {
            ...authority,
            commandId: "cmd_watch",
            action: "restart",
            phase: "resumed",
            revision: 2,
            reboundIncarnation: options.lifecycle,
          };
        }
        if (verb === "observe_tail") {
          if (options.unobserved) throw new Error("not running yet");
          return {
            ...(options.turnError !== undefined && { turnError: options.turnError, live: true, activityLive: false, queue: {
              target: "one", sessionId: authority.sessionId, steerCapability: "interrupt_and_send", seq: 1, revision: 1, commands: [],
              observation: afterFailure,
            } }),
            ...(options.kept && { turnErrorAt: options.kept.at }),
            events: options.kept?.events ?? (options.empty ? [] : [{ id: "live-1", role: "agent", when: 2, text: "live reply" }]),
            turnActive: false,
          };
        }
        if (verb === "session_transcript") {
          if (options.earlier && (args as { anchorRowId?: string }).anchorRowId) return options.earlier;
          if (currentHistoryError) throw new Error(currentHistoryError);
          if (options.saved) return { mode: "replace", head: { root_id: "file", revision: 9 }, ...options.saved };
          return {
            events: options.empty ? [] : [{ id: "saved-1", role: "agent", when: 1, text: "saved reply" }],
            recording_warning: currentWarning,
          };
        }
        if (verb === "session_transcript_recording" && options.recordingFallback) {
          return {
            history_source: "recording",
            events: [{ id: "recorded-1", role: "agent", when: 1, text: "recorded reply" }],
          };
        }
        if (verb === "history") return { messages: [] };
        return {};
      }),
    },
    events: {
      on: (channel: string, handler: (event: unknown) => void) => {
        if (channel === "session-stream") {
          consumeSessionStream = handler;
          return Object.assign(() => {
            consumeSessionStream = undefined;
          }, { ready: Promise.resolve() });
        }
        if (channel !== "runtime-snapshot" || !options.lifecycle) return () => {};
        consumeWatch = handler;
        return Object.assign(() => {
          consumeWatch = undefined;
        }, { ready: Promise.resolve() });
      },
    },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  if (options.first) ui.rememberFirstMessage("one", authority, { prompt: options.first, text: options.first, when: 50 });
  const Conversation = makeConversation(ui);
  const view = render(
    <Conversation
      params={{ mode: "session", target: "one", ...authority }}
      active
      updateParams={() => {}}
    />,
  );
  await act(async () => {});
  return {
    ui,
    view,
    invoke: ctx.backend.invoke,
    setFleet: (rows: NexusRuntime[]) => {
      fleet = rows;
    },
    emitWatch: (row: NexusRuntime) => {
      expect(watchId).toBeTruthy();
      const base = {
        watchId,
        gatewayUrl: "http://gateway",
        agentId: authority.agentId,
        connectionGeneration: 1,
        subscriptionId: "one",
      };
      consumeWatch!({ ...base, kind: "connecting" });
      consumeWatch!({
        ...base,
        kind: "frame",
        frame: {
          t: "runtime.snapshot",
          agentId: authority.agentId,
          subscriptionId: "one",
          sequence: 1,
          runtimes: [row],
        },
      });
    },
    /** The agent is gone from this computer, without anybody having asked for it. */
    stopAgent: async () => {
      options.runtime = { ...options.runtime!, active: false, presence: "offline", stoppedAt: Date.now() };
      fleet = [options.runtime];
      await act(async () => { await ui.store.refresh(); });
    },
    setWarning: (next: string | null) => {
      currentWarning = next;
    },
    setHistoryError: (next: string | null) => {
      currentHistoryError = next;
    },
    pushTranscriptUpdate: async () => {
      expect(consumeSessionStream).toBeTypeOf("function");
      transcriptSeq += 1;
      await act(async () => {
        consumeSessionStream!({
          op: "transcript_updated",
          session: "one",
          laneKey: ui.sessionLaneKey("one", authority),
          agentId: authority.agentId,
          runtimeSessionId: authority.sessionId,
          gateway: "http://gateway",
          latestSeq: transcriptSeq,
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    },
  };
}

describe("conversationBanners helpers", () => {
  it.each([
    ["harness.auth.sign_in_required", true],
    ["adapter error: session/new failed: Authentication required (-32603)", true],
    ["authentication required", false],
    ['HarnessId("agy") operator action required (Your Antigravity key has expired; auth_reason=expired)', true],
    ["operator action required: acp error code -32000 requires operator action", true],
    ["operator action required: acp error code 403 requires operator action", false],
    ["Gateway authentication required", false],
    ["session/prompt failed: Gateway authentication required", false],
    ["session/prompt failed: permission denied", false],
  ])("classifies ACP delivery reason %s", (reason, expected) => {
    const failed = { kind: "turn_error", state: "failed", tier: "acp", reason, ts: 1 } as const;
    expect(Boolean(acpSignInFailure(new Map([["turn", failed]]), "agy"))).toBe(expected);
  });

  it("avoids repeating prefixes or identical detail strings within a banner", () => {
    expect(formatRecordingWarningBanner("retained predecessor")).toEqual({
      primary: "Recording paused — saved history remains available.",
      detail: "retained predecessor",
    });
    expect(
      formatRecordingWarningBanner("Recording paused — saved history remains available."),
    ).toEqual({
      primary: "Recording paused — saved history remains available.",
      detail: null,
    });
    expect(formatRecordingWarningBanner("Recording paused: disk full")).toEqual({
      primary: "Recording paused: disk full",
      detail: null,
    });
    expect(
      formatLoadErrorBanner("Could not load history for one", "Could not load history for one."),
    ).toEqual({
      message: "Could not load history for one",
      detail: null,
    });
    expect(formatModelRetryBanner("unknown model", "unknown model")).toBe(
      "Model application failed: unknown model",
    );
    expect(formatModelRetryBanner("unknown model", "gateway timeout")).toBe(
      "Model application failed: unknown model — gateway timeout",
    );
  });

  it("deduplicates banners sharing the same error detail and binds dismissal across collapsed duplicates", () => {
    const recKey = bannerDismissKey("lane-a", "recording-warning", "PACT recording stopped");
    const errKey = bannerDismissKey("lane-a", "load-error", "Could not load\nPACT recording stopped");
    const candidates = [
      {
        id: "recording-warning",
        dismissKey: recKey,
        fullText: "Recording paused — saved history remains available. PACT recording stopped",
        errorDetail: "PACT recording stopped",
        priority: 10,
      },
      {
        id: "load-error",
        dismissKey: errKey,
        fullText: "Could not load history for one PACT recording stopped",
        errorDetail: "PACT recording stopped",
        priority: 30,
      },
    ];

    const first = resolveConversationBanners(candidates, new Set());
    expect(first).toHaveLength(1);
    expect(first[0].banner.id).toBe("load-error");
    expect(new Set(first[0].dismissKeys)).toEqual(new Set([recKey, errKey]));

    const afterDismiss = resolveConversationBanners(candidates, new Set(first[0].dismissKeys));
    expect(afterDismiss).toHaveLength(0);

    // Clearing load-error after recovery leaves the already-dismissed recording warning suppressed
    // until recording recovers too.
    const afterLoadRecovery = pruneDismissedCategory(
      new Set(first[0].dismissKeys),
      "lane-a",
      "load-error",
    );
    expect(resolveConversationBanners([candidates[0]], afterLoadRecovery)).toHaveLength(0);
    const afterRecordingRecovery = pruneDismissedCategory(
      afterLoadRecovery,
      "lane-a",
      "recording-warning",
    );
    expect(resolveConversationBanners([candidates[0]], afterRecordingRecovery)).toHaveLength(1);
  });
});

describe("mounted Nexus Conversation banners", () => {
  const acp: NexusRuntime = {
    agentId: authority.agentId, runtimeId: authority.sessionId, active: true,
    harness: "claude", transport: "acp", presence: "online",
  };

  it("watches the bound headless queue even without a native send-now key", async () => {
    const local = vi.spyOn(NexusUi.prototype, "usesBridgeQueue").mockReturnValue(true);
    const stop = vi.fn();
    const watch = vi.spyOn(NexusUi.prototype, "watchBridgeQueue").mockReturnValue(stop);
    try {
      const { view } = await mountConversation({ busy: true, runtime: { ...acp, harness: "opencode" } });
      expect(watch).toHaveBeenCalledWith("one", expect.objectContaining({
        agentId: authority.agentId, sessionId: authority.sessionId,
      }), expect.any(Function));
      view.unmount();
      expect(stop).toHaveBeenCalledTimes(watch.mock.calls.length);
    } finally {
      watch.mockRestore();
      local.mockRestore();
    }
  });

  it("keeps the fallback provenance without labeling a live session as a recording", async () => {
    const { ui } = await mountConversation({
      runtime: acp, historyError: "Gateway saved history unavailable", recordingFallback: true,
    });
    const key = ui.sessionLaneKey("one", authority);
    await waitFor(() => expect(ui.sessionHistoryFromRecording(key)).toBe(true));
    expect(screen.queryByTestId("nexus-recording-history-mark")).toBeNull();
    act(() => ui.sessionStream.setFollowingHistory(key, true));
    expect(await screen.findByTestId("nexus-recording-history-mark")).toBeTruthy();
  });

  it("a different active session cannot hide the saved recording mark", async () => {
    await mountConversation({
      runtime: { ...acp, runtimeId: "other" },
      historyError: "Gateway saved history unavailable", recordingFallback: true,
    });
    expect(await screen.findByTestId("nexus-recording-history-mark")).toBeTruthy();
  });

  it("offers the exact harness login after an ACP prompt failure and clears on a later delivery", async () => {
    const { ui, invoke } = await mountConversation({ runtime: acp });
    const laneKey = ui.sessionLaneKey("one", authority);
    const fail = (reason: string, sessionId = authority.sessionId) => act(() => {
      ui.sessionStream.apply({
        session: "one", laneKey, runtimeSessionId: authority.sessionId, op: "delivery_status",
        delivery: { kind: "turn_error", tier: "acp", state: "failed", sessionId, reason, ts: 100 },
      });
    });
    fail("Gateway authentication required");
    fail("ACP session/prompt failed: Authentication required", "another");
    expect(screen.queryByTestId("nexus-harness-signin")).toBeNull();
    fail("ACP session/prompt failed: Authentication required");
    const banner = screen.getByTestId("nexus-harness-signin");
    expect(banner.textContent).toContain("Sign in to Claude Code");
    expect(banner.textContent).not.toContain("ACP");
    fireEvent.click(within(banner).getByRole("button", { name: "Sign in" }));
    const picker = await screen.findByLabelText("Harness") as HTMLSelectElement;
    expect(picker.value).toBe("claude");
    expect(picker.options).toHaveLength(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(invoke).not.toHaveBeenCalledWith("agent_launch", expect.anything());
    act(() => ui.sessionStream.apply({
      session: "one", laneKey, runtimeSessionId: authority.sessionId, op: "delivery_status",
      delivery: { kind: "input_seen", stage: "in_context", clientMessageId: "next", ts: 200 },
    }));
    expect(screen.queryByTestId("nexus-harness-signin")).toBeNull();
  });

  it("does not offer an ACP login for a headed setup prompt", async () => {
    await mountConversation({ runtime: { ...acp, transport: "pty", presence: "needs_setup" } });
    expect(screen.queryByTestId("nexus-harness-signin")).toBeNull();
  });

  it.each(["codex", "hermes", "opencode"])("offers sign-in for an ACP %s reporting needs_setup", async harness => {
    await mountConversation({ runtime: { ...acp, harness, presence: "needs_setup" } });
    const banner = screen.getByTestId("nexus-harness-signin");
    const name = "Sign in";
    expect(within(banner).getByRole("button", { name })).toBeTruthy();
  });

  it("offers a key for a running OpenCode chat whose own key has expired", async () => {
    const { ui, invoke } = await mountConversation({ runtime: { ...acp, harness: "opencode" } });
    const openSurface = vi.fn();
    Object.assign(ui.ctx, { nav: { ...ui.ctx.nav, openSurface } });
    const answers = vi.mocked(invoke).getMockImplementation();
    vi.mocked(invoke).mockImplementation(async (verb: string, args?: object, options?: { read?: boolean }) => verb === "opencode_keys"
      ? { sourceGeneration: "one", installed: true, providers: [] } : answers?.(verb, args, options));
    act(() => ui.sessionStream.apply({
      session: "one", laneKey: ui.sessionLaneKey("one", authority), runtimeSessionId: authority.sessionId, op: "delivery_status",
      delivery: { kind: "turn_error", tier: "acp", state: "failed", sessionId: authority.sessionId, ts: 100,
        reason: 'HarnessId("opencode") operator action required (Your OpenCode key has expired; auth_reason=expired)' },
    }));
    const banner = await screen.findByTestId("nexus-harness-signin");
    fireEvent.click(await within(banner).findByRole("button", { name: "Add a key" }));
    expect(banner.textContent).toContain("Your OpenCode key or sign-in has expired.");
    expect(openSurface).toHaveBeenCalledWith("nexus", { view: "manager", section: "accounts" }, { title: "Nexus" });
  });

  describe("a message that got no answer", () => {
    const fail = (ui: NexusUi, delivery: object) => act(() => ui.sessionStream.apply({
      session: "one", laneKey: ui.sessionLaneKey("one", authority), runtimeSessionId: authority.sessionId, op: "delivery_status",
      delivery: { kind: "turn_error", tier: "acp", state: "failed", sessionId: authority.sessionId, ts: 100, ...delivery } as never,
    }));
    async function mounted(empty = false, signedOut = false, turnError?: string, remote = false) {
      const f = await mountConversation({ keys: true, first: empty ? "Hello!" : undefined, empty, signedOut, turnError, remote, runtime: { ...acp, harness: "opencode" } });
      const openSurface = vi.fn();
      Object.assign(f.ui.ctx, { nav: { ...f.ui.ctx.nav, openSurface } });
      return { ...f, openSurface };
    }

    it("says that the free models are used up, and takes a key", async () => {
      const { ui, openSurface } = await mounted();
      fail(ui, { reason: "Free usage limit reached. Connect a provider or subscribe, or switch models" });
      const banner = (await screen.findByTestId("nexus-no-answer"));
      expect(banner.textContent).toContain("You’ve used up the free models for now.");
      fireEvent.click(await within(banner).findByRole("button", { name: "Add a key" }));
      expect(openSurface).toHaveBeenCalledWith("nexus", { view: "manager", section: "accounts" }, { title: "Nexus" });
    });

    const turn = (ui: NexusUi, turnError?: string, kind?: "killed") => ownedTurn(ui.sessionLaneKey("one", authority), turnError, kind);
    const apply = (ui: NexusUi, steps: never[]) => act(() => ui.sessionStream.applyBatch(steps));
    const failTurn = (ui: NexusUi, turnError: string) => {
      const { opens, ends } = turn(ui, turnError);
      apply(ui, [...opens, ...ends]);
      expect(ui.sessionStream.getSnapshot(ui.sessionLaneKey("one", authority)).observation).toMatchObject({ owner: "owner", state: "unknown" });
    };
    const ways = () => [...screen.getByRole("alert").parentElement!.querySelectorAll("button")].map(button => button.textContent);

    it.each(TURNS)("reads like the opening page for %s, live, replayed and as a delivery event, and once", async (_, reason, says, there) => {
      const live = await mounted(true);
      failTurn(live.ui, reason);
      expect((await screen.findByRole("alert")).textContent).toBe(says);
      await waitFor(() => expect(ways()).toEqual(there));
      // Both events for one turn: still one line, at the message box.
      fail(live.ui, { reason, ts: Date.now() + 5 });
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.getByRole("alert").closest(".lens-composer-auxbar-notice-band")).toBeTruthy();
      expect(document.querySelector(".nx-banner")).toBeNull();
      expect(document.querySelector(".lens-aux-working-dot")).toBeNull();
      live.view.unmount();

      await mounted(true, false, reason);
      expect((await screen.findByRole("alert")).textContent).toBe(says);
      expect(document.body.textContent).toContain("Hello!");
    });

    const working = () => !!document.querySelector(".lens-aux-working-dot");

    it("ends Working with the failure and keeps the reason through the unknown after it, until another turn opens", async () => {
      const { ui } = await mounted(true);
      const { opens, ends } = turn(ui, FREE_LIMIT);
      apply(ui, opens);
      expect([working(), !!screen.queryByRole("alert")]).toEqual([true, false]);
      const [failure, unknown] = ends;
      apply(ui, [failure!]);
      expect((await screen.findByRole("alert")).textContent).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
      expect(working()).toBe(false);
      // The turn that failed named once more, the word that follows it, and a record of the message that comes late.
      apply(ui, [opens.at(-1)!, unknown!]);
      fail(ui, { kind: "pact_recorded", tier: "pact", state: "in_context", clientMessageId: "nexus_prompt_1", ts: Date.now() + 1000 });
      expect([working(), !!screen.queryByRole("alert")]).toEqual([false, true]);
      apply(ui, turn(ui).opens);
      expect([working(), !!screen.queryByRole("alert")]).toEqual([true, false]);
    });

    /** The turn's own line in the chat, as the bridge draws it from the same event as the failure. */
    const failedLine = (ui: NexusUi, id: string, when: number) => ({ session: "one", laneKey: ui.sessionLaneKey("one", authority),
      runtimeSessionId: authority.sessionId, op: "upsert", row: { id: "event:" + id, role: "agent", text: FREE_LIMIT, when, turnFailed: true } }) as never;

    it("ends the turn and offers a key at every refusal, also when Nexus lets go of the turn before it says why", async () => {
      const { ui } = await mountConversation({ keys: true, first: "Hello!", empty: true, busy: true, runtime: { ...acp, harness: "opencode" } });
      const lane = ui.sessionLaneKey("one", authority);
      const over = { session: "one", laneKey: lane, runtimeSessionId: authority.sessionId, op: "turn_active", turnActive: false, turnOver: true } as never;
      for (const count of [1, 2, 3]) {
        const { opens, ends: [failure, unknown] } = turn(ui, FREE_LIMIT);
        apply(ui, opens);
        expect([working(), !!screen.queryByRole("alert")]).toEqual([true, false]);
        apply(ui, [unknown!, { ...(failure as object), turnGoesOn: true } as never, over, failedLine(ui, "refusal-" + count, Date.now() + 40)]);
        expect((await screen.findByRole("alert")).textContent).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
        await waitFor(() => expect(ways()).toEqual(["Add a key", "Try again", "Edit message"]));
        expect(working()).toBe(false);
      }
    });

    const inLane = (ui: NexusUi, steps: object[], lane = ui.sessionLaneKey("one", authority)) => steps.map(step => ({
      ...step, laneKey: lane, gateway: undefined, agentId: undefined, runtimeSessionId: authority.sessionId,
      ...("observation" in step && { observation: { ...(step.observation as object), sessionId: authority.sessionId } }),
      ...("row" in step && { row: { ...(step.row as object), when: Date.now() } }),
      ...("delivery" in step && { delivery: { ...(step.delivery as object), sessionId: authority.sessionId, agentId: authority.agentId } }),
    })) as never[];

    it("ends each of three refusals recorded one after the other, and says why, also when the queue calls them open after that", async () => {
      const { ui } = await mounted(true);
      const lane = ui.sessionLaneKey("one", authority);
      for (const [index, steps] of quick.entries()) {
        const { turnEndRevision, turnActive } = ui.sessionStream.getSnapshot(lane);
        ui.awaitedAnswers.begin(lane, `message_${index + 1}`, turnEndRevision, turnActive);
        for (const step of inLane(ui, steps)) apply(ui, [step]);
        expect((await screen.findByRole("alert")).textContent, `refusal ${index + 1}`).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
        await waitFor(() => expect(ways()).toEqual(["Add a key", "Try again", "Edit message"]));
        expect([working(), ui.sessionStream.getSnapshot(lane).turnActive, ui.awaitedAnswers.get(lane)]).toEqual([false, false, undefined]);
      }
    });

    /** What the roster says of this session, and since when. */
    const told = async (f: Awaited<ReturnType<typeof mounted>>, turnActive: boolean | undefined, lastHeartbeat: number) => {
      f.setFleet([{ ...acp, harness: "opencode", turnActive, lastHeartbeat }]);
      await act(() => f.ui.store.refresh());
    };
    const message = (ui: NexusUi, id: string) => apply(ui, [{ session: "one", laneKey: ui.sessionLaneKey("one", authority), op: "upsert",
      row: { id, messageId: id, role: "operator", text: "Please", when: Date.now() } } as never]);

    it("ends Working with why once Nexus calls the session idle after that turn, also when its message is told after its failure", async () => {
      const f = await mounted(true);
      const { ui } = f;
      ui.awaitedAnswers.begin(ui.sessionLaneKey("one", authority), "mine", 0, false);
      apply(ui, turn(ui, FREE_LIMIT).opens);
      // Only the line of the failure has come through.
      apply(ui, [failedLine(ui, "refusal", Date.now())]);
      message(ui, "mine");
      await told(f, false, Date.now() - 5000);
      await told(f, undefined, Date.now() + 5000);
      expect([working(), !!screen.queryByRole("alert")]).toEqual([true, false]);
      await told(f, false, Date.now() + 5000);
      expect((await screen.findByRole("alert")).textContent).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
      await waitFor(() => expect(ways()).toEqual(["Add a key", "Try again", "Edit message"]));
      expect(working()).toBe(false);
    });

    it("takes the roster's word for a turn that has started after a refusal, while the queue only says unknown of it", async () => {
      const f = await mountConversation({ keys: true, first: "Hello!", empty: true, busy: true, runtime: { ...acp, harness: "opencode" } });
      failTurn(f.ui, FREE_LIMIT);
      // The roster is late: this is still the word on the failed turn.
      expect([working(), !!(await screen.findByRole("alert"))]).toEqual([false, true]);
      apply(f.ui, [{ session: "one", laneKey: f.ui.sessionLaneKey("one", authority), op: "turn_failure", turnError: FREE_LIMIT }] as never[]);
      expect([working(), !!screen.queryByRole("alert")]).toEqual([true, false]);
      failTurn(f.ui, FREE_LIMIT);
      expect([working(), !!screen.queryByRole("alert")]).toEqual([false, true]);
    });

    it("does not end the turn of another client by an idle from before it, in whatever order its message, its opening and the roster come", { timeout: 30_000 }, async () => {
      const f = await mounted(true);
      const { ui } = f;
      const lane = ui.sessionLaneKey("one", authority);
      const all = (rest: string[]): string[][] => rest.length ? rest.flatMap(one => all(rest.filter(other => other !== one)).map(more => [one, ...more])) : [[]];
      const orders = all(["opens", "message", "idle before", "idle without a word on turns"]);
      expect(orders).toHaveLength(24);
      for (const [index, order] of orders.entries()) {
        failTurn(ui, FREE_LIMIT);
        apply(ui, [failedLine(ui, `refusal-${index}`, Date.now())]);
        expect((await screen.findByRole("alert")).textContent).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
        await new Promise(done => setTimeout(done, 2));
        const { opens, ends } = turn(ui);
        let open = false;
        for (const step of [...order, "idle before"]) {
          if (step === "opens") apply(ui, opens);
          if (step === "message") message(ui, `theirs-${index}`);
          if (step === "idle before") await told(f, false, Date.now() - 5000);
          if (step === "idle without a word on turns") await told(f, undefined, Date.now() + 5000);
          open ||= step === "opens";
          if (open) expect([ui.sessionStream.getSnapshot(lane).turnActive, !!ui.sessionStream.getSnapshot(lane).turnFailure], `${order} at ${step}`).toEqual([true, false]);
        }
        expect([working(), !!screen.queryByRole("alert")], String(order)).toEqual([true, false]);
        // Its own idle ends it, and does not bring back the failure from before it.
        await told(f, false, Date.now() + 5000);
        expect([working(), !!screen.queryByRole("alert")], String(order)).toEqual([false, false]);
        apply(ui, ends);
      }
    });

    it("still says after a restart why the last message got no answer, until something later answers", async () => {
      const at = Date.now() - 60_000;
      const asked = { id: "asked", role: "operator", text: "Which plant comes first?", when: at - 500 };
      const line = { id: "event:refusal", role: "agent", text: FREE_LIMIT, when: at, turnFailed: true };
      const reopen = (events: object[]) => mountConversation({ keys: true, empty: true, turnError: FREE_LIMIT, kept: { events, at }, runtime: { ...acp, harness: "opencode" } });
      const { view } = await reopen([asked, line]);
      expect((await screen.findByRole("alert")).textContent).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
      await waitFor(() => expect(ways()).toEqual(["Add a key", "Try again", "Edit message"]));
      expect(document.body.textContent).toContain("Free usage limit reached");
      view.unmount();
      await reopen([asked, line, { id: "answer", role: "agent", text: "Tomatoes.", when: at + 500 }]);
      expect(await screen.findByText("Tomatoes.")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("shows every refusal again after a restart, each after its own message, whether or not the agent runs yet", async () => {
      const at = Date.now() - 60_000;
      const asked = (index: number) => ({ id: `message_${index}`, messageId: `message_${index}`, role: "operator", text: `Try ${index}`, when: at + index * 1000 });
      // The clock of Lens and the one of the recording need not agree: the order does not come from them.
      const refused = (index: number) => ({ after: `message_${index}`, row: { id: `event:${index}`, role: "agent", text: `${FREE_LIMIT} (${index})`, when: at + 9000 + index, turnFailed: true } });
      const said = () => [...document.body.textContent!.matchAll(/Try (\d)|\((\d)\)/g)].map(match => match[1] ? `asked ${match[1]}` : `refused ${match[2]}`);
      for (const unobserved of [true, false]) {
        const open = (events: object[], failed: number[]) => mountConversation({ keys: true, empty: true, unobserved,
          saved: { events, failedTurns: failed.map(refused) }, runtime: { ...acp, harness: "opencode" } });
        const all = await open([1, 2, 3, 4].map(asked), [1, 2, 3, 4]);
        expect((await screen.findByRole("alert")).textContent).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
        await waitFor(() => expect(ways()).toEqual(["Add a key", "Try again", "Edit message"]));
        await waitFor(() => expect(said()).toEqual([1, 2, 3, 4].flatMap(index => [`asked ${index}`, `refused ${index}`])));
        expect(working()).toBe(false);
        all.view.unmount();
        // Something came after the refusal: it stays where it was, and is no longer the reason.
        const answered = await open([asked(1), asked(2), { id: "answer", role: "agent", text: "Tomatoes.", when: at + 3000 }], [1]);
        expect(await screen.findByText("Tomatoes.")).toBeTruthy();
        await waitFor(() => expect(said()).toEqual(["asked 1", "refused 1", "asked 2"]));
        expect(screen.queryByRole("alert")).toBeNull();
        answered.view.unmount();
      }
    });

    it("puts a refusal whose message is on an earlier page there, once that page is read", async () => {
      const at = Date.now() - 60_000;
      const asked = (index: number, revision: number) => ({ id: `saved-${index}`, messageId: `message_${index}`, role: "operator", text: `Try ${index}`, when: at + index * 1000,
        evidence: { binding: { ...authority, gateway: "http://gateway" }, nativeVersion: { fileIdentity: "file", branchId: "main" }, entry: { revision, ordinal: 0, branch_id: "main",
          record: { schema: "nexus.recording.hook.v1", payload: { event: { document: { kind: "user_input", data: { clientMessageId: `message_${index}`, text: `Try ${index}` } } } } } } } });
      const failedTurns = [1, 2, 3].map(index => ({ after: `message_${index}`,
        row: { id: `event:${index}`, role: "agent", text: `${FREE_LIMIT} (${index})`, when: at + 9000 + index, turnFailed: true } }));
      const page = (events: object[], before: { row_id: string; seq: number }, has_before: boolean) => ({ mode: "replace", head: { root_id: "file", revision: 9 }, events, failedTurns,
        has_before, cursors: { before, after: { row_id: "saved-3", seq: 9 } } });
      const { ui } = await mountConversation({ keys: true, empty: true, unobserved: true, runtime: { ...acp, harness: "opencode" },
        saved: page([asked(3, 7)], { row_id: "saved-3", seq: 7 }, true), earlier: page([asked(1, 1), asked(2, 4)], { row_id: "saved-1", seq: 1 }, false) });
      const lane = ui.sessionLaneKey("one", authority);
      const said = () => [...ui.sessionStream.getSnapshot(lane).rows.values()].map(row => row.id);
      await waitFor(() => expect(said()).toEqual(["saved-3", "event:3"]));
      const { afterCursor } = ui.sessionStream.getSnapshot(lane);
      await act(() => ui.loadEarlierSessionPage("one", authority));
      expect(said()).toEqual(["saved-1", "event:1", "saved-2", "event:2", "saved-3", "event:3"]);
      expect(ui.sessionStream.getSnapshot(lane)).toMatchObject({ hasBefore: false, beforeCursor: { rowId: "saved-1", seq: 1 }, afterCursor });
      expect((await screen.findByRole("alert")).textContent).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
    });

    it("shows no notice at any step of an answered turn, also after one that failed", async () => {
      const { ui } = await mounted(true);
      for (const before of [false, true]) {
        if (before) failTurn(ui, FREE_LIMIT);
        const { opens, ends } = turn(ui);
        apply(ui, opens);
        for (const step of [...ends, ...ends]) {
          expect(screen.queryByRole("alert")).toBeNull();
          apply(ui, [step]);
        }
        expect([working(), !!screen.queryByRole("alert")]).toEqual([false, false]);
      }
    });

    it("keeps a turn that failed before it was called open, or whose count goes up, from opening again", async () => {
      const { ui } = await mounted(true);
      const { opens, ends: [failure, unknown] } = turn(ui, FREE_LIMIT);
      const open = opens.at(-1)! as { observation: { revision: number } };
      const higher = { ...open, observation: { ...open.observation, revision: open.observation.revision + 1 } };
      for (const steps of [[failure, open], [higher]]) {
        apply(ui, steps as never[]);
        expect((await screen.findByRole("alert")).textContent).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
        expect(working()).toBe(false);
      }
      apply(ui, [unknown!]);
      expect([working(), !!screen.queryByRole("alert")]).toEqual([false, true]);
      apply(ui, turn(ui).opens);
      expect([working(), !!screen.queryByRole("alert")]).toEqual([true, false]);
      // Another start is told before that turn is called open. The failure stands until then, and is no new one.
      const next = turn(ui, FREE_LIMIT);
      apply(ui, [next.ends[0]!]);
      const lane = ui.sessionLaneKey("one", authority);
      const { ts } = ui.sessionStream.getSnapshot(lane).turnFailure!;
      await new Promise(done => setTimeout(done, 3));
      apply(ui, [{ ...(next.ends[0] as object), turnGoesOn: undefined } as never]);
      expect(ui.sessionStream.getSnapshot(lane).turnFailure).toEqual({ reason: FREE_LIMIT, ts });
      apply(ui, turn(ui).opens);
      expect([working(), !!screen.queryByRole("alert")]).toEqual([true, false]);
    });

    it("says only that the agent stopped when it was killed in the middle of an answer", async () => {
      const { ui, stopAgent } = await mounted(true);
      const { opens, ends } = turn(ui, undefined, "killed");
      apply(ui, opens);
      expect(working()).toBe(true);
      apply(ui, ends);
      expect(working()).toBe(false);
      // Until Nexus says that it is gone, the failure stands. But nobody is there to ask again.
      expect(screen.getByRole("alert").textContent).toMatch(/^one could not answer\./);
      expect(ways()).toEqual(["Edit message"]);
      await stopAgent();
      await waitFor(() => expect(document.querySelector(".nx-banner")?.textContent).toContain("Session stopped"));
      expect(screen.queryByTestId("nexus-no-answer")).toBeNull();
      expect(working()).toBe(false);
    });

    it("says that the agent stopped, and why, when it ends before it answers", async () => {
      for (const failed of [false, true]) {
        const { ui, stopAgent } = await mounted(true);
        if (failed) fail(ui, { kind: "proxy_error", tier: "proxy", errorKind: "network", reason: "provider connection error" });
        await stopAgent();
        await waitFor(() => expect(document.querySelector(".nx-banner")?.textContent).toContain("Session stopped"));
        const said = document.querySelector(".nx-banner")!.textContent!;
        if (failed) expect(said).toContain("Session stopped. OpenCode could not reach its provider.");
        else expect(said).not.toContain("could not reach");
        expect(working()).toBe(false);
        cleanup();
      }
    });

    it("lets an old failure from a replay go once the turn that is open now is named again", async () => {
      const { ui } = await mounted(true);
      apply(ui, turn(ui).opens);
      const [failure] = turn(ui, FREE_LIMIT).ends;
      apply(ui, [failure!, { ...(failure as object), turnError: null } as never]);
      expect([working(), !!screen.queryByRole("alert")]).toEqual([true, false]);
    });

    it("takes the failure also from a connection that has not yet named the owner", async () => {
      const { ui } = await mounted(true);
      const lane = ui.sessionLaneKey("one", authority);
      const { ends } = turn(ui, FREE_LIMIT);
      const unowned = { session: "one", laneKey: lane, runtimeSessionId: authority.sessionId, op: "turn_active", turnActive: false, turnFailed: true, turnError: FREE_LIMIT } as never;
      apply(ui, [ends.at(-1)!, unowned, ends.at(-1)!]);
      expect((await screen.findByRole("alert")).textContent).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
    });

    it("says that the provider cannot be reached for a connection the proxy lost", async () => {
      const { ui } = await mounted(true);
      fail(ui, { kind: "proxy_error", tier: "proxy", errorKind: "network", errorCode: "ENOTFOUND", reason: "upstream error" });
      expect(screen.getByRole("alert").textContent).toMatch(/^OpenCode could not reach its provider\./);
    });

    it("asks the last unanswered message again as often as it takes, in the same session, each time by a new name", async () => {
      const { ui } = await mounted(true);
      let accept!: () => void;
      const send = vi.spyOn(ui, "send").mockImplementation(() => new Promise(done => { accept = () => done(undefined as never); }));
      const names = new Set<string>();
      for (const count of [1, 2, 3]) {
        failTurn(ui, FREE_LIMIT);
        const again = await screen.findByRole<HTMLButtonElement>("button", { name: "Try again" });
        fireEvent.click(again);
        fireEvent.click(again);
        await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
        expect(send).toHaveBeenCalledTimes(count);
        const [mode, target, text, options] = send.mock.calls.at(-1)! as unknown as [string, string, string, { clientMessageId: string; sessionAuthority: object }];
        expect([mode, target, text]).toEqual(["session", "one", "Hello!"]);
        expect(options.sessionAuthority).toMatchObject({ agentId: authority.agentId, sessionId: authority.sessionId });
        names.add(options.clientMessageId);
        await act(async () => accept());
        // The failure that was there says nothing about this try.
        expect(screen.queryByRole("alert")).toBeNull();
        await new Promise(done => setTimeout(done, 3));
      }
      expect(names.size).toBe(3);
    });

    const takePrompts = (invoke: Awaited<ReturnType<typeof mounted>>["invoke"]) => {
      const answers = vi.mocked(invoke).getMockImplementation();
      vi.mocked(invoke).mockImplementation(async (verb: string, args?: object, options?: { read?: boolean }) => {
        if (verb !== "prompt") return answers?.(verb, args, options);
        const { clientMessageId } = args as { clientMessageId: string };
        return { disposition: "acknowledged", sessionId: authority.sessionId, clientMessageId,
          receipt: { commandId: "c_" + clientMessageId, clientMessageId, sessionId: authority.sessionId, state: "completed", revision: 1, sequence: 1 } };
      });
    };

    it("shows the message once and Working again while it is asked again, however often", async () => {
      const { ui, invoke } = await mounted(true);
      takePrompts(invoke);
      const shown = () => document.querySelectorAll(".lens-chat-turn-user").length;
      failTurn(ui, FREE_LIMIT);
      for (const count of [1, 2]) {
        const notice = (await screen.findByRole("alert")).parentElement!;
        fireEvent.click(within(notice).getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(vi.mocked(invoke).mock.calls.filter(([verb]) => verb === "prompt")).toHaveLength(count));
        await waitFor(() => expect(document.querySelector(".lens-aux-working-dot")).toBeTruthy());
        expect(screen.queryByRole("alert")).toBeNull();
        const id = (vi.mocked(invoke).mock.calls.filter(([verb]) => verb === "prompt").at(-1)![1] as { clientMessageId: string }).clientMessageId;
        act(() => ui.sessionStream.apply({ session: "one", laneKey: ui.sessionLaneKey("one", authority), runtimeSessionId: authority.sessionId, op: "upsert",
          row: { id: "asked-" + count, role: "operator", text: "Hello!", when: Date.now(), clientMessageId: id } } as never));
        await waitFor(() => expect(shown()).toBe(1));
        failTurn(ui, FREE_LIMIT);
        await waitFor(() => expect(document.querySelector(".lens-aux-working-dot")).toBeNull());
        expect(shown()).toBe(1);
      }
    });

    it("says so when a new key changed nothing", async () => {
      const { ui } = await mounted(true);
      vi.spyOn(ui, "send").mockResolvedValue(undefined as never);
      failTurn(ui, FREE_LIMIT);
      await screen.findByRole("alert");
      act(() => announceKeyChange("openai"));
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      await new Promise(done => setTimeout(done, 3));
      failTurn(ui, FREE_LIMIT);
      expect((await screen.findByRole("alert")).textContent).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode. Your new key has not changed that.");
    });

    it("puts the message in the box to edit it, and keeps what is there", async () => {
      const { ui } = await mounted(true);
      failTurn(ui, FREE_LIMIT);
      const box = document.querySelector<HTMLTextAreaElement>("textarea")!;
      fireEvent.change(box, { target: { value: "and more" } });
      const notice = (await screen.findByRole("alert")).parentElement!;
      fireEvent.click(within(notice).getByRole("button", { name: "Edit message" }));
      await waitFor(() => expect(box.value).toBe("Hello!\n\nand more"));
    });

    it("looks up no keys and offers none for an agent on another computer", async () => {
      const { ui, invoke } = await mounted(true, false, undefined, true);
      failTurn(ui, FREE_LIMIT);
      await act(async () => { await new Promise(done => setTimeout(done, 20)); });
      expect(vi.mocked(invoke).mock.calls.filter(([verb]) => verb === "opencode_keys")).toHaveLength(0);
      expect(screen.queryByRole("button", { name: "Add a key" })).toBeNull();
    });

    it("asks no Nexus for keys, and offers none, for somebody who is not signed in", async () => {
      const { ui, invoke } = await mounted(false, true);
      fail(ui, { reason: "Free usage limit reached." });
      expect((await screen.findByTestId("nexus-no-answer")).textContent).toContain("You’ve used up the free models for now.");
      await act(async () => { await new Promise(done => setTimeout(done, 20)); });
      expect(vi.mocked(invoke).mock.calls.filter(([verb]) => verb === "opencode_keys")).toHaveLength(0);
      expect(screen.queryByRole("button", { name: "Add a key" })).toBeNull();
    });

    it("asks again on the model that was chosen since, under a name of its own", async () => {
      const { ui } = await mounted(true);
      const desired = { catalogRevision: "r1", modelId: "first" };
      const nothing = ui.sessionModelSnapshot("one", authority);
      const chosen = vi.spyOn(ui, "sessionModelSnapshot").mockReturnValue({ ...nothing, desired });
      const freeze = vi.spyOn(ui, "freezeSessionModelPrompt").mockImplementation((_name, input) => ({ ...input, selection: { modelId: chosen.getMockImplementation()!("one").desired!.modelId } }) as never);
      const release = vi.spyOn(ui, "releaseSessionModelPrompt");
      const send = vi.spyOn(ui, "send").mockRejectedValue(new Error("Gateway offline"));
      fail(ui, { reason: "The model is not available in your region" });
      const press = async (times: number) => {
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(send).toHaveBeenCalledTimes(times));
        await screen.findByRole("button", { name: "Try again" });
        return send.mock.calls.at(-1)![3] as { clientMessageId: string; modelPrompt: { selection: { modelId: string } } };
      };
      const one = await press(1), two = await press(2);
      expect(one.modelPrompt.selection.modelId).toBe("first");
      expect(two.clientMessageId).toBe(one.clientMessageId);
      expect(release).toHaveBeenCalledWith("one", one.clientMessageId, expect.anything());
      chosen.mockReturnValue({ ...nothing, desired: { ...desired, modelId: "second" } });
      fail(ui, { ts: 102, reason: "The model is not available in your region" });
      const three = await press(3);
      expect(three.modelPrompt.selection.modelId).toBe("second");
      expect(three.clientMessageId).not.toBe(one.clientMessageId);
      freeze.mockReturnValue(null);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(ui.ctx.fail).toHaveBeenLastCalledWith("nexus.prompt",
        expect.objectContaining({ message: "The selected model no longer matches this exact session catalog." })));
      expect(send).toHaveBeenCalledTimes(3);
      expect(ui.firstMessage("one", authority)).toBeTruthy();
    });

    it("still reads a sign-in out of a reason that names a token", async () => {
      const { ui } = await mounted();
      fail(ui, { reason: "missing token: authentication required; harness.auth.sign_in_required" });
      expect((await screen.findByTestId("nexus-harness-signin"))).toBeTruthy();
      expect(screen.queryByTestId("nexus-no-answer")).toBeNull();
    });

    it("sends it once when the answer to asking again is lost, and leaves it in the chat", async () => {
      const { ui, invoke } = await mounted(true);
      const answers = vi.mocked(invoke).getMockImplementation();
      vi.mocked(invoke).mockImplementation(async (verb: string, args?: object, options?: { read?: boolean }) => {
        if (verb === "prompt") throw new Error("nexus.prompt timed out after 30000ms");
        return answers?.(verb, args, options);
      });
      fail(ui, { reason: "The model is not available in your region" });
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(vi.mocked(invoke).mock.calls.filter(([verb]) => verb === "prompt")).toHaveLength(1));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
      expect(document.body.textContent).toContain("Hello!");
      expect(vi.mocked(invoke).mock.calls.filter(([verb]) => verb === "prompt")).toHaveLength(1);
    });

    it("keeps the first message when asking again fails", async () => {
      const { ui } = await mounted(true);
      vi.spyOn(ui, "send").mockRejectedValue(new Error("Gateway offline"));
      fail(ui, { reason: "The model is not available in your region" });
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(ui.ctx.fail).toHaveBeenCalledWith("nexus.prompt", expect.any(Error)));
      expect(document.body.textContent).toContain("Hello!");
      expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
    });

    it("never shows a key that a failed turn repeats", async () => {
      const { ui } = await mounted();
      fail(ui, { reason: "Incorrect API key provided: sk-made…1234" });
      expect((await screen.findByTestId("nexus-harness-signin")).textContent).toContain("OpenCode does not accept the key it has.");
      expect(document.body.textContent).not.toMatch(/sk-|1234/);
      const kept = [...ui.sessionStream.getSnapshot(ui.sessionLaneKey("one", authority)).deliveryEvents.values()];
      expect(JSON.stringify(kept)).not.toMatch(/sk-|1234/);
    });

    it("stays silent for a turn somebody stopped, and tells of one that broke off by itself", async () => {
      const { ui } = await mounted(true);
      failTurn(ui, "ACP prompt turn was cancelled");
      expect(screen.queryByRole("alert")).toBeNull();
      failTurn(ui, "Connection interrupted");
      expect((await screen.findByRole("alert")).textContent).toBe("OpenCode could not reach its provider. Check your internet connection, then try again.");
      failTurn(ui, "The request was aborted by the provider");
      expect(screen.getByRole("alert").textContent).toBe("one could not answer. The request was aborted by the provider.");
    });

    it("says in the chat that the agent stopped, and after a no that this was the reason", async () => {
      const { ui } = await mounted(true);
      const lane = ui.sessionLaneKey("one", authority);
      const at = Date.now();
      const answered = (kind: string, settledAtMs: number) => ({ ...authority, method: "session/request_permission", requestId: kind, state: "settled", toolCall: { title: "Write a file" }, createdAtMs: settledAtMs, harness: "opencode", runtimeId: "runtime", resolvedBy: "lens",
        selectedOptionId: kind, settledAtMs, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }, { optionId: "reject_once", name: "Reject", kind: "reject_once" }] });
      const answers = vi.spyOn(ui.hookRequests, "forLane");
      const line = "ACP prompt turn was cancelled", no = "You said no, so the agent stopped here.";
      for (const [index, [given, says]] of ([
        [[answered("allow_once", 100), answered("reject_once", 200)], no],
        [[answered("reject_once", 100), answered("allow_once", 200)], "Stopped."],
        [[answered("reject_once", -100)], "Stopped."], // of the turn before
        [[], "Stopped."],
      ] as [ReturnType<typeof answered>[], string][]).entries()) {
        const asked = at + index * 1000;
        answers.mockReturnValue(given.map(row => ({ ...row, settledAtMs: asked + row.settledAtMs })) as never);
        failTurn(ui, line);
        apply(ui, [{ session: "one", laneKey: lane, op: "upsert", row: { id: `asked-${index}`, messageId: `asked-${index}`, role: "operator", text: "Please", when: asked } },
          { session: "one", laneKey: lane, op: "upsert", row: { id: `event:${index}`, role: "agent", text: line, when: asked + 300, turnFailed: true } }] as never[]);
        const rows = ui.sessionConversationRows("one", "me", authority);
        expect(rows.at(-1), String(index)).toMatchObject({ body: says, systemLine: true });
        expect(answers).toHaveBeenLastCalledWith(expect.objectContaining({ ...authority, gatewayUrl: "http://gateway" }));
        expect(screen.queryByRole("alert")).toBeNull();
      }
      await waitFor(() => expect(document.body.textContent).toContain("Stopped."));
      expect(document.body.textContent).not.toContain(line);
    });

    it("takes a broken off turn for a stopped one only right after Stop, until the next message", async () => {
      const { ui } = await mounted(true);
      const lane = ui.sessionLaneKey("one", authority);
      await ui.interruptSession("one", undefined, authority).catch(() => {});
      failTurn(ui, "The operation was aborted");
      expect(screen.queryByRole("alert")).toBeNull();
      failTurn(ui, "Connection interrupted");
      expect(screen.getByRole("alert").textContent).toMatch(/could not reach its provider/);
      await act(async () => { await ui.send("session", "one", "Once more", { sessionAuthority: authority }).catch(() => {}); });
      expect(ui.stopPressed.has(lane)).toBe(false);
      failTurn(ui, "The operation was aborted");
      expect(screen.getByRole("alert").textContent).toBe("one could not answer. The operation was aborted.");
    });

    it("shows the same words twice when somebody writes them twice, also after they were once asked again", async () => {
      const { ui, invoke } = await mounted(true);
      takePrompts(invoke);
      const lane = ui.sessionLaneKey("one", authority);
      const say = (id: string, role: string, text: string) => act(() => ui.sessionStream.apply({ session: "one", laneKey: lane, runtimeSessionId: authority.sessionId, op: "upsert",
        row: { id, role, text, when: Date.now() } } as never));
      // Nexus records each message without the name Lens gave it.
      const write = async (id: string, askedAgain?: string) => {
        await act(async () => { await ui.send("session", "one", "Hello!", { sessionAuthority: authority, askedAgain }); });
        say(id, "operator", "Hello!");
        await new Promise(done => setTimeout(done, 3));
      };
      const shown = () => document.querySelectorAll(".lens-chat-turn-user").length;
      failTurn(ui, FREE_LIMIT);
      await write("again", "Hello!");
      say("answer", "agent", "Hi there");
      await waitFor(() => expect(document.body.textContent).toContain("Hi there"));
      expect(shown()).toBe(1);
      await write("anew");
      await waitFor(() => expect(shown()).toBe(2));
      await write("once more");
      await waitFor(() => expect(shown()).toBe(3));
    });

    it("gives an unknown reason in plain words", async () => {
      const { ui } = await mounted();
      fail(ui, { ts: 101, reason: "The model is not available in your region" });
      expect((await screen.findByTestId("nexus-no-answer")).textContent).toContain("could not answer. The model is not available in your region.");
    });
  });

  it("review: closing the busy runtime watch releases equal-revision settlement to fleet", async () => {
    const incarnation = { id: `ri_${"b".repeat(64)}`, startedAt: 200 };
    const { ui, view, invoke, setFleet, emitWatch } = await mountConversation({ lifecycle: incarnation });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const rebound: NexusRuntime = {
      agentId: authority.agentId,
      runtimeId: authority.sessionId,
      active: true,
      presence: "online",
      harness: "claude",
      startedAt: 100,
      incarnation,
      incarnationRevision: 2,
    };
    act(() => emitWatch({ ...rebound, presence: "busy" }));
    await act(async () => {
      await ui.runAgentLifecycleAction({ ...authority, name: "one", agent: "claude", kind: "agent" }, "restart");
    });
    const current = () => ui.agentLifecycle.getOperation("http://gateway", authority.agentId, authority.sessionId);
    await waitFor(() => expect(current()?.phase).toBe("resumed"));
    view.unmount();
    // the lane's shared watch lingers briefly for the next
    // consumer, then closes (and unwatches).
    retireIdleRuntimeWatchesForTests(ui.ctx);
    expect(invoke).toHaveBeenCalledWith("runtime_unwatch", expect.anything(), { cleanup: expect.anything() });
    setFleet([rebound]);
    await act(async () => {
      await ui.store.refresh();
    });
    expect(ui.store.getSnapshot().runtimesAuthoritative).toBe(true);
    expect(ui.store.getSnapshot().runtimes).toEqual([rebound]);
    expect(current()).toBeNull();
  });

  it("pins recording and error banners inside ChatPanel's header slot below the app header", async () => {
    const { view } = await mountConversation({ warning: "Gateway recording gap: source_gap" });
    const banner = screen.getByTestId("recording-warning-banner");
    const headerSlot = view.container.querySelector(".lens-chat-panel-header") as HTMLElement | null;
    expect(headerSlot).not.toBeNull();
    expect(headerSlot!.contains(banner)).toBe(true);
    expect(headerSlot!.style.top).toBe("48px");
  });

  it("dismisses recording warning and reappears on a distinct warning or after recovery", async () => {
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const mounted = await mountConversation({ warning: "retained predecessor" });

      expect(screen.getByTestId("recording-warning-banner")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Dismiss recording warning" }));
      expect(screen.queryByTestId("recording-warning-banner")).toBeNull();

      // Another refresh with the exact same warning stays dismissed.
      await mounted.pushTranscriptUpdate();
      expect(screen.queryByTestId("recording-warning-banner")).toBeNull();

      // A genuinely different warning reappears.
      mounted.setWarning("disk full");
      await mounted.pushTranscriptUpdate();
      expect(screen.getByTestId("recording-warning-banner").textContent).toContain("disk full");

      // Dismissing then recovering (null) allows a later recurrence to reappear.
      // Advance past the burst coalesce window so each recovery/recurrence poll runs immediately.
      fireEvent.click(screen.getByRole("button", { name: "Dismiss recording warning" }));
      expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
      now += 1_500;
      mounted.setWarning(null);
      await mounted.pushTranscriptUpdate();
      now += 1_500;
      mounted.setWarning("disk full");
      await mounted.pushTranscriptUpdate();
      expect(screen.getByTestId("recording-warning-banner").textContent).toContain("disk full");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("dismisses load errors and deduplicates identical recording + history errors without revealing a copy on dismiss", async () => {
    const mounted = await mountConversation({ warning: "PACT recording stopped: uncertain seal" });
    expect(screen.getByTestId("recording-warning-banner")).toBeTruthy();

    // Now a background history load fails with the EXACT same underlying error detail.
    mounted.setHistoryError("PACT recording stopped: uncertain seal");
    await mounted.pushTranscriptUpdate();

    // Only ONE banner should render (the higher-priority load-error alert carrying Retry history),
    // never both recording-warning-banner and nx-conversation-error stacked.
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("PACT recording stopped: uncertain seal");
    const headerSlot = mounted.view.container.querySelector(".lens-chat-panel-header") as HTMLElement;
    expect(headerSlot.contains(alert)).toBe(true);

    // Dismissing the deduplicated banner clears both so the recording copy does NOT pop up underneath.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
  });

  it("dismisses queue authority warnings and reappears after restore + re-degradation", async () => {
    const mounted = await mountConversation();
    const laneKey = mounted.ui.sessionLaneKey("one", authority);
    act(() => {
      mounted.ui.sessionStream.apply({
        session: "one",
        laneKey,
        op: "queue_authority",
        available: false,
        phase: "events",
        error: "event page poll failed",
      });
    });

    const banner = screen.getByTestId("queue-authority-banner");
    const headerSlot = mounted.view.container.querySelector(".lens-chat-panel-header") as HTMLElement;
    expect(headerSlot.contains(banner)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss queue warning" }));
    expect(screen.queryByTestId("queue-authority-banner")).toBeNull();

    // Restore then degrade again -> banner reappears.
    act(() => {
      mounted.ui.sessionStream.apply({
        session: "one",
        laneKey,
        op: "queue_authority",
        available: true,
        seq: 2,
      });
    });
    act(() => {
      mounted.ui.sessionStream.apply({
        session: "one",
        laneKey,
        op: "queue_authority",
        available: false,
        phase: "events",
        error: "event page poll failed",
      });
    });
    expect(screen.getByTestId("queue-authority-banner")).toBeTruthy();
  });

  it("keeps load-error and model-retry both visible with their own actions when both report identical diagnostic text", async () => {
    const mounted = await mountConversation({ historyError: "gateway timeout" });
    const retrySnapshot = {
      catalog: null,
      desired: null,
      reportedActive: null,
      retryDraft: {
        clientMessageId: "client-timeout-1",
        text: "run check",
        selection: {
          catalogRevision: "catalog-1",
          modelId: "sonnet",
          options: { effort: "high" },
          expectedSessionId: authority.sessionId,
          expectedRuntimeId: `runtime:${authority.sessionId}`,
          expectedAdapterGeneration: "adapter-1",
        },
        error: { code: -32001, message: "gateway timeout" },
      },
    };
    const spy = vi.spyOn(mounted.ui, "sessionModelSnapshot").mockReturnValue(retrySnapshot);
    const Conversation = makeConversation(mounted.ui);
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});

    // Both independent failure banners must render simultaneously with their distinct actions.
    expect(screen.getByRole("button", { name: "Retry history" })).toBeTruthy();
    const retryBanner = screen.getByTestId("session-model-retry");
    expect(within(retryBanner).getByRole("button", { name: "Retry exact prompt" })).toBeTruthy();

    // Dismissing the history load error leaves the model-retry banner and its action intact.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByRole("button", { name: "Retry history" })).toBeNull();
    expect(screen.getByTestId("session-model-retry")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry exact prompt" })).toBeTruthy();
    spy.mockRestore();
  });

  it("shows a later independent queue-authority warning even after dismissing a load-error with the same text", async () => {
    const mounted = await mountConversation({ historyError: "gateway timeout" });
    expect(screen.getByRole("button", { name: "Retry history" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByRole("button", { name: "Retry history" })).toBeNull();

    const laneKey = mounted.ui.sessionLaneKey("one", authority);
    act(() => {
      mounted.ui.sessionStream.apply({
        session: "one",
        laneKey,
        op: "queue_authority",
        available: false,
        phase: "events",
        error: "gateway timeout",
      });
    });

    const queueBanner = screen.getByTestId("queue-authority-banner");
    expect(queueBanner.textContent).toContain("gateway timeout");
  });

  it("does not apply the main-pane floating-header standalone inset to the right-rail mismatch fallback", async () => {
    const mounted = await mountConversation();
    const SideChat = makeConversation(mounted.ui);
    render(
      <InRail>
      <SideChat
        params={{
          mode: "session",
          target: "one",
          ...authority,
          gatewayUrl: "http://other-gateway",
        }}
        chatBinding={{
          resolverId: "lens.nexus.conversation",
          target: {
            kind: "nexus-agent",
            gatewayUrl: "http://gateway",
            agentId: authority.agentId,
            sessionId: authority.sessionId,
          },
        }}
        active
        updateParams={() => {}}
      />
      </InRail>,
    );
    const fallback = screen.getByTestId("nexus-side-chat-unavailable");
    expect(fallback.getAttribute("data-standalone")).toBeNull();
  });

  it("applies the standalone header inset to the mismatch fallback when rendered in main under the floating app header", async () => {
    const mounted = await mountConversation();
    const MainConversation = makeConversation(mounted.ui);
    render(
      <MainConversation
        params={{ mode: "thread", target: "Nexus" }}
        chatBinding={{
          resolverId: "lens.nexus.conversation",
          target: {
            mode: "session",
            gatewayUrl: "http://gateway",
            agentId: authority.agentId,
            sessionId: authority.sessionId,
          },
        }}
        active
        updateParams={() => {}}
      />,
    );
    const fallback = screen.getByTestId("nexus-side-chat-unavailable");
    expect(fallback.getAttribute("data-standalone")).toBe("true");
    expect(fallback.textContent).toContain("Unavailable.");
  });
});

describe("NewChannelModal duplicate and transport error formatting", () => {
  it("formats duplicate-channel and raw Electron IPC 502 errors cleanly", () => {
    expect(
      formatNewChannelError(
        new Error(
          "Error invoking remote method 'nexus:create_thread': Error: 502 Bad Gateway: channel already exists",
        ),
        "test",
      ),
    ).toEqual({
      fieldError: "A channel named #test already exists",
      formError: null,
    });
    expect(
      formatNewChannelError(
        new Error("Error invoking remote method 'nexus:create_thread': Error: 502 Bad Gateway"),
        "test",
      ),
    ).toEqual({
      fieldError: null,
      formError: "Could not complete request. Please try again.",
    });
  });

  it("renders duplicate-channel conflict inline next to the channel name field and clears on edit", async () => {
    const onCreate = vi.fn().mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'nexus:create_thread': Error: 409 Conflict: channel already exists",
      ),
    );
    render(
      <NewChannelModal
        open
        onClose={() => {}}
        members={[]}
        onCreate={onCreate}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "New channel" });
    const nameInput = within(dialog).getByLabelText("Channel name");
    fireEvent.change(nameInput, { target: { value: "test" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    const fieldAlert = await within(dialog).findByText("A channel named #test already exists");
    expect(fieldAlert.getAttribute("role")).toBe("alert");
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");
    expect(nameInput.getAttribute("aria-describedby")).toBe(fieldAlert.id);
    expect(dialog.textContent).not.toContain("Error invoking remote method");
    expect(dialog.textContent).not.toContain("409");

    // Editing the channel name clears the inline conflict error immediately.
    fireEvent.change(nameInput, { target: { value: "test-2" } });
    expect(within(dialog).queryByText("A channel named #test already exists")).toBeNull();
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
  });

  it("preserves generic 409/duplicate conflicts as form errors without mislabeling the channel name field", async () => {
    expect(
      formatNewChannelError(
        new Error("409 Conflict: the selected membership changed; try again"),
        "ops",
      ),
    ).toEqual({
      fieldError: null,
      formError: "the selected membership changed; try again",
    });
    expect(
      formatNewChannelError(new Error("Duplicate member selection"), "ops"),
    ).toEqual({
      fieldError: null,
      formError: "Duplicate member selection",
    });
    expect(
      formatNewChannelError(
        Object.assign(new Error("conflict"), { reason: "name_taken" }),
        "ops",
      ),
    ).toEqual({
      fieldError: "A channel named #ops already exists",
      formError: null,
    });

    const onCreate = vi
      .fn()
      .mockRejectedValueOnce(new Error("409 Conflict: the selected membership changed; try again"));
    render(<NewChannelModal open onClose={() => {}} members={[]} onCreate={onCreate} />);
    const dialog = screen.getByRole("dialog", { name: "New channel" });
    const nameInput = within(dialog).getByLabelText("Channel name");
    fireEvent.change(nameInput, { target: { value: "ops" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    expect(
      await within(dialog).findByText("the selected membership changed; try again"),
    ).toBeTruthy();
    expect(within(dialog).queryByText(/already exists/i)).toBeNull();
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
  });

  it("does not apply a late duplicate-name rejection to a newer edited channel name draft", async () => {
    let rejectFirst!: (err: unknown) => void;
    const onCreate = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );
    render(<NewChannelModal open onClose={() => {}} members={[]} onCreate={onCreate} />);
    const dialog = screen.getByRole("dialog", { name: "New channel" });
    const nameInput = within(dialog).getByLabelText("Channel name");

    fireEvent.change(nameInput, { target: { value: "taken" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    // Edit draft to a new name while the first request is still pending.
    fireEvent.change(nameInput, { target: { value: "new-room" } });

    await act(async () => {
      rejectFirst(Object.assign(new Error("channel already exists"), { reason: "name_taken" }));
      await Promise.resolve();
    });

    expect(within(dialog).queryByText(/already exists/i)).toBeNull();
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
    expect(nameInput.getAttribute("aria-describedby")).toBeNull();
  });

  it("handles Electron-wrapped 409 name_taken (active with thread_id and archived without thread_id) and generic conflict cleanly", async () => {
    const activeJson = JSON.stringify({
      error: {
        code: "name_taken",
        message: "A channel named #test already exists",
        name: "test",
        thread_id: "th_secret_123",
      },
    });
    const archivedJson = JSON.stringify({
      error: {
        code: "name_taken",
        message: "A channel named #test already exists",
        name: "test",
      },
    });
    const conflictJson = JSON.stringify({
      error: {
        code: "conflict",
        message: "expectedThreadId mismatch",
      },
    });

    expect(
      formatNewChannelError(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads: ${activeJson}`,
        ),
        "test",
      ),
    ).toEqual({
      fieldError: "A channel named #test already exists",
      formError: null,
    });
    expect(
      formatNewChannelError(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads: ${archivedJson}`,
        ),
        "test",
      ),
    ).toEqual({
      fieldError: "A channel named #test already exists",
      formError: null,
    });
    expect(
      formatNewChannelError(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads: ${conflictJson}`,
        ),
        "test",
      ),
    ).toEqual({
      fieldError: null,
      formError: "expectedThreadId mismatch",
    });
    expect(
      formatNewChannelError(
        {
          error: {
            code: "conflict",
            message: "Channel #test is locked by another update",
          },
        },
        "test",
      ),
    ).toEqual({
      fieldError: null,
      formError: "Channel #test is locked by another update",
    });

    const onCreate = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads: ${activeJson}`,
        ),
      )
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'plugin:invoke': Error: A channel named #archived-room already exists",
        ),
      );
    render(<NewChannelModal open onClose={() => {}} members={[]} onCreate={onCreate} />);
    const dialog = screen.getByRole("dialog", { name: "New channel" });
    const nameInput = within(dialog).getByLabelText("Channel name");

    fireEvent.change(nameInput, { target: { value: "test" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));
    expect(await within(dialog).findByText("A channel named #test already exists")).toBeTruthy();
    expect(dialog.textContent).not.toContain("Error invoking remote method");
    expect(dialog.textContent).not.toContain("th_secret_123");
    expect(dialog.textContent).not.toContain("409");

    fireEvent.change(nameInput, { target: { value: "archived-room" } });
    expect(within(dialog).queryByText("A channel named #test already exists")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));
    expect(
      await within(dialog).findByText("A channel named #archived-room already exists"),
    ).toBeTruthy();
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");
  });
});

describe("host inset, available-space clamp, and A->B->A dismissal policy", () => {
  it("seats live right-rail side-chat banners at top 0px and clamps header maxHeight to available space", async () => {
    const mounted = await mountConversation({ warning: "Gateway recording gap" });
    const SideChat = makeConversation(mounted.ui);
    const sideView = render(
      <InRail>
        <SideChat
          params={{ mode: "session", target: "one", ...authority }}
          active
          updateParams={() => {}}
        />
      </InRail>,
    );
    await act(async () => {});
    const sideHeader = sideView.container.querySelector(".lens-chat-panel-header") as HTMLElement | null;
    expect(sideHeader).not.toBeNull();
    expect(sideHeader!.style.top).toBe("0px");
    expect(sideHeader!.style.maxHeight).toContain("calc(100% - ");
  });

  it("re-surfaces a dismissed warning A after changing to warning B and returning to A without an empty poll", async () => {
    const mounted = await mountConversation({ warning: "warning A" });
    expect(screen.getByTestId("recording-warning-banner").textContent).toContain("warning A");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss recording warning" }));
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();

    mounted.setWarning("warning B");
    await mounted.pushTranscriptUpdate();
    expect(screen.getByTestId("recording-warning-banner").textContent).toContain("warning B");

    // Returning directly to warning A (without null poll) must surface the renewed warning A.
    mounted.setWarning("warning A");
    await mounted.pushTranscriptUpdate();
    expect(screen.getByTestId("recording-warning-banner").textContent).toContain("warning A");
  });

  it("drops the global app-header inset when a main conversation is seated in a split or expanded TileFrame and refreshes on move", async () => {
    const mounted = await mountConversation({ warning: "Gateway recording gap" });
    const MainChat = makeConversation(mounted.ui);
    const ids = createIdFactory();
    const baseState = createDefaultLayout(ids);
    const mainId = baseState.activeSurfaceId;
    const aloneState: WorkbenchLayoutState = {
      ...baseState,
      surfaces: {
        ...baseState.surfaces,
        [mainId]: { ...baseState.surfaces[mainId]!, headerInset: "under" },
      },
    };
    const splitState = splitSurface(
      aloneState,
      mainId,
      "row",
      { kind: "chat", sessionId: "peer-split", title: "Peer", headerInset: "under" },
      ids,
    ).state;

    const noop = () => {};
    const makePort = (state: WorkbenchLayoutState): LayoutPort =>
      ({
        state,
        focusSurface: noop,
        restoreLayout: noop,
        openSurface: () => "",
        updateSurfaceParams: noop,
        convertSurface: () => "",
        replaceRegionSurface: () => "",
        splitSurface: () => "",
        closeSurface: noop,
        moveSurface: noop,
        resizeSplit: noop,
        maximizeSurface: noop,
        restoreMaximized: noop,
        floatSurface: noop,
        dockSurface: noop,
        updateFloatingBounds: noop,
        focusFloatingSurface: noop,
        toggleRegion: noop,
        setRegionSize: noop,
        setRegionTab: noop,
        openTakeover: noop,
        closeTakeover: noop,
        closeRegion: noop,
      }) as unknown as LayoutPort;

    const renderContext = {
      frame: "tile" as const,
      header: DEFAULT_HEADER_CHROME,
      regionId: "main" as const,
      safeAreaClassName: "",
    };

    const renderTiled = (state: WorkbenchLayoutState) => (
      <TiledRegion
        renderContext={renderContext}
        node={state.regions.main.tree!}
        port={makePort(state)}
        activeSurfaceId={mainId}
        renderSurface={(s) =>
          s.id === mainId ? (
            <MainChat
              params={{ mode: "session", target: "one", ...authority }}
              active
              updateParams={noop}
            />
          ) : (
            <div data-testid="split-peer">Peer</div>
          )
        }
      />
    );

    // 1) Alone in main. (main design; was: the header seat, under the app header, 48px):
    //    a lone pane draws its own tab strip and row like a split pane, so ChatPanel
    //    counts no app-header offset here either (0px top inset + 148px unmeasured bottom-chrome fallback).
    const view = render(renderTiled(aloneState));
    await act(async () => {});
    const mainTile = () =>
      view.container.querySelector(`[data-surface-id="${mainId}"]`) as HTMLElement;
    const header = () =>
      mainTile().querySelector(".lens-chat-panel-header") as HTMLElement;
    expect(mainTile().classList.contains("lens-header-offset")).toBe(false);
    expect(header().style.top).toBe("0px");
    expect(header().style.maxHeight).toBe("max(0px, calc(100% - 148px))");

    // 2) Tiled in a real main split (TiledRegion -> TileFrame draws its own row
    // at the top of the plate: gate 1 fix 3, no lens-header-offset band):
    //    ChatPanel MUST NOT count the 48px app header offset.
    view.rerender(renderTiled(splitState));
    await act(async () => {});
    expect(mainTile().classList.contains("lens-header-offset")).toBe(false);
    expect(header().style.top).toBe("0px");
    expect(header().style.maxHeight).toBe("max(0px, calc(100% - 148px))");

    // 3) Expanded (maximize layer starts at the top edge with its own frame row, no header-offset band): stays 0px.
    view.rerender(
      <TileFrame
        surface={aloneState.surfaces[mainId]!}
        active
        regionId="main"
        placement="main"
        port={makePort(aloneState)}
        seat="tile"
        expanded
        onFocus={noop}
      >
        <MainChat
          params={{ mode: "session", target: "one", ...authority }}
          active
          updateParams={noop}
        />
      </TileFrame>,
    );
    await act(async () => {});
    expect(mainTile().classList.contains("lens-header-offset")).toBe(false);
    expect(header().style.top).toBe("0px");
    expect(header().style.maxHeight).toBe("max(0px, calc(100% - 148px))");

    // 4) Moved back to alone in main: refreshes on the move. (was: restores the
    //    48px under-header inset): alone, the pane draws its own strip and row, so 0px.
    view.rerender(renderTiled(aloneState));
    await act(async () => {});
    expect(mainTile().classList.contains("lens-header-offset")).toBe(false);
    expect(header().style.top).toBe("0px");
    expect(header().style.maxHeight).toBe("max(0px, calc(100% - 148px))");
  });
});

describe("complete dismiss, deduplication, and non-clipping contracts", () => {
  it("extracts underlying error detail from prefixed recording warnings and deduplicates with matching load errors", async () => {
    expect(
      recordingWarningErrorDetail(formatRecordingWarningBanner("Recording paused: disk full")),
    ).toBe("disk full");
    expect(
      recordingWarningErrorDetail(
        formatRecordingWarningBanner("Recording paused — saved history remains available. disk full"),
      ),
    ).toBe("disk full");
    expect(
      recordingWarningErrorDetail(
        formatRecordingWarningBanner("Recording paused — saved history remains available."),
      ),
    ).toBe("Recording paused — saved history remains available.");

    const mounted = await mountConversation({ warning: "Recording paused: disk full" });
    expect(screen.getByTestId("recording-warning-banner")).toBeTruthy();

    mounted.setHistoryError("disk full");
    await mounted.pushTranscriptUpdate();

    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("disk full");
    expect(alert.querySelector(".nx-banner-body")).not.toBeNull();
    expect(alert.querySelector(".nx-banner-actions")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
  });

  it("dismisses model-retry banners and reappears when a new clientMessageId fails with identical error text", async () => {
    const mounted = await mountConversation();
    const makeRetrySnapshot = (clientMessageId: string) => ({
      catalog: null,
      desired: null,
      reportedActive: null,
      retryDraft: {
        clientMessageId,
        text: "run check",
        selection: {
          catalogRevision: "catalog-1",
          modelId: "sonnet",
          options: { effort: "high" },
          expectedSessionId: authority.sessionId,
          expectedRuntimeId: `runtime:${authority.sessionId}`,
          expectedAdapterGeneration: "adapter-1",
        },
        error: { code: -32001, message: "gateway timeout" },
      },
    });
    let currentRetrySnapshot = makeRetrySnapshot("client-msg-1");
    const spy = vi
      .spyOn(mounted.ui, "sessionModelSnapshot")
      .mockImplementation(() => currentRetrySnapshot);

    const Conversation = makeConversation(mounted.ui);
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});

    const banner = screen.getByTestId("session-model-retry");
    expect(banner.querySelector(".nx-banner-body")).not.toBeNull();
    expect(banner.querySelector(".nx-banner-actions")).not.toBeNull();
    const dismissBtn = within(banner).getByRole("button", {
      name: "Dismiss model retry error",
    });
    expect(dismissBtn.getAttribute("type")).toBe("button");
    fireEvent.click(dismissBtn);
    expect(screen.queryByTestId("session-model-retry")).toBeNull();

    // Rerender with the exact same failed clientMessageId: remains dismissed.
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});
    expect(screen.queryByTestId("session-model-retry")).toBeNull();

    // A new prompt attempt (new clientMessageId) failing with the same error re-surfaces.
    currentRetrySnapshot = makeRetrySnapshot("client-msg-2");
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});
    expect(screen.getByTestId("session-model-retry")).toBeTruthy();
    spy.mockRestore();
  });

  it.each([true, false])("keeps stopped status and Resume after dismiss (operator stopped: %s)", async (operatorStopped) => {
    const mounted = await mountConversation({
      lifecycle: { id: `ri_${"c".repeat(64)}`, startedAt: 200 },
    });
    const targetKey = agentLifecycleTargetKey(
      "http://gateway",
      authority.agentId,
      authority.sessionId,
    );
    let currentOps: ReadonlyMap<string, AgentLifecycleOperation> = new Map([
      [
        targetKey,
        {
          gatewayUrl: "http://gateway",
          agentId: authority.agentId,
          sessionId: authority.sessionId,
          action: "resume",
          idempotencyKey: "idem-1",
          commandId: "cmd-1",
          receiptStatus: "error",
          phase: "failed",
          reason: null,
          revision: 1,
          submitting: false,
          error: "daemon unavailable",
          updatedAt: 100,
        },
      ],
    ]);
    const opSpy = vi
      .spyOn(mounted.ui, "getAgentLifecycleSnapshot")
      .mockImplementation(() => currentOps);
    const resumeSpy = vi
      .spyOn(mounted.ui, "runAgentLifecycleAction")
      .mockResolvedValue(null);
    const storeSnapshot = mounted.ui.store.getSnapshot();
    const stoppedStoreSnapshot = {
      ...storeSnapshot,
      runtimes: [
        {
          agentId: authority.agentId,
          runtimeId: authority.sessionId,
          active: false,
          presence: "offline" as const,
          harness: "claude" as const,
          stoppedAt: 150,
          ...(operatorStopped ? { supervisionReport: { state: "disabled", reason: "operator_stop" } } : {}),
        },
      ],
    };
    const storeSpy = vi
      .spyOn(mounted.ui.store, "getSnapshot")
      .mockReturnValue(stoppedStoreSnapshot);

    const Conversation = makeConversation(mounted.ui);
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});

    const banner = screen.getByTestId("nexus-session-lifecycle-banner");
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.textContent).toContain("Could not resume one.");
    expect(banner.textContent).toContain("daemon unavailable");
    expect(banner.querySelector(".nx-banner-body")).not.toBeNull();
    expect(banner.querySelector(".nx-banner-actions")).not.toBeNull();
    const dismissBtn = within(banner).getByRole("button", {
      name: "Dismiss lifecycle error",
    });
    expect(dismissBtn.getAttribute("type")).toBe("button");
    const resumeBtnBefore = within(banner).getByRole("button", { name: "Resume" });
    expect(resumeBtnBefore).toBeTruthy();
    dismissBtn.focus();
    fireEvent.click(dismissBtn);

    expect(screen.queryByText(/daemon unavailable/i)).toBeNull();
    expect(screen.queryByText(/Resume failed/i)).toBeNull();
    const fallbackBanner = screen.getByTestId("nexus-session-lifecycle-banner");
    expect(fallbackBanner.getAttribute("role")).toBe("status");
    expect(fallbackBanner.getAttribute("data-tone")).toBe("done");
    if (operatorStopped) {
      expect(fallbackBanner.textContent).toContain("Stopped by operator");
    } else {
      expect(fallbackBanner.textContent).not.toContain("Stopped by operator");
      expect(fallbackBanner.textContent).toContain("Session stopped");
    }
    expect(
      within(fallbackBanner).queryByRole("button", { name: "Dismiss lifecycle error" }),
    ).toBeNull();
    const resumeBtnAfter = within(fallbackBanner).getByRole("button", { name: "Resume" });
    expect(resumeBtnAfter).toBeTruthy();
    expect(document.activeElement).toBe(resumeBtnAfter);

    // Clicking Resume after dismissing the prior error still triggers a fresh Resume action.
    fireEvent.click(resumeBtnAfter);
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    expect(resumeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: authority.agentId, sessionId: authority.sessionId }),
      "resume",
    );

    // New failed Resume lifecycle operation re-surfaces the error banner cleanly.
    currentOps = new Map([
      [
        targetKey,
        {
          gatewayUrl: "http://gateway",
          agentId: authority.agentId,
          sessionId: authority.sessionId,
          action: "resume",
          idempotencyKey: "idem-2",
          commandId: "cmd-2",
          receiptStatus: "error",
          phase: "failed",
          reason: null,
          revision: 1,
          submitting: false,
          error: "daemon unavailable",
          updatedAt: 200,
        },
      ],
    ]);
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});
    const resurfaced = screen.getByTestId("nexus-session-lifecycle-banner");
    expect(resurfaced.getAttribute("role")).toBe("alert");
    expect(resurfaced.textContent).toContain("Could not resume one.");
    expect(resurfaced.textContent).toContain("daemon unavailable");
    expect(within(resurfaced).getByRole("button", { name: "Resume" })).toBeTruthy();
    expect(
      within(resurfaced).getByRole("button", { name: "Dismiss lifecycle error" }),
    ).toBeTruthy();

    opSpy.mockRestore();
    resumeSpy.mockRestore();
    storeSpy.mockRestore();
  });

  it("fully dismisses non-operator-stopped lifecycle error banners and reappears on a new attempt", async () => {
    const mounted = await mountConversation({
      lifecycle: { id: `ri_${"d".repeat(64)}`, startedAt: 200 },
    });
    const targetKey = agentLifecycleTargetKey(
      "http://gateway",
      authority.agentId,
      authority.sessionId,
    );
    let currentOps: ReadonlyMap<string, AgentLifecycleOperation> = new Map([
      [
        targetKey,
        {
          gatewayUrl: "http://gateway",
          agentId: authority.agentId,
          sessionId: authority.sessionId,
          action: "restart",
          idempotencyKey: "idem-restart-1",
          commandId: "cmd-r-1",
          receiptStatus: "error",
          phase: "failed",
          reason: null,
          revision: 1,
          submitting: false,
          error: "restart rejected",
          updatedAt: 100,
        },
      ],
    ]);
    const opSpy = vi
      .spyOn(mounted.ui, "getAgentLifecycleSnapshot")
      .mockImplementation(() => currentOps);
    const storeSnapshot = mounted.ui.store.getSnapshot();
    const liveStoreSnapshot = {
      ...storeSnapshot,
      runtimes: [
        {
          agentId: authority.agentId,
          runtimeId: authority.sessionId,
          active: true,
          presence: "online" as const,
          harness: "claude" as const,
        },
      ],
    };
    const storeSpy = vi
      .spyOn(mounted.ui.store, "getSnapshot")
      .mockReturnValue(liveStoreSnapshot);

    const Conversation = makeConversation(mounted.ui);
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});

    const banner = screen.getByTestId("nexus-session-lifecycle-banner");
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.textContent).toContain("Could not restart one.");
    expect(banner.textContent).toContain("restart rejected");
    fireEvent.click(
      within(banner).getByRole("button", { name: "Dismiss lifecycle error" }),
    );
    expect(screen.queryByTestId("nexus-session-lifecycle-banner")).toBeNull();

    currentOps = new Map([
      [
        targetKey,
        {
          gatewayUrl: "http://gateway",
          agentId: authority.agentId,
          sessionId: authority.sessionId,
          action: "restart",
          idempotencyKey: "idem-restart-2",
          commandId: "cmd-r-2",
          receiptStatus: "error",
          phase: "failed",
          reason: null,
          revision: 1,
          submitting: false,
          error: "restart rejected",
          updatedAt: 200,
        },
      ],
    ]);
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});
    const resurfacedRestart = screen.getByTestId("nexus-session-lifecycle-banner");
    expect(resurfacedRestart.textContent).toContain("Could not restart one.");
    expect(resurfacedRestart.textContent).toContain("restart rejected");

    opSpy.mockRestore();
    storeSpy.mockRestore();
  });

  it("isolates dismissed load errors by conversation mode across identically named thread and dm targets", async () => {
    const mounted = await mountConversation();
    mounted.view.unmount();
    vi.mocked(mounted.invoke).mockImplementation(async (verb: string) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: "http://gateway",
          recordingMode: "gateway",
        };
      }
      if (verb === "members") {
        return { members: [{ name: "ops", ...authority, agent: "claude", presence: "online" }] };
      }
      if (verb === "threads") return { threads: [{ name: "ops", members: [] }] };
      if (verb === "thread_history") throw new Error("channel timeout");
      if (verb === "dm_history") throw new Error("channel timeout");
      return {};
    });
    await act(async () => {
      await mounted.ui.store.refresh();
    });

    const Conversation = makeConversation(mounted.ui);
    const view = render(
      <Conversation
        params={{ mode: "thread", target: "ops" }}
        active
        updateParams={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss error" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByRole("alert")).toBeNull();

    // Switching to DM "ops" must not inherit the dismissed thread banner state.
    view.rerender(
      <Conversation
        params={{ mode: "dm", target: "ops" }}
        active
        updateParams={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not load ops"));
  });

  it("enforces non-clipping wrap and flex-shrink CSS rules on banners, text bodies, and action buttons", () => {
    const css = readFileSync(resolve(process.cwd(), "plugins/lens.nexus/ui/nexus.css"), "utf8");
    const rule = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = css.match(new RegExp(`${escaped}\\s*\\{(?<body>[^}]*)\\}`));
      return match?.groups?.body ?? "";
    };

    for (const selector of [".nx-banner", ".nx-conversation-error"]) {
      const body = rule(selector);
      expect(body).toMatch(/flex-shrink:\s*0/);
      expect(body).toMatch(/flex-wrap:\s*wrap/);
      expect(body).toMatch(/min-width:\s*0/);
    }

    const bannerBody = rule(".nx-banner-body");
    expect(bannerBody).toMatch(/min-width:\s*0/);
    expect(bannerBody).toMatch(/white-space:\s*normal/);
    expect(bannerBody).toMatch(/overflow-wrap:\s*anywhere/);

    const bannerBodyChild = rule(".nx-banner-body > *");
    expect(bannerBodyChild).toMatch(/min-width:\s*0/);
    expect(bannerBodyChild).toMatch(/white-space:\s*normal/);
    expect(bannerBodyChild).toMatch(/overflow-wrap:\s*anywhere/);

    const actions = rule(".nx-banner-actions");
    expect(actions).toMatch(/flex-shrink:\s*0/);
    expect(actions).toMatch(/flex-wrap:\s*wrap/);

    const actionButton = rule(".nx-banner-actions button");
    expect(actionButton).toMatch(/flex-shrink:\s*0/);
    expect(actionButton).toMatch(/var\(--lens-/);
    expect(actionButton).not.toMatch(/#[0-9a-fA-F]{3,8}|rgba?\(/);
  });
});
