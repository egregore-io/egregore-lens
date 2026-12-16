// Script system identities on Nexus > Jobs (T-1661). The Gateway routes behind
// `nexus admin scripts list|show|revoke|restore` are read through the plugin's
// system_identit* commands; a Gateway that refuses or lacks them reads as
// "not available yet" and never as invented identities.
import { useCallback, useEffect, useRef, useState } from "react";
import type { LoopCandidate, LoopRow, LoopsBackend } from "./loopsApi";

export type Fingerprint = { path: string; sha256: string };
export type IdentityActivity = { event: string; at: number; from?: Fingerprint };
export type SystemIdentity = {
  agentId: string | null;
  name: string;
  owner: string | null;
  state: "active" | "revoked";
  fingerprint: Fingerprint | null;
  lastSeenAt: number | null;
  createdAt: number | null;
  activity?: IdentityActivity[];
};

type ListReply = { available: boolean; identities?: SystemIdentity[] };
type ShowReply = { available: boolean; identity?: SystemIdentity };

/** The CLI counterpart of every identity action (Owner 12-10: `nexus admin scripts`). */
export function scriptsCli(action: "list" | "show" | "revoke" | "restore", name?: string): string {
  const quoted = name === undefined ? "" : /^[\w./@:+-]+$/.test(name) ? ` ${name}` : ` '${name.replace(/'/g, `'\\''`)}'`;
  return `nexus admin scripts ${action}${quoted}`;
}

const CHANGED_WINDOW_MS = 7 * 86_400_000;

/** The latest script change, when the script's fingerprint changed in the last week. */
export function recentChange(identity: SystemIdentity, now = Date.now()): IdentityActivity | null {
  const changes = (identity.activity ?? []).filter(entry => entry.event === "fingerprint_changed");
  const latest = changes.reduce<IdentityActivity | null>((best, entry) => (!best || entry.at > best.at ? entry : best), null);
  return latest && now - latest.at <= CHANGED_WINDOW_MS ? latest : null;
}

export function identityNeedsAttention(identity: SystemIdentity | undefined): boolean {
  return !!identity && (identity.state === "revoked" || !!recentChange(identity));
}

/** "now", "4 min", "3 h", "2 d", then a short date. */
export function seenAgo(at: number | null, now = Date.now()): string {
  if (at === null) return "Not seen yet";
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h`;
  if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))} d`;
  return shortDate(at);
}

/** "Seen 2 min", or "Not seen yet" for a script that never used its credential. */
export function seenText(at: number | null, now = Date.now()): string {
  return at === null ? "Not seen yet" : `Seen ${seenAgo(at, now)}`;
}

export function shortDate(at: number): string {
  return new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

const EVENT_WORDS: Record<string, string> = {
  created: "First run",
  fingerprint_changed: "Script changed",
  revoked: "Revoked",
  restored: "Restored",
  credential_minted: "New credential issued",
  tier_set: "Moved to the system tier",
};

export function activityWords(event: string): string {
  return EVENT_WORDS[event] ?? event.replace(/_/g, " ").replace(/^\w/, c => c.toUpperCase());
}

/** Short hash for display: "9c2e41d7…". */
export function shortSha(sha: string): string {
  return sha.length > 8 ? `${sha.slice(0, 8)}…` : sha;
}

type Job = LoopRow | LoopCandidate;

function jobKeys(job: Job): string[] {
  const unit = job.unit?.replace(/\.(timer|service)$/, "") ?? "";
  return [job.name, unit, job.id].map(key => key.trim().toLowerCase()).filter(Boolean);
}

/** How well an identity names this job: 3 exact name, 2 a unit ending in -name, 1 its script path in the command. */
function matchScore(job: Job, identity: SystemIdentity): number {
  const name = identity.name.toLowerCase();
  const keys = jobKeys(job);
  if (keys.includes(name)) return 3;
  if (keys.some(key => key.endsWith(`-${name}`))) return 2;
  const command = "command" in job ? job.command : "";
  const path = identity.fingerprint?.path;
  if (command && ((path && command.includes(path)) || (identity.name.startsWith("/") && command.includes(identity.name)))) return 1;
  return 0;
}

/** Attach each identity to at most one job (best match first); the rest stay unattached. */
export function attachIdentities(jobs: readonly Job[], identities: readonly SystemIdentity[]): {
  byJob: Map<string, SystemIdentity>; unattached: SystemIdentity[];
} {
  const pairs: { job: string; identity: SystemIdentity; score: number }[] = [];
  for (const identity of identities) {
    for (const job of jobs) {
      const score = matchScore(job, identity);
      if (score) pairs.push({ job: job.id, identity, score });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  const byJob = new Map<string, SystemIdentity>();
  const used = new Set<string>();
  for (const pair of pairs) {
    if (byJob.has(pair.job) || used.has(pair.identity.name)) continue;
    byJob.set(pair.job, pair.identity);
    used.add(pair.identity.name);
  }
  return { byJob, unattached: identities.filter(identity => !used.has(identity.name)) };
}

export type IdentitiesState = {
  /** null while reading; false when this Nexus can't list script identities. */
  identities: SystemIdentity[] | null | false;
  refresh(): Promise<void>;
  setState(name: string, action: "revoke" | "restore"): Promise<void>;
};

/** Reads identities and their activity; revoke and restore call the real commands, then re-read. */
export function useSystemIdentities(backend: LoopsBackend, enabled = true): IdentitiesState {
  const [identities, setIdentities] = useState<SystemIdentity[] | null | false>(null);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    if (!enabled) return;
    let list: ListReply | null = null;
    try {
      list = await backend.invoke<ListReply>("system_identities_list");
    } catch {
      list = null;
    }
    if (request !== generation.current) return;
    if (!list?.available || !Array.isArray(list.identities)) {
      setIdentities(false);
      return;
    }
    const detailed = await Promise.all(list.identities.map(async identity => {
      try {
        const shown = await backend.invoke<ShowReply>("system_identity_show", { name: identity.name });
        return shown?.available && shown.identity ? shown.identity : identity;
      } catch {
        return identity;
      }
    }));
    if (request === generation.current) setIdentities(detailed);
  }, [backend, enabled]);
  useEffect(() => { void refresh(); }, [refresh]);
  const setState = useCallback(async (name: string, action: "revoke" | "restore") => {
    await backend.invoke(action === "revoke" ? "system_identity_revoke" : "system_identity_restore", { name });
    await refresh();
  }, [backend, refresh]);
  return { identities, refresh, setState };
}
