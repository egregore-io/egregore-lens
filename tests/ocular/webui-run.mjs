#!/usr/bin/env node
// WebUI companion driver (Prism, m_31ca12ba / approved m_a918aef3). Usage:
//   node tests/ocular/webui-run.mjs [--case W2] [--list]
// Drives the gateway-served WebUI in an EXTERNAL browser tab attached via CDP
// (OCULAR_WEBUI_CDP_URL) — never through Lens' renderer. Same ocular rule as
// run.mjs: UI-driven input only, read-only DOM evidence, WS capture is
// evidence not a driver. W-cases are a companion gate; the Lens blocker count
// (run.mjs) stays authoritative.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import {
  parseOcularEnv, filterConsoleMessages, artifactDir, sha256Hex,
  WEBUI_CASES, webuiDependencyFor, collectLabLogs,
  releaseVerdict,
} from "./helpers.mjs";
import { buildManifest, writeCanonicalCase, invalidateCanonicalCase } from "./evidence.mjs";
import { connectPage } from "./cdp.mjs";

const USAGE = `Usage: node tests/ocular/webui-run.mjs [--case <id>] [--release] [--list] [--help]
  --case <id>   run a single WebUI case (e.g. --case W2)
  --release     strict gate: ANY non-PASS case (FAIL/REFUSED/SKIP) fails the run
  --list        print the case catalog and exit
  --help        print this usage and exit (no CDP/hook/artifact work)`;

// CLI validation happens BEFORE any env parsing, CDP, hook, or artifact work
// (lab finding: an unrecognized flag must never fall through into the matrix).
const args = process.argv.slice(2);
{
  const known = new Set(["--case", "--release", "--list", "--help"]);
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
// Packed handoff argv pin: the lab calls `webui-run.mjs --release` — same
// strict ANY-non-PASS gate as run.mjs (releaseVerdict is shared + pure).
const releaseMode = args.includes("--release");

if (args.includes("--list")) {
  for (const c of WEBUI_CASES) console.log(`${c.id}\twebui\t${c.title}`);
  process.exit(0);
}

const cfg = parseOcularEnv(process.env);
const inLab = process.env.OCULAR_LAB === "1";
// The WebUI tab lives in a separate browser; its CDP endpoint is distinct from
// the Lens renderer's. Required for any execution (not for --list/refusal).
const webuiCdpUrl = process.env.OCULAR_WEBUI_CDP_URL || null;

function hookTextFor(dep) {
  return dep.args.join(" ");
}

// Typed lab hooks exist on PATH only inside the container lab; they control
// the LAB's processes — never the host runtime (same contract as run.mjs).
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

// Case implementations keyed by id; each gets {client, cfg} and throws on
// fail. Unimplemented cases report as SKIP outside the lab and FAIL inside it
// (no permanent SKIP — same contract as run.mjs).
// ---- human-path helpers (CDP mouse/keyboard only; evaluate = evidence) ----
const mark = (id) => `ocular-${id.toLowerCase()}-${Date.now()}`;

async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

// Count leaf elements containing the exact marker text (paint-once evidence).
const countText = (client, text) => client.evaluate(`(() => {
  const t = ${JSON.stringify(text)};
  return [...document.querySelectorAll("*")]
    .filter((el) => !el.children.length && (el.textContent || "").includes(t)).length;
})()`);

// Locate a visible list row by text and click it via CDP mouse. The evaluate
// only reads geometry; the action itself is the dispatched click.
async function clickRowMatching(client, reSource, label) {
  const box = await client.evaluate(`(() => {
    const re = new RegExp(${JSON.stringify(reSource)}, "i");
    const rows = [...document.querySelectorAll('li, [role="listitem"], a, [class*="row"], [class*="thread"], [class*="roster"], [class*="session"]')];
    const el = rows.find((r) => re.test(r.textContent || ""));
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const b = el.getBoundingClientRect();
    return b.width && b.height ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null;
  })()`);
  if (!box) throw new Error(`no clickable row matching /${reSource}/i (${label})`);
  await client.click(box.x, box.y);
}

async function composerSend(client, text) {
  const box = await client.evaluate(`(() => {
    const el = document.querySelector('textarea, [contenteditable="true"], input[type="text"]');
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const b = el.getBoundingClientRect();
    return b.width && b.height ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null;
  })()`);
  if (!box) throw new Error("no composer input visible");
  await client.click(box.x, box.y);
  await client.typeText(text);
  await client.pressEnter();
}

const bodyTextLen = (client) => client.evaluate(`(document.body.textContent || "").length`);

const impl = {
  async W1({ client }) {
    // Human path: open WebUI and read the roster. Evidence-only DOM read.
    const ok = await client.evaluate(`(() => ({
      ready: document.readyState,
      rosterRows: document.querySelectorAll('[class*="roster"] li, [data-role="roster-row"]').length,
    }))()`);
    if (ok.ready !== "complete") throw new Error(`readyState=${ok.ready}`);
    if (!ok.rosterRows) throw new Error("no roster rows rendered");
  },
  async W2({ client }) {
    // Click a thread, type a post, press Enter, watch it paint exactly once.
    await clickRowMatching(client, "thread|lens-live-blockers|general", "thread row");
    const m = mark("w2");
    await composerSend(client, m);
    await waitUntil(async () => (await countText(client, m)) >= 1, 30_000, "post paints");
    await new Promise((r) => setTimeout(r, 3000)); // settle window: dupes would land here
    const n = await countText(client, m);
    if (n !== 1) throw new Error(`post painted ${n}x (want exactly once)`);
  },
  async W3({ client }) {
    // Open a DM, send a message, watch the counterpart reply paint live.
    await clickRowMatching(client, "agent|prism|bravo|claude|codex", "roster/DM row");
    const m = mark("w3");
    await composerSend(client, `ping ${m} — reply briefly`);
    await waitUntil(async () => (await countText(client, m)) >= 1, 30_000, "outbound DM paints");
    const before = await bodyTextLen(client);
    await waitUntil(async () => (await bodyTextLen(client)) > before, 120_000, "counterpart reply paints live");
  },
  async W4({ client }) {
    // Open a streaming session view; tokens must arrive without refresh.
    await clickRowMatching(client, "session|stream|running", "session row");
    const a = await bodyTextLen(client);
    await waitUntil(async () => (await bodyTextLen(client)) > a, 120_000, "tokens arrive without refresh");
  },
  async W5({ client }) {
    // Type and Enter while a turn is in flight; watch queued-then-drain.
    const m1 = mark("w5a"), m2 = mark("w5b");
    await composerSend(client, `count slowly from 1 to 5 — ${m1}`);
    await composerSend(client, m2); // immediately, while the first is in flight
    const queued = await client.evaluate(`!!document.querySelector('[class*="queue"], [class*="pending"]')`);
    if (!queued) throw new Error("no queued affordance for second send");
    await waitUntil(async () => (await countText(client, m2)) >= 1, 120_000, "queued send drains");
    for (const m of [m1, m2]) {
      const n = await countText(client, m);
      if (n !== 1) throw new Error(`${m} painted ${n}x (want exactly once)`);
    }
  },
  async W6({ client }) {
    // Reload the tab and confirm the transcript repaints (no loss). Reload is
    // sanctioned human-path navigation (Ctrl+R equivalent).
    const last = await client.evaluate(`(() => {
      const rows = [...document.querySelectorAll('[class*="chat"], [class*="message"], [class*="post"], li')]
        .map((el) => (el.textContent || "").trim()).filter((t) => t.length > 8);
      return rows[rows.length - 1]?.slice(0, 60) ?? null;
    })()`);
    if (!last) throw new Error("no transcript rows visible before reload");
    await client.send("Page.reload", {});
    await waitUntil(async () => (await client.evaluate("document.readyState")) === "complete", 30_000, "reload completes");
    await waitUntil(async () => (await countText(client, last)) >= 1
      || (await client.evaluate(`(document.body.textContent || "").includes(${JSON.stringify(last)})`)),
    30_000, "transcript repaints after reload");
  },
  async W7({ client }) {
    // Keep the tab open across a lab gateway restart; rows continue exactly
    // once — no dup replay, no loss, no reload.
    const rowsBefore = await client.evaluate(`(() => {
      const rows = [...document.querySelectorAll('[class*="chat"], [class*="message"], [class*="post"], li')]
        .map((el) => (el.textContent || "").trim()).filter((t) => t.length > 8);
      return rows;
    })()`);
    if (!rowsBefore.length) throw new Error("no rows visible before gateway restart");
    await execLab("lab-process", ["restart", "gateway"]);
    const m = mark("w7");
    await composerSend(client, m);
    await waitUntil(async () => (await countText(client, m)) >= 1, 120_000, "rows continue after gateway restart");
    await new Promise((r) => setTimeout(r, 3000)); // settle: replay dupes would land here
    const n = await countText(client, m);
    if (n !== 1) throw new Error(`post-restart row painted ${n}x (want exactly once)`);
    const last = rowsBefore[rowsBefore.length - 1].slice(0, 60);
    const lastCount = await countText(client, last);
    if (!lastCount) throw new Error("pre-restart row lost after reconnect");
    if (lastCount > 1) throw new Error("pre-restart row duplicated after reconnect");
  },
  async W8({ client }) {
    // Keep the tab open across a lab daemon restart; the status surface must
    // degrade visibly during the down window, then recover with live updates.
    const unhealthy = () => client.evaluate(`/offline|disconnected|unhealthy|reconnect/i.test(document.body.textContent || "")`);
    // Watch for the down-window concurrently — a restart races past it if we
    // only start looking afterwards.
    const restart = execLab("lab-process", ["restart", "daemon"]).catch((err) => err);
    await waitUntil(unhealthy, 60_000, "status degrades while daemon restarts");
    const restartResult = await restart;
    if (restartResult instanceof Error) throw restartResult;
    await waitUntil(async () => !(await unhealthy()), 120_000, "status recovers after daemon restart");
    const m = mark("w8");
    await composerSend(client, m);
    await waitUntil(async () => (await countText(client, m)) >= 1, 120_000, "live updates resume after recovery");
  },
};

// ---- canonical E2/G1 evidence bundle (mirrors run.mjs; Prism, 2026-07-19) ----
async function collectIdentity() {
  const identity = {
    gitSha: null, lensVersion: null,
    node: process.version, platform: process.platform,
    ocularLab: inLab,
    runId: cfg.runId ?? null,
    readinessSha256: cfg.readinessSha256 ?? null,
    nexusAgentId: process.env.NEXUS_AGENT_ID ?? null,
    nexusSessionId: process.env.NEXUS_SESSION_ID ?? null,
    cdpUrl: webuiCdpUrl, gatewayUrl: cfg.gatewayUrl, webuiUrl: cfg.webuiUrl,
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
  const dep = webuiDependencyFor(c.id);
  const started = Date.now();
  const consoleStart = client.consoleLog.length;
  const wsStart = client.wsFrames.length;
  const reqStart = client.requests.length;
  let status = "PASS", error = null;
  // REAL pre-action screenshot (never an alias of the post shot): captured
  // before the case impl drives any input. Canonical PASS output fails
  // closed without it.
  let preShot = null;
  try { preShot = await client.screenshot(); } catch { /* canonical write fails closed */ }
  // Retry safety: a stable cases/<id> dir must never let a retry inherit a
  // prior PASS manifest — invalidate before the attempt runs anything.
  if (inLab && cfg.runId && cfg.readinessSha256) invalidateCanonicalCase(cfg.evidenceDir, c.id);
  if (dep && !inLab) {
    status = "REFUSED";
    error = `requires container lab hook: ${hookTextFor(dep)} (set OCULAR_LAB=1 inside the lab)`;
  } else if (!impl[c.id]) {
    if (inLab) { status = "FAIL"; error = "case not implemented but lab is attached (no permanent SKIP)"; }
    else { status = "SKIP"; }
  } else {
    try {
      await impl[c.id]({ client, cfg });
    } catch (err) {
      status = "FAIL"; error = String(err?.message ?? err);
    }
    const gateViolations = filterConsoleMessages(client.consoleLog.slice(consoleStart));
    if (status === "PASS" && gateViolations.length) {
      status = "FAIL"; error = `console gate: ${gateViolations.length} violation(s)`;
    }
  }
  const consoleSlice = client.consoleLog.slice(consoleStart);
  const violations = filterConsoleMessages(consoleSlice);
  const evidence = await processEvidence(client);

  // Canonical ocular-evidence/2 output: a genuinely-PASSed case inside the
  // lab writes the sole per-case manifest.json + declared artifacts. Any
  // capture failure (including a missing REAL pre screenshot) fails closed
  // into a FAIL with a debug bundle — never a partial canonical dir.
  if (status === "PASS" && inLab && cfg.runId && cfg.readinessSha256) {
    try {
      const manifest = writeCanonicalCase({
        runRoot: cfg.evidenceDir, caseId: c.id,
        runId: cfg.runId, readinessSha256: cfg.readinessSha256, gatewayUrl: cfg.gatewayUrl,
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
          }, null, 2),
          health: JSON.stringify({
            capturedAt: evidence.capturedAt,
            url: new URL("/api/v1/health", cfg.gatewayUrl).toString(),
            status: evidence.gateway?.status, body: evidence.gateway?.body,
          }, null, 2),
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
  // artifactDir requires the timestamp explicitly; omitting it crashed every
  // W-case at evidence-write time (`when.toISOString` on undefined).
  const dir = artifactDir(debugRoot, c.id, new Date());
  fs.mkdirSync(dir, { recursive: true });
  const hashes = {};
  const writeArtifact = (name, data) => {
    fs.writeFileSync(path.join(dir, name), data);
    hashes[name] = sha256Hex(Buffer.isBuffer(data) ? data : Buffer.from(data));
  };
  try { writeArtifact("screenshot.jpeg", await client.screenshot()); }
  catch { /* tab may be gone; rest of bundle still lands */ }
  try { writeArtifact("dom.html", await client.domSnapshot()); }
  catch { /* ditto */ }
  writeArtifact("console.json", JSON.stringify(
    { messages: consoleSlice, violations }, null, 2));
  writeArtifact("network.json", JSON.stringify(
    client.requests.slice(reqStart), null, 2));
  writeArtifact("ws-frames.json", JSON.stringify(
    client.wsFrames.slice(wsStart), null, 2));
  writeArtifact("process.json", JSON.stringify(evidence, null, 2));
  writeArtifact("meta.json", JSON.stringify({
    case: c.id, surface: "webui", title: c.title, status, error,
    durationMs: Date.now() - started, webuiUrl: cfg.webuiUrl,
    consoleViolationCount: violations.length,
    wsFrameCount: client.wsFrames.length - wsStart,
  }, null, 2));
  const manifest = buildManifest({
    caseId: c.id, status, identity, hashes,
    createdAt: new Date().toISOString(),
    // Exact-match binding: inside the lab, manifests must bind to THE burn
    // run (runId + readiness sha), not merely a well-formed identity.
    expected: cfg.runId && cfg.readinessSha256
      ? { runId: cfg.runId, readinessSha256: cfg.readinessSha256 }
      : undefined,
  });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return { ...c, status, error, evidenceComplete: manifest.candidateGrade, dir };
}

const selected = WEBUI_CASES.filter((c) => (only ? c.id === only : true));
if (!selected.length) { console.error("no cases selected"); process.exit(2); }

// Refusal verdicts never touch CDP (mirrors run.mjs).
const allRefused = !inLab && selected.every((c) => webuiDependencyFor(c.id));
let results = [];
if (allRefused) {
  results = selected.map((c) => {
    const dep = webuiDependencyFor(c.id);
    return { ...c, status: "REFUSED", error: `requires container lab hook: ${hookTextFor(dep)} (set OCULAR_LAB=1 inside the lab)` };
  });
} else {
  if (!webuiCdpUrl) {
    console.error("OCULAR_WEBUI_CDP_URL is required to drive the WebUI tab (distinct from the Lens renderer CDP)");
    process.exit(2);
  }
  const client = await connectPage(webuiCdpUrl);
  // Human path starts at the WebUI root; navigation is part of the drive, not
  // a fixture. Wait for readyState via polling rather than Page lifecycle so
  // we stay on the minimal client surface.
  await client.send("Page.navigate", { url: cfg.webuiUrl });
  for (let i = 0; i < 50; i++) {
    const ready = await client.evaluate("document.readyState");
    if (ready === "complete") break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const identity = await collectIdentity();
  for (const c of selected) results.push(await runCase(c, client, identity));
  client.close();
}

for (const r of results) {
  const ev = r.evidenceComplete === undefined ? "" : (r.evidenceComplete ? "" : " [evidence:partial]");
  console.log(`${r.status.padEnd(7)} ${r.id.padEnd(4)} webui ${r.title}${r.error ? ` — ${r.error}` : ""}${ev}`);
}
// Companion gate: W-failures are reported but exit nonzero so lab CI can gate;
// Lens blocker accounting remains in run.mjs. In --release mode the shared
// strict verdict applies: ANY non-PASS case fails the run.
const verdict = releaseVerdict(results, { release: releaseMode });
if (releaseMode && verdict.offenders.length) {
  console.error(`release gate: ${verdict.offenders.length} non-PASS case(s): ${verdict.offenders.map((o) => `${o.id}=${o.status}`).join(", ")}`);
}
process.exit(releaseMode ? verdict.exitCode : (results.some((r) => r.status === "FAIL") ? 1 : 0));
