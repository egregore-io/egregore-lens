// Chromium layout check for a task expanded in the project dashboard's Action
// Board widget (the Overview panel): the real
// ActionBoardProjectIntegrationView in the Overview's widget frame, bundled
// with the app's shipped CSS (fixtures/dashboard-card-expand). No
// application, backend or network: the bundle is served from memory.
//
// At about 360 px (the List view a narrow widget gets) and 900 px (List and
// Board), with the task's group shown in full ("+2 more") and the task open:
// - no box around the open task scrolls on its own: nothing between the task
//   and the dashboard has a vertical scrollbar, and nothing inside the task
//   but a text field does;
// - the open task's title is whole (wrapped, not cut);
// - its description, the Discuss field and the Send row are fully inside
//   every box that could clip them;
// - in a row, the status and Edit sit right under the title (one compact
//   line) and the description is set at the row's own text size;
// - the page never scrolls sideways.
//
// Run: timeout 300s node tests/browser/dashboard-card-expand.mjs
// LENS_SHOT=/path/prefix also writes <prefix>.png (360 px), <prefix>-900-list.png
// and <prefix>-900-board.png.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/dashboard-card-expand");
const out = await mkdtemp(join(tmpdir(), "lens-dashboard-card-expand-"));
const ORIGIN = "http://fixture.invalid";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".json": "application/json" };
const TITLE = "Permission requests answered by list position, not by what kind of answer each one is";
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

// Everything measured in the page, in one pass over the open task.
function measure() {
  const region = document.querySelector(".lens-project-action-detail");
  if (!region) return { missing: "the open task" };
  const item = region.parentElement;
  const dashboard = document.querySelector(".lens-projects-dashboard");
  const scrolls = (node) => {
    const { overflowY } = getComputedStyle(node);
    return /^(auto|scroll|overlay)$/.test(overflowY) && node.scrollHeight > node.clientHeight + 1;
  };
  const name = (node) => `${node.tagName.toLowerCase()}.${String(node.className).split(" ")[0]}`;
  // A scroll box around the task, short of the dashboard page itself.
  const around = [];
  for (let parent = region.parentElement; parent && parent !== dashboard; parent = parent.parentElement) {
    if (scrolls(parent)) around.push(name(parent));
  }
  // A scroll box inside the task (a text field scrolls its own text).
  const inside = [...item.querySelectorAll("*")].filter((node) => node.tagName !== "TEXTAREA" && scrolls(node)).map(name);

  // Fully inside every clipping or scrolling box around it (the window's
  // height aside: the dashboard page scrolls).
  const within = (node) => {
    if (!node) return { ok: false, why: "missing" };
    const box = node.getBoundingClientRect();
    let ok = box.width > 0 && box.height > 0 && box.left >= -0.5 && box.right <= window.innerWidth + 0.5;
    let by = null;
    for (let parent = node.parentElement; parent && parent !== dashboard; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (!/(auto|scroll|hidden|clip)/.test(style.overflowX + style.overflowY)) continue;
      const clip = parent.getBoundingClientRect();
      if (box.left < clip.left - 0.5 || box.right > clip.right + 0.5 || box.top < clip.top - 0.5 || box.bottom > clip.bottom + 0.5) {
        ok = false;
        by = name(parent);
      }
    }
    return { ok, by, box: [box.left, box.top, box.right, box.bottom].map(Math.round) };
  };

  const title = document.getElementById(region.getAttribute("aria-labelledby") ?? "");
  const titleStyle = title ? getComputedStyle(title) : null;
  const row = item.querySelector(":scope > .lens-project-action-row");
  const edit = region.querySelector("button[aria-label='Edit']");
  const status = region.querySelector(".lens-task-meta .lens-board-status-chip");
  // In a Board card long text is cut after six lines on purpose: the cut box is what must be whole.
  const description = region.querySelector(".lens-task-cut") ?? region.querySelector(".lens-board-detail-description");
  // The task card's reply row (field, recipient, Send), else a composer's Send row.
  const sendRow = region.querySelector(".lens-comments-reply-row, .lens-comments-composer-row");
  return {
    around,
    inside,
    title: title && {
      text: title.textContent,
      cut: title.scrollWidth > title.clientWidth + 1 || title.scrollHeight > title.clientHeight + 1,
      ellipsis: titleStyle.textOverflow === "ellipsis" && titleStyle.whiteSpace === "nowrap",
      lines: Math.round(title.getBoundingClientRect().height / parseFloat(titleStyle.lineHeight || "0") || 0),
    },
    description: within(description),
    field: within(region.querySelector("textarea")),
    sendRow: within(sendRow),
    send: within(sendRow?.querySelector(".lens-comments-send") ?? sendRow?.querySelector("button") ?? null),
    row: row && {
      // From the title row's bottom edge to the description's first line.
      strip: description ? Math.round(description.getBoundingClientRect().top - row.getBoundingClientRect().bottom) : null,
      edit: within(edit),
      status: within(status),
      rowFont: getComputedStyle(row).fontSize,
      descriptionFont: description ? getComputedStyle(description).fontSize : null,
    },
    sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
    // The dashboard page itself never scrolls sideways, and nothing in the widget column reaches past it.
    dashboardSideways: dashboard.scrollWidth > dashboard.clientWidth + 1,
    column: (() => {
      const column = document.querySelector(".lens-project-integration-bento");
      const edge = column.getBoundingClientRect();
      return [...column.querySelectorAll("*")].filter((node) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && !/^(absolute|fixed)$/.test(getComputedStyle(node).position) && rect.right > edge.right + 0.5;
      }).slice(0, 6).map((node) => `${name(node)} ${Math.round(node.getBoundingClientRect().right - edge.left)}px of ${Math.round(edge.width)}`);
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
    resolve: { alias: { "@": join(root, "src") } },
    define: { __LENS_VERSION__: JSON.stringify("fixture") },
    build: { outDir: out, emptyOutDir: true, minify: false, reportCompressedSize: false, chunkSizeWarningLimit: 1e9 },
  });

  const browser = await chromium.launch({ headless: true, timeout: 20_000 });
  try {
    for (const [width, view, suffix] of [[320, "list", "-320"], [360, "list", ""], [900, "list", "-900-list"], [900, "board", "-900-board"]]) {
      const at = `${width}px ${view}`;
      const page = await browser.newPage({ viewport: { width, height: 760 } });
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
      await page.goto(`${ORIGIN}/index.html${view === "list" ? "?view=list" : ""}`);
      const toggle = page.getByRole("button", { name: `Open ${TITLE}`, exact: true });
      await toggle.waitFor({ state: "attached" });
      const isList = await page.locator(".lens-project-action-list").count();
      check(`${at}: the panel shows its ${view} view`, () => assert.equal(Boolean(isList), view === "list"));

      // The whole group, as after "+2 more", then the task opened by a real click.
      await page.getByRole("button", { name: "+2 more · In Review", exact: true }).click();
      await toggle.click();
      let opened = true;
      try {
        await page.locator(".lens-project-action-detail textarea").waitFor({ state: "visible" });
      } catch {
        opened = false;
      }
      check(`${at}: the open task shows its Discuss field`, () => assert.ok(opened));
      await page.waitForTimeout(450);
      if (shot) {
        // The whole widget in the picture: a window as tall as the dashboard page.
        const tall = await page.evaluate(() => document.querySelector(".lens-projects-dashboard").scrollHeight);
        await page.setViewportSize({ width, height: Math.max(760, tall) });
        await page.waitForTimeout(150);
        await page.screenshot({ path: `${shot}${suffix}.png` });
        await page.setViewportSize({ width, height: 760 });
        await page.waitForTimeout(150);
      }
      if (!opened) {
        await page.close();
        continue;
      }

      const seen = await page.evaluate(measure);
      check(`${at}: no box around the open task scrolls on its own ${JSON.stringify(seen.around)}`, () => assert.deepEqual(seen.around, []));
      check(`${at}: nothing inside the open task scrolls on its own ${JSON.stringify(seen.inside)}`, () => assert.deepEqual(seen.inside, []));
      check(`${at}: the open task's title is whole ${JSON.stringify(seen.title)}`, () => {
        assert.equal(seen.title.text, TITLE);
        assert.equal(seen.title.cut, false);
        assert.equal(seen.title.ellipsis, false);
      });
      for (const [what, key] of [["its description", "description"], ["the Discuss field", "field"], ["the Send row", "sendRow"], ["the Send button", "send"]]) {
        check(`${at}: ${what} is fully visible ${JSON.stringify(seen[key])}`, () => assert.ok(seen[key].ok));
      }
      if (view === "list") {
        check(`${at}: the status and Edit are fully visible ${JSON.stringify([seen.row.status, seen.row.edit])}`, () => {
          assert.ok(seen.row.status.ok);
          assert.ok(seen.row.edit.ok);
        });
        // One compact line of controls right under the title, no band of empty space.
        check(`${at}: the status and Edit sit right under the title (${seen.row.strip}px to the description)`, () => {
          // The meta line (status, type, priority, owner, age, Edit) wraps to a second line in a narrow widget.
          assert.ok(seen.row.strip !== null && seen.row.strip <= 80);
        });
        check(`${at}: the description is at the row's text size ${seen.row.descriptionFont} vs ${seen.row.rowFont}`, () => {
          assert.equal(seen.row.descriptionFont, seen.row.rowFont);
        });
      }
      check(`${at}: the page does not scroll sideways`, () => assert.equal(seen.sideways, false));
      check(`${at}: the dashboard does not scroll sideways`, () => assert.equal(seen.dashboardSideways, false));
      check(`${at}: nothing reaches past the widget column ${JSON.stringify(seen.column)}`, () => assert.deepEqual(seen.column, []));

      // Closed again, the row's title is one line as before.
      await page.getByRole("button", { name: `Close ${TITLE}`, exact: true }).click();
      await page.waitForTimeout(350);
      if (view === "list") {
        const closed = await page.evaluate(() => {
          const title = document.querySelector(".lens-project-action-title");
          return { height: Math.round(title.getBoundingClientRect().height), nowrap: getComputedStyle(title).whiteSpace };
        });
        check(`${at}: a closed row's title stays on one line ${JSON.stringify(closed)}`, () => {
          assert.equal(closed.nowrap, "nowrap");
          assert.ok(closed.height < 28);
        });
      }
      await page.close();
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
  console.log(`PASS ${fileURLToPath(import.meta.url)}: ${cases} Chromium dashboard card cases`);
}
