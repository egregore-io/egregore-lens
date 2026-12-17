import { describe, expect, it } from "vitest";
import { bundledExtensions } from "@/ui/extensions/bundled";
import { listProjectDashboardWidgets } from "@/ui/extensions/host";
import {
  getWorkbenchView,
  viewCompositionForView,
} from "@/ui/workbench/protocol";
import "@/ui/workbench/views/register";

describe("Projects extension registration", () => {
  it("registers lens.projects as an installed main-region dashboard surface", () => {
    const extension = bundledExtensions.find((item) => item.id === "lens.projects");
    expect(extension).toBeTruthy();
    expect(extension?.status).toBe("installed");

    const dashboard = extension?.surfaces.find(
      (item) => item.id === "projects-dashboard",
    );
    expect(extension?.surfaces[0]).toBe(dashboard);
    expect(extension?.surfaces.find(item => item.id === "projects-preferences")).toMatchObject({
      preferredSlot: "main", listed: false,
    });
    expect(dashboard?.label).toBe("Projects Center");
    expect(dashboard?.preferredSlot).toBe("main");
    expect(dashboard?.preferredChrome).toBe("main");
    expect(dashboard?.headerInset).toBe("offset");
    // Durable nav params: Back/Forward must restore which project page.
    expect(dashboard?.restorableParams).toEqual(["projectId"]);

    expect(extension?.surfaces.find(item => item.id === "projects-home-item")).toMatchObject({
      preferredSlot: "right", listed: false, restorableParams: ["homePaneId", "itemKey"],
    });
    // CLI Manager moved out of lens.projects into its own manifest plugin (lens.cli-manager).
    expect(extension?.surfaces.find((item) => item.id === "cli-proxy")).toBeUndefined();

    const wiki = extension?.surfaces.find((item) => item.id === "project-wiki");
    expect(wiki).toBeTruthy();
    expect(wiki?.preferredSlot).toBe("right");

    const coding = extension?.surfaces.find(
      (item) => item.id === "project-coding",
    );
    expect(coding).toBeTruthy();
    expect(coding?.preferredSlot).toBe("main");
    expect(coding?.preferredChrome).toBe("main");
    expect(coding?.headerInset).toBe("offset");

    const files = extension?.surfaces.find(
      (item) => item.id === "project-coding-files",
    );
    expect(files).toBeTruthy();
    expect(files?.preferredSlot).toBe("left");
    expect(files?.preferredChrome).toBe("rail");
    expect(files?.companionOf).toBe("project-coding");

    // The changes/tasks column is a right-region companion: it can never
    // exist without the coding editor shown in main.
    const panels = extension?.surfaces.find(
      (item) => item.id === "project-coding-panels",
    );
    expect(panels).toBeTruthy();
    expect(panels?.preferredSlot).toBe("right");
    expect(panels?.companionOf).toBe("project-coding");
  });

  it("registers dashboard widgets through owning extensions", () => {
    const projects = bundledExtensions.find((item) => item.id === "lens.projects");
    expect(projects?.dashboardWidgets.map((item) => item.id).sort()).toEqual([
      "activity",
      "fleet",
      "fleetActivity",
      "projects",
      "sessions",
    ]);

    const actionBoard = bundledExtensions.find(
      (item) => item.id === "lens.action-board",
    );
    expect(actionBoard?.dashboardWidgets.map((item) => item.id)).toEqual([
      "actions",
    ]);

    const registered = listProjectDashboardWidgets();
    expect(
      registered.find(
        (entry) =>
          entry.extension.id === "lens.action-board" &&
          entry.widget.id === "actions",
      )?.widget.title,
    ).toBe("Actions");
  });

  it("registers the official Action Board project integration", () => {
    const actionBoard = bundledExtensions.find(
      (item) => item.id === "lens.action-board",
    );
    expect(actionBoard?.projectIntegrations).toMatchObject([
      {
        id: "action-board",
        contract: "lens.project-action-board",
        version: 1,
      },
    ]);
  });

  it("registers Coding Mode as a composed takeover that morphs the left rail", () => {
    const view = getWorkbenchView("coding");
    const composition = view ? viewCompositionForView(view) : null;
    expect(view).toBeTruthy();
    // Durable takeover activation params: Back/Forward must replay the same
    // project + session, not a bare Coding Mode.
    expect(view?.restorableParams).toEqual(["projectId", "sessionId"]);
    // The left rail is part of the takeover: project rail -> file filter tree.
    expect(view?.slots?.left?.mode).toBe("locked-open");
    expect(view?.slots?.right?.mode).toBe("locked-open");
    expect(view?.slots?.bottom).toBeUndefined();
    expect(composition?.rails.left?.composition).toMatchObject({
      kind: "single",
      pane: {
        surfaceId: "project-coding-files",
        paneId: "extension:lens.projects:project-coding-files:left",
      },
      paneChrome: "none",
      backdrop: "full-rail",
    });

    expect("panes" in view!).toBe(false);
    const leftSurface = view?.composition.surfaces?.find(
      (surface) => surface.regionAffinity === "left",
    );
    expect(leftSurface).toMatchObject({
      closePolicy: "locked",
      extensionId: "lens.projects",
      extensionSurfaceId: "project-coding-files",
    });

    const mainSurface = view?.composition.surfaces?.find(
      (surface) => surface.regionAffinity === "main",
    );
    expect(mainSurface).toMatchObject({
      closePolicy: "locked",
      contributionId: "extension",
      extensionId: "lens.projects",
      extensionSurfaceId: "project-coding",
    });

    const rightSurface = view?.composition.surfaces?.find(
      (surface) => surface.regionAffinity === "right",
    );
    expect(rightSurface).toMatchObject({
      companionOf: {
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding",
      },
      contributionId: "extension",
      extensionId: "lens.projects",
      extensionSurfaceId: "project-coding-panels",
    });

    const bottomSurface = view?.composition.surfaces?.find(
      (surface) => surface.regionAffinity === "bottom",
    );
    expect(bottomSurface).toMatchObject({
      companionOf: {
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding",
      },
      contributionId: "shell",
    });
    // Bug fix (Task 4a): bottom region now has mode:"open" so the terminal renders.
    expect(view?.composition.regions?.bottom?.mode).toBe("open");

    expect(composition?.focusSurfaceId).toBe(
      "extension:lens.projects:project-coding:main",
    );
    expect(
      composition?.surfaces.find(
        (surface) =>
          surface.extensionSurfaceId === "project-coding-files",
      ),
    ).toMatchObject({
      companionOf: {
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding",
      },
      regionAffinity: "left",
      regionClaim: "exclusive",
    });
    expect(
      composition?.surfaces.find(
        (surface) =>
          surface.extensionSurfaceId === "project-coding-panels",
      ),
    ).toMatchObject({
      companionOf: {
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding",
      },
      regionAffinity: "right",
      regionClaim: "exclusive",
    });
    expect(composition?.regions.right?.tenancy?.claimedBy).toMatchObject({
      regionClaim: "exclusive",
      surfaceId: "extension:lens.projects:project-coding-panels:right",
    });
    expect(composition?.regions.bottom?.tenancy?.claimedBy).toMatchObject({
      companionOf: {
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding",
      },
      regionClaim: "exclusive",
      surfaceId: "shell",
    });
  });
});
