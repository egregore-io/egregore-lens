import { useMemo } from "react";

import type { ProviderPort } from "@/ports";
import { useLensRuntime } from "@/runtime";

export function useProviderPort(): ProviderPort {
  const runtime = useLensRuntime();

  return useMemo(
    () => ({
      getSubscriptionUsage: runtime.providers.getSubscriptionUsage,
      listProviders: runtime.providers.list,
    }),
    [runtime],
  );
}
