import { useMemo } from "react";

import type { ProfilePort } from "@/ports";
import { useSessionStore } from "@/stores/session/sessions";

export function useProfilePort(): ProfilePort {
  const session = useSessionStore();

  return useMemo(
    () => ({
      activeProfile: session.activeProfile,
      profiles: session.profiles,
      refreshProfiles: session.actions.refreshProfiles,
      switchProfile: session.actions.switchProfile,
    }),
    [
      session.activeProfile,
      session.actions.refreshProfiles,
      session.actions.switchProfile,
      session.profiles,
    ],
  );
}
