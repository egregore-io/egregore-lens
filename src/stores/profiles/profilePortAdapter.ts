import { useMemo } from "react";

import type { ProfilePort } from "@/ports/ProfilePort";
import { useChatPort } from "@/stores/sessions";

export function useProfilePort(): ProfilePort {
  const chat = useChatPort();

  return useMemo(
    () => ({
      activeProfile: chat.activeProfile,
      profiles: chat.profiles,
      refreshProfiles: chat.refreshProfiles,
      switchProfile: chat.switchProfile,
    }),
    [
      chat.activeProfile,
      chat.profiles,
      chat.refreshProfiles,
      chat.switchProfile,
    ],
  );
}
