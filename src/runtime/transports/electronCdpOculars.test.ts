import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ocularRoot = fileURLToPath(
  new URL("../../../internal/testing/", import.meta.url),
);

describe("Electron CDP ocular lifecycle", () => {
  it("never closes an attached live Electron browser", () => {
    const offenders: string[] = [];

    for (const name of readdirSync(ocularRoot).filter((entry) =>
      entry.endsWith(".mjs"),
    )) {
      const source = readFileSync(`${ocularRoot}/${name}`, "utf8");
      const attachment = source.match(
        /const\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+chromium\.connectOverCDP\(/,
      );
      if (!attachment) continue;
      const variable = attachment[1]!;
      if (new RegExp(`\\b${variable}\\.close\\s*\\(`).test(source)) {
        offenders.push(name);
      }
    }

    expect(offenders).toEqual([]);
  });
});
