#!/usr/bin/env node
// Ocular smoke-suite driver (spec v0.1.5). Usage:
//   node tests/ocular/run.mjs [--case O2] [--blocking] [--release] [--list]
// Preconditions (owned by the environment contract, NOT this script):
//   - Lens renderer already running with --remote-debugging-port (OCULAR_CDP_URL)
//   - nexus gateway reachable at OCULAR_GATEWAY_URL
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import {
  parseOcularEnv, filterConsoleMessages, artifactDir, CASES, SELECTORS, sha256Hex,
  labDependencyFor, parseFixtureManifest, resolveFixtureSession, readFixtureManifestText,
  genuineTurnVerdict, labFixtureArgs, fixtureSessionIdFor, releaseVerdict,
  readCredentialAttestationText, parseCredentialAttestation,
  labAgentsManifestPath, parseAgentsManifest,
  sessionsRootFor, snapshotSessionPacts, bindPrimaryPact, hasPactbin2Magic, collectLabLogs,
  assertContainedSessionPact,
} from "./helpers.mjs";
import { buildManifest, writeCanonicalCase, invalidateCanonicalCase } from "./evidence.mjs";
import { connectPage } from "./cdp.mjs";

const USAGE = `Usage: node tests/ocular/run.mjs [--case <id>] [--blocking] [--release] [--list] [--help]
  --case <id>   run a single case (e.g. --case O2)
  --blocking    run only release-blocking cases
  --release     strict gate: ANY non-PASS case (FAIL/REFUSED/SKIP) fails the run
  --fixture-preflight <id>  O13|O14 only: run the lab-fixture hook, resolve the
                manifest, write an identity-bound evidence manifest, print JSON
  --list        print the case catalog and exit
  --help        print this usage and exit (no CDP/hook/artifact work)`;

// CLI validation happens BEFORE any env parsing, CDP, hook, or artifact work
// (lab finding: an unrecognized flag must never fall through into the matrix).
const args = process.argv.slice(2);
{
  const known = new Set(["--case", "--blocking", "--release", "--list", "--help", "--fixture-preflight"]);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--case" || args[i] === "--fixture-preflight") { i++; continue; } // consumes a value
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
const releaseMode = args.includes("--release");

if (args.includes("--list")) {
  for (const c of CASES) console.log(`${c.id}\t${c.blocking ? "BLOCKER" : "hardening"}\t${c.stage}\t${c.title}`);
  process.exit(0);
}

const cfg = parseOcularEnv(process.env);
// OCULAR_LAB=1 is set only inside the container lab, where the typed hooks
// (lab-process / lab-fixture) exist on PATH per Maintainer's lifecycle contract.
const inLab = process.env.OCULAR_LAB === "1";

// Exact hook a refused case needs, keyed off the typed dependency. lab-agent
// hooks (O17/O18 real Codex/Claude) must never render as lab-fixture text.
function hookTextFor(dep) {
  if (dep.cmd === "credential-attestation") {
    return "root-bracketed credential wedge publishing lab/credential-attestation.json (runner never execs the root-only hook)";
  }
  if (dep.args) return dep.args.join(" ");
  if (dep.cmd === "lab-agent") return `lab-agent launch ${dep.kind}`;
  return `lab-fixture install ${dep.kind} --session <fixture-id>`;
}

// Deterministic fixture resolution (no globbing): lab-fixture owns atomic
// creation of fixtures.json; in-lab fixture cases resolve sessions only here.
// Run/readiness binding (Maintainer, m_341fd4a6 + m_5117745c): the manifest must be
// bound to THIS burn — runId from NEXUS_V015_RUN_ID plus the readiness-ledger
// digest (NEXUS_V015_READINESS_LEDGER_SHA256) the packed lab propagates. A
// same-version manifest from a previous burn fails here, before O13/O14
// resolve a session.
function expectedFixtureBinding(env = process.env) {
  const runId = env.NEXUS_V015_RUN_ID;
  const readinessSha256 = env.NEXUS_V015_READINESS_LEDGER_SHA256;
  if (inLab && (typeof runId !== "string" || !runId.length)) {
    throw new Error("NEXUS_V015_RUN_ID must be set inside the lab to bind fixtures.json to this run");
  }
  if (inLab && (typeof readinessSha256 !== "string" || !readinessSha256.length)) {
    throw new Error("NEXUS_V015_READINESS_LEDGER_SHA256 must be set inside the lab to bind fixtures.json to the approved candidate");
  }
  return { runId, readinessSha256 };
}

// O13/O14 execute the approved lab-fixture hook (sanctioned lab *setup*
// action — all Lens-facing navigation/assertions stay CDP human-path) before
// resolving: a fresh packed lab has no fixtures.json until the runner
// installs. The install id is deterministic and run-bound, so a rerun of the
// same burn is idempotent on the producer side.
async function installFixture(kind) {
  const { runId } = expectedFixtureBinding();
  await execLab("lab-fixture", labFixtureArgs(kind, fixtureSessionIdFor(kind, runId)).slice(1));
}

function loadFixtureEntry(kind) {
  const manifest = parseFixtureManifest(
    readFixtureManifestText(process.env.NEXUS_LAB_ROOT),
    expectedFixtureBinding(),
  );
  return resolveFixtureSession(manifest, kind);
}

// Case implementations keyed by id; each gets {client, cfg} and throws on fail.
// Unimplemented cases report as SKIP so the driver can land before all 18 are scripted.
//
// NON-NEGOTIABLE OCULAR RULE (Operator, via Maintainer): every Lens-origin action must be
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
// inside the container lab (Maintainer's lifecycle contract). They control the LAB's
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
  await installFixture(kind);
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
  // Exact identity binding (Maintainer): resolve the seeded agent's name from the
  // lab manifest and assert the roster row carries that exact name — a kind
  // regex could latch onto an unrelated row.
  const agentName = parseAgentsManifest(
    fs.readFileSync(labAgentsManifestPath(), "utf-8"), kind).name;
  await waitUntil(async () => (await visibleText(client)).includes(agentName),
    120_000, `${agentName} appears on roster`);
  const box = await client.evaluate(`(() => {
    const name = ${JSON.stringify(agentName)};
    const rows = [...document.querySelectorAll('li, [role="listitem"], a, [class*="roster"], [class*="row"]')];
    const el = rows.find((r) => (r.textContent || "").includes(name));
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const b = el.getBoundingClientRect();
    return b.width && b.height ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null;
  })()`);
  if (!box) throw new Error(`no roster row named ${agentName}`);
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
    // Primary PACTBIN2 binding (Maintainer m_2dce9627): establish ONE run-bound
    // session through visible UI input; exactly one NEW lab-owned
    // sessions/<id>/pact/session.pact vs the pre-action snapshot binds the
    // source for O1-O12/O15-O18. No latest-file/glob fallback. If the
    // binding is not unique, O1 FAILS and no canonical manifest is emitted.
    if (inLab) {
      const root = sessionsRootFor(process.env.NEXUS_LAB_ROOT);
      const before = snapshotSessionPacts(root);
      await client.clickSelector(SELECTORS.composerInput);
      await client.typeText(`ocular-o1-primary-${Date.now()}`);
      await client.pressEnter();
      let binding = null;
      await waitUntil(() => {
        const after = snapshotSessionPacts(root);
        const created = [...after.keys()].filter((id) => !before.has(id));
        if (created.length > 1) {
          throw new Error(`primary session binding requires exactly one new session.pact (got ${created.length})`);
        }
        if (created.length === 1) { binding = bindPrimaryPact(before, after); return true; }
        return false;
      }, 60_000, "exactly one new lab-owned session.pact for the primary binding");
      const bytes = fs.readFileSync(binding.pactPath);
      if (!hasPactbin2Magic(bytes)) {
        throw new Error(`bound primary pact lacks PACTBIN2 magic: ${binding.pactPath}`);
      }
      primaryPact = binding;
    }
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
    // Kickoff + mechanism folded (Maintainer m_59531f46): the canonical validator
    // rejects pseudocases, so the former O3a WS/no-poll gate rides the same
    // human path here. KNOWN-RED BASELINE: current implementation polls at
    // 250 ms; the mechanism gate stays red until the WS path lands. Do not relax.
    const from = Date.now();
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
      if (v.done) break;
      if (Date.now() > deadline) {
        throw new Error(`turn never genuinely completed (${v.reason}): ${JSON.stringify(snap)}`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    // Mechanism gate, OPTION B (Maintainer m_37224dd4): backend push frames drive
    // the renderer paint. The observe WebSocket lives in the Python backend,
    // so renderer CDP proves (1) ZERO renderer polling/network reads in the
    // window, and (2) backend provenance records (evidence-only JSONL from
    // observe.py) correlated to the same window/paint.
    mechanismWindow(client, from, Date.now());
  },
  async O4({ client }) {
    // Mid-stream steer: kick off a streaming turn with mouse+keyboard, then
    // submit steer text WHILE the stream is live. Nothing may be lost: the
    // steer paints as a user row and the turn settles cleanly.
    // Mechanism gate folded from O4a (Maintainer m_59531f46): steer delivery must
    // be observed on WS with ZERO since-polls — stays red until WS path lands.
    const from = Date.now();
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText("Count slowly from 1 to 15, one number per line.");
    await client.pressEnter();
    await waitUntil(() => client.evaluate(`!!document.querySelector('[class*="stream"]')`),
      60_000, "turn starts streaming");
    const steer = `ocular-o4-steer-${Date.now()}`;
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText(`Stop counting and end your turn now. ${steer}`);
    await client.pressEnter();
    const countSteerUser = () => client.evaluate(`[...document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)})]
      .filter((el) => /turn-user|user-turn/.test(el.className || "")
        && (el.textContent || "").includes(${JSON.stringify(steer)})).length`);
    await waitUntil(async () => (await countSteerUser()) >= 1, 120_000, "steer text paints (not lost)");
    await waitUntil(() => client.evaluate(`!document.querySelector('[class*="stream"]')`),
      180_000, "stream settles after steer");
    if ((await countSteerUser()) !== 1) throw new Error("steer text not exactly-once");
    // Steer mechanism gate, OPTION B (mirrors O3): backend push frames plus
    // renderer paint; zero renderer network reads.
    mechanismWindow(client, from, Date.now());
  },
  async O5({ client }) {
    // Queued send: while a turn streams, a second submit paints an optimistic
    // bubble/queued affordance, then drains one-at-a-time.
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText("Count slowly from 1 to 10, one number per line.");
    await client.pressEnter();
    await waitUntil(() => client.evaluate(`!!document.querySelector('[class*="stream"]')`),
      60_000, "first turn streaming");
    const q = `ocular-o5-q-${Date.now()}`;
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText(q);
    await client.pressEnter();
    await waitUntil(() => client.evaluate(`!!document.querySelector(${JSON.stringify(SELECTORS.queueRow)}) ||
      [...document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)})]
        .some((el) => (el.textContent || "").includes(${JSON.stringify(q)}))`),
    10_000, "second submit paints optimistic bubble/queued affordance");
    const countQUser = () => client.evaluate(`[...document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)})]
      .filter((el) => /turn-user|user-turn/.test(el.className || "")
        && (el.textContent || "").includes(${JSON.stringify(q)})).length`);
    await waitUntil(async () => (await countQUser()) >= 1
      && !(await client.evaluate(`!!document.querySelector(${JSON.stringify(SELECTORS.queueRow)})`)),
    180_000, "queued send drains one-at-a-time");
    if ((await countQUser()) !== 1) throw new Error("queued send not exactly-once");
  },
  async O6({ client }) {
    // Cancel queued: hover the queued row, click its Cancel affordance; the
    // bubble disappears without touching the in-flight turn.
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText("Count slowly from 1 to 10, one number per line.");
    await client.pressEnter();
    await waitUntil(() => client.evaluate(`!!document.querySelector('[class*="stream"]')`),
      60_000, "turn in flight");
    const q = `ocular-o6-q-${Date.now()}`;
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText(q);
    await client.pressEnter();
    await waitUntil(() => client.evaluate(`!!document.querySelector(${JSON.stringify(SELECTORS.queueRow)})`),
      10_000, "queued affordance appears");
    const rowBox = await client.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(SELECTORS.queueRow)});
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const b = el.getBoundingClientRect();
      return b.width && b.height ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null;
    })()`);
    if (!rowBox) throw new Error("queued row not visible");
    // Real mouse: hover reveals the cancel control, then click it.
    await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rowBox.x, y: rowBox.y });
    const cancelBox = await waitUntil(async () => client.evaluate(`(() => {
      const els = [...document.querySelectorAll('button, [role="button"]')]
        .filter((el) => el.offsetWidth > 0 && /cancel|dismiss/i.test((el.textContent || "")
          + " " + (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "")));
      const el = els[0];
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return b.width && b.height ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null;
    })()`), 10_000, "cancel affordance reveals on hover");
    await client.click(cancelBox.x, cancelBox.y);
    await waitUntil(() => client.evaluate(`!document.querySelector(${JSON.stringify(SELECTORS.queueRow)})`),
      10_000, "queued bubble removed");
    // The in-flight turn must finish untouched.
    await waitUntil(() => client.evaluate(`!document.querySelector('[class*="stream"]')`),
      180_000, "in-flight turn completes after cancel");
    const leaked = await client.evaluate(`[...document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)})]
      .filter((el) => /turn-user|user-turn/.test(el.className || "")
        && (el.textContent || "").includes(${JSON.stringify(q)})).length`);
    if (leaked) throw new Error("cancelled queued message was still delivered");
  },
  async O7({ client }) {
    // Back-to-back sends: the composer must return to ready after every turn
    // (acceptActiveTurnEventsRef never wedges; inFlight always clears).
    for (let i = 0; i < 3; i++) {
      const m = `ocular-o7-${i}-${Date.now()}`;
      const turnsBefore = await client.evaluate(`document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)}).length`);
      await client.clickSelector(SELECTORS.composerInput);
      await client.typeText(`Reply with one short word. ${m}`);
      await client.pressEnter();
      await waitUntil(async () => {
        const n = await client.evaluate(`document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)}).length`);
        const idle = await client.evaluate(`!document.querySelector('[class*="stream"]')
          && !document.querySelector(${JSON.stringify(SELECTORS.queueRow)})`);
        return n > turnsBefore && idle;
      }, 120_000, `turn ${i + 1}/3 completes and composer returns ready`);
    }
  },
  async O8({ client }) {
    // Interrupt mid-turn via the visible control, then resume with a fresh
    // send; no duplicate turns.
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText("Count slowly from 1 to 30, one number per line.");
    await client.pressEnter();
    await waitUntil(() => client.evaluate(`!!document.querySelector('[class*="stream"]')`),
      60_000, "turn streaming");
    const btn = await client.evaluate(`(() => {
      const els = [...document.querySelectorAll('button, [role="button"]')]
        .filter((el) => el.offsetWidth > 0 && /interrupt|stop|pause/i.test((el.textContent || "")
          + " " + (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "")));
      const el = els[0];
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const b = el.getBoundingClientRect();
      return b.width && b.height ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null;
    })()`);
    if (!btn) throw new Error("no visible interrupt control mid-turn");
    await client.click(btn.x, btn.y);
    await waitUntil(() => client.evaluate(`!document.querySelector('[class*="stream"]')`),
      30_000, "stream halts after interrupt");
    const m = `ocular-o8-resume-${Date.now()}`;
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText(`Reply with one short word. ${m}`);
    await client.pressEnter();
    const countMUser = () => client.evaluate(`[...document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)})]
      .filter((el) => /turn-user|user-turn/.test(el.className || "")
        && (el.textContent || "").includes(${JSON.stringify(m)})).length`);
    await waitUntil(async () => (await countMUser()) >= 1, 60_000, "resume send paints");
    await waitUntil(() => client.evaluate(`!document.querySelector('[class*="stream"]')`),
      120_000, "resume turn completes");
    if ((await countMUser()) !== 1) throw new Error("resume send duplicated");
  },
  async O9({ client }) {
    // Offline agent: deterministic via the lab-provisioned offline identity
    // (`lab-agent launch offline` seeds a registered-but-never-connected
    // agent). The send queues with a visible Queued state that persists
    // honestly — no phantom delivery. Never depends on whichever agent
    // happens to be offline.
    await execLab("lab-agent", ["launch", "offline"]);
    const agentName = parseAgentsManifest(
      fs.readFileSync(labAgentsManifestPath(), "utf-8"), "offline").name;
    await waitUntil(async () => (await visibleText(client)).includes(agentName),
      120_000, `offline lab identity ${agentName} appears on roster`);
    const row = await client.evaluate(`(() => {
      const name = ${JSON.stringify(agentName)};
      const els = [...document.querySelectorAll('li, [role="listitem"], [class*="roster"] *')]
        .filter((el) => el.offsetWidth > 0 && el.offsetHeight > 0
          && (el.textContent || "").includes(name));
      const el = els[0];
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const b = el.getBoundingClientRect();
      return b.width && b.height ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null;
    })()`);
    if (!row) throw new Error(`offline lab identity ${agentName} not clickable in the roster`);
    await client.click(row.x, row.y);
    const assistantsBefore = await client.evaluate(`[...document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)})]
      .filter((el) => !/turn-user|user-turn/.test(el.className || "")).length`);
    const m = `ocular-o9-${Date.now()}`;
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText(m);
    await client.pressEnter();
    const queuedVisible = () => client.evaluate(`!!document.querySelector(${JSON.stringify(SELECTORS.queueRow)})
      || /queued|pending/i.test([...document.querySelectorAll('[class*="chip"], [class*="status"]')]
        .map((el) => el.textContent || "").join(" "))`);
    await waitUntil(queuedVisible, 15_000, "visible Queued state for offline send");
    await new Promise((r) => setTimeout(r, 8000)); // honesty window
    if (!(await queuedVisible())) throw new Error("Queued state vanished without delivery evidence");
    const assistantsAfter = await client.evaluate(`[...document.querySelectorAll(${JSON.stringify(SELECTORS.chatTurn)})]
      .filter((el) => !/turn-user|user-turn/.test(el.className || "")).length`);
    if (assistantsAfter > assistantsBefore) throw new Error("phantom delivery: assistant row appeared for offline agent");
  },
  async O10({ client }) {
    // Renderer reload (Ctrl+R equivalent): transcript rehydrates from the
    // pact stream with no loss.
    const before = await transcriptRows(client);
    if (!before.length) throw new Error("no transcript rows before reload");
    await client.send("Page.reload", {});
    await waitUntil(async () => (await client.evaluate(`document.readyState`)) === "complete",
      30_000, "reload completes");
    await waitUntil(async () => (await transcriptRows(client)).length >= before.length,
      60_000, "transcript rehydrates after reload");
    const after = await transcriptRows(client);
    if (after[before.length - 1] !== before[before.length - 1]) {
      throw new Error("last pre-reload row missing after rehydration");
    }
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
  async O15({ client, cfg }) {
    // Root-bracketed credential wedge (Maintainer m_7bf41e92): the hook is
    // root-only with a 0600 receipt, so this case NEVER execs it. It
    // consumes the root wrapper's redacted attestation (bound to THIS
    // run/readiness), probes with the attestation's unique marker, and only
    // accepts a rejection painted in or after the marker's own turn — a
    // stale error already on screen (earlier rows) proves nothing.
    const att = parseCredentialAttestation(
      readCredentialAttestationText(process.env.NEXUS_LAB_ROOT, "wedged"),
      { runId: cfg.runId, readinessSha256: cfg.readinessSha256, phase: "wedged" });
    const errRe = /32001|unregistered|not registered|client key|credential/i;
    const marker = att.marker.toLowerCase();
    if ((await visibleText(client)).includes(marker)) {
      throw new Error("attestation marker already visible before the probe — not unique to this bracket");
    }
    await client.clickSelector(SELECTORS.composerInput);
    await client.typeText(att.marker);
    await client.pressEnter();
    await waitUntil(async () => {
      const rows = await transcriptRows(client);
      const i = rows.findIndex((r) => r.toLowerCase().includes(marker));
      // Newly painted + correlated: the typed rejection must land in the
      // marker's own turn or after it; the marker text itself is stripped
      // so a marker containing e.g. "credential" cannot self-satisfy.
      return i >= 0 && rows.slice(i)
        .some((r) => errRe.test(r.toLowerCase().replaceAll(marker, "")));
    }, 30_000, "NEW typed -32001 affordance correlated to the attested marker");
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

// ---- canonical E2/G1 evidence bundle ----
// meta+screenshot alone is not candidate evidence; every case dir also gets
// dom.html, console.json, network.json, ws-frames.json, process.json and a
// manifest.json binding artifacts to sha256 hashes + run/candidate identity.

// Exact-match binding for manifests: inside the lab the env carries the burn
// run's runId + readiness ledger sha (parseOcularEnv enforces both), and every
// manifest must bind to THAT run — not merely to a well-formed identity.
function expectedRunBinding() {
  return cfg.runId && cfg.readinessSha256
    ? { runId: cfg.runId, readinessSha256: cfg.readinessSha256 }
    : undefined;
}

async function collectIdentity() {
  const identity = {
    gitSha: null, lensVersion: null,
    node: process.version, platform: process.platform,
    ocularLab: inLab,
    runId: cfg.runId ?? null,
    readinessSha256: cfg.readinessSha256 ?? null,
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

// pactbin2 evidence (Maintainer m_2dce9627): actual raw.pact bytes, never a JSON
// substitute. O13/O14 read the exact run-bound fixtures.json pactPath; every
// other O-case copies current bytes from the O1-bound primary session pact
// after settle (PACTBIN2 magic required). The source session/path/hash is
// recorded in processLogs. No binding => fail closed, no canonical manifest.
let primaryPact = null;
let lastPactSource = null;
function pactbin2Evidence(caseId) {
  if (caseId === "O13" || caseId === "O14") {
    const kind = caseId === "O13" ? "pactbin2-truncated" : "pactbin2-bitflip";
    const entry = loadFixtureEntry(kind);
    // The candidate-bound manifest alone must not authorize an arbitrary
    // absolute path (Maintainer m_6a1ad52f): the entry must name the exact
    // contained sessions/<safe-id>/pact/session.pact with no-follow
    // ancestry, single-link regular file, and PACTBIN2 magic.
    const contained = assertContainedSessionPact(
      sessionsRootFor(process.env.NEXUS_LAB_ROOT), entry.sessionId, entry.pactPath);
    const bytes = fs.readFileSync(contained);
    if (!hasPactbin2Magic(bytes)) {
      throw new Error(`fixture pact lacks PACTBIN2 magic: ${contained}`);
    }
    lastPactSource = { kind: "fixture", sessionId: entry.sessionId, path: contained, sha256: sha256Hex(bytes) };
    return bytes;
  }
  if (!primaryPact) {
    throw new Error(`pactbin2 source for ${caseId} requires the O1 primary session binding (O1 must pass first)`);
  }
  const bytes = fs.readFileSync(primaryPact.pactPath);
  if (!hasPactbin2Magic(bytes)) {
    throw new Error(`primary pact lost PACTBIN2 magic: ${primaryPact.pactPath}`);
  }
  lastPactSource = { kind: "primary", sessionId: primaryPact.sessionId, path: primaryPact.pactPath, sha256: sha256Hex(bytes) };
  return bytes;
}

// Mechanism evidence (O3/O4, Maintainer m_a5fb8cc1): measured INSIDE the case
// impls — correlated pushed frames after the visible input/steer, zero
// since-polls, post-commit wakes inferred only from pushed turn/ack boundary
// frames. A PASS without a capture is impossible by construction; if it ever
// happens, fail closed rather than synthesize counts.
let lastMechanism = null;

// OPTION B mechanism window (Maintainer m_37224dd4/m_2d92e3c8): the renderer must
// make ZERO network reads in the observation window (no polling of any
// kind), and the backend's evidence-only provenance artifact must show push
// frames received in the same window, with at least one turn/message
// boundary record correlating to the paint the human just watched.
function mechanismWindow(client, from, to) {
  const reads = client.requests.filter((r) => r.wallTs >= from && r.wallTs <= to);
  if (reads.length > 0) {
    throw new Error(`renderer made ${reads.length} network read(s) in the observation window (must be 0 — push only)`);
  }
  if (!inLab) return; // provenance artifact exists only inside the lab
  const p = path.join(process.env.NEXUS_LAB_ROOT, "lab", "observe-provenance.jsonl");
  let lines;
  try { lines = fs.readFileSync(p, "utf-8").trim().split("\n").map((l) => JSON.parse(l)); }
  catch (err) { throw new Error(`backend provenance artifact unreadable (${p}): ${err.message}`); }
  const windowRecords = lines.filter((r) => r.ts >= from && r.ts <= to
    && r.runId === cfg.runId && r.readinessSha256 === cfg.readinessSha256);
  if (!windowRecords.length) {
    throw new Error("no backend push frames recorded in the observation window — push provenance unproven");
  }
  const boundaries = windowRecords.filter((r) =>
    /message|turn|input|queue\.restored|snapshot/i.test(String(r.t ?? "")));
  if (!boundaries.length) {
    throw new Error("no boundary push record correlates to the observed paint — post-commit wake unproven");
  }
  lastMechanism = {
    pushFrames: windowRecords.length,
    postCommitWakes: boundaries.length,
    timerReads: 0, // proven by the zero-reads assertion above
  };
}
function mechanismEvidence(caseId) {
  if (caseId !== "O3" && caseId !== "O4") return undefined;
  if (!lastMechanism) {
    throw new Error(`${caseId} mechanism capture missing despite PASS — refusing to synthesize counts`);
  }
  return lastMechanism;
}

async function runCase(c, client, identity) {
  const consoleStart = client.consoleLog.length;
  const wsStart = client.wsFrames.length;
  const reqStart = client.requests.length;
  const started = Date.now();
  let status = "PASS", error = null;
  // REAL pre-action screenshot (never an alias of the post shot): captured
  // before any lab hook or case input. Canonical PASS output fails closed
  // without it.
  let preShot = null;
  try { preShot = await client.screenshot(); } catch { /* canonical write fails closed */ }
  // Retry safety: a stable cases/<id> dir must never let a retry inherit a
  // prior PASS manifest — invalidate before the attempt runs anything.
  if (inLab && cfg.runId && cfg.readinessSha256) invalidateCanonicalCase(cfg.evidenceDir, c.id);
  lastMechanism = null; // per-attempt: a prior case's capture must never leak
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
  const evidence = await processEvidence(client);

  // Canonical ocular-evidence/2 output: a genuinely-PASSed case inside the
  // lab writes the sole per-case manifest.json + declared artifacts. Any
  // capture failure (missing REAL pre shot, unpinned pactbin2 source,
  // unwired mechanism instrumentation) fails closed into a FAIL with a
  // debug bundle — never a partial canonical dir, never synthesized bytes.
  if (status === "PASS" && inLab && cfg.runId && cfg.readinessSha256) {
    try {
      lastPactSource = null;
      const pactBytes = pactbin2Evidence(c.id); // sets lastPactSource
      const manifest = writeCanonicalCase({
        runRoot: cfg.evidenceDir, caseId: c.id,
        runId: cfg.runId, readinessSha256: cfg.readinessSha256, gatewayUrl: cfg.gatewayUrl,
        mechanism: mechanismEvidence(c.id),
        buffers: {
          preScreenshot: preShot ?? Buffer.alloc(0), // empty => fail closed
          postScreenshot: await client.screenshot(),
          dom: await client.domSnapshot(),
          console: JSON.stringify({ messages: consoleSlice, violations }, null, 2),
          network: JSON.stringify(client.requests.slice(reqStart), null, 2),
          websocket: JSON.stringify(client.wsFrames.slice(wsStart), null, 2),
          processLogs: JSON.stringify({
            capturedAt: evidence.capturedAt, runnerPid: evidence.runnerPid,
            rendererTarget: evidence.rendererTarget,
            logs: collectLabLogs(process.env.NEXUS_LAB_ROOT),
            pactbin2Source: lastPactSource,
          }, null, 2),
          health: JSON.stringify({
            capturedAt: evidence.capturedAt,
            url: new URL("/api/v1/health", cfg.gatewayUrl).toString(),
            status: evidence.gateway?.status, body: evidence.gateway?.body,
          }, null, 2),
          pactbin2: pactBytes,
        },
      });
      return {
        ...c, status, error, evidenceComplete: true,
        dir: path.join(cfg.evidenceDir, "cases", c.id), schema: manifest.schema,
      };
    } catch (err) {
      status = "FAIL";
      error = `canonical evidence write failed: ${String(err?.message ?? err)}`;
    }
  }

  // Non-PASS (and outside-lab dev runs): rich debug bundle. In-lab it lands
  // OUTSIDE the canonical run root so a failed case can never leave stray
  // files where the final run inventory walks.
  const debugRoot = inLab ? `${cfg.evidenceDir}-debug` : cfg.evidenceDir;
  const dir = artifactDir(debugRoot, c.id, new Date());
  fs.mkdirSync(dir, { recursive: true });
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
  writeArtifact("process.json", JSON.stringify(evidence, null, 2));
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
    expected: expectedRunBinding(),
  });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return { ...c, status, error, evidenceComplete: manifest.candidateGrade, dir };
}


// Child-runner fixture preflight (Reviewer's read-only review): prove from a real
// process — not just helper units — that O13/O14 (1) EXECUTE the lab-fixture
// hook before resolving (a fresh packed lab has no fixtures.json), (2) fail
// loudly when the hook fails or the manifest is stale, and (3) write an
// identity-bound evidence manifest for the resolution itself. No CDP work.
const preflightCase = args.includes("--fixture-preflight")
  ? args[args.indexOf("--fixture-preflight") + 1]
  : null;
if (preflightCase != null || args.includes("--fixture-preflight")) {
  if (preflightCase !== "O13" && preflightCase !== "O14") {
    console.error(`--fixture-preflight requires O13 or O14 (got ${preflightCase})\n${USAGE}`);
    process.exit(2);
  }
  if (!inLab) {
    console.error("--fixture-preflight requires OCULAR_LAB=1 (the fixture producer lives inside the container lab)");
    process.exit(2);
  }
  try {
    const kind = preflightCase === "O13" ? "pactbin2-truncated" : "pactbin2-bitflip";
    await installFixture(kind);
    const entry = loadFixtureEntry(kind);
    const dir = path.join(cfg.evidenceDir, preflightCase, `preflight-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const meta = { preflight: true, case: preflightCase, kind, entry };
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2));
    const identity = await collectIdentity();
    const manifest = buildManifest({
      caseId: preflightCase, status: "PASS", identity,
      hashes: { "meta.json": sha256Hex(fs.readFileSync(path.join(dir, "meta.json"))) },
      createdAt: new Date().toISOString(),
      expected: expectedRunBinding(),
    });
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
    console.log(JSON.stringify({
      case: preflightCase, kind,
      fixtureId: fixtureSessionIdFor(kind, cfg.runId),
      sessionId: entry.sessionId, pactPath: entry.pactPath,
      identityBound: manifest.identityBound, dir,
    }, null, 2));
    process.exit(0);
  } catch (err) {
    console.error(`fixture-preflight FAIL: ${err.message}`);
    process.exit(1);
  }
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
// Release gate (Maintainer's audit blocker 4): --release refuses to pass with ANY
// non-PASS case; default keeps the historical blocking-FAIL-only gate.
const verdict = releaseVerdict(results, { release: releaseMode });
if (releaseMode && verdict.offenders.length) {
  console.error(`release gate: ${verdict.offenders.length} non-PASS case(s): ${verdict.offenders.map((o) => `${o.id}=${o.status}`).join(", ")}`);
}
process.exit(verdict.exitCode);
