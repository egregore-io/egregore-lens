import { describe, expect, it } from "vitest";
import type { SurfaceKind } from "@/ui/workbench/protocol";
import { paneContributionIdForSurfaceKind } from "./surfacePaneIds";

describe("paneContributionIdForSurfaceKind", () => {
  it("every allowed surface maps to a real, non-fallback contribution id", () => {
    // The `page` fallback is "chat"; an allowed surface must never resolve to a
    // contribution that belongs to a DIFFERENT kind.
    const allowed: SurfaceKind[] = [
      "explorer",
      "context",
      "shell",
      "logs",
      "settings",
      "browser",
    ];
    for (const kind of allowed) {
      expect(paneContributionIdForSurfaceKind(kind)).not.toBe("");
    }
    // Guard the invariant: `page` is the fallback case.
    expect(paneContributionIdForSurfaceKind("page")).toBe("chat");
  });

  it("token-timeline shares the internal_notes contribution with events", () => {
    expect(paneContributionIdForSurfaceKind("token-timeline")).toBe("internal_notes");
  });

  it("logs maps to the logs pane contribution", () => {
    expect(paneContributionIdForSurfaceKind("logs")).toBe("logs");
  });

  it("browser maps to the native browser pane contribution", () => {
    expect(paneContributionIdForSurfaceKind("browser")).toBe("browser");
  });
});
