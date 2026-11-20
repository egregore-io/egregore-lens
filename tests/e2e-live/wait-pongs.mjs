// Watch the REAL UI until both agents' pong replies RENDER. Screenshot every look.
import { chromium } from "@playwright/test";
import { mkdirSync } from "node:fs";

const browser = await chromium.connectOverCDP(process.env.LENS_CDP_URL ?? "http://127.0.0.1:9223");
const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith("devtools://"));
if (!page) throw new Error("no app window");
mkdirSync("/tmp/lens-drive", { recursive: true });

const deadline = Date.now() + 6 * 60 * 1000;
const seen = new Set();
let pass = 0;
while (Date.now() < deadline && seen.size < 2) {
  pass += 1;
  for (const name of ["lenskeeper", "prism"]) {
    if (seen.has(name)) continue;
    await page.getByText(name, { exact: true }).first().click({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(1500);
    // LOOK before concluding anything.
    await page.screenshot({ path: `/tmp/lens-drive/watch-${name}-p${pass}.png` });
    const texts = await page
      .getByText(`pong ${name}`, { exact: false })
      .allTextContents()
      .catch(() => []);
    const reply = texts.find((t) => !t.includes("reply with exactly"));
    if (reply) {
      console.log(`REPLY-RENDERED ${name} @ ${new Date().toISOString().slice(11, 19)} :: ${reply.slice(0, 100)}`);
      await page.screenshot({ path: `/tmp/lens-drive/pong-${name}.png` });
      seen.add(name);
    }
  }
  if (seen.size < 2) await new Promise((r) => setTimeout(r, 12000));
}
console.log(seen.size === 2 ? "BOTH-PONGS-RENDERED" : `TIMEOUT: rendered=${[...seen].join(",") || "none"}`);
process.exit(0);
