import { invokeBackend } from "@/runtime/transports/nativeBackend";
import type { UsageDashboard, UsageTransport } from "@/runtime/types/usage";

export const usageTransport: UsageTransport = {
  dashboard: () => invokeBackend<UsageDashboard>("usage.dashboard", {}),
  refresh: () => invokeBackend<UsageDashboard>("usage.refresh_dashboard", {}),
  setEnabled: (provider, enabled, slot = 1) =>
    invokeBackend<UsageDashboard>("usage.configure_monitor", { provider, enabled, slot }),
  setThresholds: (warn, alert) =>
    invokeBackend<UsageDashboard>("usage.configure_thresholds", { warn, alert }),
  addProfile: provider =>
    invokeBackend<UsageDashboard>("usage.add_capture_profile", { provider }),
  removeProfile: (provider, slot) =>
    invokeBackend<UsageDashboard>("usage.remove_capture_profile", { provider, slot }),
  redeem: request_id => invokeBackend<string>("usage.redeem_reset", { request_id, confirmed: true }),
};
