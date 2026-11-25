import { createRequire } from "node:module";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const {
  createArtifactServerRegistry,
  stableArtifactPort,
} = require("../../../electron/artifactServer.cjs");

describe("Electron scoped artifact server registry", () => {
  it("uses exactly two stable scopes", () => {
    expect(stableArtifactPort("lens")).toBe(17631);
    expect(stableArtifactPort("project")).toBe(17632);
    expect(() => stableArtifactPort("session")).toThrow("Unknown artifact server scope");
  });

  it("serves only files under registered roots", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "lens-artifact-root-"));
    const outsideRoot = await mkdtemp(path.join(os.tmpdir(), "lens-artifact-outside-"));
    const inside = path.join(root, "index.html");
    const outside = path.join(outsideRoot, "secret.html");
    await writeFile(inside, "<h1>ok</h1>");
    await writeFile(outside, "<h1>no</h1>");

    const registry = createArtifactServerRegistry({
      lensPort: 17631,
      projectPort: 17632,
    });
    const reg = registry.registerRoot("project", root);

    expect(registry.urlForPath("project", inside)).toBe(
      `http://127.0.0.1:17632/${reg.token}/files/${encodeURIComponent(await realpath(inside))}`,
    );
    expect(() => registry.urlForPath("project", outside)).toThrow(
      "Artifact path is outside registered project roots.",
    );
  });

  it("allows only the configured app origin to read registered files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "lens-artifact-cors-"));
    const inside = path.join(root, "report.pdf");
    await writeFile(inside, "%PDF-1.4\n");

    const registry = createArtifactServerRegistry({
      lensPort: 17641,
      projectPort: 17642,
      allowedOrigins: ["http://localhost:1421"],
    });
    registry.registerRoot("project", root);
    await registry.start("project");
    const url = registry.urlForPath("project", inside);

    try {
      const allowed = await fetch(url, {
        headers: { Origin: "http://localhost:1421" },
      });
      expect(allowed.headers.get("access-control-allow-origin")).toBe(
        "http://localhost:1421",
      );

      const denied = await fetch(url, {
        headers: { Origin: "http://evil.localhost:1421" },
      });
      expect(denied.status).toBe(403);
      expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await registry.stop("project");
    }
  });

  it("tracks localhost processes separately from artifact scopes", () => {
    const registry = createArtifactServerRegistry();

    registry.registerLocalhost({
      port: 5173,
      owner: "agent",
      purpose: "vite preview",
      pid: 1234,
    });

    expect(registry.listLocalhost()).toEqual([
      {
        port: 5173,
        owner: "agent",
        purpose: "vite preview",
        pid: 1234,
      },
    ]);
  });
});
