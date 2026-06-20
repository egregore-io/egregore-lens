import { describe, expect, it } from "vitest";
import { surfaceOpenInputFromInstance } from "./tiling";
import type { SurfaceInstance } from "./tiling";

const base = (over: Partial<SurfaceInstance> = {}): SurfaceInstance => ({
  id: "s1",
  kind: "chat",
  title: "Source",
  closePolicy: "close-leaf",
  regionAffinity: "main",
  ...over,
});

describe("surfaceOpenInputFromInstance", () => {
  it("carries content identity (session / extension / params)", () => {
    const input = surfaceOpenInputFromInstance(
      base({
        kind: "extension",
        sessionId: "sess-9",
        extensionId: "ext-a",
        extensionSurfaceId: "surf-b",
        params: { projectId: "p1" },
      }),
    );
    expect(input.kind).toBe("extension");
    expect(input.sessionId).toBe("sess-9");
    expect(input.extensionId).toBe("ext-a");
    expect(input.extensionSurfaceId).toBe("surf-b");
    expect(input.params).toEqual({ projectId: "p1" });
  });

  it("carries title, close policy, companionOf, region claim, and associations", () => {
    const companionOf = { extensionId: "ext-a", extensionSurfaceId: "surf-b" };
    const associations: SurfaceInstance["associations"] = [
      { type: "project", projectId: "p1", role: "home" },
    ];
    const input = surfaceOpenInputFromInstance(
      base({
        title: "Profiles",
        closePolicy: "close-region-if-last",
        regionClaim: "shared",
        companionOf,
        associations,
      }),
    );
    expect(input.title).toBe("Profiles");
    expect(input.closePolicy).toBe("close-region-if-last");
    expect(input.regionClaim).toBe("shared");
    expect(input.companionOf).toEqual(companionOf);
    expect(input.associations).toEqual(associations);
  });

  it("downgrades the locked singleton policy so a derived clone stays closable", () => {
    const input = surfaceOpenInputFromInstance(base({ closePolicy: "locked" }));
    expect(input.closePolicy).toBe("close-leaf");
  });

  it("omits absent optional fields instead of emitting undefined keys", () => {
    const input = surfaceOpenInputFromInstance(base());
    expect("sessionId" in input).toBe(false);
    expect("extensionId" in input).toBe(false);
    expect("companionOf" in input).toBe(false);
    expect("associations" in input).toBe(false);
    expect("params" in input).toBe(false);
  });
});
