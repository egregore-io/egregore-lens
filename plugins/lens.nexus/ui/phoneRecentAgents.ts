// the agents whose chats were opened on this phone, newest first.
// Lens records no such list, so the device keeps one per Gateway. The
// switcher shows the first five. Same storage shape as the prior implementation: localStorage
// carries it across launches, and once this session has recorded a value the
// in-memory copy wins, so a denied read or a failed write never loses it.

export const PHONE_RECENT_AGENTS_KEY = "lens.nexus.phoneRecentAgents.v1";
/** Kept on the device; the switcher shows `PHONE_RECENT_SHOWN`. */
export const PHONE_RECENT_KEPT = 20;
export const PHONE_RECENT_SHOWN = 5;

type RecentByGateway = Record<string, string[]>;

let sessionRecent: RecentByGateway | undefined;
const listeners = new Set<() => void>();

type RecentAgent = { name: string; agentId?: string | null; node?: string | null };

/** One agent across session restarts: its agent id (or name) and machine. */
export function phoneRecentAgentKey(agent: RecentAgent): string {
  const node = agent.node?.trim().toLowerCase() ?? "";
  const id = agent.agentId?.trim() || agent.name.trim();
  return node ? `${id}@${node}` : id;
}

function gatewayKey(gateway: string): string {
  return gateway.trim().replace(/\/+$/, "").toLowerCase();
}

function read(): RecentByGateway {
  if (sessionRecent !== undefined) return sessionRecent;
  try {
    const raw = window.localStorage.getItem(PHONE_RECENT_AGENTS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean: RecentByGateway = {};
    for (const [gateway, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      clean[gateway] = list.filter((entry): entry is string => typeof entry === "string").slice(0, PHONE_RECENT_KEPT);
    }
    return clean;
  } catch {
    return {};
  }
}

function write(next: RecentByGateway): void {
  sessionRecent = next;
  try {
    window.localStorage.setItem(PHONE_RECENT_AGENTS_KEY, JSON.stringify(next));
  } catch {
    // Best effort: this session still has sessionRecent.
  }
  for (const listener of listeners) listener();
}

const NONE: readonly string[] = Object.freeze([]);

/** Stable between changes, so it can back a useSyncExternalStore snapshot. */
export function readPhoneRecentAgents(gateway: string | null | undefined): readonly string[] {
  if (!gateway?.trim()) return NONE;
  const all = read();
  // Keep the parsed copy so repeated reads return the same array.
  if (sessionRecent === undefined) sessionRecent = all;
  return all[gatewayKey(gateway)] ?? NONE;
}

/** A chat with this agent was opened on the phone. */
export function recordPhoneRecentAgent(gateway: string | null | undefined, agent: RecentAgent): void {
  if (!gateway?.trim() || !agent.name.trim()) return;
  const key = phoneRecentAgentKey(agent);
  const all = read();
  const gw = gatewayKey(gateway);
  const current = all[gw] ?? [];
  if (current[0] === key) {
    if (sessionRecent === undefined) sessionRecent = all;
    return;
  }
  write({ ...all, [gw]: [key, ...current.filter(entry => entry !== key)].slice(0, PHONE_RECENT_KEPT) });
}

export function subscribePhoneRecentAgents(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Tests only: forget this session's copy. */
export function resetPhoneRecentAgentsForTest(): void {
  sessionRecent = undefined;
}
