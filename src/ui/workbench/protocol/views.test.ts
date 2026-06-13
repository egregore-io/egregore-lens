import { describe, expect, it } from "vitest";
import {
  createPaneInputForViewPane,
  extensionPaneContributionId,
} from "@/ui/workbench/protocol";

describe("workbench view pane contracts", () => {
  it("creates extension pane inputs for non-surface slots", () => {
    const input = createPaneInputForViewPane(
      {
        closable: false,
        contributionId: "extension",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding-files",
        focus: false,
        id: "coding-files-left",
        params: { projectId: "p1" },
        slot: "left",
        title: "Files",
      },
      { sessionId: "s1" },
    );

    expect(input).toMatchObject({
      chrome: "rail",
      closable: false,
      componentId: extensionPaneContributionId(
        "lens.projects",
        "project-coding-files",
      ),
      extensionId: "lens.projects",
      extensionSurfaceId: "project-coding-files",
      focus: false,
      id: "coding-files-left",
      kind: "extension",
      params: { projectId: "p1", sessionId: "s1" },
      slot: "left",
      title: "Files",
    });
  });

  it("does not invent panes for unresolved non-extension contributions", () => {
    expect(
      createPaneInputForViewPane({
        contributionId: "not-registered",
        slot: "left",
      }),
    ).toBeNull();
  });
});
