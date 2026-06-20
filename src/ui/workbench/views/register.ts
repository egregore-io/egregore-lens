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
    composition: {
      focusSurfaceId: "settings",
      header: { title: "Settings" },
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
      regions: {
        left: {
          id: "left",
          mode: "open",
          tenancy: {
            activeSurfaceId: "settings_nav",
            claimedBy: {
              regionClaim: "exclusive",
              surfaceId: "settings_nav",
            },
          },
        },
        main: {
          id: "main",
          mode: "open",
          tenancy: {
            activeSurfaceId: "settings",
            claimedBy: {
              regionClaim: "exclusive",
              surfaceId: "settings",
            },
          },
        },
        right: {
          id: "right",
          mode: "closed",
        },
      },
      surfaces: [
        {
          surfaceId: "settings_nav",
          contributionId: "settings_nav",
          kind: "settings",
          title: "Settings",
          regionAffinity: "left",
          closePolicy: "close-leaf",
          regionClaim: "exclusive",
        },
        {
          surfaceId: "settings",
          contributionId: "settings",
          kind: "settings",
          title: "Settings",
          regionAffinity: "main",
          closePolicy: "close-leaf",
          regionClaim: "exclusive",
        },
      ],
    },
    id: "settings",
    slots: {
      left: { mode: "locked-open" },
      right: { mode: "locked-closed" },
    },
    title: "Settings",
  });

  // Coding Mode morphs the left rail into files, then composes editor main,
  // changes/tasks right, and the session's real shell opened into the bottom.
  registerWorkbenchView({
    // projectId and sessionId are the activation params that identify WHICH
    // project/session Coding Mode was opened for. Back/Forward replays
    // activateView("coding", { projectId, sessionId }) to re-enter the same
    // coding workspace. projectName and sessionTitle are display-only labels
    // regenerated from the live data and must NOT be restorable.
    restorableParams: ["projectId", "sessionId"],
    composition: {
      focusSurfaceId: "extension:lens.projects:project-coding:main",
      header: { title: "Coding Mode" },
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
              companionOf: codingOwner,
              closable: false,
            },
            paneChrome: "none",
            backdrop: "full-rail",
          },
        },
      },
      regions: {
        left: {
          id: "left",
          mode: "open",
          tenancy: {
            activeSurfaceId: "project-coding-files",
            claimedBy: {
              regionClaim: "exclusive",
              surfaceId: "project-coding-files",
              companionOf: codingOwner,
              extensionId: "lens.projects",
              extensionSurfaceId: "project-coding-files",
            },
          },
        },
        main: {
          id: "main",
          mode: "open",
          tenancy: {
            activeSurfaceId: "extension:lens.projects:project-coding:main",
            claimedBy: {
              regionClaim: "exclusive",
              surfaceId: "extension:lens.projects:project-coding:main",
              extensionId: "lens.projects",
              extensionSurfaceId: "project-coding",
            },
          },
        },
        right: {
          id: "right",
          mode: "open",
          tenancy: {
            activeSurfaceId: "extension:lens.projects:project-coding-panels:right",
            claimedBy: {
              regionClaim: "exclusive",
              surfaceId: "extension:lens.projects:project-coding-panels:right",
              companionOf: codingOwner,
              extensionId: "lens.projects",
              extensionSurfaceId: "project-coding-panels",
            },
          },
        },
        bottom: {
          id: "bottom",
          tenancy: {
            activeSurfaceId: "shell",
            claimedBy: {
              regionClaim: "exclusive",
              surfaceId: "shell",
              companionOf: codingOwner,
            },
          },
        },
      },
      surfaces: [
        {
          surfaceId: "project-coding-files",
          contributionId: extensionPaneContributionId(
            "lens.projects",
            "project-coding-files",
          ),
          kind: "extension",
          title: "Files",
          regionAffinity: "left",
          closePolicy: "locked",
          regionClaim: "exclusive",
          companionOf: codingOwner,
          extensionId: "lens.projects",
          extensionSurfaceId: "project-coding-files",
        },
        {
          surfaceId: "extension:lens.projects:project-coding:main",
          contributionId: "extension",
          kind: "extension",
          title: "Coding Mode",
          regionAffinity: "main",
          closePolicy: "locked",
          regionClaim: "exclusive",
          extensionId: "lens.projects",
          extensionSurfaceId: "project-coding",
        },
        {
          surfaceId: "extension:lens.projects:project-coding-panels:right",
          contributionId: "extension",
          kind: "extension",
          title: "Changes & Tasks",
          regionAffinity: "right",
          closePolicy: "close-region-if-last",
          regionClaim: "exclusive",
          companionOf: codingOwner,
          extensionId: "lens.projects",
          extensionSurfaceId: "project-coding-panels",
        },
        {
          surfaceId: "shell",
          contributionId: "shell",
          kind: "shell",
          title: "Terminal",
          regionAffinity: "bottom",
          closePolicy: "close-region-if-last",
          regionClaim: "exclusive",
          companionOf: codingOwner,
        },
      ],
    },
    id: "coding",
    slots: {
      left: { mode: "locked-open" },
      right: { mode: "locked-open" },
    },
    title: "Coding Mode",
  });
}

registerDefaultWorkbenchViews();
