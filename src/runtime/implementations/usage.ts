import { invokeBackend } from "@/runtime/transports/nativeBackend";
import { parseActiveProviderAgentsResult, type UsageDashboard, type UsageTransport } from "@/runtime/types/usage";

export const usageTransport: UsageTransport = {
  dashboard: () => invokeBackend<UsageDashboard>("usage.dashboard", {}),
  refresh: () => invokeBackend<UsageDashboard>("usage.refresh_dashboard", {}),
  setEnabled: (provider, enabled, slot = 1) =>
    invokeBackend<UsageDashboard>("usage.configure_monitor", { provider, enabled, slot }),
  setThresholds: (warn, alert) =>
    invokeBackend<UsageDashboard>("usage.configure_thresholds", { warn, alert }),
  addAccount: provider => invokeBackend("usage.add_account", {provider}),
  removeAccount: (provider, slot, accountVersion) =>
    invokeBackend("usage.remove_account", {provider, slot, account_version: accountVersion}),
  renameAccount: (provider, slot, label) =>
    invokeBackend("usage.rename_account", {provider, slot, label}),
  beginSignIn: (provider, slot) => invokeBackend("usage.begin_sign_in", {provider, slot}),
  completeSignIn: (provider, slot, loginId) =>
    invokeBackend("usage.complete_sign_in", {provider, slot, login_id: loginId}),
  cancelSignIn: (provider, slot, loginId) => invokeBackend("usage.cancel_sign_in", {provider, slot, login_id: loginId}),
  connectKey: (provider, slot, apiKey) => invokeBackend("usage.connect_key", {provider, slot, api_key: apiKey}),
  redeemReset: (slot, accountVersion, requestId) =>
    invokeBackend("usage.redeem_reset", {slot, account_version: accountVersion, request_id: requestId, confirmed: true}),
  listActiveAgents: async provider => {
    try {
      const result = await invokeBackend<unknown>("usage.active_agents", { provider });
      return parseActiveProviderAgentsResult(result);
    } catch {
      return { status: "unavailable", reason: "request_failed", agents: [] };
    }
  },
};
