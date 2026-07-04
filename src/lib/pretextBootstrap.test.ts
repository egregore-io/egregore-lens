import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const PRETEXT_EXPORT_FILES = [
  "vendor/pretext/dist/layout.js",
  "vendor/pretext/dist/layout.d.ts",
  "vendor/pretext/dist/rich-inline.js",
  "vendor/pretext/dist/rich-inline.d.ts",
];

describe("@chenglou/pretext vendored bootstrap", () => {
  it("ships the export targets declared by vendor/pretext/package.json", () => {
    const root = resolve(__dirname, "../..");

    expect(
      PRETEXT_EXPORT_FILES.filter((file) => !existsSync(resolve(root, file))),
    ).toEqual([]);
  });
});
