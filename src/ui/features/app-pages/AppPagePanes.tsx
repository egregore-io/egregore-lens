import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";

import { LibraryPage } from "./frame/LibraryPage";
import { AgentsPage } from "./AgentsPage";
import { ExtensionsPage } from "./ExtensionsPage";
import { MarketplacePage } from "./MarketplacePage";
import { SettingsPage, SettingsRailPane } from "./SettingsPage";

export function ExtensionsPane(_props: PaneContributionRenderProps) {
  return <ExtensionsPage />;
}

export function AgentsPane(_props: PaneContributionRenderProps) {
  return <LibraryPage at="agents"><AgentsPage /></LibraryPage>;
}

export function ProfilesPane(_props: PaneContributionRenderProps) {
  return <LibraryPage at="profiles"><MarketplacePage initialTab="profiles" /></LibraryPage>;
}

export function ScaffoldsPane(_props: PaneContributionRenderProps) {
  return <LibraryPage at="scaffolds"><MarketplacePage initialTab="scaffolds" /></LibraryPage>;
}

export function SettingsPane(_props: PaneContributionRenderProps) {
  return <SettingsPage />;
}

export function SettingsNavPane(_props: PaneContributionRenderProps) {
  return <SettingsRailPane />;
}
