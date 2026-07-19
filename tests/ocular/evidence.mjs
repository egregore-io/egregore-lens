// Canonical E2/G1 evidence bundle (Paul, 2026-07-19): a case directory is
// candidate-grade only when it contains — beyond meta.json + screenshot.jpeg —
// a DOM snapshot, console findings, network requests, WS frames (where
// applicable, always written even if empty so absence is explicit), process/
// health evidence, and a manifest binding every artifact to a sha256 hash plus
// run/candidate identity. meta+screenshot alone MUST NOT count as candidate
// evidence; the manifest makes that machine-checkable via `candidateGrade`.
import { sha256Hex } from "./helpers.mjs";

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

// Pure: build the manifest that binds artifacts to hashes + identity.
// `hashes` maps artifact name -> sha256 hex of the file as written.
// manifest.json cannot hash itself, so completeness counts it as present.
export function buildManifest({ caseId, status, identity, hashes, createdAt }) {
  const present = [...Object.keys(hashes), "manifest.json"];
  const missing = missingEvidence(present);
  return {
    schema: EVIDENCE_SCHEMA,
    case: caseId,
    status,
    createdAt,
    candidateGrade: missing.length === 0,
    missing,
    identity,
    artifacts: hashes,
  };
}

export { sha256Hex };
