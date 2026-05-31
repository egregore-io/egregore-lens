import { useMemo } from "react";

import { getSubscriptionUsage, listProviders } from "@/lib/ipc";
import type { ProviderPort } from "@/ports/ProviderPort";

export function useProviderPort(): ProviderPort {
  return useMemo(
    () => ({
      getSubscriptionUsage,
      listProviders,
    }),
    [],
  );
}
