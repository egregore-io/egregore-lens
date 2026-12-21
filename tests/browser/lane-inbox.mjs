// Chromium layout check for the lane inbox (card): an agent's session
// lane with the real chat panel and composer over a Nexus session contract
// (fixtures/lane-inbox), bundled with the app's shipped CSS. No application,
// backend or network.
//
// At lane widths 340, 480, 630, 900 and 1400 px:
// - the tab sits at the top right, inside the lane, never over the scroll
//   bar and never on the composer; it takes no width (the transcript is as
//   wide with it as without);
// - the hover peek and the open panel stay inside the lane, clear of the
//   scroll bar, and stop above the composer; the composer can still be
//   clicked while the panel is open;
// - nothing in the peek or the panel is pushed past its box, and the page
//   never scrolls sideways;
// - below 560 px the panel takes the lane and an item replaces the list;
// - the conversation has no row, tile, chip or pill for a delivery; a quiet
//   mark sits in the gutter beside the row it arrived at (within the gutter,
//   clear of the column and the scroll bar, adding no height to the rows);
//   its hover peek stays in the gutter; a click opens the inbox at it; with
//   no gutter (a narrow lane) there is no mark;
// - Esc closes the panel and focus returns to the tab.
//
// Run: timeout 300s node tests/browser/lane-inbox.mjs
// LENS_SHOT=/dir also writes <dir>/<width>-<state>.png
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/lane-inbox");
const out = await mkdtemp(join(tmpdir(), "lens-lane-inbox-"));
const ORIGIN = "http://fixture.invalid";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".json": "application/json" };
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
  const shell = document.querySelector(".lens-chat-shell-root");
  const box = (node) => {
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
  };
  const lane = box(shell);
  // The transcript's scroller and its scroll bar strip (at least the gutter).
  const scroller = [...shell.querySelectorAll("*")].find((node) => {
    if (node.closest(".nx-inbox")) return false;
    const style = getComputedStyle(node);
    return /(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1 && node.getBoundingClientRect().height > 200;
  });
  const gutter = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--lens-scrollbar-gutter")) || 12;
  const barWidth = scroller ? Math.max(gutter, scroller.offsetWidth - scroller.clientWidth) : gutter;
  const barLeft = (scroller ? scroller.getBoundingClientRect().right : lane.right) - barWidth;
  const composer = shell.querySelector(".lens-chat-shell-bottom-chrome-inner .lens-composer-shell")
    ?? shell.querySelector(".lens-chat-shell-bottom-chrome-inner > *");
  const composerBox = box(composer);
  const chrome = box(shell.querySelector(".lens-chat-shell-bottom-chrome-inner"));
  const overflowing = (container) => {
    if (!container) return [];
    const edge = container.getBoundingClientRect();
    const past = [];
    for (const node of container.querySelectorAll("*")) {
      const rect = node.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      if (rect.right > edge.right + 0.5 || rect.left < edge.left - 0.5) {
        past.push(`${node.tagName.toLowerCase()}.${String(node.className.baseVal ?? node.className).split(" ")[0]} ${Math.round(rect.left)}-${Math.round(rect.right)} of ${Math.round(edge.left)}-${Math.round(edge.right)}`);
      }
    }
    return past.slice(0, 5);
  };
  const tab = shell.querySelector(".nx-inbox-tab");
  const peek = shell.querySelector(".nx-inbox-peek");
  const panel = shell.querySelector(".nx-inbox-panel");
  const composerHit = composerBox && document.elementFromPoint(composerBox.left + composerBox.width / 2, composerBox.top + composerBox.height / 2);
  return {
    lane, barLeft, composer: composerBox, chromeTop: chrome?.top ?? null,
    tab: tab && !tab.hidden ? box(tab) : null,
    tabText: tab?.textContent ?? "",
    peek: box(peek), peekPast: overflowing(peek),
    panel: box(panel), panelPast: overflowing(panel), panelMode: panel?.dataset.mode ?? null,
    composerClickable: !!composerHit && !!composer && composer.contains(composerHit),
    sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
    // Bus message tiles only (a harness notice shares the tile shell).
    tiles: [...shell.querySelectorAll(".nx-signal-tile")].filter((node) => /^Nexus (message|comment) from/.test(node.querySelector("[aria-label]")?.getAttribute("aria-label") ?? "")).length,
    deliveryText: (shell.querySelector(".lens-chat-shell-history")?.textContent ?? "").includes("Official b1c2d3e4"),
    marks: [...shell.querySelectorAll("[data-testid='nexus-inbox-mark']")].map((node) => {
      const rect = node.getBoundingClientRect();
      const row = [...shell.querySelectorAll("[data-chat-row-id]")].find((candidate) => candidate.dataset.chatRowId === node.dataset.rowId);
      const child = row && [...row.children].find((candidate) => candidate.getClientRects().length);
      const rowBox = child?.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, height: rect.height, rowRight: rowBox?.right ?? null, rowTop: rowBox?.top ?? null };
    }),
    pills: shell.querySelectorAll("[data-testid='nexus-inbox-trace'], .nx-inbox-trace").length,
    columnRight: (() => {
      for (const row of shell.querySelectorAll("[data-chat-row-id]")) {
        const child = [...row.children].find((candidate) => candidate.getClientRects().length);
        if (child) return child.getBoundingClientRect().right;
      }
      return null;
    })(),
    transcriptWidth: scroller ? scroller.clientWidth : null,
    focusIsTab: document.activeElement === tab,
    alertDot: !!tab?.querySelector(".nx-inbox-alert"),
    report: (() => {
      const tile = [...shell.querySelectorAll(".nx-signal-tile[data-tone='dm']")].find((node) => /subagent/.test(node.querySelector(".nx-signal-head")?.textContent ?? ""));
      if (!tile) return null;
      return {
        head: tile.querySelector(".nx-signal-head").textContent,
        folded: !tile.querySelector(".nx-signal-body"),
        text: tile.textContent.includes("Interim finding on coordinator"),
        asUser: !!tile.closest(".lens-chat-user-text, .lens-chat-user-bubble, [data-role='user'] .lens-chat-user-text"),
        userTextHolds: [...shell.querySelectorAll(".lens-chat-user-text")].some((node) => node.textContent.includes("Interim finding")),
      };
    })(),
    selectedText: shell.querySelector("[data-testid='nexus-inbox-detail']")?.textContent ?? "",
  };
}

const clear = (seen, thing, at) => {
  const item = seen[thing];
  check(`${at}: the ${thing} is inside the lane`, () => {
    assert.ok(item, `no ${thing}`);
    assert.ok(item.left >= seen.lane.left - 0.5 && item.right <= seen.lane.right + 0.5 && item.top >= seen.lane.top - 0.5,
      JSON.stringify(item));
  });
  check(`${at}: the ${thing} is clear of the scroll bar (${Math.round(item?.right)} <= ${Math.round(seen.barLeft)})`,
    () => assert.ok(item.right <= seen.barLeft + 0.5));
  check(`${at}: the ${thing} stops above the composer (${Math.round(item?.bottom)} <= ${Math.round(seen.chromeTop)})`,
    () => assert.ok(seen.chromeTop !== null && item.bottom <= seen.chromeTop + 0.5));
};

try {
  await build({
    configFile: false,
    root: fixture,
    base: "./",
    logLevel: "error",
    plugins: [react()],
    resolve: { alias: { "@": join(root, "src"), "@lens/plugin": join(root, "src/plugin/index.ts") } },
    define: { __LENS_VERSION__: JSON.stringify("fixture") },
    build: { outDir: out, emptyOutDir: true, minify: false, reportCompressedSize: false, chunkSizeWarningLimit: 1e9 },
  });

  const browser = await chromium.launch({ headless: true, timeout: 20_000 });
  try {
    for (const width of [340, 480, 630, 900, 1400]) {
      const at = `${width}px`;
      const page = await browser.newPage({ viewport: { width: width + 40, height: 860 } });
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
      await page.goto(`${ORIGIN}/index.html?width=${width}`);
      let mounted = true;
      try {
        await page.locator(".nx-inbox-tab").waitFor({ state: "visible" });
      } catch {
        mounted = false;
      }
      check(`${at}: the lane and its inbox tab mount ${errors.join(" | ")}`, () => assert.ok(mounted));
      if (!mounted) {
        await page.close();
        continue;
      }
      await page.waitForTimeout(500);
      const snap = async (state) => {
        if (shot) await page.screenshot({ path: `${shot}/${width}-${state}.png` });
      };
      const narrow = width < 560;

      // Collapsed.
      let seen = await page.evaluate(measure);
      await snap("collapsed");
      clear(seen, "tab", `${at} collapsed`);
      check(`${at}: the tab sits at the top right`, () => {
        assert.ok(seen.tab.top - seen.lane.top < 120, `top ${seen.tab.top - seen.lane.top}`);
        assert.ok(seen.lane.right - seen.tab.right < 40, `right gap ${seen.lane.right - seen.tab.right}`);
      });
      check(`${at}: the page does not scroll sideways`, () => assert.equal(seen.sideways, false));
      check(`${at}: no bus tile or chip, and no delivered text, in the conversation`, () => {
        assert.equal(seen.tiles, 0);
        assert.equal(seen.deliveryText, false);
      });
      check(`${at}: no trace pill or line in the conversation`, () => assert.equal(seen.pills, 0));
      const roomy = seen.columnRight !== null && seen.barLeft - seen.columnRight >= 22;
      if (!roomy) {
        check(`${at}: no room in the gutter, no mark (${seen.marks.length})`, () => assert.equal(seen.marks.length, 0));
      } else {
        check(`${at}: a quiet mark beside the rows deliveries arrived at (${seen.marks.length})`, () => assert.ok(seen.marks.length >= 1));
        check(`${at}: each mark sits in the gutter, level with its row ${JSON.stringify(seen.marks)}`, () => {
          for (const mark of seen.marks) {
            assert.ok(mark.rowRight !== null && mark.left >= mark.rowRight - 0.5, "left of the column edge");
            assert.ok(mark.right <= seen.barLeft + 0.5, "over the scroll bar");
            assert.ok(mark.height <= 16, "not small");
            assert.ok(Math.abs(mark.top - mark.rowTop) <= 6, "not level with its row");
          }
        });
      }
      {
        const flow = await page.evaluate(() => document.querySelector(".lens-chat-shell-history")?.scrollHeight ?? 0);
        await page.evaluate(() => { document.querySelector(".nx-inbox").style.display = "none"; });
        const bare = await page.evaluate(() => document.querySelector(".lens-chat-shell-history")?.scrollHeight ?? 0);
        await page.evaluate(() => { document.querySelector(".nx-inbox").style.display = ""; });
        check(`${at}: the marks add no height to the row flow (${flow} vs ${bare})`, () => assert.equal(flow, bare));
      }
      check(`${at}: the tab ${narrow ? "drops" : "keeps"} its second count (${JSON.stringify(seen.tabText)})`,
        () => assert.equal(seen.tabText, narrow ? "3" : "33"));
      const withTab = seen.transcriptWidth;
      await page.evaluate(() => { document.querySelector(".nx-inbox").style.display = "none"; });
      const without = (await page.evaluate(measure)).transcriptWidth;
      await page.evaluate(() => { document.querySelector(".nx-inbox").style.display = ""; });
      check(`${at}: the tab takes no width from the conversation (${withTab} vs ${without})`, () => assert.equal(withTab, without));

      check(`${at}: a failed delivery keeps a red dot on the tab`, () => assert.ok(seen.alertDot));
      check(`${at}: a builder's report is a quiet folded row, not the user's ${JSON.stringify(seen.report)}`, () => {
        assert.ok(seen.report, "no report row");
        assert.match(seen.report.head, /subagent/);
        assert.match(seen.report.head, /reported/);
        assert.equal(seen.report.folded, true);
        assert.equal(seen.report.text, false);
        assert.equal(seen.report.asUser, false);
        assert.equal(seen.report.userTextHolds, false);
      });
      {
        const toggle = page.getByRole("button", { name: /Agent message, reported sender/ }).first();
        let opened = true;
        try {
          await toggle.scrollIntoViewIfNeeded();
          await toggle.click({ timeout: 3_000 });
          await page.waitForTimeout(300);
        } catch {
          opened = false;
        }
        const after = await page.evaluate(measure);
        check(`${at}: the report's text is one click away`, () => {
          assert.ok(opened);
          assert.equal(after.report?.folded, false);
          assert.equal(after.report?.text, true);
        });
        if (opened) await toggle.click({ timeout: 3_000 });
        await page.waitForTimeout(200);
        await snap("report-open");
      }

      // Peek.
      await page.locator(".nx-inbox-tab").hover();
      await page.locator(".nx-inbox-peek").waitFor({ state: "visible" });
      seen = await page.evaluate(measure);
      await snap("peek");
      clear(seen, "peek", `${at} peek`);
      check(`${at}: nothing in the peek is pushed past it ${JSON.stringify(seen.peekPast)}`, () => assert.deepEqual(seen.peekPast, []));

      // Open.
      await page.locator(".nx-inbox-tab").click();
      await page.locator(".nx-inbox-panel").waitFor({ state: "visible" });
      await page.waitForTimeout(150);
      seen = await page.evaluate(measure);
      await snap("messages");
      clear(seen, "panel", `${at} open`);
      check(`${at}: nothing in the panel is pushed past it ${JSON.stringify(seen.panelPast)}`, () => assert.deepEqual(seen.panelPast, []));
      check(`${at}: the composer can still be clicked with the panel open`, () => assert.ok(seen.composerClickable));
      check(`${at}: the page does not scroll sideways with the panel open`, () => assert.equal(seen.sideways, false));
      check(`${at}: the panel is ${narrow ? "a list" : "split"} (${seen.panelMode})`, () => assert.equal(seen.panelMode, narrow ? "list" : "split"));
      if (narrow) {
        await page.locator(".nx-inbox-list .nx-inbox-row").first().click();
        await page.waitForTimeout(100);
        seen = await page.evaluate(measure);
        await snap("item");
        check(`${at}: an item replaces the list (${seen.panelMode})`, () => assert.equal(seen.panelMode, "item"));
        check(`${at}: nothing in the item is pushed past the panel ${JSON.stringify(seen.panelPast)}`, () => assert.deepEqual(seen.panelPast, []));
        clear(seen, "panel", `${at} item`);
        await page.getByRole("button", { name: "Back to the list" }).click();
      }
      // Operator: channels are not DMs. Three tabs; a channel post sits under Channels.
      {
        const tabs = await page.getByRole("tab").allTextContents();
        check(`${at}: DMs, Channels and Notifications tabs (${JSON.stringify(tabs)})`, () =>
          assert.deepEqual(tabs.map((text) => text.replace(/\d+$/, "")), ["DMs", "Channels", "Notifications"]));
        await page.getByRole("tab", { name: /Channels/ }).click();
        await page.waitForTimeout(100);
        const places = await page.locator(".nx-inbox-list .nx-inbox-row .nx-inbox-place").allTextContents();
        check(`${at}: the channel post is under Channels, marked #Nexus (${JSON.stringify(places)})`, () => {
          assert.ok(places.length >= 1);
          assert.ok(places.every((place) => place.startsWith("#")));
        });
        const dmTabPlaces = await (async () => {
          await page.getByRole("tab", { name: /DMs/ }).click();
          await page.waitForTimeout(100);
          return page.locator(".nx-inbox-list .nx-inbox-row .nx-inbox-place").allTextContents();
        })();
        check(`${at}: no channel post under DMs (${JSON.stringify(dmTabPlaces)})`, () => assert.ok(dmTabPlaces.every((place) => place === "DM")));
      }
      await page.getByRole("tab", { name: /Notifications/ }).click();
      await page.waitForTimeout(100);
      if (narrow) await page.locator(".nx-inbox-list .nx-inbox-row").first().click();
      seen = await page.evaluate(measure);
      await snap("notifications");
      clear(seen, "panel", `${at} notifications`);
      check(`${at}: nothing in the notifications is pushed past the panel ${JSON.stringify(seen.panelPast)}`, () => assert.deepEqual(seen.panelPast, []));
      check(`${at}: the failed delivery is shown first`, () => assert.match(seen.selectedText, /Delivery to moderator failed/));

      // Esc closes; focus returns to the tab.
      await page.keyboard.press("Escape");
      if (narrow) await page.keyboard.press("Escape");
      await page.waitForTimeout(150);
      seen = await page.evaluate(measure);
      check(`${at}: Esc closes the panel and focus returns to the tab`, () => {
        assert.equal(seen.panel, null);
        assert.ok(seen.focusIsTab);
      });

      // A mark: its peek stays in the gutter; a click opens the inbox at it.
      if (roomy && seen.marks.length) {
        const mark = page.locator("[data-testid='nexus-inbox-mark']").last();
        // The tab's own peek (it has focus after Esc) closes first.
        await page.evaluate(() => document.activeElement?.blur());
        await page.mouse.move(5, 5);
        await page.waitForTimeout(400);
        await mark.hover();
        await page.waitForTimeout(200);
        const peek = await page.evaluate(() => {
          const node = document.querySelector(".nx-inbox-mark-peek");
          const rect = node?.getBoundingClientRect();
          return rect ? { left: rect.left, right: rect.right } : null;
        });
        await snap("mark-peek");
        const last = seen.marks[seen.marks.length - 1];
        check(`${at}: the mark's peek stays in the gutter ${JSON.stringify(peek)}`, () => {
          if (!peek) return; // too narrow a gutter for a peek: its label only
          assert.ok(peek.left >= last.rowRight - 0.5);
          assert.ok(peek.right <= seen.barLeft + 0.5);
        });
        await mark.click();
        await page.locator(".nx-inbox-panel").waitFor({ state: "visible", timeout: 3_000 });
        await page.waitForTimeout(150);
        seen = await page.evaluate(measure);
        await snap("mark-open");
        clear(seen, "panel", `${at} mark`);
        check(`${at}: a mark opens the inbox at its item`, () => assert.ok(seen.selectedText.length > 0));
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
  console.log(`PASS ${fileURLToPath(import.meta.url)}: ${cases} Chromium lane inbox cases`);
}
