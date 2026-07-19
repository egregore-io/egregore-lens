#!/usr/bin/env node
// Ocular smoke-suite driver (spec v0.1.5). Usage:
//   node tests/ocular/run.mjs [--case O2] [--blocking] [--list]
// Preconditions (owned by the environment contract, NOT this script):
//   - Lens renderer already running with --remote-debugging-port (OCULAR_CDP_URL)
//   - nexus gateway reachable at OCULAR_GATEWAY_URL
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import {
  parseOcularEnv, filterConsoleMessages, artifactDir, CASES, SELECTORS, sha256Hex,
  labDependencyFor, parseFixtureManifest, resolveFixtureSession, FIXTURE_MANIFEST_PATH,
  genuineTurnVerdict,
} from "./helpers.mjs";
import { buildManifest } from "./evidence.mjs";
import { connectPage } from "./cdp.mjs";

const USAGE = `Usage: node tests/ocular/run.mjs [--case <id>] [--blocking] [--list] [--help]
  --case <id>   run a single case (e.g. --case O2)
  --blocking    run only release-blocking cases
  --list        print the case catalog and exit
  --help        print this usage and exit (no CDP/hook/artifact work)`;

// CLI validation happens BEFORE any env parsing, CDP, hook, or artifact work
// (lab finding: an unrecognized flag must never fall through into the matrix).
const args = process.argv.slice(2);
{
  const known = new Set(["--case", "--blocking", "--list", "--help"]);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--case") { i++; continue; } // consumes a value
    if (!known.has(args[i])) {
      console.error(`unknown argument: ${args[i]}\n${USAGE}`);
      process.exit(2);
    }
  }
}
if (args.includes("--help")) {
  console.log(USAGE);
  process.exit(0);
}
const only = args.includes("--case") ? args[args.indexOf("--case") + 1] : null;
const blockingOnly = args.includes("--blocking");

if (args.includes("--list")) {
  for (const c of CASES) console.log(`${c.id}\t${c.blocking ? "BLOCKER" : "hardening"}\t${c.stage}\t${c.title}`);
  process.exit(0);
}

const cfg = parseOcularEnv(process.env);
// OCULAR_LAB=1 is set only inside the container lab, where the typed hooks
// (lab-process / lab-fixture) exist on PATH per Paul's lifecycle contract.
const inLab = process.env.OCULAR_LAB === "1";

// Exact hook a refused case needs, keyed off the typed dependency. lab-agent
// hooks (O17/O18 real Codex/Claude) must never render as lab-fixture text.
function hookTextFor(dep) {
  if (dep.args) return dep.args.join(" ");
  if (dep.cmd === "lab-agent") return `lab-agent launch ${dep.kind}`;
  return `lab-fixture install ${dep.kind} --session <fixture-id>`;
}

// Deterministic fixture resolution (no globbing): lab-fixture owns atomic
// creation of fixtures.json; in-lab fixture cases resolve sessions only here.
function loadFixtureEntry(kind) {
  const manifest = parseFixtureManifest(fs.readFileSync(FIXTURE_MANIFEST_PATH, "utf-8"));
  return resolveFixtureSession(manifest, kind);
}

// Case implementations keyed by id; each gets {client, cfg} and throws on fail.
// Unimplemented cases report as SKIP so the driver can land before all 18 are scripted.
//
// NON-NEGOTIABLE OCULAR RULE (Earl, via Paul): every Lens-origin action must be
// driven through the rendered UI with CDP mouse/keyboard/focus/scroll/reload.
// Runtime.evaluate is permitted for READ-ONLY DOM inspection (evidence) only —
// never to call lensElectron/bridge/store/plugin internals. WS + network
// capture in cdp.mjs is evidence, not a driver.
const SINCE_POLL_RE = /\/api\/v1\/.*[?&]since=|developer_events.*since/;

export function countSincePolls(requests, fromWallTs, toWallTs) {
  return requests.filter(
    (r) => r.wallTs >= fromWallTs && r.wallTs <= toWallTs && SINCE_POLL_RE.test(r.url ?? ""),
  ).length;
}

// ---- in-lab plumbing + evidence snapshots (shared by O11-O18) ----
// Typed lab hooks (lab-process / lab-fixture / lab-agent) exist on PATH only
// inside the container lab (Paul's lifecycle contract). They control the LAB's
// processes — never the host runtime — and are the one sanctioned non-UI
// action class; everything Lens-facing stays CDP mouse/keyboard/scroll/reload.
function execLab(cmd, cmdArgs) {
  if (process.env.OCULAR_LAB !== "1") {
    return Promise.reject(new Error(`refusing to run ${cmd} outside the lab`));
  }
  return new Promise((resolve, reject) => {
    execFile(cmd, cmdArgs, { timeout: 180_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${cmdArgs.join(" ")}: ${String(stderr || err.message).slice(0, 400)}`));
      else resolve(String(stdout));
    });
  });
}

async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const transcriptRows = (client) => client.evaluate(`(() =>
  [...document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)})]
    .map((el) => (el.textContent || "").trim()))()`);

const statusBlob = (client) => client.evaluate(`(() =>
  [...document.querySelectorAll('[class*="status"],[class*="chip"],[class*="gateway"],[class*="offline"]')]
    .map((el) => (el.textContent || "").trim()).filter(Boolean).join(" | ").toLowerCase())()`);

const visibleText = (client) => client.evaluate(`(document.body.textContent || "").toLowerCase()`);

const UNHEALTHY_RE = /offline|disconnected|unhealthy|no healthy|unavailable/;

// O13/O14 shared drive: click the fixture session in the rendered list, then
// require the typed affordance (and reject misclassification).
async function fixtureCase(client, kind, expectRe, forbidRe) {
  const entry = loadFixtureEntry(kind);
  const sid = String(entry.sessionId);
  const short = sid.slice(0, 8);
  const box = await client.evaluate(`(() => {
    const sid = ${JSON.stringify(sid)}, short = ${JSON.stringify(short)};
    const rows = [...document.querySelectorAll('li, [role="listitem"], a, [class*="session"], [class*="row"]')];
    const el = rows.find((r) => (r.textContent || "").includes(short)
      || (r.getAttribute && (r.getAttribute("data-session-id") || "").includes(sid)));
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const b = el.getBoundingClientRect();
    return b.width && b.height ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null;
  })()`);
  if (!box) throw new Error(`fixture session ${short}… not visible in session list`);
  await client.click(box.x, box.y);
  await waitUntil(async () => expectRe.test(await visibleText(client)), 30_000,
    `typed affordance ${expectRe} (never a silent blank transcript)`);
  if (forbidRe && forbidRe.test(await visibleText(client))) {
    throw new Error(`misclassified: surface matched ${forbidRe}`);
  }
  const ready = await client.evaluate("document.readyState");
  if (ready !== "complete") throw new Error(`renderer crashed: readyState=${ready}`);
}

// O17/O18 shared drive. Covers roster appearance, DM round-trip both
// directions, progressive stream, queued input, exactly-once visible delivery.
// Restart/reconnect legs are composed via O11/O12 (same lab, same session)
// rather than duplicated here.
async function liveAgentCase(client, kind) {
  await execLab("lab-agent", ["launch", kind]);
  const reSource = kind; // "codex" | "claude"
  await waitUntil(async () => new RegExp(reSource, "i").test(await visibleText(client)),
    120_000, `${kind} appears on roster`);
  const box = await client.evaluate(`(() => {
    const re = new RegExp(${JSON.stringify(reSource)}, "i");
    const rows = [...document.querySelectorAll('li, [role="listitem"], a, [class*="roster"], [class*="row"]')];
    const el = rows.find((r) => re.test(r.textContent || ""));
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const b = el.getBoundingClientRect();
    return b.width && b.height ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null;
  })()`);
  if (!box) throw new Error(`no roster row for ${kind}`);
  await client.click(box.x, box.y);
  const m = `ocular-${kind}-${Date.now()}`;
  const sent = `ping ${m} — reply briefly`;
  await client.clickSelector(SELECTORS.composerInput);
  await client.typeText(sent);
  await client.pressEnter();
  const countSent = () => client.evaluate(`[...document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)})]
    .filter((el) => (el.textContent || "").includes(${JSON.stringify(sent)})).length`);
  await waitUntil(async () => (await countSent()) >= 1, 60_000, "outbound DM paints");
  const turnsAtSend = await client.evaluate(`document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)}).length`);
  // Progressive stream: reply turn appears and completes with content.
  await waitUntil(async () => {
    const st = await client.evaluate(`(() => {
      const turns = [...document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)})];
      const last = turns[turns.length - 1];
      return { n: turns.length, len: (last?.textContent || "").length,
        streaming: !!document.querySelector('[class*="stream"]') };
    })()`);
    return st.n > turnsAtSend && !st.streaming && st.len > 0;
  }, 180_000, `${kind} reply streams to completion`);
  if ((await countSent()) !== 1) throw new Error("outbound message not exactly-once");
  // Queued input while a turn is in flight, then drain exactly-once each.
  const q1 = `${m}-q1`, q2 = `${m}-q2`;
  for (const q of [q1, q2]) {
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText(q);
    await client.pressEnter();
  }
  const countQ = (q) => client.evaluate(`[...document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)})]
    .filter((el) => (el.textContent || "").includes(${JSON.stringify(q)})).length`);
  await waitUntil(async () => (await countQ(q1)) >= 1 && (await countQ(q2)) >= 1,
    180_000, "queued inputs drain");
  for (const q of [q1, q2]) {
    if ((await countQ(q)) !== 1) throw new Error(`queued input ${q} not exactly-once`);
  }
}

const impl = {
  async O1({ client }) {
    const ok = await client.evaluate(`(() => {
      const composer = document.querySelector(${JSON.stringify(SELECTORS.composerInput)});
      return { composer: !!composer, ready: document.readyState };
    })()`);
    if (!ok.composer) throw new Error("composer input not found");
    if (ok.ready !== "complete") throw new Error(`readyState=${ok.ready}`);
  },
  async O2({ client }) {
    // Human path: the status surface the user can see. Evidence-only DOM read;
    // no lensElectron.invoke — the app must already be painting connectivity.
    const status = await client.evaluate(`(() => {
      const texts = [...document.querySelectorAll('[class*="status"],[class*="chip"],[class*="gateway"]')]
        .map((el) => (el.textContent || "").trim()).filter(Boolean);
      return texts.slice(0, 40);
    })()`);
    const blob = status.join(" | ").toLowerCase();
    if (/offline|disconnected|unhealthy|no healthy/.test(blob)) {
      throw new Error(`status surface reports unhealthy gateway: ${blob.slice(0, 300)}`);
    }
    if (!status.length) throw new Error("no visible status surface found");
  },
  async O3({ client }) {
    // Kick off a real turn through the composer with mouse + keyboard.
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText("Count slowly from 1 to 5, one number per line.");
    await client.pressEnter();
    // Genuine-turn gate (lab false-positive fix): a user bubble + error row
    // must never count as PASS. We require an assistant row whose text grew
    // (or observed streaming), and zero visible error chips at settle.
    const deadline = Date.now() + 90_000;
    let firstAssistantLen = -1;
    let sawGrowth = false;
    let sawStreaming = false;
    for (;;) {
      const snap = await client.evaluate(`(() => {
        const turns = [...document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)})];
        const last = turns[turns.length - 1];
        const isUser = (el) => /turn-user|user-turn/.test(el?.className || "");
        const assistantTurns = turns.filter((t) => !isUser(t)).length;
        const streaming = !!document.querySelector('[class*="stream"]');
        const errorChips = [...document.querySelectorAll('[class*="error"]')]
          .filter((e) => e.offsetWidth > 0 && (e.textContent || "").trim()).length;
        return {
          turns: turns.length, streaming, assistantTurns, errorChips,
          lastRole: last ? (isUser(last) ? "user" : "assistant") : "none",
          lastLen: (last?.textContent || "").length,
        };
      })()`);
      if (snap.streaming) sawStreaming = true;
      if (snap.lastRole === "assistant") {
        if (firstAssistantLen < 0) firstAssistantLen = snap.lastLen;
        else if (snap.lastLen > firstAssistantLen) sawGrowth = true;
      }
      const v = genuineTurnVerdict({ ...snap, grew: sawGrowth || sawStreaming });
      if (v.done) return;
      if (Date.now() > deadline) {
        throw new Error(`turn never genuinely completed (${v.reason}): ${JSON.stringify(snap)}`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  },
  async O3a({ client, cfg }) {
    // Mechanism gate: run the O3 human path inside an observation window, then
    // require (a) agent-session WS frames observed, (b) ZERO since-polls.
    // KNOWN-RED BASELINE: current implementation polls at 250 ms; this case
    // must stay red until the WS path lands. Do not relax.
    const from = Date.now();
    await impl.O3({ client, cfg });
    const to = Date.now();
    const frames = client.wsFrames.filter((f) => f.wallTs >= from && f.wallTs <= to);
    if (!frames.length) throw new Error("no WS frames observed during turn window");
    const polls = countSincePolls(client.requests, from, to);
    if (polls > 0) throw new Error(`developerEventsSource.since polled ${polls}x during window (must be 0)`);
  },
  async O11({ client }) {
    // Gateway restart: live subscription resumes without refresh or dup rows.
    const before = await transcriptRows(client);
    const from = Date.now();
    await execLab("lab-process", ["restart", "gateway"]);
    await waitUntil(async () => !UNHEALTHY_RE.test(await statusBlob(client)),
      90_000, "status healthy after gateway restart");
    // WS evidence: resubscribe frames after the restart; zero since-polls.
    await waitUntil(() => client.wsFrames.some((f) => f.wallTs > from),
      60_000, "WS frames resume after gateway restart");
    const polls = countSincePolls(client.requests, from, Date.now());
    if (polls > 0) throw new Error(`since-polled ${polls}x during reconnect window (must be 0)`);
    const after = await transcriptRows(client);
    if (after.length < before.length) {
      throw new Error(`rows lost across restart: ${before.length} -> ${after.length}`);
    }
    for (let i = 0; i < before.length; i++) {
      if (after[i] !== before[i]) throw new Error(`row ${i} changed across restart (duplicate/reorder)`);
    }
  },
  async O12({ client }) {
    // Daemon restart + PACTBIN2 rehydration: transcript repaints from the
    // pact store and WS reconnects — all without reload (we never navigate).
    const before = await transcriptRows(client);
    if (!before.length) throw new Error("need a mounted transcript before daemon restart");
    const from = Date.now();
    await execLab("lab-process", ["restart", "daemon"]);
    await waitUntil(async () => {
      const rows = await transcriptRows(client);
      return rows.length >= before.length && rows[before.length - 1] === before[before.length - 1];
    }, 120_000, "transcript rehydrates from pact store");
    await waitUntil(() => client.wsFrames.some((f) => f.wallTs > from),
      60_000, "WS subscriptions reconnect");
  },
  async O13({ client }) {
    await fixtureCase(client, "pactbin2-truncated", /truncat/, null);
  },
  async O14({ client }) {
    await fixtureCase(client, "pactbin2-bitflip", /corrupt/, /pre-?v0\.1/);
  },
  async O15({ client }) {
    // Precondition (environment-owned): caller credential wedged/unregistered.
    // Drive a send through the UI and require a typed error affordance —
    // -32001/unregistered rendered where the user can see it, never silence.
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText("ocular O15 credential probe");
    await client.pressEnter();
    await waitUntil(async () => /32001|unregistered|not registered|client key|credential/
      .test(await visibleText(client)), 30_000, "typed -32001 affordance (never silence)");
  },
  async O16({ client }) {
    // Discrete stop/start: the down window is where the offline affordance
    // must be observed before recovery — restart would race past it.
    await execLab("lab-process", ["stop", "daemon"]);
    await waitUntil(async () => UNHEALTHY_RE.test(await statusBlob(client)),
      60_000, "offline affordance while daemon down");
    const from = Date.now();
    await execLab("lab-process", ["start", "daemon"]);
    await waitUntil(async () => !UNHEALTHY_RE.test(await statusBlob(client)),
      90_000, "offline affordance clears after daemon start");
    await waitUntil(() => client.wsFrames.some((f) => f.wallTs > from),
      60_000, "live updates resume (WS) without reload");
  },
  async O17({ client }) { await liveAgentCase(client, "codex"); },
  async O18({ client }) { await liveAgentCase(client, "claude"); },
};

// ---- canonical E2/G1 evidence bundle (Paul, 2026-07-19) ----
// meta+screenshot alone is not candidate evidence; every case dir also gets
// dom.html, console.json, network.json, ws-frames.json, process.json and a
// manifest.json binding artifacts to sha256 hashes + run/candidate identity.
async function collectIdentity() {
  const identity = {
    gitSha: null, lensVersion: null,
    node: process.version, platform: process.platform,
    ocularLab: inLab,
    nexusAgentId: process.env.NEXUS_AGENT_ID ?? null,
    nexusSessionId: process.env.NEXUS_SESSION_ID ?? null,
    cdpUrl: cfg.cdpUrl, gatewayUrl: cfg.gatewayUrl,
  };
  try {
    identity.gitSha = await new Promise((resolve, reject) =>
      execFile("git", ["rev-parse", "HEAD"],
        { cwd: new URL("../..", import.meta.url).pathname, timeout: 10_000 },
        (e, out) => (e ? reject(e) : resolve(out.trim()))));
  } catch { /* lab checkouts may lack .git; recorded as null, never fatal */ }
  try {
    identity.lensVersion = JSON.parse(
      fs.readFileSync(new URL("../../package.json", import.meta.url), "utf-8"),
    ).version ?? null;
  } catch { /* recorded as null */ }
  return identity;
}

async function processEvidence(client) {
  const out = {
    capturedAt: new Date().toISOString(),
    runnerPid: process.pid,
    rendererTarget: client?.page
      ? { id: client.page.id, title: client.page.title, url: client.page.url }
      : null,
    gateway: null,
  };
  try {
    const res = await fetch(new URL("/api/v1/health", cfg.gatewayUrl),
      { signal: AbortSignal.timeout(5_000) });
    out.gateway = {
      url: cfg.gatewayUrl, status: res.status,
      body: (await res.text()).slice(0, 4096),
    };
  } catch (e) {
    out.gateway = { url: cfg.gatewayUrl, error: String(e?.cause?.code ?? e?.message ?? e) };
  }
  return out;
}

async function runCase(c, client, identity) {
  const dir = artifactDir(cfg.evidenceDir, c.id, new Date());
  fs.mkdirSync(dir, { recursive: true });
  const consoleStart = client.consoleLog.length;
  const wsStart = client.wsFrames.length;
  const reqStart = client.requests.length;
  const started = Date.now();
  let status = "PASS", error = null;
  const labDep = labDependencyFor(c.id);
  try {
    if (labDep && !inLab) {
      // Lab contract: no permanent SKIP. Outside the container lab these
      // cases REFUSE with the exact hook they need; inside (OCULAR_LAB=1)
      // they must run, and an unimplemented lab case is a FAIL, not a SKIP.
      status = "REFUSED";
      error = `requires container lab hook: ${hookTextFor(labDep)} (set OCULAR_LAB=1 inside the lab)`;
    } else if (!impl[c.id]) {
      if (inLab) { status = "FAIL"; error = "case not implemented but lab is attached (no permanent SKIP)"; }
      else { status = "SKIP"; }
    } else await impl[c.id]({ client, cfg });
  } catch (e) {
    status = "FAIL"; error = String(e?.message ?? e);
  }
  const consoleSlice = client.consoleLog.slice(consoleStart);
  const violations = filterConsoleMessages(consoleSlice);
  if (status === "PASS" && violations.length) {
    status = "FAIL"; error = `console gate: ${violations.length} violation(s)`;
  }
  // Full E2/G1 bundle. Each artifact is hashed as written; failures to
  // capture (renderer gone) leave the artifact absent and the manifest
  // reports candidateGrade:false rather than pretending completeness.
  const hashes = {};
  const writeArtifact = (name, data) => {
    fs.writeFileSync(path.join(dir, name), data);
    hashes[name] = sha256Hex(Buffer.isBuffer(data) ? data : Buffer.from(data));
  };
  try { writeArtifact("screenshot.jpeg", await client.screenshot()); }
  catch { /* renderer may be gone; rest of bundle still lands */ }
  try { writeArtifact("dom.html", await client.domSnapshot()); }
  catch { /* ditto */ }
  writeArtifact("console.json", JSON.stringify(
    { messages: consoleSlice, violations }, null, 2));
  writeArtifact("network.json", JSON.stringify(
    client.requests.slice(reqStart), null, 2));
  // Always written — an empty array is explicit "no WS traffic in window",
  // distinct from "not captured".
  writeArtifact("ws-frames.json", JSON.stringify(
    client.wsFrames.slice(wsStart), null, 2));
  writeArtifact("process.json", JSON.stringify(
    await processEvidence(client), null, 2));
  writeArtifact("meta.json", JSON.stringify({
    case: c.id, title: c.title, blocking: c.blocking, status, error,
    durationMs: Date.now() - started, gatewayUrl: cfg.gatewayUrl,
    consoleViolationCount: violations.length,
    wsFrameCount: client.wsFrames.length - wsStart,
    sincePollCount: countSincePolls(client.requests, started, Date.now()),
  }, null, 2));
  const manifest = buildManifest({
    caseId: c.id, status, identity, hashes,
    createdAt: new Date().toISOString(),
  });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return { ...c, status, error, evidenceComplete: manifest.candidateGrade, dir };
}

const selected = CASES
  .filter((c) => (only ? c.id === only : true))
  .filter((c) => (blockingOnly ? c.blocking : true));
if (!selected.length) { console.error("no cases selected"); process.exit(2); }

// If every selected case would be refused outside the lab, report without
// requiring a live renderer (the refuse verdict never touches CDP).
const allRefused = !inLab && selected.every((c) => labDependencyFor(c.id));
let results = [];
if (allRefused) {
  results = selected.map((c) => {
    const dep = labDependencyFor(c.id);
    return { ...c, status: "REFUSED", error: `requires container lab hook: ${hookTextFor(dep)} (set OCULAR_LAB=1 inside the lab)` };
  });
} else {
  let client;
  try {
    client = await connectPage(cfg.cdpUrl);
  } catch (e) {
    console.error(`no Lens renderer reachable at OCULAR_CDP_URL (${cfg.cdpUrl}): ${e?.cause?.code ?? e.message}`);
    console.error("start Lens with --remote-debugging-port, or run inside the container lab (OCULAR_LAB=1)");
    process.exit(2);
  }
  const identity = await collectIdentity();
  for (const c of selected) results.push(await runCase(c, client, identity));
  client.close();
}

for (const r of results) {
  const ev = r.evidenceComplete === undefined ? "" : (r.evidenceComplete ? "" : " [evidence:partial]");
  console.log(`${r.status.padEnd(7)} ${r.id.padEnd(4)} ${r.blocking ? "BLOCKER" : "        "} ${r.title}${r.error ? ` — ${r.error}` : ""}${ev}`);
}
const failedBlockers = results.filter((r) => r.status === "FAIL" && r.blocking);
process.exit(failedBlockers.length ? 1 : 0);
