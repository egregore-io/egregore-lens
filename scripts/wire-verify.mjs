// WIRE verification (spec: internal/wire/README.md): proof the wire is an exact
// copy. Screenshots the SAME screen twice — the real app on the wire Electron
// instance (:9223) and the frozen wire page in a plain headless Chromium at the
// same viewport — into docs/ui-screenshots/wire/<id>-{real,wire}.png for
// side-by-side eyeball diff.
//
// Usage: node scripts/wire-verify.mjs <screen-id>
//   Assumes the app on :9223 is ALREADY SHOWING that screen (run right after
//   `wire:capture <screen-id>`, which leaves the app on the captured screen).
import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const id = process.argv[2];
if (!id) {
  console.error("usage: node scripts/wire-verify.mjs <screen-id>");
  process.exit(2);
}
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "docs", "ui-screenshots", "wire");
await mkdir(OUT, { recursive: true });

const PORT = process.env.WIRE_CDP_PORT || "9223";
const cdp = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
const app = cdp.contexts()[0]?.pages()[0];
if (!app) {
  console.error(`NO_PAGE on :${PORT}`);
  process.exit(2);
}
const size = await app.evaluate(() => ({ width: innerWidth, height: innerHeight }));
await app.screenshot({ path: path.join(OUT, `${id}-real.png`) });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: size });
await page.goto(pathToFileURL(path.join(ROOT, "internal", "wire", "screens", `${id}.html`)).href);
await page.waitForTimeout(500);
await page.screenshot({ path: path.join(OUT, `${id}-wire.png`) });
await browser.close();
console.log(`wrote ${OUT}/${id}-{real,wire}.png at ${size.width}x${size.height}`);
process.exit(0);
