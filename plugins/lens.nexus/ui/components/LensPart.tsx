import { useEffect, useSyncExternalStore, type ComponentType } from "react";
import { isLocalHttpGatewayUrl, LOCAL_BRIDGE_AUTHORITY } from "../bridgeAgents";
import type { NexusUi } from "../runtime";
import { isBridgeFeatureEnabled } from "../bridgeSwitches";

type Reason = "missing" | "disabled" | "old";
type Issue = { reason: Reason; bundled: boolean; nodeId?: string };
type Check = (requested?: Reason) => Promise<Issue | null>;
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
  let state: { issue?: Issue | null; busy?: boolean; failed?: boolean } = {};
  const source = () => ui.store.getSnapshot().status;
  const snapshot = () => state;
  function publish(next: typeof state) {
    state = next;
    for (const notify of listeners) notify();
  }
  async function refresh(reason?: Reason) {
    if (!check || state.busy) return;
    publish({ ...state, busy: true });
    try { publish({ issue: await check(reason) }); }
    catch { publish({ issue: state.issue ?? null, failed: true }); }
  }
  const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
  return function guard<P extends object>(View: ComponentType<P>): ComponentType<P> {
    if (!check || !isBridgeFeatureEnabled("agents")) return View;
    return function LocalNexus(props: P) {
      const { issue, busy, failed } = useSyncExternalStore(subscribe, snapshot);
      useEffect(() => {
        if (state.issue === undefined) void refresh();
        const onFocus = () => { if (state.issue || state.failed) void refresh(); };
        window.addEventListener("focus", onFocus);
        return () => window.removeEventListener("focus", onFocus);
      }, []);
      const status = useSyncExternalStore(ui.store.subscribe, source, source);
      const address = status?.gatewayUrl ?? status?.offlineGatewayUrl;
      if (issue === undefined) return <div role="status">Checking Nexus…</div>;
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
          {failed && <span> The change could not be confirmed.</span>}
        </span>
        {issue.bundled && <span className="nx-banner-actions">
          <button disabled={busy} onClick={() => void refresh(issue.reason)}>{action[issue.reason]}</button>
        </span>}
      </div>;
    };
  };
}
