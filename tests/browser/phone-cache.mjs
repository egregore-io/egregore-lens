import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";

const server = await createServer({ configFile: false, server: { host: "127.0.0.1", port: 0 }, optimizeDeps: { noDiscovery: true } });
const browser = await chromium.launch();
try {
  await server.listen();
  const page = await browser.newPage();
  await page.route("**/fixture", route => route.fulfill({ contentType: "text/html", body: "<main></main>" }));
  await page.goto(server.resolvedUrls.local[0] + "fixture");
  const open = key => page.evaluate(async key => {
    const m = window.cache = await import("/src/lib/phoneCache.ts");
    await m.activatePhoneCache(key.repeat(64));
    return m.phoneRead("private-lane");
  }, key);
  assert.equal(await open("a"), undefined);
  await page.evaluate(async () => {
    await cache.phoneWrite("private-lane", { body: "private-text" });
    await cache.phoneWrite("lens.nexus.fleetStatusCache.v1", "fleet");
  });
  const records = () => page.evaluate(async () => {
    const db = await new Promise(r => { const req = indexedDB.open("lens-phone-v1"); req.onsuccess = () => r(req.result); });
    const values = await new Promise(r => {
      const req = db.transaction("rows").objectStore("rows").getAll();
      req.onsuccess = () => r(req.result);
    });
    db.close();
    return values;
  });
  assert.equal((await records()).length, 2);
  assert.doesNotMatch(JSON.stringify(await records()), /private-|fleet|a{64}/);
  await page.reload();
  assert.deepEqual(await open("a"), { body: "private-text" });
  assert.equal(await page.evaluate(() => cache.phoneStorage.getItem("lens.nexus.fleetStatusCache.v1")), "fleet");
  await page.reload();
  assert.equal(await open("b"), undefined);
  assert.deepEqual(await records(), []);
  await page.evaluate(async () => {
    cache.subscribePhoneCacheReset(() => { throw Error("unmounted extension"); });
    cache.subscribePhoneCacheReset(() => { window.wasReset = true; });
    const pending = cache.phoneWrite("stale", "private-text");
    await cache.wipePhoneCache();
    await pending;
    cache.phoneStorage.setItem("stale", "late");
  });
  assert.equal(await page.evaluate(() => window.wasReset), true);
  assert.equal(await page.evaluate(() => cache.phoneStorage.getItem("stale")), null);
  assert.deepEqual(await records(), []);
  console.log("Phone cache: same-owner hydration, owner change, wipe and late writes passed");
} finally {
  await browser.close();
  await server.close();
}
