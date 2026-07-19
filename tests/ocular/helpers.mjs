// Pure-logic helpers for the ocular smoke suite (PACTBIN1/2 + WS hardening,
// spec v0.1.5). The CDP runner (run.mjs) attaches to an EXTERNAL renderer via
// --remote-debugging-port; nothing here launches Electron.
import { createHash } from "node:crypto";
import path from "node:path";

const DEFAULT_CDP_URL = "http://127.0.0.1:9222";
const DEFAULT_GATEWAY_URL = "http://localhost:4100";
// WebUI is served by the gateway process; the companion runner drives it in a
// separate CDP-attached browser tab, never through Lens' renderer.
const DEFAULT_WEBUI_URL = "http://localhost:4100";

export function parseOcularEnv(env = process.env) {
  // Lab contract (Paul): in-container runner uses LENS_CDP_URL=http://127.0.0.1:9222;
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
  // Evidence scoping (Paul's lab contract): inside the container lab
  // (OCULAR_LAB=1) evidence MUST be run-scoped under NEXUS_LAB_ROOT so the
  // runner never writes artifacts into the worktree. Outside the lab the
  // historical default/override behaviour is unchanged.
  let evidenceDir;
  if (env.OCULAR_LAB === "1") {
    const labRoot = env.NEXUS_LAB_ROOT;
    if (!labRoot) {
      throw new Error(
        "OCULAR_LAB=1 requires NEXUS_LAB_ROOT so evidence is run-scoped (refusing worktree fallback)",
      );
    }
    evidenceDir = env.OCULAR_EVIDENCE_DIR || path.join(labRoot, "evidence");
    const rel = path.relative(labRoot, evidenceDir);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(
        `OCULAR_EVIDENCE_DIR (${evidenceDir}) must live under NEXUS_LAB_ROOT (${labRoot})`,
      );
    }
  } else {
    evidenceDir = env.OCULAR_EVIDENCE_DIR || path.join(process.cwd(), "tests/ocular/evidence");
  }
  return { cdpUrl, gatewayUrl, webuiUrl, evidenceDir };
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
// Case catalog: 16 ocular cases (+O3a/O4a); 11 are release blockers
// (O1-O5, O3a, O4a, O7, O11-O13).
// Stages gate ordering: boot -> composer -> queue -> recovery -> pactbin.
// ---------------------------------------------------------------------------
export const CASES = [
  { id: "O1", stage: "boot", blocking: true, title: "Renderer boots; workbench shell + composer visible; console gate clean",
    humanPath: "Look at the launched window: shell chrome, transcript, and composer are on screen" },
  { id: "O2", stage: "boot", blocking: true, title: "Gateway health: status surface shows connected gateway",
    humanPath: "Read the rendered status/agent chips in the workbench chrome that report gateway connectivity" },
  { id: "O3", stage: "composer", blocking: true, title: "Kickoff prompt: send drains queue and streams a turn to completion",
    humanPath: "Click the composer textarea, type the prompt with the keyboard, press Enter, watch the turn stream" },
  { id: "O3a", stage: "composer", blocking: true, wsEvidence: true, title: "Kickoff mechanism: agent-session WS frames drive the paint; zero developerEventsSource.since polls in window",
    humanPath: "Same keystrokes as O3; evidence is timestamp-aligned WS frame capture vs paint times" },
  { id: "O4", stage: "composer", blocking: true, title: "Mid-stream steer: submit while streaming lands after current turn (no lost text)",
    humanPath: "While a turn streams, click the textarea, type the steer text, press Enter" },
  { id: "O4a", stage: "composer", blocking: true, wsEvidence: true, title: "Steer mechanism: steer delivery observed on WS, not via since-polling",
    humanPath: "Same keystrokes as O4; evidence is WS frame capture plus zero since-poll assertion" },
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
  // Case mapping per Paul's corrected lab contract (2026-07, m_d8cfcf33):
  // O11=Gateway restart/reconnect, O12=daemon restart + PACTBIN2 transcript
  // rehydration (NOT gateway), O13=truncated, O14=bitflip, O15=invalid caller
  // credential, O16=session-load-failure surface. PACTBIN1 full-open compat is
  // covered by the pactree-fs suites and is no longer an ocular case.
  { id: "O11", stage: "recovery", blocking: true, wsEvidence: true, title: "Gateway restart/reconnect: live subscription resumes without refresh or duplicate rows",
    humanPath: "Keep the window open across an externally induced gateway restart; watch rows continue exactly once" },
  // Paul (m_a918aef3): wsEvidence required — daemon restart must prove the
  // agent-session/event subscriptions reconnect, not pass via REST-only hydration.
  { id: "O12", stage: "recovery", blocking: true, wsEvidence: true, title: "Daemon restart + PACTBIN2 rehydration: transcript repaints from the pact store and WS subscriptions reconnect, without reload",
    humanPath: "Keep the window open across an externally induced daemon stop/start; watch status degrade, recover, the transcript rehydrate from PACTBIN2, and live rows resume over the reconnected subscription" },
  // Paul (m_a918aef3): session-load/damage error surfaces live HERE, not O16 —
  // a broken pact behind a session click must render the typed affordance,
  // never a silent blank transcript.
  { id: "O13", stage: "pactbin", blocking: true, fixture: "pactbin2-truncated", title: "Truncated PACTBIN2 fixture: session load surfaces the typed truncated-envelope affordance (no crash, no silent blank transcript)",
    humanPath: "Click the truncated-fixture session in the list; expect the typed truncated-envelope error surface where the transcript would be" },
  { id: "O14", stage: "pactbin", blocking: false, fixture: "pactbin2-bitflip", title: "Bit-flipped PACTBIN2 fixture: session load reports Corrupt, never misclassifies as pre-v0.1, never a silent blank transcript",
    humanPath: "Click the bit-flipped-fixture session in the list; expect Corrupt diagnostics where the transcript would be" },
  { id: "O15", stage: "recovery", blocking: false, title: "Invalid caller credential: unregistered/truncated client key rejected with a typed error affordance (-32001), never a silent failure",
    humanPath: "With a wedged/unregistered credential, act in the UI and watch the rendered error affordance instead of silence" },
  // Paul (m_a918aef3): numbering contract is stable — O16 is daemon down →
  // offline affordance → daemon up recovery, without a Lens reload.
  { id: "O16", stage: "recovery", blocking: false, title: "Daemon down surfaces offline affordance; daemon up recovers live updates without Lens reload",
    humanPath: "Stop the daemon and watch the offline affordance appear; start it again and watch live updates resume without reloading the window" },
  // Real live-agent cases (Earl acceptance, 2026-07): release oculars must
  // exercise one real Codex and one real Claude session in the isolated lab.
  // Synthetic fixtures/responders do not count as release evidence.
  { id: "O17", stage: "live-agent", blocking: true, liveAgent: "codex", title: "Real Codex session: roster appearance, DM/thread posts both directions, progressive stream, queued input/steer, restart/reconnect, exactly-once visible delivery",
    humanPath: "Launch a real Codex agent in the lab; watch it join the roster, exchange DM/thread posts by typing in the composer, stream progressively, honor queued/steer input, and survive restart with exactly-once rows" },
  { id: "O18", stage: "live-agent", blocking: true, liveAgent: "claude", title: "Real Claude session: roster appearance, DM/thread posts both directions, progressive stream, queued input/steer, restart/reconnect, exactly-once visible delivery",
    humanPath: "Launch a real Claude agent in the lab; same human path as O17 driven entirely through visible UI input/output" },
];

// ---------------------------------------------------------------------------
// WebUI companion gate (Paul, 2026-07 m_31ca12ba): compact direct-browser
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

const CASE_IDS = new Set(CASES.map((c) => c.id));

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
// Lab lifecycle contract (Paul, 2026-07). Container-only typed hooks exposed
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
// Mapping corrected per Paul (m_d8cfcf33): O11→gateway restart, O12→daemon
// restart (+PACTBIN2 rehydration); O16 needs only a broken-pact fixture click.
export function labDependencyFor(caseId) {
  switch (caseId) {
    case "O11": return { cmd: "lab-process", args: labProcessArgs("restart", "gateway") };
    case "O12": return { cmd: "lab-process", args: labProcessArgs("restart", "daemon") };
    case "O13": return { cmd: "lab-fixture", kind: "pactbin2-truncated" };
    case "O14": return { cmd: "lab-fixture", kind: "pactbin2-bitflip" };
    // O16 needs discrete stop/start (not restart): the down window is where
    // the offline affordance must be observed before recovery.
    case "O16": return { cmd: "lab-process", args: labProcessArgs("stop", "daemon") };
    case "O17": return { cmd: "lab-agent", kind: "codex" };
    case "O18": return { cmd: "lab-agent", kind: "claude" };
    default: return null;
  }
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
// Deterministic fixture manifest (Paul, m_d8cfcf33): lab-fixture owns atomic
// creation of /tmp/nexus-lens-home/lab/fixtures.json. No globbing — the
// runner resolves seeded sessions only through this file.
// Schema: {"version":1,"sessions":{"pactbin2-truncated":{"sessionId","title","pactPath"}, ...}}
// ---------------------------------------------------------------------------
export const FIXTURE_MANIFEST_PATH = "/tmp/nexus-lens-home/lab/fixtures.json";
export const FIXTURE_MANIFEST_VERSION = 1;

export function parseFixtureManifest(text) {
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
  return doc;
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
