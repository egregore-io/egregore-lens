import { useEffect, useSyncExternalStore } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import { UsageStore } from "@/stores/usage/usageStore";
import type { UsageTransport } from "@/runtime/types/usage";
export { parseActiveProviderAgentsResult } from "@/runtime/types/usage";
export type { ActiveProviderAgent, ActiveProviderAgentsResult, UsageWindow, UsageAccount, UsageProvider, OAuthProvider, KeyProvider, SignInAttempt, ResetOutcome } from "@/runtime/types/usage";
export {
  USAGE_STRIP_STORAGE_KEY,
  saveUsageStripPreference,
  subscribeUsageStripPreference,
  useUsageStripPreference,
  type UsageStripAccountKey,
} from "@/stores/usage/usageStripPreferenceStore";

const stores = new WeakMap<UsageTransport, UsageStore>();
const unavailable = new UsageStore(null);

function useStore() {
  const api = useLensRuntimeOptional()?.usage;
  if (!api) return unavailable;
  let store = stores.get(api);
  if (!store) {
    store = new UsageStore(api);
    stores.set(api, store);
  }
  return store;
}

/** Keep threshold observations running across workbench navigation. */
export function UsageMonitorHost() {
  const store = useStore();
  useEffect(store.mount, [store]);
  return null;
}

export function useUsage() {
  const store = useStore();
  useEffect(store.mount, [store]);
  const view = useSyncExternalStore(store.subscribe, store.snapshot);
  return { ...view, refresh: store.refresh, setEnabled: store.setEnabled,
    setThresholds: store.setThresholds,
    addAccount: store.addAccount, removeAccount: store.removeAccount, renameAccount: store.renameAccount,
    beginSignIn: store.beginSignIn, completeSignIn: store.completeSignIn, cancelSignIn: store.cancelSignIn,
    connectKey: store.connectKey, redeemReset: store.redeemReset,
    listActiveAgents: store.listActiveAgents };
}
