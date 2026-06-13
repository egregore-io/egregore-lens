import { describe, expect, it } from "vitest";
import {
  createPaneFromContribution,
  createPaneInputForContribution,
  registerPaneContribution,
  type PaneContribution,
} from "./paneContributions";

describe("pane contribution scaffold associations", () => {
  it("converts scaffoldBinding metadata into associations for pane defaults", () => {
    const contribution: PaneContribution = {
      id: "phase6-scaffold-pane",
      kind: "scaffold",
      title: "Phase 6 Scaffold",
      scaffoldBinding: {
        direction: "state",
        scaffoldKey: "shell",
      },
      defaultPane: {
        kind: "shell",
        slot: "bottom",
      },
      Render: () => null,
    };
    registerPaneContribution(contribution);

    const pane = createPaneFromContribution(contribution);
    const input = createPaneInputForContribution(contribution.id);

    expect(pane?.surfaceBinding).toBeUndefined();
    expect(input?.surfaceBinding).toBeUndefined();
    expect(pane?.associations).toEqual([
      {
        type: "scaffold",
        scaffoldKey: "shell",
        role: "projector",
        direction: "state",
      },
    ]);
    expect(input?.associations).toEqual(pane?.associations);
  });
});
