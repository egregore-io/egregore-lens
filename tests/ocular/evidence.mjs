// Canonical E2/G1 evidence bundle: a case directory is
// candidate-grade only when it contains — beyond meta.json + screenshot.jpeg —
// a DOM snapshot, console findings, network requests, WS frames (where
// applicable, always written even if empty so absence is explicit), process/
// health evidence, and a manifest binding every artifact to a sha256 hash plus
// run/candidate identity. meta+screenshot alone MUST NOT count as candidate
// evidence; the manifest makes that machine-checkable via `candidateGrade`.
import fs from "node:fs";
import path from "node:path";
import { sha256Hex, READINESS_SHA_RE, hasPactbin2Magic, redactSecrets } from "./helpers.mjs";

export const EVIDENCE_SCHEMA = "ocular-evidence/1";

// Every canonical case directory must contain exactly these artifacts.
export const REQUIRED_EVIDENCE = Object.freeze([
  "meta.json",
  "screenshot.jpeg",
  "dom.html",
  "console.json",
  "network.json",
  "ws-frames.json",
  "process.json",
  "manifest.json",
]);

// Pure: which canonical artifacts are absent from a case directory listing.
export function missingEvidence(names) {
  return REQUIRED_EVIDENCE.filter((n) => !names.includes(n));
}


// Pure, fail-closed: evidence identity must carry the burn-run binding
// (runId + 64-hex readiness ledger sha) and, when an expected binding is
// supplied, must match it exactly. Anything else is not candidate evidence.
export function identityBound(identity, expected) {
  if (!identity || typeof identity.runId !== "string" || identity.runId.length === 0) return false;
  if (typeof identity.readinessSha256 !== "string" || !READINESS_SHA_RE.test(identity.readinessSha256)) return false;
  if (expected) {
    if (identity.runId !== expected.runId) return false;
    if (identity.readinessSha256 !== expected.readinessSha256) return false;
  }
  return true;
}

// Pure: build the manifest that binds artifacts to hashes + identity.
// `hashes` maps artifact name -> sha256 hex of the file as written.
// manifest.json cannot hash itself, so completeness counts it as present.
export function buildManifest({ caseId, status, identity, hashes, createdAt, expected }) {
  const bound = identityBound(identity, expected);
  const present = [...Object.keys(hashes), "manifest.json"];
  const missing = missingEvidence(present);
  return {
    schema: EVIDENCE_SCHEMA,
    case: caseId,
    status,
    createdAt,
    identityBound: bound,
    candidateGrade: missing.length === 0 && bound,
    missing,
    identity,
    artifacts: hashes,
  };
}

// ---------------------------------------------------------------------------
// Canonical v0.1.5 case producer — ocular-evidence/2 (Maintainer m_7fca9eff +
// m_8eb06886). The per-case manifest.json is the SOLE canonical case record:
// document envelope schemaVersion:1 plus schema:"ocular-evidence/2"; bound to
// runId + readinessSha256 (candidate identity is bound later by the external
// run seal — the producer must NOT invent a candidateDigest); strict PASS-only
// outcome fields; requiredArtifacts/artifacts keyed EXACTLY per surface with
// logical-name -> {path, sha256}. Artifact paths are POSIX, relative to the
// run evidence root, and every artifact must live in the SAME directory as
// the case manifest (single flat case dir; no stray/undeclared files). There
// is no separate meta.json. buildCaseManifest exists only for cases that
// genuinely PASSED: a non-PASS case has no canonical record and the run
// cannot seal.
// ---------------------------------------------------------------------------
export const CASE_SCHEMA_VERSION = 1;
export const CASE_SCHEMA = "ocular-evidence/2";
export const OCULAR_ARTIFACT_NAMES = Object.freeze([
  "preScreenshot", "postScreenshot", "dom", "console", "network",
  "websocket", "processLogs", "health", "pactbin2",
]);
export const WEBUI_ARTIFACT_NAMES = Object.freeze(OCULAR_ARTIFACT_NAMES.slice(0, -1));
export const MECHANISM_CASES = Object.freeze(["O3", "O4"]);
const ARTIFACT_SHA_RE = /^[0-9a-f]{64}$/;

export function caseArtifactNames(caseId) {
  const ocular = /^O([1-9]|1[0-8])$/.test(caseId);
  const webui = /^W[1-8]$/.test(caseId);
  if (!ocular && !webui) throw new Error(`unknown case id: ${caseId}`);
  const base = ocular ? OCULAR_ARTIFACT_NAMES : WEBUI_ARTIFACT_NAMES;
  return MECHANISM_CASES.includes(caseId) ? [...base, "mechanism"] : [...base];
}

export function buildCaseManifest({ caseId, runId, readinessSha256, artifacts, mechanism }) {
  const names = caseArtifactNames(caseId);
  const surface = caseId.startsWith("O") ? "ocular" : "webui";
  if (typeof runId !== "string" || runId.length === 0) {
    throw new Error("case manifest requires the run's runId");
  }
  if (!READINESS_SHA_RE.test(readinessSha256 ?? "")) {
    throw new Error("case manifest requires a 64-hex readinessSha256 (READINESS ledger binding)");
  }
  if (!artifacts || typeof artifacts !== "object") {
    throw new Error("case manifest requires artifacts");
  }
  const keys = Object.keys(artifacts);
  if (keys.length !== names.length || names.some((name) => !keys.includes(name))) {
    throw new Error(`requiredArtifacts and artifacts must be exactly: ${names.join(", ")}`);
  }
  const seenPaths = new Set();
  const parents = new Set();
  for (const name of names) {
    const record = artifacts[name];
    const p = record?.path;
    if (typeof p !== "string" || !p.length || p.startsWith("/") || p.includes("\\")
      || p.split("/").some((part) => part === ".." || part === "")) {
      throw new Error(`artifact ${name} needs a relative POSIX path inside the run evidence root`);
    }
    if (!ARTIFACT_SHA_RE.test(record.sha256 ?? "")) {
      throw new Error(`artifact ${name} needs a 64-hex sha256`);
    }
    if (seenPaths.has(p)) throw new Error(`duplicate artifact path: ${p}`);
    seenPaths.add(p);
    parents.add(p.split("/").slice(0, -1).join("/"));
  }
  if (parents.size !== 1) {
    throw new Error("every case artifact must live in the case manifest's own directory");
  }
  const manifest = {
    schemaVersion: CASE_SCHEMA_VERSION,
    schema: CASE_SCHEMA,
    case: caseId,
    surface,
    runId,
    readinessSha256,
    status: "PASS",
    error: null,
    partial: false,
    flaky: false,
    skipped: false,
    refused: false,
    failureCount: 0,
    requiredArtifacts: names,
    artifacts: Object.fromEntries(
      names.map((name) => [name, { path: artifacts[name].path, sha256: artifacts[name].sha256 }]),
    ),
  };
  if (MECHANISM_CASES.includes(caseId)) {
    if (!mechanism
      || !Number.isInteger(mechanism.pushFrames) || mechanism.pushFrames < 1
      || !Number.isInteger(mechanism.postCommitWakes) || mechanism.postCommitWakes < 1
      || !Number.isInteger(mechanism.timerReads) || mechanism.timerReads !== 0) {
      throw new Error(`${caseId} requires mechanism evidence: pushFrames>=1, postCommitWakes>=1, timerReads===0`);
    }
    manifest.mechanism = {
      pushFrames: mechanism.pushFrames,
      postCommitWakes: mechanism.postCommitWakes,
      timerReads: mechanism.timerReads,
    };
  } else if (mechanism !== undefined) {
    throw new Error(`${caseId} must not carry mechanism evidence`);
  }
  return manifest;
}

// Pinned on-disk filenames per canonical logical artifact name.
export const ARTIFACT_FILENAMES = Object.freeze({
  preScreenshot: "preScreenshot.jpeg",
  postScreenshot: "postScreenshot.jpeg",
  dom: "dom.html",
  console: "console.json",
  network: "network.json",
  websocket: "websocket.json",
  processLogs: "processLogs.json",
  health: "health.json",
  pactbin2: "pactbin2.pact",
  mechanism: "mechanism.json",
});

// Payload substance checks (Maintainer m_43782682): the validator inspects
// substance, not just hashes — fail closed at write time so a wrong-shaped
// artifact can never publish.
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
function requireShapes(caseId, buffers, gatewayUrl) {
  for (const shot of ["preScreenshot", "postScreenshot"]) {
    if (!buffers[shot].subarray(0, 3).equals(JPEG_MAGIC)) {
      throw new Error(`${shot} must be real JPEG bytes`);
    }
  }
  const dom = buffers.dom.toString("utf-8");
  if (!dom.includes("<")) throw new Error("dom must be rendered HTML");
  const parse = (name) => {
    try { return JSON.parse(buffers[name].toString("utf-8")); }
    catch { throw new Error(`${name} must be valid JSON`); }
  };
  const con = parse("console");
  if (!Array.isArray(con?.messages) || !Array.isArray(con?.violations) || con.violations.length !== 0) {
    throw new Error("console must be {messages:array, violations:[]} for a PASS case");
  }
  for (const name of ["network", "websocket"]) {
    if (!Array.isArray(parse(name))) throw new Error(`${name} must be a JSON array`);
  }
  const pl = parse("processLogs");
  if (typeof pl?.capturedAt !== "string" || !Number.isInteger(pl?.runnerPid)
    || typeof pl?.logs !== "object" || pl.logs === null
    || !["daemon", "gateway", "lens"].every((k) => k in pl.logs)) {
    throw new Error("processLogs must be {capturedAt, runnerPid, rendererTarget, logs:{daemon,gateway,lens}}");
  }
  // Semantic delta (Maintainer m_27661e2e): the renderer target must be a REAL
  // attachment record, not null — a vanished renderer cannot canonical-PASS.
  if (typeof pl.rendererTarget?.id !== "string" || typeof pl.rendererTarget?.url !== "string") {
    throw new Error("processLogs.rendererTarget must carry the attached renderer's {id, url}");
  }
  // Canonical PASS demands real log EVIDENCE at the exact lab-contract
  // paths, not placeholders (Maintainer m_7a077687 + m_27661e2e). Debug bundles
  // may record absence; a canonical publication may not.
  const LOG_SUFFIX = {
    daemon: "nexus/daemon.log",
    gateway: "lab/gateway-start.log",
    lens: "lab/lens.log",
  };
  for (const k of ["daemon", "gateway", "lens"]) {
    const rec = pl.logs[k];
    if (typeof rec?.tail !== "string" || rec.tail.length === 0 || Buffer.byteLength(rec.tail) > 16384) {
      throw new Error(`processLogs.logs.${k} must carry a readable bounded tail (1..16384 bytes) for canonical publication (absent logs only belong in debug bundles)`);
    }
    if (typeof rec.path !== "string" || !rec.path.endsWith(LOG_SUFFIX[k])) {
      throw new Error(`processLogs.logs.${k}.path must be the lab-contract ${LOG_SUFFIX[k]}`);
    }
  }
  const health = parse("health");
  const expectedHealthUrl = new URL("/api/v1/health", gatewayUrl).toString();
  if (typeof health?.capturedAt !== "string" || health?.url !== expectedHealthUrl
    || health?.status !== 200 || typeof health?.body !== "string" || health.body.length === 0) {
    throw new Error(`health must be {capturedAt, url:${expectedHealthUrl}, status:200, body:nonempty} from the per-case health GET`);
  }
  if (caseId.startsWith("O") && !hasPactbin2Magic(buffers.pactbin2)) {
    throw new Error("pactbin2 must be raw bytes beginning PACTBIN2");
  }
}

// Retry safety (Maintainer m_1ce4e703): cases/<id> is stable within a run, so a
// retry could inherit a prior PASS manifest. Every attempt must invalidate
// the previous canonical dir BEFORE running; publication is a single atomic
// rename of a fully-built staging dir with the manifest written last, so a
// failure at ANY earlier point leaves no validator-visible manifest and no
// stale artifacts.
export function invalidateCanonicalCase(runRoot, caseId) {
  fs.rmSync(path.join(runRoot, "cases", caseId), { recursive: true, force: true });
  fs.rmSync(path.join(runRoot, "cases", `.staging-${caseId}`), { recursive: true, force: true });
}

// The single write seam for both runners. The mechanism artifact for O3/O4
// is generated HERE from the mechanism object so file and manifest can never
// disagree; callers must not supply a mechanism buffer.
export function writeCanonicalCase({ runRoot, caseId, runId, readinessSha256, gatewayUrl, buffers, mechanism }) {
  if (typeof gatewayUrl !== "string" || !gatewayUrl.length) {
    throw new Error("writeCanonicalCase requires gatewayUrl to pin the health capture endpoint");
  }
  const names = caseArtifactNames(caseId);
  const bufferNames = names.filter((name) => name !== "mechanism");
  const given = Object.keys(buffers ?? {});
  if (given.length !== bufferNames.length || bufferNames.some((name) => !given.includes(name))) {
    throw new Error(`case buffers must be exactly: ${bufferNames.join(", ")}`);
  }
  // Central redaction choke point (Maintainer m_fcf57762): every TEXTUAL artifact
  // is scrubbed of credential-shaped values before shape checks, hashing,
  // and publication — screenshots and raw pact bytes pass through untouched.
  const TEXTUAL = new Set(["dom", "console", "network", "websocket", "processLogs", "health"]);
  const encoded = new Map();
  for (const name of bufferNames) {
    const data = buffers[name];
    let buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ""));
    if (TEXTUAL.has(name)) buf = Buffer.from(redactSecrets(buf.toString("utf-8")));
    if (!buf.length) throw new Error(`artifact ${name} must not be empty`);
    encoded.set(name, buf);
  }
  requireShapes(caseId, Object.fromEntries(encoded), gatewayUrl);
  if (names.includes("mechanism")) {
    // The pushed-frame evidence must physically back the mechanism claim.
    const wsLen = JSON.parse(encoded.get("websocket").toString("utf-8")).length;
    if (!mechanism || wsLen < mechanism.pushFrames) {
      throw new Error(`websocket.json carries ${wsLen} frame(s) but mechanism claims pushFrames=${mechanism?.pushFrames} — evidence must back the claim`);
    }
  }
  if (names.includes("mechanism")) {
    // Validated fully by buildCaseManifest below; serialize the same object.
    encoded.set("mechanism", Buffer.from(JSON.stringify(mechanism ?? null, null, 2)));
  }
  const staging = path.join(runRoot, "cases", `.staging-${caseId}`);
  const finalDir = path.join(runRoot, "cases", caseId);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const artifacts = {};
  for (const name of names) {
    const buf = encoded.get(name);
    const file = ARTIFACT_FILENAMES[name];
    fs.writeFileSync(path.join(staging, file), buf);
    artifacts[name] = { path: `cases/${caseId}/${file}`, sha256: sha256Hex(buf) };
  }
  const manifest = buildCaseManifest({ caseId, runId, readinessSha256, artifacts, mechanism });
  // Manifest last, then one atomic rename = the only commit point.
  fs.writeFileSync(path.join(staging, "manifest.json"), JSON.stringify(manifest, null, 2));
  fs.rmSync(finalDir, { recursive: true, force: true });
  fs.renameSync(staging, finalDir);
  return manifest;
}

export { sha256Hex };
