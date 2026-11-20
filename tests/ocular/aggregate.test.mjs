// D3/E1/E2 aggregate producers: derived only from published ocular-evidence/2
// case manifests; candidate identity is an external input, never invented.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { writeCanonicalCase } from "./evidence.mjs";
import { caseArtifactNames } from "./evidence.mjs";
import {
  assembleAggregates,
  assembleNexusRelease,
  buildResultDoc,
  readCaseManifest,
} from "./aggregate.mjs";
import { CASES, WEBUI_CASES, PACTBIN2_MAGIC } from "./helpers.mjs";
import { LIVE_SURFACES } from "./live-plugin.mjs";

const RUN_ID = "burn-agg";
const READINESS = "a".repeat(64);
const DIGEST = `sha256:${"b".repeat(64)}`;
const GW = "http://localhost:4100";

const buffersFor = (caseId) => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(caseId)]);
  const b = {
    preScreenshot: jpeg, postScreenshot: Buffer.concat([jpeg, Buffer.from("p")]),
    dom: `<html><body>${caseId}</body></html>`,
    console: JSON.stringify({ messages: [], violations: [] }),
    network: JSON.stringify([]),
    websocket: JSON.stringify([{ payload: "f1" }, { payload: "f2" }]),
    processLogs: JSON.stringify({
      capturedAt: "t", runnerPid: 1, rendererTarget: { id: "t1", url: "app://lens" },
      logs: { daemon: { path: "/l/nexus/daemon.log", tail: "ok" }, gateway: { path: "/l/lab/gateway-start.log", tail: "ok" }, lens: { path: "/l/lab/lens.log", tail: "ok" } },
    }),
    health: JSON.stringify({ capturedAt: "t", url: `${GW}/api/v1/health`, status: 200, body: "ok" }),
  };
  if (caseId.startsWith("O")) b.pactbin2 = Buffer.concat([PACTBIN2_MAGIC, Buffer.from(caseId)]);
  return b;
};

const mkFullRun = () => {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocular-agg-"));
  for (const c of [...CASES, ...WEBUI_CASES]) {
    writeCanonicalCase({
      runRoot, caseId: c.id, runId: RUN_ID, readinessSha256: READINESS, gatewayUrl: GW,
      buffers: buffersFor(c.id),
      ...(c.id === "O3" || c.id === "O4"
        ? { mechanism: { pushFrames: 2, postCommitWakes: 1, timerReads: 0 } } : {}),
    });
  }
  return runRoot;
};

describe("aggregate producers (D3/E1/E2)", () => {
  it("assembles all three gates with pinned envelopes and hash-true artifacts", () => {
    const runRoot = mkFullRun();
    const { E2, D3, E1 } = assembleAggregates({
      runRoot, runId: RUN_ID, readinessSha256: READINESS, candidateDigest: DIGEST,
    });
    for (const [gate, doc, dir, names] of [
      ["E2", E2, "E2-lens-ocular", ["ocularSummary", "affordanceCoverage", "artifactsIndex"]],
      ["D3", D3, "D3-webui-browser", ["browserTranscript", "attribution", "reconnect"]],
      ["E1", E1, "E1-pactbin2-session-store", ["revisions", "roundTrip", "damageFixtures"]],
    ]) {
      expect(doc.gate).toBe(gate);
      expect(doc.runId).toBe(RUN_ID);
      expect(doc.candidateDigest).toBe(DIGEST);
      expect(doc.status).toBe("PASS");
      expect(doc.error).toBeNull();
      expect(doc.failureCount).toBe(0);
      expect(doc.requiredArtifacts).toEqual(names);
      for (const name of names) {
        const rec = doc.artifacts[name];
        const bytes = fs.readFileSync(path.join(runRoot, rec.path));
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(rec.sha256);
      }
      const onDisk = JSON.parse(fs.readFileSync(path.join(runRoot, "results", dir, "result.json"), "utf-8"));
      expect(onDisk).toEqual(doc);
    }
    // substance spot checks
    const cov = JSON.parse(fs.readFileSync(path.join(runRoot, "results", "E2-lens-ocular", "affordanceCoverage.payload"), "utf-8"));
    expect(cov.cases.map((c) => c.case)).toEqual(CASES.map((c) => c.id));
    expect(cov.cases.every((c) => c.covered && c.humanPath.length > 10)).toBe(true);
    const dmg = JSON.parse(fs.readFileSync(path.join(runRoot, "results", "E1-pactbin2-session-store", "damageFixtures.payload"), "utf-8"));
    expect(dmg.truncated.pactbin2.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("fails closed: missing case, run mismatch, invented candidate identity", () => {
    const runRoot = mkFullRun();
    fs.rmSync(path.join(runRoot, "cases", "W5"), { recursive: true });
    expect(() => assembleAggregates({ runRoot, runId: RUN_ID, readinessSha256: READINESS, candidateDigest: DIGEST }))
      .toThrow(/W5/);
    const runRoot2 = mkFullRun();
    expect(() => assembleAggregates({ runRoot: runRoot2, runId: "other-run", readinessSha256: READINESS, candidateDigest: DIGEST }))
      .toThrow(/run-bound/);
    expect(() => assembleAggregates({ runRoot: runRoot2, runId: RUN_ID, readinessSha256: READINESS, candidateDigest: "b".repeat(64) }))
      .toThrow(/never invented/);
  });

  it("readCaseManifest refuses tampered status", () => {
    const runRoot = mkFullRun();
    const p = path.join(runRoot, "cases", "O5", "manifest.json");
    const doc = JSON.parse(fs.readFileSync(p, "utf-8"));
    doc.status = "FAIL";
    fs.writeFileSync(p, JSON.stringify(doc));
    expect(() => readCaseManifest(runRoot, "O5", { runId: RUN_ID, readinessSha256: READINESS }))
      .toThrow(/PASS record/);
  });

  it("buildResultDoc pins identity requirements", () => {
    expect(() => buildResultDoc({ gate: "E2", runId: "", readinessSha256: READINESS, candidateDigest: DIGEST, artifacts: {} }))
      .toThrow(/runId/);
    expect(() => buildResultDoc({ gate: "E2", runId: "r", readinessSha256: "xx", candidateDigest: DIGEST, artifacts: {} }))
      .toThrow(/64-hex/);
  });
});

const AGG_IDENTITY = { runId: RUN_ID, readinessSha256: READINESS, candidateDigest: DIGEST };

describe("Nexus-only ocular release boundary", () => {
  it("publishes only E2 from LP1-LP16 without WebUI, O cases, D3, or E1", () => {
    const runRoot = mkFullRun();
    for (const row of [...CASES, ...WEBUI_CASES]) {
      fs.rmSync(path.join(runRoot, "cases", row.id), { recursive: true });
    }
    const humanId = "s_human01";
    const agentId = "a_agent01";
    const lp = {
      schemaVersion: 1,
      runId: RUN_ID,
      readinessSha256: READINESS,
      candidateDigest: DIGEST,
      candidateBound: true,
      hostStateRefused: true,
      manualGatewayConfigured: true,
      command: "OCULAR_LAB=1 node tests/ocular/live-plugin.mjs --release",
      humanId,
      agentId,
      surfaces: LIVE_SURFACES.map((surface) => ({
        id: surface.id,
        surface: surface.surface,
        status: "PASS",
      })),
      attributionRows: [
        ...[
          "thread-create", "thread-post", "thread-reply", "dm-two-way",
          "session-prompt-stream", "queued-send", "steer", "interrupt-cancel",
          "compact",
        ].map((surface) => ({
          surface,
          origin: "human",
          callerId: humanId,
          targetAgentId: agentId,
        })),
        ...["thread-agent-reply", "dm-two-way"].map((surface) => ({
          surface,
          origin: "agent",
          authorId: agentId,
          targetHumanId: humanId,
        })),
      ],
    };
    const lpPath = path.join(runRoot, "live-plugin-result.json");
    fs.writeFileSync(lpPath, JSON.stringify(lp));

    const result = assembleNexusRelease({
      runRoot,
      ...AGG_IDENTITY,
      livePluginResultPath: lpPath,
    });

    expect(Object.keys(result)).toEqual(["E2"]);
    expect(fs.existsSync(path.join(runRoot, "results", "E1-pactbin2-session-store"))).toBe(false);
    expect(fs.existsSync(path.join(runRoot, "results", "D3-webui-browser"))).toBe(false);
    expect(result.E2.requiredArtifacts).toEqual([
      "ocularSummary", "affordanceCoverage", "artifactsIndex",
    ]);
    const summary = JSON.parse(fs.readFileSync(
      path.join(runRoot, "results", "E2-lens-ocular", "ocularSummary.payload"),
      "utf-8",
    ));
    expect(summary.surfaces.map((row) => row.id)).toEqual(
      LIVE_SURFACES.map((row) => row.id),
    );
    const index = JSON.parse(fs.readFileSync(
      path.join(runRoot, "results", "E2-lens-ocular", "artifactsIndex.payload"),
      "utf-8",
    ));
    expect(index).not.toHaveProperty("webuiCases");
  });
});

describe("validator + publish contract (Researcher m_4854f7e3 / m_d3f2397a)", () => {
  it("gate dirs contain result.json as the ONLY .json (payloads are non-.json)", () => {
    const runRoot = mkFullRun();
    assembleAggregates({ runRoot, ...AGG_IDENTITY });
    for (const dir of fs.readdirSync(path.join(runRoot, "results"))) {
      const jsons = fs.readdirSync(path.join(runRoot, "results", dir))
        .filter((f) => f.endsWith(".json"));
      expect(jsons).toEqual(["result.json"]);
    }
  });

  it("refuses to replace a published gate (no-replace)", () => {
    const runRoot = mkFullRun();
    assembleAggregates({ runRoot, ...AGG_IDENTITY });
    expect(() => assembleAggregates({ runRoot, ...AGG_IDENTITY })).toThrow(
      /refusing to replace published gate/,
    );
  });

  it("release E2 nests a root-valid live-plugin result inside affordanceCoverage", () => {
    const runRoot = mkFullRun();
    const humanId = "a_s_human01";
    const agentId = "a_s_agent01";
    const humanSurfaces = [
      "thread-create", "thread-post", "thread-reply", "dm-two-way",
      "session-prompt-stream", "queued-send", "steer", "interrupt-cancel",
      "compact",
    ];
    const lp = {
      schemaVersion: 1,
      runId: RUN_ID,
      readinessSha256: READINESS,
      candidateDigest: DIGEST,
      candidateBound: true,
      hostStateRefused: true,
      manualGatewayConfigured: true,
      command: "OCULAR_LAB=1 node tests/ocular/live-plugin.mjs --release",
      humanId,
      agentId,
      surfaces: LIVE_SURFACES.map((s) => ({
        id: s.id, surface: s.surface, status: "PASS",
      })),
      attributionRows: [
        ...humanSurfaces.map((surface) => ({
          surface, origin: "human", callerId: humanId, targetAgentId: agentId,
        })),
        ...["thread-agent-reply", "dm-two-way"].map((surface) => ({
          surface, origin: "agent", authorId: agentId, targetHumanId: humanId,
        })),
      ],
    };
    const lpPath = path.join(runRoot, "live-plugin-result.json");
    fs.writeFileSync(lpPath, JSON.stringify(lp));
    const { E2 } = assembleAggregates({
      runRoot, ...AGG_IDENTITY, livePluginResultPath: lpPath,
    });
    // Root contract: E2 keeps EXACTLY the canonical three artifacts and the
    // live result rides nested at affordanceCoverage.livePlugin
    // (nexus-v015-release-assemble:302-309,672-677).
    expect(E2.requiredArtifacts.sort()).toEqual([
      "affordanceCoverage", "artifactsIndex", "ocularSummary",
    ]);
    const cov = JSON.parse(fs.readFileSync(
      path.join(runRoot, "results", "E2-lens-ocular", "affordanceCoverage.payload"),
      "utf-8",
    ));
    expect(cov.livePlugin.humanId).toBe(humanId);
    expect(cov.livePlugin.surfaces).toHaveLength(16);

    // A single non-PASS surface refuses the whole assembly.
    const runRoot2 = mkFullRun();
    const bad = { ...lp, surfaces: lp.surfaces.map((s, i) => (i === 6 ? { ...s, status: "FAIL" } : s)) };
    fs.writeFileSync(path.join(runRoot2, "live-plugin-result.json"), JSON.stringify(bad));
    expect(() => assembleAggregates({
      runRoot: runRoot2, ...AGG_IDENTITY,
      livePluginResultPath: path.join(runRoot2, "live-plugin-result.json"),
    })).toThrow(/non-PASS/);

    // Out-of-order surfaces refuse (ordered tuple match, not an ID set).
    const runRoot3 = mkFullRun();
    const swapped = { ...lp, surfaces: [lp.surfaces[1], lp.surfaces[0], ...lp.surfaces.slice(2)] };
    fs.writeFileSync(path.join(runRoot3, "live-plugin-result.json"), JSON.stringify(swapped));
    expect(() => assembleAggregates({
      runRoot: runRoot3, ...AGG_IDENTITY,
      livePluginResultPath: path.join(runRoot3, "live-plugin-result.json"),
    })).toThrow(/does not match LP1-LP16/);

    // Missing a required human mutation surface refuses.
    const runRoot4 = mkFullRun();
    const thin = { ...lp, attributionRows: lp.attributionRows.filter((r) => r.surface !== "compact" || r.origin !== "human") };
    fs.writeFileSync(path.join(runRoot4, "live-plugin-result.json"), JSON.stringify(thin));
    expect(() => assembleAggregates({
      runRoot: runRoot4, ...AGG_IDENTITY,
      livePluginResultPath: path.join(runRoot4, "live-plugin-result.json"),
    })).toThrow(/omits human mutation surface compact/);

    // Identity mismatch refuses.
    const runRoot5 = mkFullRun();
    const foreign = { ...lp, runId: "other-run" };
    fs.writeFileSync(path.join(runRoot5, "live-plugin-result.json"), JSON.stringify(foreign));
    expect(() => assembleAggregates({
      runRoot: runRoot5, ...AGG_IDENTITY,
      livePluginResultPath: path.join(runRoot5, "live-plugin-result.json"),
    })).toThrow(/runId mismatch/);

    // Identical human/agent ids refuse.
    const runRoot6 = mkFullRun();
    const same = { ...lp, agentId: humanId };
    fs.writeFileSync(path.join(runRoot6, "live-plugin-result.json"), JSON.stringify(same));
    expect(() => assembleAggregates({
      runRoot: runRoot6, ...AGG_IDENTITY,
      livePluginResultPath: path.join(runRoot6, "live-plugin-result.json"),
    })).toThrow(/distinct human and target-agent/);
  });
});
