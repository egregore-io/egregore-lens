import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

type DatabaseSyncCtor = new (location: string, options?: { readOnly?: boolean }) => DatabaseSyncType;
let cachedDatabaseSync: DatabaseSyncCtor | null = null;

function loadDatabaseSync(): DatabaseSyncCtor {
  if (cachedDatabaseSync) return cachedDatabaseSync;
  // Lazy-load node:sqlite so a missing binding only degrades FTS search.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require("node:sqlite") as { DatabaseSync: DatabaseSyncCtor };
  cachedDatabaseSync = mod.DatabaseSync;
  return cachedDatabaseSync;
}

const SKIP_DIRS = new Set([
  ".git",
  ".pytest_cache",
  ".venv",
  "__pycache__",
  "dist",
  "graphify-out",
  "node_modules",
  "target",
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES_DEFAULT = 2000;
const MAX_HITS_DEFAULT = 200;

export interface WorkspaceTextHit {
  path: string;
  relativePath: string;
  lineNumber: number;
  column: number;
  line: string;
}

export interface WorkspaceTextSearchResult {
  hits: WorkspaceTextHit[];
  scannedFiles: number;
  truncated: boolean;
  error?: string | null;
}

/**
 * Pure lexical text search across a workspace directory.
 * Skips build/hidden directories, binary files, and files over 2 MiB.
 */
export function searchWorkspaceText(input: {
  root: string;
  query: string;
  caseSensitive?: boolean;
  regex?: boolean;
  maxHits?: number;
  maxFiles?: number;
  extensions?: string[];
}): WorkspaceTextSearchResult {
  const query = (input.query ?? "").trim();
  if (!query) return { hits: [], scannedFiles: 0, truncated: false };
  if (!fs.existsSync(input.root)) {
    return { hits: [], scannedFiles: 0, truncated: false, error: `Root folder does not exist: ${input.root}` };
  }

  let matcher: RegExp;
  try {
    const escaped = input.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    matcher = new RegExp(escaped, input.caseSensitive ? "" : "i");
  } catch (err) {
    return {
      hits: [],
      scannedFiles: 0,
      truncated: false,
      error: `Invalid search pattern: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const maxHits = Math.max(1, Math.min(input.maxHits ?? MAX_HITS_DEFAULT, 2000));
  const maxFiles = Math.max(1, Math.min(input.maxFiles ?? MAX_FILES_DEFAULT, 10_000));
  const extFilter = input.extensions?.length
    ? new Set(input.extensions.map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`)))
    : null;

  const hits: WorkspaceTextHit[] = [];
  let scannedFiles = 0;
  let truncated = false;
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(input.root);
  } catch {
    realRoot = path.resolve(input.root);
  }

  function walk(dir: string): void {
    if (truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (extFilter && !extFilter.has(path.extname(entry.name).toLowerCase())) continue;
      if (scannedFiles >= maxFiles) {
        truncated = true;
        return;
      }
      let st: fs.Stats;
      try {
        st = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (st.size > MAX_FILE_BYTES) continue;
      let buf: Buffer;
      try {
        buf = fs.readFileSync(fullPath);
      } catch {
        continue;
      }
      if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) continue;
      scannedFiles++;
      const lines = buf.toString("utf8").split(/\r?\n/);
      const rawRel = path.relative(realRoot, fullPath);
      const rel = process.platform === "win32" ? rawRel.replaceAll("\\", "/") : rawRel;
      for (let i = 0; i < lines.length; i++) {
        const match = matcher.exec(lines[i]);
        if (!match) continue;
        hits.push({
          path: fullPath,
          relativePath: rel,
          lineNumber: i + 1,
          column: match.index + 1,
          line: lines[i].slice(0, 400),
        });
        if (hits.length >= maxHits) {
          truncated = true;
          return;
        }
      }
    }
  }

  walk(realRoot);
  return { hits, scannedFiles, truncated };
}

export interface FtsDocument {
  id: string;
  title: string;
  body: string;
  scope?: string;
  labels?: string;
}

export interface FtsHit {
  id: string;
  title: string;
  scope: string;
  snippet: string;
  rank: number;
}

/**
 * Rebuildable SQLite FTS5 lexical search index using built-in node:sqlite (zero Python/ONNX).
 */
export class CoreFtsIndex {
  private readonly db: DatabaseSyncType;

  constructor(dbPath = ":memory:") {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    const DatabaseSync = loadDatabaseSync();
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec(`
      PRAGMA busy_timeout = 2000;
      CREATE TABLE IF NOT EXISTS fts_docs (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        labels TEXT NOT NULL DEFAULT ''
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS fts_passages USING fts5(title, body, labels);
    `);
  }

  upsert(doc: FtsDocument): void {
    const existing = this.db
      .prepare("SELECT rowid FROM fts_docs WHERE doc_id = ?")
      .get(doc.id) as { rowid?: number } | undefined;
    if (existing?.rowid != null) {
      this.db.prepare("DELETE FROM fts_passages WHERE rowid = ?").run(existing.rowid);
      this.db.prepare("DELETE FROM fts_docs WHERE rowid = ?").run(existing.rowid);
    }
    const inserted = this.db
      .prepare("INSERT INTO fts_docs (doc_id, scope, title, labels) VALUES (?, ?, ?, ?)")
      .run(doc.id, doc.scope ?? "", doc.title, doc.labels ?? "");
    this.db
      .prepare("INSERT INTO fts_passages (rowid, title, body, labels) VALUES (?, ?, ?, ?)")
      .run(inserted.lastInsertRowid, doc.title, doc.body, doc.labels ?? "");
  }

  remove(docId: string): void {
    const existing = this.db
      .prepare("SELECT rowid FROM fts_docs WHERE doc_id = ?")
      .get(docId) as { rowid?: number } | undefined;
    if (existing?.rowid != null) {
      this.db.prepare("DELETE FROM fts_passages WHERE rowid = ?").run(existing.rowid);
      this.db.prepare("DELETE FROM fts_docs WHERE rowid = ?").run(existing.rowid);
    }
  }

  search(query: string, options: { scope?: string; limit?: number } = {}): FtsHit[] {
    const tokens = query
      .trim()
      .split(/\s+/)
      .map((t) => t.replace(/["'*]/g, ""))
      .filter(Boolean);
    if (tokens.length === 0) return [];
    const matchExpr = tokens.map((t) => `"${t}"*`).join(" AND ");
    const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
    const scopeClause = options.scope ? "AND d.scope = ?" : "";
    const params: Array<string | number> = options.scope ? [matchExpr, options.scope, limit] : [matchExpr, limit];
    const rows = this.db
      .prepare(`
        SELECT d.doc_id, d.title, d.scope,
               snippet(fts_passages, 1, '[', ']', '…', 20) AS snippet,
               bm25(fts_passages) AS rank
        FROM fts_passages
        JOIN fts_docs d ON d.rowid = fts_passages.rowid
        WHERE fts_passages MATCH ?
        ${scopeClause}
        ORDER BY rank ASC
        LIMIT ?
      `)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.doc_id ?? ""),
      title: String(r.title ?? ""),
      scope: String(r.scope ?? ""),
      snippet: String(r.snippet ?? ""),
      rank: Number(r.rank ?? 0),
    }));
  }

  close(): void {
    this.db.close();
  }
}
