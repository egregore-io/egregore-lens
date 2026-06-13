import {
  APP_PANE_CONTRIBUTION_IDS,
  extensionPaneContributionId,
  registerWorkbenchView,
} from "@/ui/workbench/protocol";

let registered = false;

export function registerDefaultWorkbenchViews(): void {
  if (registered) return;
  registered = true;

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
        contributionId: "shell",
        focus: false,
        slot: "bottom",
        title: "Terminal",
      },
    ],
    slots: {
      left: { mode: "locked-open" },
      right: { mode: "locked-open" },
    },
    title: "Coding Mode",
  });
}

registerDefaultWorkbenchViews();
