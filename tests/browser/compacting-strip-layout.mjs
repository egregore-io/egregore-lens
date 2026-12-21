// Chromium layout check for compacting strip (approved Mock-up B):
// verifies wide (1200px), 736px, 630px, and 570px widths with zero overflow,
// header pill still reading "working", 30px strip height, waiting badge,
// transcript markers, rail avatar spinner badge, and opencode header icon.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/compacting-strip");
const out = await mkdtemp(join(tmpdir(), "lens-compacting-strip-"));
const ORIGIN = "http://fixture.invalid";
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".json": "application/json",
};

const WIDTHS = [1200, 736, 630, 570];
const failures = [];
let cases = 0;

function check(label, fn) {
  cases += 1;
  try {
    fn();
  } catch (error) {
    failures.push(`${label}: ${error.message.split("\n")[0]}`);
  }
}

try {
  await build({
    configFile: false,
    root: fixture,
    base: "./",
    logLevel: "error",
    plugins: [react()],
    resolve: {
      alias: {
        "@": join(root, "src"),
        "@lens/plugin": join(root, "src/plugin/index.ts"),
      },
    },
    define: { __LENS_VERSION__: JSON.stringify("fixture") },
    build: {
      outDir: out,
      emptyOutDir: true,
      minify: false,
      reportCompressedSize: false,
      chunkSizeWarningLimit: 1e9,
    },
  });

  const browser = await chromium.launch({ headless: true, timeout: 20_000 });
  try {
    for (const width of WIDTHS) {
      const at = `${width}px`;
      const page = await browser.newPage({ viewport: { width, height: 820 } });
      page.setDefaultTimeout(8_000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== ORIGIN) return route.abort();
        try {
          const body = await readFile(join(out, decodeURIComponent(url.pathname)));
          return route.fulfill({
            status: 200,
            body,
            contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream",
          });
        } catch {
          return route.fulfill({ status: 404, body: "" });
        }
      });

      await page.goto(`${ORIGIN}/index.html?width=${width}`);
      try {
        await page.locator('[data-testid="nexus-compacting-strip"]').waitFor({ state: "visible" });
      } catch (err) {
        throw new Error(`Mount failed at ${at}; pageErrors=${JSON.stringify(errors)}: ${err.message}`);
      }
      await page.waitForTimeout(250);

      const originalFont = await page.evaluate(() =>
        document.documentElement.style.getPropertyValue("--lens-font-ui-size"),
      );
      // Placement is measured against a real app header: the fixture's header row takes the app
      // header's class (and so its var(--lens-header-height) height) for these checks only.
      await page.evaluate(() =>
        document.querySelector('[data-testid="fixture-proctor-header"]').classList.add("lens-app-header"),
      );
      for (const font of [17, 21]) {
        await page.evaluate(font => {
          document.documentElement.style.setProperty("--lens-font-ui-size",font+"px");
          window.dispatchEvent(new Event("lens:appearance-changed"));
        },font);
        await page.waitForTimeout(100);
        const positions = await page.evaluate(() => {
          const header = document.querySelector(".lens-app-header");
          const strip = document.querySelector(".nx-compact-strip");
          const fade = document.querySelector(".lens-chat-shell-occlusion-top");
          const label = document.querySelector(".nx-compact-strip-label");
          const rect = label.getBoundingClientRect();
          const before = fade.style.pointerEvents;
          fade.style.pointerEvents = "auto";
          const stack = document.elementsFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
          fade.style.pointerEvents = before;
          return {headerBottom:header.getBoundingClientRect().bottom,stripTop:strip.getBoundingClientRect().top,
            fadeOverLabel:stack.includes(fade) && stack.includes(label) && stack.indexOf(fade)<stack.indexOf(label),
            fadePaint:getComputedStyle(fade).backgroundImage};
        });
        console.log(JSON.stringify({width,font,...positions}));
        check(at+" UI"+font+" header clears strip", () => assert.ok(positions.stripTop + 1 >= positions.headerBottom, "strip overlaps header"));
        check(at+" UI"+font+" fade is behind strip", () => assert.ok(!positions.fadeOverLabel, "fade covers label"));
        // Opt-in evidence only: set LENS__SHOTS to a directory to keep the screenshots.
        if (width === 1200 && process.env.LENS_T470_SHOTS) {
          await page.locator('[data-testid="fixture-proctor-lane"]').screenshot({
            path: join(process.env.LENS_T470_SHOTS, "strip-ui" + font + ".png"),
          });
        }
      }
      // Back to the plain fixture header and default UI size for the original width checks below.
      await page.evaluate(() =>
        document.querySelector('[data-testid="fixture-proctor-header"]').classList.remove("lens-app-header"),
      );
      await page.evaluate((previous) => {
        if (previous) document.documentElement.style.setProperty("--lens-font-ui-size", previous);
        else document.documentElement.style.removeProperty("--lens-font-ui-size");
        window.dispatchEvent(new Event("lens:appearance-changed"));
      }, originalFont);
      await page.waitForTimeout(100);

      const seen = await page.evaluate(() => {
        const box = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const lane = document.querySelector('[data-testid="fixture-proctor-lane"]');
        const header = document.querySelector('[data-testid="fixture-proctor-header"]');
        const stateItem = header?.querySelector('[data-frame-item="state"]');
        const strip = document.querySelector('[data-testid="nexus-compacting-strip"]');
        const stripWait = document.querySelector('[data-testid="nexus-compacting-waiting"]');
        const markers = [...document.querySelectorAll('[data-testid="nexus-compaction-marker"]')];
        const rail = document.querySelector('[data-testid="fixture-rail"]');
        const railBadge = rail?.querySelector('[data-testid="nexus-rail-compacting-badge"]');
        const railWait = rail?.querySelector('[data-testid="nexus-rail-waiting-badge"]');
        const opencodeHeader = document.querySelector('[data-testid="fixture-opencode-header"]');
        const opencodeNoSignal = opencodeHeader?.querySelector('[data-frame-item="compaction-unsupported"]');

        return {
          sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
          laneBox: box(lane),
          headerText: header?.textContent ?? "",
          stateItemText: stateItem?.textContent ?? "",
          stateItemTitle: stateItem?.getAttribute("title") ?? "",
          stripBox: box(strip),
          stripText: strip?.textContent ?? "",
          stripWaitBox: box(stripWait),
          stripWaitText: stripWait?.textContent ?? "",
          stripWaitTitle: stripWait?.getAttribute("title") ?? "",
          markers: markers.map((m) => ({
            state: m.getAttribute("data-state"),
            text: m.textContent ?? "",
            box: box(m),
          })),
          railBox: box(rail),
          railBadgeBox: box(railBadge),
          railWaitBox: box(railWait),
          railWaitTitle: railWait?.getAttribute("title") ?? "",
          opencodeNoSignalPresent: Boolean(opencodeNoSignal),
          opencodeNoSignalTitle: opencodeNoSignal?.getAttribute("title") ?? "",
          opencodeHeaderText: opencodeHeader?.textContent ?? "",
        };
      });

      check(`${at}: no page error`, () => assert.deepEqual(errors, []));
      check(`${at}: zero horizontal overflow`, () => assert.equal(seen.sideways, false));
      check(`${at}: header state pill still reads working (never Compacting context)`, () => {
        assert.match(seen.stateItemTitle, /working/i);
        if (seen.laneBox.width > 400) {
          assert.match(seen.stateItemText, /working/i);
        }
        assert.equal(/Compacting context/i.test(seen.headerText), false);
      });
      check(`${at}: compacting strip is 30px tall and inside lane`, () => {
        assert.ok(seen.stripBox, "missing strip");
        assert.ok(Math.abs(seen.stripBox.height - 30) <= 1.5, `height ${seen.stripBox.height}`);
        assert.ok(seen.stripBox.right <= seen.laneBox.right + 1, "strip overflows lane right");
        assert.match(seen.stripText, /Compacting context/);
      });
      check(`${at}: waiting badge renders count and tooltip inside strip`, () => {
        assert.ok(seen.stripWaitBox, "missing strip waiting badge");
        assert.equal(seen.stripWaitText.trim(), "2");
        assert.equal(seen.stripWaitTitle, "2 messages waiting · sent when compaction ends");
        assert.ok(seen.stripWaitBox.right <= seen.stripBox.right + 1);
      });
      check(`${at}: transcript markers render active & completed chips inside lane`, () => {
        assert.ok(seen.markers.length >= 2, `expected 2 markers, got ${seen.markers.length}`);
        const done = seen.markers.find((m) => m.state === "done");
        const active = seen.markers.find((m) => m.state === "active");
        assert.ok(done && /Context compacted/.test(done.text) && /1m 12s/.test(done.text));
        assert.ok(active && /Compacting…/.test(active.text));
        for (const m of seen.markers) {
          assert.ok(m.box.right <= seen.laneBox.right + 1, "marker overflows lane right");
        }
      });
      check(`${at}: rail shows avatar spinner badge & waiting badge inside rail`, () => {
        assert.ok(seen.railBadgeBox, "missing rail spinner badge");
        assert.ok(seen.railBadgeBox.width >= 12 && seen.railBadgeBox.width <= 16);
        assert.ok(seen.railWaitBox, "missing rail waiting badge");
        assert.equal(seen.railWaitTitle, "2 messages waiting · sent when compaction ends");
        assert.ok(seen.railWaitBox.right <= seen.railBox.right + 1, "rail wait overflows rail");
      });
      check(`${at}: opencode header shows no-signal indicator (or folds cleanly at narrow widths)`, () => {
        if (width >= 736) {
          assert.equal(seen.opencodeNoSignalPresent, true, "expected opencode no-signal icon");
          assert.equal(seen.opencodeNoSignalTitle, "OpenCode does not report compaction");
        } else {
          // At narrow widths fold:3 may fold the icon into the overflow menu without overflowing.
          assert.equal(seen.sideways, false);
        }
      });

      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await rm(out, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`FAIL (${failures.length}/${cases} checks failed):`);
  for (const line of failures) console.error("  -", line);
  process.exit(1);
}
console.log(`PASS (${cases}/${cases} checks across ${WIDTHS.join(", ")}px)`);
