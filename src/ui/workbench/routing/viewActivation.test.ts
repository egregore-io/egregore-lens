import { describe, expect, it } from "vitest";
import { serializeLayout } from "@/stores/workbench/layout";
import {
  createDefaultLayout,
  createIdFactory,
  getWorkbenchView,
  replaceRegionSurface,
  viewCompositionForView,
} from "@/ui/workbench/protocol";
import {
  deactivationFallbackForComposition,
  deactivationPlanForComposition,
  viewMainSurfacePresent,
} from "./viewActivation";
import "@/ui/workbench/views/register";

describe("view activation composition helpers", () => {
  it("detects active main surfaces from composition seed identity", () => {
    const view = getWorkbenchView("settings");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!);
    const ids = createIdFactory();
    const defaultLayout = createDefaultLayout(ids);
    const settingsLayout = replaceRegionSurface(
      defaultLayout,
      "main",
      {
        kind: "settings",
        surfaceId: "settings",
        title: "Settings",
      },
      ids,
    ).state;

    expect(viewMainSurfacePresent(composition, defaultLayout)).toBe(false);
    expect(viewMainSurfacePresent(composition, settingsLayout)).toBe(true);
  });

  it("falls back by replacing main and closing every claimed optional region", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!);

    const fallback = deactivationFallbackForComposition(composition);

    expect(fallback.mainSurface).toMatchObject({
      kind: "chat",
      closePolicy: "locked",
      regionAffinity: "main",
    });
    expect([...fallback.closeRegions].sort()).toEqual(["bottom", "right"]);
    expect(fallback.restoreRails).toEqual(["left"]);
  });

  it("prefers a valid restore snapshot and falls back only when it is unusable", () => {
    const view = getWorkbenchView("settings");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!);
    const ids = createIdFactory();
    const layout = createDefaultLayout(ids);

    const restored = deactivationPlanForComposition(
      composition,
      serializeLayout(layout),
    );
    expect(restored.restoredLayout?.schemaVersion).toBe(2);
    expect(restored.fallback).toBeNull();

    const corrupt = deactivationPlanForComposition(composition, "{nope");
    expect(corrupt.restoredLayout).toBeNull();
    expect(corrupt.fallback?.mainSurface).toMatchObject({
      kind: "chat",
      closePolicy: "locked",
    });
  });
});
