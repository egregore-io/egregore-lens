import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  parseIsoOrRelToMs,
  type LogColumnFilters,
  type LogFacetResult,
  type LogLineRecord,
  type LogSearchResult,
  type LogSourceInfo,
} from "./nexusLogsDb";

const DEFAULT_ROTATE_BYTES = 10 * 1024 * 1024;
const FS_RETRY_ATTEMPTS = 5;
const FS_RETRY_BASE_MS = 20;
const RETRYABLE_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const INTERACTION_STRIP_KEYS = new Set(["text", "value", "content", "input", "prompt", "body", "message"]);

export interface LocalStreamDef {
  id: string;
  label: string;
  fileName: string;
}

export const ACTIVE_LOCAL_STREAMS: readonly LocalStreamDef[] = [
  { id: "lens_renderer", label: "Lens renderer", fileName: "lens-renderer.ndjson" },
  { id: "lens_interactions", label: "Lens interactions", fileName: "lens-interactions.ndjson" },
  { id: "lens_data", label: "Lens data", fileName: "lens-data.ndjson" },
  { id: "lens_nexus", label: "Lens ↔ Nexus bridge", fileName: "lens-nexus.ndjson" },
  { id: "lens_nexus_chat", label: "Nexus chat stream", fileName: "lens-nexus-chat.ndjson" },
  { id: "perf_marks", label: "Lens perf marks", fileName: "perf-marks.jsonl" },
];

function stripInteractionText(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripInteractionText(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (INTERACTION_STRIP_KEYS.has(k.toLowerCase())) continue;
    out[k] = stripInteractionText(v, depth + 1);
  }
  return out;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function retryFsSync(op: () => void, attempts = FS_RETRY_ATTEMPTS): void {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      op();
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (typeof code !== "string" || !RETRYABLE_FS_CODES.has(code) || i === attempts - 1) {
        throw err;
      }
      sleepSync(FS_RETRY_BASE_MS * (i + 1));
    }
  }
  throw lastErr;
}

function rotateIfNeeded(filePath: string, maxBytes = DEFAULT_ROTATE_BYTES): void {
  try {
    const st = fs.statSync(filePath);
    if (st.size >= maxBytes) {
      retryFsSync(() => fs.renameSync(filePath, `${filePath}.1`));
    }
  } catch {
    // file doesn't exist yet or cannot be rotated
  }
}

export function appendNdjsonEntries(
  logsRoot: string,
  fileName: string,
  entries: unknown[],
  options: { stripText?: boolean; rotateBytes?: number } = {},
): { appended: number; path: string } {
  fs.mkdirSync(logsRoot, { recursive: true });
  const filePath = path.join(logsRoot, fileName);
  rotateIfNeeded(filePath, options.rotateBytes ?? DEFAULT_ROTATE_BYTES);
  const nowIso = new Date().toISOString();
  const lines: string[] = [];
  for (const rawEntry of entries) {
    if (rawEntry == null) continue;
    const base: Record<string, unknown> =
      typeof rawEntry === "object" && !Array.isArray(rawEntry)
        ? { ...(rawEntry as Record<string, unknown>) }
        : { message: String(rawEntry) };
    if (!base.ts && !base.timestamp) {
      base.ts = nowIso;
    }
    const clean = options.stripText ? stripInteractionText(base) : base;
    lines.push(JSON.stringify(clean));
  }
  if (lines.length > 0) {
    const payload = `${lines.join("\n")}\n`;
    retryFsSync(() => fs.appendFileSync(filePath, payload, "utf8"));
  }
  return { appended: lines.length, path: filePath };
}

export function listLocalStreamSources(logsRoot: string): LogSourceInfo[] {
  return ACTIVE_LOCAL_STREAMS.map((def) => {
    const filePath = path.join(logsRoot, def.fileName);
    const available = fs.existsSync(filePath);
    return {
      id: def.id,
      label: def.label,
      path: filePath,
      kind: "file",
      available,
      live: true,
      error: null,
    };
  });
}

function parseLocalLine(sourceId: string, sourcePath: string, lineNumber: number, raw: string): LogLineRecord {
  const rawHash = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  let obj: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {
    obj = null;
  }
  const ts = typeof obj?.ts === "string" ? obj.ts : typeof obj?.timestamp === "string" ? obj.timestamp : null;
  const level = String(obj?.level ?? "info").toUpperCase();
  const component = String(obj?.component ?? obj?.source ?? sourceId);
  const event = typeof obj?.event === "string" ? obj.event : typeof obj?.kind === "string" ? obj.kind : null;
  const summary =
    typeof obj?.summary === "string"
      ? obj.summary
      : typeof obj?.message === "string"
        ? obj.message
        : raw;
  const message = event ? `[${event}] ${summary}` : summary;
  return {
    id: `${sourceId}:${lineNumber}:${rawHash}`,
    source_id: sourceId,
    source_path: sourcePath,
    line_number: lineNumber,
    raw,
    raw_hash: rawHash,
    content_hash: rawHash,
    message,
    level,
    component,
    logger: event,
    session_id: typeof obj?.session_id === "string" ? obj.session_id : null,
    agent_id: typeof obj?.agent === "string" ? obj.agent : typeof obj?.agent_id === "string" ? obj.agent_id : null,
    timestamp_text: ts,
    timestamp_sort: ts,
    seen_at: ts,
    event,
    trace_id: typeof obj?.trace_id === "string" ? obj.trace_id : null,
    outcome: typeof obj?.outcome === "string" ? obj.outcome : null,
    duration_ms: typeof obj?.duration_ms === "number" ? obj.duration_ms : null,
  };
}

function matchesGlob(value: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(value);
}

function matchesFilters(
  line: LogLineRecord,
  options: {
    session_id?: string | null;
    scope?: string | null;
    sinceMs: number | null;
    toMs: number | null;
    regex: RegExp | null;
    filters?: LogColumnFilters | null;
  },
): boolean {
  if (options.scope === "current_session" && options.session_id && line.session_id !== options.session_id) {
    return false;
  }
  if (options.regex && !options.regex.test(line.raw)) return false;
  const lineMs = line.timestamp_sort ? Date.parse(line.timestamp_sort) : NaN;
  if (options.sinceMs !== null && Number.isFinite(lineMs) && lineMs < options.sinceMs) return false;
  if (options.toMs !== null && Number.isFinite(lineMs) && lineMs > options.toMs) return false;
  const f = options.filters;
  if (!f) return true;
  if (f.levels?.length) {
    const allowed = new Set(f.levels.map((l) => l.trim().toUpperCase()));
    if (!allowed.has(line.level.toUpperCase())) return false;
  }
  if (f.components?.length && !f.components.includes(line.component)) return false;
  if (f.agents?.length) {
    const allowed = new Set(f.agents.map((a) => a.trim().toLowerCase()));
    if (!line.agent_id || !allowed.has(line.agent_id.toLowerCase())) return false;
  }
  if (f.events?.length) {
    if (!line.event || !f.events.some((pat) => matchesGlob(line.event!, pat.trim()))) return false;
  }
  if (f.trace_id?.trim() && line.trace_id !== f.trace_id.trim()) return false;
  if (f.outcomes?.length) {
    const allowed = new Set(f.outcomes.map((o) => o.trim().toLowerCase()));
    if (!line.outcome || !allowed.has(line.outcome.toLowerCase())) return false;
  }
  return true;
}

export function searchLocalStreams(input: {
  logsRoot: string;
  sourceIds?: string[];
  pattern?: string;
  flags?: string;
  session_id?: string | null;
  scope?: string | null;
  since?: string | null;
  limit?: number;
  filters?: LogColumnFilters | null;
}): LogSearchResult {
  let regex: RegExp | null = null;
  if (input.pattern?.trim()) {
    const rawFlags = (input.flags ?? "").toLowerCase();
    try {
      regex = new RegExp(input.pattern, rawFlags.includes("i") || !rawFlags ? "i" : "");
    } catch (err) {
      return { lines: [], truncated: false, error: `Invalid regex: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const sinceFrom = parseIsoOrRelToMs(input.filters?.time_from);
  const sinceBase = parseIsoOrRelToMs(input.since);
  const sinceMs =
    sinceFrom !== null && sinceBase !== null ? Math.max(sinceFrom, sinceBase) : (sinceFrom ?? sinceBase);
  const toMs = parseIsoOrRelToMs(input.filters?.time_to);
  const limit = Math.max(1, Math.min(input.limit ?? 200, 2000));
  const selectedDefs = input.sourceIds?.length
    ? ACTIVE_LOCAL_STREAMS.filter((d) => input.sourceIds!.includes(d.id))
    : ACTIVE_LOCAL_STREAMS;

  const lines: LogLineRecord[] = [];
  for (const def of selectedDefs) {
    const filePath = path.join(input.logsRoot, def.fileName);
    if (!fs.existsSync(filePath)) continue;
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const rawLines = content.split("\n");
    for (let i = 0; i < rawLines.length; i++) {
      const raw = rawLines[i].trim();
      if (!raw) continue;
      const parsed = parseLocalLine(def.id, filePath, i + 1, raw);
      if (matchesFilters(parsed, { session_id: input.session_id, scope: input.scope, sinceMs, toMs, regex, filters: input.filters })) {
        lines.push(parsed);
      }
    }
  }
  lines.sort((a, b) => (a.timestamp_sort ?? "").localeCompare(b.timestamp_sort ?? ""));
  const truncated = lines.length > limit;
  return {
    lines: truncated ? lines.slice(lines.length - limit) : lines,
    truncated,
  };
}

export function facetsLocalStreams(logsRoot: string): LogFacetResult {
  const sources: string[] = [];
  const levels = new Set<string>();
  const components = new Set<string>();
  const agents = new Set<string>();
  const events = new Set<string>();
  const outcomes = new Set<string>();
  let minTime: string | null = null;
  let maxTime: string | null = null;

  for (const def of ACTIVE_LOCAL_STREAMS) {
    const filePath = path.join(logsRoot, def.fileName);
    if (!fs.existsSync(filePath)) continue;
    sources.push(def.id);
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const rawLines = content.split("\n");
    for (let i = 0; i < rawLines.length; i++) {
      const raw = rawLines[i].trim();
      if (!raw) continue;
      const parsed = parseLocalLine(def.id, filePath, i + 1, raw);
      if (parsed.level) levels.add(parsed.level);
      if (parsed.component) components.add(parsed.component);
      if (parsed.agent_id) agents.add(parsed.agent_id);
      if (parsed.event) events.add(parsed.event);
      if (parsed.outcome) outcomes.add(parsed.outcome);
      if (parsed.timestamp_sort) {
        if (!minTime || parsed.timestamp_sort < minTime) minTime = parsed.timestamp_sort;
        if (!maxTime || parsed.timestamp_sort > maxTime) maxTime = parsed.timestamp_sort;
      }
    }
  }

  return {
    sources,
    levels: [...levels].sort(),
    components: [...components].sort(),
    agents: [...agents].sort(),
    events: [...events].sort(),
    outcomes: [...outcomes].sort(),
    min_time: minTime,
    max_time: maxTime,
  };
}

export function windowLocalStream(input: {
  logsRoot: string;
  source_id: string;
  line_number: number;
  before?: number;
  after?: number;
}): { lines: LogLineRecord[]; error: string | null } {
  const def = ACTIVE_LOCAL_STREAMS.find((d) => d.id === input.source_id);
  if (!def) return { lines: [], error: `Unknown log source: ${input.source_id}` };
  const filePath = path.join(input.logsRoot, def.fileName);
  if (!fs.existsSync(filePath)) return { lines: [], error: `${filePath} does not exist` };
  const before = Math.max(0, Math.min(input.before ?? 25, 200));
  const after = Math.max(0, Math.min(input.after ?? 25, 200));
  const rawLines = fs.readFileSync(filePath, "utf8").split("\n");
  const start = Math.max(0, input.line_number - 1 - before);
  const end = Math.min(rawLines.length, input.line_number + after);
  const lines: LogLineRecord[] = [];
  for (let i = start; i < end; i++) {
    const raw = rawLines[i].trim();
    if (!raw) continue;
    lines.push(parseLocalLine(def.id, filePath, i + 1, raw));
  }
  return { lines, error: null };
}
