import { useMemo } from "react";

import type { AppChromePort } from "@/ports";
import { useProfilePort } from "@/stores/ai/profiles";
import { useSessionChromePort } from "@/stores/session/sessionChrome";

export function useAppChromePort(): AppChromePort {
  const { activeProfile } = useProfilePort();
  const { activeSessionMeta, sessionEpisode } = useSessionChromePort();
  const sessionCycle = preferredNumber(
    activeSessionMeta?.current_cycle,
    sessionEpisode,
  );

  const sessionTitle = activeSessionMeta?.title?.trim() || null;

  return useMemo(
    () => ({
      activeProfileName: activeProfile?.bundle.name ?? null,
      sessionCycle,
      sessionTitle,
    }),
    [activeProfile, sessionCycle, sessionTitle],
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
