import { useMemo } from "react";

import { getSubscriptionUsage, listProviders } from "@/transport/bridge/providerBridge";
import type { ProviderPort } from "@/ports";

export function useProviderPort(): ProviderPort {
  return useMemo(
    () => ({
      getSubscriptionUsage,
      listProviders,
    }),
    [],
  );
}
