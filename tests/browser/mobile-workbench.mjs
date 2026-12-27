// Run: node tests/browser/mobile-workbench.mjs
// Exercise the real /lens/ entry and runtime, never an installed desktop or Gateway.
import assert from "node:assert/strict";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";
import { WebSocket, WebSocketServer } from "ws";
import { auditPhoneLayout as audit } from "./phone-layout.mjs";
import { replicaResult } from "../../electron/mobileReplica.cjs";
import { editorFixture, checkLineComments } from "./phone-line-comments.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cacheDir = await mkdtemp(join(tmpdir(), "lens-mobile-test-"));
let browser, server;
const release = process.env.LENS_TEST_DIST;
const nexusBuild = process.env.LENS_BUILD_FLAVOR === "nexus" ||
  (release && process.env.LENS_BUILD_FLAVOR !== "prealpha-dev");
const probe = Number(process.env.LENS_PROBE_CALLS);
const replicaProbe = process.env.LENS_PROBE_REPLICA === "1";
const editor = process.env.LENS_PROBE_EDITOR === "1";
const restoreHistory = process.env.LENS_PROBE_HISTORY === "1";
const perfProbe = process.env.LENS_PROBE_PERF === "1";
if (perfProbe) assert(release, "Perf checks require LENS_TEST_DIST pointing at production assets");
const lastChatProbe = process.env.LENS_PROBE_LAST_CHAT === "1";
const composerProbe = lastChatProbe || perfProbe || process.env.LENS_PROBE_COMPOSER === "1";
const boardCacheProbe = process.env.LENS_PROBE_BOARD_CACHE === "1";
const projectsProbe = process.env.LENS_PROBE_PROJECTS === "1";
const boardProbe = projectsProbe || boardCacheProbe || process.env.LENS_PROBE_BOARD === "1";

async function checkProjects(page, nav) {
  await nav.getByRole("button", { name: "Projects", exact: true }).tap();
  const home = page.locator(".lens-projects-home:visible");
  await home.locator(".ph-card-name").first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  const visibleTitles = page.getByText("Projects Center", { exact: true }).filter({ visible: true });
  for (const width of [390, 320, 430]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await visibleTitles.count(), 1, "Only the phone header should title Projects Center");
    assert.equal(await home.locator(".ph-cards-hint:visible").count(), 0);
    assert.equal(await home.evaluate(el => el.closest(".lens-tile-slot").clientWidth), width);
    assert(await home.locator(".ph-project-card").evaluateAll((cards, w) =>
      cards.length === 2 && cards.every(card => card.clientWidth >= w - 48), width));
    assert(await home.locator(".ph-card-name").evaluateAll(names => names.every(name =>
      name.scrollWidth <= name.clientWidth + 1 && name.scrollHeight <= name.clientHeight + 1)), "Project name clipped");
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await home.locator(".ph-cards-hint").waitFor();
  await home.getByRole("heading", { name: "Projects Center" }).waitFor();
  console.log("Projects: one phone title, full-width cards and wrapping names at 320/390/430px; desktop heading and hint retained");
}

// LENS_PROBE_BOARD=1: project a real nested desktop split on a phone.
async function checkBoard(page, nav) {
  const desktop = { width: 1280, height: 900 };
  await nav.getByRole("button", { name: "Board", exact: true }).tap();
  await page.locator("[data-phone-list]").waitFor();
  await page.setViewportSize(desktop);
  await page.locator("html:not([data-lens-phone])").waitFor();
  await page.keyboard.press("Control+Backslash");
  await page.locator(".lens-tile-split-row").first().waitFor();
  await page.keyboard.press("Control+Shift+Backslash");
  await page.locator(".lens-tile-split-row .lens-tile-split-column").first().waitFor();
  const slots = page.locator(".lens-tiled-main .lens-tile-slot:visible");
  const desktopSizes = () => slots.evaluateAll(nodes => nodes.map(n => [n.clientWidth, n.clientHeight]));
  const before = await desktopSizes();
  assert.equal(before.length, 3);
  await page.setViewportSize({ width: 390, height: 844 });
  const list = page.locator("[data-phone-list]:visible");
  const row = list.locator(".lens-board-triage-row").filter({ hasText: "T-1300" });
  await row.waitFor({ timeout: 12000 });
  await page.evaluate(() => document.fonts.ready);
  const width = (await list.boundingBox()).width;
  assert(width >= 386, "390px phone Board list width: " + width);
  assert.equal(await page.locator(".lens-board-header-controls:visible").count(), 0, "Duplicate Board toolbar");
  if (process.env.LENS_DRAWER_SHOTS) await page.screenshot({ path: join(process.env.LENS_DRAWER_SHOTS, "Board.png") });
  const toolbar = page.getByRole("group", { name: "Filter tickets by status" });
  const status = toolbar.getByRole("button").nth(1);
  await status.tap();
  const search = page.getByRole("button", { name: "Search tickets", exact: true });
  assert.equal((await search.boundingBox()).y, (await status.boundingBox()).y);
  await search.tap();
  const query = page.getByRole("textbox", { name: "Search tickets", exact: true });
  await query.fill("T-12345");
  await row.waitFor({ state: "hidden" });
  await list.getByText("T-12345", { exact: true }).waitFor();
  await query.fill("missing-ticket-999");
  await list.getByText("No matching tickets").waitFor();
  await page.getByRole("button", { name: "Close search", exact: true }).tap();
  await row.waitFor();
  assert.equal(await status.getAttribute("aria-pressed"), "true");
  assert.equal(await slots.count(), 1);
  assert(await slots.evaluate(el => el.clientHeight === el.closest(".lens-tile-region").clientHeight),
    "Nested split should use the full height");
  assert((await row.boundingBox()).width >= width - 36, "Board card should fill the list between its gutters");
  assert((await row.locator(".lens-board-triage-title").boundingBox()).width >= width - 68, "Title too narrow");
  for (const field of [".lens-board-alias", ".lens-board-ref-column", ".lens-board-triage-title"]) {
    assert(await list.locator(field).evaluateAll(nodes => nodes.length === 2 &&
      nodes.every(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)),
      "Board clips " + field);
  }
  await page.setViewportSize(desktop);
  await page.locator("html:not([data-lens-phone])").waitFor();
  assert.deepEqual(await desktopSizes(), before, "Desktop split sizes changed");
  console.log("390px: split Board uses full page; ticket IDs and titles fit");
}

async function checkComposer(page) {
  const title = page.locator(".lens-phone-title-slot .lens-phone-identity");
  await title.getByText("Opus 5.5", { exact: false }).waitFor();
  const row = page.locator("[data-phone-composer]:visible");
  const add = row.getByRole("button", { name: "Add content" });
  const input = row.locator("textarea");
  const send = row.getByRole("button", { name: "Send" });
  assert.equal(await input.getAttribute("placeholder"), "Message River");
  assert.equal(await row.locator("button").count(), 2);
  const tools = page.getByRole("button", { name: "Chat tools" });
  const shell = page.locator('[data-frame-item=chat-tools] [data-testid="nexus-lane-shell-btn"]');
  await shell.waitFor({ state: "hidden" });
  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    for (const button of [add, title, send, tools, page.locator(".lens-phone-title-slot .lens-composer-terminal-door")]) {
      await onScreen(button, "Composer control");
      const box = await button.boundingBox();
      assert(box.width >= 44 && box.height >= 44);
    }
    assert(await title.evaluate(el => [...el.children].every(child => child.scrollWidth <= child.clientWidth + 1)), "Clipped title at " + width);
    assert(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.offsetHeight <= 45), "Wrap at " + width);
    if (width === 390) {
      await input.fill("Before viewing");
      await page.locator(".lens-phone-title-slot .lens-composer-terminal-door").tap();
      await page.getByRole("button", { name: "Open terminal", exact: true }).tap();
      const lane = page.getByTestId("nexus-lane-terminal");
      const viewport = lane.locator(".terminal-pane-host");
      await viewport.getByText("Viewer sample", { exact: false }).first().waitFor();
      await onScreen(lane.getByText("Read only", { exact: true }), "Read-only indicator");
      const noKeyboard = () => page.evaluate(() => !document.activeElement.matches("input,textarea,[contenteditable=true]"));
      assert(await noKeyboard(), "Attaching does not focus the keyboard");
      await viewport.tap();
      assert(await noKeyboard(), "Tapping the terminal does not focus the keyboard");
      const touch = await page.context().newCDPSession(page);
      try {
        const dispatch = (type, x) => touch.send("Input.dispatchTouchEvent", { type, touchPoints: x ? [{ x, y: 350 }] : [] });
        await dispatch("touchStart", 300);
        await dispatch("touchMove", 225);
        await dispatch("touchMove", 150);
        await dispatch("touchEnd");
      } finally {
        await touch.detach();
      }
      await page.waitForFunction(() => document.querySelector(".nx-lane-terminal .terminal-pane-host")?.scrollLeft > 0);
      assert(await viewport.evaluate(el => {
        const box = el.getBoundingClientRect();
        const nav = document.querySelector(".lens-phone-nav").getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && box.bottom <= nav.top &&
          document.documentElement.scrollWidth <= innerWidth;
      }), "Wide PTY stays scrollable inside the phone");
      const back = page.getByTestId("nexus-lane-terminal-back-chat");
      await onScreen(back, "Back to chat");
      assert((await back.boundingBox()).height >= 44);
      await back.tap();
      await lane.waitFor({ state: "hidden" });
      assert.equal(await input.inputValue(), "Before viewing");
    }
    if (process.env.LENS_COMPOSER_SHOTS) await page.screenshot({ path: join(process.env.LENS_COMPOSER_SHOTS, `composer-${width}.png`) });
  }
  await tools.tap();
  await onScreen(shell, "Shell");
  await onScreen(page.getByRole("button", { name: "Open tabs" }), "Open tabs");
  await page.locator(".lens-phone-head").getByRole("button", { name: "Back" }).tap();
  await shell.waitFor({ state: "hidden" });
  await page.locator(".lens-phone-head").getByRole("button", { name: "Forward" }).tap();
  await onScreen(shell, "Shell restored by Forward");
  await tools.tap();
  await shell.waitFor({ state: "hidden" });
  await input.fill("My draft");
  await add.tap();
  const menu = page.locator(".lens-composer-attach-menu:visible");
  await menu.waitFor();
  assert(!(await menu.innerText()).includes("Opus"));
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  await title.tap();
  await page.locator(".lens-composer-model-menu:visible").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await input.inputValue(), "My draft");
  console.log("Phone composer passed at 320, 360, 390 and 430 px");
}

async function onScreen(element, label) {
  await element.waitFor({ state: "visible" });
  const visible = await element.evaluate(node => {
    const box = node.getBoundingClientRect();
    const center = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return box.left >= -1 && box.right <= innerWidth + 1 && box.top >= -1 && box.bottom <= innerHeight + 1
      && node.contains(center);
  });
  assert(visible, label + " is clipped or covered");
}

async function interruptedStartup(origin) {
  const context = await browser.newContext({ viewport: { width: 360, height: 720 }, isMobile: true });
  try {
    await context.routeWebSocket(/.*/, ws => ws.onMessage(data => {
      if (JSON.parse(data).type === "ping") ws.send(JSON.stringify({ type: "pong" }));
    }));
    const page = await context.newPage();
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route("**/src/app/main.tsx*", async route => {
      await held;
      await route.abort();
    });
    const request = page.waitForRequest("**/src/app/main.tsx*", { timeout: 10000 });
    await page.goto(origin + "/lens/", { waitUntil: "domcontentloaded" });
    await request;
    const boot = page.locator("[data-lens-boot]");
    assert(await boot.isVisible(), "Socket opened but renderer is still loading: no visible status");
    release();
    await boot.getByText("Lens couldn’t load.").waitFor({ timeout: 3000 });
    await onScreen(boot.getByRole("link", { name: "Reload Lens" }), "Reload after asset failure");
  } finally {
    await context.close();
  }
}

const PERF_MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

function isLoopbackAddress(address) {
  return address === "127.0.0.1" || address === "::ffff:127.0.0.1" || address === "::1";
}

function hasValidCookieToken(cookieHeader, name, expectedHex) {
  if (typeof cookieHeader !== "string" || !cookieHeader) return false;
  const expected = Buffer.from(expectedHex, "utf8");
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const actual = Buffer.from(part.slice(eq + 1).trim(), "utf8");
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) return true;
  }
  return false;
}

async function startPerfLoopbackHarness(distDir, attachSocket, faults) {
  const distRoot = await realpath(resolve(distDir));
  const nonce = randomBytes(16).toString("hex");
  const cookieName = "lens_perf_ws";
  const wss = new WebSocketServer({ noServer: true });
  let expectedHost = "";
  let expectedOrigin = "";

  const httpServer = createHttpServer(async (req, res) => {
    if (
      !isLoopbackAddress(req.socket.remoteAddress ?? "") ||
      req.headers.host !== expectedHost ||
      !hasValidCookieToken(req.headers.cookie, cookieName, nonce)
    ) {
      res.writeHead(403, { Connection: "close" });
      res.end("Forbidden");
      return;
    }
    const pathname = new URL(req.url || "/", expectedOrigin).pathname;
    if (pathname === "/__inspect/perf") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "GET" || !pathname.startsWith("/lens/")) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    let relPath;
    try {
      relPath = decodeURIComponent(pathname.slice(6) || "index.html");
    } catch {
      res.writeHead(400);
      res.end("Bad request");
      return;
    }
    const candidate = resolve(distRoot, relPath);
    if (candidate !== distRoot && !candidate.startsWith(distRoot + sep)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    try {
      const real = await realpath(candidate);
      if (real !== distRoot && !real.startsWith(distRoot + sep)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      const body = await readFile(real);
      const mime = PERF_MIME_TYPES[extname(real).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  });

  httpServer.on("upgrade", (req, sock, head) => {
    if (
      !isLoopbackAddress(req.socket.remoteAddress ?? "") ||
      req.headers.host !== expectedHost ||
      req.headers.origin !== expectedOrigin ||
      !hasValidCookieToken(req.headers.cookie, cookieName, nonce)
    ) {
      sock.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      sock.destroy();
      return;
    }
    const pathname = new URL(req.url || "/", expectedOrigin).pathname;
    if (pathname !== "/lens/socket") {
      faults.push("Unexpected socket: " + pathname);
      sock.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      sock.destroy();
      return;
    }
    wss.handleUpgrade(req, sock, head, rawWs => {
      attachSocket({
        send: data => rawWs.send(data),
        close: opts => rawWs.close(opts?.code ?? 1000, opts?.reason ?? ""),
        onMessage: fn => rawWs.on("message", buf => fn(buf.toString())),
      });
    });
  });

  const sockets = new Set();
  httpServer.on("connection", sock => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  let closing;
  const close = () => {
    if (!closing) {
      closing = (async () => {
        for (const client of wss.clients) client.terminate();
        for (const sock of sockets) sock.destroy();
        await new Promise(resolveClose => wss.close(() => resolveClose()));
        httpServer.closeAllConnections?.();
        if (httpServer.listening) {
          await new Promise(resolveClose => httpServer.close(() => resolveClose()));
        }
      })();
    }
    return closing;
  };

  try {
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
    const { port } = httpServer.address();
    expectedHost = "127.0.0.1:" + port;
    expectedOrigin = "http://" + expectedHost;

    // Prove unauthenticated same-host loopback processes cannot attach.
    await new Promise((resolveProbe, rejectProbe) => {
      const probe = new WebSocket("ws://" + expectedHost + "/lens/socket", {
        origin: expectedOrigin,
        handshakeTimeout: 3000,
      });
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) rejectProbe(err);
        else resolveProbe();
      };
      const timer = setTimeout(() => {
        probe.terminate();
        finish(new Error("Loopback WS negative probe timed out"));
      }, 3000);
      timer.unref?.();
      probe.once("unexpected-response", (_req, res) => {
        res.resume();
        probe.terminate();
        if (res.statusCode === 403) finish();
        else finish(new Error("Expected 403 for unauthenticated loopback WS, got " + res.statusCode));
      });
      probe.once("open", () => {
        probe.terminate();
        finish(new Error("Unauthenticated loopback WS was accepted"));
      });
      probe.once("error", err => {
        finish(err);
      });
    });
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }

  return {
    origin: expectedOrigin,
    cookie: { name: cookieName, value: nonce, url: expectedOrigin, httpOnly: true, sameSite: "Strict" },
    close,
  };
}

async function smoke(width, origin, profiles) {
  const context = await browser.newContext({
    viewport: { width, height: 844 }, screen: perfProbe || (boardProbe && !boardCacheProbe) ? { width: 1280, height: 900 } : { width, height: 844 },
    hasTouch: true, isMobile: true,
  });
  const faults = [];
  const commands = new Set();
  const counts = {};
  const replies = {
    "profile.get_active_profile": profiles.TEST_ACTIVE_PROFILE,
    "profile.apply_profile": profiles.TEST_APPLY_RESULT,
    "sessions.init_agent": profiles.TEST_APPLY_RESULT,
    "sessions.list_sessions": { sessions: [] },
    "profile.list": { profiles: [] },
    "scaffolds.providers": { groups: [] },
    "scaffolds.list": { scaffolds: [] },
    "projects.list_projects": { projects: [] },
    "projects.needs_badge_count": { count: 0, decisions: 0, tickets: 0, revision: 1 },
    "projects.action_items_list": { items: [] },
    "context.rewinds": { snapshots: [] },
    // The plugin gate expects its own reply *inside* the IPC result.
    "plugins.interop_bootstrap": { ok: true, value: {
      plugins: { "lens.nexus": { ownerLease: "fixture-owner", callerLease: "fixture-caller" } },
    } },
    "plugins.interop_activate": { ok: true, value: null },
    "plugins.interop_bind_frontend": { ok: true, value: null },
    "plugins.interop_deactivate": { ok: true, value: null },
    "nexus.status": {
      configured: true, connected: true, gatewayUrl: "https://fixture.invalid", recordingMode: "gateway",
      writeAuthenticated: true, localOperatorName: "Operator", localOperatorProject: "default",
    },
    "nexus.threads": { threads: [] },
    "nexus.runtimes": { runtimes: [] },
    "nexus.asks_list": { asks: [] },
    "nexus.session_transcript": { events: [], head: { root_id: "file", revision: 1 },
      cursors: {}, has_before: false, has_after: false, recording_warning: null },
    "nexus.observe_tail": { live: true, turnActive: false, events: [
      { id: "live", role: "agent", text: "Hi @Lake [Guide](https://guide.invalid/)", when: 1 },
      { id: "last", role: "user", text: "Latest submission", when: 2 },
    ] },
    "nexus.members": { members: [{
      agentId: "a_fixture", identity: "fixture", name: "River", sessionId: "s_fixture",
      agent: "codex", role: null, presence: "online", currentWork: null,
    }] },
    getUserHomePath: "/fixture",
    "workspace.read_workspace_tree": { path: "/fixture", root: { name: "fixture", path: "/fixture", is_dir: true, children: [] } },
  };
  if (editor) Object.assign(replies, editorFixture());
  if (projectsProbe) Object.assign(replies, {
    "projects.list_projects": { projects: ["Lens mobile experience and interface design", "NexusLongUnbrokenProjectNameForSmallScreens"].map((name, i) =>
      ({ id: "project-" + i, name, session_count: 0, created_at: 1, updated_at: 1 })) },
    "projects.project_activity_list": { items: [] },
    "projects.action_decisions_list": { decisions: [] },
  });
  if (editor && process.env.LENS_PROBE_DRAWERS === "1") {
    replies["nexus.observe_tail"].events[0].text += " [Notes](" + replies["workspace.read_workspace_file"].path + ")";
  }
  if (boardProbe) replies["projects.action_items_list"].items = [
    { id: "ticket-1", ref: "T-1300", status: "backlog", priority: "urgent",
      title: "Ensure the full title remains readable on a phone when a long ticket spans multiple lines" },
    { id: "ticket-2", ref: "T-12345", title: "Verify keyboard navigation", status: "backlog", priority: "urgent" },
  ];
  if (composerProbe) {
    replies["nexus.terminal_attach"] = { attachId: "fixture-attachment" };
    const runtime = JSON.parse(await readFile(join(root, "plugins/lens.nexus/tests/fixtures/runtime.telemetry.json"), "utf8"));
    Object.assign(runtime, { runtimeId: "s_fixture", agentId: "a_fixture", name: "River", harness: "claude", capabilities: ["attach"] });
    runtime.modelReport.configured = { capability: "supported", status: "observed",
      observation: { modelId: "claude-opus-5-5", source: "native", observedAt: 20 } };
    replies["nexus.members"].members[0].agent = "claude";
    replies["nexus.runtimes"] = replies["nexus.agent_runtimes"] = { runtimes: [runtime] };
    replies["nexus.models"] = {
      version: 1, binding: { agentId: "a_fixture", sessionId: "s_fixture", runtimeId: "s_fixture" },
      backend: "headed", revision: 7, availability: "available", reason: null,
      modelCatalog: { source: "native", options: [{ modelId: "claude-opus-5-5", name: "Opus 5.5", efforts: ["low", "medium", "high"] }] },
      configOptions: [], selectors: [], configured: [], methods: ["_nexus/session/queue_model_switch"],
      reportedActive: { kind: "configured", modelId: "claude-opus-5-5", source: "native", observedAt: 42, effort: "medium" },
    };
  }
  if (!probe) {
    const members = replies["nexus.members"].members;
    members.push({ ...members[0], agentId: "a_lake", sessionId: "s_lake", identity: "lake", name: "Lake" });
  } else {
    const members = replies["nexus.members"].members;
    for (let i = 1; i < probe; i++) members.push({ ...members[0],
      agentId: "a_" + i, sessionId: "s_" + i, identity: "reader" + i, name: "Reader" + i });
  }
  const stress = perfProbe ? await import("./renderer-perf.mjs") : null;
  let perfHarness;
  let pageOrigin = origin;
  const socketOrigin = origin.replace("http:", "ws:");
  let interrupted = false;
  let restored = false;
  let interruptedMount = false;
  let socket;
  const budget = {};
  const deltas = [];
  let restoring = false;
  let readyWhileHeld = false;
  let silentSocket;
  let readyAt;
  const heldChannels = [];
  const restoreOrder = [];
  let holdReads = false;
  const held = [];
  let holdBoard = false;
  const heldBoard = [];
  let broken;
  let recovered = 0;
  let dropBinding = false;
  const stages = [];
  const attachSocket = ws => {
    socket = ws;
    ws.onMessage(data => {
      const frame = JSON.parse(data);
      if (ws === silentSocket) return;
      if (lastChatProbe && frame.bootStage) stages.push(frame.bootStage);
      if (dropBinding && frame.command === "plugins.interop_bind_frontend") {
        dropBinding = false;
        return;
      }
      if (restoring && frame.bootStage === "rpc_ready") {
        readyAt = Date.now();
        readyWhileHeld = true;
      }
      if (frame.type === "ping") return ws.send(JSON.stringify({
        type: "pong", cacheKey: frame.replica === 1 ? "1".repeat(64) : undefined,
      }));
      if (frame.type !== "invoke" && frame.type !== "desktop") return;
      counts[frame.command] = (counts[frame.command] ?? 0) + 1;
      if (width === 430 && frame.command === "profile.apply_profile") {
        assert(!interruptedMount, "Replayed an interrupted profile change");
        interruptedMount = true;
        return ws.close({ code: 1011, reason: "Lens restarted during profile mount" });
      }
      if (restoreHistory && frame.command === "nexus.session_transcript") {
        if (!broken) {
          broken = ws;
          return ws.close({ code: 1011, reason: "Interrupted open chat" });
        }
        if (ws === broken) return;
        recovered++;
      }
      if (!editor && !restoreHistory && !boardProbe && width === 390 && frame.command === "lanes.subscribe" && frame.args.lane === "lens.nexus/agents") {
        if (!interrupted) {
          interrupted = true;
          return ws.close({ code: 1011, reason: "Lens restarted during login" });
        }
        restored = true;
      }
      commands.add(frame.command);
      const value = stress ? stress.reply(frame, replies) : replicaProbe && frame.command === "nexus.observe_tail" && frame.args.sessionId === "s_lake"
        ? { live: true, turnActive: false, events: [{ id: "lake", role: "agent", text: "Lake's saved page", when: 1 }] }
        : replies[frame.command] ?? { ok: true };
      const result = replicaResult(budget, frame, { type: "result", id: frame.id, envelope: { __lensInvokeResult: true, value } });
      if (result.replica?.ops) deltas.push(frame.command);
      const respond = () => ws.send(JSON.stringify(result));
      if (restoring && frame.command === "lanes.subscribe") {
        restoreOrder.push(frame.args.lane);
        if (frame.args.lane !== "lens.nexus/transcripts") return heldChannels.push(respond);
      }
      if (holdBoard && frame.command === "projects.action_items_list") heldBoard.push({ result, respond });
      else if (holdReads && ["nexus.members", "nexus.session_transcript", "nexus.observe_tail"].includes(frame.command)) held.push(respond);
      else respond();
      if (frame.command === "nexus.terminal_start") {
        const emit = payload => ws.send(JSON.stringify({ type: "event", event: "nexus:terminal",
          payload: { attachId: "fixture-attachment", ...payload } }));
        emit({ seq: 1, kind: "resize", cols: 140, rows: 50 });
        if (stress) return stress.burst(emit);
        emit({ seq: 2, kind: "output", chunk: btoa("Viewer sample " + "x".repeat(115)) });
      }
    });
  };
  try {
    if (perfProbe) {
      perfHarness = await startPerfLoopbackHarness(release, attachSocket, faults);
      pageOrigin = perfHarness.origin;
      await context.addCookies([perfHarness.cookie]);
    }
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === "https://guide.invalid") return route.fulfill({ contentType: "text/html", body: "<p>Guide content</p>" });
      if (perfHarness && url.origin === pageOrigin) return route.continue();
      if (release && url.origin === origin && url.pathname.startsWith("/lens/")) {
        return route.fulfill({ path: join(release, url.pathname.slice(6) || "index.html") });
      }
      if (url.origin === origin && route.request().method() === "GET") return route.continue();
      if (url.origin === origin && url.pathname === "/__inspect/perf") return route.fulfill({ status: 204 });
      faults.push("Unexpected HTTP request to " + url.origin);
      return route.abort();
    });
    if (!perfHarness) {
      await context.routeWebSocket(/.*/, ws => {
        // Vite's development client: leave its mocked connection idle.
        if (ws.url().startsWith(socketOrigin + "/lens/?")) return;
        if (ws.url() !== socketOrigin + "/lens/socket") {
          faults.push("Unexpected socket: " + new URL(ws.url()).pathname);
          return ws.close();
        }
        attachSocket(ws);
      });
    }
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on("pageerror", e => faults.push(e.message));
    await page.goto(pageOrigin + "/lens/", { waitUntil: "domcontentloaded" });
    const nav = page.getByRole("navigation", { name: "Workspace" });
    await nav.waitFor({ timeout: 30000 });
    assert.deepEqual(await nav.getByRole("button").allTextContents(), ["Chats", "Board", "Projects", "More"]);
    if (boardCacheProbe) {
      const board = nav.getByRole("button", { name: "Board", exact: true });
      const list = page.locator("[data-phone-list]:visible");
      const rows = replies["projects.action_items_list"].items;
      const warm = list.getByText(rows[1].title, { exact: true });
      await board.tap();
      await warm.waitFor();
      await page.waitForLoadState("networkidle");
      holdBoard = true;
      rows[1] = { ...rows[1], title: "Changed after reload" };
      const live = list.getByText(rows[1].title, { exact: true });
      await page.reload({ waitUntil: "domcontentloaded" });
      await nav.waitFor({ timeout: 15000 });
      // The saved layout restores the Board. Do not activate it twice.
      await warm.waitFor();
      assert(!await live.isVisible(), "Changed row painted before the live reply");
      await page.waitForLoadState("networkidle");
      assert(heldBoard.length, "Missing Board revalidation");
      assert.deepEqual(heldBoard[0].result.replica?.ops, [[["items"], 1, 1, [rows[1]]]]);
      holdBoard = false;
      for (const { respond } of heldBoard) respond();
      await live.waitFor();
      await warm.waitFor({ state: "hidden" });
      await list.getByText(rows[0].title, { exact: true }).waitFor();
      assert.deepEqual(faults, []);
      console.log("Board: owner cache before live reply; one changed row delivered and rendered");
      return;
    }
    if (boardProbe) {
      await checkBoard(page, nav);
      if (projectsProbe) {
        await page.setViewportSize({ width: 390, height: 844 });
        await checkProjects(page, nav);
      }
      assert.deepEqual(faults, []);
      return;
    }
    if (editor) {
      if (process.env.LENS_PROBE_DRAWERS === "1") {
        const { checkDrawers } = await import("./phone-surface-drawers.mjs");
        await checkDrawers(page, nav);
        assert.deepEqual(faults, []);
        return;
      }
      if (process.env.LENS_PROBE_CARET === "1") {
        const { checkEditCaret } = await import("./phone-edit-caret.mjs");
        await checkEditCaret(page, nav);
      } else await checkLineComments(page, nav);
      assert.deepEqual(faults, []);
      return;
    }
    const logo = page.locator('.lens-phone-head img[alt="Lens"]');
    await onScreen(logo, "Lens logo");
    await logo.evaluate(image => image.decode());
    assert.equal(await logo.evaluate(image => image.naturalWidth), 512);
    // Wait for the asynchronously activated roster as well as the chat
    // session before interrupting a settled connection.
    const chats = page.locator("[data-phone-chats]").getByText("River", { exact: true });
    await nav.getByRole("button", { name: "Chats" }).tap();
    await page.locator("[data-phone-more-drawer]").evaluate(
      node => Promise.all(node.getAnimations().map(animation => animation.finished)));
    if (probe) await chats.scrollIntoViewIfNeeded();
    await onScreen(chats, "Initial roster");
    if (stress) {
      await stress.run({ page, nav, counts });
      assert.deepEqual(faults, []);
      return;
    }
    if (replicaProbe) {
      const { checkWarmSwitch } = await import("./phone-warm-switch.mjs");
      await checkWarmSwitch({ page, nav, commands, counts, deltas, hold: () => { holdReads = true; } });
      holdReads = false;
      for (const reply of held.splice(0)) reply();
      assert.deepEqual(faults, []);
      console.log("Cached roster and chat before wire; unchanged revision; no remote badge calls");
      return;
    }
    if (nexusBuild && !restoreHistory && !composerProbe && !probe) {
      assert.equal(await page.locator("[data-phone-composer]:visible").count(), 0);
      await chats.tap();
      await chats.waitFor({ state: "hidden" });
      await page.locator(".nx-main:visible").getByText("Latest submission", { exact: true }).waitFor();
      if (process.env.LENS_PROBE_RESTORE === "1") {
        restoring = true;
        const before = socket;
        let wakeAt;
        if (process.env.LENS_PROBE_STALE === "1") {
          silentSocket = before;
          await page.waitForTimeout(1300);
          wakeAt = Date.now();
          await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        } else {
          await socket.close({ code: 1011, reason: "isolated reconnect" });
        }
        const deadline = Date.now() + 6000;
        while ((!readyWhileHeld || !heldChannels.length) && Date.now() < deadline) {
          await page.waitForTimeout(50);
        }
        assert.notEqual(socket, before);
        if (wakeAt) {
          console.log(width, "isolated wake to rpc_ready ms", readyAt - wakeAt);
          assert(readyAt - wakeAt < 1000);
        }
        assert.equal(restoreOrder[0], "lens.nexus/transcripts");
        assert(readyWhileHeld && heldChannels.length > 0 && heldChannels.length <= 4);
        restoring = false;
        for (const reply of heldChannels) reply();
        await page.waitForTimeout(400);
        await page.locator(".nx-main:visible").getByText("Latest submission", { exact: true }).waitFor();
        assert.equal(counts["nexus.prompt"] ?? 0, 0);
        console.log(width, "chat ready before", heldChannels.length, "background acknowledgements");
        return;
      }
      await nav.getByRole("button", { name: "Projects", exact: true }).tap();
      await nav.locator('button[aria-current="page"]').filter({ hasText: "Projects" }).waitFor();
      await nav.getByRole("button", { name: "More", exact: true }).tap();
      const more = page.locator("[data-phone-more-drawer]");
      await more.waitFor();
      assert.equal(await more.getByRole("button", { name: "Chat", exact: true }).count(), 0);
      await more.getByRole("button", { name: "Files", exact: true }).tap();
      await page.getByRole("button", { name: "Upload file" }).waitFor();
      assert.deepEqual(faults, []);
      console.log(width + "px: Nexus Chats → Projects → More → Files");
      return;
    }
    if (restoreHistory) {
      await chats.tap();
      await chats.waitFor({ state: "hidden" });
      const deadline = Date.now() + 6000;
      while (!recovered && Date.now() < deadline) await page.waitForTimeout(50);
      assert(broken && recovered, "Reload history on the replacement socket without input");
      await page.locator(".nx-main:visible").getByText("Latest submission", { exact: true }).waitFor();
      await page.getByText(/Could not load history|Lens disconnected\./).first().waitFor({ state: "hidden" });
      assert.equal(counts["nexus.prompt"] ?? 0, 0);
      assert.deepEqual(faults, []);
      console.log("390px: recovered history after socket loss without Retry");
      return;
    }
    if (composerProbe) {
      await chats.tap();
      await chats.waitFor({ state: "hidden" });
      await page.locator(".nx-main:visible").getByText("Latest submission", { exact: true }).waitFor();
      if (lastChatProbe) {
        const composer = page.locator(".lens-composer-input:visible");
        await composer.waitFor();
        await page.waitForLoadState("networkidle");
        const activations = counts["plugins.interop_activate"];
        stages.length = 0;
        dropBinding = true;
        await page.reload({ waitUntil: "domcontentloaded" });
        await nav.waitFor();
        await page.getByRole("status").filter({ hasText: "Opening Nexus" }).first().waitFor();
        await composer.waitFor({ timeout: 10000 });
        await page.locator(".nx-main:visible").getByText("Latest submission", { exact: true }).waitFor();
        assert.equal(dropBinding, false);
        assert.equal(counts["plugins.interop_activate"], activations + 1);
        assert.deepEqual(stages.filter(s => ["chat_surface_mounted", "first_transcript_rows"].includes(s)),
          ["chat_surface_mounted", "first_transcript_rows"]);
        assert.equal(counts["nexus.prompt"] ?? 0, 0);
        assert.deepEqual(faults, []);
        console.log("Restored chat after a lost binding reply without switching tabs");
        return;
      }
      await checkComposer(page);
      assert.equal(counts["nexus.terminal_input"] ?? 0, 0);
      assert.equal(counts["nexus.terminal_resize"] ?? 0, 0);
      assert.deepEqual(faults, []);
      return;
    }
    if (probe) {
      assert.equal(counts["nexus.members"], 1);
      assert.equal(counts["nexus.runtimes"], 1);
      for (const key in counts) delete counts[key];
      await chats.tap();
      await chats.waitFor({ state: "hidden", timeout: 1500 });
      await page.locator(".nx-main:visible").getByText("Latest submission", { exact: true }).waitFor();
      // Let a mistakenly retained first-tap preview cross its live threshold.
      await page.waitForTimeout(400);
      for (const command of ["queue_snapshot", "observe_tail", "session_transcript", "agent_runtimes"]) {
        // Development React deliberately mounts every effect twice.
        assert.equal(counts["nexus." + command], release ? 1 : 2, command);
      }
      console.log("Single conversation load per mount, agents:", probe);
      return;
    }
    if (width === 390) {
      assert(interrupted && restored, "Nexus agents lane lost across desktop restart");
      assert.equal(await page.getByText(/Lens disconnected\.|Subscribe to lens\.nexus\/.* failed/).count(), 0);
    }
    await page.locator(".lens-phone-head").getByRole("button", { name: "Back" }).tap();
    await chats.waitFor({ state: "hidden" });
    if (width === 430) assert(interruptedMount, "Profile mount was not exercised");
    await page.getByText("Start with an instruction.", { exact: true }).waitFor({ state: "attached" });
    const composer = page.locator(".lens-composer-input:visible");
    await composer.fill("Held for review");
    const send = page.locator(".lens-composer-send:visible");
    await page.locator(".lens-composer-send:enabled:visible").waitFor();
    await onScreen(send, "Send control");
    await audit(page, width, "Chat");
    assert(socket);
    const firstSocket = socket;
    // A frame-size refusal keeps the owner session; 4403 revokes it.
    await socket.close({ code: 1009, reason: "Offline fixture" });
    await page.getByText(/Offline · Nothing will resend/).waitFor();
    await page.locator(".lens-composer-send:disabled:visible").waitFor();
    assert.equal(await composer.inputValue(), "Held for review");
    await onScreen(composer, "Offline draft");
    await page.getByRole("button", { name: "Retry", exact: true }).tap();
    await page.locator(".lens-connection").waitFor({ state: "hidden" });
    await page.locator(".lens-composer-send:enabled:visible").waitFor();
    assert.equal(await composer.inputValue(), "Held for review");
    assert.notEqual(socket, firstSocket);
    assert(!commands.has("sessions.send_message"), "Reconnect submitted a draft");
    const destinations = {
      Chats: chats,
      Projects: nav.locator('button[aria-current="page"]').filter({ hasText: "Projects" }),
      Board: page.getByText("No action items yet", { exact: true }),
      Files: page.getByRole("button", { name: "Upload file" }),
      More: page.locator("[data-testid=merged-rail]").getByText("Settings", { exact: true }),
    };
    for (const [name, target] of Object.entries(destinations)) {
      const button = name === "Files" ? page.locator(".lens-phone-head").getByRole("button", { name: "Open files" })
        : nav.getByRole("button", { name, exact: true });
      await onScreen(button, name + " button");
      await button.tap();
      if (name === "More" || name === "Chats") await page.locator("[data-phone-more-drawer]").evaluate(
        node => Promise.all(node.getAnimations().map(animation => animation.finished)));
      await onScreen(target, name + " content");
      await audit(page, width, name);
      if (name === "More" && width === 390) {
        const rail = page.locator(".lens-tiled-rail[data-narrow-overlay]");
        const grip = rail.getByRole("button", { name: "Expand More drawer" });
        await grip.waitFor({ timeout: 1500 });
        const rect = await rail.boundingBox();
        assert(rect.x <= 1 && rect.width < width, "More must be a left drawer");
        const cdp = await context.newCDPSession(page);
        async function swipe(x, end, y) {
          for (const [type, at] of [["touchStart", x], ["touchMove", end], ["touchEnd", end]]) {
            await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{x:at,y}] });
          }
        }
        const box = await grip.boundingBox();
        await swipe(box.x + box.width / 2, 30, box.y + box.height / 2);
        await rail.waitFor({ state: "hidden" });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const before = await page.evaluate(() => history.state.at);
        await swipe(5, 180, 250);
        await grip.waitFor();
        await page.waitForFunction(at => history.state.at > at, before);
        await page.evaluate(() => history.back());
        await rail.waitFor({ state: "hidden" });
        await cdp.detach();
      }
      if (width === 390 && name === "Files") {
        const header = page.locator(".lens-phone-head");
        await header.getByRole("button", { name: "Back", exact: true }).tap();
        await onScreen(destinations.Board, "Back to Board from Files");
        await header.getByRole("button", { name: "Forward", exact: true }).tap();
        await onScreen(target, "Forward to Files");
        await header.getByRole("button", { name: "Open tabs" }).tap();
        const picker = page.getByRole("dialog", { name: "Open tabs" });
        await picker.waitFor();
        await page.evaluate(() => history.back());
        await picker.waitFor({ state: "hidden" });
        await onScreen(target, "Back closes tabs before changing page");
        await page.evaluate(() => history.forward());
        await picker.waitFor({ timeout: 1800 });
        await picker.getByRole("button", { name: "Close tabs" }).tap();
        await picker.waitFor({ state: "hidden" });
      }
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + " overflows");
    }
    assert.deepEqual(faults, []);
    console.log("Mobile workbench passed:", width);
  } catch (error) {
    const activePage = context.pages()[0];
    const visible = activePage
      ? (await activePage.locator("body").innerText().catch(() => "")).slice(0, 900)
      : "";
    console.error({ width, faults: faults.slice(0, 6), commands: [...commands], visible });
    throw error;
  } finally {
    try {
      await context.close();
    } finally {
      await perfHarness?.close();
    }
  }
}

try {
  server = await createServer({
    root, base: "/lens/", cacheDir, logLevel: "error",
    server: { hmr: false, watch: null, fs: { allow: [root, cacheDir] } },
  });
  server.httpServer.listen(0, "127.0.0.1");
  await once(server.httpServer, "listening");
  const origin = "http://127.0.0.1:" + server.httpServer.address().port;
  const profiles = await server.ssrLoadModule("/src/runtime/implementations/appTestProfile.ts");
  browser = await chromium.launch({ executablePath: process.env.LENS_TEST_CHROMIUM || undefined });
  if (!release && !composerProbe && !boardProbe && !replicaProbe) await interruptedStartup(origin);
  for (const width of editor || restoreHistory || boardProbe || process.env.LENS_PROBE_PEEK ? [390] : probe || replicaProbe || composerProbe ? [360] : [390, 360, 430]) await smoke(width, origin, profiles);
} finally {
  await browser?.close();
  await server?.close();
  await rm(cacheDir, { recursive: true, force: true });
}
