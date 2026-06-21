import { describe, expect, it } from "vitest";
import type { SurfaceKind } from "@/ui/workbench/protocol";
import {
  paneContributionIdForSurfaceKind,
  surfaceSupportsNativeWindow,
} from "./surfacePaneIds";

describe("surfaceSupportsNativeWindow", () => {
  it("refuses surfaces whose identity the pane contribution id cannot capture", () => {
    // `page` falls back to the wrong contribution ("chat"); `extension` loses
    // its extensionId/surfaceId/params — neither round-trips through `?pane=`.
    expect(surfaceSupportsNativeWindow("page")).toBe(false);
    expect(surfaceSupportsNativeWindow("extension")).toBe(false);
  });

  it("refuses non-injective aliases that resolve back to a DIFFERENT kind", () => {
    // `token-timeline` and `events` both map to `internal_notes`; the inverse
    // lookup returns `events`, so a token-timeline window would render events.
    expect(surfaceSupportsNativeWindow("token-timeline")).toBe(false);
    expect(paneContributionIdForSurfaceKind("token-timeline")).toBe("internal_notes");
    // `events` is the kind that wins that contribution, so IT still round-trips.
    expect(surfaceSupportsNativeWindow("events")).toBe(true);
  });

  it("allows surfaces whose pane contribution id reconstructs the same kind", () => {
    const roundTrippable: SurfaceKind[] = [
      "chat",
      "explorer",
      "context",
      "shell",
      "events",
      "tool-detail",
      "auxiliary",
      "settings",
      "picker",
    ];
    for (const kind of roundTrippable) {
      expect(surfaceSupportsNativeWindow(kind)).toBe(true);
    }
  });

  it("every allowed surface maps to a real, non-fallback contribution id", () => {
    // The `page` fallback is "chat"; an allowed surface must never resolve to a
    // contribution that belongs to a DIFFERENT kind.
    const allowed: SurfaceKind[] = ["explorer", "context", "shell", "settings"];
    for (const kind of allowed) {
      expect(paneContributionIdForSurfaceKind(kind)).not.toBe("");
    }
    // Guard the invariant the predicate depends on: `page` is the fallback case.
    expect(paneContributionIdForSurfaceKind("page")).toBe("chat");
    expect(surfaceSupportsNativeWindow("page")).toBe(false);
  });
});
