import { useCallback } from "react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { useLensRuntime } from "@/runtime";
import type { ProjectDetail } from "@/runtime/types/projects";
import { useAppPageNavigation } from "@/ui/features/app-pages/appPageNavigation";

type OpenProjectProfileTarget = {
  fallbackProfileId?: string | null;
  projectDetail?: ProjectDetail | null;
  projectId?: string | null;
};

export function useProjectProfileNavigation() {
  const runtime = useLensRuntime();
  const { openPage } = useAppPageNavigation();

  const openProjectProfile = useCallback(
    async ({
      fallbackProfileId,
      projectDetail,
      projectId,
    }: OpenProjectProfileTarget): Promise<boolean> => {
      if (!egregoreChatEnabled) return false;
      let profileId = normalizeProfileId(projectDetail?.project.default_profile_id);

      if (!profileId && projectId) {
        try {
          const detail = await runtime.projects.get(projectId);
          profileId = normalizeProfileId(detail.project.default_profile_id);
        } catch (error) {
          console.warn("[projects] failed to resolve project profile", {
            error,
            projectId,
          });
        }
      }

      profileId = profileId || normalizeProfileId(fallbackProfileId);
      if (profileId) {
        openPage("profiles", { kind: "agent-profile", profileId });
        return true;
      }

      openPage("profiles", { kind: "catalog" });
      return false;
    },
    [openPage, runtime],
  );

  return { openProjectProfile };
}

function normalizeProfileId(profileId: string | null | undefined): string | null {
  const trimmed = String(profileId ?? "").trim();
  return trimmed ? trimmed : null;
}
