import type { ModeDef } from "../layout";

// Generalist mode: chat-centric. Same surface set as every other mode,
// arranged for open-ended conversation work.
//
//   ┌─────────────┬───────────────────────┬──────────────┐
//   │  projects   │        chat           │ file_manager │
//   │  (rail)     │       (center)        │   (side,     │
//   │             │                       │    collapses)│
//   ├─────────────┴───────────────────────┴──────────────┤
//   │                  shell  (dock, collapses)           │
//   └─────────────────────────────────────────────────────┘
export const generalistMode: ModeDef = {
  id: "generalist",
  name: "Generalist",
  allowUserSplits: false,
  defaultLayout: {
    // Outer horizontal split keeps the rail full-height; the shell dock
    // lives inside the right column so it only spans center+side, not the
    // entire window.
    type: "split",
    direction: "horizontal",
    sizes: [12, 88],
    minSizes: [12, 40],
    maxSizes: [25, 100],
    children: [
      { type: "tabs", slot: "rail", surfaces: ["projects"], active: "projects" },
      {
        type: "split",
        direction: "vertical",
        sizes: [82, 18],
        minSizes: [40, 0],
        children: [
          {
            type: "split",
            direction: "horizontal",
            sizes: [63, 37],
            minSizes: [30, 0],
            children: [
              { type: "tabs", slot: "center", surfaces: ["chat"], active: "chat" },
              {
                type: "tabs",
                slot: "side",
                surfaces: ["explorer", "context_explorer", "internal_notes", "action_board_detail"],
                active: "explorer",
                collapseWhenEmpty: true,
              },
            ],
          },
          {
            type: "tabs",
            slot: "dock",
            surfaces: ["shell"],
            active: "shell",
            collapseWhenEmpty: true,
          },
        ],
      },
    ],
  },
};
