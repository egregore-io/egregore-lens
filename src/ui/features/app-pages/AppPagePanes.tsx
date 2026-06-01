import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";

import { AgentsPage } from "./AgentsPage";
import { ExtensionsPage } from "./ExtensionsPage";
import { MarketplacePage } from "./MarketplacePage";
import { SettingsContentPane, SettingsRailPane } from "./SettingsPage";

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
  return <SettingsContentPane />;
}

export function SettingsNavPane(_props: PaneContributionRenderProps) {
  return <SettingsRailPane />;
}
