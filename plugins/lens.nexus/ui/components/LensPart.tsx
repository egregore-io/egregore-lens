import { useEffect, useSyncExternalStore, type ComponentType } from "react";
import { isLocalHttpGatewayUrl, LOCAL_BRIDGE_AUTHORITY } from "../bridgeAgents";
import { attachPlainActionError } from "../lifecycleErrors";
import type { NexusUi } from "../runtime";
import { isBridgeFeatureEnabled } from "../bridgeSwitches";

type Reason = "missing" | "disabled" | "old";
type Issue = { reason: Reason; bundled: boolean; nodeId?: string };
type Check = (requested: Reason | undefined, accepted: () => void) => Promise<Issue | null>;
const action = { disabled: "Switch on", old: "Update", missing: "Install" };
const message = {
  missing: "The Lens part in Nexus is missing.",
  disabled: "The Lens part in Nexus is switched off.",
  old: "The Lens part in Nexus needs an update.",
};

// One check for all surfaces in this window. Never infer an uninstall from a socket error.
export function lensPartGate(ui: NexusUi) {
  const check = (window as { lensElectron?: { localPlugin?: Check } }).lensElectron?.localPlugin;
  const listeners = new Set<() => void>();
  let state: { issue?: Issue | null; busy?: boolean; accepted?: boolean } = {};
  const pending = { gatewayUrl: LOCAL_BRIDGE_AUTHORITY, nodeId: null, offlineGatewayUrl: null };
  const source = () => {
    const snapshot = ui.store.getSnapshot();
    return snapshot.status ?? (snapshot.awaitingLocalRoster ? pending : null);
  };
  const snapshot = () => state;
  function publish(next: typeof state) {
    state = next;
    for (const notify of listeners) notify();
  }
  async function refresh(reason?: Reason) {
    if (!check || state.busy) return;
    publish({ ...state, busy: true });
    try {
      const issue = await check(reason, () => publish({ ...state, accepted: true }));
      publish({ issue });
    } catch (error) {
      publish({ issue: state.issue ?? null });
      const message = reason ? "Nexus did not confirm the change." : "Lens could not check the local Nexus plugin.";
      ui.ctx.fail("nexus.local_plugin", attachPlainActionError(error, {
        summary: message, message, nextStep: "Check again.", retryLabel: "Check again",
        uncertain: !!reason, technicalDetail: error instanceof Error ? error.message : null,
      }, () => void refresh()));
    }
  }
  const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
  return function guard<P extends object>(View: ComponentType<P>): ComponentType<P> {
    if (!check || !isBridgeFeatureEnabled("agents")) return View;
    return function LocalNexus(props: P) {
      const { issue, busy, accepted } = useSyncExternalStore(subscribe, snapshot);
      const status = useSyncExternalStore(ui.store.subscribe, source, source);
      const address = status?.gatewayUrl ?? status?.offlineGatewayUrl;
      const bridge = address === LOCAL_BRIDGE_AUTHORITY;
      const candidate = bridge || isLocalHttpGatewayUrl(address);
      useEffect(() => {
        if (candidate && state.issue === undefined) void refresh();
      }, [candidate]);
      if (bridge && issue === undefined) return <div role="status">Checking Nexus…</div>;
      const node = status?.nodeId?.trim();
      const local = address === LOCAL_BRIDGE_AUTHORITY
        ? !node || node === issue?.nodeId
        : isLocalHttpGatewayUrl(address) && node && node === issue?.nodeId;
      if (!issue || !local) return <View {...props} />;
      return <div role="status" className="nx-banner">
        <span className="nx-banner-body">{message[issue.reason]}
          {!issue.bundled && <span> {issue.reason === "disabled"
            ? "Run nexus plugins enable lens on this computer."
            : "Use the Lens installer with the Nexus plugin, then reopen Lens."}</span>}
          {accepted && <span> Waiting for Nexus…</span>}
        </span>
        {issue.bundled && <span className="nx-banner-actions">
          <button disabled={busy} onClick={() => void refresh(issue.reason)}>{action[issue.reason]}</button>
        </span>}
      </div>;
    };
  };
}
