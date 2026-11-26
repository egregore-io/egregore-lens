// Chromium layout check for the open-task card, bundled with the app's
// shipped CSS (fixtures/task-open). No application, backend or network.
//
// Where a ticket opens (Owner 2026-11-25): a click on a row or card of the
// Overview's Action Board widget or the project tab (List and Board) opens it
// in the RIGHT RAIL (the door is recorded here: there is no workbench); the
// row or card stays as it is, outlined, and nothing expands in place. Ctrl+click
// opens the dedicated POP-UP over the board. The card assertions below run on
// the pop-up, and on the rail's task view (`surface=companion`), at 320, 360,
// 630 and 1400 px.
//
// The story has a long title, a description with authored line breaks and
// one unbreakable path, acceptance criteria, twelve subtasks and a comment
// thread. At 360, 630 and 1400 px, with the story open, then a subtask and
// its own subtask opened inside it:
// - nothing of the open task extends past its card, and the card stays
//   inside the panel: no part is cut at the right edge;
// - no closed row's marks are pushed past the panel either;
// - the page never scrolls sideways;
// - the title is whole; the description is at the row's text size and no
//   wider than a readable line; an empty reply field is one row (two in a
//   Board card);
// - Edit shares its line with the age (never alone on a line);
// - a long owner name stays inside the meta line, cut with an ellipsis;
// - six subtasks show before the rest;
// - the discussion as the task card mock-up draws it (screen 05): the
//   thread's comment shown on the card, never folded, and the reply on ONE
//   row (field and Send on one line; up to two in a Board card);
// - in the rail and the pop-up the subtasks follow the text (one column).
//
// Then the same story's ticket moved to Done, on the right rail's task tab at
// 320, 360, 630 and 1400 px: its closed discussions, the disabled
// new-discussion control and the closed-thread row stay inside the card.
//
// Then the same story with a Markdown description in the board's four-part
// shape (bold labels, lists, code, a ticket and an unbreakable path in list
// items, a ticket inside a code span) and with a long unformatted one: nothing
// extends past the card, the labels are bold and the lists real, references in
// list items are links, a ticket in code links and keeps the code look,
// and a full line of the description holds about 70 characters.
//
// Run: timeout 300s node tests/browser/task-open.mjs
// LENS_SHOT=/dir also writes <dir>/<surface>-<view>-<width>[-nested|-fourpart|-wall].png
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/task-open");
const out = await mkdtemp(join(tmpdir(), "lens-task-open-"));
const ORIGIN = "http://fixture.invalid";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".json": "application/json" };
const TITLE = "Hooks redesign: write events down first; observers read from the record, and nothing an observer does can hold up a send";
/** The story's row or card: "Open T-209 <title>". */
const OPEN = new RegExp(`^Open (T-\\d+ )?${TITLE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
const shot = process.env.LENS_SHOT || "";

const failures = [];
let cases = 0;
const check = (label, fn) => {
  cases += 1;
  try {
    fn();
  } catch (error) {
    failures.push(`${label}: ${error.message.split("\n")[0]}`);
  }
};

function measure() {
  const card = document.querySelector(".lens-task-open");
  if (!card) return { missing: true };
  // The card's own frame: the pop-up, or the rail (the companion's aside).
  const owner = card.closest(".lens-ticket-popup") ?? card.closest("aside:not(.lens-task-open)") ?? card;
  const panel = document.querySelector(".lens-ticket-popup") ?? owner;
  const list = document.querySelector(".lens-project-action-panel, .lens-board-project-view");
  const name = (node) => `${node.tagName.toLowerCase()}.${String(node.className.baseVal ?? node.className).split(" ")[0]}`;
  const box = owner.getBoundingClientRect();
  const edge = panel.getBoundingClientRect();
  // A part scrolled or clipped by a box of its own (the board's sideways scroller, a one-line
  // update's ellipsis holding a reference chip) is judged against that box: it shows nowhere else.
  const scroller = (node) => {
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowX) && parent.scrollWidth > parent.clientWidth + 1) return parent;
    }
    return null;
  };
  const past = [];
  for (const node of owner.querySelectorAll("*")) {
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height || getComputedStyle(node).position === "absolute") continue;
    if (rect.right > box.right + 0.5 || rect.left < box.left - 0.5) past.push(`${name(node)} ${Math.round(rect.left)}-${Math.round(rect.right)} of ${Math.round(box.left)}-${Math.round(box.right)}`);
  }
  const rows = [];
  // The list behind it: no row's marks pushed past its panel.
  const listEdge = list?.getBoundingClientRect();
  for (const node of list ? list.querySelectorAll(".lens-abl-row *, .lens-abc *") : []) {
    const rect = node.getBoundingClientRect();
    if (rect.width && rect.height && !scroller(node) && rect.right > listEdge.right + 0.5) rows.push(`${name(node)} ${Math.round(rect.right)} > ${Math.round(listEdge.right)}`);
  }
  const title = card.querySelector(".lens-board-detail-title");
  const text = card.querySelector(".lens-task-text");
  const field = card.querySelector("textarea");
  const edit = card.querySelector("button[aria-label='Edit']");
  const tail = edit?.closest(".lens-task-meta-tail").firstElementChild ?? null;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return {
    past: past.slice(0, 5),
    rows: rows.slice(0, 5),
    cardInPanel: scroller(owner) ? true : box.right <= edge.right + 0.5 && box.left >= edge.left - 0.5,
    sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
    title: title && { text: title.textContent, cut: title.scrollWidth > title.clientWidth + 1 || title.scrollHeight > title.clientHeight + 1 },
    textFont: text && getComputedStyle(text).fontSize,
    textRems: text && text.getBoundingClientRect().width / rem,
    paragraphs: text ? text.querySelectorAll("p").length : 0,
    fieldHeight: field ? Math.round(field.getBoundingClientRect().height) : null,
    editWithAge: edit && Math.abs(edit.getBoundingClientRect().top + edit.getBoundingClientRect().height / 2 - (tail.getBoundingClientRect().top + tail.getBoundingClientRect().height / 2)) < 6,
    owner: (() => {
      const name = card.querySelector(".lens-task-meta .lens-task-chip-name");
      const chip = name.closest(".lens-task-chip").getBoundingClientRect();
      const meta = card.querySelector(".lens-task-meta").getBoundingClientRect();
      return { inside: chip.right <= meta.right + 0.5 && chip.left >= meta.left - 0.5, cut: name.scrollWidth > name.clientWidth, ellipsis: getComputedStyle(name).textOverflow };
    })(),
    subtasks: card.querySelectorAll(".lens-task-subtasks > li").length,
    labels: text ? [...text.querySelectorAll("strong")].map((node) => node.textContent) : [],
    listItems: text ? text.querySelectorAll("ul > li").length : 0,
    listLinks: text ? text.querySelectorAll("li button.lens-ref-link, li a[href^='/home/'], li a.lens-refchip--file").length : 0,
    // A ticket inside a code span: the link sits in the code and keeps its look.
    codeLinks: text ? [...text.querySelectorAll("code button.lens-ref-link")].map((link) => {
      const code = getComputedStyle(link.closest("code"));
      return { text: link.textContent, mono: getComputedStyle(link).fontFamily === code.fontFamily, chip: code.backgroundColor !== "rgba(0, 0, 0, 0)" };
    }) : [],
    plainCode: text ? [...text.querySelectorAll("code")].filter((code) => !code.querySelector("a, button") && !code.closest("a, button")).map((code) => code.textContent) : [],
    marks: text ? /\*\*|^- /m.test(text.innerText) : false,
    // Characters on a full rendered line of the description's prose (each
    // block's last line left out): the average, which is the measure.
    lineChars: (() => {
      if (!text) return 0;
      const full = [];
      for (const block of text.querySelectorAll("p, li")) {
        const perLine = new Map();
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.parentElement.closest("ul, ol") !== block.closest("ul, ol")) continue;
          for (let at = 0; at < node.length; at += 1) {
            const range = document.createRange();
            range.setStart(node, at);
            range.setEnd(node, at + 1);
            const rect = range.getBoundingClientRect();
            if (!rect.height) continue;
            const line = Math.round(rect.top);
            perLine.set(line, (perLine.get(line) ?? 0) + 1);
          }
        }
        const lines = [...perLine.entries()].sort((a, b) => a[0] - b[0]).map(([, count]) => count);
        full.push(...lines.slice(0, -1));
      }
      return full.length ? Math.round(full.reduce((sum, count) => sum + count, 0) / full.length) : 0;
    })(),
    comments: card.querySelectorAll(".lens-comments-card-entry").length,
    folded: card.querySelectorAll(".lens-comments details").length,
    reply: (() => {
      const row = card.querySelector(".lens-comments-reply-row");
      if (!row) return null;
      const parts = [...row.children].map((node) => node.getBoundingClientRect()).filter((rect) => rect.height > 0);
      const middles = parts.map((rect) => rect.top + rect.height / 2);
      return { height: Math.round(row.getBoundingClientRect().height), oneLine: Math.max(...middles) - Math.min(...middles) < 6, parts: parts.length };
    })(),
    beside: (() => {
      const text = card.querySelector(".lens-task-col-text");
      const side = card.querySelector(".lens-task-col-side");
      if (!text || !side) return null;
      return side.getBoundingClientRect().left >= text.getBoundingClientRect().right - 1;
    })(),
    depths: [...document.querySelectorAll(".lens-task-open")].map((node) => node.dataset.depth).join(","),
    // Editing in place: the title field never covers the row's task number.
    refCovered: (() => {
      const field = card.querySelector(".lens-task-title-field");
      // The ticket's number: the heading's alias in the rail and the pop-up.
      const ref = card.querySelector(".lens-board-detail-alias");
      if (!field || !ref) return null;
      const a = field.getBoundingClientRect();
      const b = ref.getBoundingClientRect();
      return a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    })(),
    // The widget column (or the tab's view): nothing in it reaches past its right edge or makes it scroll
    // sideways. Only a scroller of its own inside it (the Board's column track) may hold wider content.
    column: (() => {
      const column = document.querySelector(".lens-project-integration-bento") ?? panel;
      const edgeOf = column.getBoundingClientRect();
      const ownScroller = (node) => {
        for (let parent = node.parentElement; parent && parent !== column; parent = parent.parentElement) {
          if (/(auto|scroll)/.test(getComputedStyle(parent).overflowX)) return true;
        }
        return false;
      };
      const out = [];
      for (const node of column.querySelectorAll("*")) {
        const rect = node.getBoundingClientRect();
        if (!rect.width || !rect.height || ownScroller(node)) continue;
        if (/^(absolute|fixed)$/.test(getComputedStyle(node).position)) continue;
        if (rect.right > edgeOf.right + 0.5) out.push(`${name(node)} ${Math.round(rect.right - edgeOf.left)}px of ${Math.round(edgeOf.width)}`);
      }
      return { past: out.slice(0, 6), scrolls: column.scrollWidth > column.clientWidth + 1 };
    })(),
  };
}

try {
  await build({
    configFile: false,
    root: fixture,
    base: "./",
    logLevel: "error",
    plugins: [react()],
    resolve: {
      alias: [
        // The rail door is recorded (window.__rail): the fixture has no workbench layout.
        { find: "@/plugin/taskDiscussionSideOpen", replacement: join(root, "tests/browser/fixtures/action-board-list/railDoorStub.ts") },
        { find: "@", replacement: join(root, "src") },
      ],
    },
    define: { __LENS_VERSION__: JSON.stringify("fixture") },
    build: { outDir: out, emptyOutDir: true, minify: false, reportCompressedSize: false, chunkSizeWarningLimit: 1e9 },
  });

  const browser = await chromium.launch({ headless: true, timeout: 20_000 });
  try {
    // Every surface that opens a ticket: the widget and the tab (List and Board) open it from a
    // click (the rail, recorded) and from Ctrl+click (the pop-up, measured); the companion is the
    // rail's task view itself, measured.
    const OPENERS = [];
    for (const surface of ["widget", "tab"]) {
      for (const [width, view] of [[320, "list"], [360, "list"], [630, "list"], [1400, "list"], [630, "board"], [1400, "board"]]) OPENERS.push([surface, width, view]);
    }
    for (const width of [320, 360, 630, 1400]) OPENERS.push(["companion", width, "list"]);
    OPENERS.push(["widget", 360, "list", "markdown"]);
    {
      for (const [surface, width, view, discussion] of OPENERS) {
        const at = `${surface === "companion" ? "rail" : `${surface} ${view} pop-up`} ${width}px`;
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        page.setDefaultTimeout(8_000);
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== ORIGIN) return route.abort();
          try {
            const body = await readFile(join(out, decodeURIComponent(url.pathname)));
            return route.fulfill({ status: 200, body, contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream" });
          } catch {
            return route.fulfill({ status: 404, body: "" });
          }
        });
        await page.goto(`${ORIGIN}/index.html?surface=${surface}&view=${view}${discussion ? "&markdown=1" : ""}`);
        if (discussion === "markdown") {
          await page.getByRole("button", { name: OPEN }).first().click({ modifiers: ["Control"] });
          const entry = page.locator(".lens-task-open .lens-comments-card-entry").filter({ has: page.getByRole("table") });
          const body = entry.locator(".lens-comments-card-text");
          const show = entry.getByRole("button", { name: "Show all", exact: true });
          await show.waitFor({ state: "visible" });
          const clipped = await body.evaluate((node) => node.clientHeight <= 4 * parseFloat(getComputedStyle(node).lineHeight) + 1);
          check(`${at}: the wide discussion table starts as a four-line excerpt`, () => assert.ok(clipped));
          await show.press("Enter");
          const bounds = await entry.getByRole("table").evaluate((table) => {
            const scroll = table.parentElement;
            scroll.scrollLeft = scroll.scrollWidth;
            const outside = [];
            for (let node = scroll.parentElement; node; node = node.parentElement) {
              if (node.scrollWidth > node.clientWidth + 1) outside.push(node.className || node.tagName);
            }
            return {
              moved: scroll.scrollLeft > 0,
              lastHeaderVisible: table.rows[0].cells[5].getBoundingClientRect().right <= scroll.getBoundingClientRect().right + 1,
              outside,
            };
          });
          check(`${at}: only the table scrolls to show the sixth column`, () => {
            assert.deepEqual(bounds, { moved: true, lastHeaderVisible: true, outside: [] });
          });
          const expanded = await body.evaluate((node) => document.activeElement === node && !node.hasAttribute("data-cut"));
          check(`${at}: Show all leaves focus on the expanded comment`, () => assert.ok(expanded));
          await page.close();
          continue;
        }
        // Closed, every row's marks stay inside the column too (a narrow widget wraps them under the title).
        if (view === "list" && surface === "widget") {
          await page.getByRole("button", { name: OPEN }).first().waitFor({ state: "attached" });
          const closedPast = await page.evaluate(() => {
            const column = document.querySelector(".lens-project-integration-bento") ?? document.querySelector(".lens-project-action-panel, .lens-board-project-view");
            const edge = column.getBoundingClientRect();
            return [...column.querySelectorAll(".lens-abl-row *")]
              .filter((node) => { const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.right > edge.right + 0.5; })
              .slice(0, 5).map((node) => `${String(node.className.baseVal ?? node.className).split(" ")[0]} ${Math.round(node.getBoundingClientRect().right - edge.left)}px of ${Math.round(edge.width)}`);
          });
          check(`${at} closed: no row's marks reach past the column ${JSON.stringify(closedPast)}`, () => assert.deepEqual(closedPast, []));
        }
        let opened = true;
        try {
          if (surface !== "companion") {
            // A click: the right rail (recorded), the row or card outlined, nothing in place.
            const row = page.getByRole("button", { name: OPEN }).first();
            await row.click();
            await page.waitForTimeout(200);
            const after = await page.evaluate(() => ({
              rail: (window.__rail ?? []).at(-1)?.ref ?? null,
              selected: [...document.querySelectorAll('[data-selected="true"]')].some((node) => /Hooks redesign/.test(node.getAttribute("aria-label") ?? "")),
              inPlace: document.querySelectorAll(".lens-task-open").length,
            }));
            check(`${at}: a click opens the ticket in the right rail, outlined, never in place ${JSON.stringify(after)}`, () => {
              assert.equal(after.rail, "T-209");
              assert.equal(after.selected, true);
              assert.equal(after.inPlace, 0);
            });
            // Ctrl+click: the dedicated pop-up over the board.
            await row.click({ modifiers: ["Control"] });
          }
          await page.locator(".lens-task-open textarea").first().waitFor({ state: "visible" });
        } catch {
          opened = false;
        }
        check(`${at}: the ticket opens ${errors.join(" | ")}`, () => assert.ok(opened));
        if (!opened) {
          await page.close();
          continue;
        }
        await page.waitForTimeout(400);
        const snap = async (suffix) => {
          if (!shot) return;
          const tall = await page.evaluate(() => document.documentElement.scrollHeight);
          await page.setViewportSize({ width, height: Math.max(900, tall) });
          await page.waitForTimeout(120);
          await page.screenshot({ path: `${shot}/${surface}-${view}-${width}${suffix}.png` });
          await page.setViewportSize({ width, height: 900 });
        };
        const judge = async (state) => {
          const seen = await page.evaluate(measure);
          check(`${at} ${state}: nothing extends past the open card ${JSON.stringify(seen.past)}`, () => assert.deepEqual(seen.past, []));
          check(`${at} ${state}: the card is inside the panel`, () => assert.ok(seen.cardInPanel));
          check(`${at} ${state}: no row is pushed past the panel ${JSON.stringify(seen.rows)}`, () => assert.deepEqual(seen.rows, []));
          check(`${at} ${state}: the page does not scroll sideways`, () => assert.equal(seen.sideways, false));
          if (surface === "widget") check(`${at} ${state}: nothing of the list reaches past the widget column ${JSON.stringify(seen.column)}`, () => {
            assert.deepEqual(seen.column.past, []);
            assert.equal(seen.column.scrolls, false);
          });
          return seen;
        };
        const seen = await judge("open");
        await snap("");
        check(`${at}: the title is whole ${JSON.stringify(seen.title)}`, () => {
          assert.equal(seen.title.text, TITLE);
          assert.equal(seen.title.cut, false);
        });
        check(`${at}: the description keeps its four authored lines (${seen.paragraphs})`, () => assert.equal(seen.paragraphs, 4));
        check(`${at}: the description is no wider than a readable line (${seen.textRems} rem)`, () => assert.ok(seen.textRems <= 46.1));
        check(`${at}: the description is at the ticket's text size ${seen.textFont}`, () => assert.equal(seen.textFont, "15px"));
        check(`${at}: the empty reply field is one row, two when narrow (${seen.fieldHeight}px)`, () => assert.ok(seen.fieldHeight <= (width >= 630 ? 40 : 60)));
        check(`${at}: Edit shares its line with the age`, () => assert.ok(seen.editWithAge));
        check(`${at}: a long owner name stays inside the meta line, cut with an ellipsis ${JSON.stringify(seen.owner)}`, () => {
          assert.ok(seen.owner.inside);
          assert.equal(seen.owner.ellipsis, "ellipsis");
          if (width <= 630) assert.ok(seen.owner.cut);
        });
        check(`${at}: six subtasks show before the rest (${seen.subtasks})`, () => assert.equal(seen.subtasks, 6));
        check(`${at}: the thread's comment is on the card, not folded (${seen.comments} shown, ${seen.folded} folds)`, () => {
          assert.equal(seen.comments, 1);
          assert.equal(seen.folded, 0);
        });
        check(`${at}: the reply is one row ${JSON.stringify(seen.reply)}`, () => {
          assert.ok(seen.reply && seen.reply.parts >= 2);
          // Under about 24rem of card the field takes its own line (who it goes to and Send the next).
          if (width >= 630) assert.ok(seen.reply.oneLine);
          else assert.ok(seen.reply.height <= 80);
        });
        check(`${at}: the subtasks follow the text (${seen.beside})`, () => assert.ok(!seen.beside));

        // A subtask, then its own subtask, opened inside the card.
        let nestedOpen = true;
        try {
          await page.locator(".lens-task-open").first().getByRole("button", { name: "Open C3 Observer cursor and replay", exact: true }).click({ timeout: 3_000 });
          await page.locator(".lens-task-open").first().getByRole("button", { name: "Open Cursor file format", exact: true }).click({ timeout: 3_000 });
        } catch (error) {
          nestedOpen = false;
          check(`${at}: a subtask can be clicked (nothing covers it)`, () => assert.fail(error.message.split("\n").find((line) => line.includes("intercepts")) ?? error.message.split("\n")[0]));
        }
        if (!nestedOpen) {
          await page.close();
          continue;
        }
        await page.waitForTimeout(250);
        const nested = await judge("nested");
        check(`${at}: cards nest two deep in place (${nested.depths})`, () => assert.equal(nested.depths, "0,1,2"));
        await snap("-nested");
        // Narrow: editing in place, the full form and a new subtask's field stay inside the column too.
        if (width <= 360) {
          const outer = page.locator(".lens-task-open").first();
          try {
            await outer.getByRole("button", { name: "Edit", exact: true }).first().click({ timeout: 3_000 });
            await page.waitForTimeout(200);
            const editing = await judge("editing in place");
            check(`${at}: editing in place, the task number stays visible beside or above the title field`, () => assert.equal(editing.refCovered, false));
            await outer.getByRole("button", { name: "More fields", exact: true }).click({ timeout: 3_000 });
            await page.waitForTimeout(200);
            await judge("the full form");
            await outer.getByRole("button", { name: "Cancel", exact: true }).last().click({ timeout: 3_000 });
            await outer.getByRole("button", { name: /^Add subtask to / }).first().click({ timeout: 3_000 });
            await page.waitForTimeout(200);
            await judge("adding a subtask");
            await page.keyboard.press("Escape");
          } catch (error) {
            check(`${at}: Edit, More fields and Add subtask can be used`, () => assert.fail(error.message.split("\n")[0]));
          }
        }
        await page.close();
      }
    }

    // Edit in place: Cancel stays visible beside Save, untouched and dirty, on
    // every surface that edits a task in place, also with a description taller
    // than the window; Escape asks before it throws text away (Owner
    // 2026-11-25: "I don't have a cancel button").
    for (const [surface, view, width, nested] of [
      ["widget", "list", 360, false], ["widget", "list", 630, false], ["tab", "list", 630, false],
      ["tab", "board", 630, false], ["companion", "list", 480, false], ["widget", "list", 630, true],
    ]) {
      const at = `edit ${surface}${nested ? " subtask" : ""} ${view} ${width}px`;
      const page = await browser.newPage({ viewport: { width, height: 520 } });
      page.setDefaultTimeout(8_000);
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== ORIGIN) return route.abort();
        try {
          const body = await readFile(join(out, decodeURIComponent(url.pathname)));
          return route.fulfill({ status: 200, body, contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream" });
        } catch {
          return route.fulfill({ status: 404, body: "" });
        }
      });
      // As in the app, the dashboard (or the rail) is the pane that scrolls.
      await page.goto(`${ORIGIN}/index.html?surface=${surface}&view=${view}&description=wall&pane=1`);
      const depth = nested ? "1" : "0";
      try {
        if (surface !== "companion") await page.getByRole("button", { name: OPEN }).first().click({ modifiers: ["Control"] });
        if (nested) await page.locator(".lens-task-open").first().getByRole("button", { name: "Open C3 Observer cursor and replay", exact: true }).click();
        const card = page.locator(`.lens-task-open[data-depth="${depth}"]`).first();
        await card.waitFor({ state: "visible" });
        await card.getByRole("button", { name: "Edit", exact: true }).first().click();
        await page.waitForTimeout(250);
        const reach = (state) => page.evaluate(([depth]) => {
          const card = document.querySelector(`.lens-task-open[data-depth="${depth}"]`);
          const field = card.querySelector("textarea.lens-task-text-field");
          field?.scrollIntoView({ block: "end" });
          const own = (node) => node.closest(".lens-task-open") === card;
          const buttons = [...card.querySelectorAll("button")].filter(own);
          const cancel = buttons.find((b) => b.textContent.trim() === "Cancel");
          const save = buttons.find((b) => b.textContent.trim() === "Save");
          if (!cancel || !save) return { missing: !cancel ? "Cancel" : "Save" };
          const a = cancel.getBoundingClientRect();
          const b = save.getBoundingClientRect();
          const hit = document.elementFromPoint(a.left + a.width / 2, a.top + a.height / 2);
          return {
            inView: a.top >= 0 && a.bottom <= window.innerHeight && a.left >= 0 && a.right <= window.innerWidth,
            reachable: Boolean(hit && cancel.contains(hit)),
            enabled: !cancel.disabled,
            besideSave: Math.abs(a.top - b.top) < 8 && Math.min(Math.abs(a.left - b.right), Math.abs(b.left - a.right)) < 80,
            // Cancel reads as a button: outlined (a visible border), Save filled.
            cancelOutlined: parseFloat(getComputedStyle(cancel).borderTopWidth) >= 1 && getComputedStyle(cancel).borderTopStyle !== "none",
            saveFilled: getComputedStyle(save).backgroundColor !== "rgba(0, 0, 0, 0)",
          };
        }, [depth]).then((seen) => {
          check(`${at} ${state}: Cancel is visible beside Save and can be pressed ${JSON.stringify(seen)}`, () => {
            assert.ok(!seen.missing);
            assert.ok(seen.inView && seen.reachable && seen.enabled && seen.besideSave && seen.cancelOutlined && seen.saveFilled);
          });
        });
        await reach("untouched");
        const description = card.locator("textarea.lens-task-text-field").first();
        await description.fill("Changed in place, not saved.");
        await page.waitForTimeout(150);
        await reach("dirty");
        // Escape with unsaved text asks first; keeping goes on editing with the text.
        await description.press("Escape");
        await page.waitForTimeout(150);
        const asked = await card.getByRole("button", { name: "Keep editing", exact: true }).count();
        check(`${at}: Escape with unsaved text asks before discarding`, () => assert.equal(asked, 1));
        if (asked) await card.getByRole("button", { name: "Keep editing", exact: true }).click();
        const kept = await description.inputValue().catch(() => null);
        check(`${at}: keeping editing keeps the text (${kept})`, () => assert.equal(kept, "Changed in place, not saved."));
        // Cancel ends editing at once.
        await card.locator(".lens-task-edit-actions").getByRole("button", { name: "Cancel", exact: true }).click();
        await page.waitForTimeout(150);
        const still = await card.locator("textarea.lens-task-text-field").count();
        check(`${at}: Cancel ends editing`, () => assert.equal(still, 0));
      } catch (error) {
        check(`${at}: editing in place can be opened and used`, () => assert.fail(error.message.split("\n")[0]));
      }
      await page.close();
    }

    // A Markdown description, and a long unformatted one.
    for (const variant of ["fourpart", "wall"]) {
      for (const surface of ["widget", "tab"]) {
        for (const [width, view] of [[360, "list"], [630, "list"], [1400, "list"], [630, "board"]]) {
          const at = `${surface} ${view} ${width}px ${variant}`;
          const page = await browser.newPage({ viewport: { width, height: 900 } });
          page.setDefaultTimeout(8_000);
          const errors = [];
          page.on("pageerror", (error) => errors.push(error.message));
          await page.route("**/*", async (route) => {
            const url = new URL(route.request().url());
            if (url.origin !== ORIGIN) return route.abort();
            try {
              const body = await readFile(join(out, decodeURIComponent(url.pathname)));
              return route.fulfill({ status: 200, body, contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream" });
            } catch {
              return route.fulfill({ status: 404, body: "" });
            }
          });
          await page.goto(`${ORIGIN}/index.html?surface=${surface}&view=${view}&description=${variant}`);
          let opened = true;
          try {
            await page.getByRole("button", { name: OPEN }).first().click({ modifiers: ["Control"] });
            await page.locator(".lens-task-open .lens-task-text p").first().waitFor({ state: "visible" });
          } catch {
            opened = false;
          }
          check(`${at}: the task opens ${errors.join(" | ")}`, () => assert.ok(opened));
          if (!opened) {
            await page.close();
            continue;
          }
          await page.waitForTimeout(400);
          const seen = await page.evaluate(measure);
          check(`${at}: nothing extends past the open card ${JSON.stringify(seen.past)}`, () => assert.deepEqual(seen.past, []));
          check(`${at}: the card is inside the panel`, () => assert.ok(seen.cardInPanel));
          check(`${at}: the page does not scroll sideways`, () => assert.equal(seen.sideways, false));
          check(`${at}: a full line holds about 70 characters or fewer (${seen.lineChars})`, () => assert.ok(seen.lineChars <= 74));
          if (width === 1400 && variant === "wall") check(`${at}: a wide card sets about 70 characters to a line (${seen.lineChars})`, () => assert.ok(seen.lineChars >= 64));
          if (variant === "fourpart") {
            check(`${at}: the labels are bold ${JSON.stringify(seen.labels)}`, () => assert.deepEqual(seen.labels, ["Now:", "Left:", "What it is:", "Evidence:"]));
            check(`${at}: the lists are real lists (${seen.listItems})`, () => assert.equal(seen.listItems, 5));
            check(`${at}: the ticket and the path in list items are links (${seen.listLinks})`, () => assert.equal(seen.listLinks, 2));
            check(`${at}: the ticket in a code span links, still code ${JSON.stringify(seen.codeLinks)}`, () =>
              assert.deepEqual(seen.codeLinks, [{ text: "T-156", mono: true, chip: true }]));
            check(`${at}: an id in code stays plain code ${JSON.stringify(seen.plainCode)}`, () => assert.ok(seen.plainCode.includes("c8b81b14")));
            check(`${at}: no Markdown marks are shown`, () => assert.equal(seen.marks, false));
          }
          if (shot) {
            const tall = await page.evaluate(() => document.documentElement.scrollHeight);
            await page.setViewportSize({ width, height: Math.max(900, tall) });
            await page.waitForTimeout(120);
            await page.screenshot({ path: `${shot}/${surface}-${view}-${width}-${variant}.png` });
          }
          await page.close();
        }
      }
    }

    // A done ticket's closed discussions (the discussion lifecycle), as the
    // right rail's task tab shows them: the Closed mark, the disabled
    // new-discussion control with its hover reason and the closed-thread row
    // wrap or shrink inside the card, never past it or the rail.
    for (const width of [320, 360, 630, 1400]) {
      const at = `closed discussion companion ${width}px`;
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(8_000);
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== ORIGIN) return route.abort();
        try {
          const body = await readFile(join(out, decodeURIComponent(url.pathname)));
          return route.fulfill({ status: 200, body, contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream" });
        } catch {
          return route.fulfill({ status: 404, body: "" });
        }
      });
      await page.goto(`${ORIGIN}/index.html?surface=companion&view=list&closed=1`);
      try {
        await page.locator(".lens-comments-card-thread[data-state=closed]").first().waitFor({ state: "visible" });
        const seen = await page.evaluate(() => {
          const card = document.querySelector(".lens-task-open");
          const rail = card.closest("aside").getBoundingClientRect();
          const box = card.getBoundingClientRect();
          const name = (node) => `${node.tagName.toLowerCase()}.${String(node.className.baseVal ?? node.className).split(" ")[0]}`;
          const past = [];
          for (const node of card.querySelectorAll("*")) {
            const rect = node.getBoundingClientRect();
            if (!rect.width || !rect.height || getComputedStyle(node).position === "absolute") continue;
            if (rect.right > box.right + 0.5 || rect.left < box.left - 0.5) past.push(`${name(node)} ${Math.round(rect.left)}-${Math.round(rect.right)} of ${Math.round(box.left)}-${Math.round(box.right)}`);
          }
          const blocked = card.querySelector(".lens-comments-card-head .lens-comments-blocked");
          const others = card.querySelector(".lens-comments-card-others");
          return {
            past: past.slice(0, 5),
            inRail: box.right <= rail.right + 0.5 && box.left >= rail.left - 0.5,
            sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
            reason: blocked?.getAttribute("title") ?? null,
            disabled: blocked?.querySelector("button")?.disabled ?? null,
            replyFields: card.querySelectorAll(".lens-comments-card-thread textarea").length,
            otherRow: others?.textContent.replace(/\s+/g, " ").trim() ?? null,
          };
        });
        check(`${at}: nothing extends past the open card ${JSON.stringify(seen.past)}`, () => assert.deepEqual(seen.past, []));
        check(`${at}: the card stays inside the rail`, () => assert.equal(seen.inRail, true));
        check(`${at}: the page does not scroll sideways`, () => assert.equal(seen.sideways, false));
        check(`${at}: a new discussion is refused with its reason (${seen.reason})`, () => {
          assert.equal(seen.disabled, true);
          assert.match(seen.reason ?? "", /is done: reopen it to start a discussion$/);
        });
        check(`${at}: a closed discussion has no reply field`, () => assert.equal(seen.replyFields, 0));
        check(`${at}: the other discussion's row says closed (${seen.otherRow})`, () => assert.match(seen.otherRow ?? "", /closed/));
        if (shot) await page.screenshot({ path: `${shot}/closed-companion-${width}.png`, fullPage: true });
      } catch (error) {
        check(`${at}: renders`, () => { throw error; });
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
} finally {
  await rm(out, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`FAIL ${fileURLToPath(import.meta.url)}: ${failures.length} of ${cases} cases`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`PASS ${fileURLToPath(import.meta.url)}: ${cases} Chromium open-task cases`);
}
