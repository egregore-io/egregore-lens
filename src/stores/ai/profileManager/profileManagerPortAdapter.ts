import { useMemo } from "react";

import type { ProfileManagerPort } from "@/ports";
import { useLensRuntime } from "@/runtime";

export function useProfileManagerPort(): ProfileManagerPort {
  const runtime = useLensRuntime();

  return useMemo(
    () => ({
      deleteProfile: runtime.profiles.delete,
      deleteScaffoldProfile: runtime.profiles.deleteScaffoldProfile,
      getActiveProfile: runtime.profiles.getActive,
      getProfile: runtime.profiles.get,
      getProfileManagerSnapshot: runtime.profiles.getManagerSnapshot,
      getScaffoldProfile: runtime.profiles.getScaffoldProfile,
      listProfiles: runtime.profiles.list,
      listProviders: runtime.providers.list,
      saveCurrentProfileBundle: runtime.profiles.saveCurrentBundle,
      saveCurrentScaffoldProfileBundle:
        runtime.profiles.saveCurrentScaffoldProfileBundle,
      saveProfileBundle: runtime.profiles.saveBundle,
      saveScaffoldProfileBundle: runtime.profiles.saveScaffoldProfileBundle,
    }),
    [runtime],
  );
}
