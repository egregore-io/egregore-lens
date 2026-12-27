// The phone page of a finished build opens a chat, also when the phone loses
// its network in the middle of downloading the Nexus files.
// Run before an install, against any finished build:
//   LENS_TEST_DIST=<dist> npm run test:phone-opens-chat
// LENS_TEST_CHROMIUM names a browser when Playwright's own is not installed.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { closePhones, main, openChat, root, startChain } from "./phone-stability-harness.mjs";

const dist = resolve(root, process.env.LENS_TEST_DIST || "dist");
const info = console.info;
console.info = (...args) => { if (!/^lens-/.test(String(args[0]))) info(...args); };

const assets = join(dist, "assets");
const mainFile = readdirSync(assets).find(name => /^main-.*\.js$/.test(name));
const nexusFile = readFileSync(join(assets, mainFile), "utf8")
  .match(/plugins\/lens\.nexus\/ui\/index\.tsx"[^"]{0,60}import\("\.\/([^"]+\.js)"\)/)?.[1];
assert(nexusFile, "Could not find the file of the Nexus plugin in this build");

const chain = await startChain(dist);
const browser = await chromium.launch({ executablePath: process.env.LENS_TEST_CHROMIUM || undefined });
let failed = true;
try {
  const faults = [];
  const { page } = await openChat(browser, chain.relay.origin, { faults });
  console.log("ok - a chat opens on the phone");

  // The next visit finds a new build: its Nexus file is not on the phone yet.
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  await page.evaluate(async file => {
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const key of await cache.keys()) if (key.url.endsWith(file)) await cache.delete(key);
    }
  }, nexusFile);
  chain.relay.requests.length = 0;
  chain.relay.stopHalfway({ test: path => path.endsWith("/" + nexusFile) });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByText(/^Opening Nexus/).waitFor({ timeout: 15000 });
  await main(page).getByText("Latest submission", { exact: true }).waitFor({ timeout: 90000 })
    .catch(() => { throw new Error('The phone stays on "Opening Nexus…" after its network changed during the download'); });
  const asked = chain.relay.requests.filter(request => request.path.endsWith("/" + nexusFile));
  assert.deepEqual(asked.map(request => request.stopped), [true, false]);
  assert.deepEqual(faults, []);
  console.log("ok - a chat opens after the network changed during the download");
  failed = false;
} finally {
  const shots = process.env.LENS_PHONE_STABILITY_SHOTS;
  await closePhones(shots && join(shots, failed ? "phone-opens-chat-failed" : "phone-opens-chat"));
  await browser.close();
  await chain.close();
}
process.exit(0);
