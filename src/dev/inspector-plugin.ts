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
      server.middlewares.use("/__lens/cache/messages", (req, res) => {
        if (req.method !== "GET") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        const sessionId = path.basename(req.url ?? "").replace(/\.json$/, "");
        writeJson(res, readDevMessageCache(sessionId));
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
      server.middlewares.use("/__lens/cache/tool-calls", (req, res) => {
        if (req.method !== "GET") {
          res.statusCode = 405;
          res.end("method not allowed");
          return;
        }
        const sessionId = path.basename(req.url ?? "").replace(/\.json$/, "");
        writeJson(res, {
          tool_calls: readDevSqlCacheList(
            sessionId,
            "tool_call_sessions",
            "tool_calls",
          ),
        });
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
  const sessions = [];
  try {
    for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const meta = readJsonFile(path.join(sessionsRoot, entry.name, "meta.json"));
      if (!isRecord(meta) || !meta.provider) continue;
      sessions.push({
        id: entry.name,
        title: stringOr(meta.title, entry.name.slice(0, 8)),
        provider: stringOr(meta.provider, "?"),
        scaffolds: Array.isArray(meta.scaffolds) ? meta.scaffolds : [],
        created_at: numberOr(meta.created_at, 0),
        updated_at: numberOr(meta.updated_at, 0),
        is_current: false,
        is_running: false,
        active_task_id: null,
        hydration_state: null,
      });
    }
  } catch {
    // Keep the endpoint shape stable; the frontend will render an empty
    // list instead of throwing during plain-browser development.
  }
  sessions.sort((a, b) => b.updated_at - a.updated_at);
  return { sessions, current_session_id: null };
}

function readDevMessageCache(sessionId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return { messages: null };
  const cachePath = path.join(lensDataHome(), "cache", "messages", `${sessionId}.json`);
  const messages = readJsonFile(cachePath);
  return { messages: Array.isArray(messages) ? messages : null };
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
