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

export function AgentAutoApprove({ ctx, scope, compact }: { ctx: PluginContext; scope: AutoApproveScope; compact?: boolean }) {
  const { gatewayUrl, agentId, sessionId, node } = scope;
  const [setting, setSetting] = useState<State | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const operation = useRef(0);
  const revisionSeen = useRef(-1);

  useEffect(() => {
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
    function refresh() {
      const load = ++operation.current;
      void ctx.backend.invoke<State>("agent_auto_approve_get", currentScope, { read: true }).then(state => {
        if (operation.current !== load) return;
        if (!state || typeof state.enabled !== "boolean" || !Number.isSafeInteger(state.revision)
            || state.revision < revisionSeen.current) {
          setFailed(true);
          return;
        }
        revisionSeen.current = state.revision;
        setSetting(state);
      }, () => {
        if (operation.current === load) setFailed(true);
      });
    }
    const off = ctx.events?.on<{ kind?: string; revision?: number }>("hook-requests", (event) => {
      const revision = event?.revision;
      if (event?.kind !== "auto-approve-reset" || typeof revision !== "number" ||
          !Number.isSafeInteger(revision) || revision <= revisionSeen.current) return;
      revisionSeen.current = revision;
      setBusy(false);
      setFailed(false);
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
      setFailed(false);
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

  if (!setting && !failed) return null;
  return (
    <div className="nx-auto-approve-setting" data-testid="nexus-agent-auto-approve-setting">
      <label
        className="nx-auto-approve-label"
        title="Auto-approve permission requests for this agent in Nexus"
      >
        <input
          type="checkbox"
          role="switch"
          aria-label={compact ? "Auto-accept" : "Auto-approve permission requests"}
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
        />
      </label>
      {failed && <span role="status" className="nx-auto-approve-error">Auto-approve setting unavailable</span>}
    </div>
  );
}
