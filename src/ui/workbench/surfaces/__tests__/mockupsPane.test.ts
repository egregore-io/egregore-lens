import { afterEach, describe, expect, it } from "vitest";
import { getPaneContribution, registeredSurfaceDefinition } from "@/ui/workbench/protocol";
import { listPanePickerContributions } from "@/ui/workbench/protocol/panePickerContribution";
import { createDefaultWorkbenchSlots } from "@/ui/workbench/protocol/defaultPanes";
import { mockupsPaneContribution, registerMockupsPane } from "@/ui/features/mockups/register";
import { MOCKUPS_SURFACE_ID } from "@/ui/features/mockups/mockupsSurface";
import { surfaceKindForActivatedPane } from "@/ui/workbench/routing/paneActivation";
import {
  registerNativePanePickerContributions,
  resetNativePanePickerContributionsForTest,
} from "../nativePanePickerContributions";
import { getSurfaceContribution, registerDefaultSurfaces } from "../index";
import {
  SURFACE_TO_PANE_CONTRIBUTION,
  SURFACE_TO_PANE_KIND,
  defaultDetachableForKind,
} from "../surfacePaneIds";

describe("mockups pane (C47 P1–P2)", () => {
  afterEach(() => resetNativePanePickerContributionsForTest());

  it("is a native surface kind that round-trips through its pane contribution", () => {
    registerDefaultSurfaces();
    expect(getSurfaceContribution("mockups")?.defaultRegion).toBe("right");
    expect(SURFACE_TO_PANE_KIND.mockups).toBe("mockups");
    expect(SURFACE_TO_PANE_CONTRIBUTION.mockups).toBe(MOCKUPS_SURFACE_ID);
    expect(surfaceKindForActivatedPane(MOCKUPS_SURFACE_ID)).toBe("mockups");
    expect(defaultDetachableForKind("mockups")).toBe(true);
  });

  it("registers one pane per region", () => {
    registerMockupsPane();
    expect(getPaneContribution(MOCKUPS_SURFACE_ID)).toBe(mockupsPaneContribution);
    expect(mockupsPaneContribution).toMatchObject({
      kind: "native",
      title: "Mock-ups",
      cardinality: 1,
      headerInset: "offset",
      detachable: true,
    });
    expect(registeredSurfaceDefinition({ kind: "mockups" })?.cardinality).toBe(1);
  });

  it("is not offered in New pane", () => {
    registerMockupsPane();
    registerNativePanePickerContributions();
    const entries = listPanePickerContributions();
    expect(entries.length).toBeGreaterThan(0);
    expect(
      entries.filter(
        (entry) => entry.open.surfaceId === MOCKUPS_SURFACE_ID || /mock/i.test(entry.id),
      ),
    ).toEqual([]);
  });

  it("is not in the default layout", () => {
    registerMockupsPane();
    const slots = createDefaultWorkbenchSlots();
    const panes = [...slots.left, ...slots.main, ...slots.right, ...slots.bottom];
    expect(panes.some((pane) => pane.kind === "mockups")).toBe(false);
  });
});
