// Drift gate: the typed route table must mirror the parked capability
// registry exactly. When a new snapshot is parked (harbor's deploy freeze),
// this test names every divergence — update routes.ts from the failures,
// never the other way around.
import { describe, expect, it } from "vitest";
import capabilities from "./capabilities.json";
import { NEXUS_CAPABILITIES_VERSION, NEXUS_ROUTES } from "./routes";

describe("nexus contract drift", () => {
  it("mirrors the parked capability registry byte-for-byte", () => {
    expect(NEXUS_CAPABILITIES_VERSION).toBe(capabilities.version);
    // Compare as plain JSON so optional-field presence differences surface.
    expect(JSON.parse(JSON.stringify(NEXUS_ROUTES))).toEqual(
      capabilities.routes,
    );
  });

  it("covers every read the surfaces depend on", () => {
    const reads = new Set(
      NEXUS_ROUTES.map((route) => route.read).filter(Boolean),
    );
    for (const read of [
      "thread.list",
      "thread.history",
      "agent.show",
      "agent.runtimes",
      "search.messages",
    ]) {
      expect(reads.has(read), `missing read: ${read}`).toBe(true);
    }
  });
});
