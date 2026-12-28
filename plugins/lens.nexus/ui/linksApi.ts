/** Typed client + React hooks for Gateway two-node peer links (`/api/v1/links`). */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createChangeSignal } from "./changeSignal";

/** audit B7 / the Gateway pushed a peer-links change
 * (members/events, routed onto lens.nexus/link). Mark cached entries stale
 * immediately so listeners re-read fresh data without 15s polling. */
const peerLinksChanged = createChangeSignal();
export const notifyPeerLinksChanged = (): void => {
  markPeerLinksCacheStale();
  peerLinksChanged.notify();
};
export const subscribePeerLinksChanged = (listener: () => void): (() => void) => peerLinksChanged.subscribe(listener);

export type PeerLinkDirection = "inbound" | "outbound";
export type PeerLinkMode = "owner" | "talk";
export type PeerLinkApprovalState = "approved" | "pending" | "refused";
export type PeerLinkStatus = "connecting" | "connected" | "disconnected" | "error";
export type PeerInviteStatus = "active" | "expired" | "used" | "revoked";
export type PeerHitlState = "idle" | "waiting_on_owner" | "resolved";
export type PeerHitlOutcome = "approved" | "denied" | "cancelled";
export type PeerGrantSubjectKind = "agent" | "thread";
export type PeerGrantCapability =
  | "session.read"
  | "session.prompt"
  | "session.interrupt"
  | "session.hitl"
  | "dm"
  | "thread.read"
  | "thread.post"
  | "thread.manage";

export const DEFAULT_TALK_AGENT_CAPABILITIES: readonly PeerGrantCapability[] = [
  "session.read",
  "session.prompt",
  "session.interrupt",
  "dm",
];

export const DEFAULT_TALK_THREAD_CAPABILITIES: readonly PeerGrantCapability[] = [
  "thread.read",
  "thread.post",
];

export type PeerActiveSessionPresence = {
  peerNode: string;
  callerName: string;
  callerQualified: string;
  agentId: string;
  sessionId: string;
  since: number;
};

export type PeerLastPrompter = {
  peerNode: string;
  callerName: string;
  callerQualified: string;
  at: number;
};

/** Which of this computer's agents a linked computer sees. */
export type PeerVisibility = {
  mode: "all" | "none" | "selected";
  agentIds: string[];
  groups?: string[];
};

export type PeerLink = {
  node: string;
  url?: string | null;
  direction: PeerLinkDirection;
  mode: PeerLinkMode;
  approvalState?: PeerLinkApprovalState;
  ownerName?: string | null;
  fingerprint?: string | null;
  generation: number;
  status: PeerLinkStatus;
  rosterSynced: boolean;
  rosterRevision: number;
  remoteNodeId?: string | null;
  /** The peer's Nexus version, last reported when it connected. Older peers omit it. */
  remoteNexusVersion?: string | null;
  remoteAgentCount: number;
  /** DMs waiting in this Gateway's outbox for the peer. Absent on Gateways
   * that cannot queue DMs for a disconnected peer. */
  queuedDmCount?: number | null;
  /** Absent on a Nexus that shows every agent to every linked computer. */
  visibility?: PeerVisibility | null;
  lastConnectedAt?: number | null;
  lastDisconnectedAt?: number | null;
  lastError?: string | null;
  createdAt: number;
  updatedAt: number;
  inUse?: PeerActiveSessionPresence[];
};

export type PeerLinksListResult = {
  node?: string | null;
  ownerName?: string | null;
  fingerprint?: string | null;
  /** This Gateway's own Nexus version, when it reports one. */
  localNexusVersion?: string | null;
  links: PeerLink[];
};

export type PeerLinkUpsertResult = {
  link: PeerLink;
  token?: string | null;
  localNode?: string | null;
};

export type PeerLinkActionResult = {
  ok: boolean;
  link: PeerLink;
};

export type PeerInviteGrantSpec = {
  subjectKind: PeerGrantSubjectKind;
  subjectId: string;
  capabilities?: PeerGrantCapability[];
};

export type PeerInvite = {
  inviteId: string;
  node: string;
  mode: PeerLinkMode;
  ownerName?: string | null;
  expiresAt: number;
  consumedAt?: number | null;
  revokedAt?: number | null;
  grants: PeerInviteGrantSpec[];
  createdAt: number;
  timeLeftMs?: number | null;
  status?: PeerInviteStatus | null;
};

export type PeerInvitesListResult = {
  node?: string | null;
  invites: PeerInvite[];
};

export type PeerInviteCreateResult = {
  invite: PeerInvite;
  token: string;
  inviteCode?: string | null;
  localNode?: string | null;
};

export type PeerInvitePreviewResult = {
  machine: string;
  owner?: string | null;
  mode: PeerLinkMode;
  fingerprint?: string | null;
  url: string;
  expiresAt?: number | null;
  timeLeftMs?: number | null;
  status: "valid";
};

export type PeerGrant = {
  node: string;
  subjectKind: PeerGrantSubjectKind;
  subjectId: string;
  capabilities: PeerGrantCapability[];
  createdAt: number;
  revokedAt?: number | null;
};

export type PeerGrantsListResult = {
  node: string;
  grants: PeerGrant[];
};

export type PeerGrantUpsertResult = {
  grant: PeerGrant;
};

export type PeerGrantsRevokeAllResult = {
  ok: boolean;
  node: string;
  revokedCount: number;
};

export type PeerSharedThread = {
  threadName: string;
  node: string;
  threadId?: string | null;
  createdAt: number;
};

export type PeerSharedThreadsListResult = {
  node: string;
  threads: PeerSharedThread[];
};

export type PeerLinkDetailResult = {
  link: PeerLink;
  localNexusVersion?: string | null;
  grants: PeerGrant[];
  sharedThreads: PeerSharedThread[];
  remoteAgents: Array<Record<string, unknown>>;
  inUse: PeerActiveSessionPresence[];
};

export type PeerSessionPresenceResult = {
  sessionId: string;
  inUse: PeerActiveSessionPresence[];
  lastPrompter: PeerLastPrompter | null;
};

export type PeerSessionHitlStatusResult = {
  state: PeerHitlState;
  ownerName: string;
  pendingCount: number;
  lastOutcome?: PeerHitlOutcome | null;
  updatedAt: number;
};

export type PeerLinksBackend = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
};

export function formatPeerLinkError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Could not complete link request.";
  const cleaned = raw
    .replace(/^Error invoking remote method\s+['"][^'"]+['"]:\s*/i, "")
    .replace(/^(?:Error|PluginCommandError):\s*/i, "")
    .replace(/^nexus\.[a-z_]+(?:\([^)]*\))?:\s*/i, "")
    .trim();
  return cleaned || "Could not complete link request.";
}

export type DecodedInvitePreview = {
  v: 1;
  node: string;
  url: string;
  token: string;
  mode: PeerLinkMode;
  owner?: string;
  fingerprint?: string;
  expiresAt?: number;
};

export type InvitePreviewResult =
  | { status: "empty" }
  | { status: "malformed"; message: string }
  | { status: "expired"; preview: DecodedInvitePreview; message: string }
  | { status: "valid"; preview: DecodedInvitePreview };

function decodeBase64UrlUtf8(raw: string): string | null {
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (raw.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

const PEER_NODE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Client-side preview of a portable `nxinvite_<base64url>` invite code before calling Accept. */
export function decodePeerInviteCode(
  input: string,
  now = Date.now(),
): InvitePreviewResult {
  const trimmed = input.trim();
  if (!trimmed) return { status: "empty" };
  const malformed = {
    status: "malformed" as const,
    message:
      'That is not a complete invite. Paste the whole code starting with "nxinvite_".',
  };
  if (!trimmed.startsWith("nxinvite_")) return malformed;
  const encoded = trimmed.slice("nxinvite_".length).trim();
  if (!encoded) return malformed;
  const decoded = decodeBase64UrlUtf8(encoded);
  if (!decoded) return malformed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return malformed;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return malformed;
  const obj = parsed as Record<string, unknown>;
  const node = typeof obj.node === "string" ? obj.node.trim().toLowerCase() : "";
  const url = typeof obj.url === "string" ? obj.url.trim() : "";
  const token = typeof obj.token === "string" ? obj.token.trim() : "";
  // The Gateway's schema defaults a missing mode to Talk; any other explicit mode is unsupported.
  if (obj.mode !== undefined && obj.mode !== "owner" && obj.mode !== "talk") return malformed;
  const mode: PeerLinkMode = obj.mode === "owner" ? "owner" : "talk";
  const owner = typeof obj.owner === "string" && obj.owner.trim() ? obj.owner.trim() : undefined;
  const fingerprint =
    typeof obj.fingerprint === "string" && obj.fingerprint.trim()
      ? obj.fingerprint.trim()
      : undefined;
  const expiresAt =
    typeof obj.expiresAt === "number" && Number.isFinite(obj.expiresAt)
      ? obj.expiresAt
      : undefined;
  if (
    obj.v !== 1 ||
    !PEER_NODE_SLUG_RE.test(node) ||
    !url ||
    token.length < 16
  ) {
    return malformed;
  }
  const preview: DecodedInvitePreview = {
    v: 1,
    node,
    url,
    token,
    mode,
    ...(owner ? { owner } : {}),
    ...(fingerprint ? { fingerprint } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
  if (expiresAt !== undefined && expiresAt <= now) {
    return {
      status: "expired",
      preview,
      message: "This invite has expired. Ask for a new one. Nothing was linked.",
    };
  }
  return { status: "valid", preview };
}

export type AcceptErrorKind =
  | "expired"
  | "used"
  | "refused"
  | "malformed"
  | "unreachable"
  | "unsupported"
  | "other";

export function classifyAcceptError(error: unknown): { kind: AcceptErrorKind; message: string } {
  const message = formatPeerLinkError(error);
  const lower = message.toLowerCase();
  if (lower.includes("invite_expired") || lower.includes("expired")) {
    return {
      kind: "expired",
      message: "This invite has expired. Ask for a new one. Nothing was linked.",
    };
  }
  if (
    lower.includes("invite_used") ||
    lower.includes("already used") ||
    lower.includes("consumed") ||
    lower.includes("already been used")
  ) {
    return {
      kind: "used",
      message: "This invite was already used. Each invite works once. Ask for a new one.",
    };
  }
  if (lower.includes("invite_refused") || lower.includes("refused") || lower.includes("rejected")) {
    return {
      kind: "refused",
      message: "The peer refused or cancelled the invite. Nothing was shared in either direction.",
    };
  }
  if (
    lower.includes("invite_malformed") ||
    lower.includes("malformed") ||
    lower.includes("invalid invite") ||
    lower.includes("peer invite is invalid")
  ) {
    return {
      kind: "malformed",
      message: 'That is not a complete invite. Paste the whole code starting with "nxinvite_".',
    };
  }
  if (lower.includes("peer_unreachable") || lower.includes("could not reach")) {
    return {
      kind: "unreachable",
      message: "Could not reach the inviting machine right now. Check that it is online and try again.",
    };
  }
  if (lower.includes("not available yet") || lower.includes("not implemented")) {
    return { kind: "unsupported", message };
  }
  return { kind: "other", message };
}

/** `words` reads like the lists: "Now", "4 min ago", "3 h ago",
 * "Yesterday", a weekday within the week, then the date. */
export function formatRelativeSeen(
  timestamp: number | null | undefined,
  now = Date.now(),
  style: "short" | "words" = "short",
): string | null {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  if (style === "words") return relativeWords(timestamp < 1e11 ? timestamp * 1000 : timestamp, now);
  const deltaSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (deltaSec < 45) return "now";
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  try {
    return new Date(timestamp).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  } catch {
    return `${days}d ago`;
  }
}

function relativeWords(timestamp: number, now: number): string {
  const deltaSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (deltaSec < 45) return "Now";
  const mins = Math.max(1, Math.round(deltaSec / 60));
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24 && new Date(timestamp).getDate() === new Date(now).getDate()) return `${hours} h ago`;
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const days = Math.ceil((startOfToday.getTime() - timestamp) / 86_400_000);
  if (days <= 1) return "Yesterday";
  if (days < 7) return new Date(timestamp).toLocaleDateString(undefined, { weekday: "long" });
  return new Date(timestamp).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export function formatTimeLeft(expiresAt: number, now = Date.now()): string {
  const remainingMs = expiresAt - now;
  if (remainingMs <= 0) return "Expired";
  const mins = Math.ceil(remainingMs / 60_000);
  if (mins < 60) return `${mins} min left`;
  const hours = Math.ceil(mins / 60);
  if (hours < 48) return `${hours}h left`;
  return `${Math.ceil(hours / 24)}d left`;
}

function gatewayScope(gatewayUrl?: string | null): Record<string, unknown> {
  const clean = gatewayUrl?.trim();
  return clean ? { expectedGatewayUrl: clean } : {};
}

export function createPeerLinksApi(
  backend: PeerLinksBackend,
  gatewayUrl?: string | null,
) {
  const scope = gatewayScope(gatewayUrl);
  return {
    listLinks: () => backend.invoke<PeerLinksListResult>("links_list", scope),
    getLinkDetail: (node: string) =>
      backend.invoke<PeerLinkDetailResult>("link_detail", { ...scope, node }),
    upsertLink: (input: {
      node: string;
      url?: string;
      token?: string;
      mode?: PeerLinkMode;
    }) =>
      backend.invoke<PeerLinkUpsertResult>("link_upsert", {
        ...scope,
        ...input,
      }),
    removeLink: (node: string) =>
      backend.invoke<{ ok: boolean }>("link_remove", { ...scope, node }),
    approveLink: (node: string) =>
      backend.invoke<PeerLinkActionResult>("link_approve", { ...scope, node }),
    refuseLink: (node: string) =>
      backend.invoke<PeerLinkActionResult>("link_refuse", { ...scope, node }),
    listInvites: () =>
      backend.invoke<PeerInvitesListResult>("link_invites_list", scope),
    createInvite: (input: {
      node?: string;
      mode?: PeerLinkMode;
      ownerName?: string;
      expiresInMs?: number;
      publicUrl?: string;
      /** "all", "none", or agent ids with commas. */
      visibility?: string;
      grants?: PeerInviteGrantSpec[];
    }) =>
      backend.invoke<PeerInviteCreateResult>("link_invite_create", {
        ...scope,
        ...input,
      }),
    revokeInvite: (inviteId: string) =>
      backend.invoke<{ ok: boolean }>("link_invite_revoke", {
        ...scope,
        inviteId,
      }),
    previewInvite: (input: { inviteCode: string; probeRemote?: boolean }) =>
      backend.invoke<PeerInvitePreviewResult>("link_accept_preview", {
        ...scope,
        ...input,
      }),
    acceptInvite: (input: {
      inviteCode?: string;
      node?: string;
      url?: string;
      token?: string;
      mode?: PeerLinkMode;
      visibility?: string;
    }) =>
      backend.invoke<PeerLinkUpsertResult>("link_accept", {
        ...scope,
        ...input,
      }),
    setVisibility: (node: string, visibility: string) =>
      backend.invoke<PeerLinkActionResult>("link_visibility_set", {
        ...scope,
        node,
        visibility,
      }),
    listSharedThreads: (node: string) =>
      backend.invoke<PeerSharedThreadsListResult>("link_threads_list", {
        ...scope,
        node,
      }),
    shareThread: (node: string, thread: string) =>
      backend.invoke<{ ok: boolean }>("link_thread_share", {
        ...scope,
        node,
        thread,
      }),
    unshareThread: (node: string, thread: string) =>
      backend.invoke<{ ok: boolean }>("link_thread_unshare", {
        ...scope,
        node,
        thread,
      }),
    getSessionPresence: (sessionId: string, input?: { agentId?: string }) =>
      backend.invoke<PeerSessionPresenceResult>("session_presence", {
        ...scope,
        sessionId,
        ...(input?.agentId ? { agentId: input.agentId } : {}),
      }),
    getSessionHitlStatus: (
      sessionId: string,
      input?: { agentId?: string; node?: string },
    ) =>
      backend.invoke<PeerSessionHitlStatusResult>("session_hitl_status", {
        ...scope,
        sessionId,
        ...(input?.agentId ? { agentId: input.agentId } : {}),
        ...(input?.node ? { node: input.node } : {}),
      }),
  };
}

// ── Shared lightweight peer-link cache per Gateway ──────────────────────────
// Lets chat headers, permission guards, and Needs you read peer link mode/owner
// without firing duplicate `/api/v1/links` calls on every render.

type CachedLinksEntry = {
  linksByNode: Map<string, PeerLink>;
  updatedAt: number;
};

type PeerLinksApi = ReturnType<typeof createPeerLinksApi>;

const peerLinksCache = new Map<string, CachedLinksEntry>();
const peerLinksInFlight = new Map<string, Promise<void>>();
const peerLinksCacheListeners = new Set<() => void>();
let peerLinksCacheEpoch = 0;
// `peer-links.changed` on `lens.nexus/link` invalidates immediately via
// `notifyPeerLinksChanged()`; keep a slow 5-minute fallback TTL instead of 15s polling.
const PEER_LINKS_FALLBACK_TTL_MS = 300_000;

function markPeerLinksCacheStale(): void {
  for (const [key, entry] of peerLinksCache.entries()) {
    if (entry.updatedAt !== 0) {
      peerLinksCache.set(key, { ...entry, updatedAt: 0 });
    }
  }
}

function normalizeScopeKey(scopeKey?: string | null): string {
  return scopeKey?.trim() || "";
}

export function currentPeerLinksScopeId(
  gatewayUrl?: string | null,
  scopeKey?: string | null,
): string {
  const cleanGateway = gatewayUrl?.trim() || "";
  const cleanScope = normalizeScopeKey(scopeKey);
  return `${cleanGateway}\x1f${cleanScope}\x1f${peerLinksCacheEpoch}`;
}

function peerLinksCacheKey(
  gatewayUrl: string | null | undefined,
  scopeKey?: string | null,
): string | null {
  const cleanGateway = gatewayUrl?.trim();
  if (!cleanGateway) return null;
  return JSON.stringify([cleanGateway, normalizeScopeKey(scopeKey)]);
}

function notifyPeerLinksCache() {
  for (const listener of peerLinksCacheListeners) listener();
}

export function publishPeerLinksCache(
  gatewayUrl: string | null | undefined,
  links: readonly PeerLink[],
  scopeKey?: string | null,
): void {
  const key = peerLinksCacheKey(gatewayUrl, scopeKey);
  if (!key) return;
  const byNode = new Map<string, PeerLink>();
  for (const link of links) {
    byNode.set(link.node.trim().toLowerCase(), link);
  }
  peerLinksCache.set(key, { linksByNode: byNode, updatedAt: Date.now() });
  notifyPeerLinksCache();
}

/** A Gateway that queues DMs for a disconnected peer reports queuedDmCount on
 * every link; an approved link that is not in error then accepts a DM while the
 * peer is away and delivers it on reconnect. Refused, pending or errored links,
 * and Gateways without the queue, still refuse the send. */
export function peerLinkQueuesDms(
  link: Pick<PeerLink, "approvalState" | "status" | "queuedDmCount"> | null | undefined,
): boolean {
  return Boolean(
    link &&
      link.approvalState === "approved" &&
      link.status !== "error" &&
      typeof link.queuedDmCount === "number",
  );
}

/** Trimmed version text, or null when the Gateway gave none. */
export function cleanNexusVersion(value: string | null | undefined): string | null {
  const clean = typeof value === "string" ? value.trim() : "";
  return clean ? clean : null;
}

/** True only when both sides reported a version and they differ. */
export function nexusVersionsDiffer(
  remote: string | null | undefined,
  local: string | null | undefined,
): boolean {
  const a = cleanNexusVersion(remote)?.replace(/^v/i, "");
  const b = cleanNexusVersion(local)?.replace(/^v/i, "");
  return Boolean(a && b && a !== b);
}

export function isOwnerPeerLink(
  link: Pick<PeerLink, "mode"> | null | undefined,
): boolean {
  return link?.mode === "owner";
}

export function peerLinksLookupScopeKey(
  sourceEpoch?: number | null,
  sourceGeneration?: string | null,
  cacheAuthority?: string | null,
): string {
  return [
    sourceEpoch ?? 0,
    sourceGeneration?.trim() ?? "",
    cacheAuthority ?? "",
  ].join("\0");
}

export function getCachedPeerLink(
  gatewayUrl: string | null | undefined,
  node: string | null | undefined,
  scopeKey?: string | null,
): PeerLink | null {
  const key = peerLinksCacheKey(gatewayUrl, scopeKey);
  const slug = node?.trim().toLowerCase();
  if (!key || !slug) return null;
  return peerLinksCache.get(key)?.linksByNode.get(slug) ?? null;
}

export function hasPeerLinksCacheEntry(
  gatewayUrl: string | null | undefined,
  scopeKey?: string | null,
): boolean {
  const key = peerLinksCacheKey(gatewayUrl, scopeKey);
  return Boolean(key && peerLinksCache.has(key));
}

export function getCachedPeerLinksMap(
  gatewayUrl: string | null | undefined,
  scopeKey?: string | null,
): ReadonlyMap<string, PeerLink> | null {
  const key = peerLinksCacheKey(gatewayUrl, scopeKey);
  if (!key) return null;
  return peerLinksCache.get(key)?.linksByNode ?? null;
}

export function clearPeerLinksCache(): void {
  peerLinksCacheEpoch += 1;
  peerLinksCache.clear();
  peerLinksInFlight.clear();
  notifyPeerLinksCache();
}

export function ensurePeerLinksCached(
  backend: PeerLinksBackend | null | undefined,
  gatewayUrl: string | null | undefined,
  scopeKey?: string | null,
): void {
  const cleanGateway = gatewayUrl?.trim() || null;
  const cleanScope = normalizeScopeKey(scopeKey);
  const cacheKey = peerLinksCacheKey(cleanGateway, cleanScope);
  if (!backend || typeof backend.invoke !== "function" || !cleanGateway || !cacheKey) {
    return;
  }
  const cached = peerLinksCache.get(cacheKey);
  const stale = !cached || cached.updatedAt === 0 || Date.now() - cached.updatedAt > PEER_LINKS_FALLBACK_TTL_MS;
  if (!stale || peerLinksInFlight.has(cacheKey)) return;
  const requestEpoch = peerLinksCacheEpoch;
  const inFlight = createPeerLinksApi(backend, cleanGateway)
    .listLinks()
    .then((res) => {
      if (requestEpoch !== peerLinksCacheEpoch) return;
      publishPeerLinksCache(
        cleanGateway,
        Array.isArray(res?.links) ? res.links : [],
        cleanScope,
      );
    })
    .catch(() => {
      if (requestEpoch !== peerLinksCacheEpoch) return;
      peerLinksCache.set(cacheKey, {
        linksByNode: new Map(),
        updatedAt: Date.now(),
      });
      notifyPeerLinksCache();
    })
    .finally(() => {
      if (peerLinksInFlight.get(cacheKey) === inFlight) {
        peerLinksInFlight.delete(cacheKey);
      }
    });
  peerLinksInFlight.set(cacheKey, inFlight);
}

type PeerLinksMapState = {
  scopeId: string;
  links: ReadonlyMap<string, PeerLink> | null;
};

export function usePeerLinksMap(
  backend: PeerLinksBackend | null | undefined,
  gatewayUrl: string | null | undefined,
  scopeKey?: string | null,
  enabled = true,
): ReadonlyMap<string, PeerLink> | null {
  const cleanGateway = enabled ? (gatewayUrl?.trim() || null) : null;
  const cleanScope = normalizeScopeKey(scopeKey);
  const cacheKey = peerLinksCacheKey(cleanGateway, cleanScope);
  const currentScopeId = currentPeerLinksScopeId(cleanGateway, cleanScope);
  const [, setClearGeneration] = useState(() => peerLinksCacheEpoch);
  const [lookupState, setLookupState] = useState<PeerLinksMapState>(() => ({
    scopeId: currentScopeId,
    links: getCachedPeerLinksMap(cleanGateway, cleanScope),
  }));
  const visibleLinks =
    lookupState.scopeId === currentScopeId
      ? lookupState.links
      : getCachedPeerLinksMap(cleanGateway, cleanScope);

  useEffect(() => {
    setClearGeneration((prev) =>
      prev !== peerLinksCacheEpoch ? peerLinksCacheEpoch : prev,
    );
    const liveScopeId = currentPeerLinksScopeId(cleanGateway, cleanScope);
    setLookupState({
      scopeId: liveScopeId,
      links: getCachedPeerLinksMap(cleanGateway, cleanScope),
    });
    if (!cleanGateway || !cacheKey) return;
    let active = true;
    const onCache = () => {
      if (!active) return;
      const nextScopeId = currentPeerLinksScopeId(cleanGateway, cleanScope);
      setLookupState({
        scopeId: nextScopeId,
        links: getCachedPeerLinksMap(cleanGateway, cleanScope),
      });
      setClearGeneration((prev) =>
        prev !== peerLinksCacheEpoch ? peerLinksCacheEpoch : prev,
      );
    };
    peerLinksCacheListeners.add(onCache);
    ensurePeerLinksCached(backend, cleanGateway, cleanScope);
    return () => {
      active = false;
      peerLinksCacheListeners.delete(onCache);
    };
  }, [backend, cacheKey, cleanGateway, cleanScope, currentScopeId]);

  return visibleLinks;
}

export function usePeerLinkLookup(
  backend: PeerLinksBackend | null | undefined,
  gatewayUrl: string | null | undefined,
  node: string | null | undefined,
  scopeKey?: string | null,
): PeerLink | null {
  const cleanNode = node?.trim().toLowerCase() || null;
  const links = usePeerLinksMap(backend, gatewayUrl, scopeKey, Boolean(cleanNode));
  return cleanNode ? (links?.get(cleanNode) ?? null) : null;
}

export type PeerLinksState = {
  scopeId: string;
  localNode: string | null;
  localOwnerName: string | null;
  localFingerprint: string | null;
  localNexusVersion: string | null;
  links: PeerLink[];
  invites: PeerInvite[];
  sharedThreadsByNode: Record<string, PeerSharedThread[]>;
  loading: boolean;
  error: string | null;
  ready: boolean;
};

function emptyPeerLinksState(
  scopeId: string,
  loading: boolean,
  error: string | null = null,
): PeerLinksState {
  return {
    scopeId,
    localNode: null,
    localOwnerName: null,
    localFingerprint: null,
    localNexusVersion: null,
    links: [],
    invites: [],
    sharedThreadsByNode: {},
    loading,
    error,
    ready: false,
  };
}

function fencePeerLinksApi(
  rawApi: PeerLinksApi,
  isCurrent: () => boolean,
  isReady?: () => boolean,
): PeerLinksApi {
  const guardRead = <Args extends unknown[], Result>(
    fn: (...args: Args) => Promise<Result>,
  ): ((...args: Args) => Promise<Result>) => {
    return async (...args: Args): Promise<Result> => {
      if (!isCurrent()) {
        throw new Error("Peer links scope changed; request cancelled");
      }
      const result = await fn(...args);
      if (!isCurrent()) {
        throw new Error("Peer links scope changed; discard stale result");
      }
      return result;
    };
  };
  const guardMutation = <Args extends unknown[], Result>(
    fn: (...args: Args) => Promise<Result>,
  ): ((...args: Args) => Promise<Result>) => {
    return async (...args: Args): Promise<Result> => {
      if (!isCurrent()) {
        throw new Error("Peer links scope changed; request cancelled");
      }
      if (isReady && !isReady()) {
        throw new Error("Peer links scope is not ready; mutation refused");
      }
      const result = await fn(...args);
      if (!isCurrent()) {
        throw new Error("Peer links scope changed; discard stale result");
      }
      return result;
    };
  };
  return {
    listLinks: guardRead(rawApi.listLinks),
    getLinkDetail: guardRead(rawApi.getLinkDetail),
    upsertLink: guardMutation(rawApi.upsertLink),
    removeLink: guardMutation(rawApi.removeLink),
    approveLink: guardMutation(rawApi.approveLink),
    refuseLink: guardMutation(rawApi.refuseLink),
    listInvites: guardRead(rawApi.listInvites),
    createInvite: guardMutation(rawApi.createInvite),
    revokeInvite: guardMutation(rawApi.revokeInvite),
    previewInvite: guardRead(rawApi.previewInvite),
    acceptInvite: guardMutation(rawApi.acceptInvite),
    setVisibility: guardMutation(rawApi.setVisibility),
    listSharedThreads: guardRead(rawApi.listSharedThreads),
    shareThread: guardMutation(rawApi.shareThread),
    unshareThread: guardMutation(rawApi.unshareThread),
    getSessionPresence: guardRead(rawApi.getSessionPresence),
    getSessionHitlStatus: guardRead(rawApi.getSessionHitlStatus),
  };
}

export function usePeerLinks(
  backend: PeerLinksBackend,
  gatewayUrl?: string | null,
  scopeKey?: string | null,
) {
  const cleanGateway = gatewayUrl?.trim() || null;
  const cleanScope = normalizeScopeKey(scopeKey);
  const [cacheGeneration, setCacheGeneration] = useState(() => peerLinksCacheEpoch);
  const activeCacheEpoch = Math.max(cacheGeneration, peerLinksCacheEpoch);
  const currentScopeId = `${cleanGateway ?? ""}\x1f${cleanScope}\x1f${activeCacheEpoch}`;
  const [state, setState] = useState<PeerLinksState>(() =>
    emptyPeerLinksState(currentScopeId, Boolean(cleanGateway)),
  );
  const visibleState =
    state.scopeId === currentScopeId
      ? state
      : emptyPeerLinksState(currentScopeId, Boolean(cleanGateway));

  const epochRef = useRef(0);
  const mountedRef = useRef(true);
  const activeScopeRef = useRef<{
    gatewayUrl: string | null;
    scopeKey: string;
    scopeId: string;
  }>({
    gatewayUrl: cleanGateway,
    scopeKey: cleanScope,
    scopeId: currentScopeId,
  });
  activeScopeRef.current = {
    gatewayUrl: cleanGateway,
    scopeKey: cleanScope,
    scopeId: currentScopeId,
  };
  const readyScopeRef = useRef<string | null>(
    visibleState.ready ? visibleState.scopeId : null,
  );
  readyScopeRef.current = visibleState.ready ? visibleState.scopeId : null;

  useEffect(() => {
    mountedRef.current = true;
    const onCache = () => {
      setCacheGeneration((prev) =>
        prev !== peerLinksCacheEpoch ? peerLinksCacheEpoch : prev,
      );
    };
    peerLinksCacheListeners.add(onCache);
    setCacheGeneration((prev) =>
      prev !== peerLinksCacheEpoch ? peerLinksCacheEpoch : prev,
    );
    return () => {
      mountedRef.current = false;
      peerLinksCacheListeners.delete(onCache);
    };
  }, []);

  const refresh = useCallback(async () => {
    const requestEpoch = ++epochRef.current;
    const requestScopeId = currentScopeId;
    const requestGateway = cleanGateway;
    const requestScopeKey = cleanScope;
    const isCurrent = () =>
      mountedRef.current &&
      requestEpoch === epochRef.current &&
      activeScopeRef.current.scopeId === requestScopeId &&
      currentPeerLinksScopeId(requestGateway, requestScopeKey) === requestScopeId;

    if (!requestGateway) {
      readyScopeRef.current = null;
      setState(emptyPeerLinksState(requestScopeId, false));
      return;
    }
    const rawApi = createPeerLinksApi(backend, requestGateway);
    setState((prev) =>
      prev.scopeId === requestScopeId
        ? { ...prev, loading: true, error: null }
        : emptyPeerLinksState(requestScopeId, true),
    );
    try {
      const [linksRes, invitesRes] = await Promise.all([
        rawApi.listLinks(),
        rawApi.listInvites().catch(() => ({ node: null, invites: [] })),
      ]);
      if (!isCurrent()) return;
      const links = Array.isArray(linksRes.links) ? linksRes.links : [];
      publishPeerLinksCache(requestGateway, links, requestScopeKey);
      // Peer grants were retired in Nexus 0.2.2 (410 peer_grants_retired); only
      // shared-thread mappings remain per link.
      const threadEntries = await Promise.all(
        links.map(async (link) => {
          const threadsRes = await rawApi
            .listSharedThreads(link.node)
            .catch(() => ({ node: link.node, threads: [] }));
          return {
            node: link.node,
            threads: Array.isArray(threadsRes.threads) ? threadsRes.threads : [],
          };
        }),
      );
      if (!isCurrent()) return;
      const sharedThreadsByNode: Record<string, PeerSharedThread[]> = {};
      for (const entry of threadEntries) {
        sharedThreadsByNode[entry.node] = entry.threads;
      }
      readyScopeRef.current = requestScopeId;
      setState({
        scopeId: requestScopeId,
        localNode: linksRes.node ?? invitesRes.node ?? null,
        localOwnerName: linksRes.ownerName ?? null,
        localFingerprint: linksRes.fingerprint ?? null,
        localNexusVersion: cleanNexusVersion(linksRes.localNexusVersion),
        links,
        invites: Array.isArray(invitesRes.invites) ? invitesRes.invites : [],
        sharedThreadsByNode,
        loading: false,
        error: null,
        ready: true,
      });
    } catch (error) {
      if (!isCurrent()) return;
      readyScopeRef.current = null;
      setState(
        emptyPeerLinksState(requestScopeId, false, formatPeerLinkError(error)),
      );
    }
  }, [backend, cleanGateway, cleanScope, currentScopeId]);

  useEffect(() => {
    void refresh();
    return () => {
      epochRef.current += 1;
    };
  }, [refresh]);

  const api = useMemo(() => {
    const capturedScopeId = currentScopeId;
    const capturedGateway = cleanGateway;
    const capturedScopeKey = cleanScope;
    const rawApi = createPeerLinksApi(backend, cleanGateway);
    const isScopeCurrent = () =>
      mountedRef.current &&
      activeScopeRef.current.scopeId === capturedScopeId &&
      currentPeerLinksScopeId(capturedGateway, capturedScopeKey) === capturedScopeId;
    const isScopeReady = () =>
      isScopeCurrent() && readyScopeRef.current === capturedScopeId;
    return fencePeerLinksApi(rawApi, isScopeCurrent, isScopeReady);
  }, [backend, cleanGateway, cleanScope, currentScopeId]);

  return {
    ...visibleState,
    api,
    refresh,
  };
}
