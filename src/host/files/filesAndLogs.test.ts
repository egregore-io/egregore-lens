import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CoreFileEditor, createCoreFilesService } from "./index";
import { createCoreLogsService } from "../logs";
import {
  buildNexusFacetsSql,
  buildNexusSearchSql,
  explainNexusQueryPlan,
} from "../logs/nexusLogsDb";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createIndexedLogsDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE log_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      v INTEGER NOT NULL DEFAULT 1,
      ts_ms INTEGER NOT NULL,
      ts TEXT NOT NULL,
      level TEXT NOT NULL,
      level_rank INTEGER NOT NULL DEFAULT 20,
      component TEXT NOT NULL,
      event TEXT NOT NULL,
      summary TEXT NOT NULL,
      outcome TEXT,
      trace_id TEXT,
      node TEXT NOT NULL,
      agent TEXT,
      session_id TEXT,
      client_message_id TEXT,
      duration_ms INTEGER,
      error_json TEXT,
      data_json TEXT
    );
    CREATE INDEX idx_log_events_ts ON log_events (ts_ms DESC, id DESC);
    CREATE INDEX idx_log_events_trace ON log_events (trace_id, ts_ms);
    CREATE INDEX idx_log_events_agent ON log_events (agent, ts_ms DESC);
    CREATE INDEX idx_log_events_event ON log_events (event, ts_ms DESC);
    CREATE INDEX idx_log_events_level ON log_events (level_rank, ts_ms DESC);
    CREATE INDEX idx_log_events_component ON log_events (component, ts_ms DESC);
  `);
  const nowMs = Date.now();
  const recentIso = new Date(nowMs - 5 * 60_000).toISOString();
  const oldIso = new Date(nowMs - 5 * 3600_000).toISOString();
  const insert = db.prepare(`
    INSERT INTO log_events (v, ts_ms, ts, level, level_rank, component, event, summary, outcome, trace_id, node, agent, session_id, duration_ms)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local', ?, ?, 42)
  `);
  insert.run(nowMs - 5 * 60_000, recentIso, "warn", 30, "daemon", "agent.switch", "switched to headless", "ok", "tr-recent", "a_1", "s_1");
  insert.run(nowMs - 5 * 3600_000, oldIso, "error", 40, "gateway", "ws.drop", "stale event outside 1h window", "fail", "tr-old", "a_2", "s_2");
  db.close();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    // Restore permissions in case a test made a dir read-only
    try {
      fs.chmodSync(dir, 0o755);
    } catch {
      // ignore
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("core files service", () => {
  it("never publishes an empty upload for a staged presentation save", async () => {
    const root = makeTempDir("lens-core-slides-");
    const deck = path.join(root, "presentation.pptx");
    const original = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x0a, 0x1a]);
    fs.writeFileSync(deck, original);
    const files = createCoreFilesService({ defaultCwd: root });
    const upload = await files.invoke("workspace.begin_binary_file_edit", { path: deck }) as { grant_id: string };
    const result = await files.invoke("workspace.save_staged_binary_file_edit", {
      path: deck,
      grant_id: upload.grant_id,
      staged_path: path.join(root, "staged.pptx"),
      action_id: "save-deck",
      confirmed: true,
    });
    expect(fs.readFileSync(deck)).toEqual(original);
    expect(result).toMatchObject({ status: "refused", written: false });
    await expect(files.invoke("workspace.begin_staged_binary_file_edit", { path: deck }))
      .resolves.toMatchObject({ editable: false, grant_id: null });
  });


  it("lists workspace tree, hides build directories, and reads text and binary files", async () => {
    const root = makeTempDir("lens-core-files-");
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.mkdirSync(path.join(root, "src"));
    const textPath = path.join(root, "src", "hello.txt");
    const binPath = path.join(root, "src", "blob.bin");
    fs.writeFileSync(textPath, "alpha\nbeta\n", "utf8");
    fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x01]));

    const files = createCoreFilesService({ defaultCwd: root });
    expect(files.handles("workspace.read_workspace_tree")).toBe(true);

    const tree = (await files.invoke("workspace.read_workspace_tree", { path: root })) as {
      root: { hidden_child_names?: string[]; children?: Array<{ name: string; children?: Array<{ name: string }> }> };
    };
    expect(tree.root.hidden_child_names).toEqual(["node_modules"]);
    const srcNode = tree.root.children?.find((c) => c.name === "src");
    expect(srcNode?.children?.map((c) => c.name)).toEqual(["blob.bin", "hello.txt"]);

    const textRes = (await files.invoke("workspace.read_workspace_file", { path: textPath })) as {
      contents: string;
      lines: number;
      binary: boolean;
      content_hash: string | null;
    };
    expect(textRes.binary).toBe(false);
    expect(textRes.contents).toBe("alpha\nbeta\n");
    expect(textRes.lines).toBe(3);
    expect(textRes.content_hash).toMatch(/^sha256:/);

    const binRes = (await files.invoke("workspace.read_workspace_file", { path: binPath })) as {
      binary: boolean;
      contents: string;
    };
    expect(binRes.binary).toBe(true);
    expect(binRes.contents).toBe("");
  });

  it("gives out the pieces of a PDF or a video and of no other file", async () => {
    const root = makeTempDir("lens-core-previews-");
    const files = createCoreFilesService({ defaultCwd: root });
    const put = (name: string, bytes: Buffer) => { const at = path.join(root, name); fs.writeFileSync(at, bytes); return at; };
    const piece = (at: string, offset = 0, length = 8) =>
      files.invoke("workspace.read_binary_file_chunk", { path: at, offset, length, cwd: null });
    const pdf = put("plan.pdf", Buffer.from("%PDF-1.7 synthetic"));
    expect(await piece(pdf)).toMatchObject({ data_base64: Buffer.from("%PDF-1.7").toString("base64"), total_bytes: 18, eof: false });
    expect(await piece(pdf, 8, 99)).toMatchObject({ data_base64: Buffer.from(" synthetic").toString("base64"), size_bytes: 10, eof: true });
    const film = put("clip.mp4", Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(2 * 1024 * 1024)]));
    expect(await piece(film, 0, 9 * 1024 * 1024)).toMatchObject({ size_bytes: 1024 * 1024, eof: false });
    for (const other of [put("data.db", Buffer.from("SQLite format 3\0")), put("key.pdf", Buffer.from("PRIVATE KEY synthetic")), put("empty.pdf", Buffer.alloc(0))]) {
      await expect(piece(other)).rejects.toThrow("Only PDF and video files");
    }
    fs.truncateSync(pdf, 50 * 1024 * 1024 + 1);
    await expect(piece(pdf)).rejects.toThrow("50 MiB");
  });

  it("supports atomic text edit, action replay, exclusive create, and safe rename", async () => {
    const root = makeTempDir("lens-core-edit-");
    const files = createCoreFilesService({ defaultCwd: root });

    const created = (await files.invoke("workspace.create_workspace_file", {
      folder: root,
      name: "notes.md",
    })) as { status: string; path: string };
    expect(created.status).toBe("created");

    const dup = (await files.invoke("workspace.create_workspace_file", {
      folder: root,
      name: "notes.md",
    })) as { status: string };
    expect(dup.status).toBe("exists");

    fs.writeFileSync(created.path, "line 1\n", "utf8");
    const begin = (await files.invoke("workspace.begin_file_edit", { path: created.path })) as {
      editable: boolean;
      grant_id: string;
      text: string;
    };
    expect(begin.editable).toBe(true);
    expect(begin.text).toBe("line 1\n");

    const saved = (await files.invoke("workspace.save_file_edit", {
      grant_id: begin.grant_id,
      path: created.path,
      content: "line 1\nline 2\n",
      action_id: "act-1",
      confirmed: true,
    })) as { status: string; replayed: boolean };
    expect(saved.status).toBe("saved");
    expect(saved.replayed).toBe(false);
    expect(fs.readFileSync(created.path, "utf8")).toBe("line 1\nline 2\n");

    const replayed = (await files.invoke("workspace.save_file_edit", {
      grant_id: begin.grant_id,
      path: created.path,
      content: "line 1\nline 2\n",
      action_id: "act-1",
      confirmed: true,
    })) as { status: string; replayed: boolean };
    expect(replayed.status).toBe("saved");
    expect(replayed.replayed).toBe(true);

    const other = path.join(root, "taken.md");
    fs.writeFileSync(other, "keep me", "utf8");
    const blocked = (await files.invoke("workspace.rename_workspace_file", {
      path: created.path,
      name: "taken.md",
    })) as { status: string };
    expect(blocked.status).toBe("exists");
    expect(fs.readFileSync(other, "utf8")).toBe("keep me");

    const renamed = (await files.invoke("workspace.rename_workspace_file", {
      path: created.path,
      name: "renamed.md",
    })) as { status: string; path: string };
    expect(renamed.status).toBe("renamed");
    expect(fs.existsSync(created.path)).toBe(false);
    expect(fs.readFileSync(renamed.path, "utf8")).toBe("line 1\nline 2\n");
  });

  it("refuses stale edit when file changed in between and keeps disk content intact", () => {
    const root = makeTempDir("lens-edit-stale-");
    const filePath = path.join(root, "doc.txt");
    fs.writeFileSync(filePath, "original\n", "utf8");
    const editor = new CoreFileEditor(root);
    const begin = editor.beginTextEdit({ path: filePath });
    expect(begin.editable).toBe(true);

    fs.writeFileSync(filePath, "changed externally\n", "utf8");
    const res = editor.saveTextEdit({
      grant_id: begin.grant_id!,
      path: filePath,
      content: "stale write\n",
      action_id: "a1",
      confirmed: true,
    });
    expect(res.status).toBe("refused");
    expect(res.refusal).toBe("stale");
    expect(res.written).toBe(false);
    expect(fs.readFileSync(filePath, "utf8")).toBe("changed externally\n");
  });

  it("refuses edit when target file is deleted in between", () => {
    const root = makeTempDir("lens-edit-missing-");
    const filePath = path.join(root, "vanished.txt");
    fs.writeFileSync(filePath, "hello\n", "utf8");
    const editor = new CoreFileEditor(root);
    const begin = editor.beginTextEdit({ path: filePath });
    fs.unlinkSync(filePath);

    const res = editor.saveTextEdit({
      grant_id: begin.grant_id!,
      path: filePath,
      content: "new\n",
      action_id: "a1",
      confirmed: true,
    });
    expect(res.status).toBe("refused");
    expect(res.refusal).toBe("target_missing");
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it("keeps original file whole and leaves no temp file when folder has no write permission", () => {
    const root = makeTempDir("lens-edit-eacces-");
    const filePath = path.join(root, "protected.txt");
    fs.writeFileSync(filePath, "precious data\n", "utf8");
    const editor = new CoreFileEditor(root);
    const begin = editor.beginTextEdit({ path: filePath });
    expect(begin.editable).toBe(true);

    fs.chmodSync(root, 0o555);
    try {
      const res = editor.saveTextEdit({
        grant_id: begin.grant_id!,
        path: filePath,
        content: "attempted overwrite\n",
        action_id: "a1",
        confirmed: true,
      });
      expect(res.status).toBe("failed");
      expect(res.written).toBe(false);
    } finally {
      fs.chmodSync(root, 0o755);
    }
    expect(fs.readFileSync(filePath, "utf8")).toBe("precious data\n");
    expect(fs.readdirSync(root)).toEqual(["protected.txt"]);
  });

  it("keeps original file whole and cleans up temp file when write fails mid-stream (ENOSPC / crash)", () => {
    const root = makeTempDir("lens-edit-enospc-");
    const filePath = path.join(root, "important.txt");
    fs.writeFileSync(filePath, "complete original content\n", "utf8");

    const editor = new CoreFileEditor(root, (fd, data) => {
      // Simulate partial write followed by disk full (ENOSPC)
      fs.writeSync(fd, data.subarray(0, 4));
      const err = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
      err.code = "ENOSPC";
      throw err;
    });
    const begin = editor.beginTextEdit({ path: filePath });
    expect(begin.editable).toBe(true);

    const res = editor.saveTextEdit({
      grant_id: begin.grant_id!,
      path: filePath,
      content: "replacement that runs out of disk\n",
      action_id: "a1",
      confirmed: true,
    });
    expect(res.status).toBe("failed");
    expect(res.written).toBe(false);
    expect(res.message).toContain("ENOSPC");
    expect(fs.readFileSync(filePath, "utf8")).toBe("complete original content\n");
    expect(fs.readdirSync(root)).toEqual(["important.txt"]);
  });

  it("refuses binary, invalid UTF-8, oversized, and unconfirmed edits without modifying disk", () => {
    const root = makeTempDir("lens-edit-guards-");
    const editor = new CoreFileEditor(root);

    const binPath = path.join(root, "bin.dat");
    fs.writeFileSync(binPath, Buffer.from([1, 2, 0, 3]));
    expect(editor.beginTextEdit({ path: binPath }).editable).toBe(false);

    const badUtf8 = path.join(root, "bad.txt");
    fs.writeFileSync(badUtf8, Buffer.from([0xff, 0xfe, 0xfd]));
    expect(editor.beginTextEdit({ path: badUtf8 }).editable).toBe(false);

    const okPath = path.join(root, "ok.txt");
    fs.writeFileSync(okPath, "untouched", "utf8");
    const begin = editor.beginTextEdit({ path: okPath });
    const unconfirmed = editor.saveTextEdit({
      grant_id: begin.grant_id!,
      path: okPath,
      content: "should not save",
      action_id: "a1",
      confirmed: false,
    });
    expect(unconfirmed.status).toBe("refused");
    expect(fs.readFileSync(okPath, "utf8")).toBe("untouched");
  });
});

describe("core logs service", () => {
  it("uses SQLite indexes (never full-table SCAN), enforces default 1h window, merges local NDJSON, and disables Python ONNX", async () => {
    const nexusHome = makeTempDir("lens-nexus-home-");
    const logsRoot = makeTempDir("lens-logs-root-");
    const nexusLogsDir = path.join(nexusHome, "logs");
    fs.mkdirSync(nexusLogsDir, { recursive: true });
    const dbPath = path.join(nexusLogsDir, "logs.db");
    createIndexedLogsDb(dbPath);

    // Verify EXPLAIN QUERY PLAN uses indexes and never scans the whole table
    const searchQuery = buildNexusSearchSql({ dbPath, limit: 50 });
    const searchPlan = explainNexusQueryPlan(dbPath, searchQuery.sql, searchQuery.params);
    expect(searchPlan.some((line) => line.includes("USING INDEX"))).toBe(true);
    expect(searchPlan.some((line) => /\bSCAN\s+log_events\b/.test(line))).toBe(false);

    const facetsQuery = buildNexusFacetsSql({});
    const facetsPlan = explainNexusQueryPlan(dbPath, facetsQuery.sql, facetsQuery.params);
    expect(facetsPlan.some((line) => line.includes("USING INDEX"))).toBe(true);
    expect(facetsPlan.some((line) => /\bSCAN\s+log_events\b/.test(line))).toBe(false);

    const logs = createCoreLogsService({ logsRoot, nexusHome });
    const appended = (await logs.invoke("logs.append_interactions", {
      entries: [{ kind: "click", component: "toolbar", text: "secret user text" }],
    })) as { appended: number; path: string };
    expect(appended.appended).toBe(1);
    expect(fs.readFileSync(appended.path, "utf8")).not.toContain("secret user text");

    // Default 1h window excludes the 5-hour-old event
    const searchRes = (await logs.invoke("logs.search", { pattern: "headless|stale|toolbar", limit: 20 })) as {
      lines: Array<{ source_id: string; message: string }>;
      truncated: boolean;
    };
    expect(searchRes.truncated).toBe(false);
    expect(searchRes.lines.map((l) => l.source_id)).toEqual(["nexus", "lens_interactions"]);
    expect(searchRes.lines.some((l) => l.message.includes("stale event"))).toBe(false);

    const facets = (await logs.invoke("logs.facets", {})) as {
      sources: string[];
      components: string[];
      levels: string[];
    };
    expect(facets.sources).toContain("nexus");
    expect(facets.sources).toContain("lens_interactions");
    expect(facets.components).toContain("daemon");
    expect(facets.levels).toContain("WARN");

    const win = (await logs.invoke("logs.window", { source_id: "nexus", line_number: 1, before: 2, after: 2 })) as {
      lines: Array<{ id: string }>;
      error: string | null;
    };
    expect(win.error).toBeNull();
    expect(win.lines).toHaveLength(2);

    const semantic = (await logs.invoke("logs.semantic_search", { query: "headless" })) as {
      hits: unknown[];
      unavailable_reason: string;
    };
    expect(semantic.hits).toEqual([]);
    expect(semantic.unavailable_reason).toContain("pact-vector-search");
  });
});
