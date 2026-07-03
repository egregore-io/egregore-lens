import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promoteManifest } from "../loadManifests";

type ManifestFixture = {
  name: string;
  folder: string;
  valid: boolean;
  errorContains?: string[];
  raw: unknown;
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(__dirname, "../schema/fixtures");

function readFixtures(): ManifestFixture[] {
  return fs
    .readdirSync(fixturesDir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => {
      const fixture = JSON.parse(
        fs.readFileSync(path.join(fixturesDir, file), "utf8"),
      ) as ManifestFixture;
      return fixture;
    });
}

describe("shared plugin manifest fixture corpus (TS)", () => {
  for (const fixture of readFixtures()) {
    it(`${fixture.valid ? "accepts" : "rejects"} ${fixture.name}`, () => {
      const result = promoteManifest(fixture.folder, fixture.raw);

      if (fixture.valid) {
        expect(result.error).toBeNull();
        expect(result.manifest?.id).toBe(fixture.folder);
        return;
      }

      expect(result.manifest).toBeNull();
      expect(result.error).toBeTruthy();
      for (const expected of fixture.errorContains ?? []) {
        expect(result.error).toContain(expected);
      }
    });
  }
});
