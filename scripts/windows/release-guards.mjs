import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SHA40_RE = /^[0-9a-f]{40}$/i;
const SHA64_RE = /^[0-9a-f]{64}$/i;
const NEXUS_VER_RE = /^nexus\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:\s+\(([^\s)]+)\))?$/i;

export function normalizeWinPath(p) {
  if (typeof p !== "string" || !p.trim()) return "";
  return p.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

export function parseNexusVersion(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  const m = NEXUS_VER_RE.exec(trimmed);
  return m ? m[1] : null;
}

export function parseNexusVersionCommit(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  const m = NEXUS_VER_RE.exec(trimmed);
  return m && m[2] ? m[2].trim() : null;
}

export function expectedRuntimeVersion({ expectedVersion, nexusVersion, sourceCommit }) {
  if (typeof nexusVersion !== "string" || parseNexusVersion(`nexus ${nexusVersion}`) !== nexusVersion ||
      nexusVersion !== expectedVersion || typeof sourceCommit !== "string" || !SHA40_RE.test(sourceCommit)) {
    throw new Error("Installed Nexus bundle does not identify the expected runtime");
  }
  return `${nexusVersion}-${sourceCommit.slice(0, 12)}`;
}

export function assertExactNexusVersion(reportedText, expectedVersion) {
  if (typeof expectedVersion !== "string" || !expectedVersion.trim()) {
    throw new Error("Expected Nexus version must be non-empty");
  }
  const parsed = parseNexusVersion(reportedText);
  if (!parsed) {
    throw new Error(`Could not parse Nexus version from output: '${String(reportedText).trim()}'`);
  }
  if (parsed !== expectedVersion.trim()) {
    throw new Error(`Nexus version mismatch: expected '${expectedVersion.trim()}', got '${parsed}'`);
  }
  return parsed;
}

export function validateBuildStamps({
  binSumsText,
  actualNexusHash,
  actualTrayHash,
  builtVersionFile,
  builtCommitFile,
  reportedVersionText,
  expectedVersion,
  expectedCommit,
}) {
  if (typeof expectedCommit !== "string" || !SHA40_RE.test(expectedCommit.trim())) {
    throw new Error(`expectedCommit must be a full 40-char hex SHA: '${expectedCommit}'`);
  }
  const normExpectedCommit = expectedCommit.trim().toLowerCase();

  if (typeof builtCommitFile !== "string" || !builtCommitFile.trim()) {
    throw new Error("Missing or empty BinDir/SOURCE-COMMIT stamp");
  }
  const actualCommit = builtCommitFile.trim().toLowerCase();
  if (!SHA40_RE.test(actualCommit)) {
    throw new Error(`BinDir/SOURCE-COMMIT is not a full 40-char hex SHA: '${builtCommitFile.trim()}'`);
  }
  if (actualCommit !== normExpectedCommit) {
    throw new Error(`SOURCE-COMMIT mismatch: expected '${normExpectedCommit}', got '${actualCommit}'`);
  }

  if (typeof builtVersionFile !== "string" || !builtVersionFile.trim()) {
    throw new Error("Missing or empty BinDir/NEXUS-VERSION stamp");
  }
  if (builtVersionFile.trim() !== String(expectedVersion ?? "").trim()) {
    throw new Error(`NEXUS-VERSION mismatch: expected '${expectedVersion}', got '${builtVersionFile.trim()}'`);
  }
  assertExactNexusVersion(reportedVersionText, expectedVersion);
  const reportedCommit = parseNexusVersionCommit(reportedVersionText);
  if (reportedCommit !== null && reportedCommit.toLowerCase() !== normExpectedCommit) {
    throw new Error(
      `Nexus binary --version commit mismatch: expected '${normExpectedCommit}', got '${reportedCommit}'`,
    );
  }

  const hashes = new Map();
  for (const raw of String(binSumsText ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^([0-9a-fA-F]{64})\s+(.+)$/.exec(line);
    if (!m) throw new Error(`Malformed SHA256SUMS line: '${line}'`);
    hashes.set(m[2].trim(), m[1].toLowerCase());
  }
  for (const [key, actual] of [
    ["bin/nexus.exe", actualNexusHash],
    ["bin/nexus-tray.exe", actualTrayHash],
  ]) {
    if (!hashes.has(key)) {
      throw new Error(`Build SHA256SUMS missing entry for '${key}'`);
    }
    if (typeof actual !== "string" || !SHA64_RE.test(actual.trim())) {
      throw new Error(`Invalid actual SHA-256 for '${key}': '${actual}'`);
    }
    if (hashes.get(key) !== actual.trim().toLowerCase()) {
      throw new Error(`Hash mismatch for '${key}': expected '${hashes.get(key)}', got '${actual.trim().toLowerCase()}'`);
    }
  }
  return { version: builtVersionFile.trim(), commit: actualCommit };
}

export function parseNexusHomeArg(argLine) {
  if (typeof argLine !== "string" || !argLine.trim()) return null;
  const eqMatch = /(?:^|\s)--nexus-home=(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(argLine);
  if (eqMatch) return (eqMatch[1] ?? eqMatch[2] ?? eqMatch[3]).trim();
  const spMatch = /(?:^|\s)--nexus-home\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(argLine);
  if (spMatch) return (spMatch[1] ?? spMatch[2] ?? spMatch[3]).trim();
  return null;
}

export function validateTaskOwnership({
  userId,
  expectedUser,
  expectedSid,
  logonType,
  runLevel,
  hidden,
  disallowBatteries,
  stopBatteries,
  execLimit,
  command,
  expectedLauncher,
  args,
  expectedHome,
}) {
  if (!expectedLauncher || !expectedLauncher.trim()) {
    throw new Error("Expected launcher path must be non-empty");
  }
  if (!expectedHome || !expectedHome.trim()) {
    throw new Error("Expected NEXUS_HOME path must be non-empty");
  }
  if (userId !== expectedUser && (!expectedSid || userId !== expectedSid)) {
    throw new Error(`Task UserId mismatch: expected '${expectedUser}' or '${expectedSid}', got '${userId}'`);
  }
  if (logonType !== "InteractiveToken") throw new Error(`Task LogonType must be InteractiveToken (got '${logonType}')`);
  if (runLevel !== "LeastPrivilege") throw new Error(`Task RunLevel must be LeastPrivilege (got '${runLevel}')`);
  if (hidden !== "true") throw new Error(`Task Hidden must be true (got '${hidden}')`);
  if (disallowBatteries !== "false") throw new Error(`Task DisallowStartIfOnBatteries must be false (got '${disallowBatteries}')`);
  if (stopBatteries !== "false") throw new Error(`Task StopIfGoingOnBatteries must be false (got '${stopBatteries}')`);
  if (execLimit !== "PT0S") throw new Error(`Task ExecutionTimeLimit must be PT0S (got '${execLimit}')`);

  if (normalizeWinPath(command) !== normalizeWinPath(expectedLauncher)) {
    throw new Error(`Task Command mismatch: expected '${expectedLauncher}', got '${command}'`);
  }
  const parsedHome = parseNexusHomeArg(args);
  if (!parsedHome) {
    throw new Error(`Task Arguments missing --nexus-home flag: '${args}'`);
  }
  if (normalizeWinPath(parsedHome) !== normalizeWinPath(expectedHome)) {
    throw new Error(`Task --nexus-home mismatch: expected '${expectedHome}', got '${parsedHome}'`);
  }
  return true;
}

export function validateSeededAgents(pairs, requiredNames) {
  if (!Array.isArray(pairs)) throw new Error("Agent rows must be an array");
  const byName = new Map();
  for (const row of pairs) {
    if (!row || typeof row.name !== "string" || typeof row.agent_id !== "string") continue;
    const name = row.name.trim();
    const id = row.agent_id.trim();
    if (name && id) byName.set(name, id);
  }
  const seenIds = new Set();
  for (const req of requiredNames) {
    if (!byName.has(req)) {
      throw new Error(`Required seeded agent '${req}' missing from nexus.db`);
    }
    const id = byName.get(req);
    if (seenIds.has(id)) {
      throw new Error(`Duplicate durable agent_id '${id}' detected for '${req}'`);
    }
    seenIds.add(id);
  }
  return true;
}

export function parseJsonUtf8(raw) {
  if (typeof raw !== "string") throw new Error("JSON input must be a string");
  return JSON.parse(raw.replace(/^\uFEFF/, ""));
}

export function extractHistoryEntries(historyResponse) {
  if (Array.isArray(historyResponse)) return historyResponse;
  if (historyResponse && typeof historyResponse === "object" && Array.isArray(historyResponse.entries)) {
    return historyResponse.entries;
  }
  throw new Error("History payload must be an array or an object with an 'entries' array");
}

function findMatchingRuntime(agentShowResponse, { expectedAgentName, expectedRuntimeId, harness } = {}) {
  if (!agentShowResponse || typeof agentShowResponse !== "object" || !Array.isArray(agentShowResponse.runtimes)) {
    throw new Error("AgentShowResponse must be an object with a 'runtimes' array");
  }
  if (expectedAgentName) {
    const gotName = String(agentShowResponse.agent?.name ?? "").trim();
    if (gotName !== String(expectedAgentName).trim()) {
      return null;
    }
  }
  const wantId = expectedRuntimeId ? String(expectedRuntimeId).trim() : "";
  const wantHarness = harness ? String(harness).trim().toLowerCase() : "";
  return (
    agentShowResponse.runtimes.find((r) => {
      if (!r || typeof r !== "object") return false;
      if (wantId && String(r.runtimeId ?? "").trim() !== wantId) return false;
      if (wantHarness && String(r.harness ?? "").trim().toLowerCase() !== wantHarness) return false;
      return r.active === true;
    }) ?? null
  );
}

export function isRuntimeTurnActive(agentShowResponse, opts = {}) {
  const runtime = findMatchingRuntime(agentShowResponse, opts);
  return Boolean(runtime && runtime.active === true && runtime.turnActive === true);
}

export function isRuntimeTurnIdle(agentShowResponse, opts = {}) {
  const runtime = findMatchingRuntime(agentShowResponse, opts);
  return Boolean(
    runtime &&
      runtime.active === true &&
      (runtime.turnActive === false || runtime.turnActive === undefined || runtime.turnActive === null),
  );
}

export function correlatePostExitReply({ history, entries, expectedSender, expectedAnswer, exitConfirmedTs }) {
  const rows = history !== undefined ? extractHistoryEntries(history) : extractHistoryEntries({ entries });
  if (typeof exitConfirmedTs !== "number" || !Number.isFinite(exitConfirmedTs)) {
    throw new Error("exitConfirmedTs must be a finite numeric timestamp");
  }
  const wantSender = String(expectedSender ?? "").trim();
  const wantBody = String(expectedAnswer ?? "").trim();
  for (const entry of rows) {
    if (!entry || typeof entry !== "object") continue;
    const sender = String(entry.from ?? "").trim();
    const body = String(entry.body ?? "").trim();
    const when = Number(entry.when);
    if (!Number.isFinite(when)) continue;
    if (sender === wantSender && when > exitConfirmedTs && body === wantBody) {
      return { from: sender, body, when };
    }
  }
  return null;
}

// CLI entrypoint for PowerShell scripts.
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const [cmd, jsonPath] = process.argv.slice(2);
  if (!cmd || !jsonPath) {
    console.error("usage: node release-guards.mjs <version|runtime|stamps|task|agents|turn-idle|turn-active|reply> <input.json>");
    process.exit(2);
  }
  const payload = parseJsonUtf8(readFileSync(jsonPath, "utf8"));
  if (cmd === "version") {
    console.log(assertExactNexusVersion(payload.reportedVersionText, payload.expectedVersion));
  } else if (cmd === "runtime") {
    console.log(expectedRuntimeVersion(payload));
  } else if (cmd === "stamps") {
    console.log(JSON.stringify(validateBuildStamps(payload)));
  } else if (cmd === "task") {
    validateTaskOwnership(payload);
    console.log("OK");
  } else if (cmd === "agents") {
    validateSeededAgents(payload.pairs, payload.requiredNames);
    console.log("OK");
  } else if (cmd === "turn-idle") {
    if (!isRuntimeTurnIdle(payload.agentShowResponse, payload)) {
      console.error(`Runtime for '${payload.expectedAgentName ?? ""}' is not active+idle`);
      process.exit(1);
    }
    console.log("OK");
  } else if (cmd === "turn-active") {
    if (!isRuntimeTurnActive(payload.agentShowResponse, payload)) {
      console.error(`Runtime for '${payload.expectedAgentName ?? ""}' does not have active foreground turn (turnActive === true)`);
      process.exit(1);
    }
    console.log("OK");
  } else if (cmd === "reply") {
    const hit = correlatePostExitReply(payload);
    if (!hit) {
      console.error("No matching reply strictly after confirmed Lens exit");
      process.exit(1);
    }
    console.log(JSON.stringify(hit));
  } else {
    console.error(`unknown subcommand: ${cmd}`);
    process.exit(2);
  }
}
