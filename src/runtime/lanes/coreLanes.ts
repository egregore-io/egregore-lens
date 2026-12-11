/**
 * T-1170 audit D4: Lens core's change notices, `lens.core/settings` and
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
  LENS_PROJECTS_REFRESH_EVENT,
} from "@/lib/protocol";
import type { LensChannel } from "../implementations/tauriDomains";
import { subscribeLane } from "./laneChannel";

export const SETTINGS_LANE = "lens.core/settings";
export const SESSIONS_LANE = "lens.core/sessions";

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

const CHANNEL_BY_TYPE: Record<string, Record<string, LensChannel>> = {
  [SETTINGS_LANE]: {
    "profile.changed": "profiles_changed",
    "agent.changed": "agents_changed",
    "scaffold_profile.changed": "scaffold_profiles_changed",
    "scaffold_configs.changed": "scaffold_configs_changed",
    "instructions.changed": "instructions_changed",
    "agent_settings.changed": "agent_settings_changed",
  },
  [SESSIONS_LANE]: {
    "display_shape.updated": "display_shape_updated",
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

function dispatch(channel: LensChannel, detail: unknown): void {
  window.dispatchEvent(new CustomEvent(CHANNEL_WINDOW_EVENTS[channel], { detail }));
}

function subscribeOne(lane: string): () => void {
  const byType = CHANNEL_BY_TYPE[lane];
  let stopped = false;
  let subscription: { close(): void } | undefined;
  void subscribeLane(
    lane,
    (event) => {
      const channel = byType[event.type];
      if (channel) dispatch(channel, event.payload);
    },
    {
      pluginId: "lens.core",
      onGap: (reason) => {
        for (const channel of new Set(Object.values(byType))) dispatch(channel, { resync: true, reason });
      },
    },
  )
    .then((opened) => {
      if (stopped) opened.close();
      else subscription = opened;
    })
    .catch(() => {
      /* a host without the bus (tests, previews): pages still read on open */
    });
  return () => {
    stopped = true;
    subscription?.close();
    subscription = undefined;
  };
}

/** Subscribe as Lens core (kernel views may read any lane). Returns a stop. */
export function subscribeCoreNoticeLanes(): () => void {
  const stops = [subscribeOne(SETTINGS_LANE), subscribeOne(SESSIONS_LANE)];
  return () => {
    for (const stop of stops) stop();
  };
}
