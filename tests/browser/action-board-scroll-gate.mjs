// Standing production performance gate:
// On Operator's board size (~2k items), desktop list scroll, desktop Kanban outer/
// horizontal/column scroll, Kanban drag-scrub across columns, live pushed
// item.status_changed mid-scroll, and phone list scrub must sustain >= 55 FPS
// with 0 long tasks over 50ms.
//
// Run: LENS_TEST_DIST=dist node tests/browser/action-board-scroll-gate.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const BOARD_GATE_MIN_FPS = 55;
export const BOARD_GATE_MAX_LONG_TASK_MS = 50;
export const BOARD_GATE_PHONE_CPU_THROTTLE = 4;

export function buildActionBoardFixture(totalItems = 1959) {
  const projects = [
    { id: "proj_nexus", name: "Nexus", path: "/workspace/nexus", color: "#5e6ad2", status: "active" },
    { id: "proj_lens", name: "Lens", path: "/workspace/lens", color: "#3b82f6", status: "active" },
    { id: "proj_erp", name: "Brilliance ERP", path: "/workspace/erp", color: "#10b981", status: "active" },
    { id: "proj_personal", name: "Personal", path: "/workspace/personal", color: "#f59e0b", status: "active" },
    { id: "proj_rf", name: "RealmForge", path: "/workspace/rf", color: "#ec4899", status: "active" },
    { id: "proj_jira", name: "Jira demo", path: "/workspace/jira", color: "#8b5cf6", status: "active" },
    { id: "proj_mkt", name: "Marketing", path: "/workspace/mkt", color: "#14b8a6", status: "active" },
    { id: "proj_eg", name: "Egregore", path: "/workspace/eg", color: "#f97316", status: "active" },
  ];
  const statuses = [
    ["done", 1157],
    ["todo", 269],
    ["backlog", 216],
    ["cancelled", 141],
    ["decided", 91],
    ["withdrawn", 34],
    ["in_progress", 12],
    ["in_review", 6],
    ["blocked", 5],
  ];
  const assignees = ["host", "tester", "triage", "verifier", "tech", "keeper", "scout", ""];
  const priorities = ["urgent", "high", "medium", "low"];
  const now = Date.now();
  const items = [];
  let seq = 1;
  for (const [status, count] of statuses) {
    for (let i = 0; i < count && items.length < totalItems; i += 1) {
      const proj = projects[seq % projects.length];
      const assigneeId = assignees[seq % assignees.length];
      const ts = now - seq * 60_000;
      items.push({
        id: `item_${seq}`,
        ref: `T-${1000 + seq}`,
        title: `Ticket ${seq}: ${status} task in ${proj.name} with realistic summary text`,
        description: `Detailed description for ticket ${seq}. `.repeat(8),
        status,
        priority: priorities[seq % priorities.length],
        assignee: assigneeId
          ? { id: assigneeId, name: assigneeId, kind: assigneeId === "host" ? "human" : "agent" }
          : { id: "", name: "", kind: "none" },
        egregoreProjectId: seq % 9 === 0 ? "" : proj.id,
        project: seq % 9 === 0 ? "" : proj.name,
        createdAt: ts - 3_600_000,
        updatedAt: ts,
        statusChangedAt: ts,
        tags: seq % 3 === 0 ? ["perf", "ui"] : [],
      });
      seq += 1;
    }
  }
  while (items.length < totalItems) {
    const ts = now - seq * 60_000;
    items.push({
      id: `item_${seq}`,
      ref: `T-${1000 + seq}`,
      title: `Idea ${seq}`,
      description: "",
      status: "backlog",
      priority: "low",
      assignee: { id: "", name: "", kind: "none" },
      egregoreProjectId: projects[0].id,
      project: projects[0].name,
      createdAt: ts,
      updatedAt: ts,
      statusChangedAt: ts,
      tags: [],
    });
    seq += 1;
  }
  return { projects, items };
}

export function evaluateBoardScrollBudget({ fps, longTasks, frameSamples }) {
  assert(
    Number.isInteger(frameSamples) && frameSamples >= 10,
    `Insufficient frame samples (${frameSamples})`,
  );
  assert(Number.isFinite(fps) && fps > 0, `Invalid fps (${fps})`);
  assert(Array.isArray(longTasks), "Missing longTasks array");
  const violations = longTasks.filter((t) => t.duration > BOARD_GATE_MAX_LONG_TASK_MS);
  const fpsOk = fps >= BOARD_GATE_MIN_FPS;
  return {
    ok: fpsOk && violations.length === 0,
    fps: +fps.toFixed(1),
    fpsOk,
    frameSamples,
    longTaskViolations: violations,
    maxTaskMs: longTasks.length ? +Math.max(...longTasks.map((t) => t.duration)).toFixed(1) : 0,
  };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

async function startBoardFixtureServer(distDir) {
  const { WebSocketServer } = await import("ws");
  const distRoot = await realpath(distDir);
  const { projects, items } = buildActionBoardFixture(1959);
  const nonce = randomBytes(16).toString("hex");
  const cookieName = "lens_board_gate";
  const laneChannels = new Map();
  const rpcCounts = {};
  let headSeq = 100;
  let activeWs = null;

  const sendLaneEvent = (lane, type, payload) => {
    if (!activeWs || activeWs.readyState !== activeWs.OPEN) return 0;
    const channels = laneChannels.get(lane);
    if (!channels || channels.size === 0) return 0;
    headSeq += 1;
    const envelope = {
      id: `ev_${headSeq}`,
      lane,
      type,
      seq: headSeq,
      origin: { device: "dev_1", seq: headSeq, plugin: "lens.action-board", actor: { kind: "plugin", id: "lens.action-board" } },
      hlc: `${Date.now()}-0000-dev_1`,
      at: new Date().toISOString(),
      payload,
    };
    const aguiFrame = { type: "CUSTOM", name: "lane", value: { t: "event", event: envelope } };
    let sent = 0;
    for (const ch of channels) {
      activeWs.send(JSON.stringify({ type: "event", event: `lanes:${ch}`, payload: aguiFrame }));
      sent += 1;
    }
    return sent;
  };

  const httpServer = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname === "/__inspect/perf") { res.writeHead(204); res.end(); return; }
      if (!url.pathname.startsWith("/lens/")) { res.writeHead(404); res.end("Not found"); return; }
      const rel = url.pathname.slice("/lens/".length) || "index.html";
      const filePath = await realpath(resolve(distRoot, rel));
      if (filePath !== distRoot && !filePath.startsWith(distRoot + sep)) {
        res.writeHead(403); res.end("Forbidden"); return;
      }
      res.writeHead(200, { "Content-Type": MIME[extname(filePath)] || "application/octet-stream" });
      res.end(await readFile(filePath));
    } catch {
      res.writeHead(404); res.end("Not found");
    }
  });

  const wsServer = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (req, sock, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname !== "/lens/socket") { sock.destroy(); return; }
    wsServer.handleUpgrade(req, sock, head, (ws) => {
      activeWs = ws;
      ws.on("message", (raw) => {
        const frame = JSON.parse(String(raw));
        if (frame.type === "ping") { ws.send(JSON.stringify({ type: "pong", cacheKey: "1".repeat(64) })); return; }
        if (frame.type !== "invoke" && frame.type !== "desktop") return;
        const cmd = frame.command;
        const args = frame.args || {};
        rpcCounts[cmd] = (rpcCounts[cmd] || 0) + 1;
        let value = { ok: true };
        if (cmd === "lanes.subscribe") {
          const lane = args.lane;
          const ch = args.channel_id;
          if (lane && ch) {
            if (!laneChannels.has(lane)) laneChannels.set(lane, new Set());
            laneChannels.get(lane).add(ch);
          }
          value = { ok: true, lane, kind: "event", epoch: "ep-1", headSeq, resync: false };
        } else if (cmd === "lanes.unsubscribe") {
          for (const set of laneChannels.values()) set.delete(args.channel_id);
          value = { ok: true };
        } else if (cmd === "board.items_list" || cmd === "action_items_list" || cmd === "projects.action_items_list") {
          value = { items, headSeq };
        } else if (
          cmd === "board.changes_since" ||
          cmd === "action_board_changes_since" ||
          cmd === "projects.action_board_changes_since"
        ) {
          value = { headSeq, fullReload: false, items: [], deletedItemIds: [], tracks: [], deletedTrackIds: [], columnScopes: [], decisions: [], deletedDecisionIds: [], updatedItemIds: [], associatedItemIds: [], tombstones: [] };
        } else if (cmd === "board.tracks_list" || cmd === "action_tracks_list" || cmd === "projects.action_tracks_list") {
          value = { tracks: [] };
        } else if (cmd === "board.columns_list" || cmd === "action_columns_list" || cmd === "projects.action_columns_list") {
          value = {
            columns: [
              { id: "backlog", name: "Backlog", kind: "not_started", position: 0, project_scope: "" },
              { id: "todo", name: "To do", kind: "not_started", position: 1, project_scope: "" },
              { id: "in_progress", name: "In progress", kind: "active", position: 2, project_scope: "" },
              { id: "in_review", name: "In review", kind: "review", position: 3, project_scope: "" },
              { id: "blocked", name: "Blocked", kind: "waiting", position: 4, project_scope: "" },
              { id: "done", name: "Done", kind: "done", position: 5, project_scope: "" },
              { id: "cancelled", name: "Cancelled", kind: "dropped", position: 6, project_scope: "" },
            ],
            fallback_id: "todo",
          };
        } else if (cmd === "board.decisions_list" || cmd === "action_decisions_list" || cmd === "projects.action_decisions_list") {
          value = { decisions: [] };
        } else if (cmd === "projects.list_projects") {
          value = { projects };
        } else if (cmd === "projects.needs_badge_count") {
          value = { total: 12, count: 12, decisions: 4, tickets: 8, revision: 1 };
        } else if (cmd === "comments.task_summaries") {
          value = { summaries: {} };
        } else if (cmd === "nexus.status") {
          value = { configured: false, connected: false };
        } else if (cmd === "nexus.members") {
          value = { members: [] };
        } else if (cmd === "nexus.threads") {
          value = { threads: [] };
        } else if (cmd === "nexus.runtimes") {
          value = { runtimes: [] };
        } else if (cmd === "plugins.interop_bootstrap") {
          value = { ok: true, value: { plugins: {} } };
        } else if (cmd === "profile.get_active_profile") {
          value = { active_id: "default", bundle: { id: "default", name: "Default", provider: "mock", scaffolds: [] } };
        } else if (cmd === "sessions.list_sessions") {
          value = { sessions: [] };
        } else if (cmd === "profile.list") {
          value = { profiles: [] };
        } else if (cmd === "scaffolds.providers") {
          value = { groups: [] };
        } else if (cmd === "scaffolds.list") {
          value = { scaffolds: [] };
        } else if (cmd === "getUserHomePath") {
          value = "/fixture";
        }
        setTimeout(() => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: "result", id: frame.id, envelope: { __lensInvokeResult: true, value } }));
          }
        }, 1);
      });
    });
  });

  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const { port } = httpServer.address();
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    items,
    rpcCounts,
    laneChannels,
    cookie: { name: cookieName, value: nonce, url: origin, httpOnly: true, sameSite: "Strict" },
    pushItemStatusChanged(idx = 0) {
      const target = items[idx];
      const next = { ...target, status: "done", updatedAt: Date.now(), statusChangedAt: Date.now() };
      items[idx] = next;
      // Mirror real backend: board.changed followed immediately by item.status_changed carrying full item.
      const s1 = sendLaneEvent("lens.action-board/items", "board.changed", { kind: "item", id: next.id, updated: true });
      const s2 = sendLaneEvent("lens.action-board/items", "item.status_changed", {
        itemId: next.id,
        itemRef: next.ref,
        after: { status: "done" },
        item: next,
      });
      return s1 + s2;
    },
    async close() {
      for (const c of wsServer.clients) c.terminate();
      wsServer.close();
      httpServer.close();
    },
  };
}

async function openActionBoard(page, isPhone) {
  await page.waitForTimeout(800);
  if (isPhone) {
    const boardNav = page.getByRole("button", { name: /^Board$/i }).first();
    if ((await boardNav.count()) && (await boardNav.isVisible())) {
      await boardNav.click();
      await page.waitForTimeout(500);
    }
  } else {
    const expandBtn = page.getByRole("button", { name: "Expand rail" });
    if ((await expandBtn.count()) && (await expandBtn.first().isVisible())) {
      await expandBtn.first().click();
      await page.waitForTimeout(200);
    }
    const abBtn = page.getByRole("button", { name: /^Action Board$/i }).first();
    if ((await abBtn.count()) && (await abBtn.isVisible())) {
      await abBtn.click();
      await page.waitForTimeout(400);
    }
    if (!(await page.locator(".lens-board-surface").count())) {
      const allRailBtn = page.getByRole("button", { name: /^All\s*\d+/i }).first();
      if ((await allRailBtn.count()) && (await allRailBtn.isVisible())) {
        await allRailBtn.click();
        await page.waitForTimeout(400);
      }
    }
  }
  await page.waitForSelector(".lens-board-surface", { timeout: 10000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
}

async function measureScrub(page, label, fn) {
  await page.evaluate(() => {
    const s = { frames: [], longTasks: [], running: true, lastT: performance.now(), raf: 0, lt: null };
    s.lt = new PerformanceObserver((list) => {
      if (!s.running) return;
      for (const e of list.getEntries()) s.longTasks.push({ start: e.startTime, duration: e.duration });
    });
    s.lt.observe({ entryTypes: ["longtask"] });
    const tick = (t) => {
      if (!s.running) return;
      s.frames.push(t - s.lastT);
      s.lastT = t;
      s.raf = requestAnimationFrame(tick);
    };
    s.raf = requestAnimationFrame(tick);
    window.__abGate = s;
  });
  const detail = await fn();
  await page.waitForTimeout(100);
  const raw = await page.evaluate(() => {
    const s = window.__abGate;
    s.running = false;
    cancelAnimationFrame(s.raf);
    s.lt?.disconnect();
    const totalMs = s.frames.reduce((a, b) => a + b, 0);
    return {
      fps: totalMs > 0 ? s.frames.length / (totalMs / 1000) : 0,
      frameSamples: s.frames.length,
      longTasks: s.longTasks,
    };
  });
  const result = evaluateBoardScrollBudget(raw);
  console.log(`Action Board scroll gate (${label}):`, JSON.stringify({ ...result, detail }));
  gateResults.push({ label, ...result, longTaskCount: raw.longTasks.length, detail });
  assert(result.ok, `Action Board scroll gate failed (${label}): ${JSON.stringify({ ...result, detail })}`);
  return { result, detail };
}

// Every scenario runs even after an earlier miss, so one run reports all numbers; the gate still
// exits non-zero when any scenario or structural assertion fails.
const gateResults = [];
const gateFailures = [];
async function scenario(label, fn) {
  try {
    await fn();
  } catch (error) {
    gateFailures.push({ label, error: String(error?.message || error) });
    console.error(`Action Board scroll gate FAILED (${label}): ${error?.message || error}`);
  }
}

async function scrubContainer(page, selector, { axis = "y", totalPx = 20000, frames = 50, midHook = null } = {}) {
  const maxScroll = await page.evaluate(({ sel, axis }) => {
    const el = document.querySelector(sel);
    if (!el) return -1;
    return axis === "x" ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
  }, { sel: selector, axis });
  assert(maxScroll > 0, `Scrollable container ${selector} (${axis}) had maxScroll=${maxScroll}`);
  const step = Math.min(totalPx, maxScroll) / frames;
  for (let i = 1; i <= frames; i += 1) {
    await page.evaluate(({ sel, axis, pos }) => {
      const el = document.querySelector(sel);
      if (!el) return;
      if (axis === "x") el.scrollLeft = pos;
      else el.scrollTop = pos;
    }, { sel: selector, axis, pos: Math.round(step * i) });
    if (midHook && i === Math.floor(frames / 2)) midHook();
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
  }
  return page.evaluate(({ sel }) => {
    const vRows = [...document.querySelectorAll(".lens-board-triage-virtual > div, .lens-abl-virtual > div")];
    const indices = vRows.map((d) => Number(d.getAttribute("data-index")));
    return {
      sel,
      mountedVirtualRows: vRows.length,
      minIdx: indices.length ? Math.min(...indices) : null,
      maxIdx: indices.length ? Math.max(...indices) : null,
      visibleInViewport: vRows.filter((d) => {
        const r = d.getBoundingClientRect();
        return r.bottom > 0 && r.top < window.innerHeight;
      }).length,
      mountedKanbanCards: document.querySelectorAll(".lens-board-kanban-card").length,
      totalDomNodes: document.querySelectorAll("*").length,
    };
  }, { sel: selector });
}

async function runGate() {
  const distDir = process.env.LENS_TEST_DIST;
  assert(distDir && existsSync(join(distDir, "index.html")), "LENS_TEST_DIST must point at built dist/");
  const { chromium } = await import("playwright-core");
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
  const server = await startBoardFixtureServer(distDir);
  const browser = await chromium.launch({ headless: true, executablePath });
  const rpcTotal = (names) => names.reduce((n, name) => n + (server.rpcCounts[name] || 0), 0);
  const CHANGES_RPCS = ["board.changes_since", "action_board_changes_since", "projects.action_board_changes_since"];
  const LIST_RPCS = ["board.items_list", "action_items_list", "projects.action_items_list"];
  try {
    // 1. Desktop (1280x900): List scrub + Kanban outer/horizontal/col scroll + drag-scrub + mid-scroll push event
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await ctx.addCookies([server.cookie]);
      const page = await ctx.newPage();
      await page.goto(`${server.origin}/lens/`, { waitUntil: "domcontentloaded" });
      await openActionBoard(page, false);

      await scenario("desktop_list_scrub_1959", async () => {
        const listRes = await measureScrub(page, "desktop_list_scrub_1959", () =>
          scrubContainer(page, ".ab-library-list", { axis: "y", totalPx: 14000, frames: 50 }),
        );
        // Fail closed if virtualizer failed to attach to .ab-library-list at >56rem.
        assert(listRes.detail.minIdx !== null && listRes.detail.minIdx > 0, `Desktop virtualizer did not advance: ${JSON.stringify(listRes.detail)}`);
        assert(listRes.detail.visibleInViewport > 0, `Desktop virtualizer left viewport blank: ${JSON.stringify(listRes.detail)}`);
      });

      // Switch to Kanban Board
      await page.getByRole("button", { name: /^Board$/i }).first().click();
      await page.waitForSelector(".lens-board-kanban-scroll", { timeout: 10000 });
      await page.waitForTimeout(500);

      // Narrow to 820px to exercise outer Kanban page scroll + horizontal column overflow.
      await page.setViewportSize({ width: 820, height: 900 });
      await page.waitForTimeout(350);
      await scenario("desktop_kanban_outer_scroll", async () => {
        const outerRes = await measureScrub(page, "desktop_kanban_outer_scroll", () =>
          scrubContainer(page, ".lens-board-scroll", { axis: "y", totalPx: 2000, frames: 45 }),
        );
        assert(outerRes.detail.mountedKanbanCards < 120, `Kanban columns were not virtualized (${outerRes.detail.mountedKanbanCards} cards mounted)`);
      });

      // Below 48rem the board drops to the phone list, so stay at 820px and open the finished
      // column (1,157 done cards, folded by default) to force horizontal column overflow.
      const unfoldDone = page.getByRole("button", { name: /^Unfold Done$/ }).first();
      if (await unfoldDone.count()) {
        await unfoldDone.click();
        await page.waitForTimeout(400);
      }
      await scenario("desktop_kanban_horizontal_scroll", () =>
        measureScrub(page, "desktop_kanban_horizontal_scroll", () =>
          scrubContainer(page, ".lens-board-columns-viewport", { axis: "x", totalPx: 1200, frames: 45 }),
        ),
      );

      // Bring the To do column back into view, then scrub it vertically with a live pushed
      // item.status_changed mid-scroll (0 RPCs!).
      await page.evaluate(() => {
        const lane = document.querySelector(".lens-board-columns-viewport");
        if (lane) lane.scrollLeft = 0;
      });
      await page.waitForTimeout(300);
      await scenario("desktop_kanban_col_scrub_and_live_push", async () => {
        const changesBefore = rpcTotal(CHANGES_RPCS);
        const listBefore = rpcTotal(LIST_RPCS);
        let pushed = 0;
        let measureError = null;
        try {
          await measureScrub(page, "desktop_kanban_col_scrub_and_live_push", () =>
            scrubContainer(page, '.lens-board-kanban-col[data-column="todo"] .lens-board-kanban-col-body', {
              axis: "y",
              totalPx: 12000,
              frames: 45,
              midHook: () => { pushed = server.pushItemStatusChanged(1160); },
            }),
          );
        } catch (error) {
          measureError = error;
        }
        await page.waitForTimeout(80);
        const changesDelta = rpcTotal(CHANGES_RPCS) - changesBefore;
        const listDelta = rpcTotal(LIST_RPCS) - listBefore;
        console.log("Action Board live push RPCs:", JSON.stringify({ pushed, changesSince: changesDelta, itemsList: listDelta }));
        const last = gateResults[gateResults.length - 1];
        if (last?.label === "desktop_kanban_col_scrub_and_live_push") Object.assign(last, { pushed, changesDelta, listDelta });
        assert(pushed >= 2, `Live board lane events were not delivered (${pushed})`);
        assert.equal(changesDelta, 0, "Mid-scroll item.status_changed triggered a changesSince RPC pull");
        assert.equal(listDelta, 0, "Mid-scroll item.status_changed triggered a full items_list re-fetch");
        if (measureError) throw measureError;
      });

      // Kanban drag-scrub across all columns
      await scenario("desktop_kanban_drag_across_cols", () =>
        measureScrub(page, "desktop_kanban_drag_across_cols", () =>
          page.evaluate(async () => {
            const card = document.querySelector('.lens-board-kanban-col[data-column="todo"] .lens-board-kanban-card [draggable="true"]');
            const cols = [...document.querySelectorAll(".lens-board-kanban-col")];
            if (!card || cols.length < 2) throw new Error("Missing draggable card or columns");
            const dt = new DataTransfer();
            card.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
            for (let i = 0; i < 24; i += 1) {
              const col = cols[i % cols.length];
              col.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
              col.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
              await new Promise((r) => requestAnimationFrame(r));
            }
            card.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt }));
            return { cols: cols.length, sweeps: 24, totalDomNodes: document.querySelectorAll("*").length };
          }),
        ),
      );
      await ctx.close();
    }

    // 2. Phone (390x844) at 4x CPU throttle (as in the RCA): list scrub
    {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      await ctx.addCookies([server.cookie]);
      const page = await ctx.newPage();
      await page.goto(`${server.origin}/lens/`, { waitUntil: "domcontentloaded" });
      await openActionBoard(page, true);
      const cdp = await ctx.newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: BOARD_GATE_PHONE_CPU_THROTTLE });
      await page.waitForTimeout(400);
      await scenario("phone_list_scrub_1959", () =>
        measureScrub(page, "phone_list_scrub_1959", () =>
          scrubContainer(page, ".lens-board-scroll", { axis: "y", totalPx: 20000, frames: 50 }),
        ),
      );
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      await ctx.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }
  console.log("Action Board scroll gate summary:", JSON.stringify({ results: gateResults, failures: gateFailures }));
  assert.equal(gateFailures.length, 0, `Action Board scroll gate failed: ${JSON.stringify(gateFailures)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runGate();
}
