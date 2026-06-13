import { describe, expect, it } from "vitest";
import { bundledExtensions } from "@/ui/extensions/bundled";
import { listProjectDashboardWidgets } from "@/ui/extensions/host";
import { getWorkbenchView } from "@/ui/workbench/protocol";
import "@/ui/workbench/views/register";

describe("Projects extension registration", () => {
  it("registers lens.projects as an installed main-region dashboard surface", () => {
    const extension = bundledExtensions.find((item) => item.id === "lens.projects");
    expect(extension).toBeTruthy();
    expect(extension?.status).toBe("installed");

    const dashboard = extension?.surfaces.find(
      (item) => item.id === "projects-dashboard",
    );
    expect(dashboard).toBeTruthy();
    expect(dashboard?.preferredSlot).toBe("main");
    expect(dashboard?.preferredChrome).toBe("main");

    const wiki = extension?.surfaces.find((item) => item.id === "project-wiki");
    expect(wiki).toBeTruthy();
    expect(wiki?.preferredSlot).toBe("right");

    const coding = extension?.surfaces.find(
      (item) => item.id === "project-coding",
    );
    expect(coding).toBeTruthy();
    expect(coding?.preferredSlot).toBe("main");
    expect(coding?.preferredChrome).toBe("main");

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

  it("registers Coding Mode as a composed takeover with a closable shell bottom", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    // The plan's shape: composed regions, not a monolith that closes them.
    // Left stays unlocked so the project fleet rail remains in reach.
    expect(view?.slots?.left).toBeUndefined();
    expect(view?.slots?.right?.mode).toBe("locked-open");
    expect(view?.slots?.bottom).toBeUndefined();

    const mainPane = view?.panes.find((pane) => pane.slot === "main");
    expect(mainPane).toMatchObject({
      closable: false,
      contributionId: "extension",
      extensionId: "lens.projects",
      extensionSurfaceId: "project-coding",
    });

    const rightPane = view?.panes.find((pane) => pane.slot === "right");
    expect(rightPane).toMatchObject({
      contributionId: "extension",
      extensionId: "lens.projects",
      extensionSurfaceId: "project-coding-panels",
    });

    const bottomPane = view?.panes.find((pane) => pane.slot === "bottom");
    expect(bottomPane).toMatchObject({ contributionId: "shell" });
  });
});
