/**
 * `ctx.lanes`: a plugin's renderer door to the Lens event bus (T-1170).
 *
 * A plugin subscribes only to its own lanes and to lanes it lists in
 * `laneUses` (a declared dependency, Owner 2026-12-09). The backend checks the
 * same rule; this gate makes the mistake visible at the call site.
 */
import {
  subscribeLane,
  type LaneEnvelope,
  type LaneSubscription,
} from "@/runtime/lanes/laneChannel";

export interface PluginLaneSubscribeOptions {
  readonly foreground?: boolean;
  readonly afterSeq?: number;
  readonly epoch?: string | null;
  readonly onGap?: (reason: string) => void;
  readonly signal?: AbortSignal;
}

export interface PluginLanes {
  subscribe(
    lane: string,
    onEvent: (event: LaneEnvelope) => void,
    options?: PluginLaneSubscribeOptions,
  ): Promise<LaneSubscription>;
}

type SubscribeLane = typeof subscribeLane;

export function createPluginLanes(
  manifest: { readonly id: string; readonly lanes?: readonly { name: string }[]; readonly laneUses?: readonly { lane: string }[] },
  subscribe: SubscribeLane = subscribeLane,
): PluginLanes | undefined {
  const own = new Set((manifest.lanes ?? []).map((lane) => `${manifest.id}/${lane.name}`));
  const uses = new Set((manifest.laneUses ?? []).map((use) => use.lane));
  if (own.size === 0 && uses.size === 0) return undefined;
  return {
    subscribe(lane, onEvent, options = {}) {
      if (!own.has(lane) && !uses.has(lane)) {
        return Promise.reject(
          new Error(`[plugin-gate] ${manifest.id}: lanes.subscribe("${lane}") is not listed in laneUses. Add { "lane": "${lane}" } to laneUses in lens-plugin.json`),
        );
      }
      return subscribe(lane, onEvent, { ...options, pluginId: manifest.id });
    },
  };
}
