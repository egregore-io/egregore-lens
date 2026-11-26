// Isolated Chromium geometry, row grouping, rail routing and performance checks
// for the project tab and Overview list over 270 seeded tickets.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/action-board-list");
const out = await mkdtemp(join(tmpdir(), "lens-action-board-list-"));
const ORIGIN = "http://fixture.invalid";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".json": "application/json" };
const shots = process.env.LIST_SHOTS ?? null;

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

/** In the page: each column's x across every drawn row (null where a column is hidden at this width). */
function measure() {
  const COLUMNS = ["lens-abl-st", "lens-abl-ref", "lens-abl-title", "lens-abl-state", "lens-abl-type", "lens-abl-prio", "lens-abl-own"];
  const rows = [...document.querySelectorAll(".lens-abl-row")].filter((row) => row.getBoundingClientRect().height > 0);
  const xs = {};
  for (const name of [...COLUMNS, "lens-abl-age"]) xs[name] = new Set();
  for (const row of rows) {
    for (const name of COLUMNS) {
      const cell = row.querySelector(`:scope > .${name}`);
      if (!cell || getComputedStyle(cell).display === "none") continue;
      xs[name].add(Math.round(cell.getBoundingClientRect().left * 2) / 2);
    }
    const age = row.querySelector(":scope > .lens-abl-age");
    if (age && getComputedStyle(age).display !== "none") xs["lens-abl-age"].add(Math.round(age.getBoundingClientRect().right * 2) / 2);
  }
  const past = [];
  for (const row of rows) {
    const edge = row.getBoundingClientRect().right;
    for (const node of row.querySelectorAll("*")) {
      const rect = node.getBoundingClientRect();
      if (rect.width && rect.height && rect.right > edge + 0.5 && getComputedStyle(node).position !== "absolute") {
        past.push(`${node.className || node.tagName} ${Math.round(rect.right)} > ${Math.round(edge)}`);
      }
    }
  }
  const groups = [...document.querySelectorAll(".lens-abl-group")].map((group) => [
    group.querySelector(".lens-abl-gn").textContent, Number(group.querySelector(".lens-abl-gc").textContent),
  ]);
  const you = [...document.querySelectorAll('.lens-abl-row[data-you] .lens-abl-ref')].map((node) => node.textContent);
  const heights = rows.map((row) => Math.round(row.getBoundingClientRect().height));
  return {
    columns: Object.fromEntries(Object.entries(xs).map(([name, set]) => [name, [...set]])),
    rows: rows.length,
    past: past.slice(0, 5),
    sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
    groups,
    you,
    heights: [...new Set(heights)].sort((a, b) => a - b),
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
        // The rail door is recorded (no workbench layout here); everything else is real.
        { find: "@/plugin/taskDiscussionSideOpen", replacement: join(fixture, "railDoorStub.ts") },
        { find: "@/stores/extensions/extensionStore", replacement: join(fixture, "surfaceDoorStub.ts") },
        { find: "@", replacement: join(root, "src") },
      ],
    },
    define: { __LENS_VERSION__: JSON.stringify("fixture") },
    build: { outDir: out, emptyOutDir: true, minify: false, reportCompressedSize: false, chunkSizeWarningLimit: 1e9 },
  });

  const browser = await chromium.launch({ headless: true, timeout: 20_000 });
  const open = async (width, surface) => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(10_000);
    page.on("pageerror", error => { console.error(error); failures.push(`${surface} ${width}: page error ${error.message}`); });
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
    await page.goto(`${ORIGIN}/index.html?surface=${surface}`);
    await page.locator(".lens-abl-row").first().waitFor();
    await page.waitForTimeout(150);
    return page;
  };

  try {
    // The 890px workbench must keep both narrow projections legible.
    {
      const page = await open(890, "tab&rail=1");
      await page.getByRole("button", { name: "Board", exact: true }).click();
      const lane = page.getByRole("region", { name: "Status columns" });
      await lane.locator(".lens-abc").first().waitFor();
      const board = await lane.evaluate(node => {
        const columns = [...node.querySelectorAll('.lens-board-column[data-collapsed="false"]')];
        return {
          widths: columns.map(col => col.getBoundingClientRect().width),
          headers: columns.map(col => col.querySelector(".lens-board-kanban-col-header").getBoundingClientRect().height),
          firstCards: columns.map(col => col.querySelector(".lens-abc")?.getBoundingClientRect().top).filter(Number.isFinite),
          scrolls: node.scrollWidth > node.clientWidth,
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
        };
      });
      check(`890: open kanban columns are at least 232px and scroll in their viewport ${JSON.stringify(board)}`, () => {
        assert.ok(board.widths.every(width => width >= 232) && board.scrolls && !board.pageOverflow);
      });
      check(`890: 36px kanban headers align first cards ${JSON.stringify(board)}`, () => {
        assert.ok(board.headers.every(height => height === 36));
        assert.equal(new Set(board.firstCards).size, 1);
      });
      console.log("890px kanban:", JSON.stringify(board));
      if (shots) await page.screenshot({ path: join(shots, "t284-kanban-890.png") });

      await page.getByRole("button", { name: "List", exact: true }).click();
      const ticket = page.locator('.lens-abl-row[data-ticket="t4"]');
      const mark = ticket.locator(".lens-abl-block");
      await ticket.hover();
      const hoveredVisible = await mark.isVisible();
      check("hovered status-group row keeps its blocked mark", () => assert.ok(hoveredVisible));
      const hint = await mark.getAttribute("title");
      check("blocked mark names its unfinished blocker", () => assert.match(hint ?? "", /T-2\b/));
      await page.mouse.move(0, 0);
      await ticket.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await ticket.focus();
      const focusedVisible = await mark.isVisible();
      check("focused status-group row keeps its blocked mark", () => assert.ok(focusedVisible));
      if (shots) await page.screenshot({ path: join(shots, "t284-blocker-focus-890.png") });
      await ticket.click();
      await page.locator('[data-region="right"]').waitFor();
      // The reviewer's 350px workbench rail leaves a 540px board.
      await page.locator('[data-region="right"]').evaluate(node => { node.parentElement.style.gridTemplateColumns = "minmax(0, 1fr) 350px"; });
      await page.mouse.move(0, 0);
      await page.locator(".lens-board-project-view-toolbar").scrollIntoViewIfNeeded();
      const labels = await page.locator(".lens-abl-smc .lens-abl-w:visible").allTextContents();
      check("540: all four quick-filter labels stay visible next to the open rail", () =>
        assert.deepEqual(labels, ["need you", "in review", "blocked", "stale"]));
      console.log("540px labels:", labels.join(", "), "— blocker:", hint, "visible on hover/focus:", hoveredVisible, focusedVisible);
      if (shots) await page.screenshot({ path: join(shots, "t284-rail-890.png"), animations: "disabled" });
      await page.close();
    }
    for (const width of [1400, 1080, 890, 760, 630, 480, 360]) {
      const page = await open(width, "tab");
      const expected = await page.evaluate(() => window.__expected);
      // The header fits (hand check 2026-11-25 at 890 and 630): title whole, search (a field, or its
      // icon when narrow), Group switch (gone below 480), List/Board and New, none cut or outside.
      const header = await page.evaluate(() => {
        const bar = document.querySelector(".lens-board-project-view-toolbar");
        const edge = bar.getBoundingClientRect();
        const part = (selector) => {
          const node = bar.querySelector(selector);
          if (!node || getComputedStyle(node).display === "none") return null;
          const box = node.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + Math.min(box.width, 24) / 2 + 1, box.top + box.height / 2);
          return {
            inside: box.left >= edge.left - 0.5 && box.right <= edge.right + 0.5 && box.width > 0,
            reachable: Boolean(hit && node.contains(hit)),
            width: Math.round(box.width),
            cut: node.scrollWidth > node.clientWidth + 1,
          };
        };
        return {
          title: part(".lens-board-header-title"),
          search: part(".lens-board-search-wrap"),
          group: part(".lens-board-group-select"),
          views: part(".lens-board-view-toggle-group"),
          newButton: part(".lens-board-new-btn"),
          overflowing: bar.scrollWidth > bar.clientWidth + 1,
        };
      });
      check(`${width}: the header fits: title whole, search, grouping, List/Board, New ${JSON.stringify(header)}`, () => {
        assert.ok(header.title?.inside && !header.title.cut && header.title.reachable, "title");
        assert.ok(header.search?.inside && header.search.reachable && (header.search.width >= 160 || header.search.width <= 40), "search: a field or its icon");
        assert.ok(header.group?.inside && header.group.reachable && !header.group.cut, "group switch");
        assert.ok(header.views?.inside && header.views.reachable && !header.views.cut, "List/Board");
        assert.ok(header.newButton?.inside && header.newButton.reachable && !header.newButton.cut, "New");
        assert.equal(header.overflowing, false);
      });
      // Unfold terminal columns to measure the full list.
      for (let left = 10; left > 0 && await page.getByRole("button", { name: /^Unfold / }).count(); left -= 1) {
        await page.getByRole("button", { name: /^Unfold / }).first().click();
      }
      const m = await page.evaluate(measure);
      check(`${width}: every column at one x`, () => {
        for (const [name, xs] of Object.entries(m.columns)) {
          if (xs.length > 1) assert.fail(`${name} at ${xs.join(", ")}`);
        }
      });
      check(`${width}: nothing sideways`, () => {
        assert.equal(m.sideways, false, "the page scrolls sideways");
        assert.deepEqual(m.past, []);
      });
      check(`${width}: groups by status, with counts`, () => assert.deepEqual(new Map(m.groups), new Map(expected.groups)));
      check(`${width}: Needs you holds the person's open tickets`, () => assert.deepEqual([...m.you].sort(), [...expected.needsYou].sort()));
      const childRows = page.locator(".lens-abl-row").filter({ has: page.getByRole("button", { name: `Open parent ${expected.story12}` }) });
      const statuses = await childRows.evaluateAll(rows => rows.map(row => row.closest("[data-group]").dataset.group));
      check(`${width}: 12 children occupy their own status groups`, () => {
        assert.equal(statuses.length, 12);
        assert.deepEqual(new Set(statuses), new Set(["backlog", "todo", "in_progress", "in_review", "done", "cancelled"]));
      });
      check(`${width}: all ${expected.total} tickets have a single 40px row`, () => {
        assert.equal(m.rows, expected.total);
        assert.deepEqual(m.heights, [40]);
      });
      const widthUsed = await page.evaluate(() => {
        const board = document.querySelector(".lens-board-project-view").getBoundingClientRect();
        const row = document.querySelector(".lens-abl-row").getBoundingClientRect();
        return row.width / board.width;
      });
      check(`${width}: rows fill the board`, () => assert.ok(widthUsed >= 0.98));
      const staleRow = page.getByRole("button", { name: new RegExp(`^Open ${expected.stale} `) });
      const staleAge = staleRow.locator(".lens-abl-age");
      const [ageText, ageStale] = [await staleAge.textContent(), await staleAge.getAttribute("data-stale")];
      check(`${width}: time in status, amber when stale`, () => {
        assert.equal(ageText, expected.staleAge);
        assert.equal(ageStale, "true");
      });
      // A click: the rail door, the outline, nothing in place.
      const row = page.locator('.lens-abl-group[data-kind="status"] .lens-abl-row[data-level="0"]').first();
      const ref = await row.locator(".lens-abl-ref").textContent();
      await row.click({ position: { x: Math.min(200, width / 2), y: 10 } });
      const after = await page.evaluate(() => ({
        rail: window.__rail ?? [],
        selected: [...document.querySelectorAll('.lens-abl-row[data-selected="true"]')].map((node) => node.querySelector(".lens-abl-ref").textContent),
        inPlace: document.querySelectorAll(".lens-abl .lens-board-detail-aside, .lens-project-action-detail").length,
      }));
      check(`${width}: a click opens the rail, outlined, not in place`, () => {
        assert.deepEqual(after.rail.at(-1), { ref, replacing: null });
        assert.deepEqual(after.selected, [ref]);
        assert.equal(after.inPlace, 0);
      });
      if (width === 630) {
        // The collapsed search opens its field over the header, and keeps it while it holds text.
        await page.locator(".lens-board-search-input").click();
        await page.keyboard.type("zzz-nothing");
        await page.getByRole("combobox", { name: "Group by" }).focus();
        const search = await page.evaluate(() => {
          const bar = document.querySelector(".lens-board-project-view-toolbar").getBoundingClientRect();
          const box = document.querySelector(".lens-board-search-input").getBoundingClientRect();
          return { width: Math.round(box.width), inside: box.left >= bar.left - 0.5 && box.right <= bar.right + 0.5 };
        });
        check(`630: the search icon opens its field over the header, kept while it holds text ${JSON.stringify(search)}`, () => {
          assert.ok(search.width >= 180 && search.inside);
        });
        await page.locator(".lens-board-search-input").fill("");
        const [opened] = await Promise.all([
          page.evaluate(() => new Promise(resolve => window.addEventListener("fixture-surface", event => resolve(event.detail), { once: true }))),
          page.getByRole("button", { name: "New ticket", exact: true }).click(),
        ]);
        check("630: New opens the extension's ticket form", () => assert.deepEqual(opened, {
          extensionId: "lens.action-board", surfaceId: "action-board-new",
        }));
      }
      if (shots) await page.screenshot({ path: join(shots, `chromium-tab-${width}.png`), fullPage: false });

      if (width === 1400) {
        await page.getByRole("combobox", { name: "Group by" }).selectOption("priority");
        const row = page.locator('.lens-abl[data-grouping="priority"] .lens-abl-row')
          .filter({ has: page.getByRole("button", { name: /^Mark .+ done$/ }) }).first();
        await row.locator(".lens-abl-tt").click();
        const mark = row.getByRole("button", { name: /^Mark .+ done$/ });
        await mark.focus();
        const indicator = node => {
          const style = getComputedStyle(node);
          return [style.outlineStyle, style.outlineWidth, style.outlineColor, style.boxShadow].join(" ");
        };
        const selected = await row.evaluate(indicator);
        await page.keyboard.press("Shift+Tab");
        const keyboardFocus = await row.evaluate(node =>
          node.dataset.selected === "true" && node === document.activeElement && node.matches(":focus-visible"));
        const focused = await row.evaluate(indicator);
        check("Shift+Tab from Mark done visibly focuses the selected priority row", () => {
          assert.ok(keyboardFocus);
          assert.notEqual(focused, selected, `same indicator in both states: ${focused}`);
        });

        // 300 tickets with every group open.
        await page.goto(`${ORIGIN}/index.html?surface=tab&count=300`);
        await page.locator(".lens-abl-row").first().waitFor();
        for (let left = 10; left > 0 && await page.getByRole("button", { name: /^Unfold / }).count(); left -= 1) {
          await page.getByRole("button", { name: /^Unfold / }).first().click();
        }
        const regroup = await page.getByRole("combobox", { name: "Group by" }).evaluate(async select => {
          const times = [];
          for (const name of ["assignee", "priority", "status"]) {
            const start = performance.now();
            select.value = name;
            select.dispatchEvent(new Event("change", { bubbles: true }));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            if (document.querySelector(".lens-abl[data-grouping]").dataset.grouping !== name) throw new Error(`Group change failed: ${name}`);
            times.push(Math.round(performance.now() - start));
          }
          return times;
        });
        const rowsShown = await page.evaluate(() => document.querySelectorAll(".lens-abl-row").length);
        const frames = await page.evaluate(async () => {
          const scroller = (() => {
            for (let node = document.querySelector(".lens-abl"); node; node = node.parentElement) {
              if (node.scrollHeight > node.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node;
            }
            return document.scrollingElement;
          })();
          const deltas = [];
          let last = performance.now();
          let running = true;
          const tick = (time) => {
            deltas.push(time - last);
            last = time;
            if (running) requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
          for (let step = 0; step < 60; step += 1) {
            scroller.scrollTop += 120;
            await new Promise((resolve) => requestAnimationFrame(resolve));
          }
          running = false;
          deltas.shift();
          deltas.sort((a, b) => a - b);
          return { frames: deltas.length, median: Math.round(deltas[Math.floor(deltas.length / 2)]), p95: Math.round(deltas[Math.floor(deltas.length * 0.95)]), max: Math.round(deltas.at(-1)) };
        });
        console.log(`perf: ${rowsShown} rows; regroup (assignee, priority, status) ${regroup.join(", ")} ms to the next painted frame; scroll ${frames.frames} frames, median ${frames.median} ms, p95 ${frames.p95} ms, max ${frames.max} ms`);
        check("1400: regrouping is instant (under 100 ms to paint)", () => assert.ok(Math.max(...regroup) < 100, regroup.join(", ")));
        check("1400: scrolling about 300 rows stays smooth (p95 frame under 34 ms)", () => assert.ok(frames.p95 < 34, JSON.stringify(frames)));
      }
      await page.close();
    }

    // The Board card's owner (hand check 2026-11-25: "p.", "no o..."): the whole name, or the
    // avatar alone when there is no room for it; never a cut name.
    for (const width of [1400, 1180, 1100, 1040, 980, 940, 890, 630]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== ORIGIN) return route.abort();
        try {
          return route.fulfill({ status: 200, body: await readFile(join(out, decodeURIComponent(url.pathname))), contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream" });
        } catch {
          return route.fulfill({ status: 404, body: "" });
        }
      });
      await page.goto(`${ORIGIN}/index.html?surface=tab&view=board`);
      await page.locator(".lens-abc").first().waitFor();
      await page.waitForTimeout(200);
      // Every card width from narrow to roomy, whatever this window's columns give.
      const cardWidth = { 1400: 0, 1180: 180, 1100: 196, 1040: 204, 980: 212, 940: 224, 890: 240, 630: 280 }[width];
      if (cardWidth) await page.addStyleTag({ content: `.lens-abc-wrap { inline-size: ${cardWidth}px !important; max-inline-size: ${cardWidth}px !important; }` });
      await page.waitForTimeout(100);
      const bounds = await page.locator(".lens-abc-foot:visible").evaluateAll(feet => feet.map(foot => {
        const owner = foot.querySelector(".lens-abl-av").getBoundingClientRect();
        const box = foot.getBoundingClientRect();
        return owner.width > 0 && owner.right <= box.right + 1 && foot.scrollWidth <= foot.clientWidth + 1;
      }));
      check(`board ${width}: every footer and avatar fits`, () => assert.ok(bounds.length && bounds.every(Boolean)));
      await page.close();
    }

    if (shots) {
      // The Board card face, for the eye (the hand check compares it with mock-up screen 10).
      for (const width of [890, 1400]) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        await page.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== ORIGIN) return route.abort();
          try {
            return route.fulfill({ status: 200, body: await readFile(join(out, decodeURIComponent(url.pathname))), contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream" });
          } catch {
            return route.fulfill({ status: 404, body: "" });
          }
        });
        await page.goto(`${ORIGIN}/index.html?surface=tab&view=board`);
        await page.locator(".lens-abc").first().waitFor();
        await page.locator(".lens-abc").nth(1).click({ position: { x: 20, y: 40 } });
        await page.waitForTimeout(150);
        await page.screenshot({ path: join(shots, `chromium-board-${width}.png`) });
        // Ctrl+click: the pop-up over the board (v4 screen 18).
        await page.locator(".lens-abc").nth(1).click({ position: { x: 20, y: 40 }, modifiers: ["Control"] });
        await page.locator(".lens-ticket-popup").waitFor();
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(shots, `chromium-popup-${width}.png`) });
        await page.close();
      }
    }

    // The Overview's Actionables (Owner 2026-11-25): at the top of the widget, every kind, longest
    // waiting first, each row one line inside the block with its mark, who, how long and action.
    for (const width of [360, 630, 1400]) {
      for (const empty of [false, true]) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        await page.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== ORIGIN) return route.abort();
          try {
            return route.fulfill({ status: 200, body: await readFile(join(out, decodeURIComponent(url.pathname))), contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream" });
          } catch {
            return route.fulfill({ status: 404, body: "" });
          }
        });
        await page.goto(`${ORIGIN}/index.html?surface=widget${empty ? "&empty=1" : ""}`);
        await page.locator(".lens-actionables").waitFor();
        await page.waitForTimeout(150);
        const seen = await page.evaluate(() => {
          const block = document.querySelector(".lens-actionables");
          const body = block.closest(".lens-project-integration-body");
          const edge = block.getBoundingClientRect();
          const rows = [...block.querySelectorAll(".lens-actionables-row")];
          const past = [];
          for (const node of block.querySelectorAll("*")) {
            const rect = node.getBoundingClientRect();
            if (rect.width && rect.height && (rect.right > edge.right + 0.5 || rect.left < edge.left - 0.5)) past.push(String(node.className));
          }
          return {
            first: body.firstElementChild === block,
            kinds: rows.map((row) => row.getAttribute("data-kind")),
            heights: [...new Set(rows.map((row) => Math.round(row.getBoundingClientRect().height)))],
            actionsWhole: rows.every((row) => { const chip = row.querySelector(".lens-actionables-action").getBoundingClientRect(); return chip.width > 0 && chip.right <= row.getBoundingClientRect().right + 0.5; }),
            marks: rows.every((row) => row.querySelector(".lens-actionables-kind").getBoundingClientRect().width > 0),
            count: block.querySelector(".lens-actionables-count").textContent,
            empty: block.querySelector(".lens-actionables-empty")?.textContent ?? null,
            past: past.slice(0, 4),
            sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
          };
        });
        const at = `actionables ${width}${empty ? " empty" : ""}`;
        check(`${at}: at the very top of the widget, inside it, nothing sideways ${JSON.stringify(seen.past)}`, () => {
          assert.equal(seen.first, true);
          assert.deepEqual(seen.past, []);
          assert.equal(seen.sideways, false);
        });
        if (empty) {
          check(`${at}: one quiet line ${JSON.stringify(seen)}`, () => {
            assert.equal(seen.empty, "Nothing waiting on you");
            assert.equal(seen.count, "0");
          });
        } else {
          check(`${at}: every kind, longest waiting first, one line each ${JSON.stringify({ kinds: seen.kinds, heights: seen.heights, count: seen.count })}`, () => {
            assert.equal(seen.kinds[0], "decision");
            assert.ok(seen.kinds.includes("ticket") && seen.kinds.includes("discussion"));
            assert.equal(seen.count, String(seen.kinds.length));
            assert.ok(seen.heights.every((height) => height <= 36), seen.heights.join(","));
            assert.ok(seen.actionsWhole && seen.marks);
          });
        }
        if (shots && !empty) await page.screenshot({ path: join(shots, `chromium-actionables-${width}.png`) });
        await page.close();
      }
    }

    for (const width of [360, 630]) {
      const page = await open(width, "widget");
      await page.waitForTimeout(100);
      const state = await page.evaluate(() => ({
        switches: [...document.querySelectorAll("button")].filter((node) => /^(List|Board|Calendar)( view)?$/.test(node.getAttribute("aria-label") ?? node.textContent.trim())).length,
        sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
      }));
      // The header's link to the tab: a visible "Open board" (hand check 2026-11-25: an icon only at 360).
      const link = await page.evaluate(() => {
        const button = document.querySelector(".lens-project-integration-goto");
        const head = button?.closest("header")?.getBoundingClientRect();
        const box = button?.getBoundingClientRect();
        const words = [...(button?.querySelectorAll("span") ?? [])].filter((span) => getComputedStyle(span).display !== "none" && span.getBoundingClientRect().width > 0).map((span) => span.textContent);
        return { words, inside: Boolean(box && head && box.right <= head.right + 0.5 && box.left >= head.left - 0.5), title: button?.getAttribute("title") };
      });
      check(`widget ${width}: the link reads Open board ${JSON.stringify(link)}`, () => {
        assert.deepEqual(link.words, ["Open board"]);
        assert.ok(link.inside);
      });
      check(`widget ${width}: a list, no view switch, nothing sideways`, () => {
        assert.equal(state.switches, 0);
        assert.equal(state.sideways, false);
      });
      const m = await page.evaluate(measure);
      check(`widget ${width}: every column at one x`, () => {
        for (const [name, xs] of Object.entries(m.columns)) if (xs.length > 1) assert.fail(`${name} at ${xs.join(", ")}`);
      });
      const row = page.locator(".lens-abl-row").first();
      const ref = await row.locator(".lens-abl-ref").textContent();
      await row.click({ position: { x: Math.min(160, width / 2), y: 10 } });
      const rail = await page.evaluate(() => window.__rail ?? []);
      check(`widget ${width}: a click opens the rail`, () => assert.equal(rail.at(-1)?.ref, ref));
      if (shots) await page.screenshot({ path: join(shots, `chromium-widget-${width}.png`) });
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await rm(out, { recursive: true, force: true });
}

console.log(`${cases - failures.length}/${cases} checks passed`);
if (failures.length) {
  for (const failure of failures) console.log(`FAIL ${failure}`);
  process.exit(1);
}
