import { useMemo } from "react";

import type { ProfileManagerPort } from "@/ports";
import { useLensRuntime } from "@/runtime";

export function useProfileManagerPort(): ProfileManagerPort {
  const runtime = useLensRuntime();

  return useMemo(
    () => ({
      applyOverseerProfile: runtime.profiles.applyOverseerProfile,
      deleteOverseerProfile: runtime.profiles.deleteOverseerProfile,
      deleteProfile: runtime.profiles.delete,
      deleteScaffoldProfile: runtime.profiles.deleteScaffoldProfile,
      getActiveProfile: runtime.profiles.getActive,
      getOverseerProfile: runtime.profiles.getOverseerProfile,
      getOverseerTemplateVariables:
        runtime.profiles.getOverseerTemplateVariables,
      getProfile: runtime.profiles.get,
      getProfileManagerSnapshot: runtime.profiles.getManagerSnapshot,
      getScaffoldProfile: runtime.profiles.getScaffoldProfile,
      listProfiles: runtime.profiles.list,
      listProviders: runtime.providers.list,
      saveCurrentOverseerProfileBundle:
        runtime.profiles.saveCurrentOverseerProfileBundle,
      saveCurrentProfileBundle: runtime.profiles.saveCurrentBundle,
      saveCurrentScaffoldProfileBundle:
        runtime.profiles.saveCurrentScaffoldProfileBundle,
      saveOverseerProfileBundle: runtime.profiles.saveOverseerProfileBundle,
      saveProfileBundle: runtime.profiles.saveBundle,
      saveScaffoldProfileBundle: runtime.profiles.saveScaffoldProfileBundle,
    }),
    [runtime],
  );
}
