import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  new URL("../../../scripts/electron-dev.mjs", import.meta.url),
  "utf8",
);

describe("Electron dev launcher GL flags", () => {
  it("routes SwiftShader through ANGLE instead of the rejected use-gl value", () => {
    expect(source).toContain('glBackend === "swiftshader"');
    expect(source).toContain('"--use-gl=angle", "--use-angle=swiftshader"');
    expect(source).not.toContain('electronArgs.push("--use-gl=swiftshader")');
  });
});
