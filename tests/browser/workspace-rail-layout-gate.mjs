// Standing layout gate for the Workspace rail (Tide).
// Runs the production dist against a hermetic loopback backend (no Nexus, no
// Gateway) with long-named agents, channels, projects and tickets, then
// resizes the desktop rail and the phone drawer and checks, in the DOM, that:
//   - nothing overflows the rail or a section (scrollWidth <= clientWidth);
//   - interactive hit targets never overlap;
//   - the footer Edit control is on screen, uncovered, and a click opens Edit;
//   - sections stand one below the other at every width;
//   - there is no "Open tabs" section;
//   - dock glyphs scale with the UI text size (44px at default desktop size,
//     44px touch targets on the phone).
//
//
// The right rail (Files toolbar painted over an expanded
// chat with no file body): with a chat in the centre and Files open in the
// right rail with several file tabs, at Operator's window (1568x1121) and a
// narrower one, the rail is checked expanded (default, dragged tiny, dragged
// wide, restored from a bad stored width), collapsed, with the chat expanded
// and after it is restored, always beside the open Workspace rail:
//   - the Files toolbar and body stay inside the rail's box, and nothing of
//     the rail paints over (or takes clicks from) the chat column;
//   - the file list button, Edit and More are inside the rail and uncovered; the file body shows;
//   - the rail holds between 16rem and what leaves the centre 24rem;
//   - the centre pane's title row is not covered or cut;
//   - after a reload with the chat expanded and the rail open, the rail comes
//     back open (same tab, same width) behind the expanded chat, Restore is
//     visible, uncovered and clickable, and returns the normal layout; a
//     rail closed before a reload stays closed.
//
// Run: LENS_TEST_DIST=dist node tests/browser/workspace-rail-layout-gate.mjs
// Optional: LENS_RAIL_GATE_PARTS=left|right runs one part only.
// Optional: LENS_RAIL_SHOTS=<dir> writes one screenshot per checked width.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Rail widths (px) checked on the desktop. "min"/"max" are the drag limits. */
export const RAIL_GATE_DESKTOP_WIDTHS = ["min", 244, 260, 264, 280, 300, 304, 310, 320, 360, 386, "max"];
export const RAIL_GATE_PHONE_WIDTHS = [360, 390, 430];
/** UI text sizes: the default 17px and the enlarged Appearance size. */
export const RAIL_GATE_TEXT_SIZES = { default: 17, large: 22 };
/** Drag sweeps cross this rail width, at the default text size. */
export const RAIL_GATE_SWEEP_MIDDLE = 304;
export const RAIL_GATE_DOCK_DESKTOP_PX = 44;
/** The docked rail's drag limits: 244px, and 492px at the default size (30.75rem). */
export const RAIL_GATE_MIN_PX = 244;
export const RAIL_GATE_MAX_REM = 30.75;
export const RAIL_GATE_TOUCH_PX = 44;

/** Right rail: windows checked (Operator's, and a narrower desktop one). */
export const RIGHT_RAIL_GATE_VIEWPORTS = [
  { name: "host", width: 1568, height: 1121 },
  { name: "narrow", width: 1180, height: 800 },
];
/** The right rail's limits, in rem of the root font: at least 16rem, and at
 * most what leaves the centre pane 24rem. */
export const RIGHT_RAIL_MIN_REM = 16;
export const RIGHT_RAIL_CENTRE_MIN_REM = 24;
/** Stored right-rail sizes a damaged or older layout may restore. */
export const RIGHT_RAIL_BAD_SIZES = [0, null, 0.001, 7, "wide"];

const LONG = "with-an-unreasonably-long-name-that-must-truncate";

export function buildWorkspaceRailFixture() {
  const operator = "host";
  const harnesses = ["claude", "codex", "opencode", "antigravity", "hermes"];
  const memberNames = [
    "verifier", "tech", "keeper", "scout", "triage",
    `observer-${LONG}`, "maximilian-alexander-the-reviewer", "a",
  ];
  const members = [
    {
      name: operator, sessionId: "s_host", agent: "human", kind: "human",
      role: null, presence: "online", currentWork: null, project: "default",
    },
    ...memberNames.map((name, i) => ({
      agentId: `a_${i + 1}`,
      identity: name,
      kind: "agent",
      name,
      sessionId: `s_${i + 1}`,
      agent: harnesses[i % harnesses.length],
      role: i % 3 === 0 ? "builder" : i % 3 === 1 ? "Senior reviewer for interface layout regressions" : null,
      jobRole: null,
      project: "default",
      presence: i % 4 === 3 ? "offline" : "online",
      currentWork: i % 2 ? `Reviewing ${name}'s branch` : null,
      turnActive: i === 1,
      backgroundTasks: 0,
    })),
  ];
  const now = Date.now();
  const threads = [
    "general", `release-${LONG}`, "lens-ui", "nexus-core-and-daemon-and-gateway", "ops", "x",
  ].map((name, i) => ({
    name,
    threadId: `th_${i + 1}`,
    members: [operator, ...memberNames.slice(0, 3 + (i % 4))],
    lastAt: now - i * 90_000,
  }));
  const projects = [
    { id: "proj_lens", name: "Egregore Lens", path: "/workspace/lens", color: "#3b82f6", status: "active" },
    { id: "proj_nexus", name: `Nexus ${LONG}`, path: "/workspace/nexus", color: "#5e6ad2", status: "active" },
    { id: "proj_erp", name: "Brilliance ERP", path: "/workspace/erp", color: "#10b981", status: "active" },
    { id: "proj_rf", name: "RealmForge", path: "/workspace/rf", color: "#ec4899", status: "active" },
    { id: "proj_s7", name: "S7", path: "/workspace/s7", color: "#f59e0b", status: "active" },
  ];
  const statuses = ["in_progress", "in_review", "todo", "blocked", "todo", "in_progress"];
  const items = statuses.map((status, i) => {
    const ts = now - i * 60_000;
    const proj = projects[i % projects.length];
    return {
      id: `item_${i + 1}`,
      ref: `T-${1900 + i}`,
      title: i === 0
        ? `Workspace rail resize behaviour ${LONG} across desktop and phone`
        : `Ticket ${i + 1} for ${proj.name}`,
      description: "",
      status,
      priority: "medium",
      owner: "human",
      assignee: { id: operator, name: operator, kind: "human" },
      egregoreProjectId: proj.id,
      project: proj.name,
      createdAt: ts - 3_600_000,
      updatedAt: ts,
      statusChangedAt: ts,
      tags: [],
    };
  });
  return { operator, members, threads, projects, items };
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

const GATEWAY = "http://127.0.0.1:9/fixture-gateway";

/** Files the right-rail checks open as tabs (names like Operator's report). */
export const RAIL_GATE_FILES = [
  "/fixture/work/w.png.md",
  "/fixture/work/j2lhl57xlFo-transcript-with-a-long-name.txt",
  "/fixture/work/index.html",
  "/fixture/work/python-drills.py",
];

function fileTree(root) {
  return {
    path: root,
    updated_at: 1,
    root: {
      name: "work", path: root, is_dir: true, node_type: "directory",
      children: RAIL_GATE_FILES.map((path) => ({
        name: path.slice(path.lastIndexOf("/") + 1), path, is_dir: false, node_type: "file", size: 120,
      })),
    },
  };
}

function replyFor(fixture, cmd, args = {}) {
  const { operator, members, threads, projects, items } = fixture;
  switch (cmd) {
    case "workspace.read_workspace_tree": return fileTree("/fixture/work");
    case "workspace.read_workspace_file": {
      const path = String(args.path || "");
      const contents = Array.from({ length: 60 }, (_, i) => `line ${i + 1} of ${path}`).join("\n");
      return { path, contents, lines: 60, tokens: 300, size_bytes: contents.length, truncated: false, binary: false };
    }
    case "nexus.status":
      return {
        configured: true, connected: true, gatewayUrl: GATEWAY, writeAuthenticated: true,
        localOperatorName: operator, localOperatorProject: "default", capabilitiesVersion: 1,
        sourceGeneration: "gen-1",
      };
    case "nexus.members": return { members };
    case "nexus.threads": return { threads };
    case "nexus.runtimes": return { runtimes: [] };
    case "board.items_list": case "action_items_list": case "projects.action_items_list":
      return { items, headSeq: 100 };
    case "board.changes_since": case "action_board_changes_since": case "projects.action_board_changes_since":
      return { headSeq: 100, fullReload: false, items: [], deletedItemIds: [], tracks: [], deletedTrackIds: [], columnScopes: [], decisions: [], deletedDecisionIds: [], updatedItemIds: [], associatedItemIds: [], tombstones: [] };
    case "board.tracks_list": case "action_tracks_list": case "projects.action_tracks_list":
      return { tracks: [] };
    case "board.columns_list": case "action_columns_list": case "projects.action_columns_list":
      return {
        columns: [
          { id: "todo", name: "To do", kind: "not_started", position: 0, project_scope: "" },
          { id: "in_progress", name: "In progress", kind: "active", position: 1, project_scope: "" },
          { id: "in_review", name: "In review", kind: "review", position: 2, project_scope: "" },
          { id: "blocked", name: "Blocked", kind: "waiting", position: 3, project_scope: "" },
          { id: "done", name: "Done", kind: "done", position: 4, project_scope: "" },
        ],
        fallback_id: "todo",
      };
    case "board.decisions_list": case "action_decisions_list": case "projects.action_decisions_list":
      return { decisions: [] };
    case "projects.list_projects": return { projects };
    case "projects.needs_badge_count": return { total: 3, count: 3, decisions: 0, tickets: 3, revision: 1 };
    // Comments come from the backend itself, without a bridge of their own.
    case "comments.capabilities": return null;
    case "comments.task_summaries": return { summaries: {} };
    // The plugin gate expects its own reply inside the IPC result.
    case "plugins.interop_bootstrap":
      return { ok: true, value: { plugins: { "lens.nexus": { ownerLease: "fixture-owner", callerLease: "fixture-caller" } } } };
    case "plugins.interop_activate": case "plugins.interop_bind_frontend": case "plugins.interop_deactivate":
      return { ok: true, value: null };
    case "nexus.asks_list": return { asks: [] };
    case "profile.get_active_profile":
      return { active_id: "default", bundle: { id: "default", name: "Default", provider: "mock", scaffolds: [] } };
    case "sessions.list_sessions": return { sessions: [] };
    case "profile.list": return { profiles: [] };
    case "scaffolds.providers": return { groups: [] };
    case "scaffolds.list": return { scaffolds: [] };
    case "getUserHomePath": return "/fixture";
    case "lanes.subscribe": return { ok: true, kind: "event", epoch: "ep-1", headSeq: 100, resync: false };
    // Everything else is an empty, well-formed list read.
    default: return { ok: true, items: [], threads: [], decisions: [], events: [], sessions: [], asks: [] };
  }
}

export async function startRailFixtureServer(distDir, fixture = buildWorkspaceRailFixture()) {
  const { WebSocketServer } = await import("ws");
  const distRoot = await realpath(distDir);
  const nonce = randomBytes(16).toString("hex");
  const commands = new Map();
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
      ws.on("message", (raw) => {
        const frame = JSON.parse(String(raw));
        if (frame.type === "ping") { ws.send(JSON.stringify({ type: "pong", cacheKey: "1".repeat(64) })); return; }
        if (frame.type !== "invoke" && frame.type !== "desktop") return;
        commands.set(frame.command, (commands.get(frame.command) || 0) + 1);
        const value = fixture.reply?.(frame.command, frame.args || {}) ?? replyFor(fixture, frame.command, frame.args || {});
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
    commands,
    cookie: { name: "lens_rail_gate", value: nonce, url: origin, httpOnly: true, sameSite: "Strict" },
    async close() {
      for (const c of wsServer.clients) c.terminate();
      wsServer.close();
      httpServer.close();
    },
  };
}

/**
 * Pure verdict over one width's DOM report (also unit-tested). Returns a list
 * of human-readable failures; empty means the width passes.
 */
export function evaluateRailLayout(report, { phone = false, uiSize = 17 } = {}) {
  const failures = [];
  const tol = 1;
  if (!report.rail) return ["Workspace rail not found"];
  for (const box of report.scrollers) {
    if (box.scrollWidth > box.clientWidth + tol)
      failures.push(`horizontal overflow in ${box.name}: scrollWidth ${box.scrollWidth} > clientWidth ${box.clientWidth}`);
  }
  for (const item of report.escapes) failures.push(`${item.name} extends past the rail by ${item.by}px`);
  for (const clip of report.clipped) failures.push(`text clipped without an ellipsis: ${clip}`);
  for (const [a, b] of report.overlaps) failures.push(`hit targets overlap: ${a} / ${b}`);
  if (report.openTabs) failures.push('an "Open tabs" section is still rendered');
  if (report.minWidth && Math.abs(report.railWidth - RAIL_GATE_MIN_PX) > 1)
    failures.push(`the docked rail's narrowest width is ${report.railWidth}px; expected ${RAIL_GATE_MIN_PX}px`);
  if (report.maxWidth && report.dock && Math.abs(report.railWidth - RAIL_GATE_MAX_REM * 16 * report.dock.rootScale) > 1)
    failures.push(`the docked rail's widest width is ${report.railWidth}px; expected ${(RAIL_GATE_MAX_REM * 16 * report.dock.rootScale).toFixed(0)}px`);
  const edit = report.edit;
  if (!edit) failures.push("Edit workspace control is missing");
  else {
    if (!edit.inViewport) failures.push("Edit workspace control is outside the viewport");
    if (!edit.hit) failures.push(`Edit workspace control is covered (elementFromPoint hit ${edit.hitBy})`);
    if (!edit.opens) failures.push("clicking Edit workspace did not open the section editor");
  }
  if (report.settings && (!report.settings.inViewport || !report.settings.hit))
    failures.push(`Settings is not reachable (${report.settings.hitBy})`);
  if (report.pair) {
    if (!report.pair.stacked) failures.push(`Channels and Projects are not stacked at a ${report.railWidth}px rail`);
  } else failures.push("Channels and Projects sections are not both rendered");
  if (report.dock) {
    const { bar, tabWidth, tabHeight, rootScale } = report.dock;
    if (phone) {
      if (Math.min(tabWidth, tabHeight) < RAIL_GATE_TOUCH_PX - 0.5)
        failures.push(`phone dock tab ${tabWidth}x${tabHeight}px is under the ${RAIL_GATE_TOUCH_PX}px touch target`);
    } else {
      // The dock follows the rail typography: 44px at the default size, scaled with the root font.
      const target = RAIL_GATE_DOCK_DESKTOP_PX * rootScale;
      if (Math.abs(bar - target) > 1.5)
        failures.push(`desktop dock is ${bar}px tall; expected ${target.toFixed(1)}px at UI size ${uiSize}`);
    }
  } else failures.push("dock tiles not found");
  return failures;
}

/**
 * Pure verdict over one right-rail DOM report (also unit-tested). `state` is
 * "expanded", "collapsed" or "maximized" (the chat expanded over the rail).
 */
export function evaluateRightRailLayout(report, { state }) {
  const failures = [];
  const tol = 1;
  if (report.overChat.length) {
    const shown = report.overChat.slice(0, 6).map((item) => `${item.name} at ${item.box}`).join("; ");
    failures.push(`${report.overChat.length} parts of the right rail paint over the chat column: ${shown}${report.overChat.length > 6 ? "; …" : ""}`);
  }
  if (report.hitsOverChat.length) failures.push(`the right rail takes clicks over the chat at ${report.hitsOverChat.slice(0, 4).join(" ")}`);
  if (!report.mainTitle) failures.push("the centre pane's title is missing");
  else if (!report.mainTitle.inside || !report.mainTitle.hit)
    failures.push(`the centre pane's title is cut or covered (inside ${report.mainTitle.inside}, hit ${report.mainTitle.hitBy})`);
  if (state === "collapsed") {
    if (report.filesHeadPainted) failures.push("the Files toolbar still paints with the rail collapsed");
    return failures;
  }
  if (state === "maximized") {
    if (report.filesHeadPainted) failures.push("the Files toolbar paints over the expanded chat");
    if (report.headerSeatPainted) failures.push("the rail's header seat paints while the chat is expanded");
    return failures;
  }
  const side = report.side;
  if (!side) return [...failures, "the right rail is not rendered"];
  if (side.width < report.minPx - tol) failures.push(`the right rail is ${side.width}px; at least ${report.minPx}px expected`);
  if (side.width > report.maxPx + tol) failures.push(`the right rail is ${side.width}px; at most ${report.maxPx}px expected`);
  for (const item of report.escapes) failures.push(`${item.name} extends past the right rail by ${item.by}px`);
  if (report.railOverlap) failures.push("the Workspace rail and the right rail overlap");
  if (!report.filesHeadPainted) failures.push("the Files toolbar is not shown");
  for (const action of report.actions) {
    if (!action.found) failures.push(`${action.name} is missing from the Files toolbar`);
    else if (!action.inside || !action.hit) failures.push(`${action.name} is cut off or covered (inside ${action.inside}, hit ${action.hitBy})`);
  }
  if (!report.body) failures.push("the file body is not shown");
  else if (!report.body.inside || !report.body.hit || report.body.height < 8)
    failures.push(`the file body is hidden (${report.body.height}px tall, inside ${report.body.inside}, hit ${report.body.hitBy})`);
  return failures;
}

/** Runs in the page: measures the rail. Kept self-contained for page.evaluate. */
function measureRail() {
  const rail = document.querySelector('[data-testid="merged-rail"]');
  if (!rail) return { rail: false };
  const railRect = rail.getBoundingClientRect();
  const rootScale = parseFloat(getComputedStyle(document.documentElement).fontSize) / 16;
  const name = (el) => {
    const cls = typeof el.className === "string" ? el.className.split(/\s+/).filter(Boolean)[0] : el.tagName;
    const label = el.getAttribute("aria-label") || el.getAttribute("data-section") || el.textContent?.trim().slice(0, 24) || "";
    return `${cls || el.tagName.toLowerCase()}${label ? `[${label}]` : ""}`;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none";
  };
  const scrollers = [rail, ...rail.querySelectorAll(".lens-ws-body, .lens-ws-section, .lens-ws-footer, .lens-ws-section-body")]
    .filter(visible)
    .map((el) => ({ name: name(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
  // Anything laid out wider than the rail plate (overflow hidden or not).
  const escapes = [];
  for (const el of rail.querySelectorAll("*")) {
    if (!visible(el) || el.closest("[hidden]")) continue;
    const r = el.getBoundingClientRect();
    const by = Math.max(railRect.left - r.left, r.right - railRect.right);
    if (by > 1) escapes.push({ name: name(el), by: Math.round(by) });
  }
  // Single-line text that is cut without an ellipsis, and fixed controls cut off.
  const clipped = [];
  for (const el of rail.querySelectorAll(".lens-ws-section *, .lens-ws-footer *")) {
    if (!visible(el) || el.children.length) continue;
    if (!el.textContent?.trim()) continue;
    if (el.scrollWidth <= el.clientWidth + 1) continue;
    const cs = getComputedStyle(el);
    if (cs.textOverflow === "ellipsis" && cs.overflowX !== "visible") continue;
    if (cs.overflowX === "visible") {
      // Overflowing into siblings is caught by the escape/overlap checks only
      // when it leaves the parent; flag it here when the parent clips it.
      const p = el.parentElement && getComputedStyle(el.parentElement);
      if (!p || p.overflowX === "visible") continue;
    }
    clipped.push(`${name(el)} (${el.scrollWidth}>${el.clientWidth})`);
  }
  // A control label never breaks onto a second line ("Show / all 9").
  for (const control of rail.querySelectorAll("button, [role=button]")) {
    if (!visible(control) || control.closest("[hidden]")) continue;
    const walker = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const tops = new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top)));
      if (tops.size > 1) clipped.push(`${name(control)} label wraps onto ${tops.size} lines`);
    }
  }
  // Counts and section controls must be fully inside their section bar.
  for (const bar of rail.querySelectorAll(".lens-ws-bar")) {
    if (!visible(bar)) continue;
    const br = bar.getBoundingClientRect();
    for (const child of bar.querySelectorAll("button, .lens-ws-count")) {
      if (!visible(child)) continue;
      const r = child.getBoundingClientRect();
      if (r.left < br.left - 1 || r.right > br.right + 1) clipped.push(`${name(child)} cut off in its section bar`);
    }
  }
  // Interactive hit targets: no two may intersect (nested ones excluded). A
  // target is measured as clipped by its scrolling/clipping ancestors, so a row
  // scrolled under the fixed footer is not a hit target there.
  const clippedRect = (el) => {
    let r = el.getBoundingClientRect();
    let box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowX === "visible" && cs.overflowY === "visible") continue;
      const pr = p.getBoundingClientRect();
      box = {
        left: Math.max(box.left, pr.left), top: Math.max(box.top, pr.top),
        right: Math.min(box.right, pr.right), bottom: Math.min(box.bottom, pr.bottom),
      };
    }
    return box;
  };
  const targets = [...rail.querySelectorAll("button, a[href], [role=button], input, [tabindex]:not([tabindex='-1'])")]
    .filter((el) => visible(el) && !el.closest("[hidden]"))
    .map((el) => ({ el, r: clippedRect(el) }))
    .filter(({ r }) => r.right - r.left > 1 && r.bottom - r.top > 1);
  const overlaps = [];
  for (let i = 0; i < targets.length; i += 1) {
    for (let j = i + 1; j < targets.length; j += 1) {
      const A = targets[i];
      const B = targets[j];
      if (A.el.contains(B.el) || B.el.contains(A.el)) continue;
      const w = Math.min(A.r.right, B.r.right) - Math.max(A.r.left, B.r.left);
      const h = Math.min(A.r.bottom, B.r.bottom) - Math.max(A.r.top, B.r.top);
      if (w > 1 && h > 1) overlaps.push([name(A.el), name(B.el)]);
    }
  }
  const scope = rail.parentElement ?? document;
  const reach = (el) => {
    if (!el || !visible(el)) return null;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const inViewport = r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5;
    const top = document.elementFromPoint(cx, cy);
    const hit = !!top && (top === el || el.contains(top));
    return { inViewport, hit, hitBy: top ? name(top) : "nothing", rect: [r.left, r.top, r.width, r.height].map(Math.round) };
  };
  const editEl = scope.querySelector('button[aria-label="Edit workspace"]');
  const settingsEl = [...rail.querySelectorAll(".lens-ws-utilities button, .lens-ws-utilities [role=button]")]
    .find((el) => /settings/i.test(el.textContent || el.getAttribute("aria-label") || ""));
  const sections = [...rail.querySelectorAll(".lens-ws-section")];
  const ch = sections.find((s) => s.dataset.section === "channels");
  const pr = sections.find((s) => s.dataset.section === "projects");
  let pair = null;
  if (ch && pr) {
    const a = ch.getBoundingClientRect();
    const b = pr.getBoundingClientRect();
    pair = { stacked: b.top >= a.bottom - 1 };
  }
  const bar = rail.querySelector(".lens-dock-bar");
  const tile = bar?.querySelector(".lens-dock-tab");
  const tr = tile?.getBoundingClientRect();
  const barRect = bar?.getBoundingClientRect();
  const openTabs = [...rail.querySelectorAll("h2, h3, .lens-ws-bar, section")]
    .some((el) => /^\s*open tabs\b/i.test(el.getAttribute("aria-label") || el.textContent || ""));
  return {
    rail: true,
    railWidth: Math.round(railRect.width),
    scrollers,
    escapes,
    clipped,
    overlaps,
    edit: editEl ? reach(editEl) : null,
    settings: settingsEl ? reach(settingsEl) : null,
    pair,
    dock: tr ? { bar: +barRect.height.toFixed(1), tabWidth: +tr.width.toFixed(1), tabHeight: +tr.height.toFixed(1), rootScale } : null,
    openTabs,
  };
}

/** Runs in the page: measures the right rail against the chat column. */
function measureRightRail({ minRem, centreMinRem }) {
  const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: Math.round(r.width), height: Math.round(r.height) };
  };
  const name = (el) => {
    const cls = typeof el.className === "string" ? el.className.split(/\s+/).filter(Boolean)[0] : "";
    const label = el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 24) || "";
    return `${cls || el.tagName.toLowerCase()}${label ? `[${label}]` : ""}`;
  };
  // Painted: laid out, visible, and no ancestor at opacity 0 or display none.
  const painted = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    if (getComputedStyle(el).visibility === "hidden") return false;
    for (let p = el; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.display === "none" || parseFloat(cs.opacity) === 0) return false;
    }
    return true;
  };
  // The part of `el` left after every clipping ancestor.
  const clipped = (el) => {
    const r = el.getBoundingClientRect();
    let box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowX === "visible" && cs.overflowY === "visible" && !/paint|strict|content/.test(cs.contain)) continue;
      const pr = p.getBoundingClientRect();
      box = { left: Math.max(box.left, pr.left), top: Math.max(box.top, pr.top), right: Math.min(box.right, pr.right), bottom: Math.min(box.bottom, pr.bottom) };
    }
    return box;
  };
  const area = (b) => Math.max(0, b.right - b.left) * Math.max(0, b.bottom - b.top);
  const meet = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const sideEl = document.querySelector(".lens-tiled-content-row > .lens-tiled-side");
  const layerEl = document.querySelector(".lens-tile-maximized-layer");
  const mainEl = document.querySelector(".lens-tiled-content-row > .lens-tiled-main");
  const chatEl = layerEl ?? mainEl;
  const chat = chatEl ? rectOf(chatEl) : null;
  const side = sideEl && painted(sideEl) ? rectOf(sideEl) : null;
  const row = sideEl?.parentElement ? rectOf(sideEl.parentElement) : null;
  // Leaves (and controls) of the rail that paint, as clipped by their ancestors.
  const parts = sideEl
    ? [...sideEl.querySelectorAll("*")].filter((el) => (!el.children.length || el.matches("button, [role=tab]")) && painted(el))
    : [];
  const overChat = [];
  const escapes = [];
  for (const el of parts) {
    const box = clipped(el);
    if (area(box) < 2) continue;
    if (chat && area(meet(box, chat)) > 4 && !layerEl?.contains(el))
      overChat.push({ name: name(el), box: [box.left, box.top, box.right - box.left, box.bottom - box.top].map(Math.round).join(",") });
    if (side) {
      const by = Math.max(side.left - box.left, box.right - side.right, side.top - box.top, box.bottom - side.bottom);
      if (by > 1) escapes.push({ name: name(el), by: Math.round(by) });
    }
  }
  // Nothing of the rail may take a click anywhere over the chat column.
  const hitsOverChat = [];
  if (chat && sideEl) {
    for (let y = chat.top + 4; y < chat.bottom - 4; y += 24) {
      for (let x = chat.left + 4; x < chat.right - 4; x += 32) {
        const hit = document.elementFromPoint(x, y);
        if (hit && sideEl.contains(hit) && !layerEl?.contains(hit)) hitsOverChat.push(`${Math.round(x)},${Math.round(y)}`);
      }
    }
  }
  const reach = (el, within) => {
    const r = el.getBoundingClientRect();
    const box = within ? rectOf(within) : null;
    const inside = !!box && r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
    const points = [[r.left + Math.min(4, r.width / 2), r.top + r.height / 2], [r.left + r.width / 2, r.top + r.height / 2]];
    let hit = true;
    let hitBy = "";
    for (const [x, y] of points) {
      const top = document.elementFromPoint(x, y);
      hitBy = top ? name(top) : "nothing";
      if (!top || !(top === el || el.contains(top) || top.contains(el))) { hit = false; break; }
    }
    return { inside, hit, hitBy, height: Math.round(r.height) };
  };
  const head = document.querySelector(".lens-tiled-side .files-bar") ?? document.querySelector(".files-bar");
  const filesHeadPainted = !!head && painted(head) && area(clipped(head)) > 4;
  const actions = side
    ? ["All files", "Edit file", "More"].map((label) => {
        const el = sideEl.querySelector(`.files-bar button[aria-label="${label}"]`);
        return el && painted(el) ? { name: label, found: true, ...reach(el, sideEl) } : { name: label, found: false };
      })
    : [];
  let body = null;
  if (side) {
    // The first fixture line ("line 1 of /fixture/…"), however the viewer splits it into spans.
    const starts = (el) => (el.textContent || "").trim().startsWith("line 1 of /fixture");
    const first = [...sideEl.querySelectorAll("*")]
      .find((el) => starts(el) && ![...el.children].some(starts) && painted(el));
    if (first) body = reach(first, sideEl);
  }
  const titleEl = chatEl?.querySelector("[data-frame-title]");
  const mainTitle = titleEl && painted(titleEl) ? reach(titleEl, chatEl) : null;
  const seat = document.querySelector(".lens-header-rail-seat");
  const headerSeatPainted = !!seat && painted(seat) && !!seat.querySelector("button");
  const railEl = document.querySelector(".lens-tiled-root > .lens-tiled-rail");
  const railOverlap = !!(railEl && side && area(meet(rectOf(railEl), side)) > 4);
  const minPx = Math.round(minRem * rootPx);
  const maxPx = row ? Math.round(Math.max(minRem * rootPx, row.width - centreMinRem * rootPx)) : Infinity;
  return {
    side: side && { width: side.width, height: side.height, left: Math.round(side.left) },
    chat: chat && { width: chat.width, left: Math.round(chat.left) },
    maximized: !!layerEl,
    overChat, escapes, hitsOverChat, filesHeadPainted, actions, body, mainTitle, headerSeatPainted, railOverlap, minPx, maxPx,
  };
}

async function frames(page, n = 2) {
  for (let i = 0; i < n; i += 1) await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
}

async function setUiSize(page, px) {
  await page.evaluate((v) => document.documentElement.style.setProperty("--lens-font-ui-size", `${v}px`), px);
  await frames(page);
}

const railWidth = (page) =>
  page.evaluate(() => Math.round(document.querySelector('[data-testid="merged-rail"]').getBoundingClientRect().width));

/** Drags the rail's split handle until the Workspace rail is `width` px wide (or hits its limit). */
async function dragRailTo(page, width, { steps = 1, exact = true } = {}) {
  const handle = page.locator(".lens-tiled-rail ~ .lens-tile-split-handle").first();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await railWidth(page);
    if (Math.abs(current - width) <= 0.5) break;
    const box = await handle.boundingBox();
    assert(box, "rail split handle not found");
    const x0 = box.x + box.width / 2;
    const y = box.y + Math.min(box.height / 2, 300);
    await page.mouse.move(x0, y);
    await page.mouse.down();
    // Clear the handle's drag threshold first, then land on the target.
    const away = width - current >= 0 ? 24 : -24;
    await page.mouse.move(x0 + away, y);
    await page.mouse.move(x0 + (width - current), y, { steps });
    await page.mouse.up();
    await frames(page, 3);
    if ((await railWidth(page)) === current) break; // at a limit
  }
  // The stored ratio is quantised, so land the last few px the way a live drag
  // frame does (an inline flex basis on the rail plate); CSS min/max still apply.
  const now = await railWidth(page);
  if (exact && Math.abs(now - width) > 0.5 && Math.abs(now - width) < 16) {
    await page.evaluate((delta) => {
      const plate = document.querySelector(".lens-tiled-rail");
      plate.style.flex = `0 0 ${plate.getBoundingClientRect().width + delta}px`;
    }, width - now);
    await frames(page, 3);
  }
  return railWidth(page);
}

async function checkEditOpens(page, scopeSel) {
  const scope = page.locator(scopeSel);
  const edit = scope.getByRole("button", { name: "Edit workspace" }).first();
  if (!(await edit.count())) return false;
  await edit.click();
  const opened = await scope.getByRole("group", { name: "Edit workspace" }).first().isVisible().catch(() => false);
  const cancel = scope.getByRole("button", { name: "Cancel", exact: true }).first();
  if (await cancel.count()) await cancel.click();
  await frames(page);
  return opened;
}

async function waitForSections(page) {
  await page.waitForSelector('[data-testid="merged-rail"] .lens-ws-section[data-section="channels"] .lens-ws-section-body *', { timeout: 15000 });
  await page.waitForSelector('[data-testid="merged-rail"] .lens-ws-section[data-section="agents"] .lens-ws-section-body *', { timeout: 15000 });
  await page.evaluate(() => document.fonts.ready);
  await frames(page, 3);
}

const results = [];
const failures = [];

async function record(page, label, opts, shots) {
  const report = await page.evaluate(measureRail);
  report.minWidth = !!opts.minWidth;
  report.maxWidth = !!opts.maxWidth;
  report.edit && (report.edit.opens = await checkEditOpens(page, opts.scope));
  const fails = evaluateRailLayout(report, opts);
  results.push({ label, railWidth: report.railWidth, pass: fails.length === 0, stacked: report.pair?.stacked, dock: report.dock });
  if (fails.length) failures.push({ label, railWidth: report.railWidth, fails });
  console.log(`${fails.length ? "FAIL" : "pass"} ${label} rail=${report.railWidth}px${fails.length ? "\n  - " + fails.join("\n  - ") : ""}`);
  if (shots) await page.screenshot({ path: join(shots, `${label}.png`) });
  return report;
}

const LAYOUT_KEY = "egregore-lens.surface-tiling-layout.v1";

/** A stored layout with a chat-less centre and Files in the right rail's
 * stack; `size` is the right rail's stored size. */
function seededLayout(size) {
  return {
    schemaVersion: 2, activeRegionId: "main", activeSurfaceId: "gate-home",
    regions: {
      left: { id: "left", mode: "open", capabilities: { close: true, collapse: true, resize: true, tile: false }, tree: null, activeSurfaceId: null, size: 0.18,
        leftPanes: [{ active: true, chrome: "rail", componentId: "projects", id: "pane-projects", kind: "projects", pinned: true, slot: "left", title: "Projects" }],
        activeLeftPaneId: "pane-projects", chromeMode: "expanded", railDomain: "sessions" },
      main: { id: "main", mode: "open", capabilities: { close: false, collapse: false, resize: false, tile: true },
        tree: { id: "leaf-main", type: "leaf", surfaceId: "gate-home" }, activeSurfaceId: "gate-home", size: 1 },
      right: { id: "right", mode: "open", capabilities: { close: true, collapse: true, resize: true, tile: true },
        tree: { id: "leaf-right", type: "leaf", surfaceId: "files" }, activeSurfaceId: "files", size },
      bottom: { id: "bottom", mode: "closed", capabilities: { close: true, collapse: true, resize: true, tile: true }, tree: null, activeSurfaceId: null, size: 0.3 },
    },
    surfaces: {
      "gate-home": { id: "gate-home", kind: "chat", title: "New conversation", closePolicy: "locked", regionAffinity: "main", headerInset: "under", detachable: true },
      files: { id: "files", kind: "files", title: "Files", regionAffinity: "right", params: { filesMode: "browse" }, detachable: true },
    },
    floating: [],
    maximized: null,
  };
}

/** Chooses the rail's Files tab in the header strip. It must take the click;
 * if something covers it (r7 with a stored width of 0), that is a failure and
 * the tab is chosen directly so the remaining checks still run. */
async function showFilesTab(page, label) {
  const filesTab = page.locator(".lens-app-header").getByRole("tab", { name: /Files/ }).first();
  await filesTab.waitFor({ timeout: 15000 });
  if (!(await filesTab.click({ timeout: 4000 }).then(() => true, () => false))) {
    failures.push({ label, railWidth: 0, fails: ["the rail's Files tab is covered and cannot be clicked"] });
    console.log(`FAIL ${label}\n  - the rail's Files tab is covered and cannot be clicked`);
    await filesTab.evaluate((el) => el.click());
  }
  await frames(page, 2);
}

async function rightRailPage(browser, server, viewport, size, pageErrors, label) {
  const ctx = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
  await ctx.addCookies([server.cookie]);
  await ctx.addInitScript(([key, layout]) => {
    if (window.top !== window) return;
    try {
      if (localStorage.getItem("lens-rail-gate-seeded")) return;
      localStorage.setItem(key, layout);
      localStorage.setItem("lens-rail-gate-seeded", "1");
    } catch { /* sandboxed frames */ }
  }, [LAYOUT_KEY, JSON.stringify(seededLayout(size))]);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => {
    // The seeded centre is a chat with no session yet: the app reports it once and moves on.
    if (!/Missing reconciled surface state: gate-home/.test(e.message)) pageErrors.push(e.message);
  });
  await page.goto(`${server.origin}/lens/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="merged-rail"]', { timeout: 30000 });
  await waitForSections(page);
  // An agent's chat in the centre; its brief opens the right rail, whose
  // stack still holds Files.
  await page.locator('[data-testid="merged-rail"]').getByText("keeper", { exact: true }).first().click();
  await page.locator(".lens-tiled-main [data-frame-title]").first().waitFor({ timeout: 15000 });
  await showFilesTab(page, label);
  const side = page.locator(".lens-tiled-content-row > .lens-tiled-side");
  try {
    for (const path of RAIL_GATE_FILES) {
      const file = path.slice(path.lastIndexOf("/") + 1);
      // With nothing open the list is the page and has no button.
      const list = side.getByRole("button", { name: "All files", exact: true, expanded: false });
      if (await list.count()) await list.click({ timeout: 5000 });
      const folder = side.locator('.pane-list [data-folder-path="/fixture/work"][aria-expanded="false"]');
      if (await folder.count()) await folder.click({ timeout: 5000 });
      const item = side.locator(".pane-list").getByText(file, { exact: true }).last();
      await item.click({ timeout: 5000 });
      await side.locator(".files-bar-name").getByText(file, { exact: true }).first().waitFor({ timeout: 5000 });
    }
  } catch (error) {
    // The checks that follow report what the rail shows; note why files did not open.
    console.log(`  (${label}: files could not be opened from the rail: ${String(error.message).split("\n")[0]})`);
  }
  await page.evaluate(() => document.fonts.ready);
  await frames(page, 3);
  return { ctx, page };
}

/** Drags the centre/right-rail handle so its centre lands at `x`. */
async function dragRightHandleTo(page, x) {
  const box = await page.locator(".lens-tiled-content-row > .lens-tile-split-handle").first().boundingBox();
  assert(box, "right rail split handle not found");
  const x0 = box.x + box.width / 2;
  const y = box.y + Math.min(box.height / 2, 300);
  await page.mouse.move(x0, y);
  await page.mouse.down();
  await page.mouse.move(x0 + (x > x0 ? 24 : -24), y);
  await page.mouse.move(x, y, { steps: 4 });
  await page.mouse.up();
  await frames(page, 3);
}

async function recordRight(page, label, state, shots) {
  // Park the pointer on the chat's empty middle: a pointer left over the Files
  // toolbar reveals its path bar over the first line.
  const chat = await page.locator(".lens-tile-maximized-layer, .lens-tiled-content-row > .lens-tiled-main").first().boundingBox();
  if (chat) await page.mouse.move(chat.x + chat.width / 2, chat.y + chat.height / 2);
  await frames(page, 2);
  const report = await page.evaluate(measureRightRail, { minRem: RIGHT_RAIL_MIN_REM, centreMinRem: RIGHT_RAIL_CENTRE_MIN_REM });
  const fails = evaluateRightRailLayout(report, { state });
  results.push({ label, railWidth: report.side?.width ?? 0, pass: fails.length === 0 });
  if (fails.length) failures.push({ label, railWidth: report.side?.width ?? 0, fails });
  console.log(`${fails.length ? "FAIL" : "pass"} ${label} right=${report.side?.width ?? 0}px chat=${report.chat?.width ?? 0}px${fails.length ? "\n  - " + fails.join("\n  - ") : ""}`);
  if (shots) await page.screenshot({ path: join(shots, `${label}.png`) });
  return report;
}

/** Fails `label` with one message (and logs it). */
function fail(label, message) {
  failures.push({ label, railWidth: 0, fails: [message] });
  console.log(`FAIL ${label}\n  - ${message}`);
}

const sideBox = (page) => page.evaluate(() => {
  const side = document.querySelector(".lens-tiled-content-row > .lens-tiled-side");
  if (!side) return null;
  const r = side.getBoundingClientRect();
  return { width: Math.round(r.width), behind: side.hasAttribute("data-behind-maximized"), hidden: side.hidden };
});

const activeRailTab = (page) => page.evaluate(() =>
  document.querySelector('.lens-app-header [role="tab"][data-pane-tab-id][aria-selected="true"]')?.getAttribute("data-pane-tab-id") ?? null);

async function reloadPersisted(page, check) {
  await page.waitForFunction(([key, src]) => {
    try { return new Function("layout", `return (${src})(layout)`)(JSON.parse(localStorage.getItem(key) || "null")); }
    catch { return false; }
  }, [LAYOUT_KEY, check.toString()], { timeout: 5000 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="merged-rail"]', { timeout: 30000 });
  await waitForSections(page);
}

/**
 *: Lens restores the exact previous state. With the chat
 * expanded and the Files rail open, the layout is persisted and the page
 * reloaded: the chat comes back expanded with a visible, uncovered and
 * clickable Restore, and the rail comes back open behind it, on the same tab
 * at the same width, with nothing reopened by hand. Restore then shows the
 * normal layout with the rail beside the chat. A closed rail stays closed.
 */
async function checkRestoreAfterReload(page, tag, shots) {
  const label = `${tag}-reload-maximized`;
  const before = await sideBox(page);
  const tabBefore = await activeRailTab(page);
  await page.locator(".lens-tiled-main").getByRole("button", { name: "Expand" }).first().click();
  await page.locator(".lens-tile-maximized-layer").waitFor({ timeout: 5000 });
  await reloadPersisted(page, (l) => !!l?.maximized && l.regions?.right?.mode === "open");
  const layer = page.locator(".lens-tile-maximized-layer");
  if (!(await layer.waitFor({ timeout: 15000 }).then(() => true, () => false))) {
    fail(label, "the expanded chat was not restored after the reload");
    return;
  }
  await frames(page, 3);
  const behind = await sideBox(page);
  if (!behind) fail(label, "the right rail did not come back open after the reload");
  else if (!behind.behind) fail(label, "the restored right rail is not hidden behind the expanded chat");
  await recordRight(page, label, "maximized", shots);
  const restore = layer.getByRole("button", { name: "Restore" }).first();
  const probe = await restore.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      visible: r.width >= 8 && r.height >= 8 && cs.visibility !== "hidden" && parseFloat(cs.opacity) > 0
        && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
      hit: !!top && (top === el || el.contains(top)),
      hitBy: top ? `${top.tagName.toLowerCase()}.${String(top.className).split(" ")[0]}` : "nothing",
    };
  }).catch(() => null);
  if (!probe) { fail(label, "the restored expanded chat has no Restore control"); return; }
  if (!probe.visible) fail(label, "the Restore control is not visible");
  if (!probe.hit) fail(label, `the Restore control is covered (hit ${probe.hitBy})`);
  if (!(await restore.click({ timeout: 3000 }).then(() => true, () => false))) {
    fail(label, "the Restore control cannot be clicked");
    return;
  }
  if (!(await layer.waitFor({ state: "detached", timeout: 5000 }).then(() => true, () => false))) {
    fail(label, "clicking Restore did not leave the expanded layout");
    return;
  }
  await frames(page, 3);
  const restoredLabel = `${tag}-reload-restored`;
  const mainBack = await page.evaluate(() => {
    const main = document.querySelector(".lens-tiled-content-row > .lens-tiled-main");
    const r = main?.getBoundingClientRect();
    return !!main && !main.hasAttribute("data-behind-maximized") && !main.inert && (r?.width ?? 0) > 200
      && !!main.querySelector("[data-frame-title]");
  });
  if (!mainBack) fail(restoredLabel, "after Restore the chat is not back in the centre pane");
  // The rail is open as it was left, not reopened by the test.
  const after = await sideBox(page);
  if (!after) fail(restoredLabel, "after Restore the right rail is not shown");
  else if (before && Math.abs(after.width - before.width) > 2)
    fail(restoredLabel, `the right rail came back ${after.width}px wide; it was ${before.width}px`);
  const tabAfter = await activeRailTab(page);
  if (tabBefore && tabAfter !== tabBefore) fail(restoredLabel, `the rail came back on tab ${tabAfter}; it was on ${tabBefore}`);
  await recordRight(page, restoredLabel, "expanded", shots);

  // A rail closed by hand stays closed after a reload.
  const closedLabel = `${tag}-reload-closed`;
  await page.getByRole("button", { name: "Hide side panel", exact: true }).first().click();
  await reloadPersisted(page, (l) => !l?.maximized && l.regions?.right?.mode === "closed");
  await frames(page, 3);
  const closed = await sideBox(page);
  if (closed && !closed.hidden) fail(closedLabel, `the right rail closed before the reload came back open (${closed.width}px)`);
  if (!(await page.getByRole("button", { name: "Show side panel", exact: true }).first().isVisible().catch(() => false)))
    fail(closedLabel, "the closed rail's Show side panel control is missing");
  await recordRight(page, closedLabel, "collapsed", shots);
  // (Show side panel on a chat lands on its session brief by design, so the
  // reopened tab is not checked here.)
}

async function runRightRailChecks(browser, server, shots, pageErrors) {
  for (const viewport of RIGHT_RAIL_GATE_VIEWPORTS) {
    const tag = `right-${viewport.name}`;
    const { ctx, page } = await rightRailPage(browser, server, viewport, 0.3, pageErrors, `${tag}-setup`);
    await recordRight(page, `${tag}-expanded`, "expanded", shots);
    await dragRightHandleTo(page, viewport.width - 6);
    await recordRight(page, `${tag}-dragged-tiny`, "expanded", shots);
    const rail = await page.locator(".lens-tiled-root > .lens-tiled-rail").boundingBox();
    const centreLeft = rail ? rail.x + rail.width : 0;
    // As wide as the dock goes: past its limit, short of where Files goes large.
    await dragRightHandleTo(page, Math.round(centreLeft + (viewport.width - centreLeft) * 0.26));
    await recordRight(page, `${tag}-dragged-wide`, "expanded", shots);
    // Files is made for two sizes: pulled across the centre it takes all of it,
    // and Restore puts it back beside the chat.
    await dragRightHandleTo(page, centreLeft + 40);
    const pulled = page.locator('[data-in-place="large"]');
    const largeFails = [];
    if (!(await pulled.waitFor({ timeout: 5000 }).then(() => true, () => false))) largeFails.push("Files pulled across the centre did not go large");
    else {
      const large = await pulled.boundingBox();
      if (large.x < centreLeft - 1 || large.x + large.width > viewport.width + 1) largeFails.push("the large Files pane leaves the centre");
      await page.locator('[data-frame-size] button[aria-label="Restore"]').first().click({ timeout: 5000 });
      await page.locator("[data-in-place]").waitFor({ state: "detached", timeout: 5000 });
    }
    if (largeFails.length) failures.push({ label: `${tag}-pulled-large`, railWidth: 0, fails: largeFails });
    console.log(`${largeFails.length ? "FAIL" : "pass"} ${tag}-pulled-large${largeFails.map((f) => `\n  - ${f}`).join("")}`);
    await recordRight(page, `${tag}-back-beside`, "expanded", shots);
    await dragRightHandleTo(page, Math.round(viewport.width * 0.7));
    await recordRight(page, `${tag}-both-rails`, "expanded", shots);
    // The chat expanded over the rail (Operator's state), then restored.
    await page.locator(".lens-tiled-main").getByRole("button", { name: "Expand" }).first().click();
    await page.locator(".lens-tile-maximized-layer").waitFor({ timeout: 5000 });
    await frames(page, 3);
    await recordRight(page, `${tag}-chat-expanded`, "maximized", shots);
    // Restore must be clickable: on r7 the rail's Files toolbar took its clicks.
    const restore = page.locator(".lens-tile-maximized-layer").getByRole("button", { name: "Restore" }).first();
    if (!(await restore.click({ timeout: 3000 }).then(() => true, () => false))) {
      failures.push({ label: `${tag}-chat-expanded`, railWidth: 0, fails: ["the expanded chat's Restore button is covered by the right rail"] });
      console.log(`FAIL ${tag}-chat-expanded\n  - the expanded chat's Restore button is covered by the right rail`);
      await restore.evaluate((el) => el.click());
    }
    await page.locator(".lens-tile-maximized-layer").waitFor({ state: "detached", timeout: 5000 });
    await frames(page, 3);
    await recordRight(page, `${tag}-chat-restored`, "expanded", shots);
    await page.getByRole("button", { name: "Hide side panel", exact: true }).first().click();
    await frames(page, 3);
    await recordRight(page, `${tag}-collapsed`, "collapsed", shots);
    await page.getByRole("button", { name: "Show side panel", exact: true }).first().click();
    await showFilesTab(page, `${tag}-reopened`);
    await frames(page, 3);
    await recordRight(page, `${tag}-reopened`, "expanded", shots);
    await checkRestoreAfterReload(page, tag, shots);
    await ctx.close();
  }
  // A damaged or older stored width is repaired on load.
  for (const size of RIGHT_RAIL_BAD_SIZES) {
    const viewport = RIGHT_RAIL_GATE_VIEWPORTS[0];
    const label = `right-stored-${String(size)}`;
    const { ctx, page } = await rightRailPage(browser, server, viewport, size, pageErrors, label);
    await recordRight(page, label, "expanded", shots);
    await ctx.close();
  }
}

export async function runRailGate() {
  const distDir = process.env.LENS_TEST_DIST;
  assert(distDir && existsSync(join(distDir, "index.html")), "LENS_TEST_DIST must point at built dist/");
  const shots = process.env.LENS_RAIL_SHOTS || null;
  if (shots) await mkdir(shots, { recursive: true });
  const { chromium } = await import("playwright-core");
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
  const server = await startRailFixtureServer(distDir);
  const browser = await chromium.launch({ headless: true, executablePath });
  const pageErrors = [];
  const parts = (process.env.LENS_RAIL_GATE_PARTS || "left,right").split(",");
  try {
    if (parts.includes("right")) await runRightRailChecks(browser, server, shots, pageErrors);
    // Desktop: 1440x900, rail dragged across its range at both text sizes.
    if (parts.includes("left")) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await ctx.addCookies([server.cookie]);
      const page = await ctx.newPage();
      page.on("pageerror", (e) => pageErrors.push(e.message));
      await page.goto(`${server.origin}/lens/`, { waitUntil: "domcontentloaded" });
      // A first launch shows the folded rail.
      await page.getByRole("button", { name: "Expand rail" }).click({ timeout: 30000 });
      await page.waitForSelector('[data-testid="merged-rail"]', { timeout: 30000 });
      await waitForSections(page);
      for (const [sizeName, uiSize] of Object.entries(RAIL_GATE_TEXT_SIZES)) {
        await setUiSize(page, uiSize);
        for (const w of RAIL_GATE_DESKTOP_WIDTHS) {
          const want = w === "min" ? 0 : w === "max" ? 4000 : w;
          await dragRailTo(page, want);
          await record(page, `desktop-${w}-${sizeName}`, {
            phone: false, uiSize, scope: '[data-testid="merged-rail"]',
            minWidth: w === "min", maxWidth: w === "max",
          }, shots);
        }
        // Continuous drag across the breakpoint, both ways: every step must hold.
        const scale = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize) / 16);
        const mid = Math.round(RAIL_GATE_SWEEP_MIDDLE * scale);
        await dragRailTo(page, mid + 40, { exact: false });
        // One held pointer: measure at every 2px of travel, out and back.
        const handle = await page.locator(".lens-tiled-rail ~ .lens-tile-split-handle").first().boundingBox();
        const x0 = handle.x + handle.width / 2;
        const y = handle.y + Math.min(handle.height / 2, 300);
        const offsets = [];
        for (let d = 0; d <= 84; d += 2) offsets.push(-d);
        for (let d = 84; d >= 0; d -= 2) offsets.push(-d);
        const sweep = [];
        await page.mouse.move(x0, y);
        await page.mouse.down();
        await page.mouse.move(x0 - 24, y);
        for (const dx of offsets) {
          await page.mouse.move(x0 + dx, y);
          await frames(page, 2);
          const report = await page.evaluate(measureRail);
          const f = evaluateRailLayout({ ...report, edit: report.edit && { ...report.edit, opens: true } }, { phone: false, uiSize });
          sweep.push(report.railWidth);
          if (f.length) failures.push({ label: `desktop-sweep-${report.railWidth}-${sizeName}`, railWidth: report.railWidth, fails: f });
        }
        await page.mouse.up();
        assert(Math.min(...sweep) < mid - 30 && Math.max(...sweep) > mid + 30, `sweep was too short: ${sweep}`);
        console.log(`sweep ${sizeName}: ${sweep.join(",")}`);
      }
      await ctx.close();
    }
    // Phone: the More drawer.
    for (const width of parts.includes("left") ? RAIL_GATE_PHONE_WIDTHS : []) {
      const ctx = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
      await ctx.addCookies([server.cookie]);
      const page = await ctx.newPage();
      page.on("pageerror", (e) => pageErrors.push(e.message));
      await page.goto(`${server.origin}/lens/`, { waitUntil: "domcontentloaded" });
      const nav = page.getByRole("navigation", { name: "Workspace" });
      await nav.waitFor({ timeout: 30000 });
      // The phone shell re-renders its nav once the runtime settles; retry the tap.
      const drawer = page.locator("[data-phone-more-drawer]");
      for (let attempt = 0; attempt < 5 && !(await drawer.isVisible().catch(() => false)); attempt += 1) {
        await nav.getByRole("button", { name: "Chats", exact: true }).tap({ timeout: 4000 }).catch(() => {});
        await page.waitForTimeout(300);
      }
      await drawer.getByRole("button", { name: "Workspace", exact: true }).tap();
      await drawer.evaluate(
        (node) => Promise.all(node.getAnimations().map((a) => a.finished)));
      await waitForSections(page);
      await record(page, `phone-${width}`, {
        phone: true, uiSize: 17, scope: ".lens-tiled-rail[data-narrow-overlay]",
      }, shots);
      await ctx.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }
  if (pageErrors.length) failures.push({ label: "page errors", fails: pageErrors });
  console.log("Workspace rail layout gate summary:", JSON.stringify({ results, failures }));
  assert.equal(failures.length, 0, `Workspace rail layout gate failed: ${JSON.stringify(failures, null, 1)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runRailGate();
}
