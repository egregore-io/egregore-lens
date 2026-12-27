import { existsSync } from "node:fs";
import path from "node:path";
import { PROJECTS_SUBJECT, type ProjectMemberInput } from "@/projects/core/schema";
import type { ProjectService } from "@/projects/core/service";
import type { LensStoreTransport, LensWriteOp } from "@/threads/storage/transport";
import {
  fingerprintParts,
  runCoreTakeover,
  type CoreTakeoverReport,
  type LegacyTakeoverKind,
  type UnreadableLegacyItem,
} from "./coreTakeover";

export interface LegacyProjectSnapshot {
  readonly id: string;
  readonly name: string;
  readonly picture: string | null;
  readonly folder: string | null;
  readonly members: readonly ProjectMemberInput[];
  readonly enabledPlugins: readonly string[];
}

export interface TakeoverReport {
  readonly scanned: number;
  readonly imported: number;
  readonly skipped: number;
  readonly dbFound: boolean;
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function extractEnabledPlugins(meta: Record<string, unknown>): string[] {
  const candidates = meta.enabledPlugins ?? meta.enabled_plugins ?? meta.plugins;
  if (!Array.isArray(candidates)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of candidates) {
    if (typeof item !== "string") continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function resolveLegacyProjectsDbPath(dataHome: string): string | null {
  const candidates = [
    path.join(dataHome, "cache", "ui-cache.sqlite3"),
    path.join(dataHome, "ui_cache.db"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Read existing projects from `cache/ui-cache.sqlite3` (or legacy `ui_cache.db`) strictly read-only.
 * Never opens the database for writing; leaves the legacy store untouched as the way back.
 */
export function readLegacyProjectsFromDataHome(dataHome: string): {
  dbFound: boolean;
  projects: LegacyProjectSnapshot[];
} {
  const dbPath = resolveLegacyProjectsDbPath(dataHome);
  if (!dbPath) {
    return { dbFound: false, projects: [] };
  }

  let db: {
    prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[] };
    close(): void;
  } | null = null;

  try {
    // Use Node's built-in read-only SQLite driver (Node 22.13+/24).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require("node:sqlite") as {
      DatabaseSync: new (
        location: string,
        options?: { readOnly?: boolean },
      ) => {
        prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[] };
        close(): void;
      };
    };
    db = new DatabaseSync(dbPath, { readOnly: true });

    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map(row => String(row.name ?? "")),
    );
    if (!tables.has("projects")) {
      return { dbFound: true, projects: [] };
    }

    const projectRows = db
      .prepare("SELECT id, name, icon, metadata_json FROM projects ORDER BY created_at ASC")
      .all();

    const foldersByProject = new Map<string, string>();
    if (tables.has("project_resources")) {
      const resourceRows = db
        .prepare(
          "SELECT project_id, path, role FROM project_resources WHERE kind = 'folder' AND path IS NOT NULL AND path != '' ORDER BY CASE WHEN role = 'internal' THEN 1 ELSE 0 END, created_at ASC",
        )
        .all();
      for (const row of resourceRows) {
        const pid = String(row.project_id ?? "").trim();
        const folderPath = String(row.path ?? "").trim();
        if (pid && folderPath && !foldersByProject.has(pid)) {
          foldersByProject.set(pid, folderPath);
        }
      }
    }

    const membersByProject = new Map<string, ProjectMemberInput[]>();
    if (tables.has("project_runtime_links")) {
      const linkCols = new Set(
        db
          .prepare("PRAGMA table_info(project_runtime_links)")
          .all()
          .map(row => String(row.name ?? "")),
      );
      const idCol = linkCols.has("agent_id")
        ? "agent_id"
        : linkCols.has("target_id")
          ? "target_id"
          : linkCols.has("member_id")
            ? "member_id"
            : null;
      const roleCol = linkCols.has("role") ? "role" : null;
      if (idCol) {
        const sql = roleCol
          ? `SELECT project_id, ${idCol} AS member_id, ${roleCol} AS role FROM project_runtime_links`
          : `SELECT project_id, ${idCol} AS member_id FROM project_runtime_links`;
        const linkRows = db.prepare(sql).all();
        for (const row of linkRows) {
          const pid = String(row.project_id ?? "").trim();
          const mid = String(row.member_id ?? "").trim();
          if (!pid || !mid) continue;
          const list = membersByProject.get(pid) ?? [];
          if (list.some(m => m.id === mid)) continue;
          const role = typeof row.role === "string" && row.role.trim() ? row.role.trim() : "member";
          list.push({ id: mid, kind: "agent", role });
          membersByProject.set(pid, list);
        }
      }
    }

    const projects: LegacyProjectSnapshot[] = [];
    for (const row of projectRows) {
      const id = String(row.id ?? "").trim();
      const name = String(row.name ?? "").trim();
      if (!id || !name) continue;
      const picture = typeof row.icon === "string" && row.icon.trim() ? row.icon.trim() : null;
      const meta = parseJsonObject(row.metadata_json);
      const folder = foldersByProject.get(id) ?? null;
      const members = membersByProject.get(id) ?? [];
      const enabledPlugins = extractEnabledPlugins(meta);
      projects.push({ id, name, picture, folder, members, enabledPlugins });
    }
    return { dbFound: true, projects };
  } catch {
    return { dbFound: true, projects: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on read-only handle
    }
  }
}

export const legacyProjectsTakeoverKind: LegacyTakeoverKind<LegacyProjectSnapshot[]> = {
  kind: "projects",
  subject: PROJECTS_SUBJECT,
  readLegacy(dataHome: string) {
    const { dbFound, projects } = readLegacyProjectsFromDataHome(dataHome);
    const unreadable: UnreadableLegacyItem[] = [];
    if (!dbFound || projects.length === 0) {
      return { found: false, fingerprint: "", data: [], unreadable };
    }
    const sorted = [...projects].sort((a, b) => a.id.localeCompare(b.id));
    const fingerprint = fingerprintParts(sorted.map((p) => JSON.stringify(p)));
    return { found: true, fingerprint, data: sorted, unreadable };
  },
  toOps(projects, { nowMs }) {
    const ops: LensWriteOp[] = [];
    for (const p of projects) {
      ops.push({
        table: "projects",
        op: "upsert",
        conflictColumns: ["id"],
        row: {
          id: p.id,
          name: p.name,
          picture: p.picture,
          folder: p.folder,
          version: 1,
          created_at: nowMs,
          updated_at: nowMs,
        },
      });
      for (const m of p.members) {
        ops.push({
          table: "project_members",
          op: "upsert",
          conflictColumns: ["project_id", "member_id"],
          row: {
            project_id: p.id,
            member_id: m.id,
            kind: m.kind,
            role: m.role,
            added_at: nowMs,
          },
        });
      }
      for (const pluginId of p.enabledPlugins) {
        ops.push({
          table: "project_plugins",
          op: "upsert",
          conflictColumns: ["project_id", "plugin_id"],
          row: {
            project_id: p.id,
            plugin_id: pluginId,
            enabled_at: nowMs,
          },
        });
      }
    }
    return { ops, importedCount: projects.length };
  },
};

/**
 * Atomic single-batch takeover of existing projects into the core bridge store via `runCoreTakeover`.
 * Preserves exact original project IDs and records the fingerprint mark in `core_takeover_marks`.
 */
export async function takeoverLegacyProjectsAtomic(
  dataHome: string,
  transport: LensStoreTransport,
): Promise<CoreTakeoverReport> {
  return runCoreTakeover(transport, dataHome, legacyProjectsTakeoverKind);
}

/**
 * One-time idempotent takeover of existing projects into the core bridge store.
 * Preserves the exact original project IDs so tickets, pages, plans, and chats keep pointing to them.
 */
export async function takeoverLegacyProjects(
  dataHome: string,
  service: ProjectService,
): Promise<TakeoverReport> {
  const { dbFound, projects } = readLegacyProjectsFromDataHome(dataHome);
  if (!dbFound || projects.length === 0) {
    return { scanned: 0, imported: 0, skipped: 0, dbFound };
  }

  const existing = await service.listProjects();
  const existingIds = new Set(existing.map(p => p.id));

  let imported = 0;
  let skipped = 0;
  for (const legacy of projects) {
    if (existingIds.has(legacy.id)) {
      skipped += 1;
      continue;
    }
    await service.createProject({
      id: legacy.id,
      name: legacy.name,
      picture: legacy.picture,
      folder: legacy.folder,
      members: legacy.members,
      enabledPlugins: legacy.enabledPlugins,
      mutationId: `takeover:project:${legacy.id}`,
    });
    existingIds.add(legacy.id);
    imported += 1;
  }

  return { scanned: projects.length, imported, skipped, dbFound };
}
