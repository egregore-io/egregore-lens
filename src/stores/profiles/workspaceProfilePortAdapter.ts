import { useMemo } from "react";

import type { ProfilePort } from "@/ports/ProfilePort";
import { useWorkspace } from "@/workspace/WorkspaceProvider";

export function useProfilePort(): ProfilePort {
  const { activeProfile, actions, profiles } = useWorkspace();

  return useMemo(
    () => ({
      activeProfile,
      profiles,
      refreshProfiles: actions.refreshProfiles,
      switchProfile: actions.switchProfile,
    }),
    [
      actions.refreshProfiles,
      actions.switchProfile,
      activeProfile,
      profiles,
    ],
  );
}
