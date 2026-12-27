import { useEffect, useRef, useState } from "react";
import type { PluginContext } from "../plugin-api";
import {
  getAutoApproveWarmCache,
  invalidateAutoApproveCache,
  setAutoApproveWarmEntry,
  subscribeAutoApproveInvalidation,
  WARM_UI_CACHE_TTL_MS,
} from "../warmUiCache";

export type AutoApproveScope = { gatewayUrl: string; agentId: string; sessionId: string; node?: string };
type State = { enabled: boolean; revision: number };

/** Why the setting cannot be shown: unsupported is a fact about the agent (muted),
 * forbidden and failed are real refusals or faults (error). */
export type AutoApproveIssue = { kind: "unsupported" | "forbidden" | "failed"; text: string };

const REMOTE_UNSUPPORTED: AutoApproveIssue = {
  kind: "unsupported",
  text: "Not available for agents on another machine",
};

function issueFrom(error: unknown, action: "read" | "change"): AutoApproveIssue {
  const message = error && typeof error === "object" && "message" in error
    ? String((error as { message?: unknown }).message ?? "")
    : String(error ?? "");
  if (message.includes("permissions_forbidden") || /\b403\b/.test(message)) {
    return { kind: "forbidden", text: "Gateway refused access to the auto-approve setting" };
  }
  if (message.includes("needs a local agent")) return REMOTE_UNSUPPORTED;
  return { kind: "failed", text: `Could not ${action} the auto-approve setting on the Gateway` };
}

const MALFORMED: AutoApproveIssue = {
  kind: "failed",
  text: "Could not read the auto-approve setting on the Gateway",
};

const AUTO_APPROVE_CHANGED_EVENT = "lens:nexus-agent-auto-approve-changed";

type AutoApproveChangedDetail = {
  scope: AutoApproveScope;
  enabled: boolean;
  revision: number;
};

const autoApproveResetBound = new WeakSet<PluginContext>();

function autoApproveScopeKey(scope: AutoApproveScope): string {
  return `${scope.gatewayUrl}\u0000${scope.agentId}\u0000${scope.sessionId}\u0000${scope.node ?? ""}`;
}

function getAutoApproveCache(ctx: PluginContext) {
  const cache = getAutoApproveWarmCache(ctx);
  if (!autoApproveResetBound.has(ctx) && typeof ctx.events?.on === "function") {
    autoApproveResetBound.add(ctx);
    ctx.events.on<{ kind?: string }>("hook-requests", (event) => {
      if (event?.kind === "auto-approve-reset") {
        invalidateAutoApproveCache(ctx);
      }
    });
  }
  return cache;
}

function setCachedAutoApprove(ctx: PluginContext, scope: AutoApproveScope, state: State): void {
  getAutoApproveCache(ctx);
  setAutoApproveWarmEntry(ctx, autoApproveScopeKey(scope), {
    enabled: state.enabled,
    revision: state.revision,
    cachedAtMs: Date.now(),
  });
}

function sameScope(a: AutoApproveScope | null | undefined, b: AutoApproveScope | null | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.gatewayUrl === b.gatewayUrl &&
    a.agentId === b.agentId &&
    a.sessionId === b.sessionId &&
    (a.node ?? null) === (b.node ?? null)
  );
}

function broadcastAutoApproveChanged(scope: AutoApproveScope, state: State): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<AutoApproveChangedDetail>(AUTO_APPROVE_CHANGED_EVENT, {
      detail: { scope, enabled: state.enabled, revision: state.revision },
    }),
  );
}

/** The per-session auto-approve setting (agent_auto_approve_get/_set), kept in
 * step with every other view of the same scope. */
export function useAgentAutoApprove(
  ctx: PluginContext | null | undefined,
  scope: AutoApproveScope | null | undefined,
) {
  const gatewayUrl = scope?.gatewayUrl ?? "";
  const agentId = scope?.agentId ?? "";
  const sessionId = scope?.sessionId ?? "";
  const node = scope?.node;
  const enabled = Boolean(scope && ctx?.backend);
  const cachedEntryInitial =
    !enabled || node || !scope || !ctx
      ? null
      : (getAutoApproveWarmCache(ctx).get(autoApproveScopeKey(scope)) ?? null);
  const cachedInitial: State | null = cachedEntryInitial
    ? { enabled: cachedEntryInitial.enabled, revision: cachedEntryInitial.revision }
    : null;
  const [setting, setSetting] = useState<State | null>(cachedInitial);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<AutoApproveIssue | null>(null);
  const operation = useRef(0);
  const revisionSeen = useRef(cachedInitial ? cachedInitial.revision : -1);

  useEffect(() => {
    if (!enabled || !ctx) {
      setSetting(null);
      setBusy(false);
      setIssue(null);
      return;
    }
    const activeCtx = ctx;
    const currentScope: AutoApproveScope = {
      gatewayUrl,
      agentId,
      sessionId,
      ...(node ? { node } : {}),
    };
    const cachedEntry = node
      ? null
      : (getAutoApproveCache(activeCtx).get(autoApproveScopeKey(currentScope)) ?? null);
    const cached: State | null = cachedEntry
      ? { enabled: cachedEntry.enabled, revision: cachedEntry.revision }
      : null;
    const cacheFresh =
      cachedEntry !== null && Date.now() - cachedEntry.cachedAtMs < WARM_UI_CACHE_TTL_MS;
    revisionSeen.current = cached ? cached.revision : -1;
    setSetting(cached);
    setBusy(false);
    setIssue(null);
    // The Gateway route is local to the chosen Gateway; a lane on another node has no setting here.
    if (node) {
      setIssue(REMOTE_UNSUPPORTED);
      return;
    }
    function refresh() {
      const load = ++operation.current;
      void activeCtx.backend.invoke<State>("agent_auto_approve_get", currentScope, { read: true }).then(state => {
        if (operation.current !== load) return;
        if (!state || typeof state.enabled !== "boolean" || !Number.isSafeInteger(state.revision)
            || state.revision < revisionSeen.current) {
          setIssue(MALFORMED);
          return;
        }
        revisionSeen.current = state.revision;
        setCachedAutoApprove(activeCtx, currentScope, state);
        setSetting(state);
      }, (error: unknown) => {
        if (operation.current === load) setIssue(issueFrom(error, "read"));
      });
    }
    const off = activeCtx.events?.on<{ kind?: string; revision?: number }>("hook-requests", (event) => {
      const revision = event?.revision;
      if (event?.kind !== "auto-approve-reset" || typeof revision !== "number" ||
          !Number.isSafeInteger(revision) || revision <= revisionSeen.current) return;
      getAutoApproveCache(activeCtx).delete(autoApproveScopeKey(currentScope));
      revisionSeen.current = revision;
      setBusy(false);
      setIssue(null);
      setSetting(null);
      refresh();
    });
    const offInvalidated = subscribeAutoApproveInvalidation(activeCtx, () => {
      refresh();
    });
    const onChanged = (event: Event) => {
      if (!(event instanceof CustomEvent) || !event.detail) return;
      const detail = event.detail as AutoApproveChangedDetail;
      if (!sameScope(detail.scope, currentScope)) return;
      if (detail.revision < revisionSeen.current) return;
      ++operation.current;
      setBusy(false);
      setIssue(null);
      revisionSeen.current = detail.revision;
      const next = { enabled: detail.enabled === true, revision: detail.revision };
      setCachedAutoApprove(activeCtx, currentScope, next);
      setSetting(next);
    };
    if (typeof window !== "undefined") {
      window.addEventListener(AUTO_APPROVE_CHANGED_EVENT, onChanged);
    }
    if (!cacheFresh) {
      refresh();
    }
    return () => {
      ++operation.current;
      off?.();
      offInvalidated();
      if (typeof window !== "undefined") {
        window.removeEventListener(AUTO_APPROVE_CHANGED_EVENT, onChanged);
      }
    };
  }, [ctx, enabled, gatewayUrl, agentId, sessionId, node]);

  const set = (nextEnabled: boolean) => {
    if (!setting || !enabled || !ctx) return;
    const write = ++operation.current;
    setBusy(true);
    setIssue(null);
    void ctx.backend.invoke<State>("agent_auto_approve_set", {
      gatewayUrl, agentId, sessionId, node,
      enabled: nextEnabled, revision: setting.revision,
    }).then((state) => {
      if (operation.current === write) {
        revisionSeen.current = state.revision;
        setCachedAutoApprove(ctx, { gatewayUrl, agentId, sessionId, ...(node ? { node } : {}) }, state);
        setSetting(state);
        broadcastAutoApproveChanged({ gatewayUrl, agentId, sessionId, node }, state);
      }
    }, (error: unknown) => {
      if (operation.current === write) setIssue(issueFrom(error, "change"));
    }).finally(() => {
      if (operation.current === write) setBusy(false);
    });
  };
  return { setting, busy, failed: issue !== null, issue, set };
}

export function AgentAutoApprove({ ctx, scope, compact }: { ctx: PluginContext; scope: AutoApproveScope; compact?: boolean }) {
  const { setting, busy, issue, set } = useAgentAutoApprove(ctx, scope);
  if (!setting && !issue) return null;
  const label = compact ? "Auto-accept" : "Auto-approve permission requests";
  return (
    <div className="nx-auto-approve-setting" data-testid="nexus-agent-auto-approve-setting">
      {setting ? (
        <label
          className="nx-auto-approve-label"
          title="Auto-approve permission requests for this agent in Nexus"
        >
          <span className="nx-agent-setting-text">{label}</span>
          <input
            type="checkbox"
            role="switch"
            checked={setting.enabled}
            disabled={busy}
            onChange={(event) => set(event.currentTarget.checked)}
          />
        </label>
      ) : (
        <div className="nx-auto-approve-label">
          <span className="nx-agent-setting-text">{label}</span>
        </div>
      )}
      {issue && (
        <span
          role="status"
          className={issue.kind === "unsupported" ? "nx-auto-approve-note" : "nx-auto-approve-error"}
          data-issue={issue.kind}
        >
          {issue.text}
        </span>
      )}
    </div>
  );
}
