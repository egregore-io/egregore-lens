import type { WorkbenchSlots } from "./panes";

export function createDefaultWorkbenchSlots(): WorkbenchSlots {
  return {
    left: [
      {
        active: true,
        chrome: "rail",
        componentId: "projects",
        id: "pane-projects",
        kind: "projects",
        pinned: true,
        slot: "left",
        title: "Projects",
      },
    ],
    main: [
      {
        active: true,
        chrome: "main",
        componentId: "chat",
        id: "pane-chat",
        kind: "chat",
        pinned: true,
        slot: "main",
        title: "Chat",
      },
    ],
    right: [
      {
        active: true,
        chrome: "inspector",
        componentId: "explorer",
        id: "pane-explorer",
        kind: "explorer",
        pinned: true,
        slot: "right",
        title: "Explorer",
      },
      {
        active: false,
        chrome: "inspector",
        componentId: "context_explorer",
        id: "pane-context",
        kind: "context",
        slot: "right",
        title: "Context",
      },
      {
        active: false,
        chrome: "inspector",
        componentId: "internal_notes",
        id: "pane-internal-notes",
        kind: "scaffolds",
        slot: "right",
        title: "Notes",
      },
    ],
    bottom: [
      {
        active: true,
        chrome: "dock",
        componentId: "shell",
        id: "pane-shell",
        kind: "shell",
        pinned: true,
        slot: "bottom",
        title: "Shell",
      },
    ],
  };
}

export function isWorkbenchSlotsEmpty(slots: WorkbenchSlots): boolean {
  return (
    slots.left.length === 0 &&
    slots.main.length === 0 &&
    slots.right.length === 0 &&
    slots.bottom.length === 0
  );
}
