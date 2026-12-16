import { useEffect, useRef, useState } from "react";
import type { PluginContext } from "../plugin-api";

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
export function useAgentAutoApprove(ctx: PluginContext, scope: AutoApproveScope) {
  const { gatewayUrl, agentId, sessionId, node } = scope;
  const [setting, setSetting] = useState<State | null>(null);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<AutoApproveIssue | null>(null);
  const operation = useRef(0);
  const revisionSeen = useRef(-1);

  useEffect(() => {
    revisionSeen.current = -1;
    setSetting(null);
    setBusy(false);
    setIssue(null);
    // The Gateway route is local to the chosen Gateway; a lane on another node has no setting here.
    if (node) {
      setIssue(REMOTE_UNSUPPORTED);
      return;
    }
    const currentScope: AutoApproveScope = {
      gatewayUrl,
      agentId,
      sessionId,
      ...(node ? { node } : {}),
    };
    function refresh() {
      const load = ++operation.current;
      void ctx.backend.invoke<State>("agent_auto_approve_get", currentScope, { read: true }).then(state => {
        if (operation.current !== load) return;
        if (!state || typeof state.enabled !== "boolean" || !Number.isSafeInteger(state.revision)
            || state.revision < revisionSeen.current) {
          setIssue(MALFORMED);
          return;
        }
        revisionSeen.current = state.revision;
        setSetting(state);
      }, (error: unknown) => {
        if (operation.current === load) setIssue(issueFrom(error, "read"));
      });
    }
    const off = ctx.events?.on<{ kind?: string; revision?: number }>("hook-requests", (event) => {
      const revision = event?.revision;
      if (event?.kind !== "auto-approve-reset" || typeof revision !== "number" ||
          !Number.isSafeInteger(revision) || revision <= revisionSeen.current) return;
      revisionSeen.current = revision;
      setBusy(false);
      setIssue(null);
      setSetting(null);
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
      setSetting({ enabled: detail.enabled === true, revision: detail.revision });
    };
    if (typeof window !== "undefined") {
      window.addEventListener(AUTO_APPROVE_CHANGED_EVENT, onChanged);
    }
    refresh();
    return () => {
      ++operation.current;
      off?.();
      if (typeof window !== "undefined") {
        window.removeEventListener(AUTO_APPROVE_CHANGED_EVENT, onChanged);
      }
    };
  }, [ctx, gatewayUrl, agentId, sessionId, node]);

  const set = (enabled: boolean) => {
    if (!setting) return;
    const write = ++operation.current;
    setBusy(true);
    setIssue(null);
    void ctx.backend.invoke<State>("agent_auto_approve_set", {
      gatewayUrl, agentId, sessionId, node,
      enabled, revision: setting.revision,
    }).then((state) => {
      if (operation.current === write) {
        revisionSeen.current = state.revision;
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
