"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createCoreIoClient, TOO_MUCH_MESSAGE } = require("./coreIoClient.cjs");

test("coreIoClient runs log and file reads off the main thread, cancels superseded searches, and enforces timeout", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lens-io-worker-"));
  const nexusHome = path.join(root, "nexus");
  const logsRoot = path.join(root, "lens-logs");
  fs.mkdirSync(path.join(nexusHome, "logs"), { recursive: true });
  fs.mkdirSync(logsRoot, { recursive: true });
  const sampleFile = path.join(root, "sample.txt");
  fs.writeFileSync(sampleFile, "worker read ok\n", "utf8");

  const db = new DatabaseSync(path.join(nexusHome, "logs", "logs.db"));
  db.exec(`
    CREATE TABLE log_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, v INTEGER, ts_ms INTEGER, ts TEXT,
      level TEXT, level_rank INTEGER, component TEXT, event TEXT, summary TEXT,
      outcome TEXT, trace_id TEXT, node TEXT, agent TEXT, session_id TEXT,
      client_message_id TEXT, duration_ms INTEGER, error_json TEXT, data_json TEXT
    );
    CREATE INDEX idx_log_events_ts ON log_events (ts_ms DESC, id DESC);
  `);
  const now = Date.now();
  db.prepare(`
    INSERT INTO log_events (v, ts_ms, ts, level, level_rank, component, event, summary, node)
    VALUES (1, ?, ?, 'info', 20, 'daemon', 'boot', 'worker query works', 'local')
  `).run(now - 1000, new Date(now - 1000).toISOString());
  db.close();

  const client = createCoreIoClient({
    defaultCwd: root,
    logsRoot,
    nexusHome,
    logTimeoutMs: 5000,
  });

  try {
    const fileRes = await client.runFileRead("workspace.read_workspace_file", { path: sampleFile });
    assert.equal(fileRes.contents, "worker read ok\n");

    const logRes = await client.runLogQuery("logs.search", { pattern: "worker query" });
    assert.equal(logRes.lines.length, 1);
    assert.match(logRes.lines[0].message, /worker query works/);

    // Supersede: launching a second search immediately cancels the first
    const p1 = client.runLogQuery("logs.search", { pattern: "worker" });
    const p2 = client.runLogQuery("logs.search", { pattern: "worker" });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.error, "Cancelled by newer search");
    assert.equal(r2.lines.length, 1);

    // Hard timeout returns friendly message and aborts a slow worker cleanly
    const searchResult = await client.runSearch("search.text", { root, query: "worker read ok" });
    assert.ok(Array.isArray(searchResult.hits));
    assert.equal(searchResult.hits.length >= 1, true);

    const slowWorkerPath = path.join(root, "slow-worker.cjs");
    fs.writeFileSync(
      slowWorkerPath,
      'const { parentPort } = require("node:worker_threads"); parentPort.on("message", () => { /* intentionally stalls */ });\n',
    );
    const slowClient = createCoreIoClient({
      workerPath: slowWorkerPath,
      defaultCwd: root,
      logsRoot,
      nexusHome,
      logTimeoutMs: 50,
    });
    try {
      const timedOut = await slowClient.runLogQuery("logs.search", { pattern: "slow" }, { timeoutMs: 30 });
      assert.equal(timedOut.truncated, true);
      assert.equal(timedOut.error, TOO_MUCH_MESSAGE);
    } finally {
      await slowClient.close();
    }
  } finally {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
