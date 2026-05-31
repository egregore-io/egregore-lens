import { useMemo } from "react";

import type { AppChromePort } from "@/ports/AppChromePort";
import { useWorkspace } from "@/workspace/WorkspaceProvider";

export function useAppChromePort(): AppChromePort {
  const { activeProfile, activeSessionMeta, snapshot } = useWorkspace();
  const sessionCycle = preferredNumber(
    activeSessionMeta?.current_cycle,
    snapshot?.episode,
  );

  return useMemo(
    () => ({
      activeProfileName: activeProfile?.bundle.name ?? null,
      sessionCycle,
    }),
    [activeProfile, sessionCycle],
  );
}

function preferredNumber(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  if (typeof a === "number" && Number.isFinite(a)) return a;
  if (typeof b === "number" && Number.isFinite(b)) return b;
  return null;
}
