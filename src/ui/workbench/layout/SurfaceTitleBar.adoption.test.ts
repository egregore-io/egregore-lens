import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(__dirname, "../../../..");

const foldedFiles = [
  {
    file: "src/ui/workbench/layout/TileFrame.tsx",
    minimumUses: 1,
    oldPatterns: [/<header\s+className="lens-tile-frame-chrome"/],
  },
  {
    file: "src/ui/workbench/layout/FloatingSurfaceLayer.tsx",
    minimumUses: 1,
    oldPatterns: [/<header\s+className="lens-floating-surface-bar"/],
  },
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
