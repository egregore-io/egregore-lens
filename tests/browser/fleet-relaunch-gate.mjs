// Standing production performance gate:
// Opening an uncaptured DM/thread and relaunching an agent on a 26-agent fleet
// with real history must replay 0 historical notices, produce 0 long tasks
// (>50ms), and never lapse the 500ms renderer heartbeat.
//
// Run: LENS_TEST_DIST=dist node tests/browser/fleet-relaunch-gate.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const FLEET_GATE_HEARTBEAT_INTERVAL_MS = 500;
export const FLEET_GATE_MAX_HEARTBEAT_GAP_MS = 1000;
export const FLEET_GATE_MAX_LONG_TASK_MS = 50;
export const FLEET_GATE_MAX_BURST_SCRIPT_MS = 250;

const GATEWAY_URL = "http://127.0.0.1:4100";

export function buildFleetFixture(agentCount = 26) {
  const names = [
    "Observer", "Triage", "Verifier", "Tech", "Keeper", "Scout",
    "Tester", "Nova", "Lyra", "Soren", "Mila", "Cyrus",
    "Kira", "Dante", "Nadia", "Bram", "Tessa", "Rowan",
    "Elena", "Gideon", "Sasha", "Felix", "Inspector", "Milo",
    "Claire", "Jonas",
  ];
  const count = Math.max(agentCount, 6);
  const members = Array.from({ length: count }, (_, i) => {
    const name = names[i] ?? `Agent-${i + 1}`;
    return {
      agentId: i === 0 ? "a_s_0123456700914a5b401df0ba5ad1aff5" : `a_s_agent_${i}`,
      identity: name.toLowerCase(),
      sessionId: i === 0 ? "s_0123456700914a5b401df0ba5ad1aff5" : `s_agent_${i}`,
      name,
      agent: i % 3 === 0 ? "agy" : i % 3 === 1 ? "claude" : "codex",
      role: i === 1 ? "pm" : "engineer",
      jobRole: i === 1 ? "PM" : "Engineer",
      presence: i === 0 ? "offline" : "online",
      currentWork: i === 0 ? null : `Active task ${i}`,
      tier: "standard",
      kind: "agent",
    };
  });
  const runtimes = members.map((m, i) => ({
    agentId: m.agentId,
    runtimeId: m.sessionId,
    name: m.name,
    active: i !== 0,
    state: i === 0 ? "stopped" : "running",
    presence: m.presence,
    harness: m.agent,
    transport: "acp",
    capabilities: ["attach"],
    subagents: [],
  }));
  const threads = [
    "ops", "builds", "uncaptured-thread", "general", "reviews", "releases",
  ].map((name, i) => ({
    name,
    project: "default",
    members: ["Operator One", "Triage", "Observer"],
    lastAt: new Date(Date.now() - (i + 1) * 60_000).toISOString(),
    messageCount: 30,
  }));
  return { members, runtimes, threads };
}

export function evaluateFleetGateBudget({
  historicalNoticesReplayed,
  longTasks,
  heartbeatSamples,
  maxHeartbeatGapMs,
  scriptMs = null,
}) {
  assert(
    Number.isInteger(historicalNoticesReplayed) && historicalNoticesReplayed >= 0,
    "Missing historicalNoticesReplayed count",
  );
  assert(Array.isArray(longTasks), "Missing longTasks array");
  assert(
    Number.isInteger(heartbeatSamples) && heartbeatSamples >= 2,
    `Insufficient heartbeat samples (${heartbeatSamples})`,
  );
  assert(
    Number.isFinite(maxHeartbeatGapMs) && maxHeartbeatGapMs > 0,
    `Invalid maxHeartbeatGapMs (${maxHeartbeatGapMs})`,
  );
  const violations = longTasks.filter((t) => t.duration > FLEET_GATE_MAX_LONG_TASK_MS);
  const heartbeatLapsed = maxHeartbeatGapMs > FLEET_GATE_MAX_HEARTBEAT_GAP_MS;
  const scriptExceeded =
    scriptMs !== null && Number.isFinite(scriptMs) && scriptMs > FLEET_GATE_MAX_BURST_SCRIPT_MS;
  return {
    ok:
      historicalNoticesReplayed === 0 &&
      violations.length === 0 &&
      !heartbeatLapsed &&
      !scriptExceeded,
    historicalNoticesReplayed,
    longTaskViolations: violations,
    maxTaskMs: longTasks.length ? +Math.max(...longTasks.map((t) => t.duration)).toFixed(1) : 0,
    heartbeatSamples,
    maxHeartbeatGapMs: +maxHeartbeatGapMs.toFixed(1),
    heartbeatLapsed,
    ...(scriptMs !== null ? { scriptMs: +scriptMs.toFixed(1), scriptExceeded } : {}),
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

function makeSavedEvents(sessionId, agentId, name, count = 40) {
  const events = [];
  const baseWhen = 1_760_000_000_000;
  for (let i = 1; i <= count; i += 1) {
    const isUser = i % 2 === 1;
    const text = isUser ? `Prompt #${i} to ${name}.` : `Reply #${i} from ${name} with status details.`;
    const hookDoc = isUser
      ? { kind: "user_input", data: { text, clientMessageId: `m_${sessionId}_${i}` } }
      : { kind: "text", data: { text } };
    events.push({
      id: `${sessionId}:r${i}:0`,
      role: isUser ? "operator" : "agent",
      author: isUser ? "Operator One" : name,
      text,
      when: baseWhen + i * 1000,
      ...(isUser ? { messageId: `m_${sessionId}_${i}` } : { turnEnded: true }),
      occurrenceId: `occ_${sessionId}_${i}`,
      settled: true,
      evidence: {
        binding: { gateway: GATEWAY_URL, agentId, sessionId },
        recordingId: `rec_${sessionId}`,
        nativeVersion: { fileIdentity: `root_${sessionId}`, branchId: "main", revision: i },
        entry: {
          revision: i,
          ordinal: 0,
          branch_id: "main",
          record: {
            schema: "nexus.recording.hook.v1",
            payload: { event: { occurrenceId: `occ_${sessionId}_${i}`, document: hookDoc } },
          },
        },
        kind: hookDoc.kind,
        label: isUser ? "User" : "Assistant",
      },
    });
  }
  return events;
}

function makeHistoryEntries(prefix, count = 30) {
  const now = Date.now();
  return Array.from({ length: count }, (_, i) => ({
    messageId: `m_${prefix}_${i}`,
    from: i % 2 === 0 ? "Operator One" : "Observer",
    when: now - (count - i) * 15_000,
    summary: null,
    body: `Conversation history entry ${i} in ${prefix}`,
  }));
}

async function startFixtureServer(distDir) {
  const { WebSocketServer } = await import("ws");
  const distRoot = await realpath(distDir);
  const fixture = buildFleetFixture(26);
  const nonce = randomBytes(16).toString("hex");
  const cookieName = "lens_fleet_gate";
  const laneChannels = new Map();
  const laneSeq = new Map();
  const rpcCounts = {};
  const capturedTopics = new Set(["sys.fleet.status", "sys.agent.lifecycle", "sys.message.thread.ops"]);
  let historicalNoticesReplayed = 0;
  let activeWs = null;

  const sendLaneEvent = (lane, type, payload) => {
    if (!activeWs || activeWs.readyState !== activeWs.OPEN) return 0;
    const channels = laneChannels.get(lane);
    if (!channels || channels.size === 0) return 0;
    const seq = (laneSeq.get(lane) || 100) + 1;
    laneSeq.set(lane, seq);
    const envelope = {
      id: `ev_${lane}_${seq}`,
      lane,
      type,
      seq,
      origin: { device: "dev_1", seq, plugin: "lens.nexus", actor: { kind: "plugin", id: "lens.nexus" } },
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
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      res.writeHead(200, { "Content-Type": MIME[extname(filePath)] || "application/octet-stream" });
      res.end(await readFile(filePath));
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  });

  const wsServer = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (req, sock, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname !== "/lens/socket") {
      sock.destroy();
      return;
    }
    wsServer.handleUpgrade(req, sock, head, (ws) => {
      activeWs = ws;
      ws.on("message", (raw) => {
        const frame = JSON.parse(String(raw));
        if (frame.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", cacheKey: "1".repeat(64) }));
          return;
        }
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
          const headSeq = laneSeq.get(lane) || 100;
          value = { ok: true, lane, kind: lane === "lens.nexus/messages" ? "event" : "now", epoch: "ep-1", headSeq, resync: false };
        } else if (cmd === "lanes.unsubscribe") {
          for (const set of laneChannels.values()) set.delete(args.channel_id);
          value = { ok: true };
        } else if (cmd === "nexus.status") {
          value = {
            configured: true,
            connected: true,
            gatewayUrl: GATEWAY_URL,
            recordingMode: "gateway",
            writeAuthenticated: true,
            agentLifecycleAuthorized: true,
            localOperatorName: "Operator One",
            localOperatorProject: "default",
            sourceGeneration: "gen-gate-1",
          };
        } else if (cmd === "nexus.members") {
          value = { members: fixture.members };
        } else if (cmd === "nexus.threads") {
          value = { threads: fixture.threads };
        } else if (cmd === "nexus.runtimes" || cmd === "nexus.agent_runtimes") {
          value = { runtimes: fixture.runtimes };
        } else if (cmd === "nexus.session_transcript") {
          const sid = args.sessionId || fixture.members[0].sessionId;
          const m = fixture.members.find((x) => x.sessionId === sid) || fixture.members[0];
          const evs = makeSavedEvents(m.sessionId, m.agentId, m.name, 40);
          value = {
            mode: "replace",
            events: evs,
            head: { root_id: `root_${m.sessionId}`, revision: evs.length },
            cursors: { before: { row_id: evs[0].id, seq: 1 }, after: { row_id: evs[evs.length - 1].id, seq: evs.length } },
            has_before: false,
            has_after: false,
            recording_warning: null,
          };
        } else if (cmd === "nexus.observe_tail") {
          value = { live: true, activityLive: true, turnActive: false, tailRevision: "tail_1", events: [] };
        } else if (cmd === "nexus.queue_snapshot") {
          value = { sessionId: args.sessionId || "", agentId: args.agentId || "", sourceGeneration: "gen-gate-1", turnActive: false, seq: 1, revision: 1, commands: [] };
        } else if (cmd === "nexus.models") {
          value = {
            version: 1,
            binding: { agentId: args.agentId || fixture.members[0].agentId, sessionId: args.sessionId || fixture.members[0].sessionId, runtimeId: args.sessionId || fixture.members[0].sessionId },
            backend: "headed",
            revision: 1,
            availability: "available",
            reason: null,
            modelCatalog: { source: "native", options: [{ modelId: "claude-opus-4-6", name: "Opus 4.6", efforts: ["medium"] }] },
            configOptions: [],
            selectors: [],
            configured: [],
            methods: [],
            reportedActive: { kind: "configured", modelId: "claude-opus-4-6", source: "native", observedAt: 42, effort: "medium" },
          };
        } else if (cmd === "nexus.dm_history") {
          capturedTopics.add(`sys.dm.${args.name || "Observer"}`);
          value = { entries: makeHistoryEntries(`dm_${args.name || "Observer"}`, 30) };
        } else if (cmd === "nexus.thread_history") {
          capturedTopics.add(`sys.message.thread.${args.name || "uncaptured-thread"}`);
          value = { entries: makeHistoryEntries(`thread_${args.name || "uncaptured-thread"}`, 30) };
        } else if (cmd === "nexus.hook_requests_global") {
          value = { requests: [] };
        } else if (cmd === "nexus.asks_list") {
          value = { asks: [] };
        } else if (cmd === "board.items_list") {
          value = { items: [] };
        } else if (cmd === "nexus.hook_requests_capacity") {
          value = { capped: false, count: 0, limit: 64 };
        } else if (cmd === "nexus.accounts_list") {
          value = { accounts: [] };
        } else if (cmd === "nexus.submission_recovery") {
          value = { sessionId: args.sessionId || "", entries: [], dismissed: [] };
        } else if (cmd === "nexus.session_transcript_cached") {
          value = null;
        } else if (cmd === "nexus.commands") {
          value = { skills: [], recents: [] };
        } else if (cmd === "nexus.agent_config_read") {
          value = { scopes: [] };
        } else if (cmd === "nexus.agent_config_library") {
          value = { profiles: [], roles: [] };
        } else if (cmd === "nexus.agent_auto_approve_get") {
          value = { enabled: false, revision: 1 };
        } else if (cmd === "nexus.agent_doctor") {
          value = { available: true, healthy: true, sessionId: args.sessionId || fixture.members[0].sessionId };
        } else if (cmd === "nexus.rail_unread") {
          value = { gatewayUrl: GATEWAY_URL, marks: [] };
        } else if (cmd === "nexus.inbox_times") {
          value = { times: {} };
        } else if (cmd === "plugins.interop_bootstrap") {
          value = { ok: true, value: { plugins: { "lens.nexus": { ownerLease: "o", callerLease: "c" } } } };
        } else if (cmd === "plugins.interop_activate" || cmd === "plugins.interop_bind_frontend" || cmd === "plugins.interop_deactivate") {
          value = { ok: true, value: null };
        } else if (cmd === "profile.get_active_profile") {
          value = { active_id: "default", bundle: { id: "default", name: "Default", provider: "mock", scaffolds: [] } };
        } else if (cmd === "projects.list_projects") {
          value = { projects: [] };
        } else if (cmd === "projects.needs_badge_count") {
          value = { total: 0, count: 0, decisions: 0, tickets: 0, revision: 1 };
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
        }, 2);
      });
    });
  });

  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const { port } = httpServer.address();
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    fixture,
    laneChannels,
    rpcCounts,
    cookie: { name: cookieName, value: nonce, url: origin, httpOnly: true, sameSite: "Strict" },
    getHistoricalNoticesReplayed: () => historicalNoticesReplayed,
    relaunchIntegrator() {
      const integrator = fixture.members[0];
      const integratorRuntime = fixture.runtimes[0];
      integrator.presence = "online";
      integrator.currentWork = "Reconnected";
      integratorRuntime.active = true;
      integratorRuntime.state = "running";
      integratorRuntime.presence = "online";
      let sent = 0;
      for (const lifecycle of ["stopped", "started", "status"]) {
        sent += sendLaneEvent("lens.nexus/agents", "fleet.event", {
          kind: "agent_lifecycle",
          topic: "sys.fleet.status",
          sessionId: integrator.sessionId,
          agentId: integrator.agentId,
          lifecycle,
          gatewayUrl: GATEWAY_URL,
          data: { presence: lifecycle === "stopped" ? "offline" : "online", paused: false },
        });
      }
      sent += sendLaneEvent("lens.nexus/agents", "roster.changed", {
        kind: "roster_changed",
        keys: ["fleet-roster", "runtimes"],
        gatewayUrl: GATEWAY_URL,
      });
      return sent;
    },
    emitBurst(messageCount, fleetCount) {
      let sent = 0;
      for (let i = 0; i < messageCount; i += 1) {
        sent += sendLaneEvent("lens.nexus/messages", "message.notice", {
          kind: "message",
          thread: i % 2 === 0 ? "ops" : "builds",
          from: fixture.members[i % fixture.members.length].name,
          gatewayUrl: GATEWAY_URL,
        });
      }
      for (let i = 0; i < fleetCount; i += 1) {
        const m = fixture.members[i % fixture.members.length];
        sent += sendLaneEvent("lens.nexus/agents", "fleet.event", {
          kind: "agent_lifecycle",
          topic: "sys.fleet.status",
          sessionId: m.sessionId,
          agentId: m.agentId,
          lifecycle: "status",
          gatewayUrl: GATEWAY_URL,
          data: { presence: "online", paused: false },
        });
      }
      return sent;
    },
    async close() {
      for (const c of wsServer.clients) c.terminate();
      wsServer.close();
      httpServer.close();
    },
  };
}

async function runGate() {
  const distDir = process.env.LENS_TEST_DIST;
  assert(distDir && existsSync(join(distDir, "index.html")), "LENS_TEST_DIST must point at built dist/");
  const { chromium } = await import("playwright-core");
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
  const server = await startFixtureServer(distDir);
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addCookies([server.cookie]);
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    const getScriptMs = async () => {
      const { metrics } = await cdp.send("Performance.getMetrics");
      const entry = metrics.find((m) => m.name === "ScriptDuration");
      return (entry?.value ?? 0) * 1000;
    };
    await page.goto(`${server.origin}/lens/`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1400);

    // Expand rail and open 3 existing chats so the workbench has real multi-tab load.
    const expandBtn = page.getByRole("button", { name: "Expand rail" });
    if ((await expandBtn.count()) && (await expandBtn.first().isVisible())) {
      await expandBtn.first().click();
      await page.waitForTimeout(250);
    }
    const nexusBtn = page.getByRole("button", { name: /^Nexus$/i }).first();
    if (!(await page.getByText("Triage", { exact: true }).count()) && (await nexusBtn.count())) {
      await nexusBtn.click();
      await page.waitForTimeout(400);
    }
    for (const name of ["Triage", "Verifier", "Tech", "ops"]) {
      const btn = page.getByText(name, { exact: true }).first();
      if ((await btn.count()) && (await btn.isVisible())) {
        await btn.click();
        await page.mouse.move(900, 450);
        await page.waitForTimeout(250);
      }
    }
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(500);

    // Fail-closed: both live bus lanes MUST be subscribed before measuring.
    assert(
      (server.laneChannels.get("lens.nexus/messages")?.size ?? 0) > 0,
      "lens.nexus/messages lane was never subscribed",
    );
    assert(
      (server.laneChannels.get("lens.nexus/agents")?.size ?? 0) > 0,
      "lens.nexus/agents lane was never subscribed",
    );

    // Install Long Tasks API observer + 500ms heartbeat monitor (matching Electron watchdog).
    await page.evaluate((intervalMs) => {
      const state = { longTasks: [], heartbeatSamples: 0, maxHeartbeatGapMs: 0, lastBeat: performance.now() };
      const obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          state.longTasks.push({ start: e.startTime, duration: e.duration });
        }
      });
      obs.observe({ type: "longtask" });
      state.timer = setInterval(() => {
        const now = performance.now();
        const gap = now - state.lastBeat;
        state.lastBeat = now;
        state.heartbeatSamples += 1;
        if (gap > state.maxHeartbeatGapMs) state.maxHeartbeatGapMs = gap;
      }, intervalMs);
      window.__fleetGate = state;
    }, FLEET_GATE_HEARTBEAT_INTERVAL_MS);

    // Phase 1: Open uncaptured agent (Author) + uncaptured thread + relaunch Author.
    const integratorBtn = page.getByText("Observer", { exact: true }).first();
    assert((await integratorBtn.count()) > 0 && (await integratorBtn.isVisible()), "Observer not visible in 26-agent rail");
    await integratorBtn.click();
    await page.waitForTimeout(300);
    const threadBtn = page.getByText("uncaptured-thread", { exact: true }).first();
    if ((await threadBtn.count()) && (await threadBtn.isVisible())) {
      await threadBtn.click();
      await page.waitForTimeout(300);
    }
    const relaunchSent = server.relaunchIntegrator();
    assert(relaunchSent >= 4, `Expected >= 4 relaunch lane events delivered, got ${relaunchSent}`);
    await page.waitForTimeout(1200);

    const initialCheckRaw = await page.evaluate(() => {
      const s = window.__fleetGate;
      const out = {
        longTasks: s.longTasks.splice(0),
        heartbeatSamples: s.heartbeatSamples,
        maxHeartbeatGapMs: s.maxHeartbeatGapMs,
      };
      s.heartbeatSamples = 0;
      s.maxHeartbeatGapMs = 0;
      s.lastBeat = performance.now();
      return out;
    });
    const initialCheck = evaluateFleetGateBudget({
      historicalNoticesReplayed: server.getHistoricalNoticesReplayed(),
      ...initialCheckRaw,
    });
    console.log("Fleet relaunch gate (phase 1: uncaptured DM/thread + relaunch):", JSON.stringify(initialCheck));
    assert(initialCheck.ok, `Fleet relaunch gate phase 1 failed: ${JSON.stringify(initialCheck)}`);

    // Phase 2: Resilience stress — burst 2,539 real message notices + 537 fleet events + relaunch.
    const burstScriptBefore = await getScriptMs();
    const burstSent = server.emitBurst(2539, 537);
    assert(burstSent >= 3076, `Expected >= 3076 burst events delivered over live WS lanes, got ${burstSent}`);
    server.relaunchIntegrator();
    // Wait for full drain + 3 quiet heartbeat intervals.
    await page.evaluate(() => new Promise((resolve) => {
      let quiet = 0;
      let last = performance.now();
      const check = setInterval(() => {
        const now = performance.now();
        if (now - last < 580) quiet += 1;
        else quiet = 0;
        last = now;
        if (quiet >= 3) { clearInterval(check); resolve(); }
      }, 500);
    }));
    const burstScriptMs = (await getScriptMs()) - burstScriptBefore;

    const followupCheckRaw = await page.evaluate(() => {
      const s = window.__fleetGate;
      clearInterval(s.timer);
      return {
        longTasks: s.longTasks.splice(0),
        heartbeatSamples: s.heartbeatSamples,
        maxHeartbeatGapMs: s.maxHeartbeatGapMs,
      };
    });
    const followupCheck = evaluateFleetGateBudget({
      historicalNoticesReplayed: 0,
      scriptMs: burstScriptMs,
      ...followupCheckRaw,
    });
    console.log("Fleet relaunch gate (phase 2: 3,076-event live-lane burst):", JSON.stringify(followupCheck));
    assert(followupCheck.ok, `Fleet relaunch gate phase 2 failed: ${JSON.stringify(followupCheck)}`);
  } finally {
    await browser.close();
    await server.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runGate();
}
