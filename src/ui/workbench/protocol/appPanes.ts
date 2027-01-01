import { egregoreChatEnabled } from "@/lib/buildFeatures";

export const APP_PANE_CONTRIBUTION_IDS = [
  "extensions",
  "agents",
  "profiles",
  "scaffolds",
] as const;

export type AppPaneContributionId =
  (typeof APP_PANE_CONTRIBUTION_IDS)[number];

// The old Egregore agent library pages are hidden in installed releases; the
// Plugins page stays. One build switch decides.
const LEGACY_APP_PANES: ReadonlySet<AppPaneContributionId> = new Set([
  "agents",
  "profiles",
  "scaffolds",
]);

export function isAppPaneContributionId(
  value: unknown,
): value is AppPaneContributionId {
  return (
    APP_PANE_CONTRIBUTION_IDS.includes(value as AppPaneContributionId) &&
    (egregoreChatEnabled || !LEGACY_APP_PANES.has(value as AppPaneContributionId))
  );
}
