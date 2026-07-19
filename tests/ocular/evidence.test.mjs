// Canonical E2/G1 evidence-bundle contract (Paul's lab finding, 2026-07-19):
// meta.json + screenshot.jpeg alone must never count as candidate evidence.
import { describe, it, expect } from "vitest";
import {
  REQUIRED_EVIDENCE, missingEvidence, buildManifest, EVIDENCE_SCHEMA,
} from "./evidence.mjs";

describe("REQUIRED_EVIDENCE", () => {
  it("names every canonical artifact Paul listed", () => {
    for (const n of [
      "meta.json", "screenshot.jpeg", "dom.html", "console.json",
      "network.json", "ws-frames.json", "process.json", "manifest.json",
    ]) expect(REQUIRED_EVIDENCE).toContain(n);
  });
});

describe("missingEvidence", () => {
  it("empty for a complete directory", () => {
    expect(missingEvidence([...REQUIRED_EVIDENCE])).toEqual([]);
  });
  it("meta+screenshot alone is NOT candidate evidence", () => {
    const missing = missingEvidence(["meta.json", "screenshot.jpeg"]);
    expect(missing).toContain("dom.html");
    expect(missing).toContain("console.json");
    expect(missing).toContain("network.json");
    expect(missing).toContain("ws-frames.json");
    expect(missing).toContain("process.json");
    expect(missing).toContain("manifest.json");
  });
});

describe("buildManifest", () => {
  const identity = {
    gitSha: "07249bdd", lensVersion: "0.0.0", node: "v24.12.0",
    platform: "linux", ocularLab: true,
    nexusAgentId: "a_x", nexusSessionId: "s_x",
    cdpUrl: "http://127.0.0.1:9222", gatewayUrl: "http://localhost:4100",
  };
  const fullHashes = Object.fromEntries(
    REQUIRED_EVIDENCE.filter((n) => n !== "manifest.json").map((n) => [n, "ab".repeat(32)]),
  );

  it("candidate-grade when every artifact is hashed", () => {
    const m = buildManifest({
      caseId: "O1", status: "PASS", identity,
      hashes: fullHashes, createdAt: "2026-07-19T19:13:29Z",
    });
    expect(m.schema).toBe(EVIDENCE_SCHEMA);
    expect(m.candidateGrade).toBe(true);
    expect(m.missing).toEqual([]);
    expect(m.identity).toBe(identity);
    expect(m.artifacts["dom.html"]).toBe("ab".repeat(32));
    expect(m.createdAt).toBe("2026-07-19T19:13:29Z");
  });

  it("partial bundle is flagged, never silently candidate-grade", () => {
    const m = buildManifest({
      caseId: "O2", status: "PASS", identity,
      hashes: { "meta.json": "cd".repeat(32), "screenshot.jpeg": "ef".repeat(32) },
      createdAt: "2026-07-19T19:13:29Z",
    });
    expect(m.candidateGrade).toBe(false);
    expect(m.missing).toContain("dom.html");
    expect(m.missing).toContain("process.json");
    expect(m.missing).not.toContain("manifest.json"); // cannot hash itself
  });
});
