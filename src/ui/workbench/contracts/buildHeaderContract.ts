import {
  isAppPaneContributionId,
  surfaceIdsInTree,
  type AppPaneContributionId,
  type PaneContribution,
  type SurfaceInstance,
  type WorkbenchLayoutState,
  type WorkbenchSlotId,
} from "@/ui/workbench/protocol";

export type HeaderTitleSource =
  | { kind: "contribution"; contributionId: string }
  | { kind: "chat"; sessionTitle: string; cycle: number | null }
  | { kind: "plain"; text: string };

export type HeaderSideStrip =
  | { kind: "suppressed"; reason: "slot-locked-closed" }
  | { kind: "exclusive-chrome"; surfaceId: string }
  | { kind: "tabs"; paneIds: string[]; activePaneId: string | null };

export type HeaderContract = {
  branch: "app-page" | "rail-only" | "workbench";
  appPage: { page: AppPaneContributionId } | null;
  hidden: { conversationChrome: boolean };
  title: HeaderTitleSource;
  rightZone: {
    house: readonly ["spacer"] | readonly ["spacer", "dev-lane"];
    contribution: { contributionId: string } | null;
  };
  sideStrip: HeaderSideStrip;
};

export type HeaderSlotLocks = Partial<
  Record<WorkbenchSlotId, { mode?: string }>
>;

export type BuildHeaderContractInput = {
  devLaneLabel?: string;
  layout: WorkbenchLayoutState;
  mainContribution?: PaneContribution | null;
  mainSurface?: SurfaceInstance | null;
  session: {
    cycle: number | null;
    title: string;
  };
  slotLocks?: HeaderSlotLocks;
};

export function buildHeaderContract({
  devLaneLabel = "",
  layout,
  mainContribution = null,
  mainSurface = null,
  session,
  slotLocks = {},
}: BuildHeaderContractInput): HeaderContract {
  const appPage = isAppPaneContributionId(mainContribution?.id)
    ? { page: mainContribution.id }
    : null;
  const sideIsMaximized = layout.maximized?.regionId === "right";
  const rightSurfaces = surfaceIdsInTree(layout.regions.right.tree)
    .map((surfaceId) => layout.surfaces[surfaceId])
    .filter((surface): surface is SurfaceInstance => Boolean(surface));
  const rightExclusive = rightSurfaces.find(
    (surface) => surface.regionClaim === "exclusive",
  );

  return {
    appPage,
    branch: appPage ? "app-page" : sideIsMaximized ? "rail-only" : "workbench",
    hidden: { conversationChrome: layout.maximized != null },
    rightZone: {
      house: devLaneLabel.trim() ? ["spacer", "dev-lane"] : ["spacer"],
      contribution: mainContribution?.HeaderRightControls
        ? { contributionId: mainContribution.id }
        : null,
    },
    sideStrip:
      slotLocks.right?.mode === "locked-closed"
        ? { kind: "suppressed", reason: "slot-locked-closed" }
        : rightExclusive
          ? { kind: "exclusive-chrome", surfaceId: rightExclusive.id }
          : {
              kind: "tabs",
              activePaneId: layout.regions.right.activeSurfaceId,
              paneIds: rightSurfaces.map((surface) => surface.id),
            },
    title: titleSource({ mainContribution, mainSurface, session }),
  };
}

function titleSource({
  mainContribution,
  mainSurface,
  session,
}: Pick<BuildHeaderContractInput, "mainContribution" | "mainSurface" | "session">): HeaderTitleSource {
  if (mainContribution?.HeaderControls) {
    return { kind: "contribution", contributionId: mainContribution.id };
  }
  const isChat =
    mainContribution?.id === "chat" ||
    (mainContribution == null && mainSurface?.kind === "chat");
  if (isChat) {
    return {
      kind: "chat",
      cycle: session.cycle,
      sessionTitle: session.title,
    };
  }
  return {
    kind: "plain",
    text: mainSurface?.title ?? mainContribution?.title ?? "",
  };
}
