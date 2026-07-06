import { describe, expect, it } from "vitest";
import type { ComponentType } from "react";
import { buildHeaderContract } from "./buildHeaderContract";
import type { PaneContribution } from "@/ui/workbench/protocol";
import type {
  RegionId,
  RegionLayout,
  SurfaceInstance,
  WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import type { ViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";

const HeaderControls: ComponentType = () => null;
const HeaderRightControls: ComponentType = () => null;

describe("buildHeaderContract", () => {
  it("keeps seats contribution-static while plain title text follows the surface instance", () => {
    const contribution = paneContribution({
      id: "lens.nexus:conversation",
      title: "Nexus",
      HeaderRightControls,
    });

    const firstSurface = surface({ id: "nexus-1", title: "# Team Leaders" });
    const secondSurface = surface({ id: "nexus-1", title: "# Core Leads" });

    const first = build({
      mainSurface: firstSurface,
      mainContribution: contribution,
      layout: layoutWith({ mainSurface: firstSurface }),
    });
    const second = build({
      mainSurface: secondSurface,
      mainContribution: contribution,
      layout: layoutWith({ mainSurface: secondSurface }),
    });

    expect(first.title).toEqual({ kind: "plain", text: "# Team Leaders" });
    expect(second.title).toEqual({ kind: "plain", text: "# Core Leads" });
    expect(first.rightZone.contribution).toEqual({
      contributionId: "lens.nexus:conversation",
    });
    expect(second.rightZone.contribution).toEqual(first.rightZone.contribution);
  });

  it("uses contribution HeaderControls before chat/plain fallbacks", () => {
    const contribution = paneContribution({
      id: "project-coding",
      title: "Project Coding",
      HeaderControls,
      HeaderRightControls,
    });
    const mainSurface = surface({ title: "Coding Mode" });

    const contract = build({
      mainSurface,
      mainContribution: contribution,
      layout: layoutWith({ mainSurface }),
    });

    expect(contract.title).toEqual({
      kind: "contribution",
      contributionId: "project-coding",
    });
    expect(contract.rightZone.contribution).toEqual({
      contributionId: "project-coding",
    });
  });

  it("uses the chat fallback only for the chat contribution", () => {
    const chatContribution = paneContribution({ id: "chat", title: "Chat" });
    const mainSurface = surface({ kind: "chat", title: "Root chat" });

    const contract = build({
      mainSurface,
      mainContribution: chatContribution,
      layout: layoutWith({ mainSurface }),
      sessionTitle: "Owner's session",
      cycle: 9,
    });

    expect(contract.title).toEqual({
      kind: "chat",
      sessionTitle: "Owner's session",
      cycle: 9,
    });
  });

  it("represents app pages as a contract branch", () => {
    const contribution = paneContribution({ id: "profiles", title: "Profiles" });
    const mainSurface = surface({ kind: "page", title: "Profiles" });

    const contract = build({
      mainSurface,
      mainContribution: contribution,
      layout: layoutWith({ mainSurface }),
    });

    expect(contract.branch).toBe("app-page");
    expect(contract.appPage).toEqual({ page: "profiles" });
  });

  it("keeps the side strip available when the right rail is maximized", () => {
    const mainSurface = surface({ id: "chat-main", kind: "chat" });
    const rightSurface = surface({
      id: "right-pane",
      regionAffinity: "right",
      title: "Inspector",
    });
    const layout = layoutWith({
      mainSurface,
      rightSurfaces: [rightSurface],
      maximized: {
        surfaceId: "right-pane",
        regionId: "right",
        restore: { activeSurfaceId: "right-pane", tree: leaf("right-pane") },
      },
    });

    const contract = build({ layout, mainSurface });

    expect(contract.branch).toBe("workbench");
    expect(contract.hidden).toEqual({ conversationChrome: true });
    expect(contract.sideStrip).toEqual({
      kind: "tabs",
      paneIds: ["right-pane"],
      activePaneId: "right-pane",
    });
  });

  it("suppresses the side strip when the right slot is locked closed", () => {
    const mainSurface = surface();
    const contract = build({
      mainSurface,
      layout: layoutWith({ mainSurface }),
      slotLocks: { right: { mode: "locked-closed" } },
    });

    expect(contract.sideStrip).toEqual({
      kind: "suppressed",
      reason: "slot-locked-closed",
    });
  });

  it("turns an exclusive right-region claim into chrome instead of tabs", () => {
    const mainSurface = surface();
    const exclusiveSurface = surface({
      id: "nexus-pane",
      regionAffinity: "right",
      regionClaim: "exclusive",
    });
    const contract = build({
      mainSurface,
      layout: layoutWith({ mainSurface, rightSurfaces: [exclusiveSurface] }),
    });

    expect(contract.sideStrip).toEqual({
      kind: "exclusive-chrome",
      surfaceId: "nexus-pane",
    });
  });

  it("lists shared right panes as tabs", () => {
    const mainSurface = surface();
    const rightA = surface({ id: "right-a", regionAffinity: "right" });
    const rightB = surface({ id: "right-b", regionAffinity: "right" });

    const contract = build({
      mainSurface,
      layout: layoutWith({
        mainSurface,
        rightSurfaces: [rightA, rightB],
        activeRightSurfaceId: "right-b",
      }),
    });

    expect(contract.sideStrip).toEqual({
      kind: "tabs",
      paneIds: ["right-a", "right-b"],
      activePaneId: "right-b",
    });
  });

  it("orders right-zone house items before the contribution seat", () => {
    const contribution = paneContribution({
      id: "chat",
      title: "Chat",
      HeaderRightControls,
    });
    const mainSurface = surface({ kind: "chat" });

    const contract = build({
      mainSurface,
      mainContribution: contribution,
      layout: layoutWith({ mainSurface }),
      devLaneLabel: "UI",
    });

    expect(contract.rightZone).toEqual({
      house: ["spacer", "dev-lane"],
      contribution: { contributionId: "chat" },
    });
  });
});

function build({
  cycle = null,
  devLaneLabel = "",
  layout,
  mainContribution = null,
  mainSurface = null,
  sessionTitle = "New conversation",
  slotLocks = {},
}: {
  cycle?: number | null;
  devLaneLabel?: string;
  layout: WorkbenchLayoutState;
  mainContribution?: PaneContribution | null;
  mainSurface?: SurfaceInstance | null;
  sessionTitle?: string;
  slotLocks?: ViewSlotLocks;
}) {
  return buildHeaderContract({
    devLaneLabel,
    layout,
    mainContribution,
    mainSurface,
    session: { cycle, title: sessionTitle },
    slotLocks,
  });
}

function paneContribution(
  over: Partial<PaneContribution> & Pick<PaneContribution, "id" | "title">,
): PaneContribution {
  return {
    kind: "native",
    Render: () => null,
    ...over,
  };
}

function surface(over: Partial<SurfaceInstance> = {}): SurfaceInstance {
  return {
    id: "main-surface",
    kind: "extension",
    title: "Main",
    closePolicy: "close-leaf",
    regionAffinity: "main",
    ...over,
  };
}

function layoutWith({
  activeRightSurfaceId,
  mainSurface,
  maximized = null,
  rightSurfaces = [],
}: {
  activeRightSurfaceId?: string | null;
  mainSurface: SurfaceInstance;
  maximized?: WorkbenchLayoutState["maximized"];
  rightSurfaces?: SurfaceInstance[];
}): WorkbenchLayoutState {
  const surfaces = Object.fromEntries(
    [mainSurface, ...rightSurfaces].map((item) => [item.id, item]),
  );
  return {
    schemaVersion: 2,
    activeRegionId: mainSurface.regionAffinity,
    activeSurfaceId: mainSurface.id,
    floating: [],
    maximized,
    regions: {
      bottom: region("bottom"),
      left: region("left"),
      main: region("main", mainSurface.id),
      right: region(
        "right",
        activeRightSurfaceId ?? rightSurfaces[rightSurfaces.length - 1]?.id ?? null,
        rightSurfaces.map((item) => item.id),
      ),
    },
    surfaces,
  };
}

function region(
  id: RegionId,
  activeSurfaceId: string | null = null,
  surfaceIds: string[] = activeSurfaceId ? [activeSurfaceId] : [],
): RegionLayout {
  return {
    id,
    activeSurfaceId,
    capabilities: {
      close: id !== "main",
      collapse: id !== "main",
      resize: id !== "main",
      tile: true,
    },
    mode: activeSurfaceId ? "open" : id === "main" ? "open" : "closed",
    size: 0,
    tree: surfaceIds.length === 0 ? null : treeFor(surfaceIds),
  };
}

function treeFor(surfaceIds: string[]): RegionLayout["tree"] {
  if (surfaceIds.length === 1) return leaf(surfaceIds[0]);
  return {
    id: `split-${surfaceIds.join("-")}`,
    type: "split",
    direction: "row",
    children: [leaf(surfaceIds[0]), treeFor(surfaceIds.slice(1))!],
    sizes: [0.5, 0.5],
  };
}

function leaf(surfaceId: string): NonNullable<RegionLayout["tree"]> {
  return {
    id: `leaf-${surfaceId}`,
    type: "leaf",
    surfaceId,
  };
}
