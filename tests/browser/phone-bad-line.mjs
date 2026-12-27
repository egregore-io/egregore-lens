// A finished build over a slow line that loses packets, with a chat and a board of the size people really have.
// What the phone shows, and when; what was sent to it, by command; which files it asked for twice.
//   LINE   what tc netem gets, for example "delay 80ms loss 3% rate 264kbit"
//   FILES  "missing": the phone has the page's worker but none of its files. Otherwise it has them.
//   DATA   "kept": the phone still has what an earlier visit read. Otherwise nothing.
//   LIMIT  seconds until the chat has to be on the screen; without it the run only reports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { main, openChat, root, startChain, trafficTable } from "./phone-stability-harness.mjs";

console.info = () => {};
const line = process.env.LINE || "delay 80ms loss 3% rate 264kbit";
const limit = Number(process.env.LIMIT || 0), patience = limit || Number(process.env.WAIT || 330);
const chain = await startChain(resolve(root, process.env.LENS_TEST_DIST || "dist"), { heavy: true, heartbeat: 60_000 });
const browser = await chromium.launch({ executablePath: process.env.LENS_TEST_CHROMIUM || undefined });
const faults = [];
const { page } = await openChat(browser, chain.relay.origin, { faults });
await page.waitForFunction(() => navigator.serviceWorker.controller);
// The very first visit runs without the page's worker: only a second one leaves the first files on the phone.
await page.reload();
await main(page).getByText("Latest submission", { exact: true }).waitFor({ timeout: 30_000 });
// Everything the first visit leaves behind has arrived, also what waits until the chat is there.
await page.waitForTimeout(8000);
const cdp = await page.context().newCDPSession(page);
if (process.env.FILES === "missing") {
  await page.evaluate(async () => { for (const name of await caches.keys()) await caches.delete(name); });
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
}
if (process.env.DATA !== "kept") await cdp.send("Storage.clearDataForOrigin", { origin: chain.relay.origin, storageTypes: "indexeddb" });
chain.relay.requests.length = 0;
const { traffic, requests, cuts } = chain.relay;
execFileSync("tc", ["qdisc", "add", "dev", "lo", "root", "netem", ...line.split(" ")]);
const from = Date.now(), seconds = () => Math.round((Date.now() - from) / 1000);
page.reload({ waitUntil: "commit", timeout: 300_000 }).catch(error => console.log(seconds(), "reload", String(error).slice(0, 100)));
let was = "", opened = 0;
while (seconds() < patience && !opened) {
  await new Promise(resolve => setTimeout(resolve, 500));
  const now = await Promise.race([
    page.evaluate(() => [document.querySelector(".lens-connection:not([hidden])")?.innerText, document.querySelector("[role=main], main")?.innerText || document.body?.innerText]
      .filter(Boolean).join(" | ").replace(/\s+/g, " ").slice(0, 130)).catch(() => "(no page yet)"),
    new Promise(resolve => setTimeout(() => resolve("(page does not answer)"), 3000))]);
  if (now !== was) console.log(seconds() + "s", JSON.stringify(was = now));
  if (await main(page).getByText("Latest submission", { exact: true }).isVisible().catch(() => false)) opened = Date.now();
}
const sum = rows => rows.reduce((all, row) => all + row.bytes, 0);
const shown = () => (opened ? sum(traffic.filter(row => row.at >= from && row.at <= opened)) : 0);
console.log(opened ? `OPEN after ${((opened - from) / 1000).toFixed(1)}s` : `NOT OPEN after ${seconds()}s`, "| line:", line, "| cuts:", cuts.length);
console.log("bytes handed to the line before the chat was there:", shown());
await new Promise(resolve => setTimeout(resolve, Number(process.env.AFTER ?? 20) * 1000));
console.log("bytes in all:", sum(traffic.filter(row => row.at >= from)));
for (const row of trafficTable(traffic, from).slice(0, 14)) console.log(String(row.bytes).padStart(9), String(row.times).padStart(3) + "x", row.name, `first after ${row.first} ms`);
const again = Object.entries(Object.groupBy(requests, ({ path }) => path.split("/").at(-1))).filter(([name, all]) => name && all.length > 1).map(([name, all]) => name + " " + all.length + "x");
console.log("files asked for:", requests.length, requests.map(({ path, bytes }) => path.split("/").at(-1) + " " + Math.round((bytes ?? 0) / 1000) + "k").join(", "), "| more than once:", again.join(", ") || "none", "| faults:", faults.slice(0, 4));
execFileSync("tc", ["qdisc", "del", "dev", "lo", "root"]);
if (limit) {
  assert(opened, `The chat was not on the screen after ${limit} s`);
  assert.deepEqual(again, [], "A file that was only slow was asked for again");
}
process.exit(0);
