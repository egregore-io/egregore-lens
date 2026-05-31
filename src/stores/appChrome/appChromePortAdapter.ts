import { useMemo } from "react";

import type { AppChromePort } from "@/ports/AppChromePort";
import { useProfilePort } from "@/stores/profiles";
import { useSessionChromePort } from "@/stores/sessionChrome";

export function useAppChromePort(): AppChromePort {
  const { activeProfile } = useProfilePort();
  const { activeSessionMeta, sessionEpisode } = useSessionChromePort();
  const sessionCycle = preferredNumber(
    activeSessionMeta?.current_cycle,
    sessionEpisode,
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
