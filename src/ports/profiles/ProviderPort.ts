import type { UsageResult } from "@/runtime/types/providers";
import type { ProviderGroup } from "@/lib/types";

export type ProviderCatalog = {
  groups: ProviderGroup[];
};

export type ProviderUsageResult = UsageResult;

export type ProviderPort = {
  listProviders(): Promise<ProviderCatalog>;
  getSubscriptionUsage(providerId?: string | null): Promise<ProviderUsageResult>;
};
