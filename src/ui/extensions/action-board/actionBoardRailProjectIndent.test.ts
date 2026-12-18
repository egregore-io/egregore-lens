// Gate 2 round 1: in the Action Board rail the project names sat at uneven
// indents (Nexus, Lens, Marketing further in than Brilliance ERP): the row's
// button centred its label. Every name now starts at the same indent.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(join(process.cwd(), "src/ui/extensions/action-board", file), "utf8");

describe("the Action Board rail's project names", () => {
  it("start at one indent", () => {
    const css = read("action-board-rail.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = css.match(/\.lens-board-rail-project-row \.lens-board-rail-project-open\s*\{([^}]*)\}/);
    expect(rule, "a rule for the project row's open button").toBeTruthy();
    expect(rule![1]).toMatch(/justify-content:\s*flex-start/);
    expect(rule![1]).toMatch(/text-align:\s*start/);
    // The row's open button carries the class.
    expect(read("ActionBoardRail.tsx")).toMatch(/className="lens-board-rail-project-open /);
  });
});
