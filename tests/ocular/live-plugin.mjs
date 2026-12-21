#!/usr/bin/env node
// Live plugin gate (Maintainer m_c657afb7/m_a206ae3f/m_258662e1): ONE documented
// isolated-lab command proving plugins/lens.nexus against the CANDIDATE
// Nexus across every chat surface, with durable human attribution on every
// mutation. Usage (inside the candidate lab ONLY):
//   OCULAR_LAB=1 node tests/ocular/live-plugin.mjs --release
// Fail-closed: refuses to run outside the lab or against host state; unit
// proof never substitutes — every surface drives the real plugin UI via CDP.
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  parseOcularEnv, releaseVerdict,
} from "./helpers.mjs";

export const LIVE_SURFACES = Object.freeze([
  { id: "LP1", surface: "health-auth", title: "Plugin resolves the LAB gateway, health passes, human login mints session" },
  { id: "LP2", surface: "hydration", title: "History + queue hydration paints from the candidate store" },
  { id: "LP3", surface: "thread-create", title: "Create a thread through the visible UI" },
  { id: "LP4", surface: "thread-post", title: "Post to the thread; durable caller is the human principal" },
  { id: "LP5", surface: "thread-reply", title: "Reply in-thread; attribution stays human" },
  { id: "LP6", surface: "thread-agent-reply", title: "Target agent replies live in-thread; agent is author of ITS row only" },
  { id: "LP7", surface: "dm-two-way", title: "Two-way DM: human -> agent and agent -> human, each correctly attributed" },
  { id: "LP8", surface: "session-prompt-stream", title: "Agent-session prompt with progressive streamed reply" },
  { id: "LP9", surface: "queued-send", title: "Queued send drains one-at-a-time with visible queue state" },
  { id: "LP10", surface: "steer", title: "Mid-stream steer lands without lost text" },
  { id: "LP11", surface: "interrupt-cancel", title: "Interrupt/cancel via visible control; clean settle" },
  { id: "LP12", surface: "compact", title: "Compact through the UI; transcript stays coherent" },
  { id: "LP13", surface: "reload-hydration", title: "Renderer reload rehydrates with no loss" },
  { id: "LP14", surface: "gateway-reconnect", title: "Gateway restart: typed degradation then live recovery" },
  { id: "LP15", surface: "daemon-reconnect", title: "Daemon restart: rehydration + WS resume without reload" },
  { id: "LP16", surface: "typed-failures", title: "Typed auth/offline/queue-authority failures render and recover" },
]);

// Pure attribution verdict (Maintainer m_a206ae3f): for every human-originating
// mutation the durable caller must remain the human principal; the selected
// agent may appear ONLY as target (or as author of its own reply rows).
export function attributionVerdict(row, { humanId, agentId }) {
  const caller = row?.callerId ?? row?.authorId;
  if (!caller) return { ok: false, why: "row carries no durable caller/author identity" };
  if (row.origin === "human") {
    if (caller !== humanId) return { ok: false, why: `human-originating row attributed to ${caller}, not ${humanId}` };
    if (caller === agentId) return { ok: false, why: "agent-as-caller on a human mutation" };
    return { ok: true, why: "human caller preserved" };
  }
  if (row.origin === "agent") {
    if (caller !== agentId) return { ok: false, why: `agent reply attributed to ${caller}, not ${agentId}` };
    return { ok: true, why: "agent authors only its own reply" };
  }
  return { ok: false, why: `unknown row origin: ${row.origin}` };
}

// Fail-closed lab binding: the gate may ONLY target the isolated candidate.
// Env keys the lab run legitimately carries. Anything else matching NEXUS_*
// is ambient host identity/control state (client keys, session/agent ids,
// launcher paths) and disqualifies the process as candidate evidence.
const NEXUS_ENV_ALLOW = new Set([
  "NEXUS_LAB_ROOT",
  "NEXUS_HOME",
  "NEXUS_V015_RUN_ID",
  "NEXUS_V015_READINESS_LEDGER_SHA256",
  "NEXUS_V015_CANDIDATE_DIGEST",
]);

function canonicalDescendant(label, value, rootReal, { mustExist = true } = {}) {
  if (!value) {
    throw new Error(`lab binding: ${label} must be set under NEXUS_LAB_ROOT`);
  }
  let real;
  try {
    real = realpathSync(value);
  } catch {
    if (mustExist) {
      throw new Error(
        `lab binding: ${label}=${value} does not exist — containment unprovable`,
      );
    }
    // Not created yet (the runner mkdirs it): canonicalize the nearest
    // existing ancestor and require the remainder to be plain segments.
    const abs = resolve(value);
    const rest = [basename(abs)];
    let ancestor = dirname(abs);
    for (;;) {
      try {
        real = realpathSync(ancestor);
        break;
      } catch {
        rest.unshift(basename(ancestor));
        const up = dirname(ancestor);
        if (up === ancestor) {
          throw new Error(`lab binding: ${label}=${value} is unresolvable`);
        }
        ancestor = up;
      }
    }
    if (rest.some((segment) => segment === ".." || segment === "")) {
      throw new Error(`lab binding: ${label}=${value} escapes via traversal`);
    }
    real = join(real, ...rest);
  }
  if (real !== rootReal && !real.startsWith(rootReal + sep)) {
    throw new Error(
      `lab binding: ${label}=${value} escapes NEXUS_LAB_ROOT (real: ${real})`,
    );
  }
  return real;
}

export function assertLabBinding(env = process.env) {
  if (env.OCULAR_LAB !== "1") {
    throw new Error("live-plugin gate runs ONLY inside the candidate lab (OCULAR_LAB=1)");
  }
  const cfg = parseOcularEnv(env); // enforces NEXUS_LAB_ROOT + run/readiness binding
  // hostStateRefused is DERIVED from these checks, never hard-coded
  // (Maintainer, dm m_316bc6ca + m_b9639d55): every stateful root must be a
  // canonical (symlink-resolved) descendant of NEXUS_LAB_ROOT, the manual
  // Gateway affordance must not be pre-empted by env, and no ambient host
  // Nexus identity/control vars may reach the counted process.
  let rootReal;
  try {
    rootReal = realpathSync(env.NEXUS_LAB_ROOT);
  } catch {
    throw new Error(`lab binding: NEXUS_LAB_ROOT=${env.NEXUS_LAB_ROOT} does not exist`);
  }
  for (const key of ["HOME", "NEXUS_HOME", "LENS_DATA_HOME", "XDG_CONFIG_HOME"]) {
    canonicalDescendant(key, env[key], rootReal);
  }
  canonicalDescendant("evidenceDir", cfg.evidenceDir, rootReal, {
    mustExist: false,
  });
  for (const key of ["LENS_NEXUS_GATEWAY_URL", "LENS_NEXUS_BEARER"]) {
    if (env[key] !== undefined) {
      throw new Error(
        `lab binding: ${key} must be ABSENT — the visible manual Gateway ` +
          "affordance is the only sanctioned selection path",
      );
    }
  }
  // Full inventory recorded (not a hand-picked subset); unknown NEXUS_* fails.
  const nexusEnvKeys = Object.keys(env)
    .filter((key) => key.startsWith("NEXUS_"))
    .sort();
  const ambient = nexusEnvKeys.filter((key) => !NEXUS_ENV_ALLOW.has(key));
  if (ambient.length > 0) {
    throw new Error(
      `lab binding: ambient host Nexus identity/control vars present: ${ambient.join(", ")}`,
    );
  }
  if (/^https?:\/\/(127\.0\.0\.1|localhost)/.test(cfg.gatewayUrl) === false) {
    throw new Error(`gateway must be the lab loopback candidate (got ${cfg.gatewayUrl})`);
  }
  return { ...cfg, hostStateRefused: true, nexusEnvKeys };
}

/** Assemble the raw live-plugin result (root shape, m_d3f2397a): the doc the
 * aggregate's root-mirror ingests verbatim. candidateBound is DERIVED —
 * building a "bound" result from any non-PASS surface refuses, so the raw
 * file can never fabricate a green matrix; a failed run reports its FAIL
 * rows through the gate's own exit path instead. */
export function buildLivePluginResult({
  runId,
  readinessSha256,
  candidateDigest,
  hostStateRefused,
  manualGatewayConfigured,
  command,
  humanId,
  agentId,
  surfaceResults,
  attributionRows,
}) {
  const failing = surfaceResults.filter((row) => row.status !== "PASS");
  if (failing.length > 0) {
    throw new Error(
      `candidateBound requires an all-PASS matrix; non-PASS: ${failing
        .map((row) => row.id)
        .join(", ")}`,
    );
  }
  const observed = surfaceResults.map((row) => [row.id, row.surface]);
  const wanted = LIVE_SURFACES.map((s) => [s.id, s.surface]);
  if (JSON.stringify(observed) !== JSON.stringify(wanted)) {
    throw new Error("surfaceResults must be the exact ordered LP1..LP16 matrix");
  }
  return {
    schemaVersion: 1,
    runId,
    readinessSha256,
    candidateDigest,
    candidateBound: true,
    hostStateRefused: hostStateRefused === true,
    manualGatewayConfigured: manualGatewayConfigured === true,
    command,
    humanId,
    agentId,
    surfaces: surfaceResults.map((row) => ({
      id: row.id,
      surface: row.surface,
      status: row.status,
      ...(row.evidence ? { evidence: row.evidence } : {}),
    })),
    attributionRows,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // CLI branches live INSIDE the main guard: importers (aggregate.mjs) must
  // never have their own --help/--list answered here (Maintainer m_2e7871d7).
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log("Usage: OCULAR_LAB=1 node tests/ocular/live-plugin.mjs [--list|--release]");
    process.exit(0);
  }
  if (args.includes("--list")) {
    for (const s of LIVE_SURFACES) console.log(`${s.id}\t${s.surface}\t${s.title}`);
    process.exit(0);
  }
  let cfg;
  try { cfg = assertLabBinding(); }
  catch (err) { console.error(String(err.message)); process.exit(2); }

  const COMMAND = "OCULAR_LAB=1 node tests/ocular/live-plugin.mjs --release";
  const results = [];
  let manualGatewayConfigured = false;
  let identities = null;
  let driver = null;
  try {
    const {
      attach, openNexusSurface, configureGateway, signIn, discoverIdentities,
      restProvenanceRows, SURFACE_DRIVERS, stableMemberId,
    } = await import("./live-drivers.mjs");
    driver = await attach(cfg);
    // Shared visible preamble — its outcome IS LP1 (health-auth).
    try {
      await openNexusSurface(driver);
      manualGatewayConfigured = await configureGateway(driver);
      // Identity snapshot BEFORE the visible sign-in (Maintainer's integrated
      // review): the whoami/members waits accept ONLY rows the plugin
      // appends after this point — never preserved same-run rows.
      const identityIndex0 = restProvenanceRows().length;
      await signIn(driver, cfg.runId);
      identities = await discoverIdentities(cfg, cfg.runId, identityIndex0);
      results.push({ ...LIVE_SURFACES[0], blocking: true, status: "PASS" });
    } catch (err) {
      results.push({
        ...LIVE_SURFACES[0], blocking: true, status: "FAIL",
        error: `visible gateway/sign-in path failed: ${err.message}`,
      });
    }
    for (const surface of LIVE_SURFACES.slice(1)) {
      if (results[0].status !== "PASS") {
        results.push({
          ...surface, blocking: true, status: "FAIL",
          error: "blocked: LP1 visible gateway/sign-in did not pass",
        });
        continue;
      }
      const drive = SURFACE_DRIVERS[surface.id];
      if (!drive) {
        // An attached lab with a missing driver is FAIL, never a silent SKIP.
        results.push({
          ...surface, blocking: true, status: "FAIL",
          error: "surface driver not implemented — no PASS without real UI exercise",
        });
        continue;
      }
      try {
        const evidence = await drive(driver, { cfg, identities });
        results.push({ ...surface, blocking: true, status: "PASS", ...(evidence ? { evidence } : {}) });
      } catch (err) {
        results.push({ ...surface, blocking: true, status: "FAIL", error: err.message });
      }
    }
  } catch (err) {
    console.error(`live-plugin runner failed before the matrix: ${err.message}`);
    for (const surface of LIVE_SURFACES.slice(results.length)) {
      results.push({ ...surface, blocking: true, status: "FAIL", error: err.message });
    }
  } finally {
    driver?.page?.close?.();
  }

  for (const r of results) {
    console.log(`${r.status.padEnd(7)} ${r.id.padEnd(5)} ${r.title}${r.error ? ` — ${r.error}` : ""}`);
  }
  const allPass = results.every((r) => r.status === "PASS");
  if (allPass) {
    // Raw result rides OUTSIDE the canonical tree (m_d3f2397a); the
    // aggregate ingests it into E2 with the root-mirror checks.
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const { join: joinPath } = await import("node:path");
    const doc = buildLivePluginResult({
      runId: cfg.runId,
      readinessSha256: cfg.readinessSha256,
      candidateDigest: process.env.NEXUS_V015_CANDIDATE_DIGEST,
      hostStateRefused: cfg.hostStateRefused,
      manualGatewayConfigured,
      command: COMMAND,
      // Canonical stable ids (m_ee44da61 gap 1): live human rows carry no
      // agentId — sessionId is the durable principal id.
      humanId: stableMemberId(identities.human),
      agentId: stableMemberId(identities.agent),
      surfaceResults: results.map((r) => ({
        id: r.id, surface: r.surface, status: r.status,
        ...(r.evidence ? { evidence: r.evidence } : {}),
      })),
      attributionRows: driver.attributionRows,
    });
    const labDir = joinPath(process.env.NEXUS_LAB_ROOT, "lab");
    mkdirSync(labDir, { recursive: true });
    writeFileSync(
      joinPath(labDir, "live-plugin-result.json"),
      JSON.stringify(doc, null, 2),
    );
    console.log(`RESULT ${joinPath(labDir, "live-plugin-result.json")}`);
  }
  process.exit(releaseVerdict(results, { release: true }).exitCode);
}
