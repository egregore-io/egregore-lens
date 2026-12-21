// phone stability harness. Production /lens/ bundle, served and
// bridged exactly the way the phone reaches it:
//
//   Chromium (phone emulation) --ws/http--> relay --unix socket--> mobileServer
//                                                     (real electron/mobileServer.cjs
//                                                      + electron/mobilePeer.cjs)
//                                                       --> backend.invoke (stub)
//
// * The phone transport, the desktop mobile server and its peer are the
//   shipped code, unmodified.
// * The relay models the Gateway's /lens/ bridge (serveLens + bridgeSocket in
//   the Gateway's headless bundle): HTTP goes to the unix socket with
//   `host: localhost`, one upstream socket per browser socket, either side
//   closing tears down the other (browser gets 1011), and a replica ping gets
//   a cacheKey in its pong. It skips the owner passkey proof. Every byte goes
//   through a TCP hop this file controls, so a test can sever, stall or drop
//   the link the way a relay restart or a dead network does.
// * The backend models the plugin's submission journal: nexus.prompt is
//   idempotent on clientMessageId (a duplicate returns the first receipt and
//   is counted, never delivered twice).
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, createServer as createHttpServer } from "node:http";
import { connect as netConnect } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../../", import.meta.url));
const { startMobileServer } = require("../../electron/mobileServer.cjs");

export const GATEWAY = "https://fixture.invalid";
const GENERATION = "fixture-generation-1";
export const AGENT = { agentId: "a_fixture", sessionId: "s_fixture", name: "River" };

const profileBundle = {
  id: "app-test-profile", name: "App test profile", provider: "openai:gpt-4o-mini",
  scaffold_profile_id: null, instructions: "Fixture profile.", scaffolds: [], scaffold_configs: {},
  call_mode: "call", agent_settings: {}, builtin: false, created_at: 1_781_250_000_000, updated_at: 1_781_250_000_000,
};
const applyProfile = {
  agent_id: "app-test-agent", provider: profileBundle.provider, scaffolds: [], session_id: "app-test-session",
  running: false, profile_id: profileBundle.id, profile_bundle: profileBundle,
  snapshot: { episode: 1, scaffolds: [], history: [], active: null, provider: profileBundle.provider, messages: [],
    tool_calls: [], usage: { input: 0, output: 0, total: 0, last_input: 0, last_output: 0, loaded: 0,
      provider_requests: 0, outbound_ai_requests: 0 } },
};

/** The desktop side: fixture reads plus the dedupe contract for nexus.prompt. */
export function createBackend() {
  const transcript = [
    ...Array.from({ length: 30 }, (_, i) => ({ id: "history-" + i, occurrenceId: "history-" + i, role: i % 2 ? "operator" : "agent",
      when: -100 + i, text: "History row " + i + " " + "words ".repeat(12) })),
    { id: "seed-agent", occurrenceId: "seed-agent", role: "agent", when: 1,
      text: "Hi. Docs at [Guide](https://guide.invalid/) and [mail](mailto:host@example.invalid) and [file](file:///fixture/notes.md) and [notes](/fixture/notes.md)." },
    { id: "seed-user", occurrenceId: "seed-user", role: "user", when: 2, text: "Latest submission" },
  ];
  const journal = new Map(); // clientMessageId -> { receipt, attempts }
  const log = [];            // every nexus.prompt invocation, in arrival order
  const counts = {};
  let holdPrompts = false;
  const heldPrompts = [];
  let publish = () => {};
  const replies = {
    "profile.get_active_profile": { profile_id: profileBundle.id, matched_profile_id: profileBundle.id, is_saved_match: true, bundle: profileBundle },
    "profile.apply_profile": applyProfile, "sessions.init_agent": applyProfile,
    "profile.list": { profiles: [profileBundle] }, "sessions.list_sessions": { sessions: [] },
    "scaffolds.providers": { groups: [] }, "scaffolds.list": { scaffolds: [] }, "context.rewinds": { snapshots: [] },
    "projects.list_projects": { projects: [] }, "projects.action_items_list": { items: [] },
    "projects.needs_badge_count": { count: 0, decisions: 0, tickets: 0, revision: 1 },
    "plugins.interop_bootstrap": { ok: true, value: { plugins: { "lens.nexus": { ownerLease: "fixture-owner", callerLease: "fixture-caller" } } } },
    "plugins.interop_activate": { ok: true, value: null }, "plugins.interop_bind_frontend": { ok: true, value: null },
    "plugins.interop_deactivate": { ok: true, value: null },
    "nexus.status": { configured: true, connected: true, gatewayUrl: GATEWAY, recordingMode: "gateway",
      writeAuthenticated: true, localOperatorName: "Operator", localOperatorProject: "default", sourceGeneration: GENERATION },
    "nexus.threads": { threads: [] }, "nexus.runtimes": { runtimes: [] }, "nexus.agent_runtimes": { runtimes: [] },
    "nexus.asks_list": { asks: [] }, "nexus.queue_snapshot": { pending: [], running: null },
    "nexus.members": { members: [{ agentId: AGENT.agentId, identity: "fixture", name: AGENT.name, sessionId: AGENT.sessionId,
      agent: "codex", role: null, presence: "online", currentWork: null }] },
    getUserHomePath: "/fixture",
    "workspace.read_workspace_tree": { path: "/fixture", root: { name: "fixture", path: "/fixture", is_dir: true, children: [] } },
    "lanes.subscribe": { ok: true, kind: "event", epoch: "e1", headSeq: 1, resync: false },
    "workspace.read_workspace_file": { path: "/fixture/notes.md", contents: "# Notes\n\nFixture notes.\n", lines: 3, tokens: 6,
      size_bytes: 24, truncated: false, binary: false, content_hash: "0".repeat(64) },
    "comments.threads_list": { threads: [] }, "comments.file_unsent_list": { items: [] },
  };
  function answerPrompt(args) {
    const { clientMessageId, sessionId, message } = args;
    log.push({ clientMessageId, at: Date.now() });
    let entry = journal.get(clientMessageId);
    if (entry) {
      entry.attempts += 1; // server-side dedupe: same id, same receipt, no second delivery
    } else {
      entry = { attempts: 1, receipt: { commandId: "cmd-" + clientMessageId, sessionId, clientMessageId, state: "queued" } };
      journal.set(clientMessageId, entry);
      // A live operator row names its submission by messageId = clientMessageId.
      const row = { id: "u-" + clientMessageId, occurrenceId: "u-" + clientMessageId, role: "operator",
        messageId: clientMessageId, when: transcript.length + 1, text: message };
      transcript.push(row);
      const at = { session: AGENT.name, gateway: GATEWAY, agentId: AGENT.agentId, runtimeSessionId: AGENT.sessionId };
      publish("nexus:session-stream", { ...at, op: "upsert", row });
      // The queue reports the command done, as the plugin's queue observer does.
      publish("nexus:session-stream", { ...at, op: "queue_transition", command: {
        commandId: entry.receipt.commandId, clientMessageId, sessionId: AGENT.sessionId, text: message,
        state: "completed", sequence: journal.size, revision: journal.size, createdAt: Date.now() } });
    }
    // Acknowledged without a queue receipt: Nexus took it; the row settles from the transcript.
    return { disposition: "acknowledged", sessionId, clientMessageId, commandId: entry.receipt.commandId, sourceGeneration: GENERATION };
  }
  /** Each accepted prompt as Nexus's queue reports it, owned by this caller. */
  const queueCommands = () => [...journal.entries()].map(([clientMessageId, entry], i) => ({
    commandId: entry.receipt.commandId, clientMessageId, sessionId: AGENT.sessionId, mode: "queue", correlationOwned: true,
    text: transcript.find(row => row.messageId === clientMessageId)?.text ?? "",
    state: "completed", seq: i + 1, revision: i + 1, createdAt: 1,
  }));
  async function invoke(command, args = {}) {
    counts[command] = (counts[command] ?? 0) + 1;
    if (command === "nexus.prompt") {
      if (holdPrompts) await new Promise(resume => heldPrompts.push(resume));
      return answerPrompt(args);
    }
    if (command === "nexus.queue_snapshot") {
      const commands = queueCommands();
      return { sourceGeneration: GENERATION, sessionId: AGENT.sessionId, revision: commands.length, seq: commands.length, commands };
    }
    if (command === "nexus.submission_recovery") {
      // The plugin's submission journal, inspected by original id: every
      // prompt it holds is reported accepted with its owned queue command.
      const commands = queueCommands();
      return { sourceGeneration: GENERATION, sessionId: AGENT.sessionId, dismissed: [],
        entries: commands.map(command => ({ clientMessageId: command.clientMessageId, text: command.text, createdAt: 1,
          operation: "prompt", status: "accepted", command, lookupSequence: command.seq, lookupRevision: command.revision })) };
    }
    if (command === "nexus.observe_tail") return { live: true, turnActive: false, events: transcript.slice(-40) };
    if (command === "nexus.session_transcript" || command === "nexus.session_transcript_cached") {
      return { events: transcript.slice(), head: { root_id: "file", revision: transcript.length }, cursors: {},
        has_before: false, has_after: false, recording_warning: null };
    }
    if (command === "lanes.subscribe") return { ...replies[command], lane: args.lane };
    return replies[command] ?? { ok: true };
  }
  return {
    invoke, counts, journal, log, transcript,
    bind(fn) { publish = fn; },
    /** An agent reply arriving from the desktop, live to every phone. */
    pushAgent(text) {
      const row = { id: "a-" + transcript.length, occurrenceId: "a-" + transcript.length, role: "agent", when: transcript.length + 1, text };
      transcript.push(row);
      const at = { session: AGENT.name, gateway: GATEWAY, agentId: AGENT.agentId, runtimeSessionId: AGENT.sessionId };
      publish("nexus:session-stream", { ...at, op: "upsert", row });
    },
    hold(on) { holdPrompts = on; if (!on) for (const resume of heldPrompts.splice(0)) resume(); },
    heldCount: () => heldPrompts.length,
    /** Deliveries (journal entries) and dedupe hits for one message. */
    delivery(clientMessageId) {
      const entry = journal.get(clientMessageId);
      return { delivered: entry ? 1 : 0, attempts: entry?.attempts ?? 0 };
    },
  };
}

/** Real electron/mobileServer.cjs on a private unix socket. */
export async function startDesktop({ dist, backend, home }) {
  const state = join(home, "state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  chmodSync(state, 0o700);
  const socketPath = join(state, "lens.sock");
  const server = await startMobileServer({
    env: { LENS_MOBILE_ENABLED: "1", LENS_MOBILE_SOCKET: socketPath, NEXUS_HOME: join(home, "nexus"), HOME: home },
    dist: resolve(dist), tempRoot: join(home, "tmp"), sessionsRoot: home, timeoutMs: 35_000,
    invoke: (command, args) => backend.invoke(command, args),
  });
  backend.bind((event, payload) => server.publish(event, payload));
  return { socketPath, close: () => server.close() };
}

/** Gateway-shaped relay. Browser sockets are bridged to the desktop socket. */
export async function startRelay({ socketPath }) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const bridges = new Set();
  const frames = []; // browser -> desktop invoke frames: { id, command, clientMessageId, bridge }
  let bridgeSeq = 0;
  let refuse = false;
  const http = createHttpServer((req, res) => {
    const pathname = new URL(req.url, "http://relay").pathname;
    if (refuse) { res.writeHead(503).end(); return; }
    const upstream = httpRequest({ socketPath, method: req.method, path: pathname, headers: { host: "localhost" }, agent: false }, up => {
      const headers = { "cache-control": "no-store" };
      for (const key of ["content-type", "content-length"]) if (up.headers[key]) headers[key] = up.headers[key];
      res.writeHead(up.statusCode === 200 ? 200 : up.statusCode, headers);
      up.pipe(res);
    });
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    upstream.end();
  });
  http.on("upgrade", (req, sock, head) => {
    if (refuse || new URL(req.url, "http://relay").pathname !== "/lens/socket") return sock.destroy();
    wss.handleUpgrade(req, sock, head, browser => {
      const id = ++bridgeSeq;
      const lens = new WebSocket("ws://localhost/lens/socket", {
        createConnection: () => netConnect({ path: socketPath }), perMessageDeflate: false,
      });
      const bridge = { id, browser, lens, closed: false, stalled: false, raw: sock };
      bridges.add(bridge);
      let negotiateCache = false;
      let first = true;
      const queue = [];
      const stop = (code = 1011, reason = "Lens disconnected") => {
        if (bridge.closed) return;
        bridge.closed = true;
        bridges.delete(bridge);
        lens.terminate();
        try { browser.close(code, reason); } catch { browser.terminate(); }
      };
      browser.once("close", () => stop());
      browser.once("error", () => stop());
      lens.once("error", () => stop());
      lens.once("close", () => stop());
      lens.on("message", (data, binary) => {
        if (bridge.closed || bridge.stalled) return;
        if (negotiateCache && !binary && data.toString() === '{"type":"pong"}') {
          negotiateCache = false;
          browser.send(JSON.stringify({ type: "pong", cacheKey: "c".repeat(64) }));
          return;
        }
        browser.send(data, { binary });
      });
      const opened = once(lens, "open").catch(() => {});
      browser.on("message", (data, binary) => {
        if (bridge.closed) return;
        const text = data.toString();
        try {
          const frame = JSON.parse(text);
          if (frame.type === "invoke") frames.push({ id: frame.id, command: frame.command,
            clientMessageId: frame.args?.clientMessageId, bridge: id, at: Date.now(), dropped: bridge.stalled });
        } catch {}
        if (bridge.stalled) return;
        if (first) {
          first = false;
          try { const ping = JSON.parse(text); negotiateCache = ping?.type === "ping" && ping.replica === 1; } catch {}
        }
        queue.push(opened.then(() => { if (!bridge.closed) lens.send(data, { binary }); }));
      });
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const origin = "http://127.0.0.1:" + http.address().port;
  return {
    origin, frames,
    liveBridges: () => bridges.size,
    bridgeCount: () => bridgeSeq,
    /** Relay restart: every bridged socket dies at once (browser sees 1011). */
    killAll(code = 1011) { for (const bridge of [...bridges]) { bridge.closed = true; bridges.delete(bridge); bridge.lens.terminate(); bridge.browser.close(code, "relay restart"); } },
    /** Dead link without a close: TCP stays up, frames vanish both ways. */
    stall() { for (const bridge of bridges) bridge.stalled = true; },
    /** Refuse new HTTP and socket upgrades (relay down), keep nothing running. */
    refuse(on) {
      refuse = on;
      if (on) for (const bridge of [...bridges]) { bridge.closed = true; bridges.delete(bridge); bridge.lens.terminate(); bridge.raw.destroy(); }
    },
    async close() {
      for (const bridge of [...bridges]) { bridge.lens.terminate(); bridge.browser.terminate(); }
      await new Promise(done => wss.close(() => done()));
      http.closeAllConnections?.();
      await new Promise(done => http.close(() => done()));
    },
  };
}

export async function startChain(dist) {
  const home = mkdtempSync(join(tmpdir(), "lens-phone-stability-"));
  const backend = createBackend();
  const desktop = await startDesktop({ dist, backend, home });
  const relay = await startRelay({ socketPath: desktop.socketPath });
  return {
    home, backend, desktop, relay,
    async close() {
      await relay.close().catch(() => {});
      desktop.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

export const PHONE = { viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 },
  deviceScaleFactor: 3, hasTouch: true, isMobile: true,
  userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36" };

const openContexts = [];
/** Close every phone opened so far; on failure, keep a picture of each first. */
export async function closePhones(failShot) {
  for (const context of openContexts.splice(0)) {
    if (failShot) for (const [i, page] of context.pages().entries()) await page.screenshot({ path: failShot + "-" + i + ".png" }).catch(() => {});
    await context.close().catch(() => {});
  }
}

/** Open the PWA on a phone context and land in River's chat. */
export async function openChat(browser, origin, { faults, label = "phone" } = {}) {
  const context = await browser.newContext(PHONE);
  openContexts.push(context);
  await context.route("https://guide.invalid/**", route => route.fulfill({ contentType: "text/html", body: "<p>Guide</p>" }));
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", error => faults?.push(label + ": " + error.message));
  const navigations = [];
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations.push(frame.url()); });
  await page.addInitScript(() => {
    window.__phoneStability = { loads: (Number(sessionStorage.getItem("phone-stability-loads")) || 0) + 1, sockets: [] };
    sessionStorage.setItem("phone-stability-loads", String(window.__phoneStability.loads));
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(...args) { super(...args); window.__phoneStability.sockets.push({ at: Date.now() }); }
    };
  });
  await page.goto(origin + "/lens/", { waitUntil: "domcontentloaded" });
  const nav = page.getByRole("navigation", { name: "Workspace" });
  await nav.waitFor({ timeout: 30000 });
  await nav.getByRole("button", { name: "Chats" }).tap();
  const row = page.locator("[data-phone-chats]").getByText(AGENT.name, { exact: true });
  await row.waitFor();
  await page.locator("[data-phone-more-drawer]").evaluate(node => Promise.all(node.getAnimations().map(a => a.finished)));
  await row.tap();
  await row.waitFor({ state: "hidden" });
  await main(page).getByText("Latest submission", { exact: true }).waitFor();
  await page.locator("textarea.lens-composer-input:visible").waitFor();
  return { context, page, nav, navigations };
}

export const main = page => page.locator(".nx-main:visible");
export const composer = page => page.locator("textarea.lens-composer-input:visible");
export const banner = page => page.locator(".lens-connection");

/** Page state that must survive every disruption. */
export async function session(page) {
  return page.evaluate(() => ({ loads: window.__phoneStability.loads, sockets: window.__phoneStability.sockets.length,
    href: location.href, mobile: document.documentElement.dataset.lensMobile === "true" }));
}

export async function waitConnected(page, timeout = 15000) {
  await page.waitForFunction(() => {
    const bar = document.querySelector(".lens-connection");
    return bar && (bar.dataset.state === "connected");
  }, null, { timeout });
}

/** Rows of a given text in the chat, counted in the DOM. */
export async function rowCount(page, text) {
  return main(page).getByText(text, { exact: true }).evaluateAll(nodes =>
    nodes.filter(node => !node.closest('[class*="lens-composer-auxbar"]')).length);
}

/** Same text still waiting in the in-progress strip above the composer. */
export async function pendingCount(page, text) {
  return page.locator('[class*="lens-composer-auxbar"]:visible').getByText(text, { exact: true }).count();
}

export async function send(page, text) {
  const input = composer(page);
  await input.tap();
  await input.fill(text);
  // Send never waits for an earlier reply (the rule); the wait only covers
  // React rendering the typed text.
  await page.locator(".lens-composer-send:enabled:visible").tap({ timeout: 20000 });
}

/** Wait until the desktop has `text`, then assert it was delivered once. */
export async function assertOnce(backend, relay, text, options = {}) {
  for (let i = 0; i < 150 && !backend.transcript.some(row => row.text === text); i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 300)); // a late duplicate would land here
  return checkOnce(backend, relay, text, options);
}

function checkOnce(backend, relay, text, { resent = false } = {}) {
  const matches = backend.transcript.filter(row => row.text === text);
  assert.equal(matches.length, 1, `"${text}" delivered ${matches.length} times`);
  const id = matches[0].messageId;
  const attempts = backend.delivery(id).attempts;
  const sentFrames = relay.frames.filter(f => f.command === "nexus.prompt" && f.clientMessageId === id);
  if (resent) assert(attempts >= 2 && sentFrames.length >= 2, `"${text}" was not resent (attempts=${attempts})`);
  return { clientMessageId: id, attempts, frames: sentFrames.length, bridges: [...new Set(sentFrames.map(f => f.bridge))] };
}

export { root };
