import { useEffect, useRef, useState } from "react";
import type { PluginContext } from "../plugin-api";

export type AutoApproveScope = { gatewayUrl: string; agentId: string; sessionId: string; node?: string };
type State = { enabled: boolean; revision: number };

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

/** Quiet header status reader: tracks whether auto-approve is enabled for the exact lane. */
export function useAgentAutoApproveEnabled(
  ctx: Pick<PluginContext, "backend" | "events"> | null | undefined,
  scope: AutoApproveScope | null,
  scopeKey?: string,
): boolean {
  const gatewayUrl = scope?.gatewayUrl ?? "";
  const agentId = scope?.agentId ?? "";
  const sessionId = scope?.sessionId ?? "";
  const node = scope?.node;
  const active = Boolean(ctx?.backend && gatewayUrl && agentId && sessionId);
  const [enabled, setEnabled] = useState(false);
  const revisionSeen = useRef(-1);

  useEffect(() => {
    if (!active || !ctx?.backend) {
      setEnabled(false);
      revisionSeen.current = -1;
      return;
    }
    let cancelled = false;
    revisionSeen.current = -1;
    setEnabled(false);
    const currentScope: AutoApproveScope = {
      gatewayUrl,
      agentId,
      sessionId,
      ...(node ? { node } : {}),
    };

    const off = ctx.events?.on<{ kind?: string; revision?: number }>("hook-requests", (event) => {
      const revision = event?.revision;
      if (
        event?.kind !== "auto-approve-reset" ||
        typeof revision !== "number" ||
        !Number.isSafeInteger(revision) ||
        revision <= revisionSeen.current
      ) {
        return;
      }
      revisionSeen.current = revision;
      if (!cancelled) setEnabled(false);
    });

    const onChanged = (event: Event) => {
      if (!(event instanceof CustomEvent) || !event.detail) return;
      const detail = event.detail as AutoApproveChangedDetail;
      if (!sameScope(detail.scope, currentScope)) return;
      if (detail.revision < revisionSeen.current) return;
      revisionSeen.current = detail.revision;
      if (!cancelled) setEnabled(detail.enabled === true);
    };
    if (typeof window !== "undefined") {
      window.addEventListener(AUTO_APPROVE_CHANGED_EVENT, onChanged);
    }

    void ctx.backend
      .invoke<State>("agent_auto_approve_get", currentScope, { read: true })
      .then(
        (state) => {
          if (cancelled || !state || typeof state.enabled !== "boolean") return;
          if (typeof state.revision === "number" && state.revision >= revisionSeen.current) {
            revisionSeen.current = state.revision;
            setEnabled(state.enabled);
          }
        },
        () => {
          if (!cancelled) setEnabled(false);
        },
      );

    return () => {
      cancelled = true;
      off?.();
      if (typeof window !== "undefined") {
        window.removeEventListener(AUTO_APPROVE_CHANGED_EVENT, onChanged);
      }
    };
  }, [active, ctx, gatewayUrl, agentId, sessionId, node, scopeKey]);

  return active && enabled;
}

export function AgentAutoApprove({ ctx, scope }: { ctx: PluginContext; scope: AutoApproveScope }) {
  const { gatewayUrl, agentId, sessionId, node } = scope;
  const [setting, setSetting] = useState<State | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const operation = useRef(0);
  const revisionSeen = useRef(-1);

  useEffect(() => {
    const load = ++operation.current;
    revisionSeen.current = -1;
    setSetting(null);
    setBusy(false);
    setFailed(false);
    const currentScope: AutoApproveScope = {
      gatewayUrl,
      agentId,
      sessionId,
      ...(node ? { node } : {}),
    };
    const off = ctx.events?.on<{ kind?: string; revision?: number }>("hook-requests", (event) => {
      const revision = event?.revision;
      if (event?.kind !== "auto-approve-reset" || typeof revision !== "number" ||
          !Number.isSafeInteger(revision) || revision <= revisionSeen.current) return;
      revisionSeen.current = revision;
      ++operation.current;
      setBusy(false);
      setFailed(false);
      setSetting({ enabled: false, revision });
    });
    const onChanged = (event: Event) => {
      if (!(event instanceof CustomEvent) || !event.detail) return;
      const detail = event.detail as AutoApproveChangedDetail;
      if (!sameScope(detail.scope, currentScope)) return;
      if (detail.revision < revisionSeen.current) return;
      revisionSeen.current = detail.revision;
      setSetting({ enabled: detail.enabled === true, revision: detail.revision });
    };
    if (typeof window !== "undefined") {
      window.addEventListener(AUTO_APPROVE_CHANGED_EVENT, onChanged);
    }
    void ctx.backend.invoke<State>(
      "agent_auto_approve_get", { gatewayUrl, agentId, sessionId, node }, { read: true },
    ).then((state) => {
      if (operation.current === load) {
        revisionSeen.current = state.revision;
        setSetting(state);
      }
    }, () => {
      if (operation.current === load) setFailed(true);
    });
    return () => {
      ++operation.current;
      off?.();
      if (typeof window !== "undefined") {
        window.removeEventListener(AUTO_APPROVE_CHANGED_EVENT, onChanged);
      }
    };
  }, [ctx, gatewayUrl, agentId, sessionId, node]);

  if (!setting && !failed) return null;
  return (
    <div className="nx-auto-approve-setting" data-testid="nexus-agent-auto-approve-setting">
      <label
        className="nx-auto-approve-label"
        title="Lets Lens choose Allow once for this agent while connected. Resets when Gateway authority changes or Lens closes."
      >
        <input
          type="checkbox"
          checked={setting?.enabled === true}
          disabled={busy || !setting}
          onChange={(event) => {
            if (!setting) return;
            const write = ++operation.current;
            setBusy(true);
            setFailed(false);
            void ctx.backend.invoke<State>("agent_auto_approve_set", {
              gatewayUrl, agentId, sessionId, node,
              enabled: event.currentTarget.checked, revision: setting.revision,
            }).then((state) => {
              if (operation.current === write) {
                revisionSeen.current = state.revision;
                setSetting(state);
                broadcastAutoApproveChanged({ gatewayUrl, agentId, sessionId, node }, state);
              }
            }, () => {
              if (operation.current === write) setFailed(true);
            }).finally(() => {
              if (operation.current === write) setBusy(false);
            });
          }}
        />{" "}
        Auto-approve permission requests
      </label>
      {failed && <span role="status" className="nx-auto-approve-error">Auto-approve setting unavailable</span>}
    </div>
  );
}
