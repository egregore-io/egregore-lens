import { useEffect } from "react";
import type { WaitingAgentRequest, WaitingAgentSource } from "@/ports/attention";
import {
  useLensRuntime,
  type LensRuntimeContract,
  type PendingPluginToolPermissionRequest,
  type ResolvePluginToolPermissionArgs,
} from "@/runtime";
import { registerWaitingAgentSource } from "./index";

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const EMPTY_REQUESTS: readonly WaitingAgentRequest[] = [];

const pendingById = new Map<string, PendingPluginToolPermissionRequest>();
const answeringIds = new Set<string>();
const storeListeners = new Set<() => void>();

function notifyStore(): void {
  for (const listener of storeListeners) {
    listener();
  }
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parsePendingPluginToolPermission(
  raw: Record<string, unknown>,
): PendingPluginToolPermissionRequest | null {
  const requestId = asNonEmptyString(raw.requestId);
  const agentId = asNonEmptyString(raw.agentId);
  const agentName = asNonEmptyString(raw.agentName);
  const pluginId = asNonEmptyString(raw.pluginId);
  const toolName = asNonEmptyString(raw.toolName);
  const title = asNonEmptyString(raw.title) ?? toolName;
  const resourceScope = asNonEmptyString(raw.resourceScope);
  const createdAtMs = asFiniteNumber(raw.createdAtMs);
  const expiresAtMs = asFiniteNumber(raw.expiresAtMs);
  if (
    !requestId ||
    !agentId ||
    !agentName ||
    !pluginId ||
    !toolName ||
    !title ||
    !resourceScope ||
    createdAtMs === null ||
    expiresAtMs === null
  ) {
    return null;
  }
  const effect =
    raw.effect === "read" || raw.effect === "write" || raw.effect === "destructive"
      ? raw.effect
      : "write";
  const origin = raw.origin === "remote" ? "remote" : "local";
  return {
    requestId,
    agentId,
    agentName,
    sessionId: asNonEmptyString(raw.sessionId),
    origin,
    pluginId,
    toolName,
    title,
    description: typeof raw.description === "string" ? raw.description : "",
    effect,
    resourceScope,
    argumentsPreview: typeof raw.argumentsPreview === "string" ? raw.argumentsPreview : "",
    createdAtMs,
    expiresAtMs,
  };
}

export function projectIdFromToolScope(resourceScope: string): string | null {
  if (!resourceScope.startsWith("mcp:")) return null;
  const parts = resourceScope.slice(4).split("/");
  if (parts.length < 3) return null;
  const seg = parts[2]?.trim() ?? "";
  if (!seg || seg === "_" || seg === "*") return null;
  return seg;
}

function pruneExpired(nowMs: number = Date.now()): boolean {
  let removed = false;
  for (const [id, req] of pendingById) {
    if (req.expiresAtMs <= nowMs) {
      pendingById.delete(id);
      answeringIds.delete(id);
      removed = true;
    }
  }
  return removed;
}

function sameRequest(
  a: PendingPluginToolPermissionRequest,
  b: PendingPluginToolPermissionRequest,
): boolean {
  return (
    a.requestId === b.requestId &&
    a.agentId === b.agentId &&
    a.agentName === b.agentName &&
    a.sessionId === b.sessionId &&
    a.origin === b.origin &&
    a.pluginId === b.pluginId &&
    a.toolName === b.toolName &&
    a.title === b.title &&
    a.description === b.description &&
    a.effect === b.effect &&
    a.resourceScope === b.resourceScope &&
    a.argumentsPreview === b.argumentsPreview &&
    a.createdAtMs === b.createdAtMs &&
    a.expiresAtMs === b.expiresAtMs
  );
}

/** Ingest an out-of-band `plugin_tool_permission_requested` AG-UI event. */
export function ingestPluginToolPermissionRequested(
  payload: Record<string, unknown>,
  nowMs: number = Date.now(),
): void {
  const parsed = parsePendingPluginToolPermission(payload);
  if (!parsed || parsed.expiresAtMs <= nowMs) return;
  const existing = pendingById.get(parsed.requestId);
  if (existing && sameRequest(existing, parsed)) return;
  pendingById.set(parsed.requestId, parsed);
  notifyStore();
}

/** Ingest an out-of-band `plugin_tool_permission_resolved` AG-UI event. */
export function ingestPluginToolPermissionResolved(
  payload: Record<string, unknown>,
): void {
  const requestId = asNonEmptyString(payload.requestId);
  if (!requestId) return;
  const removed = pendingById.delete(requestId);
  const cleared = answeringIds.delete(requestId);
  if (removed || cleared) {
    notifyStore();
  }
}

/** Replace store state with an authoritative list from `plugins.tools_pending_permissions`. */
function reconcileAuthoritativePending(
  requests: readonly PendingPluginToolPermissionRequest[],
  nowMs: number = Date.now(),
): void {
  const next = new Map<string, PendingPluginToolPermissionRequest>();
  for (const item of requests) {
    const parsed = parsePendingPluginToolPermission(
      item as unknown as Record<string, unknown>,
    );
    if (parsed && parsed.expiresAtMs > nowMs) {
      next.set(parsed.requestId, parsed);
    }
  }
  let changed = next.size !== pendingById.size;
  if (!changed) {
    for (const [id, req] of next) {
      const prev = pendingById.get(id);
      if (!prev || !sameRequest(prev, req)) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) return;
  pendingById.clear();
  for (const [id, req] of next) {
    pendingById.set(id, req);
  }
  for (const id of [...answeringIds]) {
    if (!pendingById.has(id)) {
      answeringIds.delete(id);
    }
  }
  notifyStore();
}

/** Reset module state (tests only). */
export function resetPluginToolPermissionsForTests(): void {
  pendingById.clear();
  answeringIds.clear();
  notifyStore();
}

function isAlreadySettledError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /not found|already settled|expired/i.test(msg);
}

/**
 * Create a `WaitingAgentSource` that projects live plugin/MCP tool permission
 * prompts into Lens's existing HITL queue (`WaitingAgentToast`, `Needs you`,
 * `ProjectsNeedsBadge`) and resolves them via `plugins.tools_permission_resolve`.
 */
export function createPluginToolPermissionWaitingSource(
  runtime: Pick<LensRuntimeContract, "plugins">,
  options: { pollIntervalMs?: number; now?: () => number } = {},
): WaitingAgentSource {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const listeners = new Set<() => void>();
  let snapshot: readonly WaitingAgentRequest[] = EMPTY_REQUESTS;
  const cache = new Map<
    string,
    { raw: PendingPluginToolPermissionRequest; answering: boolean; projected: WaitingAgentRequest }
  >();
  let inFlight = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let unsubStore: (() => void) | null = null;

  const resolveRequest = async (args: ResolvePluginToolPermissionArgs): Promise<void> => {
    const resolver = runtime.plugins?.resolveToolPermission;
    if (!resolver) {
      throw new Error("Plugin tool permission resolver is unavailable in this runtime.");
    }
    answeringIds.add(args.requestId);
    notifyStore();
    try {
      await resolver(args);
      pendingById.delete(args.requestId);
    } catch (error) {
      if (isAlreadySettledError(error)) {
        pendingById.delete(args.requestId);
      }
      throw error;
    } finally {
      answeringIds.delete(args.requestId);
      notifyStore();
    }
  };

  const project = (req: PendingPluginToolPermissionRequest): WaitingAgentRequest => {
    const answering = answeringIds.has(req.requestId);
    const cached = cache.get(req.requestId);
    if (cached && cached.answering === answering && sameRequest(cached.raw, req)) {
      return cached.projected;
    }
    const projectId = projectIdFromToolScope(req.resourceScope);
    const key = `plugin-tool:${req.requestId}`;
    const detail = `${req.toolName} · ${req.resourceScope}`;
    const instructions = req.description
      ? `${req.agentName} wants to run ${req.toolName} (${req.resourceScope}). ${req.description}`
      : `${req.agentName} wants to run ${req.toolName} (${req.resourceScope}).`;
    const projected: WaitingAgentRequest = {
      key,
      kind: "permission",
      title: `${req.title} (${req.resourceScope})`,
      agent: {
        name: req.agentName,
        seed: req.agentId,
        harnessLabel: req.origin === "remote" ? "Remote MCP" : "MCP",
        harnessMark: "mcp",
      },
      projectId,
      openedAtMs: req.createdAtMs,
      lastMessage: req.argumentsPreview || req.description || detail,
      quickActions: { allow: "allow", deny: "deny" },
      control: {
        id: req.requestId,
        key,
        purpose: "plugin_tool_permission",
        targetId: req.pluginId,
        sessionId: req.sessionId,
        audience: "user",
        instructions,
        allowedActions: ["allow", "deny"],
        metadata: {
          requestId: req.requestId,
          agentId: req.agentId,
          pluginId: req.pluginId,
          toolName: req.toolName,
          effect: req.effect,
          resourceScope: req.resourceScope,
          argumentsPreview: req.argumentsPreview,
        },
        placement: "dock",
        resolution: null,
        answering,
        presentation: {
          kind: "permission",
          kicker:
            req.effect === "destructive"
              ? "Destructive plugin tool"
              : "Plugin tool permission",
          title: req.title,
          detail,
          actionLabels: { allow: "Allow once", deny: "Deny" },
          actionTones: { allow: "primary", deny: "danger" },
          deadlineAtMs: req.expiresAtMs,
        },
        async respond(action) {
          const decision = action === "allow" ? "allow" : "deny";
          await resolveRequest({
            requestId: req.requestId,
            decision,
            remember: "once",
          });
        },
      },
      ruleOffer: {
        requestId: req.requestId,
        projectId: projectId ?? req.resourceScope,
        toolId: req.toolName,
        actionDigest: req.resourceScope,
        commandLabel: req.toolName,
        async confirm() {
          try {
            await resolveRequest({
              requestId: req.requestId,
              decision: "allow",
              remember: "always",
            });
            return { status: "answered", ruleSaved: true };
          } catch (error) {
            if (isAlreadySettledError(error)) {
              return { status: "already_settled", ruleSaved: false };
            }
            return { status: "unavailable", ruleSaved: false };
          }
        },
      },
    };
    cache.set(req.requestId, { raw: req, answering, projected });
    return projected;
  };

  const rebuild = () => {
    pruneExpired(now());
    const ordered = [...pendingById.values()].sort(
      (a, b) => a.createdAtMs - b.createdAtMs || a.requestId.localeCompare(b.requestId),
    );
    const liveIds = new Set(ordered.map((r) => r.requestId));
    for (const id of [...cache.keys()]) {
      if (!liveIds.has(id)) cache.delete(id);
    }
    const next = ordered.length ? ordered.map(project) : EMPTY_REQUESTS;
    if (
      next.length === snapshot.length &&
      next.every((item, idx) => item === snapshot[idx])
    ) {
      return;
    }
    snapshot = next;
    for (const listener of listeners) {
      listener();
    }
  };

  const poll = async () => {
    if (inFlight) return;
    const listPending = runtime.plugins?.listPendingToolPermissions;
    if (!listPending) {
      if (pruneExpired(now())) notifyStore();
      return;
    }
    inFlight = true;
    try {
      const result = await listPending();
      const rows = Array.isArray(result?.requests) ? result.requests : [];
      reconcileAuthoritativePending(rows, now());
    } catch {
      // Transient backend unavailability: keep existing entries except expired ones.
      if (pruneExpired(now())) notifyStore();
    } finally {
      inFlight = false;
    }
  };

  const start = () => {
    if (unsubStore !== null) return;
    const handleStoreChange = () => rebuild();
    storeListeners.add(handleStoreChange);
    unsubStore = () => {
      storeListeners.delete(handleStoreChange);
      unsubStore = null;
    };
    rebuild();
    void poll();
    if (pollIntervalMs > 0) {
      timer = setInterval(() => {
        void poll();
      }, pollIntervalMs);
    }
  };

  const stop = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    unsubStore?.();
  };

  return {
    getSnapshot() {
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        start();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stop();
        }
      };
    },
  };
}

/** Mount the live plugin/MCP tool permission bridge into Lens's Waiting Agent queue. */
export function usePluginToolPermissionWaitingSource(enabled: boolean): void {
  const runtime = useLensRuntime();
  useEffect(() => {
    if (!enabled) return;
    if (!runtime.plugins?.listPendingToolPermissions || !runtime.plugins?.resolveToolPermission) {
      return;
    }
    const source = createPluginToolPermissionWaitingSource(runtime);
    return registerWaitingAgentSource(source);
  }, [enabled, runtime]);
}
