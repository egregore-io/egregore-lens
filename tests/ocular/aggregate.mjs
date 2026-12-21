// Candidate-bound aggregate result producers (Maintainer m_d1dd2ea2): assemble the
// D3/E1/E2 result documents the final validator requires, derived ONLY from
// published ocular-evidence/2 case manifests. candidateDigest is a REQUIRED
// external input from the run seal — this module never invents identity —
// and every consumed case manifest must match runId+readinessSha256 and be a
// genuine PASS, or assembly fails closed.
import fs from "node:fs";
import path from "node:path";
import { sha256Hex, CASES, WEBUI_CASES, READINESS_SHA_RE } from "./helpers.mjs";
import { LIVE_SURFACES } from "./live-plugin.mjs";

const CANDIDATE_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const O_IDS = CASES.map((c) => c.id);
const W_IDS = WEBUI_CASES.map((c) => c.id);

export function readCaseManifest(runRoot, caseId, { runId, readinessSha256 }) {
  const p = path.join(runRoot, "cases", caseId, "manifest.json");
  let doc;
  try { doc = JSON.parse(fs.readFileSync(p, "utf-8")); }
  catch (err) { throw new Error(`missing/unreadable canonical manifest for ${caseId}: ${err.message}`); }
  if (doc.schema !== "ocular-evidence/2" || doc.case !== caseId || doc.status !== "PASS"
    || doc.runId !== runId || doc.readinessSha256 !== readinessSha256) {
    throw new Error(`case ${caseId} manifest is not a run-bound ocular-evidence/2 PASS record`);
  }
  return doc;
}

export function buildResultDoc({ gate, runId, readinessSha256, candidateDigest, artifacts }) {
  if (typeof runId !== "string" || !runId.length) throw new Error("result doc requires runId");
  if (!READINESS_SHA_RE.test(readinessSha256 ?? "")) throw new Error("result doc requires 64-hex readinessSha256");
  if (!CANDIDATE_DIGEST_RE.test(candidateDigest ?? "")) {
    throw new Error("result doc requires candidateDigest as sha256:<64hex> supplied by the run seal (never invented here)");
  }
  return {
    schemaVersion: 1, gate, runId, readinessSha256, candidateDigest,
    status: "PASS", error: null, partial: false, flaky: false,
    skipped: false, refused: false, failureCount: 0,
    requiredArtifacts: Object.keys(artifacts),
    artifacts,
  };
}

function writeGate({ runRoot, gate, dirName, runId, readinessSha256, candidateDigest, files }) {
  const staging = path.join(runRoot, "results", `.staging-${dirName}`);
  const finalDir = path.join(runRoot, "results", dirName);
  // NO-REPLACE publish (Maintainer m_4854f7e3): a published gate is immutable for
  // the run — re-assembly over an existing gate is a refused error, never a
  // silent overwrite.
  if (fs.existsSync(finalDir)) {
    throw new Error(`refusing to replace published gate at ${finalDir}`);
  }
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const artifacts = {};
  for (const [name, value] of Object.entries(files)) {
    const buf = Buffer.from(JSON.stringify(value, null, 2));
    // Payloads use .payload (JSON content, non-.json name): the final
    // validator's result_json_paths() rejects any extra results/**/*.json —
    // result.json is the ONLY .json a gate dir may contain.
    fs.writeFileSync(path.join(staging, `${name}.payload`), buf);
    artifacts[name] = { path: `results/${dirName}/${name}.payload`, sha256: sha256Hex(buf) };
  }
  const doc = buildResultDoc({ gate, runId, readinessSha256, candidateDigest, artifacts });
  fs.writeFileSync(path.join(staging, "result.json"), JSON.stringify(doc, null, 2));
  fs.renameSync(staging, finalDir);
  return doc;
}

const artifactRefs = (m) => Object.fromEntries(
  Object.entries(m.artifacts).map(([k, v]) => [k, { path: v.path, sha256: v.sha256 }]));

/** Mirror of the ROOT assembler's validate_live_plugin seam
 * (egregore-nexus/scripts/nexus-v015-release-assemble:302-380, Maintainer
 * m_cac1ee81): the full bound live-plugin result rides NESTED at
 * affordanceCoverage.livePlugin — E2 keeps exactly the canonical three
 * artifacts. Every assertion below matches the root validator so a payload
 * this module publishes can never be rejected at the root for shape. */
export const LIVE_PLUGIN_SURFACE_ORDER = Object.freeze(
  LIVE_SURFACES.map((s) => [s.id, s.surface]),
);
export const HUMAN_PLUGIN_MUTATIONS = Object.freeze([
  "thread-create", "thread-post", "thread-reply", "dm-two-way",
  "session-prompt-stream", "queued-send", "steer", "interrupt-cancel",
  "compact",
]);
const AGENT_REPLY_SURFACES = ["thread-agent-reply", "dm-two-way"];

export function readLivePluginResult(filePath, { runId, readinessSha256, candidateDigest }) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new Error(`live-plugin result unreadable at ${filePath}: ${err.message}`);
  }
  const expected = {
    schemaVersion: 1, runId, readinessSha256, candidateDigest,
    candidateBound: true, hostStateRefused: true, manualGatewayConfigured: true,
  };
  for (const [key, want] of Object.entries(expected)) {
    if (doc[key] !== want) {
      throw new Error(`live-plugin result: ${key} mismatch (${doc[key]} != ${want})`);
    }
  }
  const command = doc.command;
  if (typeof command !== "string" || !command.includes("tests/ocular/live-plugin.mjs") || !command.includes("--release")) {
    throw new Error("live-plugin result lacks its documented release command");
  }
  const humanId = doc.humanId;
  const agentId = doc.agentId;
  if (typeof humanId !== "string" || !humanId || typeof agentId !== "string" || !agentId || humanId === agentId) {
    throw new Error("live-plugin result lacks distinct human and target-agent identities");
  }
  const surfaces = doc.surfaces;
  if (!Array.isArray(surfaces) || surfaces.length !== LIVE_PLUGIN_SURFACE_ORDER.length) {
    throw new Error("live-plugin surface matrix is incomplete");
  }
  const observed = surfaces.map((row) => {
    if (typeof row !== "object" || row === null || row.status !== "PASS") {
      throw new Error("live-plugin surface matrix contains a non-PASS row");
    }
    return [String(row.id), String(row.surface)];
  });
  if (JSON.stringify(observed) !== JSON.stringify(LIVE_PLUGIN_SURFACE_ORDER)) {
    throw new Error("live-plugin surface matrix does not match LP1-LP16");
  }
  const attribution = doc.attributionRows;
  if (!Array.isArray(attribution) || attribution.length === 0) {
    throw new Error("live-plugin result contains no durable attribution rows");
  }
  const humanSurfaces = new Set();
  const agentSurfaces = new Set();
  for (const row of attribution) {
    if (typeof row !== "object" || row === null) {
      throw new Error("live-plugin attribution row is not an object");
    }
    if (row.origin === "human") {
      if (row.callerId !== humanId || row.targetAgentId !== agentId) {
        throw new Error("live-plugin human mutation does not preserve caller/target identity");
      }
      humanSurfaces.add(String(row.surface));
    } else if (row.origin === "agent") {
      if (row.authorId !== agentId || row.targetHumanId !== humanId) {
        throw new Error("live-plugin agent reply does not preserve author/target identity");
      }
      agentSurfaces.add(String(row.surface));
    } else {
      throw new Error("live-plugin attribution row has an unknown origin");
    }
  }
  for (const surface of HUMAN_PLUGIN_MUTATIONS) {
    if (!humanSurfaces.has(surface)) {
      throw new Error(`live-plugin attribution omits human mutation surface ${surface}`);
    }
  }
  for (const surface of AGENT_REPLY_SURFACES) {
    if (!agentSurfaces.has(surface)) {
      throw new Error(`live-plugin attribution omits agent reply surface ${surface}`);
    }
  }
  return doc;
}

export function assembleAggregates({ runRoot, runId, readinessSha256, candidateDigest, livePluginResultPath }) {
  // Validate the externally-supplied identity BEFORE any filesystem writes so
  // a refused assembly leaves zero staging debris in the run root.
  if (!CANDIDATE_DIGEST_RE.test(candidateDigest ?? '')) {
    throw new Error('result doc requires candidateDigest as sha256:<64hex> supplied by the run seal (never invented here)');
  }
  const binding = { runId, readinessSha256 };
  const o = Object.fromEntries(O_IDS.map((id) => [id, readCaseManifest(runRoot, id, binding)]));
  const w = Object.fromEntries(W_IDS.map((id) => [id, readCaseManifest(runRoot, id, binding)]));
  const identity = { runRoot, runId, readinessSha256, candidateDigest };
  const livePlugin = livePluginResultPath
    ? readLivePluginResult(livePluginResultPath, { runId, readinessSha256, candidateDigest })
    : null;

  const E2 = writeGate({
    ...identity, gate: "E2", dirName: "E2-lens-ocular",
    files: {
      ocularSummary: {
        runId, cases: O_IDS.map((id) => ({
          case: id, status: o[id].status,
          artifactCount: o[id].requiredArtifacts.length,
          ...(o[id].mechanism ? { mechanism: o[id].mechanism } : {}),
        })),
      },
      affordanceCoverage: {
        ...(livePlugin ? { livePlugin } : {}),
        cases: CASES.map((c) => ({
          case: c.id, title: c.title, humanPath: c.humanPath,
          blocking: c.blocking === true, covered: o[c.id].status === "PASS",
        })),
      },
      artifactsIndex: {
        cases: O_IDS.map((id) => ({ case: id, artifacts: artifactRefs(o[id]) })),
      },
    },
  });

  const D3 = writeGate({
    ...identity, gate: "D3", dirName: "D3-webui-browser",
    files: {
      browserTranscript: {
        cases: W_IDS.map((id) => ({
          case: id,
          dom: artifactRefs(w[id]).dom,
          console: artifactRefs(w[id]).console,
          websocket: artifactRefs(w[id]).websocket,
        })),
      },
      attribution: {
        threadPost: { case: "W2", artifacts: artifactRefs(w.W2) },
        directMessage: { case: "W3", artifacts: artifactRefs(w.W3) },
      },
      reconnect: {
        gatewayRestart: { case: "W7", artifacts: artifactRefs(w.W7) },
        daemonRestart: { case: "W8", artifacts: artifactRefs(w.W8) },
      },
    },
  });

  const E1 = writeGate({
    ...identity, gate: "E1", dirName: "E1-pactbin2-session-store",
    files: {
      revisions: {
        // The primary session's pact bytes as re-hashed by every O case that
        // copied them — the revision trail of the run-bound store.
        perCase: O_IDS.map((id) => ({ case: id, pactbin2: o[id].artifacts.pactbin2 })),
      },
      roundTrip: {
        rendererReload: { case: "O10", artifacts: artifactRefs(o.O10) },
        daemonRestartRehydration: { case: "O12", artifacts: artifactRefs(o.O12) },
      },
      damageFixtures: {
        truncated: { case: "O13", pactbin2: o.O13.artifacts.pactbin2 },
        bitflip: { case: "O14", pactbin2: o.O14.artifacts.pactbin2 },
      },
    },
  });

  return { E2, D3, E1 };
}

/** Assemble only the live lens.nexus evidence that proves Nexus behavior.
 * Webconsole/WebUI, PACTBIN2, and the O catalog remain available to their own
 * release commands, but none can veto the Nexus v0.1.5 release. */
export function assembleNexusRelease({
  runRoot,
  runId,
  readinessSha256,
  candidateDigest,
  livePluginResultPath,
}) {
  if (!CANDIDATE_DIGEST_RE.test(candidateDigest ?? "")) {
    throw new Error("result doc requires candidateDigest as sha256:<64hex> supplied by the run seal (never invented here)");
  }
  if (!livePluginResultPath) {
    throw new Error("Nexus release requires the live lens.nexus LP1-LP16 result");
  }
  const identity = { runRoot, runId, readinessSha256, candidateDigest };
  const livePlugin = readLivePluginResult(livePluginResultPath, {
    runId,
    readinessSha256,
    candidateDigest,
  });

  const E2 = writeGate({
    ...identity,
    gate: "E2",
    dirName: "E2-lens-ocular",
    files: {
      ocularSummary: {
        runId,
        surfaces: livePlugin.surfaces.map((row) => ({
          id: row.id,
          surface: row.surface,
          status: row.status,
        })),
      },
      affordanceCoverage: { livePlugin },
      artifactsIndex: {
        liveSurfaces: livePlugin.surfaces.map((row) => ({
          id: row.id,
          surface: row.surface,
          ...(row.evidence ? { evidence: row.evidence } : {}),
        })),
      },
    },
  });

  return { E2 };
}

// -- release CLI (Maintainer m_929f38d1 / m_edf538a9) ------------------------------
// Usage inside the packed lab only:
//   OCULAR_LAB=1 node tests/ocular/aggregate.mjs --release
// Binding comes ONLY from env: NEXUS_LAB_ROOT + NEXUS_V015_RUN_ID +
// NEXUS_V015_READINESS_LEDGER_SHA256 + NEXUS_V015_CANDIDATE_DIGEST
// (sha256:<hex>, produced by nexus-v015-release-assemble
// --print-candidate-digest — never derived here). E2 REQUIRES the
// live-plugin summary at $NEXUS_LAB_ROOT/lab/live-plugin-result.json.
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    // Own usage on stdout, exit 0, no side effects — never intercepted by
    // the imported live-plugin module.
    console.log("Usage: OCULAR_LAB=1 node tests/ocular/aggregate.mjs --release|--nexus-release");
    process.exit(0);
  }
  const nexusRelease = args.includes("--nexus-release");
  if (!args.includes("--release") && !nexusRelease) {
    console.error("Usage: OCULAR_LAB=1 node tests/ocular/aggregate.mjs --release|--nexus-release");
    process.exit(2);
  }
  try {
    const env = process.env;
    if (env.OCULAR_LAB !== "1") throw new Error("aggregate --release runs ONLY inside the candidate lab (OCULAR_LAB=1)");
    const labRoot = env.NEXUS_LAB_ROOT;
    if (!labRoot) throw new Error("NEXUS_LAB_ROOT is required");
    const runId = env.NEXUS_V015_RUN_ID;
    if (!runId) throw new Error("NEXUS_V015_RUN_ID is required");
    const readinessSha256 = env.NEXUS_V015_READINESS_LEDGER_SHA256 ?? "";
    if (!READINESS_SHA_RE.test(readinessSha256)) throw new Error("NEXUS_V015_READINESS_LEDGER_SHA256 must be 64-hex");
    const candidateDigest = env.NEXUS_V015_CANDIDATE_DIGEST ?? "";
    if (!CANDIDATE_DIGEST_RE.test(candidateDigest)) {
      throw new Error("NEXUS_V015_CANDIDATE_DIGEST must be sha256:<64hex> from nexus-v015-release-assemble --print-candidate-digest");
    }
    const runRoot = path.join(labRoot, "evidence", runId);
    const livePluginResultPath = path.join(labRoot, "lab", "live-plugin-result.json");
    const results = nexusRelease
      ? assembleNexusRelease({
          runRoot, runId, readinessSha256, candidateDigest, livePluginResultPath,
        })
      : assembleAggregates({
          runRoot, runId, readinessSha256, candidateDigest, livePluginResultPath,
        });
    for (const doc of Object.values(results)) {
      console.log(`PASS ${doc.gate} ${doc.requiredArtifacts.length} artifacts`);
    }
    process.exit(0);
  } catch (err) {
    console.error(`REFUSED: ${err.message}`);
    process.exit(1);
  }
}
