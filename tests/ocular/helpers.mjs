// Pure-logic helpers for the ocular smoke suite (PACTBIN1/2 + WS hardening,
// spec v0.1.5). The CDP runner (run.mjs) attaches to an EXTERNAL renderer via
// --remote-debugging-port; nothing here launches Electron.
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

const DEFAULT_CDP_URL = "http://127.0.0.1:9222";
const DEFAULT_GATEWAY_URL = "http://localhost:4100";
// WebUI is served by the gateway process; the companion runner drives it in a
// separate CDP-attached browser tab, never through Lens' renderer.
const DEFAULT_WEBUI_URL = "http://localhost:4100";

export const READINESS_SHA_RE = /^[0-9a-f]{64}$/;

export function parseOcularEnv(env = process.env) {
  // Lab contract (Maintainer): in-container runner uses LENS_CDP_URL=http://127.0.0.1:9222;
  // host-side diagnostic access is http://127.0.0.1:4553 (container socat
  // 0.0.0.0:9223 -> 127.0.0.1:9222). LENS_CDP_URL wins over the legacy var.
  const cdpUrl = env.LENS_CDP_URL || env.OCULAR_CDP_URL || DEFAULT_CDP_URL;
  const gatewayUrl = env.OCULAR_GATEWAY_URL || DEFAULT_GATEWAY_URL;
  for (const [name, url] of [["OCULAR_CDP_URL", cdpUrl], ["OCULAR_GATEWAY_URL", gatewayUrl]]) {
    if (!/^http:\/\//.test(url)) {
      throw new Error(`${name} must be an http:// URL (got ${url}); the runner negotiates ws itself`);
    }
  }
  const webuiUrl = env.OCULAR_WEBUI_URL || DEFAULT_WEBUI_URL;
  if (!/^http:\/\//.test(webuiUrl)) {
    throw new Error(`OCULAR_WEBUI_URL must be an http:// URL (got ${webuiUrl}); the runner negotiates ws itself`);
  }
  // Evidence scoping (Maintainer's lab contract): inside the container lab
  // (OCULAR_LAB=1) evidence MUST be run-scoped under NEXUS_LAB_ROOT so the
  // runner never writes artifacts into the worktree. Outside the lab the
  // historical default/override behaviour is unchanged.
  let evidenceDir;
  let runId = null;
  let readinessSha256 = null;
  let candidateSha256 = null;
  if (env.OCULAR_LAB === "1") {
    const labRoot = env.NEXUS_LAB_ROOT;
    if (!labRoot) {
      throw new Error(
        "OCULAR_LAB=1 requires NEXUS_LAB_ROOT so evidence is run-scoped (refusing worktree fallback)",
      );
    }
    runId = env.NEXUS_V015_RUN_ID || null;
    if (!runId) {
      throw new Error(
        "OCULAR_LAB=1 requires NEXUS_V015_RUN_ID so evidence binds to one burn run",
      );
    }
    readinessSha256 = env.NEXUS_V015_READINESS_LEDGER_SHA256 || null;
    if (!readinessSha256 || !READINESS_SHA_RE.test(readinessSha256)) {
      throw new Error(
        "OCULAR_LAB=1 requires a 64-hex NEXUS_V015_READINESS_LEDGER_SHA256 (READINESS ledger binding)",
      );
    }
    // Candidate binding is optional at env-parse (most cases don't need it)
    // but O15 refuses to run without it — the attestation must bind to the
    // sealed candidate, not just run/readiness.
    candidateSha256 = env.NEXUS_V015_CANDIDATE_SHA256 || null;
    if (candidateSha256 && !READINESS_SHA_RE.test(candidateSha256)) {
      throw new Error(
        "NEXUS_V015_CANDIDATE_SHA256 must be 64-hex when set (CANDIDATE binding)",
      );
    }
    evidenceDir = env.OCULAR_EVIDENCE_DIR || path.join(labRoot, "evidence", runId);
    const rel = path.relative(labRoot, evidenceDir);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(
        `OCULAR_EVIDENCE_DIR (${evidenceDir}) must live under NEXUS_LAB_ROOT (${labRoot})`,
      );
    }
    if (!evidenceDir.split(path.sep).includes(runId)) {
      throw new Error(
        `OCULAR_EVIDENCE_DIR (${evidenceDir}) must be run-scoped: include NEXUS_V015_RUN_ID (${runId}) as a path segment`,
      );
    }
  } else {
    evidenceDir = env.OCULAR_EVIDENCE_DIR || path.join(process.cwd(), "tests/ocular/evidence");
  }
  return { cdpUrl, gatewayUrl, webuiUrl, evidenceDir, runId, readinessSha256, candidateSha256 };
}

// Pure completion verdict for O3's human-path turn. Guards against the lab
// false positive where a user bubble + error/system row satisfied a naive
// `turns >= 2` gate with no live agent registered: the turn only counts once
// a non-user (assistant) row exists, its text actually grew during the
// observation window (or streaming was observed), and no error chips are
// visible once streaming has ended.
export function genuineTurnVerdict({ turns, lastRole, assistantTurns, lastLen, grew, errorChips, streaming }) {
  if (streaming) return { done: false, reason: "still streaming" };
  if ((errorChips ?? 0) > 0) return { done: false, reason: `${errorChips} error chip(s) visible` };
  if ((turns ?? 0) < 2 || (assistantTurns ?? 0) < 1) return { done: false, reason: "no assistant turn rendered" };
  if (lastRole !== "assistant") return { done: false, reason: `last turn role is ${lastRole ?? "unknown"}` };
  if (!(lastLen > 0) || !grew) return { done: false, reason: "assistant text never grew during window" };
  return { done: true, reason: "assistant turn completed" };
}

// Known environment noise observed on this host (Xvfb/GL/dev-server); anything
// NOT matching these patterns fails the console gate for a case.
export const CONSOLE_ALLOWLIST = [
  /MESA-LOADER/,
  /amdgpu_get_auth/,
  /libGL error/,
  /MESA: error/,
  /SwiftShader/,
  /GPU process exited/i,
  /Autofill\.(enable|setAddresses)/,
  /\[vite\]/,
  /Download the React DevTools/,
];

export function filterConsoleMessages(messages) {
  return messages.filter(
    (m) =>
      (m.type === "error" || m.type === "warn") &&
      !CONSOLE_ALLOWLIST.some((re) => re.test(m.text)),
  );
}

// ---------------------------------------------------------------------------
// Case catalog: 16 ocular cases (O1-O18, no pseudocases — the canonical
// validator rejects them; the O3a/O4a mechanism gates are folded into O3/O4
// per Maintainer m_59531f46); 9 are release blockers (O1-O5, O7, O11-O13).
// Stages gate ordering: boot -> composer -> queue -> recovery -> pactbin.
// ---------------------------------------------------------------------------
export const CASES = [
  { id: "O1", stage: "boot", blocking: true, title: "Renderer boots; workbench shell + composer visible; console gate clean",
    humanPath: "Look at the launched window: shell chrome, transcript, and composer are on screen" },
  { id: "O2", stage: "boot", blocking: true, title: "Gateway health: status surface shows connected gateway",
    humanPath: "Read the rendered status/agent chips in the workbench chrome that report gateway connectivity" },
  { id: "O3", stage: "composer", blocking: true, wsEvidence: true, title: "Kickoff prompt: send drains queue and streams a turn to completion; mechanism gate: backend push frames drive the renderer paint, zero renderer network reads in window",
    humanPath: "Click the composer textarea, type the prompt with the keyboard, press Enter, watch the turn stream" },
  { id: "O4", stage: "composer", blocking: true, wsEvidence: true, title: "Mid-stream steer: submit while streaming lands after current turn (no lost text); mechanism gate: steer delivery proven by backend push provenance plus renderer paint, zero renderer network reads",
    humanPath: "While a turn streams, click the textarea, type the steer text, press Enter" },
  { id: "O5", stage: "composer", blocking: true, title: "Queued send: second submit paints optimistic bubble and drains one-at-a-time",
    humanPath: "Type and Enter a second message while the first is in flight; watch Queued chip then drain" },
  { id: "O6", stage: "composer", blocking: false, title: "Cancel queued message removes bubble without touching in-flight turn",
    humanPath: "Hover the queued row and click its Cancel affordance in the auxbar" },
  { id: "O7", stage: "queue", blocking: true, title: "acceptActiveTurnEventsRef never wedges: turn_complete clears inFlight",
    humanPath: "Send several turns back-to-back by typing and Enter; composer must return to ready each time" },
  { id: "O8", stage: "queue", blocking: false, title: "Interrupt/resume: pause at yield boundary then resume without duplicate turns",
    humanPath: "Click the visible interrupt control mid-turn, then click resume/send again" },
  { id: "O9", stage: "queue", blocking: false, title: "Offline agent: sends queue with visible Queued state; no phantom delivery",
    humanPath: "Type and Enter toward an offline agent; watch the Queued state persist honestly" },
  { id: "O10", stage: "recovery", blocking: false, title: "Renderer reload mid-session rehydrates transcript from pact stream",
    humanPath: "Reload the window via CDP Page.reload (user-equivalent Ctrl+R) and watch the transcript repaint" },
  // Case mapping per Maintainer's corrected lab contract (2026-07, m_d8cfcf33):
  // O11=Gateway restart/reconnect, O12=daemon restart + PACTBIN2 transcript
  // rehydration (NOT gateway), O13=truncated, O14=bitflip, O15=invalid caller
  // credential, O16=session-load-failure surface. PACTBIN1 full-open compat is
  // covered by the pactree-fs suites and is no longer an ocular case.
  { id: "O11", stage: "recovery", blocking: true, wsEvidence: true, title: "Gateway restart/reconnect: live subscription resumes without refresh or duplicate rows",
    humanPath: "Keep the window open across an externally induced gateway restart; watch rows continue exactly once" },
  // Maintainer (m_a918aef3): wsEvidence required — daemon restart must prove the
  // agent-session/event subscriptions reconnect, not pass via REST-only hydration.
  { id: "O12", stage: "recovery", blocking: true, wsEvidence: true, title: "Daemon restart + PACTBIN2 rehydration: transcript repaints from the pact store and WS subscriptions reconnect, without reload",
    humanPath: "Keep the window open across an externally induced daemon stop/start; watch status degrade, recover, the transcript rehydrate from PACTBIN2, and live rows resume over the reconnected subscription" },
  // Maintainer (m_a918aef3): session-load/damage error surfaces live HERE, not O16 —
  // a broken pact behind a session click must render the typed affordance,
  // never a silent blank transcript.
  { id: "O13", stage: "pactbin", blocking: true, fixture: "pactbin2-truncated", title: "Truncated PACTBIN2 fixture: session load surfaces the typed truncated-envelope affordance (no crash, no silent blank transcript)",
    humanPath: "Click the truncated-fixture session in the list; expect the typed truncated-envelope error surface where the transcript would be" },
  { id: "O14", stage: "pactbin", blocking: false, fixture: "pactbin2-bitflip", title: "Bit-flipped PACTBIN2 fixture: session load reports Corrupt, never misclassifies as pre-v0.1, never a silent blank transcript",
    humanPath: "Click the bit-flipped-fixture session in the list; expect Corrupt diagnostics where the transcript would be" },
  { id: "O15", stage: "recovery", blocking: false, title: "Invalid caller credential: unregistered/truncated client key rejected with a typed error affordance (-32001), never a silent failure",
    humanPath: "With a wedged/unregistered credential, act in the UI and watch the rendered error affordance instead of silence" },
  // Maintainer (m_a918aef3): numbering contract is stable — O16 is daemon down →
  // offline affordance → daemon up recovery, without a Lens reload.
  { id: "O16", stage: "recovery", blocking: false, title: "Daemon down surfaces offline affordance; daemon up recovers live updates without Lens reload",
    humanPath: "Stop the daemon and watch the offline affordance appear; start it again and watch live updates resume without reloading the window" },
  // Real live-agent cases (Operator acceptance, 2026-07): release oculars must
  // exercise one real Codex and one real Claude session in the isolated lab.
  // Synthetic fixtures/responders do not count as release evidence.
  { id: "O17", stage: "live-agent", blocking: true, liveAgent: "codex", title: "Real Codex session: roster appearance, DM/thread posts both directions, progressive stream, queued input/steer, restart/reconnect, exactly-once visible delivery",
    humanPath: "Launch a real Codex agent in the lab; watch it join the roster, exchange DM/thread posts by typing in the composer, stream progressively, honor queued/steer input, and survive restart with exactly-once rows" },
  { id: "O18", stage: "live-agent", blocking: true, liveAgent: "claude", title: "Real Claude session: roster appearance, DM/thread posts both directions, progressive stream, queued input/steer, restart/reconnect, exactly-once visible delivery",
    humanPath: "Launch a real Claude agent in the lab; same human path as O17 driven entirely through visible UI input/output" },
];

// ---------------------------------------------------------------------------
// WebUI companion gate (Maintainer, 2026-07 m_31ca12ba): compact direct-browser
// human paths alongside Lens. Visible UI input/output only; network/DOM/WS
// captures are evidence, never the driver. Separate array so the Lens blocker
// count stays authoritative.
// ---------------------------------------------------------------------------
export const WEBUI_CASES = [
  { id: "W1", surface: "webui", title: "Roster renders live agents", humanPath: "Open WebUI in the browser and read the roster list" },
  { id: "W2", surface: "webui", title: "Thread mount + post round-trip", humanPath: "Click a thread, type a post, press Enter, watch it paint exactly once" },
  { id: "W3", surface: "webui", title: "DM send/receive both directions", humanPath: "Open a DM, send a message, watch the counterpart reply paint live" },
  { id: "W4", surface: "webui", title: "Session stream paints progressively", humanPath: "Open a streaming session view and watch tokens arrive without refresh" },
  { id: "W5", surface: "webui", title: "Composer send drains queue", humanPath: "Type and Enter while a turn is in flight; watch queued-then-drain" },
  { id: "W6", surface: "webui", title: "Reload rehydrates without loss", humanPath: "Reload the tab (Ctrl+R) and confirm the transcript repaints" },
  { id: "W7", surface: "webui", title: "Gateway reconnect resumes exactly once", humanPath: "Keep the tab open across a lab gateway restart; rows continue exactly once" },
  { id: "W8", surface: "webui", title: "Daemon reconnect resumes live updates", humanPath: "Keep the tab open across a lab daemon restart; status degrades and recovers" },
];

export const BLOCKING_CASE_IDS = new Set(
  CASES.filter((c) => c.blocking).map((c) => c.id),
);

const CASE_IDS = new Set([...CASES.map((c) => c.id), ...WEBUI_CASES.map((c) => c.id)]);

export function artifactDir(base, caseId, when) {
  if (!CASE_IDS.has(caseId)) throw new Error(`unknown case id: ${caseId}`);
  const ts = when.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return path.join(base, `${caseId}-${ts}`);
}

// ---------------------------------------------------------------------------
// Fixture derivation (O13/O14): all damage fixtures are derived from a good
// PACTBIN2 capture and recorded by sha256 so evidence is reproducible.
// ---------------------------------------------------------------------------
export function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function deriveTruncated(buf, keepBytes) {
  if (!(keepBytes < buf.length)) {
    throw new Error(`truncation must keep a strict prefix (keep=${keepBytes}, len=${buf.length})`);
  }
  return Buffer.from(buf.subarray(0, keepBytes));
}

export function deriveBitFlipped(buf, byteOffset, bitIndex) {
  if (byteOffset < 0 || byteOffset >= buf.length) {
    throw new Error(`byte offset ${byteOffset} out of range (len=${buf.length})`);
  }
  if (bitIndex < 0 || bitIndex > 7) throw new Error(`bit index ${bitIndex} out of range`);
  const out = Buffer.from(buf);
  out[byteOffset] ^= 1 << bitIndex;
  return out;
}

// Selectors proven against the live renderer during the queue/steer repries.
export const SELECTORS = {
  composerInput: "textarea.lens-composer-input",
  chatTurn: ".lens-chat-turn",
  chatTurnBubble: ".lens-chat-item-bubble-start",
  auxbar: '[class*="auxbar"]',
  statusChip: '[class*="status"] [class*="chip"]',
  queueRow: '[class*="queue"]',
  toast: '[class*="toast"]',
};

// ---------------------------------------------------------------------------
// Lab lifecycle contract (Maintainer, 2026-07). Container-only typed hooks exposed
// through the single owner script:
//   lab-process restart|stop|start gateway|daemon
//   lab-fixture install pactbin2-truncated|pactbin2-bitflip --session <id>
// Fixtures are written only under /tmp/nexus-lens-home/lens-data with a
// generated manifest. These builders are pure so the argv shape is testable.
// ---------------------------------------------------------------------------
export const LAB_PROCESS_TARGETS = ["gateway", "daemon"];
export const LAB_PROCESS_ACTIONS = ["restart", "stop", "start"];
export const LAB_FIXTURE_KINDS = ["pactbin2-truncated", "pactbin2-bitflip"];

export function labProcessArgs(action, target) {
  if (!LAB_PROCESS_ACTIONS.includes(action)) {
    throw new Error(`lab-process action must be one of ${LAB_PROCESS_ACTIONS.join("|")} (got ${action})`);
  }
  if (!LAB_PROCESS_TARGETS.includes(target)) {
    throw new Error(`lab-process target must be one of ${LAB_PROCESS_TARGETS.join("|")} (got ${target})`);
  }
  return ["lab-process", action, target];
}

export function labFixtureArgs(kind, sessionId) {
  if (!LAB_FIXTURE_KINDS.includes(kind)) {
    throw new Error(`lab-fixture kind must be one of ${LAB_FIXTURE_KINDS.join("|")} (got ${kind})`);
  }
  if (typeof sessionId !== "string" || !sessionId.length) {
    throw new Error("lab-fixture requires a non-empty --session fixture id");
  }
  return ["lab-fixture", "install", kind, "--session", sessionId];
}

// Which lab hook (if any) a case depends on; the runner refuses to run these
// cases outside the container lab instead of permanently SKIPping them.
// Mapping corrected per Maintainer (m_d8cfcf33): O11→gateway restart, O12→daemon
// restart (+PACTBIN2 rehydration); O16 needs only a broken-pact fixture click.
// O15 (root-bracketed credential wedge, Maintainer m_7bf41e92): the credential hook
// is intentionally root-only and its receipt is 0600, so this runner NEVER
// execs it. Two-phase seam (Maintainer m_59531f46): root publishes a REDACTED
// PHASE-1 attestation at <labRoot>/lab/credential-attestation.wedged.json
// (pre+wedge receipts, cycle, unique marker) BEFORE the case runs; O15
// consumes it and captures the newly painted correlated rejection; root then
// restores unconditionally and publishes the PHASE-2 FINAL attestation at
// <labRoot>/lab/credential-attestation.restored.json. The ROOT ASSEMBLER —
// not this runner — finalizes/grades O15 only when both phases agree on
// cycle/binding and the restore was exact.
export const CREDENTIAL_ATTESTATION_VERSION = 1;
export const CREDENTIAL_ATTESTATION_PHASES = Object.freeze(["wedged", "restored"]);
const ATTESTATION_SHA_RE = /^[0-9a-f]{64}$/;
// Raw key material must never ride in the attestation — redaction is a
// contract, not a convention.
const RAW_KEY_RE = /nexus_ck_[0-9a-f]{8,}/i;

export function credentialAttestationPathFor(labRoot, phase) {
  if (!CREDENTIAL_ATTESTATION_PHASES.includes(phase)) {
    throw new Error(`credential attestation phase must be ${CREDENTIAL_ATTESTATION_PHASES.join("|")} (got ${phase})`);
  }
  return path.join(path.dirname(fixtureManifestPathFor(labRoot)), `credential-attestation.${phase}.json`);
}

export function readCredentialAttestationText(labRoot, phase) {
  const attPath = credentialAttestationPathFor(labRoot, phase);
  const labDir = path.dirname(attPath);
  if (fs.lstatSync(labDir).isSymbolicLink()) {
    throw new Error(`refusing symlinked lab dir: ${labDir}`);
  }
  if (fs.lstatSync(attPath).isSymbolicLink()) {
    throw new Error(`refusing symlinked credential attestation: ${attPath}`);
  }
  const fd = fs.openSync(attPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    return fs.readFileSync(fd, "utf-8");
  } finally {
    fs.closeSync(fd);
  }
}

export function parseCredentialAttestation(text, expected = {}) {
  if (RAW_KEY_RE.test(text)) {
    throw new Error("credential attestation carries raw client-key material; it must be redacted");
  }
  let doc;
  try { doc = JSON.parse(text); } catch (err) {
    throw new Error(`credential-attestation.json is not valid JSON: ${err.message}`);
  }
  if (doc?.version !== CREDENTIAL_ATTESTATION_VERSION) {
    throw new Error(`credential attestation version must be ${CREDENTIAL_ATTESTATION_VERSION} (got ${doc?.version})`);
  }
  if (!CREDENTIAL_ATTESTATION_PHASES.includes(doc.phase)) {
    throw new Error(`credential attestation phase must be ${CREDENTIAL_ATTESTATION_PHASES.join("|")} (got ${doc?.phase})`);
  }
  if (expected.phase && doc.phase !== expected.phase) {
    throw new Error(`expected ${expected.phase}-phase attestation, got ${doc.phase}-phase`);
  }
  for (const key of ["runId", "readinessSha256", "candidateSha256", "cycle", "marker"]) {
    if (typeof doc[key] !== "string" || !doc[key].length) {
      throw new Error(`credential attestation missing ${key}`);
    }
  }
  if (expected.runId && doc.runId !== expected.runId) {
    throw new Error(`credential attestation is for run ${doc.runId}, not this run (${expected.runId})`);
  }
  if (!ATTESTATION_SHA_RE.test(doc.readinessSha256)) {
    throw new Error("credential attestation readinessSha256 must be 64-hex");
  }
  if (expected.readinessSha256 && doc.readinessSha256 !== expected.readinessSha256) {
    throw new Error("credential attestation readiness ledger does not match this lab's READINESS binding");
  }
  if (!ATTESTATION_SHA_RE.test(doc.candidateSha256)) {
    throw new Error("credential attestation candidateSha256 must be 64-hex");
  }
  if (expected.candidateSha256 && doc.candidateSha256 !== expected.candidateSha256) {
    throw new Error("credential attestation candidate does not match this lab's CANDIDATE binding");
  }
  if (doc.marker.trim().length < 12) {
    throw new Error("credential attestation marker must be a unique probe string (>= 12 chars)");
  }
  const receipt = (name) => {
    const r = doc.receipts?.[name];
    if (!r || !ATTESTATION_SHA_RE.test(r.sha256 ?? "") || !Number.isFinite(Date.parse(r.at ?? ""))) {
      throw new Error(`credential attestation receipts.${name} needs a 64-hex sha256 and a parseable timestamp`);
    }
    return { sha256: r.sha256, at: r.at };
  };
  const pre = receipt("pre");
  const wedge = receipt("wedge");
  if (wedge.sha256 === pre.sha256) {
    throw new Error("wedge receipt hash equals pre receipt hash — the wedge provably changed nothing");
  }
  let restored = null;
  if (doc.phase === "wedged") {
    // Phase 1 runs UNDER the wedge: it must not claim restoration — a wedged
    // attestation already carrying a restored receipt is a bracket violation.
    if (doc.receipts?.restored || doc.restoredExact !== undefined) {
      throw new Error("wedged-phase attestation must not claim restoration");
    }
  } else {
    restored = receipt("restored");
    if (doc.restoredExact !== true) {
      throw new Error("restored-phase attestation must attest restoredExact:true");
    }
    if (restored.sha256 !== pre.sha256) {
      throw new Error("restored receipt hash must equal pre receipt hash (exact restoration)");
    }
  }
  return {
    phase: doc.phase, runId: doc.runId, readinessSha256: doc.readinessSha256,
    candidateSha256: doc.candidateSha256, cycle: doc.cycle,
    marker: doc.marker.trim(),
    receipts: restored ? { pre, wedge, restored } : { pre, wedge },
    restoredExact: doc.phase === "restored",
  };
}

export function labDependencyFor(caseId) {
  switch (caseId) {
    case "O15": return { cmd: "credential-attestation" };
    case "O11": return { cmd: "lab-process", args: labProcessArgs("restart", "gateway") };
    case "O12": return { cmd: "lab-process", args: labProcessArgs("restart", "daemon") };
    case "O13": return { cmd: "lab-fixture", kind: "pactbin2-truncated" };
    case "O14": return { cmd: "lab-fixture", kind: "pactbin2-bitflip" };
    // O16 needs discrete stop/start (not restart): the down window is where
    // the offline affordance must be observed before recovery.
    case "O16": return { cmd: "lab-process", args: labProcessArgs("stop", "daemon") };
    // O9 is deterministic only when the lab provisions a registered-but-
    // never-connected identity; without the hook the case must refuse, not
    // depend on whichever agent happens to be offline.
    case "O9": return { cmd: "lab-agent", kind: "offline" };
    case "O17": return { cmd: "lab-agent", kind: "codex" };
    case "O18": return { cmd: "lab-agent", kind: "claude" };
    default: return null;
  }
}

// ---------------------------------------------------------------------------
// Lab agent roster binding (O9/O17/O18): the container lab seeds agent
// identities and records them in <NEXUS_LAB_ROOT>/lab/agents.json. Cases bind
// to the EXACT seeded name — never a kind regex — so roster assertions cannot
// latch onto an unrelated row.
// ---------------------------------------------------------------------------
export function labAgentsManifestPath(env = process.env) {
  if (env.OCULAR_LAB !== "1") {
    throw new Error("lab agents.json exists only inside the container lab (OCULAR_LAB=1)");
  }
  if (!env.NEXUS_LAB_ROOT) {
    throw new Error("NEXUS_LAB_ROOT is required to locate lab/agents.json");
  }
  return path.join(env.NEXUS_LAB_ROOT, "lab", "agents.json");
}

// Pure, fail-closed: exactly one seeded entry may match `kind`, matched as a
// whole name token (e.g. "v015-codex" binds kind "codex"). Zero or multiple
// matches, malformed JSON, or a missing sessionId binding all throw.
export function parseAgentsManifest(text, kind) {
  let doc;
  try { doc = JSON.parse(text); } catch { throw new Error("lab agents.json is not valid JSON"); }
  // Canonical lab-agent writes .agents as an OBJECT keyed codex/claude/
  // offline (Maintainer m_162d9702); legacy array form stays accepted.
  const raw = Array.isArray(doc) ? doc : doc?.agents;
  const entries = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? Object.values(raw)
      : null;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("lab agents.json lists no agents");
  }
  const token = String(kind).toLowerCase();
  const matches = entries.filter((e) => typeof e?.name === "string"
    && e.name.toLowerCase().split(/[^a-z0-9]+/).includes(token));
  if (matches.length !== 1) {
    throw new Error(`lab agents.json must bind exactly one "${kind}" identity (got ${matches.length})`);
  }
  const entry = matches[0];
  if (typeof entry.sessionId !== "string" || entry.sessionId.length === 0) {
    throw new Error(`lab agents.json entry "${entry.name}" is missing its sessionId binding`);
  }
  return entry;
}

// WebUI companion cases: only the reconnect pair needs lab process control;
// everything else just needs a live WebUI tab at OCULAR_WEBUI_URL.
export function webuiDependencyFor(caseId) {
  switch (caseId) {
    case "W7": return { cmd: "lab-process", args: labProcessArgs("restart", "gateway") };
    case "W8": return { cmd: "lab-process", args: labProcessArgs("restart", "daemon") };
    default: return null;
  }
}

// ---------------------------------------------------------------------------
// Deterministic fixture manifest (Maintainer, m_d8cfcf33): lab-fixture owns atomic
// creation of <labRoot>/lab/fixtures.json. No globbing — the runner resolves
// seeded sessions only through this file.
// Schema: {"version":1,"sessions":{"pactbin2-truncated":{"sessionId","title","pactPath"}, ...}}
// Reviewer (read-only review): the location is DERIVED from the validated
// NEXUS_LAB_ROOT (no /tmp hardcode) and read with no-follow semantics so a
// symlinked lab/ or fixtures.json cannot smuggle bytes from outside the root.
// ---------------------------------------------------------------------------
export function fixtureManifestPathFor(labRoot) {
  if (typeof labRoot !== "string" || !path.isAbsolute(labRoot)) {
    throw new Error(`lab root must be an absolute path (got ${labRoot})`);
  }
  if (path.resolve(labRoot) !== labRoot) {
    throw new Error(`lab root must be canonical (got ${labRoot})`);
  }
  return path.join(labRoot, "lab", "fixtures.json");
}

export function readFixtureManifestText(labRoot) {
  const manifestPath = fixtureManifestPathFor(labRoot);
  const labDir = path.dirname(manifestPath);
  if (fs.lstatSync(labDir).isSymbolicLink()) {
    throw new Error(`refusing symlinked lab dir: ${labDir}`);
  }
  if (fs.lstatSync(manifestPath).isSymbolicLink()) {
    throw new Error(`refusing symlinked fixtures.json: ${manifestPath}`);
  }
  const fd = fs.openSync(manifestPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    return fs.readFileSync(fd, "utf-8");
  } finally {
    fs.closeSync(fd);
  }
}
export const FIXTURE_MANIFEST_VERSION = 1;

export function parseFixtureManifest(text, expected = {}) {
  let doc;
  try { doc = JSON.parse(text); } catch (err) {
    throw new Error(`fixtures.json is not valid JSON: ${err.message}`);
  }
  if (doc?.version !== FIXTURE_MANIFEST_VERSION) {
    throw new Error(`fixtures.json version must be ${FIXTURE_MANIFEST_VERSION} (got ${doc?.version})`);
  }
  if (typeof doc.sessions !== "object" || doc.sessions === null) {
    throw new Error("fixtures.json missing sessions map");
  }
  // Run/candidate binding (Maintainer, thread:lens-live-blockers): a manifest that
  // does not carry the identity of the burn that produced it is stale by
  // definition — same-version leftovers must fail here, before O13/O14 resolve.
  if (typeof doc.runId !== "string" || !doc.runId.length) {
    throw new Error("fixtures.json missing runId — stale pre-binding manifest, re-run lab-fixture");
  }
  // Readiness-ledger binding (Maintainer): the approved producer publishes
  // candidate.readinessSha256; a manifest carrying only legacy candidate.sha256
  // predates the readiness contract and is stale by definition.
  if (typeof doc.candidate?.readinessSha256 !== "string" || !doc.candidate.readinessSha256.length) {
    throw new Error("fixtures.json missing candidate identity (candidate.readinessSha256)");
  }
  if (expected.runId && doc.runId !== expected.runId) {
    throw new Error(`fixtures.json runId ${doc.runId} does not match this run (${expected.runId})`);
  }
  if (expected.readinessSha256 && doc.candidate.readinessSha256 !== expected.readinessSha256) {
    throw new Error(`fixtures.json readinessSha256 ${doc.candidate.readinessSha256} does not match this run (${expected.readinessSha256})`);
  }
  return doc;
}

// Deterministic run-bound fixture install id (Maintainer, m_5117745c): O13/O14 must
// EXECUTE `lab-fixture install <kind> --session <id>` inside OCULAR_LAB before
// resolving the manifest — a fresh packed lab has no fixtures.json until then.
// The id is pure(kind, runId) so reruns of the same burn are idempotent and
// the producer's safe-id contract is honored by construction.
const SAFE_FIXTURE_ID_RE = /^[A-Za-z0-9._-]+$/;

export function fixtureSessionIdFor(kind, runId) {
  if (!LAB_FIXTURE_KINDS.includes(kind)) {
    throw new Error(`lab-fixture kind must be one of ${LAB_FIXTURE_KINDS.join("|")} (got ${kind})`);
  }
  if (typeof runId !== "string" || !runId.length) {
    throw new Error("fixtureSessionIdFor requires a non-empty runId");
  }
  // Bounded digest (Reviewer): the producer's SAFE_ID contract caps ids at 128
  // chars — digesting the runId keeps any valid runId within bounds and makes
  // unsafe runId bytes irrelevant by construction, while staying pure(kind,
  // runId) so reruns of the same burn are idempotent.
  const id = `fx-${kind}-${sha256Hex(Buffer.from(String(runId), "utf-8")).slice(0, 24)}`;
  if (!SAFE_FIXTURE_ID_RE.test(id) || id.length > 128) {
    throw new Error(`fixture session id ${id} violates the producer safe-id contract`);
  }
  return id;
}

export function resolveFixtureSession(manifest, kind) {
  if (!LAB_FIXTURE_KINDS.includes(kind)) {
    throw new Error(`unknown fixture kind: ${kind}`);
  }
  const entry = manifest.sessions[kind];
  if (!entry) throw new Error(`fixtures.json has no session for ${kind}`);
  for (const field of ["sessionId", "title", "pactPath"]) {
    if (typeof entry[field] !== "string" || !entry[field].length) {
      throw new Error(`fixtures.json ${kind}.${field} must be a non-empty string`);
    }
  }
  return entry;
}

// Pure release gate (Maintainer's audit blocker 4): in --release mode ANY non-PASS
// case (FAIL, REFUSED, SKIP, ...) fails the run; outside release mode the
// historical blocking-FAIL-only gate is preserved.
export function releaseVerdict(results, { release = false } = {}) {
  const offenders = release
    ? results.filter((r) => r.status !== "PASS")
    : results.filter((r) => r.status === "FAIL" && r.blocking);
  return { exitCode: offenders.length > 0 ? 1 : 0, offenders };
}

// ---------------------------------------------------------------------------
// Run-bound primary PACTBIN2 source (Maintainer m_2dce9627): O1 establishes ONE
// primary session through visible UI input; exactly one NEW lab-owned
// sessions/<id>/pact/session.pact relative to the pre-action snapshot binds
// the path/session for O1-O12/O15-O18. No latest-file/glob fallback, no
// hidden bridge/store calls; PACTBIN2 magic required. Filesystem is
// injectable for tests.
// ---------------------------------------------------------------------------
export const PACTBIN2_MAGIC = Buffer.from("PACTBIN2");
export function hasPactbin2Magic(buf) {
  return Buffer.isBuffer(buf) && buf.length >= PACTBIN2_MAGIC.length
    && buf.subarray(0, PACTBIN2_MAGIC.length).equals(PACTBIN2_MAGIC);
}

export function sessionsRootFor(labRoot) {
  if (typeof labRoot !== "string" || !path.isAbsolute(labRoot)) {
    throw new Error(`lab root must be an absolute path (got ${labRoot})`);
  }
  return path.join(labRoot, "lens-data", "sessions");
}

// Map<sessionId, absolute pact path> for every sessions/<id>/pact/session.pact
// that exists RIGHT NOW. Exact fixed layout only — never a glob. Hardened
// (Maintainer m_a5fb8cc1): ids are sorted and safe-id constrained, and every
// ancestry component is lstat'd — a symlink or non-regular entry anywhere in
// sessions/<id>/pact/session.pact throws, so evidence can never bind to
// bytes outside LENS_DATA_HOME through a surprise link.
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
export function snapshotSessionPacts(sessionsRoot, fsi = fs) {
  const found = new Map();
  let ids = [];
  try { ids = fsi.readdirSync(sessionsRoot); } catch { return found; }
  for (const id of [...ids].sort()) {
    if (!SESSION_ID_RE.test(id) || id === "." || id === "..") {
      throw new Error(`refusing unsafe session id in ${sessionsRoot}: ${JSON.stringify(id)}`);
    }
    const sessionDir = path.join(sessionsRoot, id);
    const pactDir = path.join(sessionDir, "pact");
    const pact = path.join(pactDir, "session.pact");
    let dirInfo;
    try { dirInfo = fsi.lstatSync(sessionDir); } catch { continue; }
    if (!dirInfo.isDirectory()) {
      if (dirInfo.isSymbolicLink()) throw new Error(`refusing symlinked session dir: ${sessionDir}`);
      continue; // stray regular file at the sessions root is not a session
    }
    let pactDirInfo;
    try { pactDirInfo = fsi.lstatSync(pactDir); } catch { continue; }
    if (!pactDirInfo.isDirectory()) {
      if (pactDirInfo.isSymbolicLink()) throw new Error(`refusing symlinked pact dir: ${pactDir}`);
      continue;
    }
    let pactInfo;
    try { pactInfo = fsi.lstatSync(pact); } catch { continue; }
    if (!pactInfo.isFile()) {
      throw new Error(`refusing non-regular session.pact: ${pact}`);
    }
    found.set(id, pact);
  }
  return found;
}

// Point containment check shared by the O1 primary binding and the O13/O14
// fixture source (Maintainer m_6a1ad52f): a manifest/binding may only authorize the
// exact sessions/<safe-id>/pact/session.pact path, reached with no-follow
// ancestry, as a regular single-link file. The candidate-bound manifest
// alone must never authorize an arbitrary absolute path.
export function assertContainedSessionPact(sessionsRoot, sessionId, claimedPath, fsi = fs) {
  if (!SESSION_ID_RE.test(sessionId ?? "")) {
    throw new Error(`unsafe session id: ${JSON.stringify(sessionId)}`);
  }
  const expected = path.join(sessionsRoot, sessionId, "pact", "session.pact");
  if (claimedPath !== undefined && path.resolve(claimedPath) !== expected) {
    throw new Error(`pact path ${claimedPath} is not the contained sessions/<id>/pact/session.pact for ${sessionId}`);
  }
  const sessionDir = path.join(sessionsRoot, sessionId);
  const pactDir = path.join(sessionDir, "pact");
  for (const dir of [sessionDir, pactDir]) {
    const info = fsi.lstatSync(dir);
    if (!info.isDirectory()) throw new Error(`refusing non-directory ancestry: ${dir}`);
  }
  const info = fsi.lstatSync(expected);
  if (!info.isFile() || info.nlink !== 1) {
    throw new Error(`refusing non-regular or multi-link session.pact: ${expected}`);
  }
  return expected;
}

// Exactly one new session.pact relative to the pre-action snapshot binds the
// primary source; zero or multiple new sessions fail closed.
export function bindPrimaryPact(before, after) {
  const created = [...after.keys()].filter((id) => !before.has(id));
  if (created.length !== 1) {
    throw new Error(`primary session binding requires exactly one new session.pact (got ${created.length})`);
  }
  const sessionId = created[0];
  return { sessionId, pactPath: after.get(sessionId) };
}

// Secrets/cookies must never ride in evidence tails.
const SECRET_RES = [
  [/nexus_ck_[0-9a-f]+/gi, "[REDACTED]"],
  // Cookie form (k=v), JSON form ("k":"v"), and escaped-JSON form (\"k\":\"v\")
  // as they appear in headers, WS frames, and console dumps.
  [/nexus_(human|csrf)\\?["']?\s*[:=]\s*\\?["']?[^"'\s,}\\]+/gi, "nexus_$1=[REDACTED]"],
  [/(authorization\s*:\s*)[^"\r\n]+/gi, "$1[REDACTED]"],
  [/(bearer\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]"],
];
export function redactSecrets(text) {
  let out = String(text ?? "");
  for (const [re, sub] of SECRET_RES) out = out.replace(re, sub);
  return out;
}

// Daemon/gateway/Lens log evidence for the case window (Maintainer m_43782682):
// exactly {daemon, gateway, lens}, each a bounded REDACTED tail with its
// path; absent logs recorded as absent, never fabricated.
export function collectLabLogs(labRoot, fsi = fs) {
  if (typeof labRoot !== "string" || !labRoot.length) return null;
  const candidates = {
    daemon: path.join(labRoot, "nexus", "daemon.log"),
    gateway: path.join(labRoot, "lab", "gateway-start.log"),
    lens: path.join(labRoot, "lab", "lens.log"),
  };
  const out = {};
  for (const [name, p] of Object.entries(candidates)) {
    try { out[name] = { path: p, tail: redactSecrets(fsi.readFileSync(p, "utf-8").slice(-16384)) }; }
    catch { out[name] = { path: p, absent: true }; }
  }
  return out;
}
