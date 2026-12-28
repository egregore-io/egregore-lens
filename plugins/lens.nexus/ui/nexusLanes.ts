/**
 * B1: the Nexus plugin's renderer reads its own lanes on the Lens bus
 * (lens.nexus/agents, /messages, /link, /transcripts) instead of the old
 * `nexus:fleet` channel and the session-stream `transcript_updated` op.
 */
import type { PluginLanes } from "@/plugin/runtime/pluginLanes";

export const NEXUS_FLEET_LANES = ["lens.nexus/agents", "lens.nexus/messages", "lens.nexus/link"] as const;
export const NEXUS_TRANSCRIPTS_LANE = "lens.nexus/transcripts";

export interface CompactSettledEvent {
  clientCommandId: string;
  ok?: boolean;
  status: "done" | "refused" | "uncertain";
  state?: string;
  sessionId?: string;
  agentId?: string;
  error?: string;
}

const COMPACT_SETTLED_CACHE_MAX = 64;
const compactSettledListeners = new Map<string, Set<(event: CompactSettledEvent) => void>>();
const compactSettledRecent = new Map<string, CompactSettledEvent>();
let activeAgentsLaneSubscriptions = 0;

/** True when the renderer has an active acked subscription to `lens.nexus/agents`
 * so compact settlement arrives by push instead of 250 ms polling. */
export function isCompactPushLive(): boolean {
  return activeAgentsLaneSubscriptions > 0;
}

export function emitCompactSettled(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const rec = payload as Record<string, unknown>;
  const cid = typeof rec.clientCommandId === "string" ? rec.clientCommandId.trim() : "";
  const status = rec.status;
  if (!cid || (status !== "done" && status !== "refused" && status !== "uncertain")) {
    return false;
  }
  const event: CompactSettledEvent = {
    clientCommandId: cid,
    ok: rec.ok === true,
    status,
    ...(typeof rec.state === "string" ? { state: rec.state } : {}),
    ...(typeof rec.sessionId === "string" ? { sessionId: rec.sessionId } : {}),
    ...(typeof rec.agentId === "string" ? { agentId: rec.agentId } : {}),
    ...(typeof rec.error === "string" ? { error: rec.error } : {}),
  };
  compactSettledRecent.delete(cid);
  compactSettledRecent.set(cid, event);
  while (compactSettledRecent.size > COMPACT_SETTLED_CACHE_MAX) {
    const oldest = compactSettledRecent.keys().next().value;
    if (oldest !== undefined) compactSettledRecent.delete(oldest);
    else break;
  }
  const listeners = compactSettledListeners.get(cid);
  if (listeners) {
    for (const listener of [...listeners]) listener(event);
  }
  return true;
}

export function onCompactSettled(
  clientCommandId: string,
  listener: (event: CompactSettledEvent) => void,
): () => void {
  const cached = compactSettledRecent.get(clientCommandId);
  if (cached) {
    queueMicrotask(() => listener(cached));
    return () => {};
  }
  let set = compactSettledListeners.get(clientCommandId);
  if (!set) {
    set = new Set();
    compactSettledListeners.set(clientCommandId, set);
  }
  set.add(listener);
  return () => {
    const current = compactSettledListeners.get(clientCommandId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) compactSettledListeners.delete(clientCommandId);
  };
}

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
  let countedAgentsLane = false;
  const subscriptions: { close(): void }[] = [];
  const attach = (lane: string, deliver: (payload: unknown) => void) => {
    lanes
      .subscribe(
        lane,
        (event) => {
          // B2: the 64-watch capacity value lives on the link lane for the
          // debug view; it is not a fleet event.
          if (event.type === "hook-watch.capacity") return;
          if (lane === "lens.nexus/agents" && event.type === "compact.settled") {
            emitCompactSettled(event.payload);
            return;
          }
          deliver(event.payload);
        },
        {
          // All mounted chat sessions share this live channel.
          foreground: lane === NEXUS_TRANSCRIPTS_LANE,
          onGap: (reason) => handlers.onGap(lane, reason),
        },
      )
      .then((subscription) => {
        if (closed) {
          subscription.close();
          return;
        }
        subscriptions.push(subscription);
        if (lane === "lens.nexus/agents" && subscription.ack?.ok) {
          countedAgentsLane = true;
          activeAgentsLaneSubscriptions += 1;
        }
        if (!subscription.ack?.ok) handlers.onError?.(lane, new Error(subscription.ack?.detail ?? `lane ${lane} refused`));
      })
      .catch((error: unknown) => handlers.onError?.(lane, error));
  };
  for (const lane of NEXUS_FLEET_LANES) attach(lane, handlers.onFleet);
  attach(NEXUS_TRANSCRIPTS_LANE, handlers.onTranscript);
  return () => {
    closed = true;
    if (countedAgentsLane) {
      countedAgentsLane = false;
      activeAgentsLaneSubscriptions = Math.max(0, activeAgentsLaneSubscriptions - 1);
    }
    for (const subscription of subscriptions.splice(0)) subscription.close();
  };
}

/** nel B1 N2: a transcripts gap re-reads the observed sessions' transcripts;
 * a gap on any other Nexus lane refreshes the fleet from the Gateway. A link
 * gap may also have dropped a peer-links change (audit B7). */
export function routeNexusLaneGap(
  lane: string,
  actions: { refreshFleet(): void; resyncTranscripts(): void; peerLinksChanged?(): void; devicesChanged?(): void },
): void {
  if (lane === NEXUS_TRANSCRIPTS_LANE) actions.resyncTranscripts();
  else actions.refreshFleet();
  if (lane === "lens.nexus/link") actions.peerLinksChanged?.();
  if (lane === "lens.nexus/agents") actions.devicesChanged?.();
}

export type RosterChangedRefreshDetails = {
  keys: readonly string[];
  resync: boolean;
};

/** audit B7 / the Gateway's roster change stream (members/events).
 * Roster or runtime changes re-read the fleet (forwarding keys + resync so the
 * store can coalesce presence-echo bursts and scope reads); peer-link changes
 * tell the peer-links view. Returns false for any other event. */
export function routeRosterChanged(
  event: unknown,
  actions: {
    refreshFleet(details?: RosterChangedRefreshDetails): void;
    peerLinksChanged(): void;
    /** A phone asks to pair, a device came or went, or the way in changed. */
    devicesChanged?(): void;
    refreshPermissions?(): void;
    mcpHubChanged?(details: RosterChangedRefreshDetails): void;
  },
): boolean {
  const payload = event as { kind?: unknown; keys?: unknown; resync?: unknown } | null;
  if (!payload || payload.kind !== "roster_changed") return false;
  const keys = Array.isArray(payload.keys)
    ? payload.keys.filter((k): k is string => typeof k === "string")
    : [];
  const resync = payload.resync === true;
  if (
    keys.includes("fleet-roster") ||
    keys.includes("runtimes") ||
    keys.includes("agent-metadata") ||
    keys.includes("threads") ||
    resync
  ) {
    actions.refreshFleet({ keys, resync });
  }
  if (keys.includes("peer-links")) actions.peerLinksChanged();
  if (keys.includes("devices") || resync) actions.devicesChanged?.();
  if (keys.includes("permissions")) actions.refreshPermissions?.();
  if (keys.includes("mcp-grants") || keys.includes("mcp-tools") || resync) {
    actions.mcpHubChanged?.({ keys, resync });
  }
  return true;
}
