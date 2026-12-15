// @vitest-environment jsdom
/**
 * T-1481: Verify new core push lanes (sessions, projects, comments, controls),
 * Action Board compact delta refresh (changesSince), and Nexus compact.settled push.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT, LENS_COMMENT_THREADS_REFRESH_EVENT, LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { getControlRequestsSnapshot } from "@/stores/controlRequests/controlRequests";

const subscribeLane = vi.fn();
vi.mock("./laneChannel", () => ({ subscribeLane: (...args: unknown[]) => subscribeLane(...args) }));

import {
  CHANNEL_WINDOW_EVENTS,
  COMMENTS_LANE,
  CONTROLS_LANE,
  PROJECTS_LANE,
  SESSIONS_LANE,
  subscribeCoreNoticeLanes,
} from "./coreLanes";
import { subscribeNexusLanes, isCompactPushLive } from "../../../plugins/lens.nexus/ui/nexusLanes";
import { compactLane } from "../../../plugins/lens.nexus/ui/composerCompact";
import type { NexusUi } from "../../../plugins/lens.nexus/ui/runtime";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
type Handler = (event: { type: string; payload: unknown; seq: number }) => void;

describe("event bus push lanes", () => {
  afterEach(() => {
    subscribeLane.mockReset();
  });

  it("routes sessions, projects, comments, and controls push lanes without agui", async () => {
    const handlers: Record<string, Handler> = {};
    subscribeLane.mockImplementation(async (lane: string, handler: Handler) => {
      handlers[lane] = handler;
      return { channelId: lane, ack: { ok: true }, close: vi.fn() };
    });

    const seen: Array<[string, unknown]> = [];
    const watch = [
      CHANNEL_WINDOW_EVENTS.sessions_changed,
      LENS_PROJECTS_REFRESH_EVENT,
      LENS_COMMENT_THREADS_REFRESH_EVENT,
    ];
    const listeners = watch.map((name) => {
      const fn = (ev: Event) => seen.push([name, (ev as CustomEvent).detail]);
      window.addEventListener(name, fn);
      return [name, fn] as const;
    });

    try {
      const stop = subscribeCoreNoticeLanes();
      await flush();

      handlers[SESSIONS_LANE]({ type: "session.changed", seq: 1, payload: { session_id: "s1", loaded: true } });
      handlers[SESSIONS_LANE]({ type: "session.file_restored", seq: 2, payload: { session_id: "s1", path: "/a" } });
      handlers[PROJECTS_LANE]({ type: "project.changed", seq: 1, payload: { key: "p1", id: "p1" } });
      handlers[PROJECTS_LANE]({ type: "doc.changed", seq: 2, payload: { key: "p1/docs/x", id: "p1" } });
      handlers[PROJECTS_LANE]({ type: "plan_comment.changed", seq: 3, payload: { key: "p1/plans/y", id: "p1" } });
      handlers[COMMENTS_LANE]({ type: "thread.changed", seq: 1, payload: { threadId: "th1", subjectKind: "file" } });
      handlers[COMMENTS_LANE]({ type: "review.changed", seq: 2, payload: { threadId: "/a", action: "edited" } });

      expect(seen).toEqual([
        [CHANNEL_WINDOW_EVENTS.sessions_changed, { session_id: "s1", loaded: true }],
        [CHANNEL_WINDOW_EVENTS.sessions_changed, { session_id: "s1", path: "/a" }],
        [LENS_PROJECTS_REFRESH_EVENT, { key: "p1", id: "p1" }],
        [LENS_PROJECTS_REFRESH_EVENT, { key: "p1/docs/x", id: "p1" }],
        [LENS_PROJECTS_REFRESH_EVENT, { key: "p1/plans/y", id: "p1" }],
        [LENS_COMMENT_THREADS_REFRESH_EVENT, { threadId: "th1", subjectKind: "file" }],
        [LENS_COMMENT_THREADS_REFRESH_EVENT, { threadId: "/a", action: "edited" }],
      ]);

      // Controls lane feeds controlRequests store directly.
      handlers[CONTROLS_LANE]({
        type: "control.request",
        seq: 1,
        payload: {
          requestId: "req-42",
          request_id: "req-42",
          purpose: "approval",
          target_id: "t-1",
          instructions: "Approve?",
          allowed_actions: ["approve", "deny"],
        },
      });
      expect(getControlRequestsSnapshot().some((c) => c.requestId === "req-42" && c.resolution === null)).toBe(true);

      handlers[CONTROLS_LANE]({
        type: "control.resolved",
        seq: 2,
        payload: {
          requestId: "req-42",
          request_id: "req-42",
          action: "approve",
          success: true,
        },
      });
      expect(getControlRequestsSnapshot().some((c) => c.requestId === "req-42" && c.resolution?.action === "approve")).toBe(true);

      stop();
    } finally {
      for (const [name, fn] of listeners) window.removeEventListener(name, fn);
    }
  });

  it("settles pending /compact immediately via lens.nexus/agents compact.settled push with zero compact_status polls", async () => {
    let agentsHandler: Handler | null = null;
    const fakeLanes = {
      subscribe: vi.fn(async (lane: string, handler: Handler) => {
        if (lane === "lens.nexus/agents") agentsHandler = handler;
        return { channelId: lane, ack: { ok: true }, close: vi.fn() };
      }),
    };
    const onFleet = vi.fn();
    const stop = subscribeNexusLanes(fakeLanes as never, {
      onFleet,
      onTranscript: vi.fn(),
      onGap: vi.fn(),
    });
    await flush();
    expect(isCompactPushLive()).toBe(true);

    const invoke = vi.fn(async (verb: string) => {
      if (verb === "compact") {
        return { ok: true, status: "pending", clientCommandId: "cc_push_1", timeoutMs: 30_000 };
      }
      throw new Error(`Unexpected poll call: ${verb}`);
    });
    const member = { name: "vector", agentId: "a_vector", sessionId: "s_vector", node: null };
    const ui = {
      store: {
        getSnapshot: () => ({
          sourceEpoch: 1,
          rosterEpoch: 1,
          gatewayOffline: false,
          status: { connected: true, gatewayUrl: "http://127.0.0.1:4200", sourceGeneration: "g1" },
          members: [member],
        }),
        subscribe: () => () => {},
      },
      ctx: { backend: { invoke } },
    } as unknown as NexusUi;

    const settling = compactLane(ui, "vector", member, "http://127.0.0.1:4200");
    await flush();

    // Push compact.settled on lens.nexus/agents; compact_status is never called!
    agentsHandler!({
      type: "compact.settled",
      seq: 1,
      payload: { clientCommandId: "cc_push_1", ok: true, status: "done", state: "done" },
    });

    await expect(settling).resolves.toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0][0]).toBe("compact");
    expect(onFleet).not.toHaveBeenCalled();

    stop();
    expect(isCompactPushLive()).toBe(false);
  });

  it("keeps LENS_ACTION_ITEMS_REFRESH_EVENT available for board delta consumers", () => {
    expect(LENS_ACTION_ITEMS_REFRESH_EVENT).toBe("lens:action-items-refresh");
  });
});
