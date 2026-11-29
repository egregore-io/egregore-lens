/**
 * Kernel-side implementation of the capability-gated `ctx.events` surface.
 *
 * The KERNEL owns the runtime event subscription — plugins call
 * `ctx.events.on(stream, ...)` and never import raw event transports or
 * `@tauri-apps/api/event`, keeping the sandbox boundary intact (indigo, minimal
 * Option A). `events:terminal` and `events:fleet` are wired; the rest of the
 * P1-8 stream matrix (session/turn/nav) is deferred, and requesting an unwired
 * stream fails loud.
 */

import { getLensRuntime, type LensEventsRuntime } from "@/runtime";
import type { EventStreamName, PluginEvents, Unsubscribe } from "../events";

type PluginEventListener = LensEventsRuntime["listen"];

const defaultListen: PluginEventListener = <T>(
  eventName: string,
  handler: (payload: T) => void,
) => {
  let events: LensEventsRuntime;
  try {
    events = getLensRuntime().events;
  } catch {
    return Promise.resolve(() => {});
  }
  return events.listen<T>(eventName, handler);
};

/** Backend emits terminal frames here (see lens_nexus/backend.py TERMINAL_EVENT). */
const TERMINAL_EVENT = "nexus:terminal";

/** Backend emits reserved sys.* developer events (agent lifecycle / fleet
 * status) here (see lens_nexus/backend.py FLEET_EVENT). */
const FLEET_EVENT = "nexus:fleet";

/** Backend emits one `{session}` payload per PACT recorder commit here (see
 * lens_nexus/backend.py PACT_EVENT) — the artifact-feed refetch signal. */
const PACT_EVENT = "nexus:pact";

/** Backend emits bounded, target-scoped Nexus conversation mutations here. */
const SESSION_STREAM_EVENT = "nexus:session-stream";

/** stream name -> the native event the backend emits it on. Only wired streams. */
const STREAM_EVENT: Partial<Record<EventStreamName, string>> = {
  terminal: TERMINAL_EVENT,
  fleet: FLEET_EVENT,
  pact: PACT_EVENT,
  "session-stream": SESSION_STREAM_EVENT,
  "hook-requests": "nexus:hook-requests",
  "runtime-snapshot": "lens:runtime-snapshot",
};

/** stream name -> the capability that must be declared to subscribe it. */
const STREAM_CAPABILITY: Partial<Record<EventStreamName, string>> = {
  terminal: "events:terminal",
  fleet: "events:fleet",
  pact: "events:pact",
  "session-stream": "events:session-stream",
  "hook-requests": "events:hook-requests",
  "runtime-snapshot": "events:runtime-snapshot",
};

/**
 * Build the plugin `ctx.events` surface, or `undefined` when no wired event
 * capability is declared (so `ctx.events` is absent, per the capability gate).
 */
export function createPluginEvents(
  capabilities: readonly string[],
  listen: PluginEventListener = defaultListen,
): PluginEvents | undefined {
  const wired = (Object.keys(STREAM_CAPABILITY) as EventStreamName[]).filter(
    (stream) => capabilities.includes(STREAM_CAPABILITY[stream]!),
  );
  if (wired.length === 0) return undefined;
  return {
    on(stream: EventStreamName, handler: (event: unknown) => void): Unsubscribe {
      const eventName = STREAM_EVENT[stream];
      const capability = STREAM_CAPABILITY[stream];
      if (!eventName || !capability || !capabilities.includes(capability)) {
        throw new Error(
          `[plugin-events] event stream "${stream}" is not available` +
            ` (declare the events:${stream} capability; only wired streams are supported).`,
        );
      }
      let unlisten: Unsubscribe = () => {};
      let cancelled = false;
      const ready = listen<unknown>(eventName, (payload) => {
        if (!cancelled) handler(payload);
      }).then((stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      });
      // Preserve old fire-and-forget consumers while exposing registration failure to new ones.
      void ready.catch(() => {});
      const cancel: Unsubscribe = () => {
        cancelled = true;
        unlisten();
      };
      cancel.ready = ready;
      return cancel;
    },
  };
}
