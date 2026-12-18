// T-1817: the phone agent switcher's one order. Most recently talked-to agent
// first, by the newest DM between the operator and that agent on the Gateway
// (so a chat held on the desktop counts), then the agents never talked to in
// the rail's A–Z order. Presence never moves a row. Service and system
// identities are not people to talk to and are left out. The phone's own list
// (phoneRecentAgents, via switcherRecent) is the order only when the
// Gateway's DM times can't be read.
import { useEffect, useState } from "react";
import type { NexusMember } from "./model";
import { PHONE_RECENT_SHOWN } from "./phoneRecentAgents";
import type { NexusUi } from "./runtime";

/** Member name to the time (ms) of its newest DM with the operator. */
export type DmTimes = ReadonlyMap<string, number>;

export type SwitcherRecency =
  | { state: "loading"; times: null }
  | { state: "ready"; times: DmTimes }
  | { state: "failed"; times: null };

const SERVICE_KINDS = new Set(["app", "service", "system", "script"]);

/**
 * A service or system identity, not an agent to talk to:
 * - tier `system` or kind `app`: a script identity (`nexus admin scripts`,
 *   T-898/T-1661 registers them so);
 * - harness `other`: a long-running service that registered itself with
 *   `nexus register --agent other` (build-queue, box-outbox). Real agents
 *   report the harness they run in.
 */
export function isServiceMember(member: Pick<NexusMember, "tier" | "kind" | "agent">): boolean {
  if (member.tier?.trim().toLowerCase() === "system") return true;
  const kind = member.kind?.trim().toLowerCase();
  if (kind && SERVICE_KINDS.has(kind)) return true;
  return member.agent.trim().toLowerCase() === "other";
}

/**
 * The whole list in one order from the Gateway's DM times: talked-to agents
 * newest first, then the rest as `ordered` has them (the rail's A–Z). Presence
 * plays no part. `recent` is how many lead rows count as Recent: at most five,
 * and only agents actually talked to.
 */
export function switcherRanking(
  ordered: readonly NexusMember[], times: DmTimes,
): { list: NexusMember[]; recent: number } {
  const talked = ordered.filter(member => times.has(member.name));
  // Stable: equal times keep the A–Z order.
  talked.sort((a, b) => times.get(b.name)! - times.get(a.name)!);
  const never = ordered.filter(member => !times.has(member.name));
  return { list: [...talked, ...never], recent: Math.min(PHONE_RECENT_SHOWN, talked.length) };
}

export const DM_RECENCY_TIMEOUT_MS = 8_000;
const MAX_AGE_MS = 60_000;
type Cached = { scope: string; signal: string; at: number; times: DmTimes };
let lastTimes = new WeakMap<NexusUi["store"], Cached>();

function parseTimes(raw: unknown): DmTimes | null {
  if (!raw || typeof raw !== "object") return null;
  const times = (raw as { times?: unknown }).times;
  if (!times || typeof times !== "object" || Array.isArray(times)) return null;
  const map = new Map<string, number>();
  for (const [name, when] of Object.entries(times as Record<string, unknown>)) {
    if (typeof when === "number" && Number.isFinite(when) && when > 0) map.set(name, when);
  }
  return map;
}

/** Only DM revisions, roster or authority changes invalidate a warm read.
 * A bounded freshness window also recovers from missed events on reconnect. */
export function useSwitcherRecency(ui: NexusUi, gateway: string | null, offline: boolean, names: readonly string[]): SwitcherRecency {
  const snapshot = ui.store.getSnapshot();
  const scope = JSON.stringify([gateway, snapshot.sourceEpoch]);
  const roster = JSON.stringify(names);
  const signal = JSON.stringify([roster, names.map(n => snapshot.conversationRevisions?.["dm:" + n] ?? 0)]);
  const cached = lastTimes.get(ui.store);
  const [failed, setFailed] = useState<string | null>(null);
  const [, redraw] = useState(0);
  useEffect(() => {
    const invoke = ui.ctx?.backend?.invoke;
    const previous = lastTimes.get(ui.store);
    if (!gateway || offline || roster === "[]" || typeof invoke !== "function") return;
    if (previous?.scope === scope && previous.signal === signal && Date.now() - previous.at < MAX_AGE_MS) return;
    let live = true;
    const timer = setTimeout(() => {
      live = false;
      setFailed(scope);
    }, DM_RECENCY_TIMEOUT_MS);
    async function refresh() {
      try {
        const raw = await ui.ctx.backend.invoke("dm_recency",
          { expectedGatewayUrl: gateway, names: JSON.parse(roster) }, { read: true });
        if (!live) return;
        const times = parseTimes(raw);
        if (!times) throw new Error("Invalid DM recency");
        lastTimes.set(ui.store, { scope, signal, times, at: Date.now() });
        setFailed(null);
        redraw(n => n + 1);
      } catch {
        if (live) setFailed(scope);
      } finally {
        clearTimeout(timer);
      }
    }
    void refresh();
    return () => { live = false; clearTimeout(timer); };
  }, [ui, gateway, offline, roster, scope, signal]);
  if (cached?.scope === scope) return { state: "ready", times: cached.times };
  if (failed === scope || !gateway || offline || !names.length || !ui.ctx?.backend?.invoke) {
    return { state: "failed", times: null };
  }
  return { state: "loading", times: null };
}

export function resetSwitcherRecencyForTest(): void {
  lastTimes = new WeakMap();
}
