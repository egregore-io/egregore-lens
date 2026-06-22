// Durable LIVE verification for the rail-companion untrap fix.
//
// Drives the RUNNING Lens Electron renderer over CDP (the SAME window — no
// separate browser, no webdriver/electron divergence): reads the trapped
// before-state, reloads to re-run window-store hydration (where the heal runs),
// then asserts the stranded coding companion is gone and the Projects nav rail
// is back. Prints a BEFORE/AFTER report and exits non-zero on failure.
//
// Usage: node scripts/lens-verify-untrap.mjs
import { chromium } from "playwright";

const WIN_KEY = "egregore-lens.workbench-windows.v1";
const LAYOUT_KEY = "egregore-lens.surface-tiling-layout.v1";

function readState() {
  const win = localStorage.getItem("egregore-lens.workbench-windows.v1");
  const layout = localStorage.getItem("egregore-lens.surface-tiling-layout.v1");
  const parsedWin = win ? JSON.parse(win) : null;
  const parsedLayout = layout ? JSON.parse(layout) : null;
  const mainSurfaces = [];
  if (parsedLayout?.surfaces && parsedLayout?.regions?.main?.tree) {
    const walk = (n) => {
      if (!n) return;
      if (n.type === "leaf") {
        const s = parsedLayout.surfaces[n.surfaceId];
        mainSurfaces.push(s ? `${s.kind}:${s.extensionSurfaceId ?? ""}` : `?`);
      } else (n.children ?? []).forEach(walk);
    };
    walk(parsedLayout.regions.main.tree);
  }
  return {
    leftSlot: (parsedWin?.slots?.left ?? []).map((p) => p.surfaceId ?? p.kind),
    mainSurfaces,
    navGroups: Array.from(document.querySelectorAll(".lens-rail-nav-group")).length,
    railLabels: Array.from(document.querySelectorAll(".lens-rail-label")).map((el) =>
      (el.textContent ?? "").trim(),
    ),
    codingFilesInDom: Boolean(
      document.querySelector('[data-surface-id="project-coding-files"]') ||
        document.querySelector('[data-pane-id*="project-coding-files"]'),
    ),
  };
}

const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
const ctx = browser.contexts()[0];
const page = ctx?.pages()[0];
if (!page) {
  console.error("NO_PAGE — is the Electron app running with --remote-debugging-port=9222?");
  process.exit(2);
}

const before = await page.evaluate(readState);

// Reload the SAME renderer; this re-runs createWindowStore → readPersistedWindowState → heal.
await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });

let trappedTimeout = false;
try {
  await page.waitForSelector(".lens-rail-nav-group", { timeout: 20000 });
} catch {
  trappedTimeout = true; // nav never rendered → still trapped
}

const after = await page.evaluate(readState);

const pass =
  !trappedTimeout &&
  after.navGroups > 0 &&
  !after.leftSlot.includes("project-coding-files") &&
  !after.codingFilesInDom;

console.log(
  JSON.stringify(
    {
      verdict: pass ? "PASS — nav restored, stranded companion evicted" : "FAIL",
      before,
      after,
      trappedTimeout,
    },
    null,
    2,
  ),
);

process.exit(pass ? 0 : 1);
