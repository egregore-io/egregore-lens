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
import { signInWebui } from "./webui-auth.mjs";
import { labHumanCredentials } from "./live-drivers.mjs";
import {
  WebuiDriver,
  assertExactlyOneArticle,
  assertQueueTrace,
  chooseAgentSurface,
  chooseThreadSurface,
  validateSurfaceLinks,
} from "./webui-drivers.mjs";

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

const settle = (ms = 2_000) => new Promise((resolve) => setTimeout(resolve, ms));

async function context(client) {
  const driver = new WebuiDriver(client);
  const links = await driver.waitForSurfaces();
  return { driver, links, agent: chooseAgentSurface(links) };
}

async function openSession(driver, agent) {
  await driver.openHref(agent.sessionHref);
  await driver.waitForPath("/agent/");
  await driver.waitForStatus("clear");
}

async function expectOne(driver, marker, isYou) {
  await driver.waitForArticle(marker, { isYou });
  await settle();
  return assertExactlyOneArticle(await driver.articles(marker), marker, { isYou });
}

const impl = {
  async W1({ client }) {
    // Hydration is proven through the actual accessible routes, not a generic
    // class-name count: a channel plus distinct DM and session links must paint.
    const { links } = await context(client);
    validateSurfaceLinks(links);
  },
  async W2({ client }) {
    // Exact channel route → exact composer → exactly one attributed human row.
    const { driver, links } = await context(client);
    const thread = chooseThreadSurface(links);
    await driver.openHref(thread.href);
    await driver.waitForPath("/c/");
    const marker = mark("w2");
    await driver.send(marker);
    await expectOne(driver, marker, true);
  },
  async W3({ client }) {
    // Agent→human is initiated through the direct-session surface; the actual
    // DM route then proves that committed agent row and a human→agent post.
    const { driver, agent } = await context(client);
    const human = labHumanCredentials(cfg.runId).name;
    const agentMarker = mark("w3-agent");
    const doneMarker = mark("w3-done");
    await openSession(driver, agent);
    await driver.send(
      `Use the Nexus bus DM command exactly once to send the exact text ${agentMarker} ` +
      `to human ${human}. Then reply in this session with exactly ${doneMarker}.`,
    );
    await driver.waitForArticle(doneMarker, { isYou: false });
    await driver.waitForStatus("clear");

    await driver.openHref(agent.dmHref);
    await driver.waitForPath("/dm/");
    await expectOne(driver, agentMarker, false);
    const humanMarker = mark("w3-human");
    await driver.send(humanMarker);
    await expectOne(driver, humanMarker, true);
  },
  async W4({ client }) {
    // The assistant article must grow across at least two distinct paint
    // boundaries. A final-only response cannot satisfy this case.
    const { driver, agent } = await context(client);
    await openSession(driver, agent);
    const marker = mark("w4");
    await driver.send(
      `Begin your reply with exactly ${marker}, then write at least 160 words ` +
      "explaining WebSocket backpressure in short sentences.",
    );
    await driver.waitForArticle(marker, { isYou: true });
    await driver.waitForProgressiveAgentArticle(marker);
    await driver.waitForStatus("clear");
    await settle();
    assertExactlyOneArticle(await driver.articles(marker), marker, { isYou: true });
    assertExactlyOneArticle(await driver.articles(marker), marker, { isYou: false });
  },
  async W5({ client }) {
    // The pushed queue authority must visibly traverse active→pending→clear;
    // there is no timer/network polling fallback in the renderer.
    const { driver, agent } = await context(client);
    await openSession(driver, agent);
    const first = mark("w5-first");
    const second = mark("w5-second");
    await driver.send(
      `Run a shell command that waits eight seconds, then reply with exactly ${first}.`,
    );
    await driver.waitForArticle(first, { isYou: true });
    await driver.waitForStatus("active");
    const trace = ["active"];
    await driver.send(`Reply with exactly ${second}.`);
    await driver.waitForArticle(second, { isYou: true });
    await driver.waitForStatus("pending");
    trace.push("pending");
    await driver.waitForArticle(first, { isYou: false });
    await driver.waitForArticle(second, { isYou: false });
    await driver.waitForStatus("clear");
    trace.push("clear");
    assertQueueTrace(trace);
    await settle();
    for (const marker of [first, second]) {
      assertExactlyOneArticle(await driver.articles(marker), marker, { isYou: true });
      assertExactlyOneArticle(await driver.articles(marker), marker, { isYou: false });
    }
  },
  async W6({ client }) {
    // A fresh marker makes this case independent of W5. Both exact attributed
    // rows must hydrate once after a real page reload.
    const { driver, agent } = await context(client);
    await openSession(driver, agent);
    const marker = mark("w6");
    await driver.send(`Reply with exactly ${marker}.`);
    await driver.waitForArticle(marker, { isYou: true });
    await driver.waitForArticle(marker, { isYou: false });
    await driver.waitForStatus("clear");
    await driver.reload();
    await driver.waitForArticle(marker, { isYou: true });
    await driver.waitForArticle(marker, { isYou: false });
    await settle();
    assertExactlyOneArticle(await driver.articles(marker), marker, { isYou: true });
    assertExactlyOneArticle(await driver.articles(marker), marker, { isYou: false });
  },
  async W7({ client }) {
    // Watch the painted transport loss concurrently with the typed gateway
    // restart, then prove cursor-resume without reload, loss, or duplication.
    const { driver, agent } = await context(client);
    await openSession(driver, agent);
    const baseline = mark("w7-before");
    await driver.send(`Reply with exactly ${baseline}.`);
    await driver.waitForArticle(baseline, { isYou: false });
    await driver.waitForStatus("clear");

    const restart = execLab("lab-process", ["restart", "gateway"]).catch((error) => error);
    await driver.waitForStatus("unavailable", 60_000);
    const result = await restart;
    if (result instanceof Error) throw result;
    await driver.waitForStatus("clear");

    const after = mark("w7-after");
    await driver.send(`Reply with exactly ${after}.`);
    await driver.waitForArticle(after, { isYou: false });
    await driver.waitForStatus("clear");
    await settle();
    for (const marker of [baseline, after]) {
      assertExactlyOneArticle(await driver.articles(marker), marker, { isYou: true });
      assertExactlyOneArticle(await driver.articles(marker), marker, { isYou: false });
    }
  },
  async W8({ client }) {
    // Same visible contract across the daemon boundary. Recovery is not just
    // health: a new session turn must complete and paint exactly once.
    const { driver, agent } = await context(client);
    await openSession(driver, agent);
    const restart = execLab("lab-process", ["restart", "daemon"]).catch((error) => error);
    await driver.waitForStatus("unavailable", 60_000);
    const result = await restart;
    if (result instanceof Error) throw result;
    await driver.waitForStatus("clear");
    const marker = mark("w8");
    await driver.send(`Reply with exactly ${marker}.`);
    await driver.waitForArticle(marker, { isYou: true });
    await driver.waitForArticle(marker, { isYou: false });
    await driver.waitForStatus("clear");
    await settle();
    assertExactlyOneArticle(await driver.articles(marker), marker, { isYou: true });
    assertExactlyOneArticle(await driver.articles(marker), marker, { isYou: false });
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
  // The packed browser profile is intentionally clean, so the Webconsole
  // opens on its visible login form. Authenticate through that human surface
  // with the run-bound principal minted by WS acceptance before W1 begins.
  await signInWebui(client, { runId: cfg.runId });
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
