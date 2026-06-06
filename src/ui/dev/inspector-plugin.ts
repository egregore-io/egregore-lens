import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import type { Plugin, ViteDevServer } from "vite";

// Dev-only HTTP endpoint the in-app <DevInspector> POSTs snapshots to.
// External clients (curl, Claude Code) GET /__inspect/state to read the
// latest layout / CSS-var dump without needing the WebKit Inspector.
//
// Stored in the plugin closure so it lives as long as the dev server. No
// persistence — the latest snapshot wins.
export function inspectorPlugin(): Plugin {
  let latest: { ts: number; data: unknown } | null = null;
  const perfSnapshots: Array<{ ts: number; data: unknown }> = [];

  return {
    name: "lens-inspector",
    apply: "serve",
    configureServer(server: ViteDevServer) {
      server.middlewares.use("/__inspect/state", (req, res) => {
        if (req.method === "POST") {
          let body = "";
          req.on("data", (chunk) => (body += chunk));
          req.on("end", () => {
            try {
              latest = { ts: Date.now(), data: JSON.parse(body) };
              res.statusCode = 204;
              res.end();
            } catch (e) {
              res.statusCode = 400;
              res.end(String(e));
            }
          });
          return;
        }
        if (req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(latest ?? { ts: 0, data: null }, null, 2));
          return;
        }
        res.statusCode = 405;
        res.end("method not allowed");
      });
      server.middlewares.use("/__inspect/perf", (req, res) => {
        if (req.method === "POST") {
          let body = "";
          req.on("data", (chunk) => (body += chunk));
          req.on("end", () => {
            try {
              perfSnapshots.push({ ts: Date.now(), data: JSON.parse(body) });
              if (perfSnapshots.length > 120) {
                perfSnapshots.splice(0, perfSnapshots.length - 120);
              }
              res.statusCode = 204;
              res.end();
            } catch (e) {
              res.statusCode = 400;
              res.end(String(e));
            }
          });
          return;
        }
        if (req.method === "GET") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(perfSnapshots, null, 2));
          return;
        }
        if (req.method === "DELETE") {
          perfSnapshots.splice(0);
          res.statusCode = 204;
          res.end();
          return;
        }
        res.statusCode = 405;
        res.end("method not allowed");
      });
      server.middlewares.use("/__lens/sessions", (req, res) => {
        if (req.method !== "GET") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        writeJson(res, readDevSessions());
      });
      server.middlewares.use("/__lens/projects", (req, res) => {
        if (req.method !== "GET") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        writeJson(res, readDevProjects());
      });
      server.middlewares.use("/__lens/file-tree", (req, res) => {
        if (req.method !== "GET") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        const url = new URL(req.url ?? "", "http://lens.local");
        writeJson(res, readDevFileManagerTree(url.searchParams.get("session_id")));
      });
      server.middlewares.use("/__lens/workspace-file", (req, res) => {
        if (req.method !== "GET") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        const url = new URL(req.url ?? "", "http://lens.local");
        try {
          writeJson(
            res,
            readDevWorkspaceFile(
              url.searchParams.get("path"),
              url.searchParams.get("cwd"),
            ),
          );
        } catch (error) {
          res.statusCode = 500;
          writeJson(res, {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
      server.middlewares.use("/__lens/cache/scaffolds", (req, res) => {
        if (req.method !== "GET") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        const sessionId = path.basename(req.url ?? "").replace(/\.json$/, "");
        writeJson(res, {
          scaffolds: readDevSqlCacheList(
            sessionId,
            "scaffold_cache_sessions",
            "scaffold_cache",
          ),
        });
      });
      server.middlewares.use("/__lens/events/tool-timeline", (req, res) => {
        if (req.method !== "GET") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        const sessionId = path.basename((req.url ?? "").split("?")[0] ?? "");
        const url = new URL(req.url ?? "", "http://lens.local");
        writeJson(res, readDevToolTimelineEvents(
          sessionId,
          numberOr(Number(url.searchParams.get("after_seq")), 0),
          numberOr(Number(url.searchParams.get("limit")), 500),
        ));
      });
      server.middlewares.use("/__lens/profiles", (req, res) => {
        if (req.method !== "GET") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        writeJson(res, readDevProfiles());
      });
      server.middlewares.use("/__lens/profile", (req, res) => {
        if (req.method !== "GET") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        const profileId = path.basename(req.url ?? "");
        writeJson(res, readDevProfile(profileId) ?? { error: "profile not found" });
      });
      server.middlewares.use("/__lens/active-profile", (req, res) => {
        if (req.method !== "GET") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        writeJson(res, readDevActiveProfile());
      });
      server.middlewares.use("/__lens/apply-profile", (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        const profileId = path.basename(req.url ?? "");
        writeJson(res, applyDevProfile(profileId));
      });
    },
  };
}

function writeJson(res: ServerResponse<IncomingMessage>, body: unknown): void {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body, null, 2));
}

function lensDataHome(): string {
  if (process.env.LENS_DATA_HOME) return process.env.LENS_DATA_HOME;
  if (process.env.XDG_DATA_HOME) {
    return path.join(process.env.XDG_DATA_HOME, "egregore-lens");
  }
  return path.join(os.homedir(), ".local", "share", "egregore-lens");
}

function readJsonFile(filePath: string): unknown | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readDevSessions() {
  const sessionsRoot = path.join(lensDataHome(), "sessions");
  const sessionUi = readDevSessionUiMap();
  const sessions = [];
  try {
    for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const meta = readJsonFile(path.join(sessionsRoot, entry.name, "meta.json"));
      if (!isRecord(meta) || !meta.provider) continue;
      const ui = sessionUi.get(entry.name);
      const uiTitle = typeof ui?.title === "string" ? ui.title.trim() : "";
      const metaTitle = stringOr(meta.title, entry.name.slice(0, 8));
      const projectId = typeof ui?.project_id === "string" && ui.project_id
        ? ui.project_id
        : null;
      const archivedAt = numberOr(ui?.archived_at, 0);
      sessions.push({
        id: entry.name,
        title: uiTitle || metaTitle,
        provider: stringOr(meta.provider, "?"),
        scaffolds: Array.isArray(meta.scaffolds) ? meta.scaffolds : [],
        created_at: numberOr(meta.created_at, 0),
        updated_at: numberOr(meta.updated_at, 0),
        parent_id: typeof meta.parent_id === "string" && meta.parent_id
          ? meta.parent_id
          : null,
        project_id: projectId,
        is_current: false,
        is_running: false,
        active_task_id: null,
        hydration_state: null,
        archived_at: archivedAt > 0 ? Math.round(archivedAt * 1000) : null,
      });
    }
  } catch {
    // Keep the endpoint shape stable; the frontend will render an empty
    // list instead of throwing during plain-browser development.
  }
  sessions.sort((a, b) => b.updated_at - a.updated_at);
  return { sessions, current_session_id: null };
}

function readDevProjects() {
  const dbPath = path.join(lensDataHome(), "cache", "ui-cache.sqlite3");
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `
        SELECT
          p.id,
          p.name,
          p.created_at,
          p.updated_at,
          COUNT(s.session_id) AS session_count
        FROM projects p
        LEFT JOIN session_ui s
          ON s.project_id = p.id
          AND s.archived_at IS NULL
        GROUP BY p.id, p.name, p.created_at, p.updated_at
        ORDER BY p.updated_at DESC, p.name COLLATE NOCASE ASC
        `,
      )
      .all() as Array<{
        id: unknown;
        name: unknown;
        created_at: unknown;
        updated_at: unknown;
        session_count: unknown;
      }>;
    return {
      projects: rows.map((row) => ({
        id: stringOr(row.id, ""),
        name: stringOr(row.name, ""),
        created_at: Math.round(numberOr(row.created_at, 0) * 1000),
        updated_at: Math.round(numberOr(row.updated_at, 0) * 1000),
        session_count: numberOr(row.session_count, 0),
      })),
    };
  } catch {
    return { projects: [] };
  } finally {
    db?.close();
  }
}

function readDevSessionUiMap() {
  const dbPath = path.join(lensDataHome(), "cache", "ui-cache.sqlite3");
  const rows = new Map<
    string,
    {
      title: unknown;
      project_id: unknown;
      archived_at: unknown;
    }
  >();
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const result = db
      .prepare(
        `
        SELECT session_id, title, project_id, archived_at
        FROM session_ui
        `,
      )
      .all() as Array<{
        session_id: unknown;
        title: unknown;
        project_id: unknown;
        archived_at: unknown;
      }>;
    for (const row of result) {
      if (typeof row.session_id !== "string" || !row.session_id) continue;
      rows.set(row.session_id, {
        title: row.title,
        project_id: row.project_id,
        archived_at: row.archived_at,
      });
    }
  } catch {
    // Plain browser dev should stay usable even before the cache DB exists.
  } finally {
    db?.close();
  }
  return rows;
}

type DevFileTreeNode = {
  name: string;
  path: string;
  is_dir: boolean;
  node_type?: "file" | "directory" | "overflow";
  size?: number;
  children?: DevFileTreeNode[];
  truncated?: boolean;
  overflow?: boolean;
  overflow_count?: number;
  synthetic?: boolean;
  error?: string;
};

const DEV_TREE_MAX_DEPTH = 6;
const DEV_TREE_MAX_CHILDREN = 240;
const DEV_FILE_MAX_BYTES = 2 * 1024 * 1024;
const DEV_HIDDEN_NAMES = new Set([
  ".git",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".venv",
  "dist",
  "node_modules",
  "target",
]);

function readDevFileManagerTree(sessionId: string | null) {
  const root = readDevSessionWorkspaceRoot(sessionId);
  return {
    tree: buildDevFileTree(root, 0),
    active_directory: root,
    working_dir: root,
  };
}

function readDevSessionWorkspaceRoot(sessionId: string | null): string {
  const sessionRoot =
    typeof sessionId === "string" && sessionId
      ? path.join(lensDataHome(), "sessions", path.basename(sessionId))
      : null;
  const scaffoldState = sessionRoot
    ? readJsonFile(path.join(sessionRoot, "scaffolds", "state.json"))
    : null;
  const scaffoldRecords = isRecord(scaffoldState)
    ? Object.values(scaffoldState)
    : Array.isArray(scaffoldState)
      ? scaffoldState
      : [];

  const candidates: unknown[] = [];
  for (const record of scaffoldRecords) {
    if (!isRecord(record)) continue;
    const state = isRecord(record.state) ? record.state : record;
    candidates.push(
      state.active_directory,
      state.working_dir,
      state.cwd,
      state.current_directory,
    );
  }
  candidates.push(process.env.LENS_WORKSPACE_ROOT, process.cwd(), os.homedir());

  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate) continue;
    const resolved = path.resolve(candidate);
    try {
      if (fs.statSync(resolved).isDirectory()) return resolved;
    } catch {
      // Keep walking the workspace candidates.
    }
  }
  return process.cwd();
}

function buildDevFileTree(root: string, depth: number): DevFileTreeNode {
  const name = path.basename(root) || root;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(root);
  } catch (error) {
    return {
      name,
      path: root,
      is_dir: false,
      node_type: "file",
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (!stat.isDirectory()) {
    return {
      name,
      path: root,
      is_dir: false,
      node_type: "file",
      size: stat.size,
    };
  }

  const node: DevFileTreeNode = {
    name,
    path: root,
    is_dir: true,
    node_type: "directory",
    children: [],
  };
  if (depth >= DEV_TREE_MAX_DEPTH) {
    node.truncated = true;
    return node;
  }

  try {
    const entries = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => !DEV_HIDDEN_NAMES.has(entry.name))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) {
          return a.isDirectory() ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      });
    const visible = entries.slice(0, DEV_TREE_MAX_CHILDREN);
    node.children = visible.map((entry) =>
      buildDevFileTree(path.join(root, entry.name), depth + 1),
    );
    const hiddenCount = entries.length - visible.length;
    if (hiddenCount > 0) {
      node.children.push({
        name: `... ${hiddenCount} more`,
        path: "",
        is_dir: false,
        node_type: "overflow",
        overflow: true,
        overflow_count: hiddenCount,
        synthetic: true,
      });
    }
  } catch (error) {
    node.error = error instanceof Error ? error.message : String(error);
  }
  return node;
}

function readDevWorkspaceFile(rawPath: string | null, rawCwd: string | null) {
  if (!rawPath) {
    throw new Error("missing path");
  }
  const cwd = rawCwd ? path.resolve(rawCwd) : process.cwd();
  const resolved = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(cwd, rawPath);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`${resolved} is not a file`);
  }
  const buffer = fs.readFileSync(resolved);
  const truncated = buffer.length > DEV_FILE_MAX_BYTES;
  const slice = truncated ? buffer.subarray(0, DEV_FILE_MAX_BYTES) : buffer;
  const binary = slice.includes(0);
  const contents = binary ? "" : slice.toString("utf8");
  return {
    path: resolved,
    contents,
    lines: contents.length === 0 ? 0 : contents.split(/\r\n|\r|\n/).length,
    tokens: contents.trim() ? contents.trim().split(/\s+/).length : 0,
    size_bytes: stat.size,
    truncated,
    binary,
  };
}

function readDevSqlCacheList(
  sessionId: string,
  sessionTable: string,
  itemTable: string,
) {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return null;
  const dbPath = path.join(lensDataHome(), "cache", "ui-cache.sqlite3");
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const exists = db
      .prepare(`SELECT 1 FROM ${sessionTable} WHERE session_id = ?`)
      .get(sessionId);
    if (!exists) return null;
    const rows = db
      .prepare(
        `SELECT payload_json FROM ${itemTable} WHERE session_id = ? ORDER BY ordinal ASC`,
      )
      .all(sessionId) as Array<{ payload_json: string }>;
    return rows
      .map((row) => parseJsonObject(row.payload_json))
      .filter((item): item is Record<string, unknown> => item != null);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function readDevToolTimelineEvents(
  sessionId: string,
  afterSeq: number,
  limit: number,
) {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return { events: [] };
  const dbPath = path.join(lensDataHome(), "cache", "session-events.sqlite3");
  const clampedLimit = Math.max(1, Math.min(2000, Math.trunc(limit || 500)));
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `
        SELECT
          id,
          event_id,
          session_id,
          seq,
          kind,
          turn_id,
          cycle_id,
          timestamp_ms,
          payload_json
        FROM session_events
        WHERE session_id = ?
          AND seq > ?
          AND kind IN (
            'user_message',
            'assistant_message',
            'tool_start',
            'tool_end',
            'tool_error'
          )
        ORDER BY seq ASC
        LIMIT ?
        `,
      )
      .all(sessionId, Math.trunc(afterSeq || 0), clampedLimit) as Array<{
        id: unknown;
        event_id: unknown;
        session_id: unknown;
        seq: unknown;
        kind: unknown;
        turn_id: unknown;
        cycle_id: unknown;
        timestamp_ms: unknown;
        payload_json: string;
      }>;
    return {
      events: rows.map((row) => ({
        id: numberOr(row.id, 0),
        event_id: stringOr(row.event_id, ""),
        session_id: stringOr(row.session_id, ""),
        seq: numberOr(row.seq, 0),
        kind: stringOr(row.kind, ""),
        turn_id: typeof row.turn_id === "string" ? row.turn_id : null,
        cycle_id: typeof row.cycle_id === "string" ? row.cycle_id : null,
        timestamp_ms: numberOr(row.timestamp_ms, 0),
        payload: parseJsonObject(row.payload_json) ?? {},
      })),
    };
  } catch {
    return { events: [] };
  } finally {
    db?.close();
  }
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function profilesRoot(): string {
  return path.join(lensDataHome(), "profiles");
}

interface DevProfileBundle {
  id: string;
  name: string;
  provider: string;
  scaffold_profile_id: string | null;
  instructions: string;
  scaffolds: string[];
  scaffold_configs: Record<string, unknown>;
  call_mode: string;
  agent_settings: Record<string, unknown>;
  builtin: boolean;
  created_at: number;
  updated_at: number;
}

function currentProfileRoot(): string {
  return path.join(lensDataHome(), "current");
}

function lensStatePath(): string {
  return path.join(lensDataHome(), "state.json");
}

function readProfileFromDir(profileDir: string): DevProfileBundle | null {
  const data = readJsonFile(path.join(profileDir, "profile.json"));
  if (!isRecord(data)) return null;
  const instructionsPath = path.join(profileDir, "instructions.md");
  let instructions = "";
  try {
    instructions = fs.readFileSync(instructionsPath, "utf8");
  } catch {
    // Older / empty profiles may not have instructions yet.
  }
  return normalizeProfileBundle({ ...data, instructions });
}

function normalizeProfileBundle(profile: Record<string, unknown>) {
  return {
    id: stringOr(profile.id, ""),
    name: stringOr(profile.name, "(unnamed)"),
    provider: stringOr(profile.provider, ""),
    scaffold_profile_id:
      typeof profile.scaffold_profile_id === "string"
        ? profile.scaffold_profile_id
        : null,
    instructions: stringOr(profile.instructions, ""),
    scaffolds: Array.isArray(profile.scaffolds)
      ? profile.scaffolds.filter((item): item is string => typeof item === "string")
      : [],
    scaffold_configs: isRecord(profile.scaffold_configs)
      ? profile.scaffold_configs
      : {},
    call_mode: stringOr(profile.call_mode, "acall"),
    agent_settings: isRecord(profile.agent_settings)
      ? profile.agent_settings
      : {},
    builtin: Boolean(profile.builtin),
    created_at: numberOr(profile.created_at, 0),
    updated_at: numberOr(profile.updated_at, 0),
  };
}

function profileMeta(profile: ReturnType<typeof normalizeProfileBundle>) {
  return {
    id: profile.id,
    name: profile.name,
    provider: profile.provider,
    scaffold_profile_id: profile.scaffold_profile_id,
    scaffolds: profile.scaffolds,
    created_at: profile.created_at,
    updated_at: profile.updated_at,
  };
}

function readDevProfiles() {
  const profiles = [];
  try {
    for (const entry of fs.readdirSync(profilesRoot(), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const profile = readProfileFromDir(path.join(profilesRoot(), entry.name));
      if (!profile) continue;
      profiles.push(profileMeta(profile));
    }
  } catch {
    // Keep the endpoint shape stable for the frontend.
  }
  profiles.sort((a, b) => b.updated_at - a.updated_at);
  return { profiles };
}

function readDevProfile(profileId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(profileId)) return null;
  return readProfileFromDir(path.join(profilesRoot(), profileId));
}

function readActiveProfileId() {
  const state = readJsonFile(lensStatePath());
  const profileId = isRecord(state) ? state.active_profile_id : null;
  if (typeof profileId === "string" && readDevProfile(profileId)) {
    return profileId;
  }
  return "default";
}

function readDevActiveProfile() {
  const profileId = readActiveProfileId();
  const bundle = readDevProfile(profileId) ?? readDevProfile("default");
  if (!bundle) {
    return { error: "no active profile and default profile missing" };
  }
  return { profile_id: profileId, bundle };
}

function writeJsonFile(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
}

function writeCurrentProfile(profileId: string, bundle: DevProfileBundle) {
  const currentRoot = currentProfileRoot();
  const { instructions, ...payload } = {
    ...bundle,
    id: profileId,
    source_profile_id: profileId,
  };
  fs.mkdirSync(currentRoot, { recursive: true });
  writeJsonFile(path.join(currentRoot, "profile.json"), payload);
  fs.writeFileSync(path.join(currentRoot, "instructions.md"), instructions);
}

function applyDevProfile(profileId: string) {
  const bundle = readDevProfile(profileId);
  if (!bundle) return { error: "profile not found" };
  const state = readJsonFile(lensStatePath());
  writeJsonFile(lensStatePath(), {
    ...(isRecord(state) ? state : {}),
    active_profile_id: profileId,
  });
  writeCurrentProfile(profileId, bundle);
  return {
    agent_id: "",
    provider: bundle.provider,
    scaffolds: bundle.scaffolds,
    session_id: null,
    active_task_id: null,
    running: false,
    snapshot: {
      episode: 0,
      scaffolds: [],
      history: [],
      active: null,
      provider: bundle.provider,
      messages: [],
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
