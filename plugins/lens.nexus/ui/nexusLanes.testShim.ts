/**
 * Test-only: a `ctx.lanes` for harnesses that drive the Nexus runtime with a
 * fake `ctx.events`. The agents lane is fed by the harness's "fleet" emitter, so
 * existing tests exercise the same fleet handling through the T-1170 lanes
 * door. Real lane routing is covered by nexusLanes.test.ts and the backend's
 * test_bus_lanes.py.
 */
import type { PluginLanes } from "@/plugin/runtime/pluginLanes";

type FakeEvents = { on: (stream: string, handler: (event: unknown) => void) => unknown };

export function fleetLanesFrom(events: FakeEvents): PluginLanes {
  return {
    subscribe(lane, onEvent) {
      let unsubscribe: unknown;
      if (lane === "lens.nexus/agents") {
        unsubscribe = events.on("fleet", (event) => onEvent({ payload: event } as never));
      }
      return Promise.resolve({
        channelId: lane,
        ack: { ok: true, lane, kind: "now", headSeq: 0, resync: false },
        close: () => {
          if (typeof unsubscribe === "function") (unsubscribe as () => void)();
        },
      });
    },
  };
}
