/**
 * T-1170 B1: the Nexus plugin's renderer reads its own lanes on the Lens bus
 * (lens.nexus/agents, /messages, /link, /transcripts) instead of the old
 * `nexus:fleet` channel and the session-stream `transcript_updated` op.
 */
import type { PluginLanes } from "@/plugin/runtime/pluginLanes";

export const NEXUS_FLEET_LANES = ["lens.nexus/agents", "lens.nexus/messages", "lens.nexus/link"] as const;
export const NEXUS_TRANSCRIPTS_LANE = "lens.nexus/transcripts";

export interface NexusLaneHandlers {
  /** The same event object the old `fleet` stream carried. */
  onFleet(event: unknown): void;
  /** A session-stream mutation with op `transcript_updated`. */
  onTranscript(mutation: unknown): void;
  /** The bus no longer holds what this view missed: re-read from Nexus. */
  onGap(lane: string, reason: string): void;
  onError?(lane: string, error: unknown): void;
}

export function subscribeNexusLanes(lanes: PluginLanes, handlers: NexusLaneHandlers): () => void {
  let closed = false;
  const subscriptions: { close(): void }[] = [];
  const attach = (lane: string, deliver: (payload: unknown) => void) => {
    lanes
      .subscribe(
        lane,
        (event) => {
          // T-1170 B2: the 64-watch capacity value lives on the link lane for the
          // debug view; it is not a fleet event.
          if (event.type === "hook-watch.capacity") return;
          deliver(event.payload);
        },
        { onGap: (reason) => handlers.onGap(lane, reason) },
      )
      .then((subscription) => {
        if (closed) subscription.close();
        else subscriptions.push(subscription);
        if (!subscription.ack?.ok) handlers.onError?.(lane, new Error(subscription.ack?.detail ?? `lane ${lane} refused`));
      })
      .catch((error: unknown) => handlers.onError?.(lane, error));
  };
  for (const lane of NEXUS_FLEET_LANES) attach(lane, handlers.onFleet);
  attach(NEXUS_TRANSCRIPTS_LANE, handlers.onTranscript);
  return () => {
    closed = true;
    for (const subscription of subscriptions.splice(0)) subscription.close();
  };
}

/** nel B1 N2: a transcripts gap re-reads the observed sessions' transcripts;
 * a gap on any other Nexus lane refreshes the fleet from the Gateway. A link
 * gap may also have dropped a peer-links change (T-1170 audit B7). */
export function routeNexusLaneGap(
  lane: string,
  actions: { refreshFleet(): void; resyncTranscripts(): void; peerLinksChanged?(): void },
): void {
  if (lane === NEXUS_TRANSCRIPTS_LANE) actions.resyncTranscripts();
  else actions.refreshFleet();
  if (lane === "lens.nexus/link") actions.peerLinksChanged?.();
}

/** T-1170 audit B7: the Gateway's roster change stream (members/events).
 * Roster or runtime changes re-read the fleet; peer-link changes tell the
 * peer-links view. Returns false for any other event. */
export function routeRosterChanged(
  event: unknown,
  actions: { refreshFleet(): void; peerLinksChanged(): void; refreshPermissions?(): void },
): boolean {
  const payload = event as { kind?: unknown; keys?: unknown } | null;
  if (!payload || payload.kind !== "roster_changed") return false;
  const keys = Array.isArray(payload.keys) ? payload.keys : [];
  if (keys.includes("fleet-roster") || keys.includes("runtimes")) actions.refreshFleet();
  if (keys.includes("peer-links")) actions.peerLinksChanged();
  if (keys.includes("permissions")) actions.refreshPermissions?.();
  return true;
}
