import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";

import { AgentsPage } from "./AgentsPage";
import { ExtensionsPage } from "./ExtensionsPage";
import { MarketplacePage } from "./MarketplacePage";
import { SettingsPage } from "./SettingsPage";

export function ExtensionsPane(_props: PaneContributionRenderProps) {
  return <ExtensionsPage />;
}

export function AgentsPane(_props: PaneContributionRenderProps) {
  return <AgentsPage />;
}

export function ProfilesPane(_props: PaneContributionRenderProps) {
  return <MarketplacePage initialTab="profiles" />;
}

export function ScaffoldsPane(_props: PaneContributionRenderProps) {
  return <MarketplacePage initialTab="scaffolds" />;
}

export function SettingsPane(_props: PaneContributionRenderProps) {
  return <SettingsPage />;
}

/** Says in the rail's contract that the settings are open. They bring their list along, so nothing is drawn here. */
export function SettingsNavPane(_props: PaneContributionRenderProps) {
  return null;
}
