/**
 * audit D4: Lens core's change notices, `lens.core/settings` and
 * `lens.core/sessions`, into the window. Same pattern as the board lane: one
 * subscription per window turns each notice into a window event, and
 * `subscribe(channel)` / `useSubscribe(channel)` listen to that event. Pages
 * re-read; the files and tables stay the truth.
 *
 * Before this, those listeners waited on raw native channels that nothing had
 * emitted since change notices moved onto the agui channel, so the agents,
 * profile, marketplace and display-shape views never refreshed.
 *
 * A gap (the bus no longer holds what this window missed) refreshes every
 * channel the lane feeds.
 */
import {
  LENS_ACTION_ITEMS_REFRESH_EVENT,
  LENS_COMMENT_THREADS_REFRESH_EVENT,
  LENS_NEEDS_YOU_NOTIFY_EVENT,
  LENS_NEEDS_YOU_REFRESH_EVENT,
  LENS_PROJECTS_NEEDS_BADGE_EVENT,
  LENS_PROJECTS_REFRESH_EVENT,
} from "@/lib/protocol";
import {
  ingestControlRequest,
  ingestControlResolved,
  rereadControlRequests,
} from "@/stores/controlRequests/controlRequests";
import type { LensChannel } from "../implementations/tauriDomains";
import { subscribeLane } from "./laneChannel";
import { invokeBackend } from "../transports/nativeBackend";
import { reportRendererFailure } from "@/lib/rendererLog";

export const SETTINGS_LANE = "lens.core/settings";
export const SESSIONS_LANE = "lens.core/sessions";
export const PROJECTS_LANE = "lens.core/projects";
export const COMMENTS_LANE = "lens.core/comments";
export const CONTROLS_LANE = "lens.core/controls";
export const NEEDS_YOU_LANE = "lens.core/needs-you";

/** The window event each `subscribe(channel)` listens to. Sessions, projects
 * and the board reuse their existing refresh events. */
export const CHANNEL_WINDOW_EVENTS: Record<LensChannel, string> = {
  sessions_changed: "lens:sessions-refresh",
  projects_changed: LENS_PROJECTS_REFRESH_EVENT,
  action_items_changed: LENS_ACTION_ITEMS_REFRESH_EVENT,
  profiles_changed: "lens:profiles-changed",
  agents_changed: "lens:agents-changed",
  scaffold_profiles_changed: "lens:scaffold-profiles-changed",
  scaffold_configs_changed: "lens:scaffold-configs-changed",
  instructions_changed: "lens:instructions-changed",
  agent_settings_changed: "lens:agent-settings-changed",
  display_shape_updated: "lens:display-shape-updated",
};

const EVENT_BY_TYPE: Record<string, Record<string, string>> = {
  [SETTINGS_LANE]: {
    "profile.changed": CHANNEL_WINDOW_EVENTS.profiles_changed,
    "agent.changed": CHANNEL_WINDOW_EVENTS.agents_changed,
    "scaffold_profile.changed": CHANNEL_WINDOW_EVENTS.scaffold_profiles_changed,
    "scaffold_configs.changed": CHANNEL_WINDOW_EVENTS.scaffold_configs_changed,
    "instructions.changed": CHANNEL_WINDOW_EVENTS.instructions_changed,
    "agent_settings.changed": CHANNEL_WINDOW_EVENTS.agent_settings_changed,
    "setting.changed": "lens:settings-changed",
  },
  [SESSIONS_LANE]: {
    "display_shape.updated": CHANNEL_WINDOW_EVENTS.display_shape_updated,
    "session.changed": CHANNEL_WINDOW_EVENTS.sessions_changed,
    "session.file_restored": CHANNEL_WINDOW_EVENTS.sessions_changed,
  },
  [PROJECTS_LANE]: {
    "project.changed": LENS_PROJECTS_REFRESH_EVENT,
    "doc.changed": LENS_PROJECTS_REFRESH_EVENT,
    "plan_comment.changed": LENS_PROJECTS_REFRESH_EVENT,
  },
  [COMMENTS_LANE]: {
    "comment.added": LENS_COMMENT_THREADS_REFRESH_EVENT,
    "thread.changed": LENS_COMMENT_THREADS_REFRESH_EVENT,
    "review.changed": LENS_COMMENT_THREADS_REFRESH_EVENT,
  },
};

/** Listen to one window event; returns the unlisten. A host without a window
 * (tests, workers) gets a no-op. */
export function listenWindowEvent<T>(name: string, handler: (payload: T) => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {};
  const listener = (event: Event) => handler((event as CustomEvent<T>).detail);
  window.addEventListener(name, listener);
  return () => window.removeEventListener(name, listener);
}

function dispatchWindowEvent(name: string, detail: unknown): void {
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

function subscribeOne(lane: string): () => void {
  const byType = EVENT_BY_TYPE[lane];
  let stopped = false;
  let subscription: { close(): void } | undefined;
  void subscribeLane(
    lane,
    (event) => {
      const eventName = byType[event.type];
      if (eventName) dispatchWindowEvent(eventName, event.payload);
    },
    {
      pluginId: "lens.core",
      onGap: (reason) => {
        for (const eventName of new Set(Object.values(byType))) {
          dispatchWindowEvent(eventName, { resync: true, reason });
        }
      },
    },
  )
    .then((opened) => {
      if (stopped) opened.close();
      else subscription = opened;
    })
    .catch((error: unknown) => {
      /* a host without the bus (tests, previews): pages still read on open */
      reportRendererFailure(
        "runtime.lane.subscribe_failed",
        "lens.runtime.lanes",
        `core notice lane subscription failed (${lane})`,
        { level: "error", error, details: { lane } },
      );
    });
  return () => {
    stopped = true;
    subscription?.close();
    subscription = undefined;
  };
}

/** A request says itself only once. What this window missed is read from the agents that wait. */
async function readOpenControls(): Promise<void> {
  try {
    await rereadControlRequests(async () => {
      const { requests } = await invokeBackend<{ requests: Record<string, unknown>[] }>("sessions.open_controls", {});
      return requests;
    });
  } catch (error) {
    reportRendererFailure(
      "runtime.lane.resync_failed",
      "lens.runtime.lanes",
      `open control requests could not be read (${CONTROLS_LANE})`,
      { level: "error", error, details: { lane: CONTROLS_LANE } },
    );
  }
}

function subscribeControlsLane(): () => void {
  let stopped = false;
  let subscription: { close(): void } | undefined;
  void subscribeLane(
    CONTROLS_LANE,
    (event) => {
      const payload =
        event.payload && typeof event.payload === "object"
          ? (event.payload as Record<string, unknown>)
          : null;
      if (!payload) return;
      if (event.type === "control.request") {
        ingestControlRequest(payload);
      } else if (event.type === "control.resolved") {
        ingestControlResolved(payload);
      }
    },
    {
      pluginId: "lens.core",
      onGap: () => {
        if (!stopped) void readOpenControls();
      },
    },
  )
    .then((opened) => {
      if (stopped) {
        opened.close();
        return;
      }
      subscription = opened;
      // A window that was reloaded has missed every request raised before it.
      if (opened.ack.ok) void readOpenControls();
    })
    .catch((error: unknown) => {
      /* a host without the bus (tests, previews) */
      reportRendererFailure(
        "runtime.lane.subscribe_failed",
        "lens.runtime.lanes",
        `controls lane subscription failed (${CONTROLS_LANE})`,
        { level: "error", error, details: { lane: CONTROLS_LANE } },
      );
    });
  return () => {
    stopped = true;
    subscription?.close();
    subscription = undefined;
  };
}

function subscribeNeedsYouLane(): () => void {
  let stopped = false;
  let subscription: { close(): void } | undefined;
  void subscribeLane(
    NEEDS_YOU_LANE,
    (event) => {
      if (event.type === "needs_badge.changed") {
        dispatchWindowEvent(LENS_PROJECTS_NEEDS_BADGE_EVENT, event.payload);
        return;
      }
      dispatchWindowEvent(LENS_NEEDS_YOU_REFRESH_EVENT, event.payload);
      if (event.type === "needs_you.created") {
        dispatchWindowEvent(LENS_NEEDS_YOU_NOTIFY_EVENT, event.payload);
      }
    },
    {
      pluginId: "lens.core",
      onGap: (reason) => {
        dispatchWindowEvent(LENS_NEEDS_YOU_REFRESH_EVENT, { resync: true, reason });
        dispatchWindowEvent(LENS_PROJECTS_NEEDS_BADGE_EVENT, { resync: true, reason });
      },
    },
  )
    .then((opened) => {
      if (stopped) opened.close();
      else subscription = opened;
    })
    .catch((error: unknown) => {
      reportRendererFailure(
        "runtime.lane.subscribe_failed",
        "lens.runtime.lanes",
        `needs-you lane subscription failed (${NEEDS_YOU_LANE})`,
        { level: "error", error, details: { lane: NEEDS_YOU_LANE } },
      );
    });
  return () => {
    stopped = true;
    subscription?.close();
    subscription = undefined;
  };
}

/** Subscribe as Lens core (kernel views may read any lane). Returns a stop. */
export function subscribeCoreNoticeLanes(): () => void {
  const stops = [
    subscribeOne(SETTINGS_LANE),
    subscribeOne(SESSIONS_LANE),
    subscribeOne(PROJECTS_LANE),
    subscribeOne(COMMENTS_LANE),
    subscribeControlsLane(),
    subscribeNeedsYouLane(),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
