import {
  isAppPaneContributionId,
  type AppPaneContributionId,
} from "@/ui/workbench/protocol";

export type AppPage = AppPaneContributionId;

/**
 * Narrows a string (typically a contribution id) to an `AppPage` id, or
 * returns null if it is not a recognised app-page contribution.
 */
export function appPageFromContributionId(
  contributionId: string | null | undefined,
): AppPage | null {
  return isAppPaneContributionId(contributionId) ? contributionId : null;
}
