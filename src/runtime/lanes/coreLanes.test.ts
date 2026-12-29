// @vitest-environment jsdom
/**
 * audit step 1, defect 1 (D4): profile, agent, scaffold, instruction,
 * agent-setting and display-shape changes arrive on Lens core's lanes
 * (lens.core/settings, lens.core/sessions) and become the window events that
 * `subscribe(channel)` / `useSubscribe(channel)` listen to. Before, those
 * listeners waited on raw native channels nothing emitted, so the pages never
 * refreshed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { LensRuntimeProvider } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import { onDisplayShapeUpdated } from "../implementations/tauriCommands";
import { useDisplayWindow } from "@/stores/session/sessions/displayShape/useDisplayWindow";

const subscribeLane = vi.fn();
vi.mock("./laneChannel", async (original) => ({
  ...(await original<typeof import("./laneChannel")>()),
  subscribeLane: (...args: unknown[]) => subscribeLane(...args),
}));

const invokeBackend = vi.fn();
vi.mock("../transports/nativeBackend", () => ({ invokeBackend: (...args: unknown[]) => invokeBackend(...args) }));

import { getControlRequestsSnapshot, rereadControlRequests, respondToControlRequest } from "@/stores/controlRequests/controlRequests";
import {
  LENS_COMMENT_THREADS_REFRESH_EVENT,
  LENS_NEEDS_YOU_NOTIFY_EVENT,
  LENS_NEEDS_YOU_REFRESH_EVENT,
  LENS_PROJECTS_NEEDS_BADGE_EVENT,
} from "@/lib/protocol";
import {
  CHANNEL_WINDOW_EVENTS,
  COMMENTS_LANE,
  CONTROLS_LANE,
  NEEDS_YOU_LANE,
  PROJECTS_LANE,
  SESSIONS_LANE,
  SETTINGS_LANE,
  subscribeCoreNoticeLanes,
} from "./coreLanes";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

type Handler = (event: { type: string; payload: unknown; seq: number }) => void;

describe("core notice lanes -> window events", () => {
  afterEach(() => {
    cleanup();
    subscribeLane.mockReset();
  });

  it("maps every settings and session notice onto its channel's window event, as Lens core, and closes", async () => {
    const handlers: Record<string, Handler> = {};
    const gaps: Record<string, (reason: string) => void> = {};
    const close = vi.fn();
    subscribeLane.mockImplementation(async (lane: string, handler: Handler, options: { pluginId: string; onGap: (r: string) => void; signal: AbortSignal }) => {
      expect(options.pluginId).toBe("lens.core");
      handlers[lane] = handler;
      gaps[lane] = options.onGap;
      options.signal.addEventListener("abort", close);
      return { channelId: lane, ack: { ok: true }, close };
    });
    const seen: Array<[string, unknown]> = [];
    const names = Object.values(CHANNEL_WINDOW_EVENTS);
    const listeners = names.map((name) => {
      const fn = (event: Event) => seen.push([name, (event as CustomEvent).detail]);
      window.addEventListener(name, fn);
      return [name, fn] as const;
    });
    try {
      const stop = subscribeCoreNoticeLanes();
      await flush();
      expect(Object.keys(handlers).sort()).toEqual([
        COMMENTS_LANE,
        CONTROLS_LANE,
        NEEDS_YOU_LANE,
        PROJECTS_LANE,
        SESSIONS_LANE,
        SETTINGS_LANE,
      ].sort());
      handlers[SETTINGS_LANE]({ type: "profile.changed", seq: 1, payload: { key: "p1", id: "p1" } });
      handlers[SETTINGS_LANE]({ type: "agent.changed", seq: 2, payload: { key: "bot", id: "bot", deleted: true } });
      handlers[SETTINGS_LANE]({ type: "scaffold_profile.changed", seq: 3, payload: { key: "s" } });
      handlers[SETTINGS_LANE]({ type: "scaffold_configs.changed", seq: 4, payload: { key: "s" } });
      handlers[SETTINGS_LANE]({ type: "instructions.changed", seq: 5, payload: { key: "s1" } });
      handlers[SETTINGS_LANE]({ type: "agent_settings.changed", seq: 6, payload: { key: "s1" } });
      handlers[SESSIONS_LANE]({ type: "display_shape.updated", seq: 1, payload: { session_id: "s9", shape_revision: "r2" } });
      expect(seen).toEqual([
        [CHANNEL_WINDOW_EVENTS.profiles_changed, { key: "p1", id: "p1" }],
        [CHANNEL_WINDOW_EVENTS.agents_changed, { key: "bot", id: "bot", deleted: true }],
        [CHANNEL_WINDOW_EVENTS.scaffold_profiles_changed, { key: "s" }],
        [CHANNEL_WINDOW_EVENTS.scaffold_configs_changed, { key: "s" }],
        [CHANNEL_WINDOW_EVENTS.instructions_changed, { key: "s1" }],
        [CHANNEL_WINDOW_EVENTS.agent_settings_changed, { key: "s1" }],
        [CHANNEL_WINDOW_EVENTS.display_shape_updated, { session_id: "s9", shape_revision: "r2" }],
      ]);
      seen.length = 0;
      gaps[SETTINGS_LANE]("evicted");
      expect(seen.map(([name]) => name).sort()).toEqual([
        CHANNEL_WINDOW_EVENTS.agent_settings_changed,
        CHANNEL_WINDOW_EVENTS.agents_changed,
        CHANNEL_WINDOW_EVENTS.instructions_changed,
        CHANNEL_WINDOW_EVENTS.profiles_changed,
        CHANNEL_WINDOW_EVENTS.scaffold_configs_changed,
        CHANNEL_WINDOW_EVENTS.scaffold_profiles_changed,
      ].sort());
      expect(seen.every(([, detail]) => (detail as { resync?: boolean }).resync === true)).toBe(true);
      stop();
      expect(close).toHaveBeenCalledTimes(6);
    } finally {
      for (const [name, fn] of listeners) window.removeEventListener(name, fn);
    }
  });

  it("reuses the existing refresh events for sessions, projects and the board", () => {
    expect(CHANNEL_WINDOW_EVENTS.sessions_changed).toBe("lens:sessions-refresh");
    expect(CHANNEL_WINDOW_EVENTS.projects_changed).toBe("lens:projects-refresh");
    expect(CHANNEL_WINDOW_EVENTS.action_items_changed).toBe("lens:action-items-refresh");
  });

  it("refreshes a mounted display window on a sessions-lane gap without losing exact-session routing", async () => {
    const handlers: Record<string, Handler> = {};
    const gaps: Record<string, (reason: string) => void> = {};
    subscribeLane.mockImplementation(async (lane: string, handler: Handler, options: { onGap: (reason: string) => void }) => {
      handlers[lane] = handler;
      gaps[lane] = options.onGap;
      return { channelId: lane, ack: { ok: true }, close: vi.fn() };
    });
    let revision = "r1";
    const getWindow = vi.fn(async (sessionId: string) => ({
      session_id: sessionId,
      shape_revision: revision,
      pact_head_id: `head-${revision}`,
      rows: [{ row_id: `row-${revision}`, row_kind: "message", order_key: "1", depth: 0, collapsed: 0 }],
      visible_start_order_key: "1",
      visible_end_order_key: "1",
      padded_start_order_key: "1",
      padded_end_order_key: "1",
      pact_viewport_selector: "",
      layout_measurements: {},
      total_rows: 1,
      has_before: false,
      has_after: false,
    }));
    const base = createTestRuntime();
    const runtime = createTestRuntime({
      display: { ...base.display, indexDisplayShape: vi.fn().mockResolvedValue({}), getWindow },
      events: { ...base.events, onDisplayShapeUpdated },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(LensRuntimeProvider, { runtime, children });
    const stop = subscribeCoreNoticeLanes();
    try {
      const { result, unmount } = renderHook(() => useDisplayWindow("s9", { hydrate: false }), { wrapper });
      await waitFor(() => expect(result.current.shapeRevision).toBe("r1"));

      revision = "r2";
      await act(async () => {
        handlers[SESSIONS_LANE]({ type: "display_shape.updated", seq: 1, payload: { session_id: "other", shape_revision: revision } });
        handlers[SESSIONS_LANE]({ type: "display_shape.updated", seq: 2, payload: { shape_revision: revision } });
      });
      expect(getWindow).toHaveBeenCalledTimes(1);
      expect(result.current.shapeRevision).toBe("r1");

      await act(async () => {
        handlers[SESSIONS_LANE]({ type: "display_shape.updated", seq: 3, payload: { session_id: "s9", shape_revision: revision } });
      });
      await waitFor(() => expect(result.current.shapeRevision).toBe("r2"));
      expect(getWindow).toHaveBeenCalledTimes(2);

      revision = "r3";
      await act(async () => { gaps[SETTINGS_LANE]("evicted"); });
      expect(getWindow).toHaveBeenCalledTimes(2);
      // The bridge emits { resync: true, reason }, with no session_id.
      await act(async () => { gaps[SESSIONS_LANE]("evicted"); });
      await waitFor(() => expect(result.current.shapeRevision).toBe("r3"));
      expect(result.current.rows.map((row) => row.rowId)).toEqual(["row-r3"]);
      expect(getWindow).toHaveBeenCalledTimes(3);
      expect(getWindow.mock.calls.map(([sessionId]) => sessionId)).toEqual(["s9", "s9", "s9"]);

      unmount();
      await act(async () => { gaps[SESSIONS_LANE]("evicted"); });
      expect(getWindow).toHaveBeenCalledTimes(3);
    } finally {
      stop();
    }
  });

  it("a host without the lane door (tests, previews) is a no-op", async () => {
    subscribeLane.mockRejectedValue(new Error("no backend"));
    const stop = subscribeCoreNoticeLanes();
    await flush();
    expect(() => stop()).not.toThrow();
  });

  it("maps lens.core/comments comment.added and gap onto LENS_COMMENT_THREADS_REFRESH_EVENT", async () => {
    const handlers: Record<string, Handler> = {};
    const gaps: Record<string, (reason: string) => void> = {};
    const close = vi.fn();
    subscribeLane.mockImplementation(async (lane: string, handler: Handler, options: { pluginId: string; onGap: (r: string) => void }) => {
      expect(options.pluginId).toBe("lens.core");
      handlers[lane] = handler;
      gaps[lane] = options.onGap;
      return { channelId: lane, ack: { ok: true }, close };
    });
    const seen: unknown[] = [];
    const onRefresh = (event: Event) => seen.push((event as CustomEvent).detail);
    window.addEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, onRefresh);
    const stop = subscribeCoreNoticeLanes();
    try {
      await flush();
      expect(handlers["lens.core/comments"]).toBeDefined();
      const payload = {
        threadId: "th-1",
        subjectKind: "file",
        subjectKey: "/tmp/doc.md",
        change: "appended",
        entryId: "e-2",
      };
      handlers["lens.core/comments"]({ type: "comment.added", seq: 1, payload });
      expect(seen).toEqual([payload]);

      seen.length = 0;
      gaps["lens.core/comments"]("evicted");
      expect(seen).toEqual([{ resync: true, reason: "evicted" }]);
    } finally {
      stop();
      window.removeEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, onRefresh);
    }
  });

  it("maps lens.core/needs_you events onto refresh and notify window events", async () => {
    const handlers: Record<string, Handler> = {};
    const gaps: Record<string, (reason: string) => void> = {};
    const close = vi.fn();
    subscribeLane.mockImplementation(async (lane: string, handler: Handler, options: { pluginId: string; onGap: (r: string) => void }) => {
      handlers[lane] = handler;
      gaps[lane] = options.onGap;
      return { channelId: lane, ack: { ok: true }, close };
    });
    const refreshes: unknown[] = [];
    const notifies: unknown[] = [];
    const onRefresh = (event: Event) => refreshes.push((event as CustomEvent).detail);
    const onNotify = (event: Event) => notifies.push((event as CustomEvent).detail);
    window.addEventListener(LENS_NEEDS_YOU_REFRESH_EVENT, onRefresh);
    window.addEventListener(LENS_NEEDS_YOU_NOTIFY_EVENT, onNotify);
    const stop = subscribeCoreNoticeLanes();
    try {
      await flush();
      expect(handlers[NEEDS_YOU_LANE]).toBeDefined();
      const createdPayload = { id: "ny_1", type: "action", reason: "Install Nexus 0.2.6" };
      const resolvedPayload = { id: "ny_1", type: "action", status: "resolved" };
      handlers[NEEDS_YOU_LANE]({ type: "needs_you.created", seq: 1, payload: createdPayload });
      handlers[NEEDS_YOU_LANE]({ type: "needs_you.resolved", seq: 2, payload: resolvedPayload });
      expect(refreshes).toEqual([createdPayload, resolvedPayload]);
      expect(notifies).toEqual([createdPayload]);

      refreshes.length = 0;
      notifies.length = 0;
      gaps[NEEDS_YOU_LANE]("evicted");
      expect(refreshes).toEqual([{ resync: true, reason: "evicted" }]);
      expect(notifies).toEqual([]);
    } finally {
      stop();
      window.removeEventListener(LENS_NEEDS_YOU_REFRESH_EVENT, onRefresh);
      window.removeEventListener(LENS_NEEDS_YOU_NOTIFY_EVENT, onNotify);
    }
  });

  it("routes needs_badge.changed to LENS_PROJECTS_NEEDS_BADGE_EVENT without triggering needs-you queue refetches", async () => {
    const handlers: Record<string, Handler> = {};
    const gaps: Record<string, (reason: string) => void> = {};
    const close = vi.fn();
    subscribeLane.mockImplementation(async (lane: string, handler: Handler, options: { pluginId: string; onGap: (r: string) => void }) => {
      handlers[lane] = handler;
      gaps[lane] = options.onGap;
      return { channelId: lane, ack: { ok: true }, close };
    });
    const refreshes: unknown[] = [];
    const notifies: unknown[] = [];
    const badges: unknown[] = [];
    const onRefresh = (event: Event) => refreshes.push((event as CustomEvent).detail);
    const onNotify = (event: Event) => notifies.push((event as CustomEvent).detail);
    const onBadge = (event: Event) => badges.push((event as CustomEvent).detail);
    window.addEventListener(LENS_NEEDS_YOU_REFRESH_EVENT, onRefresh);
    window.addEventListener(LENS_NEEDS_YOU_NOTIFY_EVENT, onNotify);
    window.addEventListener(LENS_PROJECTS_NEEDS_BADGE_EVENT, onBadge);
    const stop = subscribeCoreNoticeLanes();
    try {
      await flush();
      const badgePayload = { id: "projects", count: 4, decisions: 1, tickets: 3, revision: 7 };
      handlers[NEEDS_YOU_LANE]({ type: "needs_badge.changed", seq: 1, payload: badgePayload });
      expect(badges).toEqual([badgePayload]);
      expect(refreshes).toEqual([]);
      expect(notifies).toEqual([]);

      badges.length = 0;
      refreshes.length = 0;
      gaps[NEEDS_YOU_LANE]("reset");
      expect(badges).toEqual([{ resync: true, reason: "reset" }]);
      expect(refreshes).toEqual([{ resync: true, reason: "reset" }]);
    } finally {
      stop();
      window.removeEventListener(LENS_NEEDS_YOU_REFRESH_EVENT, onRefresh);
      window.removeEventListener(LENS_NEEDS_YOU_NOTIFY_EVENT, onNotify);
      window.removeEventListener(LENS_PROJECTS_NEEDS_BADGE_EVENT, onBadge);
    }
  });
});

describe("control requests that a window missed", () => {
  const request = (id: string) => ({ purpose: "task_wait", request_id: id, target_id: `task-${id}`, audience: "both",
    session_id: "s1", metadata: {}, allowed_actions: ["wait"], instructions: "" });
  const waiting = () => getControlRequestsSnapshot().filter((entry) => !entry.resolution).map((entry) => entry.requestId);
  let raise!: Handler;
  let gap!: (reason: string) => void;
  let stop!: () => void;
  let open: ReturnType<typeof request>[] = [];
  const reads = () => invokeBackend.mock.calls.filter(([command]) => command === "sessions.open_controls").length;

  // Answered cards leave after a while; no test may leave that to the next one.
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
  const flush = () => vi.advanceTimersByTimeAsync(0);

  async function start() {
    subscribeLane.mockImplementation(async (lane: string, handler: Handler, options: { onGap: (reason: string) => void }) => {
      if (lane === CONTROLS_LANE) { raise = handler; gap = options.onGap; }
      return { channelId: lane, ack: { ok: true }, close: vi.fn() };
    });
    invokeBackend.mockReset();
    invokeBackend.mockImplementation(async () => ({ requests: open }));
    stop = subscribeCoreNoticeLanes();
    await flush();
  }
  afterEach(async () => {
    stop();
    await rereadControlRequests(async () => []);
    await vi.advanceTimersByTimeAsync(7_000);
    vi.useRealTimers();
    subscribeLane.mockReset();
    invokeBackend.mockReset();
    open = [];
  });

  it("appear after a gap, and an answered one goes away, with one read each time", async () => {
    await start();
    expect(reads()).toBe(1);
    raise({ type: "control.request", seq: 1, payload: request("a") });
    expect(waiting()).toEqual(["a"]);
    // "b" was raised and "a" answered while nothing arrived here.
    open = [request("b")];
    expect(waiting()).toEqual(["a"]);
    gap("evicted");
    await flush();
    expect(waiting()).toEqual(["b"]);
    expect(reads()).toBe(2);
    await vi.advanceTimersByTimeAsync(60);
    expect(reads()).toBe(2);
  });

  it("are read when a window opens", async () => {
    open = [request("early")];
    await start();
    expect(waiting()).toEqual(["early"]);
  });

  it("keep what happens during the read, and a gap meanwhile reads once more", async () => {
    await start();
    raise({ type: "control.request", seq: 1, payload: request("a") });
    const answers: ((value: unknown) => void)[] = [];
    invokeBackend.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    gap("evicted");
    raise({ type: "control.request", seq: 2, payload: request("new") });
    raise({ type: "control.resolved", seq: 3, payload: { request_id: "late", action: "wait" } });
    gap("evicted");
    gap("evicted");
    answers[0]!({ requests: [request("a"), request("late")] });
    await flush();
    expect(waiting()).toEqual(["a", "new"]);
    expect(answers).toHaveLength(2);
    answers[1]!({ requests: [request("a"), request("new")] });
    await flush();
    expect(waiting()).toEqual(["a", "new"]);
    expect(answers).toHaveLength(2);
  });

  /** Holds every read until its answer is given. */
  function holdReads() {
    const answers: { resolve(value: unknown): void; reject(error: Error): void }[] = [];
    invokeBackend.mockImplementation(() => new Promise((resolve, reject) => answers.push({ resolve, reject })));
    return answers;
  }

  it("never lose a newer request to the older answer of a read", async () => {
    await start();
    raise({ type: "control.request", seq: 1, payload: request("a") });
    const answers = holdReads();
    gap("evicted");
    // Raised again for the same task, with a new id.
    raise({ type: "control.request", seq: 2, payload: { ...request("b"), target_id: "task-a" } });
    expect(waiting()).toEqual(["b"]);
    answers[0]!.resolve({ requests: [request("a")] });
    await flush();
    expect(waiting()).toEqual(["b"]);
  });

  it("stand side by side when two sessions ask about the same target", async () => {
    await start();
    raise({ type: "control.request", seq: 1, payload: { ...request("a"), target_id: "task" } });
    raise({ type: "control.request", seq: 2, payload: { ...request("b"), target_id: "task", session_id: "s2" } });
    expect(waiting()).toEqual(["a", "b"]);
  });

  it("do not come back when the person answered here during the read", async () => {
    await start();
    raise({ type: "control.request", seq: 1, payload: request("a") });
    const answers = holdReads();
    gap("evicted");
    const [entry] = getControlRequestsSnapshot();
    await respondToControlRequest({ chat: { respondControl: async () => ({ ok: true, success: true }) } } as never, entry!, "wait");
    // No echo on the bus; the answered card has gone by itself.
    await vi.advanceTimersByTimeAsync(7_000);
    expect(getControlRequestsSnapshot()).toEqual([]);
    answers[0]!.resolve({ requests: [request("a")] });
    await flush();
    expect(getControlRequestsSnapshot()).toEqual([]);
  });

  it("are read once more when a gap came during a read that failed", async () => {
    await start();
    const answers = holdReads();
    gap("reset");
    gap("evicted");
    answers[0]!.reject(new Error("bridge is away"));
    await flush();
    expect(answers).toHaveLength(2);
    answers[1]!.resolve({ requests: [request("a")] });
    await flush();
    expect(waiting()).toEqual(["a"]);
    // A failure alone starts nothing.
    gap("reset");
    answers[2]!.reject(new Error("bridge is away"));
    await flush();
    expect(answers).toHaveLength(3);
    expect(waiting()).toEqual(["a"]);
  });

  it("stay as they are when the read fails, and the next gap reads again", async () => {
    await start();
    raise({ type: "control.request", seq: 1, payload: request("a") });
    invokeBackend.mockRejectedValueOnce(new Error("bridge is away"));
    gap("reset");
    await flush();
    expect(waiting()).toEqual(["a"]);
    gap("reset");
    await flush();
    expect(waiting()).toEqual([]);
  });
});
