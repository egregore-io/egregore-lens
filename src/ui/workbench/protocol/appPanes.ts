export const APP_PANE_CONTRIBUTION_IDS = [
  "extensions",
  "agents",
  "profiles",
  "scaffolds",
] as const;

export type AppPaneContributionId =
  (typeof APP_PANE_CONTRIBUTION_IDS)[number];

export function isAppPaneContributionId(
  value: unknown,
): value is AppPaneContributionId {
  return APP_PANE_CONTRIBUTION_IDS.includes(
    value as AppPaneContributionId,
  );
}
