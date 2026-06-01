import type { ProfileBundle } from "@/ports";

export type AgentProfilePageProps = {
  initialDraftProfile?: ProfileBundle;
  initialProfileId?: string;
  onDeleted?: () => void;
  onSaved?: () => void | Promise<void>;
};
