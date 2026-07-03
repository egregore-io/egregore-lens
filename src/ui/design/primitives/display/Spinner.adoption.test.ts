import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(process.cwd(), "src/ui");
const primitivesCssPath = join(process.cwd(), "src/ui/design/primitives/primitives.css");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) return sourceFiles(path);
    if (path.endsWith(".ts") || path.endsWith(".tsx")) return [path];
    return [];
  });
}

describe("Spinner adoption", () => {
  it("does not hand-roll loading spinners with lucide Loader2 under src/ui", () => {
    const offenders = sourceFiles(root)
      .filter((path) => !path.endsWith("Spinner.adoption.test.ts"))
      .filter((path) => readFileSync(path, "utf8").includes("Loader2"))
      .map((path) => relative(process.cwd(), path));

    expect(offenders).toEqual([]);
  });

  it("keeps spinner color toneable through currentColor", () => {
    const css = readFileSync(primitivesCssPath, "utf8");

    expect(css).toContain("border-top-color: currentColor");
  });
});
