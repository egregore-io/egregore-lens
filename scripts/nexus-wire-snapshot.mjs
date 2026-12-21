// Pulls REAL nexus data from the running gateway into a stock snapshot the
// wire renderer consumes OFFLINE (no Lens app needed — gateway only).
//
//   node scripts/nexus-wire-snapshot.mjs
//   NEXUS_GATEWAY overrides the base URL (default http://localhost:5177).
//
// Output: src/testing/fixtures/wire/nexus-snapshot.json
//   { capturedAt, gatewayUrl, identity,
//     threads: [{name, members[], lastAt}],
//     members: [{name, sessionId, agent, kind, tier, presence, currentWork?}],
//     histories: { [threadName]: [{from, when, body, messageId}] },
//     sessions: { [agentName]: {agent, runtimes[], dm[]} } }
//
// Re-run whenever you want fresher bus data in the wire; the renderer
// (scripts/wire-capture-snapshot.mjs) picks it up on its next run.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.NEXUS_GATEWAY || "http://localhost:5177";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "src", "testing", "fixtures", "wire", "nexus-snapshot.json");
const SCHEMA_PATH = path.join(ROOT, "src", "testing", "wire", "wireSnapshot.schema.json");
const HISTORY_LIMIT = 30; // last N messages per thread — plenty for a wire
const WIRE_SNAPSHOT_SCHEMA = JSON.parse(await readFile(SCHEMA_PATH, "utf8"));

async function get(p) {
  const res = await fetch(`${BASE}/api/v1${p}`);
  if (!res.ok) throw new Error(`GET ${p} → ${res.status}`);
  return res.json();
}

const threads = await get("/threads");
const members = await get("/members");
const histories = {};
for (const t of threads) {
  const h = await get(`/threads/${encodeURIComponent(t.name)}/history`);
  const rows = Array.isArray(h) ? h : (h.entries ?? []);
  histories[t.name] = rows.slice(-HISTORY_LIMIT);
}

// Per-agent session-lane data: identity + runtimes (harness/transport/cwd/
// presence) from /agents/{name}, plus the operator↔agent DM lane history.
const sessions = {};
for (const m of members.filter((m) => m.kind === "agent")) {
  try {
    const detail = await get(`/agents/${encodeURIComponent(m.name)}`);
    let dm = [];
    try {
      const h = await get(`/dms/${encodeURIComponent(m.name)}/history`);
      dm = (Array.isArray(h) ? h : (h.entries ?? [])).slice(-HISTORY_LIMIT);
    } catch {
      /* lane without history — leave empty */
    }
    sessions[m.name] = { agent: detail.agent ?? null, runtimes: detail.runtimes ?? [], dm };
  } catch {
    sessions[m.name] = { agent: null, runtimes: [], dm: [] };
  }
}

const human = members.find((member) => member.kind === "human" || member.agent === "human");
const snapshot = {
  capturedAt: Date.now(),
  gatewayUrl: BASE,
  identity: human?.name ?? "operator",
  threads,
  members,
  histories,
  sessions,
};
validateSnapshotAgainstSchema(snapshot, WIRE_SNAPSHOT_SCHEMA);
await mkdir(path.dirname(OUT), { recursive: true });
await writeFile(OUT, JSON.stringify(snapshot, null, 1) + "\n");
console.log(
  `wrote ${OUT} — ${threads.length} threads, ${members.length} members, ` +
    `${Object.values(histories).reduce((n, h) => n + h.length, 0)} messages`,
);

function validateSnapshotAgainstSchema(snapshot, schema) {
  requireRecord(snapshot, "snapshot");
  for (const key of schema.requiredRootKeys) requireOwn(snapshot, key, "snapshot");
  requireNonEmptyString(snapshot, "gatewayUrl", "snapshot");
  requireNonEmptyString(snapshot, "identity", "snapshot");

  const threads = requireArray(snapshot.threads, "snapshot.threads");
  for (const [index, thread] of threads.entries()) {
    requireRecord(thread, `snapshot.threads[${index}]`);
    for (const key of schema.requiredThreadKeys) {
      requireOwn(thread, key, `snapshot.threads[${index}]`);
    }
    requireNonEmptyString(thread, "name", `snapshot.threads[${index}]`);
  }

  const members = requireArray(snapshot.members, "snapshot.members");
  for (const [index, member] of members.entries()) {
    requireRecord(member, `snapshot.members[${index}]`);
    for (const key of schema.requiredMemberKeys) {
      requireOwn(member, key, `snapshot.members[${index}]`);
    }
    requireNonEmptyString(member, "name", `snapshot.members[${index}]`);
    requireNonEmptyString(member, "sessionId", `snapshot.members[${index}]`);
  }

  const histories = requireRecord(snapshot.histories, "snapshot.histories");
  for (const [thread, entriesValue] of Object.entries(histories)) {
    const entries = requireArray(entriesValue, `snapshot.histories.${thread}`);
    for (const [index, entry] of entries.entries()) {
      requireRecord(entry, `snapshot.histories.${thread}[${index}]`);
      for (const key of schema.requiredHistoryEntryKeys) {
        requireOwn(entry, key, `snapshot.histories.${thread}[${index}]`);
      }
      requireNonEmptyString(entry, "from", `snapshot.histories.${thread}[${index}]`);
      requireNumber(entry, "when", `snapshot.histories.${thread}[${index}]`);
      requireString(entry, "body", `snapshot.histories.${thread}[${index}]`);
    }
  }

  requireRecord(snapshot.sessions, "snapshot.sessions");
}

function requireRecord(value, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
}

function requireArray(value, path) {
  if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
  return value;
}

function requireOwn(value, key, path) {
  if (!Object.prototype.hasOwnProperty.call(value, key)) {
    throw new Error(`${path}.${key} is required`);
  }
}

function requireString(value, key, path) {
  if (typeof value[key] !== "string") {
    throw new Error(`${path}.${key} must be a string`);
  }
}

function requireNonEmptyString(value, key, path) {
  requireString(value, key, path);
  if (!value[key].trim()) throw new Error(`${path}.${key} must be non-empty`);
}

function requireNumber(value, key, path) {
  if (typeof value[key] !== "number" || !Number.isFinite(value[key])) {
    throw new Error(`${path}.${key} must be a finite number`);
  }
}
