import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(__dirname, "../../../..");

// Tiles, the expand layer and popped-out overlays wear the ONE surface frame
// (docs/contracts/surface-frame.md); the left rail and the window's OS bar
// keep the shared title-bar primitive.
const framedFiles = [
  "src/ui/workbench/layout/TileFrame.tsx",
  "src/ui/workbench/layout/FloatingSurfaceLayer.tsx",
  "src/ui/workbench/chrome/NativePaneWindow.tsx",
];

const foldedFiles = [
  {
    file: "src/ui/workbench/layout/RailRegion.tsx",
    minimumUses: 1,
    oldPatterns: [/<div\s+className="lens-rail-tile-frame-chrome"/],
  },
  {
    file: "src/ui/workbench/chrome/NativePaneWindow.tsx",
    minimumUses: 1,
    oldPatterns: [/<div\s+className="lens-shell-pane-titlebar"/],
  },
];

describe("SurfaceFrame adoption", () => {
  it("frames every placement with the one surface frame, never a hand-rolled bar", () => {
    for (const file of framedFiles) {
      const source = readFileSync(resolve(repoRoot, file), "utf8");
      expect(source, file).toMatch(/<SurfaceFrame\b/);
      expect(source, file).not.toMatch(/ChromeActionButton/);
    }
  });
});

describe("SurfaceTitleBar adoption", () => {
  it("keeps surface chrome titlebars on the shared primitive", () => {
    for (const { file, minimumUses, oldPatterns } of foldedFiles) {
      const source = readFileSync(resolve(repoRoot, file), "utf8");
      const uses = source.match(/<SurfaceTitleBar\b/g)?.length ?? 0;

      expect(uses, file).toBeGreaterThanOrEqual(minimumUses);
      for (const pattern of oldPatterns) {
        expect(source, `${file} still hand-rolls ${pattern}`).not.toMatch(
          pattern,
        );
      }
    }
  });
});
