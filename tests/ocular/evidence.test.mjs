// Canonical E2/G1 evidence-bundle contract (Maintainer's lab finding):
// meta.json + screenshot.jpeg alone must never count as candidate evidence.
import { describe, it, expect } from "vitest";
import {
  REQUIRED_EVIDENCE, missingEvidence, buildManifest, EVIDENCE_SCHEMA,
} from "./evidence.mjs";

describe("REQUIRED_EVIDENCE", () => {
  it("names every canonical artifact Researcher listed", () => {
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
    runId: "burn-20260719", readinessSha256: "f".repeat(64),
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

// ---- run-scoped candidate evidence (Maintainer's audit blocker 3, m_e79a06e8) ----
import { identityBound } from "./evidence.mjs";

describe("identity binding fails closed", () => {
  const bound = {
    runId: "burn-20260719", readinessSha256: "f".repeat(64),
    gitSha: "x", node: "v24.12.0", platform: "linux", ocularLab: true,
  };
  const fullHashes = Object.fromEntries(
    REQUIRED_EVIDENCE.filter((n) => n !== "manifest.json").map((n) => [n, "ab".repeat(32)]),
  );

  it("identityBound requires runId + 64-hex readiness sha", () => {
    expect(identityBound(bound)).toBe(true);
    expect(identityBound({ ...bound, runId: undefined })).toBe(false);
    expect(identityBound({ ...bound, runId: "" })).toBe(false);
    expect(identityBound({ ...bound, readinessSha256: "abc" })).toBe(false);
    expect(identityBound({ ...bound, readinessSha256: undefined })).toBe(false);
  });

  it("identityBound enforces the expected binding when provided", () => {
    const expected = { runId: "burn-20260719", readinessSha256: "f".repeat(64) };
    expect(identityBound(bound, expected)).toBe(true);
    expect(identityBound(bound, { ...expected, runId: "burn-OTHER" })).toBe(false);
    expect(identityBound(bound, { ...expected, readinessSha256: "e".repeat(64) })).toBe(false);
  });

  it("candidateGrade is false when identity is unbound even with full artifacts", () => {
    const m = buildManifest({
      caseId: "O1", status: "PASS",
      identity: { ...bound, readinessSha256: "not-a-sha" },
      hashes: fullHashes, createdAt: "2026-07-20T00:00:00Z",
    });
    expect(m.identityBound).toBe(false);
    expect(m.candidateGrade).toBe(false);
  });

  it("candidateGrade is false on expected-binding mismatch", () => {
    const m = buildManifest({
      caseId: "O1", status: "PASS", identity: bound, hashes: fullHashes,
      createdAt: "2026-07-20T00:00:00Z",
      expected: { runId: "burn-OTHER", readinessSha256: "f".repeat(64) },
    });
    expect(m.candidateGrade).toBe(false);
  });

  it("candidateGrade holds with full artifacts + matching binding", () => {
    const m = buildManifest({
      caseId: "O1", status: "PASS", identity: bound, hashes: fullHashes,
      createdAt: "2026-07-20T00:00:00Z",
      expected: { runId: "burn-20260719", readinessSha256: "f".repeat(64) },
    });
    expect(m.identityBound).toBe(true);
    expect(m.candidateGrade).toBe(true);
  });
});

// ---- canonical ocular-evidence/2 case producer (Maintainer m_7fca9eff/m_8eb06886) ----
import {
  buildCaseManifest, caseArtifactNames,
  OCULAR_ARTIFACT_NAMES, WEBUI_ARTIFACT_NAMES, MECHANISM_CASES, CASE_SCHEMA,
} from "./evidence.mjs";

describe("caseArtifactNames", () => {
  it("O-cases carry the 9 canonical artifacts including pactbin2", () => {
    expect(caseArtifactNames("O1")).toEqual([
      "preScreenshot", "postScreenshot", "dom", "console", "network",
      "websocket", "processLogs", "health", "pactbin2",
    ]);
    expect(OCULAR_ARTIFACT_NAMES).toHaveLength(9);
  });
  it("W-cases carry the same set minus pactbin2", () => {
    expect(caseArtifactNames("W1")).toEqual([...WEBUI_ARTIFACT_NAMES]);
    expect(caseArtifactNames("W8")).not.toContain("pactbin2");
    expect(WEBUI_ARTIFACT_NAMES).toHaveLength(8);
  });
  it("mechanism cases O3/O4 append the mechanism artifact", () => {
    for (const id of MECHANISM_CASES) {
      expect(caseArtifactNames(id).at(-1)).toBe("mechanism");
    }
    expect(caseArtifactNames("O5")).not.toContain("mechanism");
  });
  it("rejects unknown ids (no pseudocases, no O19, no W9)", () => {
    for (const bad of ["O3a", "O19", "W9", "X1", ""]) {
      expect(() => caseArtifactNames(bad), bad).toThrow(/unknown case id/);
    }
  });
});

describe("buildCaseManifest (ocular-evidence/2)", () => {
  const readiness = "a".repeat(64);
  const arts = (caseId) => Object.fromEntries(
    caseArtifactNames(caseId).map((n, i) => [
      n, { path: `cases/${caseId}/${n}.bin`, sha256: String(i % 10).repeat(64) },
    ]),
  );
  const mech = { pushFrames: 3, postCommitWakes: 2, timerReads: 0 };

  it("emits exactly the v2 field set with pinned PASS outcome", () => {
    const m = buildCaseManifest({ caseId: "O1", runId: "burn-1", readinessSha256: readiness, artifacts: arts("O1") });
    expect(Object.keys(m).sort()).toEqual([
      "artifacts", "case", "error", "failureCount", "flaky", "partial",
      "readinessSha256", "refused", "requiredArtifacts", "runId",
      "schema", "schemaVersion", "skipped", "status", "surface",
    ]);
    expect(m.schemaVersion).toBe(1);
    expect(m.schema).toBe(CASE_SCHEMA);
    expect(m.schema).toBe("ocular-evidence/2");
    expect(m.surface).toBe("ocular");
    expect(m.status).toBe("PASS");
    expect(m.error).toBeNull();
    expect(m.partial).toBe(false);
    expect(m.flaky).toBe(false);
    expect(m.skipped).toBe(false);
    expect(m.refused).toBe(false);
    expect(m.failureCount).toBe(0);
    expect(m.requiredArtifacts).toEqual([...OCULAR_ARTIFACT_NAMES]);
    expect(Object.keys(m.artifacts)).toEqual([...OCULAR_ARTIFACT_NAMES]);
  });

  it("W-case surface is webui with the 8-artifact set", () => {
    const m = buildCaseManifest({ caseId: "W2", runId: "burn-1", readinessSha256: readiness, artifacts: arts("W2") });
    expect(m.surface).toBe("webui");
    expect(m.requiredArtifacts).not.toContain("pactbin2");
  });

  it("binds to runId + readinessSha256 only — no invented candidate identity", () => {
    expect(() => buildCaseManifest({ caseId: "O1", runId: "", readinessSha256: readiness, artifacts: arts("O1") }))
      .toThrow(/runId/);
    // a sha256:-prefixed digest is NOT a readiness sha — fail closed
    expect(() => buildCaseManifest({ caseId: "O1", runId: "r", readinessSha256: `sha256:${readiness}`, artifacts: arts("O1") }))
      .toThrow(/64-hex readinessSha256/);
    const m = buildCaseManifest({ caseId: "O1", runId: "r", readinessSha256: readiness, artifacts: arts("O1") });
    expect(m).not.toHaveProperty("candidateDigest");
    expect(m).not.toHaveProperty("candidateSha256");
  });

  it("fails closed on artifact set drift: missing, extra, dup paths, bad shapes", () => {
    const missing = arts("O1"); delete missing.health;
    expect(() => buildCaseManifest({ caseId: "O1", runId: "r", readinessSha256: readiness, artifacts: missing }))
      .toThrow(/exactly:/);
    const extra = { ...arts("O1"), rogue: { path: "cases/O1/rogue", sha256: "b".repeat(64) } };
    expect(() => buildCaseManifest({ caseId: "O1", runId: "r", readinessSha256: readiness, artifacts: extra }))
      .toThrow(/exactly:/);
    const dup = arts("O1"); dup.dom = { ...dup.console };
    expect(() => buildCaseManifest({ caseId: "O1", runId: "r", readinessSha256: readiness, artifacts: dup }))
      .toThrow(/duplicate artifact path/);
    for (const badPath of ["/abs/path", "a\\b", "a/../b", ""]) {
      const bad = arts("O1"); bad.dom = { path: badPath, sha256: "c".repeat(64) };
      expect(() => buildCaseManifest({ caseId: "O1", runId: "r", readinessSha256: readiness, artifacts: bad }), badPath)
        .toThrow(/relative POSIX path/);
    }
    const badSha = arts("O1"); badSha.dom = { path: "cases/O1/dom", sha256: "zz" };
    expect(() => buildCaseManifest({ caseId: "O1", runId: "r", readinessSha256: readiness, artifacts: badSha }))
      .toThrow(/64-hex/);
  });

  it("every artifact must share the case manifest's own directory", () => {
    const strays = arts("O1");
    strays.dom = { path: "cases/O2/dom.html", sha256: "d".repeat(64) };
    expect(() => buildCaseManifest({ caseId: "O1", runId: "r", readinessSha256: readiness, artifacts: strays }))
      .toThrow(/manifest's own directory/);
  });

  it("O3/O4 demand mechanism evidence: push observed, zero timer reads", () => {
    expect(() => buildCaseManifest({ caseId: "O3", runId: "r", readinessSha256: readiness, artifacts: arts("O3") }))
      .toThrow(/mechanism evidence/);
    expect(() => buildCaseManifest({ caseId: "O3", runId: "r", readinessSha256: readiness, artifacts: arts("O3"), mechanism: { ...mech, timerReads: 2 } }))
      .toThrow(/timerReads===0/);
    expect(() => buildCaseManifest({ caseId: "O4", runId: "r", readinessSha256: readiness, artifacts: arts("O4"), mechanism: { ...mech, pushFrames: 0 } }))
      .toThrow(/pushFrames>=1/);
    const m = buildCaseManifest({ caseId: "O3", runId: "r", readinessSha256: readiness, artifacts: arts("O3"), mechanism: mech });
    expect(m.mechanism).toEqual({ pushFrames: 3, postCommitWakes: 2, timerReads: 0 });
    expect(m.requiredArtifacts.at(-1)).toBe("mechanism");
  });

  it("non-mechanism cases must not smuggle a mechanism object", () => {
    expect(() => buildCaseManifest({ caseId: "O5", runId: "r", readinessSha256: readiness, artifacts: arts("O5"), mechanism: mech }))
      .toThrow(/must not carry mechanism/);
  });
});

// ---- writeCanonicalCase: representative payloads, atomic publish, retry safety ----
import fsw from "node:fs";
import osw from "node:os";
import pathw from "node:path";
import { createHash } from "node:crypto";
import { writeCanonicalCase, invalidateCanonicalCase, ARTIFACT_FILENAMES } from "./evidence.mjs";

const GW = "http://localhost:4100";
const HEALTH_URL = `${GW}/api/v1/health`;

const readiness = "a".repeat(64);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jfif-body"), Buffer.from([0xff, 0xd9])]);
// Representative pure payloads matching the pinned substance shapes.
const representativeBuffers = (caseId) => {
  const b = {
    preScreenshot: JPEG,
    postScreenshot: Buffer.concat([JPEG, Buffer.from("post")]),
    dom: "<html><body><main>workbench</main></body></html>",
    console: JSON.stringify({ messages: [{ type: "log", text: "boot" }], violations: [] }),
    network: JSON.stringify([{ url: "http://localhost:4100/api/v1/health", status: 200 }]),
    websocket: JSON.stringify([]),
    processLogs: JSON.stringify({
      capturedAt: "2026-07-20T00:00:00Z", runnerPid: 4242,
      rendererTarget: { id: "t1", url: "app://lens/index.html" },
      logs: {
        daemon: { path: "/lab/nexus/daemon.log", tail: "ok" },
        gateway: { path: "/lab/lab/gateway-start.log", tail: "ok" },
        lens: { path: "/lab/lab/lens.log", tail: "ok" },
      },
    }),
    health: JSON.stringify({ capturedAt: "2026-07-20T00:00:00Z", url: HEALTH_URL, status: 200, body: "{\"ok\":true}" }),
  };
  if (caseId.startsWith("O")) b.pactbin2 = Buffer.concat([Buffer.from("PACTBIN2"), Buffer.from("payload")]);
  return b;
};
const mkRoot = () => fsw.mkdtempSync(pathw.join(osw.tmpdir(), "ocular-canon-"));
const proveExactInventory = (runRoot, caseId, manifest) => {
  const caseDir = pathw.join(runRoot, "cases", caseId);
  const listed = fsw.readdirSync(caseDir).sort();
  expect(listed).toEqual(
    [...caseArtifactNames(caseId).map((n) => ARTIFACT_FILENAMES[n]), "manifest.json"].sort(),
  );
  expect(listed).not.toContain("meta.json");
  for (const name of caseArtifactNames(caseId)) {
    const rec = manifest.artifacts[name];
    expect(rec.path).toBe(`cases/${caseId}/${ARTIFACT_FILENAMES[name]}`);
    const bytes = fsw.readFileSync(pathw.join(runRoot, rec.path));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(rec.sha256);
  }
  expect(JSON.parse(fsw.readFileSync(pathw.join(caseDir, "manifest.json"), "utf-8"))).toEqual(manifest);
};

describe("writeCanonicalCase (representative bundles + substance shapes)", () => {
  it("representative O1 bundle publishes with exact file/hash inventory", () => {
    const runRoot = mkRoot();
    const manifest = writeCanonicalCase({
      runRoot, caseId: "O1", runId: "burn-1", readinessSha256: readiness, gatewayUrl: GW,
      buffers: representativeBuffers("O1"),
    });
    expect(manifest.schema).toBe("ocular-evidence/2");
    proveExactInventory(runRoot, "O1", manifest);
    // staging never survives publication
    expect(fsw.existsSync(pathw.join(runRoot, "cases", ".staging-O1"))).toBe(false);
  });

  it("representative W1 bundle (8 artifacts, no pactbin2) publishes", () => {
    const runRoot = mkRoot();
    const manifest = writeCanonicalCase({
      runRoot, caseId: "W1", runId: "burn-1", readinessSha256: readiness, gatewayUrl: GW,
      buffers: representativeBuffers("W1"),
    });
    expect(manifest.surface).toBe("webui");
    proveExactInventory(runRoot, "W1", manifest);
  });

  it("substance shapes fail closed: fake JPEG, non-HTML dom, violations, bad health, no magic", () => {
    const runRoot = mkRoot();
    const attempt = (mutate) => {
      const b = representativeBuffers("O1"); mutate(b);
      return () => writeCanonicalCase({ runRoot, caseId: "O1", runId: "r", readinessSha256: readiness, gatewayUrl: GW, buffers: b });
    };
    expect(attempt((b) => { b.preScreenshot = Buffer.from("notjpeg"); })).toThrow(/real JPEG/);
    expect(attempt((b) => { b.postScreenshot = Buffer.from("alias?"); })).toThrow(/real JPEG/);
    expect(attempt((b) => { b.dom = "no markup at all"; })).toThrow(/rendered HTML/);
    expect(attempt((b) => { b.console = JSON.stringify({ messages: [], violations: [{ bad: 1 }] }); })).toThrow(/violations:\[\]/);
    expect(attempt((b) => { b.network = JSON.stringify({ notArray: true }); })).toThrow(/JSON array/);
    expect(attempt((b) => { b.processLogs = JSON.stringify({ capturedAt: "t" }); })).toThrow(/processLogs must be/);
    expect(attempt((b) => { b.health = JSON.stringify({ capturedAt: "t", url: HEALTH_URL, status: 503, body: "x" }); })).toThrow(/health must be/);
    expect(attempt((b) => { b.pactbin2 = Buffer.from("PACTBIN1nope"); })).toThrow(/beginning PACTBIN2/);
    // nothing published on any of those failures
    expect(fsw.existsSync(pathw.join(runRoot, "cases", "O1"))).toBe(false);
  });

  it("mechanism artifact is writer-generated and always equals the manifest object", () => {
    const runRoot = mkRoot();
    const b = representativeBuffers("O3");
    // the websocket evidence must physically back the pushFrames claim
    b.websocket = JSON.stringify([1, 2, 3, 4, 5].map((n) => ({ payload: `frame${n}` })));
    const manifest = writeCanonicalCase({
      runRoot, caseId: "O3", runId: "burn-1", readinessSha256: readiness, gatewayUrl: GW,
      buffers: b,
      mechanism: { pushFrames: 5, postCommitWakes: 1, timerReads: 0 },
    });
    const onDisk = JSON.parse(fsw.readFileSync(pathw.join(runRoot, "cases", "O3", "mechanism.json"), "utf-8"));
    expect(onDisk).toEqual(manifest.mechanism);
    proveExactInventory(runRoot, "O3", manifest);
  });
});

describe("retry safety (Researcher m_1ce4e703)", () => {
  it("prior PASS + failed second attempt leaves NO canonical manifest or stale artifacts", () => {
    const runRoot = mkRoot();
    writeCanonicalCase({ runRoot, caseId: "O1", runId: "burn-1", readinessSha256: readiness, gatewayUrl: GW, buffers: representativeBuffers("O1") });
    expect(fsw.existsSync(pathw.join(runRoot, "cases", "O1", "manifest.json"))).toBe(true);
    // second attempt begins: invalidate first, then fail before publication
    invalidateCanonicalCase(runRoot, "O1");
    const bad = representativeBuffers("O1"); bad.dom = Buffer.alloc(0);
    expect(() => writeCanonicalCase({ runRoot, caseId: "O1", runId: "burn-1", readinessSha256: readiness, gatewayUrl: GW, buffers: bad }))
      .toThrow(/must not be empty/);
    expect(fsw.existsSync(pathw.join(runRoot, "cases", "O1"))).toBe(false); // no manifest, no stale artifacts
  });

  it("publication is atomic: a shape failure mid-second-attempt never resurrects the old PASS", () => {
    const runRoot = mkRoot();
    writeCanonicalCase({ runRoot, caseId: "W1", runId: "burn-1", readinessSha256: readiness, gatewayUrl: GW, buffers: representativeBuffers("W1") });
    invalidateCanonicalCase(runRoot, "W1");
    const bad = representativeBuffers("W1"); bad.health = JSON.stringify({ nope: true });
    expect(() => writeCanonicalCase({ runRoot, caseId: "W1", runId: "burn-1", readinessSha256: readiness, gatewayUrl: GW, buffers: bad }))
      .toThrow(/health must be/);
    expect(fsw.existsSync(pathw.join(runRoot, "cases", "W1"))).toBe(false);
    expect(fsw.existsSync(pathw.join(runRoot, "cases", ".staging-W1"))).toBe(false);
  });

  it("invalidate is idempotent on a never-written case", () => {
    expect(() => invalidateCanonicalCase(mkRoot(), "O9")).not.toThrow();
  });
});


describe("canonical evidence hygiene (Researcher m_7a077687 + m_fcf57762)", () => {
  it("absent log placeholders refuse canonical publication", () => {
    const runRoot = mkRoot();
    const b = representativeBuffers("W1");
    b.processLogs = JSON.stringify({
      capturedAt: "2026-07-20T00:00:00Z", runnerPid: 1,
      rendererTarget: { id: "t1", url: "app://lens" },
      logs: { daemon: { path: "/lab/nexus/daemon.log", tail: "ok" }, gateway: { path: "/lab/lab/gateway-start.log", absent: true }, lens: { path: "/lab/lab/lens.log", tail: "ok" } },
    });
    expect(() => writeCanonicalCase({ runRoot, caseId: "W1", runId: "r", readinessSha256: readiness, gatewayUrl: GW, buffers: b }))
      .toThrow(/readable bounded tail/);
    expect(fsw.existsSync(pathw.join(runRoot, "cases", "W1"))).toBe(false);
  });

  it("credential-shaped values never survive any textual artifact", () => {
    const runRoot = mkRoot();
    const b = representativeBuffers("O1");
    b.dom = '<html><body>cookie nexus_human=h_supersecret and nexus_ck_deadbeefcafe1234</body></html>';
    b.console = JSON.stringify({ messages: [{ type: "log", text: "Authorization: Bearer sk.token.value" }], violations: [] });
    b.websocket = JSON.stringify([{ payload: '{"nexus_csrf":"csrf_secret_value","ok":true}' }]);
    b.network = JSON.stringify([{ url: "http://x/api?y", note: "nexus_human=h_leaky" }]);
    b.health = JSON.stringify({ capturedAt: "t", url: HEALTH_URL, status: 200, body: 'set nexus_csrf=csrf_leak done' });
    b.processLogs = JSON.stringify({
      capturedAt: "t", runnerPid: 7,
      rendererTarget: { id: "t1", url: "app://lens" },
      logs: { daemon: { path: "/lab/nexus/daemon.log", tail: "saw nexus_ck_0123456789abcdef" }, gateway: { path: "/lab/lab/gateway-start.log", tail: "Bearer tok.en" }, lens: { path: "/lab/lab/lens.log", tail: "clean" } },
    });
    const manifest = writeCanonicalCase({ runRoot, caseId: "O1", runId: "r", readinessSha256: readiness, gatewayUrl: GW, buffers: b });
    const leak = /nexus_ck_[0-9a-f]+|h_supersecret|h_leaky|csrf_secret_value|csrf_leak|sk\.token\.value|Bearer tok\.en/;
    for (const name of ["dom", "console", "network", "websocket", "processLogs", "health"]) {
      const text = fsw.readFileSync(pathw.join(runRoot, manifest.artifacts[name].path), "utf-8");
      expect(text, name).not.toMatch(leak);
      expect(text, name).toMatch(/REDACTED/);
    }
    // binary artifacts pass through untouched
    expect(fsw.readFileSync(pathw.join(runRoot, manifest.artifacts.pactbin2.path)).subarray(0, 8).toString()).toBe("PACTBIN2");
  });
});


describe("semantic delta (Researcher m_27661e2e)", () => {
  it("null rendererTarget, wrong log path, oversized tail, wrong health URL all refuse", () => {
    const runRoot = mkRoot();
    const attempt = (mutate) => {
      const b = representativeBuffers("W1"); mutate(b);
      return () => writeCanonicalCase({ runRoot, caseId: "W1", runId: "r", readinessSha256: readiness, gatewayUrl: GW, buffers: b });
    };
    const pl = (over) => JSON.stringify({
      capturedAt: "t", runnerPid: 1, rendererTarget: { id: "t1", url: "app://lens" },
      logs: { daemon: { path: "/lab/nexus/daemon.log", tail: "ok" }, gateway: { path: "/lab/lab/gateway-start.log", tail: "ok" }, lens: { path: "/lab/lab/lens.log", tail: "ok" } },
      ...over,
    });
    expect(attempt((b) => { b.processLogs = pl({ rendererTarget: null }); })).toThrow(/rendererTarget/);
    expect(attempt((b) => { b.processLogs = pl({ logs: { daemon: { path: "/elsewhere/d.log", tail: "ok" }, gateway: { path: "/lab/lab/gateway-start.log", tail: "ok" }, lens: { path: "/lab/lab/lens.log", tail: "ok" } } }); })).toThrow(/lab-contract/);
    expect(attempt((b) => { b.processLogs = pl({ logs: { daemon: { path: "/lab/nexus/daemon.log", tail: "x".repeat(16385) }, gateway: { path: "/lab/lab/gateway-start.log", tail: "ok" }, lens: { path: "/lab/lab/lens.log", tail: "ok" } } }); })).toThrow(/16384/);
    expect(attempt((b) => { b.health = JSON.stringify({ capturedAt: "t", url: "http://evil/api/v1/health", status: 200, body: "ok" }); })).toThrow(/health must be/);
    expect(attempt((b) => { b.health = JSON.stringify({ capturedAt: "t", url: HEALTH_URL, status: 200, body: "" }); })).toThrow(/health must be/);
    expect(fsw.existsSync(pathw.join(runRoot, "cases", "W1"))).toBe(false);
  });

  it("O3 websocket evidence must physically back pushFrames", () => {
    const runRoot = mkRoot();
    const b = representativeBuffers("O3");
    b.websocket = JSON.stringify([{ payload: "one" }]);
    expect(() => writeCanonicalCase({
      runRoot, caseId: "O3", runId: "r", readinessSha256: readiness, gatewayUrl: GW,
      buffers: b, mechanism: { pushFrames: 5, postCommitWakes: 1, timerReads: 0 },
    })).toThrow(/evidence must back the claim/);
    b.websocket = JSON.stringify([{ payload: "1" }, { payload: "2" }, { payload: "3" }, { payload: "4" }, { payload: "5" }]);
    const manifest = writeCanonicalCase({
      runRoot, caseId: "O3", runId: "r", readinessSha256: readiness, gatewayUrl: GW,
      buffers: b, mechanism: { pushFrames: 5, postCommitWakes: 1, timerReads: 0 },
    });
    expect(JSON.parse(fsw.readFileSync(pathw.join(runRoot, "cases", "O3", "mechanism.json"), "utf-8"))).toEqual(manifest.mechanism);
  });
});
