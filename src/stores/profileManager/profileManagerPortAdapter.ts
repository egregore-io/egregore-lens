import { useMemo } from "react";

import {
  applyOverseerProfile,
  deleteOverseerProfile,
  deleteProfile,
  deleteScaffoldProfile,
  getActiveProfile,
  getOverseerProfile,
  getOverseerTemplateVariables,
  getProfile,
  getProfileManagerSnapshot,
  getScaffoldProfile,
  listProfiles,
  listProviders,
  saveCurrentOverseerProfileBundle,
  saveCurrentProfileBundle,
  saveCurrentScaffoldProfileBundle,
  saveOverseerProfileBundle,
  saveProfileBundle,
  saveScaffoldProfileBundle,
} from "@/transport/bridge/profileBridge";
import type { ProfileManagerPort } from "@/ports/ProfileManagerPort";

export function useProfileManagerPort(): ProfileManagerPort {
  return useMemo(
    () => ({
      applyOverseerProfile,
      deleteOverseerProfile,
      deleteProfile,
      deleteScaffoldProfile,
      getActiveProfile,
      getOverseerProfile,
      getOverseerTemplateVariables,
      getProfile,
      getProfileManagerSnapshot,
      getScaffoldProfile,
      listProfiles,
      listProviders,
      saveCurrentOverseerProfileBundle,
      saveCurrentProfileBundle,
      saveCurrentScaffoldProfileBundle,
      saveOverseerProfileBundle,
      saveProfileBundle,
      saveScaffoldProfileBundle,
    }),
    [],
  );
}
