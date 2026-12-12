// Run: node tests/browser/mobile-workbench.mjs
// Exercise the real /lens/ entry and runtime, never an installed desktop or Gateway.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";
import { auditPhoneLayout as audit } from "./phone-layout.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cacheDir = await mkdtemp(join(tmpdir(), "lens-mobile-test-"));
let browser, server;
const release = process.env.LENS_TEST_DIST;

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

async function smoke(width, origin, profiles) {
  const context = await browser.newContext({
    viewport: { width, height: 844 }, screen: { width, height: 844 },
    hasTouch: true, isMobile: true, serviceWorkers: "block",
  });
  const faults = [];
  const commands = new Set();
  const replies = {
    "profile.get_active_profile": profiles.TEST_ACTIVE_PROFILE,
    "profile.apply_profile": profiles.TEST_APPLY_RESULT,
    "sessions.init_agent": profiles.TEST_APPLY_RESULT,
    "sessions.list_sessions": { sessions: [] },
    "profile.list": { profiles: [] },
    "scaffolds.providers": { groups: [] },
    "scaffolds.list": { scaffolds: [] },
    "projects.list_projects": { projects: [] },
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
      { id: "live", role: "agent", text: "River replied", when: 1 },
      { id: "last", role: "user", text: "Latest submission", when: 2 },
    ] },
    "nexus.members": { members: [{
      agentId: "a_fixture", identity: "fixture", name: "River", sessionId: "s_fixture",
      agent: "codex", role: null, presence: "online", currentWork: null,
    }] },
    getUserHomePath: "/fixture",
    "workspace.read_workspace_tree": { path: "/fixture", root: { name: "fixture", path: "/fixture", is_dir: true, children: [] } },
  };
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (release && url.origin === origin && url.pathname.startsWith("/lens/")) {
      return route.fulfill({ path: join(release, url.pathname.slice(6) || "index.html") });
    }
    if (url.origin === origin && route.request().method() === "GET") return route.continue();
    if (url.origin === origin && url.pathname === "/__inspect/perf") return route.fulfill({ status: 204 });
    faults.push("Unexpected HTTP request to " + url.origin);
    return route.abort();
  });
  const socketOrigin = origin.replace("http:", "ws:");
  let interrupted = false;
  let restored = false;
  let socket;
  await context.routeWebSocket(/.*/, ws => {
    // Vite's development client: leave its mocked connection idle.
    if (ws.url().startsWith(socketOrigin + "/lens/?")) return;
    if (ws.url() !== socketOrigin + "/lens/socket") {
      faults.push("Unexpected socket: " + new URL(ws.url()).pathname);
      return ws.close();
    }
    socket = ws;
    ws.onMessage(data => {
      const frame = JSON.parse(data);
      if (frame.type === "ping") return ws.send(JSON.stringify({ type: "pong" }));
      if (frame.type !== "invoke" && frame.type !== "desktop") return;
      if (width === 390 && frame.command === "lanes.subscribe" && frame.args.lane === "lens.nexus/agents") {
        if (!interrupted) {
          interrupted = true;
          return ws.close({ code: 1011, reason: "Lens restarted during login" });
        }
        restored = true;
      }
      commands.add(frame.command);
      const value = replies[frame.command] ?? { ok: true };
      ws.send(JSON.stringify({ type: "result", id: frame.id, envelope: { __lensInvokeResult: true, value } }));
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", e => faults.push(e.message));
  try {
    await page.goto(origin + "/lens/", { waitUntil: "domcontentloaded" });
    const nav = page.getByRole("navigation", { name: "Workspace" });
    await nav.waitFor({ timeout: 30000 });
    const logo = page.locator('.lens-phone-head img[alt="Lens"]');
    await onScreen(logo, "Lens logo");
    await logo.evaluate(image => image.decode());
    assert.equal(await logo.evaluate(image => image.naturalWidth), 512);
    // Wait for the asynchronously activated roster as well as the chat
    // session before interrupting a settled connection.
    const chats = page.locator("[data-phone-chats]").getByText("River", { exact: true });
    await nav.getByRole("button", { name: "Chats" }).tap();
    await onScreen(chats, "Initial roster");
    if (width === 390) {
      assert(interrupted && restored, "Nexus agents lane lost across desktop restart");
      assert.equal(await page.getByText(/Lens disconnected\.|Subscribe to lens\.nexus\/.* failed/).count(), 0);
    }
    await page.locator(".lens-phone-head").getByRole("button", { name: "Back" }).tap();
    await chats.waitFor({ state: "hidden" });
    await page.getByText("Start with an instruction.", { exact: true }).waitFor();
    const composer = page.locator(".lens-composer-input:visible");
    await composer.fill("Held for review");
    const send = page.locator(".lens-composer-send:visible");
    await page.locator(".lens-composer-send:enabled:visible").waitFor();
    await onScreen(send, "Send control");
    await audit(page, width, "Chat");
    assert(socket);
    const firstSocket = socket;
    await socket.close({ code: 4403, reason: "Offline fixture" });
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
      Board: page.getByText("No action items yet", { exact: true }),
      Files: page.getByRole("button", { name: "Upload file" }),
      More: page.locator("[data-testid=merged-rail]").getByText("Settings", { exact: true }),
    };
    for (const [name, target] of Object.entries(destinations)) {
      const button = nav.getByRole("button", { name, exact: true });
      await onScreen(button, name + " button");
      await button.tap();
      await onScreen(target, name + " content");
      await audit(page, width, name);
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
    console.error({ width, faults: faults.slice(0, 6), commands: [...commands],
      visible: (await page.locator("body").innerText()).slice(0, 900) });
    throw error;
  } finally {
    await context.close();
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
  browser = await chromium.launch();
  if (!release) await interruptedStartup(origin);
  for (const width of [390, 360, 430]) await smoke(width, origin, profiles);
} finally {
  await browser?.close();
  await server?.close();
  await rm(cacheDir, { recursive: true, force: true });
}
