// Script system identities on Nexus > Jobs. Reads go straight through the local
// Nexus SDK `ScriptIdentity` object over `ctx.nexus.connect()`; a daemon that
// refuses them reads as "not available yet" and never as invented identities.
import { ScriptIdentity, type ScriptIdentitySnapshot } from "@egregore/nexus-sdk/objects";
import { useCallback, useEffect, useRef, useState } from "react";
import { isLocalOrBridgeGatewayUrl } from "./bridgeMcpGrants";
import type { LoopCandidate, LoopRow, LoopsBackend } from "./loopsApi";
import type { NexusUi } from "./runtime";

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

/** The CLI counterpart of every identity action (`nexus admin scripts`). */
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

export type IdentityMutationExpected = Readonly<{
  sourceKey?: string;
  agentId?: string | null;
  expectedGatewayUrl?: string;
  expectedSourceGeneration?: string;
}>;

export type IdentitiesState = {
  /** null while reading; false when this Nexus can't list script identities. */
  identities: SystemIdentity[] | null | false;
  /** False when the local Gateway mutation path is offline or pointing at a remote machine. */
  canMutate: boolean;
  /** Current authority/source key for fencing confirmation state across source switches. */
  sourceKey: string;
  refresh(): Promise<void>;
  setState(
    name: string,
    action: "revoke" | "restore",
    expected?: IdentityMutationExpected,
  ): Promise<void>;
};

function normalizeGatewayUrl(url?: string | null): string | null {
  const clean = url?.trim();
  if (!clean) return null;
  if (clean === "bridge://local") return clean;
  return clean.replace(/\/+$/, "").toLowerCase();
}

export function scriptIdentitySourceKey(ui?: NexusUi, gatewayUrl?: string): string {
  const snap = ui?.store?.getSnapshot?.();
  const status = snap?.status;
  const activeUrl = normalizeGatewayUrl(gatewayUrl) ?? normalizeGatewayUrl(status?.gatewayUrl) ?? "";
  const sourceGeneration = status?.sourceGeneration?.trim() ?? "";
  return [
    ui?.store?.replacingPublishedAuthority ? "1" : "0",
    snap?.statusRetryPending ? "1" : "0",
    status?.connected ? "1" : "0",
    status?.recordingMode ?? "",
    snap?.sourceEpoch ?? 0,
    activeUrl,
    normalizeGatewayUrl(status?.offlineGatewayUrl) ?? "",
    normalizeGatewayUrl(snap?.bootGateway) ?? "",
    normalizeGatewayUrl(status?.localGatewayUrl) ?? "",
    status?.nodeId?.trim() ?? "",
    ui?.bridgeAgents?.nodeId?.()?.trim() ?? "",
    sourceGeneration,
    snap?.gatewayOffline ? "1" : "0",
  ].join("\0");
}

export function isLocalScriptIdentityTarget(ui?: NexusUi, gatewayUrl?: string): boolean {
  const snap = ui?.store?.getSnapshot?.();
  const status = snap?.status;
  if (!status || snap?.statusRetryPending || ui?.store?.replacingPublishedAuthority) return false;
  const activeUrl =
    normalizeGatewayUrl(gatewayUrl) ??
    normalizeGatewayUrl(status.gatewayUrl) ??
    normalizeGatewayUrl(status.offlineGatewayUrl) ??
    normalizeGatewayUrl(snap.bootGateway);
  if (activeUrl === "bridge://local") return true;
  if (!activeUrl) {
    if (status.recordingMode === "bridge") return true;
    // No Gateway configured is a local-only session. A disconnected tunnel
    // retains its offline URL and must never fall through to this case.
    return !status.connected && !status.nodeId && !status.configured;
  }
  if (!isLocalOrBridgeGatewayUrl(activeUrl)) {
    return false;
  }
  const localGatewayUrl = normalizeGatewayUrl(status.localGatewayUrl);
  if (localGatewayUrl && activeUrl === localGatewayUrl) {
    return true;
  }
  const localNode = ui?.bridgeAgents?.nodeId?.()?.trim() ?? "";
  const statusNode = status.nodeId?.trim() ?? "";
  return Boolean(localNode && statusNode && localNode === statusNode);
}

export function canMutateScriptIdentities(ui?: NexusUi, gatewayUrl?: string): boolean {
  if (!ui) return true;
  const snap = ui.store?.getSnapshot?.();
  if (
    !snap?.status?.connected ||
    snap.gatewayOffline ||
    snap.statusRetryPending ||
    ui.store?.replacingPublishedAuthority
  ) {
    return false;
  }
  const activeUrl = normalizeGatewayUrl(gatewayUrl) ?? normalizeGatewayUrl(snap.status.gatewayUrl);
  if (!activeUrl || activeUrl === "bridge://local") return false;
  if (
    snap.status.recordingMode === "bridge" ||
    normalizeGatewayUrl(snap.status.gatewayUrl) === "bridge://local"
  ) {
    const discovered = normalizeGatewayUrl(snap.status.localGatewayUrl);
    if (!discovered || discovered !== activeUrl) return false;
  }
  return isLocalScriptIdentityTarget(ui, gatewayUrl);
}

export function systemIdentityFromSdk(row: ScriptIdentitySnapshot): SystemIdentity {
  const out: SystemIdentity = {
    agentId: row.agentId,
    name: row.name,
    owner: row.owner,
    state: row.state,
    fingerprint: row.fingerprint ? { path: row.fingerprint.path, sha256: row.fingerprint.sha256 } : null,
    lastSeenAt: row.lastSeenAt,
    createdAt: row.createdAt,
  };
  if (row.activity) {
    out.activity = row.activity.map((entry) => {
      const from =
        entry.event === "fingerprint_changed" &&
        entry.from &&
        typeof entry.from === "object"
          ? { path: entry.from.path, sha256: entry.from.sha256 }
          : undefined;
      return from ? { event: entry.event, at: entry.at, from } : { event: entry.event, at: entry.at };
    });
  }
  return out;
}

export async function readScriptIdentitiesOverSdk(
  ui: NexusUi,
  gatewayUrl?: string,
): Promise<Readonly<{ supported: false } | { supported: true; identities: readonly SystemIdentity[] }>> {
  const connect = ui.ctx?.nexus?.connect;
  if (typeof connect !== "function") {
    throw new Error("Local Nexus SDK connection is unavailable.");
  }
  const startKey = scriptIdentitySourceKey(ui, gatewayUrl);
  if (!isLocalScriptIdentityTarget(ui, gatewayUrl)) {
    return { supported: false };
  }
  const binding = await connect();
  if (
    scriptIdentitySourceKey(ui, gatewayUrl) !== startKey ||
    !isLocalScriptIdentityTarget(ui, gatewayUrl)
  ) {
    return { supported: false };
  }
  const selectedNode = ui.store?.getSnapshot?.().status?.nodeId?.trim();
  if (selectedNode && (!("nodeId" in binding) || selectedNode !== binding.nodeId)) {
    return { supported: false };
  }
  const answer = await ScriptIdentity.listDetailed(binding);
  if (
    scriptIdentitySourceKey(ui, gatewayUrl) !== startKey ||
    !isLocalScriptIdentityTarget(ui, gatewayUrl)
  ) {
    return { supported: false };
  }
  if (answer.state === "done") {
    return {
      supported: true,
      identities: answer.value.map(systemIdentityFromSdk),
    };
  }
  if (answer.state === "refused") {
    return { supported: false };
  }
  throw new Error("Local Nexus could not read script identities.");
}

/** Reads identities and their activity; revoke and restore call the real commands, then re-read. */
export function useSystemIdentities(
  backend: LoopsBackend,
  enabled = true,
  ui?: NexusUi,
  gatewayUrl?: string,
): IdentitiesState {
  const [identities, setIdentities] = useState<SystemIdentity[] | null | false>(null);
  const [canMutate, setCanMutate] = useState<boolean>(() => canMutateScriptIdentities(ui, gatewayUrl));
  const [sourceKey, setSourceKey] = useState<string>(() => scriptIdentitySourceKey(ui, gatewayUrl));
  const generation = useRef(0);
  const sourceKeyRef = useRef(sourceKey);
  const identitiesRef = useRef<SystemIdentity[] | null | false>(null);
  identitiesRef.current = identities;
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    const startKey = scriptIdentitySourceKey(ui, gatewayUrl);
    sourceKeyRef.current = startKey;
    setSourceKey(startKey);
    setCanMutate(canMutateScriptIdentities(ui, gatewayUrl));
    if (!enabled) return;
    if (typeof ui?.ctx?.nexus?.connect !== "function") {
      if (request === generation.current) setIdentities(false);
      return;
    }
    if (!isLocalScriptIdentityTarget(ui, gatewayUrl)) {
      if (request === generation.current) setIdentities(false);
      return;
    }
    try {
      const result = await readScriptIdentitiesOverSdk(ui, gatewayUrl);
      if (request !== generation.current || scriptIdentitySourceKey(ui, gatewayUrl) !== startKey) return;
      setIdentities(result.supported ? [...result.identities] : false);
    } catch {
      if (request === generation.current && scriptIdentitySourceKey(ui, gatewayUrl) === startKey) {
        setIdentities(false);
      }
    }
  }, [enabled, ui, gatewayUrl]);
  useEffect(() => {
    const nextKey = scriptIdentitySourceKey(ui, gatewayUrl);
    if (nextKey !== sourceKeyRef.current) {
      generation.current += 1;
      sourceKeyRef.current = nextKey;
      setSourceKey(nextKey);
      setIdentities(null);
    }
    setCanMutate(canMutateScriptIdentities(ui, gatewayUrl));
    void refresh();
  }, [refresh, ui, gatewayUrl]);
  useEffect(() => {
    if (!enabled || typeof ui?.store?.subscribe !== "function") return;
    return ui.store.subscribe(() => {
      const nextKey = scriptIdentitySourceKey(ui, gatewayUrl);
      if (nextKey !== sourceKeyRef.current) {
        generation.current += 1;
        sourceKeyRef.current = nextKey;
        setSourceKey(nextKey);
        setIdentities(null);
        setCanMutate(canMutateScriptIdentities(ui, gatewayUrl));
        void refresh();
      }
    });
  }, [enabled, ui, gatewayUrl, refresh]);
  const setState = useCallback(async (
    name: string,
    action: "revoke" | "restore",
    expected?: IdentityMutationExpected,
  ) => {
    const startGen = generation.current;
    const currentKey = scriptIdentitySourceKey(ui, gatewayUrl);
    if (currentKey !== sourceKeyRef.current || !canMutateScriptIdentities(ui, gatewayUrl)) {
      throw new Error("Script identity changes require the local Nexus Gateway.");
    }
    if (expected?.sourceKey !== undefined && expected.sourceKey !== currentKey) {
      throw new Error("Script identity source changed before dispatch.");
    }
    const currentRows = identitiesRef.current;
    if (expected && "agentId" in expected) {
      const matched = Array.isArray(currentRows)
        ? currentRows.find((row) => row.name === name)
        : undefined;
      if (
        !matched ||
        matched.agentId !== expected.agentId ||
        (action === "revoke" ? matched.state === "revoked" : matched.state !== "revoked")
      ) {
        throw new Error("Script identity changed before dispatch.");
      }
    }
    const payload: Record<string, unknown> = { name };
    if (ui) {
      const snap = ui.store?.getSnapshot?.();
      const liveGatewayUrl = (gatewayUrl ?? snap?.status?.gatewayUrl ?? "").trim();
      const liveSourceGeneration = snap?.status?.sourceGeneration?.trim() ?? "";
      if (
        expected?.expectedGatewayUrl !== undefined &&
        expected.expectedGatewayUrl !== liveGatewayUrl
      ) {
        throw new Error("Script identity Gateway changed before dispatch.");
      }
      if (
        expected?.expectedSourceGeneration !== undefined &&
        expected.expectedSourceGeneration !== liveSourceGeneration
      ) {
        throw new Error("Script identity source generation changed before dispatch.");
      }
      if (
        !liveGatewayUrl ||
        liveGatewayUrl === "bridge://local" ||
        !canMutateScriptIdentities(ui, liveGatewayUrl)
      ) {
        throw new Error("Script identity changes require the local Nexus Gateway.");
      }
      payload.expectedGatewayUrl = expected?.expectedGatewayUrl ?? liveGatewayUrl;
      const pinGen = expected?.expectedSourceGeneration ?? liveSourceGeneration;
      if (pinGen) {
        payload.expectedSourceGeneration = pinGen;
      }
    }
    await backend.invoke(action === "revoke" ? "system_identity_revoke" : "system_identity_restore", payload);
    if (generation.current === startGen && scriptIdentitySourceKey(ui, gatewayUrl) === currentKey) {
      await refresh();
    }
  }, [backend, refresh, ui, gatewayUrl]);
  return { identities, canMutate, sourceKey, refresh, setState };
}
