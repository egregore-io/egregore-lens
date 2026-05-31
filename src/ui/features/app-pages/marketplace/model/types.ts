import type {
  OverseerProfileBundle,
  OverseerProfileMeta,
  ProfileBundle,
  ProfileMeta,
  ScaffoldProfileBundle,
  ScaffoldProfileMeta,
} from "@/ports";
import type { AppPaneContributionId } from "@/ui/workbench/protocol";

export type CatalogTab = Extract<
  AppPaneContributionId,
  "profiles" | "scaffolds"
>;

export type MarketplaceView =
  | { kind: "catalog" }
  | { kind: "auxiliaries" }
  | { kind: "agent-current" }
  | { kind: "agent"; profileId: string }
  | { kind: "agent-draft"; draft: ProfileBundle; draftKey: string }
  | { kind: "overseer-profile"; profileId: string }
  | { kind: "scaffold-profile"; profileId: string }
  | { kind: "scaffold-config"; profileId: string; scaffoldId: string };

export type MarketplaceHistoryEntry = {
  tab: CatalogTab;
  view: MarketplaceView;
};

export type ProfileDeleteRequest =
  | { kind: "agent"; profile: ProfileMeta }
  | { kind: "overseer"; profile: OverseerProfileBundle | OverseerProfileMeta }
  | { kind: "scaffold"; profile: ScaffoldProfileBundle | ScaffoldProfileMeta };
