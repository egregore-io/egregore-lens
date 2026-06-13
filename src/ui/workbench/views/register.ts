import {
  APP_PANE_CONTRIBUTION_IDS,
  extensionPaneContributionId,
  registerWorkbenchView,
} from "@/ui/workbench/protocol";

let registered = false;

export function registerDefaultWorkbenchViews(): void {
  if (registered) return;
  registered = true;
  const codingOwner = {
    extensionId: "lens.projects",
    extensionSurfaceId: "project-coding",
  };

  registerWorkbenchView({
    closeContributionIds: APP_PANE_CONTRIBUTION_IDS,
    exclusiveSlots: ["left", "main", "right"],
    focusContributionId: "settings",
    id: "settings",
    panes: [
      {
        closable: true,
        contributionId: "settings_nav",
        focus: false,
        slot: "left",
      },
      {
        closable: true,
        contributionId: "settings",
        focus: true,
        slot: "main",
      },
    ],
    rails: {
      left: {
        id: "left",
        label: "Settings",
        composition: {
          kind: "single",
          pane: {
            surfaceId: "settings_nav",
            contributionId: "settings_nav",
            kind: "settings",
            title: "Settings",
          },
          paneChrome: "none",
          backdrop: "full-rail",
        },
      },
    },
    slots: {
      left: { mode: "locked-open" },
      right: { mode: "locked-closed" },
    },
    title: "Settings",
  });

  // Coding Mode morphs the left rail into files, then composes editor main,
  // changes/tasks right, and the session's real shell opened into the bottom.
  registerWorkbenchView({
    exclusiveSlots: ["left", "main", "right", "bottom"],
    focusContributionId: "extension",
    id: "coding",
    panes: [
      {
        closable: false,
        companionOf: codingOwner,
        contributionId: extensionPaneContributionId(
          "lens.projects",
          "project-coding-files",
        ),
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding-files",
        focus: false,
        id: "extension:lens.projects:project-coding-files:left",
        slot: "left",
        title: "Files",
      },
      {
        closable: false,
        contributionId: "extension",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding",
        focus: true,
        id: "extension:lens.projects:project-coding:main",
        slot: "main",
        title: "Coding Mode",
      },
      {
        closable: true,
        companionOf: codingOwner,
        contributionId: "extension",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding-panels",
        focus: false,
        id: "extension:lens.projects:project-coding-panels:right",
        slot: "right",
        title: "Changes & Tasks",
      },
      {
        closable: true,
        companionOf: codingOwner,
        contributionId: "shell",
        focus: false,
        slot: "bottom",
        title: "Terminal",
      },
    ],
    rails: {
      left: {
        id: "left",
        label: "Files",
        composition: {
          kind: "single",
          pane: {
            surfaceId: "project-coding-files",
            paneId: "extension:lens.projects:project-coding-files:left",
            contributionId: extensionPaneContributionId(
              "lens.projects",
              "project-coding-files",
            ),
            kind: "extension",
            title: "Files",
            extensionId: "lens.projects",
            extensionSurfaceId: "project-coding-files",
          },
          paneChrome: "none",
          backdrop: "full-rail",
        },
      },
    },
    slots: {
      left: { mode: "locked-open" },
      right: { mode: "locked-open" },
    },
    title: "Coding Mode",
  });
}

registerDefaultWorkbenchViews();
