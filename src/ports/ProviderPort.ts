import type { UsageResult } from "@/transport/bridge/providerBridge";
import type { ProviderGroup } from "@/lib/types";

export type ProviderCatalog = {
  groups: ProviderGroup[];
};

export type ProviderUsageResult = UsageResult;

export type ProviderPort = {
  listProviders(): Promise<ProviderCatalog>;
  getSubscriptionUsage(providerId?: string | null): Promise<ProviderUsageResult>;
};
