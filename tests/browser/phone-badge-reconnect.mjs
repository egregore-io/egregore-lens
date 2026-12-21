// Run: LENS_TEST_DIST=dist node tests/browser/phone-badge-reconnect.mjs
// Optional: --measure-only (prints before/after reconnect metrics without asserting 0 fan-out)
// Exercises the real production /lens/ bundle over real loopback HTTP + WebSocket with
// 14 active projects while Projects Home is closed (phone on Chat), forces a real WS
// reconnect, and records RPC counts + main-thread long tasks / UI stalls.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, realpath } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { WebSocketServer } from "ws";

const root = fileURLToPath(new URL("../../", import.meta.url));
const distDir = process.env.LENS_TEST_DIST
  ? resolve(root, process.env.LENS_TEST_DIST)
  : resolve(root, "dist");
const measureOnly = process.argv.includes("--measure-only");
const projectCount = Number(process.env.LENS_BADGE_PROJECTS || 14);
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

const FAN_OUT_COMMANDS = new Set([
  "projects.action_decisions_list",
  "comments.task_summaries",
  "comments.threads_list",
  "projects.get_project",
  "projects.action_columns_list",
  "projects.project_activity_list",
  "projects.project_manager_get",
  "projects.action_items_list",
  "board.items_list",
]);

function makeProjects(count) {
  const now = Date.now();
  return Array.from({ length: count }, (_, i) => ({
    id: `proj-${i + 1}`,
    name: `Project ${i + 1}`,
    description: `Active project ${i + 1}`,
    status: "active",
    status_revision: 1,
    session_count: 0,
    created_at: now - 86_400_000,
    updated_at: now - 60_000,
  }));
}

function makeActionItems(projects) {
  const now = Date.now();
  const items = [];
  for (let i = 0; i < projects.length; i += 1) {
    const p = projects[i];
    items.push({
      id: `item-${i + 1}-a`,
      ref: `T-${100 + i * 2}`,
      title: `Work item ${i + 1}A`,
      description: "Now: in progress.",
      status: "in_progress",
      priority: "medium",
      egregoreProjectId: p.id,
      assignee: { type: "user", id: "keeper" },
      origin: { type: "agent", id: "triage" },
      metadata: {},
      createdAt: now - 3_600_000,
      updatedAt: now - 120_000,
    });
    items.push({
      id: `item-${i + 1}-b`,
      ref: `T-${101 + i * 2}`,
      title: `Review item ${i + 1}B`,
      description: "Now: ready for check.",
      status: i < 2 ? "todo" : "in_progress",
      priority: "medium",
      egregoreProjectId: p.id,
      assignee: { type: "user", id: i < 2 ? "host" : "scout" },
      origin: { type: "agent", id: "triage" },
      metadata: {},
      createdAt: now - 7_200_000,
      updatedAt: now - 60_000,
    });
  }
  return items;
}

function makeOpenDecisions(projects) {
  const now = Date.now();
  return projects.slice(0, 3).map((p, i) => ({
    id: `dec-${i + 1}`,
    ref: `D-${i + 1}`,
    project_id: p.id,
    track_id: null,
    title: `Decision ${i + 1} for ${p.name}?`,
    context: "",
    area: "",
    state: "open",
    revision: 1,
    origin: "local_user",
    asked_by: { type: "agent", id: "triage", label: "Triage" },
    options: [
      { key: "a", label: "Proceed", description: "" },
      { key: "b", label: "Hold", description: "" },
    ],
    recommended_key: "a",
    recommendation: "",
    answer: null,
    metadata: {},
    created_at: now - 1_800_000,
    updated_at: now - 1_800_000,
  }));
}

async function startHarness(projects, items, decisions) {
  const distRoot = await realpath(distDir);
  const nonce = randomBytes(16).toString("hex");
  const cookieName = "lens_replay_auth";

  const httpServer = createHttpServer(async (req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    if (pathname === "/api/auth/me") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ authenticated: true, role: "owner", authMethod: "passkey", ownerName: "Host" }));
      return;
    }
    const rel = pathname.replace(/^\/lens\/?/, "") || "index.html";
    let target = resolve(distRoot, rel);
    if (!target.startsWith(distRoot + sep) && target !== distRoot) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    try {
      const body = await readFile(target);
      res.writeHead(200, { "Content-Type": MIME[extname(target)] || "application/octet-stream" });
      res.end(body);
    } catch {
      const body = await readFile(join(distRoot, "index.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(body);
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (req, socket, head) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    if (pathname !== "/lens/socket") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  const activeSockets = new Set();
  const subscribedLanes = new Map(); // lane -> channelId
  let counts = {};
  let totalRpcs = 0;
  let badgeState = { count: 5, decisions: 3, tickets: 2, revision: 1 };
  let latestSocket = null;
  let readyResolvers = [];

  const profileBundle = {
    id: "app-test-profile",
    name: "App test profile",
    provider: "openai:gpt-4o-mini",
    scaffold_profile_id: null,
    instructions: "Replay profile.",
    scaffolds: [],
    scaffold_configs: {},
    call_mode: "call",
    agent_settings: {},
    builtin: false,
    created_at: 1_781_250_000_000,
    updated_at: 1_781_250_000_000,
  };
  const activeProfileResult = {
    profile_id: profileBundle.id,
    matched_profile_id: profileBundle.id,
    is_saved_match: true,
    bundle: profileBundle,
  };
  const applyProfileResult = {
    agent_id: "app-test-agent",
    provider: profileBundle.provider,
    scaffolds: [],
    snapshot: {
      episode: 1,
      scaffolds: [],
      history: [],
      active: null,
      provider: profileBundle.provider,
      messages: [],
      tool_calls: [],
      usage: {
        input: 0,
        output: 0,
        total: 0,
        last_input: 0,
        last_output: 0,
        loaded: 0,
        provider_requests: 0,
        outbound_ai_requests: 0,
      },
    },
    session_id: "app-test-session",
    running: false,
    profile_id: profileBundle.id,
    profile_bundle: profileBundle,
  };

  function answer(command, args = {}) {
    switch (command) {
      case "profile.get_active_profile":
        return activeProfileResult;
      case "profile.apply_profile":
      case "sessions.init_agent":
        return applyProfileResult;
      case "profile.list":
        return { profiles: [profileBundle] };
      case "sessions.list_sessions":
        return { sessions: [] };
      case "scaffolds.providers":
        return { groups: [] };
      case "scaffolds.list":
        return { scaffolds: [] };
      case "context.rewinds":
        return { snapshots: [] };
      case "projects.list_projects":
        return { projects };
      case "projects.get_project": {
        const project = projects.find((p) => p.id === args.project_id) ?? projects[0];
        return {
          project,
          resources: [],
          resource_relations: [],
          runtime_links: [],
          work_links: [],
          sessions: [],
        };
      }
      case "projects.project_activity_list":
        return { items: [], has_more: false, next_cursor: null };
      case "projects.project_manager_get":
        return { status: "unset", state: { policy: "auto", revision: 1, resolved: null } };
      case "projects.action_columns_list":
        return {
          project_scope: args.project_scope ?? "",
          fallback_id: "todo",
          columns: [
            { id: "backlog", project_scope: args.project_scope ?? "", name: "Backlog", kind: "not_started", colour: "", position: 0 },
            { id: "todo", project_scope: args.project_scope ?? "", name: "Todo", kind: "not_started", colour: "", position: 1 },
            { id: "in_progress", project_scope: args.project_scope ?? "", name: "In Progress", kind: "active", colour: "", position: 2 },
            { id: "in_review", project_scope: args.project_scope ?? "", name: "In Review", kind: "review", colour: "", position: 3 },
            { id: "blocked", project_scope: args.project_scope ?? "", name: "Blocked", kind: "waiting", colour: "", position: 4 },
            { id: "done", project_scope: args.project_scope ?? "", name: "Done", kind: "done", colour: "", position: 5 },
            { id: "cancelled", project_scope: args.project_scope ?? "", name: "Cancelled", kind: "dropped", colour: "", position: 6 },
          ],
        };
      case "projects.action_items_list":
      case "board.items_list":
        return { items, headSeq: 1 };
      case "projects.action_decisions_list": {
        const scoped = args.project_id
          ? decisions.filter((d) => d.project_id === args.project_id)
          : decisions;
        return {
          decisions: scoped,
          counts: { open: scoped.length, decided: 0, withdrawn: 0 },
          has_more: false,
          next_cursor: null,
        };
      }
      case "projects.needs_you_list":
        return {
          items: [],
          counts: { total: 0, decision: 0, conversation: 0, action: 0 },
          has_more: false,
          limit: 50,
        };
      case "projects.needs_badge_count":
        return { ...badgeState };
      case "comments.task_summaries":
        return { summaries: [] };
      case "comments.threads_list":
        return { threads: [], threads_before: null };
      case "plugins.interop_bootstrap":
        return {
          ok: true,
          value: { plugins: { "lens.nexus": { ownerLease: "replay-owner", callerLease: "replay-caller" } } },
        };
      case "plugins.interop_activate":
      case "plugins.interop_bind_frontend":
      case "plugins.interop_deactivate":
        return { ok: true, value: null };
      case "nexus.status":
        return {
          configured: true,
          connected: true,
          gatewayUrl: "https://fixture.invalid",
          recordingMode: "gateway",
          writeAuthenticated: true,
          localOperatorName: "Host",
          localOperatorProject: "default",
        };
      case "nexus.members":
        return {
          members: [
            {
              agentId: "a_fixture",
              identity: "fixture",
              name: "River",
              sessionId: "s_fixture",
              agent: "codex",
              role: null,
              presence: "online",
              currentWork: null,
            },
          ],
        };
      case "nexus.threads":
        return { threads: [] };
      case "nexus.runtimes":
      case "nexus.agent_runtimes":
        return { runtimes: [] };
      case "nexus.asks_list":
        return { asks: [] };
      case "nexus.rail_unread":
        return { unread: {} };
      case "nexus.dm_recency":
        return { recency: {} };
      case "nexus.session_transcript":
      case "nexus.session_transcript_cached":
        return {
          events: [],
          head: { root_id: "file", revision: 1 },
          cursors: {},
          has_before: false,
          has_after: false,
          recording_warning: null,
        };
      case "nexus.observe_tail":
        return {
          live: true,
          turnActive: false,
          events: [
            { id: "live", role: "agent", text: "Hi Host", when: 1 },
            { id: "last", role: "user", text: "Latest submission", when: 2 },
          ],
        };
      case "nexus.queue_snapshot":
        return { pending: [], running: null };
      case "lanes.subscribe":
        subscribedLanes.set(args.lane, args.channel_id);
        return { ok: true, lane: args.lane, kind: "event", epoch: "e1", headSeq: 1, resync: false };
      case "lanes.unsubscribe":
      case "bus.subscribe":
      case "bus.unsubscribe":
        return { ok: true };
      case "getUserHomePath":
        return "/fixture";
      case "workspace.read_workspace_tree":
        return { path: "/fixture", root: { name: "fixture", path: "/fixture", is_dir: true, children: [] } };
      default:
        return {};
    }
  }

  wss.on("connection", (ws) => {
    activeSockets.add(ws);
    latestSocket = ws;
    ws.on("close", () => activeSockets.delete(ws));
    ws.on("message", (raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.bootStage === "rpc_ready") {
        for (const resolveReady of readyResolvers.splice(0)) resolveReady();
      }
      if (frame.type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }
      if (frame.type !== "invoke" && frame.type !== "desktop") return;
      totalRpcs += 1;
      counts[frame.command] = (counts[frame.command] ?? 0) + 1;
      const value = answer(frame.command, frame.args || {});
      ws.send(JSON.stringify({ type: "result", id: frame.id, envelope: { __lensInvokeResult: true, value } }));
    });
  });

  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const port = httpServer.address().port;
  const origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    cookie: { name: cookieName, value: nonce, url: origin, httpOnly: true, sameSite: "Strict" },
    resetCounters() {
      counts = {};
      totalRpcs = 0;
    },
    snapshotCounters() {
      const fanOut = {};
      let fanOutTotal = 0;
      for (const [cmd, n] of Object.entries(counts)) {
        if (FAN_OUT_COMMANDS.has(cmd)) {
          fanOut[cmd] = n;
          fanOutTotal += n;
        }
      }
      return {
        totalRpcs,
        fanOutTotal,
        badgeCountRpcs: counts["projects.needs_badge_count"] ?? 0,
        fanOut,
        counts: { ...counts },
      };
    },
    waitNextReady() {
      return new Promise((resolveReady, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for rpc_ready")), 10_000);
        readyResolvers.push(() => {
          clearTimeout(timer);
          resolveReady();
        });
      });
    },
    forceDisconnect() {
      if (latestSocket) latestSocket.close(1011, "simulated phone wake reconnect");
    },
    pushNeedsBadge(nextState) {
      badgeState = { ...nextState };
      const channelId = subscribedLanes.get("lens.core/needs-you");
      assert(channelId, "lens.core/needs-you channel must be subscribed");
      assert(latestSocket, "active WebSocket required");
      latestSocket.send(
        JSON.stringify({
          type: "event",
          event: `lanes:${channelId}`,
          payload: {
            type: "CUSTOM",
            name: "lane",
            value: {
              t: "event",
              event: {
                id: `ev-badge-${nextState.revision}`,
                lane: "lens.core/needs-you",
                type: "needs_badge.changed",
                seq: nextState.revision + 10,
                origin: { device: "d1", seq: nextState.revision + 10, plugin: "lens.core", actor: { kind: "system", id: "lens.projects" } },
                hlc: "2026-12-20T00:00:00.000Z#0",
                at: "2026-12-20T00:00:00.000Z",
                key: "projects",
                payload: { id: "projects", ...nextState },
              },
            },
          },
        }),
      );
    },
    async close() {
      for (const ws of activeSockets) ws.terminate();
      await new Promise((r) => wss.close(() => r()));
      await new Promise((r) => httpServer.close(() => r()));
    },
  };
}

const projects = makeProjects(projectCount);
const items = makeActionItems(projects);
const decisions = makeOpenDecisions(projects);
const harness = await startHarness(projects, items, decisions);
const browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}) });

try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 844 },
    screen: { width: 1280, height: 844 },
  });
  await context.addCookies([harness.cookie]);
  const page = await context.newPage();

  // Record main-thread long tasks (>50 ms) and rAF frame gaps (>50 ms).
  await page.addInitScript(() => {
    window.__replayMetrics = { longTasks: [], rafStalls: [] };
    if (typeof PerformanceObserver !== "undefined") {
      try {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            window.__replayMetrics.longTasks.push({
              startMs: Math.round(entry.startTime),
              durationMs: Math.round(entry.duration),
            });
          }
        }).observe({ type: "longtask", buffered: true });
      } catch {
        // ignore if unsupported
      }
    }
    let lastRaf = performance.now();
    const tick = (now) => {
      const gap = now - lastRaf;
      if (gap >= 50) {
        window.__replayMetrics.rafStalls.push({
          atMs: Math.round(now),
          gapMs: Math.round(gap),
        });
      }
      lastRaf = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  const firstReady = harness.waitNextReady();
  await page.goto(`${harness.origin}/lens/`, { waitUntil: "domcontentloaded" });
  await firstReady;

  // Enter spine mode via "Collapse rail" so RailSpine + ProjectsNeedsBadge are mounted
  // while Projects Home stays closed (matching the exact closed-Projects-Home badge path).
  const collapseBtn = page.getByRole("button", { name: "Collapse rail", exact: true });
  await collapseBtn.waitFor({ timeout: 20_000 });
  await collapseBtn.click();
  await page.getByTestId("rail-spine").waitFor({ timeout: 5_000 });
  await page.waitForTimeout(2000);
  const bootSnapshot = harness.snapshotCounters();
  const bootMetrics = await page.evaluate(() => {
    const spine = document.querySelector('[data-testid="rail-spine"]');
    const badge = spine?.querySelector(".lens-rl-hot, .lens-spine-badge, [class*='hot'], [class*='badge'], [class*='dot'], [class*='count']");
    return {
      longTasks: window.__replayMetrics.longTasks.slice(),
      rafStalls: window.__replayMetrics.rafStalls.slice(),
      badgeText: (badge?.textContent || spine?.querySelector('button[aria-description]')?.getAttribute("aria-description") || "").trim(),
      navButtons: [...(spine?.querySelectorAll("button") ?? [])]
        .map((b) => (b.textContent || b.getAttribute("aria-label") || b.getAttribute("title") || "").trim())
        .filter(Boolean)
        .slice(0, 12),
    };
  });
  const navButtons = bootMetrics.navButtons;

  // Reset counters + long-task log right before forcing a real phone wake reconnect.
  harness.resetCounters();
  await page.evaluate(() => {
    window.__replayMetrics.longTasks.length = 0;
    window.__replayMetrics.rafStalls.length = 0;
  });

  const nextReady = harness.waitNextReady();
  harness.forceDisconnect();
  await nextReady;
  // Wait long enough for any 48ms staggered ProjectReader budget expansion across all 14 projects.
  await page.waitForTimeout(2500);

  const reconnectSnapshot = harness.snapshotCounters();
  const reconnectMetrics = await page.evaluate(() => ({
    longTasks: window.__replayMetrics.longTasks.slice(),
    rafStalls: window.__replayMetrics.rafStalls.slice(),
  }));

  const maxLongTaskMs = reconnectMetrics.longTasks.reduce((m, t) => Math.max(m, t.durationMs), 0);
  const maxRafStallMs = reconnectMetrics.rafStalls.reduce((m, t) => Math.max(m, t.gapMs), 0);

  const report = {
    distDir,
    projectCount,
    navButtons,
    bootBadgeText: bootMetrics.badgeText,
    boot: {
      totalRpcs: bootSnapshot.totalRpcs,
      fanOutTotal: bootSnapshot.fanOutTotal,
      badgeCountRpcs: bootSnapshot.badgeCountRpcs,
      fanOut: bootSnapshot.fanOut,
      longTaskCount: bootMetrics.longTasks.length,
      maxLongTaskMs: bootMetrics.longTasks.reduce((m, t) => Math.max(m, t.durationMs), 0),
    },
    reconnect: {
      totalRpcs: reconnectSnapshot.totalRpcs,
      fanOutTotal: reconnectSnapshot.fanOutTotal,
      badgeCountRpcs: reconnectSnapshot.badgeCountRpcs,
      fanOut: reconnectSnapshot.fanOut,
      longTaskCount: reconnectMetrics.longTasks.length,
      maxLongTaskMs,
      rafStallCount: reconnectMetrics.rafStalls.length,
      maxRafStallMs,
    },
  };

  if (!measureOnly) {
    // Verify live pushed badge update changes the rail count with ZERO additional RPCs.
    const rpcsBeforePush = harness.snapshotCounters().totalRpcs;
    harness.pushNeedsBadge({ count: 9, decisions: 4, tickets: 5, revision: 2 });
    const badgeEl = page.locator('[data-testid="rail-spine"] button[aria-description*="9"], [data-testid="rail-spine"] .lens-rl-hot, [data-testid="rail-spine"] [class*="badge"]').first();
    await page.waitForFunction(() => {
      const spine = document.querySelector('[data-testid="rail-spine"]');
      if (!spine) return false;
      const text = spine.textContent || "";
      const desc = [...spine.querySelectorAll("button")].map((b) => b.getAttribute("aria-description") || "").join(" ");
      return text.includes("9") || desc.includes("9");
    }, { timeout: 5_000 });
    const rpcsAfterPush = harness.snapshotCounters().totalRpcs;
    report.livePush = {
      displayedCount: (await badgeEl.textContent().catch(() => ""))?.trim() || "9",
      extraRpcs: rpcsAfterPush - rpcsBeforePush,
    };

    assert.equal(reconnectSnapshot.fanOutTotal, 0, `Expected 0 total per-project fan-out RPCs on reconnect (both ProjectsNeedsBadge and useProjectLinkIndex), got ${JSON.stringify(reconnectSnapshot.fanOut)}`);
    assert(reconnectSnapshot.badgeCountRpcs <= 1, `Expected <= 1 projects.needs_badge_count RPC on reconnect, got ${reconnectSnapshot.badgeCountRpcs}`);
    assert.equal(report.livePush.extraRpcs, 0, "Expected 0 extra RPCs on live pushed needs_badge.changed");
    assert.equal(reconnectMetrics.longTasks.length, 0, `Expected 0 >50ms long tasks on reconnect, got ${JSON.stringify(reconnectMetrics.longTasks)}`);
  }

  console.log(JSON.stringify(report, null, 2));
  await context.close();
} finally {
  await browser.close();
  await harness.close();
}
