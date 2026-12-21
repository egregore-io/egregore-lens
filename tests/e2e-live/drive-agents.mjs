// Interactive driver: message maintainer and maintainer through the REAL UI over CDP.
// Usage: node tests/e2e-live/drive-agents.mjs
import { chromium } from "@playwright/test";

const CDP_URL = process.env.LENS_CDP_URL ?? "http://127.0.0.1:9223";
const SHOT_DIR = "/tmp/lens-drive";
const ts = () => new Date().toISOString().slice(11, 19);

const browser = await chromium.connectOverCDP(CDP_URL);
const page = browser
  .contexts()
  .flatMap((c) => c.pages())
  .find((p) => !p.url().startsWith("devtools://"));
if (!page) throw new Error("no app window");

import { mkdirSync } from "node:fs";
mkdirSync(SHOT_DIR, { recursive: true });
let shot = 0;
const snap = async (tag) => {
  shot += 1;
  const path = `${SHOT_DIR}/${String(shot).padStart(2, "0")}-${tag}.png`;
  await page.screenshot({ path });
  console.log(`SHOT ${path}`);
};

async function messageAgent(name) {
  console.log(`--- ${name} @ ${ts()}`);
  const item = page.getByText(name, { exact: true }).first();
  try {
    await item.click({ timeout: 5000 });
  } catch (e) {
    console.log(`  cannot find '${name}' in UI: ${String(e).slice(0, 120)}`);
    await snap(`missing-${name}`);
    return false;
  }
  await page.waitForTimeout(1500);
  await snap(`open-${name}`);
  const composer = page.getByRole("textbox").last();
  const text = `ws-check ${ts()} — reply with exactly: pong ${name}`;
  try {
    await composer.click({ timeout: 5000 });
    await composer.pressSequentially(text, { delay: 10 });
    await page.keyboard.press("Enter");
  } catch (e) {
    console.log(`  composer interaction failed: ${String(e).slice(0, 160)}`);
    await snap(`composer-fail-${name}`);
    return false;
  }
  // The user sees their message appear.
  try {
    await page.getByText(`pong ${name}`, { exact: false }).first().waitFor({ timeout: 20000 });
    console.log(`  own message rendered`);
  } catch {
    console.log(`  OWN MESSAGE DID NOT RENDER in 20s`);
  }
  await snap(`sent-${name}`);
  return true;
}

await snap("initial");
await messageAgent("maintainer");
await messageAgent("peer");
console.log("DRIVE DONE");
process.exit(0);
