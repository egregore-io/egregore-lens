import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promoteManifest } from "../loadManifests";
import type { PluginManifest } from "../manifest";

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

function expectNexusBornNativeShape(manifest: PluginManifest) {
  const surfaces = manifest.contributes.surfaces ?? [];
  expect(surfaces.map((surface) => surface.id)).toEqual([
    "nexus",
    "nexus-conversation",
    "nexus-pane",
  ]);

  const byId = new Map(surfaces.map((surface) => [surface.id, surface]));
  expect(byId.get("nexus")).toMatchObject({
    slot: "main",
    chrome: "main",
    headerInset: "offset",
    presentation: "view",
    restorableParams: ["view"],
  });
  expect(byId.get("nexus-conversation")).toMatchObject({
    slot: "main",
    chrome: "main",
    headerInset: "under",
    presentation: "chat",
    listed: false,
    restorableParams: ["mode", "target"],
  });
  expect(byId.get("nexus-pane")).toMatchObject({
    slot: "right",
    chrome: "inspector",
    listed: false,
    regionClaim: "exclusive",
    companionOf: "nexus",
  });
  expect(manifest.sidecars).toEqual([
    {
      id: "gateway",
      command: ["nexus", "daemon"],
      health: { kind: "http", url: "/api/v1/capabilities" },
      restart: "backoff",
    },
  ]);
}

describe("shared plugin manifest fixture corpus (TS)", () => {
  for (const fixture of readFixtures()) {
    it(`${fixture.valid ? "accepts" : "rejects"} ${fixture.name}`, () => {
      const result = promoteManifest(fixture.folder, fixture.raw);

      if (fixture.valid) {
        expect(result.error).toBeNull();
        expect(result.manifest?.id).toBe(fixture.folder);
        if (Object.prototype.hasOwnProperty.call(fixture.raw, "logo")) {
          expect(result.manifest).toHaveProperty(
            "logo",
            (fixture.raw as Record<string, unknown>).logo,
          );
        }
        return;
      }

      expect(result.manifest).toBeNull();
      expect(result.error).toBeTruthy();
      for (const expected of fixture.errorContains ?? []) {
        expect(result.error).toContain(expected);
      }
    });
  }

  it("pins the nexus born-native fixture to three declared surfaces plus gateway sidecar", () => {
    const fixture = readFixtures().find((item) => item.name === "valid-nexus");
    expect(fixture).toBeTruthy();
    const result = promoteManifest(fixture!.folder, fixture!.raw);
    expect(result.error).toBeNull();
    expectNexusBornNativeShape(result.manifest!);
  });

  it("accepts bounded cardinal surface state and rejects invalid declarations", () => {
    const valid = {
      id: "lens.cardinal",
      name: "Cardinal fixture",
      version: "0.0.1",
      contributes: {
        surfaces: [{
          id: "cardinal",
          label: "Cardinal",
          slot: "right",
          chrome: "inspector",
          cardinality: 1,
          initialState: { open: true },
        }],
      },
    };

    const accepted = promoteManifest("lens.cardinal", valid);
    expect(accepted.error).toBeNull();
    expect(accepted.manifest?.contributes.surfaces?.[0]).toMatchObject({
      cardinality: 1,
      initialState: { open: true },
    });

    for (const [field, value] of [
      ["cardinality", 2],
      ["initialState", []],
    ] as const) {
      const raw = structuredClone(valid) as Record<string, any>;
      raw.contributes.surfaces[0][field] = value;
      const rejected = promoteManifest("lens.cardinal", raw);
      expect(rejected.manifest).toBeNull();
      expect(rejected.error).toContain(field);
    }
  });
});
