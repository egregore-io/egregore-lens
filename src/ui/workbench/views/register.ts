import {
  APP_PANE_CONTRIBUTION_IDS,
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
}

registerDefaultWorkbenchViews();
