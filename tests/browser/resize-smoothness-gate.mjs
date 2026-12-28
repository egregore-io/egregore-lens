// Standing resize/drag/motion smoothness & memory benchmark for Lens.
// Launches Vite on an ephemeral port (never 9463, never the Lens in use) with a
// 400-message synthetic chat inside the REAL TiledLayout + ChatPanel + LensMessageView.
// Run: node tests/browser/resize-smoothness-gate.mjs
import { existsSync } from "node:fs";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const VIEWPORTS = [
  { label: "1440", width: 1440, height: 900 },
  { label: "2560", width: 2560, height: 1440 },
  { label: "3840", width: 3840, height: 2160 },
];

const HAS_GPU = existsSync("/dev/dri/renderD128") && process.env.RS_SOFTWARE !== "1";
const BUDGET_MAX_RO_LOOPS = Number(process.env.RS_MAX_RO_LOOPS ?? 0);
const BUDGET_MIN_FPS = Number(process.env.RS_MIN_FPS ?? (process.env.RS_STRICT ? 60 : 55));
const BUDGET_MAX_FRAME_MS = Number(process.env.RS_MAX_FRAME_MS ?? (process.env.RS_STRICT ? 32 : 250));

const cacheDir = await mkdtemp(join(tmpdir(), "lens-resize-smooth-"));
let server, browser;

function summarizeTrace(events) {
  let scriptMs = 0;
  let layoutMs = 0;
  let styleMs = 0;
  let paintMs = 0;
  const worst = [];
  for (const e of events) {
    if (e.ph !== "X" || typeof e.dur !== "number") continue;
    const ms = e.dur / 1000;
    const n = e.name;
    if (n === "EvaluateScript" || n === "FunctionCall" || n === "V8.Execute") scriptMs += ms;
    else if (n === "Layout") layoutMs += ms;
    else if (n === "UpdateLayoutTree") styleMs += ms;
    else if (n === "Paint" || n === "CompositeLayers") paintMs += ms;
    if (ms >= 8 && (n === "Layout" || n === "UpdateLayoutTree" || n === "Paint" || n === "FunctionCall" || n === "RunTask")) {
      worst.push({ n, ms: Number(ms.toFixed(1)) });
    }
  }
  worst.sort((a, b) => b.ms - a.ms);
  return {
    scriptMs: Number(scriptMs.toFixed(1)),
    styleMs: Number(styleMs.toFixed(1)),
    layoutMs: Number(layoutMs.toFixed(1)),
    paintMs: Number(paintMs.toFixed(1)),
    topEvents: worst.slice(0, 4),
  };
}

async function collectTrace(cdp, fn) {
  const chunks = [];
  const onData = (msg) => {
    if (Array.isArray(msg.value)) chunks.push(...msg.value);
  };
  cdp.on("Tracing.dataCollected", onData);
  await cdp.send("Tracing.start", {
    categories: "devtools.timeline,blink.user_timing",
    transferMode: "ReportEvents",
  });
  let res;
  try {
    res = await fn();
  } finally {
    const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
    await cdp.send("Tracing.end");
    await done;
    cdp.off("Tracing.dataCollected", onData);
  }
  return { res, trace: summarizeTrace(chunks) };
}

async function measureFrames(page, action) {
  await page.evaluate(() => {
    const times = [];
    let active = true;
    const tick = (t) => {
      if (!active) return;
      times.push(t);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    window.__rsMeasure = {
      stop: () => {
        active = false;
        const deltas = [];
        for (let i = 1; i < times.length; i++) deltas.push(times[i] - times[i - 1]);
        const totalMs = times.length > 1 ? times[times.length - 1] - times[0] : 0;
        const fps = totalMs > 0 ? (deltas.length / totalMs) * 1000 : 0;
        const sorted = [...deltas].sort((a, b) => a - b);
        const maxMs = sorted.length ? sorted[sorted.length - 1] : 0;
        const p95Ms = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 0;
        return {
          frames: deltas.length,
          durationMs: Math.round(totalMs),
          fps: Number(fps.toFixed(1)),
          p95Ms: Number(p95Ms.toFixed(1)),
          maxMs: Number(maxMs.toFixed(1)),
        };
      },
    };
  });
  await action();
  return page.evaluate(() => window.__rsMeasure.stop());
}

async function dragHandle(page, selector, dxTotal, steps = 24) {
  const handle = page.locator(selector).first();
  const box = await handle.boundingBox();
  if (!box) return false;
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(startX + (dxTotal * i) / steps, startY, { steps: 1 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
  }
  await page.mouse.up();
  await page.waitForTimeout(200);
  return true;
}

async function getHeapMb(cdp) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const used = metrics.find((m) => m.name === "JSHeapUsedSize")?.value || 0;
  return Number((used / (1024 * 1024)).toFixed(1));
}

try {
  server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    base: "/",
    cacheDir,
    logLevel: "error",
    optimizeDeps: { entries: ["tests/browser/fixtures/resize-smoothness/index.html"] },
    server: { hmr: false, watch: null, fs: { strict: false } },
  });
  server.httpServer.listen(0, "127.0.0.1");
  await once(server.httpServer, "listening");
  const port = server.httpServer.address().port;
  const origin = `http://127.0.0.1:${port}/tests/browser/fixtures/resize-smoothness`;

  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: HAS_GPU
      ? ["--disable-gpu-vsync", "--use-gl=angle", "--use-angle=gl-egl", "--ignore-gpu-blocklist"]
      : ["--disable-gpu-vsync"],
  });
  console.log(`GPU_MODE ${HAS_GPU ? "egl-dri (/dev/dri/renderD128)" : "software (no GPU node; FPS budgets skipped)"}`);

  const roLoops = [];
  const rows = [];
  const dragErrors = [];

  for (const vp of VIEWPORTS) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(60_000);
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Performance.enable");

    let loopCount = 0;
    const bumpLoop = (text) => {
      if (text.includes("ResizeObserver loop")) loopCount += 1;
    };
    page.on("pageerror", (err) => {
      bumpLoop(err.message);
      if (!err.message.includes("ResizeObserver loop")) console.error("PAGEERROR:", err.stack || err.message);
    });
    page.on("console", (msg) => {
      bumpLoop(msg.text());
      if (msg.type() === "error" && !msg.text().includes("ResizeObserver loop") && !msg.text().includes("same key")) {
        console.error("CONSOLE_ERR:", msg.text());
      }
    });

    await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-lens-copilot-messages]").waitFor();
    await page.waitForTimeout(600);

    const runMove = async (name, fn) => {
      const before = loopCount;
      const { res, trace } = await collectTrace(cdp, () => measureFrames(page, fn));
      const loops = loopCount - before;
      rows.push({ vp: vp.label, move: name, ...res, loops, ...trace });
      const worstMs = trace.topEvents[0]?.ms ?? 0;
      console.log(
        `${vp.label}|${name}|fps=${res.fps}|p95=${res.p95Ms}ms|max=${res.maxMs}ms|worstTask=${worstMs}ms|dur=${res.durationMs}ms|roLoops=${loops}|scr=${trace.scriptMs}|sty=${trace.styleMs}|lay=${trace.layoutMs}|pnt=${trace.paintMs}`,
      );
    };

    const queryRailHandles = () =>
      page.locator(".lens-tile-split-handle").evaluateAll((els, width) =>
        els
          .filter((el) => !el.closest(".lens-tiled-main"))
          .map((el) => {
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
          })
          .filter((s) => s.h > 100),
      vp.width);
    const measureRailWidth = (sel) =>
      page.evaluate((s) => {
        const el = document.querySelector(s);
        return el ? Math.round(el.getBoundingClientRect().width) : null;
      }, sel);
    const dragBy = async (sep, dx) => {
      const sx = sep.x + sep.w / 2;
      const sy = sep.y + sep.h / 2;
      await page.mouse.move(sx, sy);
      await page.mouse.down();
      for (let i = 1; i <= 20; i++) {
        await page.mouse.move(sx + (dx * i) / 20, sy, { steps: 1 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      }
      await page.mouse.up();
      await page.waitForTimeout(200);
    };

    // 1. Drag rail-chat edge (re-query immediately before drag; drag inward if already near cap)
    const leftBefore = await measureRailWidth(".lens-tiled-rail");
    const leftHandles = await queryRailHandles();
    const leftSep = leftHandles.find((s) => s.x < vp.width * 0.45);
    const leftDx = leftBefore != null && leftBefore > 320 ? -120 : 120;
    await runMove("drag-rail-edge", async () => {
      if (!leftSep) {
        dragErrors.push(`${vp.label}/drag-rail-edge: missing left rail separator`);
        return;
      }
      await dragBy(leftSep, leftDx);
    });
    const leftAfter = await measureRailWidth(".lens-tiled-rail");
    if (leftBefore == null || leftAfter == null || Math.abs(leftAfter - leftBefore) < 20) {
      dragErrors.push(`${vp.label}/drag-rail-edge: rendered rail width did not change (${leftBefore} -> ${leftAfter})`);
    } else {
      console.log(`${vp.label}|drag-rail-edge|width=${leftBefore}->${leftAfter}px|dx=${leftDx}`);
    }

    // 1b. Drag right-pane edge (re-query handle AFTER left drag so coordinates are fresh!)
    const rightBefore = await measureRailWidth(".lens-tiled-side");
    const rightHandles = await queryRailHandles();
    const rightSep = rightHandles.find((s) => s.x > vp.width * 0.55);
    const rightDx = rightBefore != null && rightBefore > vp.width * 0.35 ? 120 : -120;
    await runMove("drag-right-edge", async () => {
      if (!rightSep) {
        dragErrors.push(`${vp.label}/drag-right-edge: missing right rail separator`);
        return;
      }
      await dragBy(rightSep, rightDx);
    });
    const rightAfter = await measureRailWidth(".lens-tiled-side");
    if (rightBefore == null || rightAfter == null || Math.abs(rightAfter - rightBefore) < 20) {
      dragErrors.push(`${vp.label}/drag-right-edge: rendered side width did not change (${rightBefore} -> ${rightAfter})`);
    } else {
      console.log(`${vp.label}|drag-right-edge|width=${rightBefore}->${rightAfter}px|dx=${rightDx}`);
    }

    // 1c. Split two chats side-by-side and drag the MAIN-ONLY pane edge between them
    await page.evaluate(() => window.fixture.splitMain());
    await page.waitForTimeout(450);
    const splitCheck = await page.evaluate(() => {
      const tree = window.fixture.layoutState().regions.main.tree;
      const mainChats = document.querySelectorAll(".lens-tiled-main [data-lens-copilot-messages]");
      const visibleChats = Array.from(mainChats).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 50 && r.height > 50;
      }).length;
      const mainHandles = Array.from(document.querySelectorAll(".lens-tiled-main .lens-tile-split-handle")).map((el) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
      });
      return { treeType: tree?.type, ratio: tree?.type === "split" ? tree.sizes[0] : null, visibleChats, mainHandles };
    });
    if (splitCheck.treeType !== "split" || splitCheck.visibleChats < 2) {
      dragErrors.push(`${vp.label}/drag-two-chats-edge: expected split with 2 visible main chats, got ${JSON.stringify(splitCheck)}`);
    }
    const mainSep = splitCheck.mainHandles.find((s) => s.h > 100);
    await runMove("drag-two-chats-edge", async () => {
      if (!mainSep) {
        dragErrors.push(`${vp.label}/drag-two-chats-edge: missing main-only split handle`);
        return;
      }
      const sx = mainSep.x + mainSep.w / 2;
      const sy = mainSep.y + mainSep.h / 2;
      await page.mouse.move(sx, sy);
      await page.mouse.down();
      for (let i = 1; i <= 20; i++) {
        await page.mouse.move(sx + (120 * i) / 20, sy, { steps: 1 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      }
      await page.mouse.up();
      await page.waitForTimeout(250);
    });
    const ratioAfter = await page.evaluate(() => {
      const tree = window.fixture.layoutState().regions.main.tree;
      return tree?.type === "split" ? tree.sizes[0] : null;
    });
    if (splitCheck.ratio == null || ratioAfter == null || Math.abs(ratioAfter - splitCheck.ratio) < 0.02) {
      dragErrors.push(`${vp.label}/drag-two-chats-edge: split ratio did not change (${splitCheck.ratio} -> ${ratioAfter})`);
    } else {
      console.log(`${vp.label}|drag-two-chats-edge|ratio=${splitCheck.ratio.toFixed(3)}->${ratioAfter.toFixed(3)}|visibleChats=${splitCheck.visibleChats}`);
    }

    // 2. Window resize (continuous ramp)
    await runMove("window-resize", async () => {
      for (let i = 0; i < 16; i++) {
        const w = vp.width - (i % 8 < 4 ? (i % 4) * 55 : (4 - (i % 4)) * 55);
        await page.setViewportSize({ width: w, height: vp.height - (i % 2) * 18 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      }
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(200);
    });

    // 2b. Window resize with fixed chat width (A/B comparison)
    await page.evaluate(() => window.fixture.setFixedChatWidth(true));
    await page.waitForTimeout(150);
    await runMove("window-resize-fixed-chat", async () => {
      for (let i = 0; i < 16; i++) {
        const w = vp.width - (i % 8 < 4 ? (i % 4) * 55 : (4 - (i % 4)) * 55);
        await page.setViewportSize({ width: w, height: vp.height - (i % 2) * 18 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      }
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(200);
    });
    await page.evaluate(() => window.fixture.setFixedChatWidth(false));
    await page.waitForTimeout(150);

    // 3. Open/close right rail
    await runMove("toggle-right-rail", async () => {
      await page.evaluate(() => window.fixture.toggleRight());
      await page.waitForTimeout(250);
      await page.evaluate(() => window.fixture.toggleRight());
      await page.waitForTimeout(250);
    });

    // 4. Open/close left rail
    await runMove("toggle-left-rail", async () => {
      await page.evaluate(() => window.fixture.toggleLeft());
      await page.waitForTimeout(250);
      await page.evaluate(() => window.fixture.toggleLeft());
      await page.waitForTimeout(250);
    });

    // 5. Switch chat
    await runMove("switch-chat", async () => {
      await page.evaluate(() => window.fixture.open("chat-1"));
      await page.waitForTimeout(300);
      await page.evaluate(() => window.fixture.open("chat-0"));
      await page.waitForTimeout(300);
    });

    // 6. Open tab/page
    await runMove("open-page-tab", async () => {
      await page.evaluate(() => window.fixture.openTab("page"));
      await page.waitForTimeout(250);
      await page.evaluate(() => window.fixture.openTab("chat"));
      await page.waitForTimeout(250);
    });

    // 7. Agent writes while user scrolls
    await runMove("stream-while-scroll", async () => {
      await page.evaluate(() => window.fixture.live(true));
      for (let i = 0; i < 12; i++) {
        await page.evaluate((k) => {
          window.fixture.write(` token_${k} extra`);
          const el = document.querySelector("[data-lens-copilot-messages]");
          if (el) el.scrollTop = Math.max(0, el.scrollTop - 160);
        }, i);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      }
      await page.evaluate(() => window.fixture.live(false));
      await page.waitForTimeout(150);
    });

    // 8. Fold tool step open
    await runMove("fold-tool-step", async () => {
      const btn = page.locator("button:has-text('Read'), button:has-text('Bash'), summary").first();
      if (await btn.count()) {
        await btn.click({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(200);
        await btn.click({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(200);
      } else {
        await page.waitForTimeout(150);
      }
    });

    // 9. Memory check on 1440 only (start -> 10 chats -> 20 drags -> GC)
    if (vp.label === "1440") {
      await cdp.send("HeapProfiler.collectGarbage");
      const memStart = await getHeapMb(cdp);
      for (let i = 0; i < 10; i++) {
        await page.evaluate((idx) => window.fixture.open(`chat-${idx}`), i);
        await page.waitForTimeout(150);
      }
      const memAfter10 = await getHeapMb(cdp);
      for (let i = 0; i < 10; i++) {
        await page.setViewportSize({ width: 1200 + (i % 2) * 240, height: 900 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(300);
      const memAfterDrags = await getHeapMb(cdp);
      await cdp.send("HeapProfiler.collectGarbage");
      const memAfterGc = await getHeapMb(cdp);
      console.log(`MEMORY|start=${memStart}MB|after10Chats=${memAfter10}MB|afterDrags=${memAfterDrags}MB|afterGC=${memAfterGc}MB`);
    }

    roLoops.push({ vp: vp.label, totalLoops: loopCount });
    await ctx.close();
  }

  console.log("SUMMARY_RO_LOOPS", JSON.stringify(roLoops));
  const failures = [...dragErrors];
  for (const item of roLoops) {
    if (item.totalLoops > BUDGET_MAX_RO_LOOPS) {
      failures.push(`${item.vp}: ResizeObserver loops ${item.totalLoops} > ${BUDGET_MAX_RO_LOOPS}`);
    }
  }
  for (const row of rows) {
    if (row.frames <= 0) {
      failures.push(`${row.vp}/${row.move}: zero frames sampled`);
    }
  }
  if (!HAS_GPU) {
    console.log("BUDGET_FPS_SKIPPED: no /dev/dri/renderD128 GPU node; enforcing ResizeObserver loop and drag-presence budgets only");
  } else {
    for (const row of rows) {
      if (row.frames > 0 && row.fps < BUDGET_MIN_FPS) {
        failures.push(`${row.vp}/${row.move}: fps ${row.fps} < ${BUDGET_MIN_FPS}`);
      }
      if (row.frames > 0 && row.maxMs > BUDGET_MAX_FRAME_MS) {
        failures.push(`${row.vp}/${row.move}: maxFrame ${row.maxMs}ms > ${BUDGET_MAX_FRAME_MS}ms`);
      }
    }
  }
  if (failures.length > 0) {
    console.error("BUDGET_FAIL", JSON.stringify(failures));
    process.exitCode = 1;
  } else {
    console.log(
      "BUDGET_PASS",
      JSON.stringify({ maxRoLoops: BUDGET_MAX_RO_LOOPS, minFps: BUDGET_MIN_FPS, maxFrameMs: BUDGET_MAX_FRAME_MS }),
    );
  }
} finally {
  if (browser) await browser.close();
  if (server) await server.close();
  await rm(cacheDir, { recursive: true, force: true });
}
