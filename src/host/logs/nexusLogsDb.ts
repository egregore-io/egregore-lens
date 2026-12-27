import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

type DatabaseSyncCtor = new (location: string, options?: { readOnly?: boolean }) => DatabaseSync;
let cachedDatabaseSync: DatabaseSyncCtor | null = null;

function loadDatabaseSync(): DatabaseSyncCtor {
  if (cachedDatabaseSync) return cachedDatabaseSync;
  // Lazy-load node:sqlite so a missing binding only degrades logs.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require("node:sqlite") as { DatabaseSync: DatabaseSyncCtor };
  cachedDatabaseSync = mod.DatabaseSync;
  return cachedDatabaseSync;
}

export const NEXUS_SOURCE_ID = "nexus";
export const DEFAULT_LOG_WINDOW_MS = 60 * 60 * 1000; // 1 hour default window
const FACETS_ROW_CAP = 10_000;

const LEVEL_TO_RANK: Record<string, number> = {
  trace: 5,
  debug: 10,
  info: 20,
  warn: 30,
  warning: 30,
  error: 40,
  err: 40,
};

export interface LogColumnFilters {
  sources?: string[];
  levels?: string[];
  components?: string[];
  agents?: string[];
  events?: string[];
  trace_id?: string | null;
  outcomes?: string[];
  time_from?: string | null;
  time_to?: string | null;
}

export interface LogLineRecord {
  id: string;
  source_id: string;
  source_path: string;
  line_number: number;
  raw: string;
  raw_hash: string;
  content_hash: string;
  message: string;
  level: string;
  component: string;
  logger?: string | null;
  session_id?: string | null;
  agent_id?: string | null;
  timestamp_text?: string | null;
  timestamp_sort?: string | null;
  seen_at?: string | null;
  event?: string | null;
  trace_id?: string | null;
  outcome?: string | null;
  duration_ms?: number | null;
}

export interface LogSourceInfo {
  id: string;
  label: string;
  path: string;
  kind: "sqlite" | "file";
  available: boolean;
  live: boolean;
  error: string | null;
}

export interface LogSearchResult {
  lines: LogLineRecord[];
  truncated: boolean;
  error?: string | null;
}

export interface LogFacetResult {
  sources: string[];
  levels: string[];
  components: string[];
  agents: string[];
  events: string[];
  outcomes: string[];
  min_time: string | null;
  max_time: string | null;
}

function expandUserHome(raw: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

export function resolveNexusLogsDbPath(nexusHome?: string): string {
  const configured = (nexusHome ?? process.env.NEXUS_HOME ?? "").trim();
  const home = configured ? expandUserHome(configured) : path.join(os.homedir(), ".nexus");
  return path.join(home, "logs", "logs.db");
}

export function parseIsoOrRelToMs(raw?: string | null): number | null {
  if (!raw || !raw.trim()) return null;
  const s = raw.trim();
  const rel = /^(\d+)\s*(ms|s|m|h|d|w)$/i.exec(s);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult: Record<string, number> = {
      ms: 1,
      s: 1000,
      m: 60_000,
      h: 3_600_000,
      d: 86_400_000,
      w: 7 * 86_400_000,
    };
    return Date.now() - amount * mult[unit];
  }
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n < 10_000_000_000 ? n * 1000 : n;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

function openReadonlySqlite(dbPath: string): DatabaseSync {
  const st = fs.lstatSync(dbPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing non-regular sqlite file: ${dbPath}`);
  }
  const DatabaseSyncImpl = loadDatabaseSync();
  const db = new DatabaseSyncImpl(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
  } catch {
    // ignore pragma failure
  }
  return db;
}

function loadAgentIdentityMaps(logsDbPath: string): {
  idToName: Map<string, string>;
  lowerNameToIds: Map<string, Set<string>>;
} {
  const idToName = new Map<string, string>();
  const lowerNameToIds = new Map<string, Set<string>>();
  const parent = path.dirname(logsDbPath);
  const baseName = path.basename(parent);
  const isLogsDir = process.platform === "win32" ? baseName.toLowerCase() === "logs" : baseName === "logs";
  const nexusHome = isLogsDir ? path.dirname(parent) : parent;
  const candidates: Array<[string, string]> = [
    [path.join(nexusHome, "gateway.db"), "SELECT agent_id, name FROM identities"],
    [path.join(nexusHome, "nexus.db"), "SELECT agent_id, name FROM agents"],
  ];
  for (const [candidate, query] of candidates) {
    if (!fs.existsSync(candidate)) continue;
    let db: DatabaseSync | null = null;
    try {
      db = openReadonlySqlite(candidate);
      const rows = db.prepare(query).all() as Array<{ agent_id?: unknown; name?: unknown }>;
      for (const row of rows) {
        const aid = String(row.agent_id ?? "").trim();
        const name = String(row.name ?? "").trim();
        if (!aid || !name) continue;
        if (!idToName.has(aid)) idToName.set(aid, name);
        const low = name.toLowerCase();
        let set = lowerNameToIds.get(low);
        if (!set) {
          set = new Set();
          lowerNameToIds.set(low, set);
        }
        set.add(aid);
      }
    } catch {
      // ignore missing/different schema
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }
  return { idToName, lowerNameToIds };
}

function mapLogEventRow(row: Record<string, unknown>, dbPath: string): { record: LogLineRecord; raw: string } {
  const recordDict: Record<string, unknown> = {
    id: row.id,
    v: row.v,
    ts_ms: row.ts_ms,
    ts: row.ts,
    level: row.level,
    component: row.component,
    event: row.event,
    summary: row.summary,
    outcome: row.outcome,
    trace_id: row.trace_id,
    node: row.node,
    agent: row.agent,
    session_id: row.session_id,
    client_message_id: row.client_message_id,
    duration_ms: row.duration_ms,
  };
  if (typeof row.error_json === "string" && row.error_json) {
    try {
      recordDict.error = JSON.parse(row.error_json);
    } catch {
      recordDict.error = row.error_json;
    }
  }
  if (typeof row.data_json === "string" && row.data_json) {
    try {
      recordDict.data = JSON.parse(row.data_json);
    } catch {
      recordDict.data = row.data_json;
    }
  }
  const raw = JSON.stringify(recordDict);
  let errSuffix = "";
  if (recordDict.error && typeof recordDict.error === "object" && !Array.isArray(recordDict.error)) {
    const errObj = recordDict.error as Record<string, unknown>;
    const parts: string[] = [];
    if (errObj.code) parts.push(String(errObj.code));
    if (errObj.exit_code != null) parts.push(`exit=${errObj.exit_code}`);
    if (errObj.message) parts.push(String(errObj.message));
    if (parts.length > 0) errSuffix = ` — ${parts.join(" · ")}`;
  }
  const eventStr = row.event != null ? String(row.event) : "";
  const summaryStr = row.summary != null ? String(row.summary) : "";
  const message = `[${eventStr}] ${summaryStr}${errSuffix}`;
  const rawHash = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  const ts = typeof row.ts === "string" ? row.ts : null;

  return {
    raw,
    record: {
      id: `${NEXUS_SOURCE_ID}:${row.id}`,
      source_id: NEXUS_SOURCE_ID,
      source_path: dbPath,
      line_number: Number(row.id ?? 0),
      raw,
      raw_hash: rawHash,
      content_hash: rawHash,
      message,
      level: String(row.level ?? "info").toUpperCase(),
      component: String(row.component ?? "nexus"),
      logger: eventStr || null,
      session_id: typeof row.session_id === "string" ? row.session_id : null,
      agent_id: typeof row.agent === "string" ? row.agent : null,
      timestamp_text: ts,
      timestamp_sort: ts,
      seen_at: ts,
      event: eventStr || null,
      trace_id: typeof row.trace_id === "string" ? row.trace_id : null,
      outcome: typeof row.outcome === "string" ? row.outcome : null,
      duration_ms: typeof row.duration_ms === "number" ? row.duration_ms : null,
    },
  };
}

export function nexusSourceInfo(dbPath: string): LogSourceInfo {
  const available = fs.existsSync(dbPath);
  return {
    id: NEXUS_SOURCE_ID,
    label: "Nexus (all services)",
    path: dbPath,
    kind: "sqlite",
    available,
    live: true,
    error: available ? null : `${dbPath} not created yet`,
  };
}

export function buildNexusSearchSql(input: {
  dbPath: string;
  session_id?: string | null;
  scope?: string | null;
  since?: string | null;
  limit?: number;
  hasRegex?: boolean;
  filters?: LogColumnFilters | null;
  nowMs?: number;
}): { sql: string; params: Array<string | number>; limit: number } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  const nowMs = input.nowMs ?? Date.now();

  if (input.scope === "current_session" && input.session_id) {
    clauses.push("session_id = ?");
    params.push(input.session_id);
  }

  let sinceMs = parseIsoOrRelToMs(input.since);
  const filters = input.filters;
  let hasTraceId = false;

  if (filters) {
    if (filters.levels?.length) {
      const ranks = [
        ...new Set(
          filters.levels
            .map((l) => LEVEL_TO_RANK[l.trim().toLowerCase()])
            .filter((r): r is number => typeof r === "number"),
        ),
      ];
      if (ranks.length) {
        clauses.push(`level_rank IN (${ranks.map(() => "?").join(",")})`);
        params.push(...ranks);
      }
    }
    if (filters.components?.length) {
      const comps = filters.components.map((c) => c.trim()).filter(Boolean);
      if (comps.length) {
        clauses.push(`component IN (${comps.map(() => "?").join(",")})`);
        params.push(...comps);
      }
    }
    if (filters.agents?.length) {
      const agents = filters.agents.map((a) => a.trim()).filter(Boolean);
      if (agents.length) {
        const { idToName, lowerNameToIds } = loadAgentIdentityMaps(input.dbPath);
        const expanded = new Set<string>();
        for (const token of agents) {
          expanded.add(token);
          const mappedIds = lowerNameToIds.get(token.toLowerCase());
          if (mappedIds) {
            for (const id of mappedIds) expanded.add(id);
          }
          const mappedName = idToName.get(token);
          if (mappedName) expanded.add(mappedName);
        }
        const vals = [...expanded];
        clauses.push(`agent IN (${vals.map(() => "?").join(",")})`);
        params.push(...vals);
      }
    }
    if (filters.events?.length) {
      const evClauses: string[] = [];
      for (const rawEv of filters.events) {
        const pat = rawEv.trim();
        if (!pat) continue;
        evClauses.push(pat.includes("*") || pat.includes("?") ? "event GLOB ?" : "event = ?");
        params.push(pat);
      }
      if (evClauses.length) clauses.push(`(${evClauses.join(" OR ")})`);
    }
    if (filters.trace_id?.trim()) {
      hasTraceId = true;
      clauses.push("trace_id = ?");
      params.push(filters.trace_id.trim());
    }
    if (filters.outcomes?.length) {
      const outs = filters.outcomes.map((o) => o.trim()).filter(Boolean);
      if (outs.length) {
        clauses.push(`outcome IN (${outs.map(() => "?").join(",")})`);
        params.push(...outs);
      }
    }
    const fromMs = parseIsoOrRelToMs(filters.time_from);
    if (fromMs !== null) {
      sinceMs = sinceMs !== null ? Math.max(sinceMs, fromMs) : fromMs;
    }
    const toMs = parseIsoOrRelToMs(filters.time_to);
    if (toMs !== null) {
      clauses.push("ts_ms <= ?");
      params.push(toMs);
    }
  }

  // Always enforce a bounded time window (default 1 hour) so queries never scan the full table.
  if (sinceMs === null && !hasTraceId) {
    sinceMs = nowMs - DEFAULT_LOG_WINDOW_MS;
  }
  if (sinceMs !== null) {
    clauses.push("ts_ms >= ?");
    params.push(sinceMs);
  }

  const limit = Math.max(1, Math.min(input.limit ?? 200, 2000));
  const fetchLimit = Math.min(limit * (input.hasRegex ? 5 : 1) + 1, 5000);
  const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const sql = `
    SELECT id, v, ts_ms, ts, level, component, event, summary,
           outcome, trace_id, node, agent, session_id, client_message_id,
           duration_ms, error_json, data_json
    FROM log_events
    ${whereSql}
    ORDER BY ts_ms DESC, id DESC
    LIMIT ?
  `;
  params.push(fetchLimit);
  return { sql, params, limit };
}

export function buildNexusFacetsSql(input: {
  session_id?: string | null;
  scope?: string | null;
  since?: string | null;
  nowMs?: number;
}): { sql: string; params: Array<string | number> } {
  const nowMs = input.nowMs ?? Date.now();
  const sinceMs = parseIsoOrRelToMs(input.since) ?? nowMs - DEFAULT_LOG_WINDOW_MS;
  const clauses = ["ts_ms >= ?"];
  const params: Array<string | number> = [sinceMs];
  if (input.scope === "current_session" && input.session_id) {
    clauses.push("session_id = ?");
    params.push(input.session_id);
  }
  params.push(FACETS_ROW_CAP);
  const sql = `
    SELECT level, component, agent, event, outcome, ts
    FROM log_events
    WHERE ${clauses.join(" AND ")}
    ORDER BY ts_ms DESC, id DESC
    LIMIT ?
  `;
  return { sql, params };
}

export function explainNexusQueryPlan(dbPath: string, sql: string, params: Array<string | number>): string[] {
  const db = openReadonlySqlite(dbPath);
  try {
    const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail?: unknown }>;
    return rows.map((r) => String(r.detail ?? ""));
  } finally {
    db.close();
  }
}

export function queryNexusLogsDb(input: {
  dbPath: string;
  pattern?: string;
  flags?: string;
  session_id?: string | null;
  scope?: string | null;
  since?: string | null;
  limit?: number;
  filters?: LogColumnFilters | null;
  nowMs?: number;
}): LogSearchResult {
  if (!fs.existsSync(input.dbPath)) {
    return { lines: [], truncated: false };
  }

  let regex: RegExp | null = null;
  if (input.pattern?.trim()) {
    const rawFlags = (input.flags ?? "").toLowerCase();
    const reFlags = rawFlags.includes("i") || !rawFlags ? "i" : "";
    try {
      regex = new RegExp(input.pattern, reFlags);
    } catch (err) {
      return { lines: [], truncated: false, error: `Invalid regex: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  const { sql, params, limit } = buildNexusSearchSql({
    dbPath: input.dbPath,
    session_id: input.session_id,
    scope: input.scope,
    since: input.since,
    limit: input.limit,
    hasRegex: regex !== null,
    filters: input.filters,
    nowMs: input.nowMs,
  });

  let db: DatabaseSync | null = null;
  try {
    db = openReadonlySqlite(input.dbPath);
    const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    const matched: LogLineRecord[] = [];
    let truncated = false;
    for (const row of rows) {
      const { record, raw } = mapLogEventRow(row, input.dbPath);
      if (regex && !regex.test(raw)) continue;
      if (matched.length >= limit) {
        truncated = true;
        break;
      }
      matched.push(record);
    }
    matched.reverse();
    return { lines: matched, truncated };
  } catch (err) {
    return { lines: [], truncated: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function facetsNexusLogsDb(input: {
  dbPath: string;
  session_id?: string | null;
  scope?: string | null;
  since?: string | null;
  nowMs?: number;
}): LogFacetResult {
  const empty: LogFacetResult = {
    sources: [NEXUS_SOURCE_ID],
    levels: [],
    components: [],
    agents: [],
    events: [],
    outcomes: [],
    min_time: null,
    max_time: null,
  };
  if (!fs.existsSync(input.dbPath)) return empty;
  let db: DatabaseSync | null = null;
  try {
    db = openReadonlySqlite(input.dbPath);
    const { sql, params } = buildNexusFacetsSql(input);
    const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    const levels = new Set<string>();
    const components = new Set<string>();
    const agents = new Set<string>();
    const events = new Set<string>();
    const outcomes = new Set<string>();
    let minTime: string | null = null;
    let maxTime: string | null = null;

    for (const row of rows) {
      if (row.level != null && String(row.level).trim()) levels.add(String(row.level).trim().toUpperCase());
      if (row.component != null && String(row.component).trim()) components.add(String(row.component).trim());
      if (row.agent != null && String(row.agent).trim()) agents.add(String(row.agent).trim());
      if (row.event != null && String(row.event).trim()) events.add(String(row.event).trim());
      if (row.outcome != null && String(row.outcome).trim()) outcomes.add(String(row.outcome).trim());
      if (typeof row.ts === "string" && row.ts) {
        if (!minTime || row.ts < minTime) minTime = row.ts;
        if (!maxTime || row.ts > maxTime) maxTime = row.ts;
      }
    }
    return {
      sources: [NEXUS_SOURCE_ID],
      levels: [...levels].sort(),
      components: [...components].sort(),
      agents: [...agents].sort(),
      events: [...events].sort(),
      outcomes: [...outcomes].sort(),
      min_time: minTime,
      max_time: maxTime,
    };
  } catch {
    return empty;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function windowNexusLogsDb(input: {
  dbPath: string;
  line_number: number;
  before?: number;
  after?: number;
}): { lines: LogLineRecord[]; error: string | null } {
  if (!fs.existsSync(input.dbPath)) {
    return { lines: [], error: `${input.dbPath} not created yet` };
  }
  const before = Math.max(0, Math.min(input.before ?? 25, 200));
  const after = Math.max(0, Math.min(input.after ?? 25, 200));
  const minId = Math.max(1, input.line_number - before);
  const maxId = input.line_number + after;
  let db: DatabaseSync | null = null;
  try {
    db = openReadonlySqlite(input.dbPath);
    const rows = db
      .prepare(`
        SELECT id, v, ts_ms, ts, level, component, event, summary,
               outcome, trace_id, node, agent, session_id, client_message_id,
               duration_ms, error_json, data_json
        FROM log_events
        WHERE id BETWEEN ? AND ?
        ORDER BY id ASC
      `)
      .all(minId, maxId) as Array<Record<string, unknown>>;
    return {
      lines: rows.map((r) => mapLogEventRow(r, input.dbPath).record),
      error: null,
    };
  } catch (err) {
    return { lines: [], error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
