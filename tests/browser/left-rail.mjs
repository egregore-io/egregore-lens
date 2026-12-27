// The left rail in the built app, with made-up data and no Nexus: pictures in three window sizes, a press on every control, and how smooth it is.
// Run: LENS_TEST_DIST=dist node tests/browser/left-rail.mjs   Optional: LENS_RAIL_SHOTS=<dir>, LENS_CHROMIUM=<path>, LENS_PLAYWRIGHT=<package folder>
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startRailFixtureServer } from "./workspace-rail-layout-gate.mjs";
import { arrangedBefore, buildLeftRailFixture } from "./fixtures/left-rail/data.mjs";

const { chromium } = process.env.LENS_PLAYWRIGHT ? createRequire(process.env.LENS_PLAYWRIGHT)("playwright") : await import("playwright");
const shots = process.env.LENS_RAIL_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
const RAIL = '[data-testid="merged-rail"]';
const browser = await chromium.launch(process.env.LENS_CHROMIUM ? { executablePath: process.env.LENS_CHROMIUM } : {});
const failed = [];
const step = async (name, run) => {
  try { await run(); console.log(`pass ${name}`); } catch (error) { failed.push(name); console.log(`FAIL ${name}: ${String(error.message).split("\n").slice(0, 6).join(" | ")}`); }
};

async function open(server, { width, height, storage }) {
  const context = await browser.newContext({ viewport: { width, height } });
  await context.addCookies([server.cookie]);
  await context.addInitScript((entries) => {
    if (window.top !== window || localStorage.getItem("left-rail-seeded")) return;
    for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
    localStorage.setItem("left-rail-seeded", "1");
  }, storage);
  // Over the network Lens takes a browser for a phone; here it stands for the window on the computer.
  await context.addInitScript(() => {
    const root = () => document.documentElement;
    const calm = () => root()?.removeAttribute("data-lens-mobile");
    new MutationObserver(calm).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-lens-mobile"] });
  });
  const page = await context.newPage();
  page.errors = [];
  page.on("pageerror", (error) => page.errors.push(error.message));
  await page.goto(`${server.origin}/lens/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('.lens-tiled-rail .nx-sess-row', { timeout: 30000 });
  await page.waitForTimeout(1500);
  // A new home begins with the rail folded.
  if (width >= 1000 && !(await page.locator(RAIL).count())) await page.locator('button[aria-label="Expand rail"]').click();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1200);
  return page;
}
const still = (page) => page.waitForTimeout(420);
async function picture(page, name) {
  if (!shots) return;
  await page.mouse.move(700, 5);
  await still(page);
  const box = await page.locator(".lens-tiled-rail").boundingBox();
  await page.screenshot({ path: join(shots, `${name}.png`), clip: box });
}
const text = (page, selector) => page.locator(selector).allInnerTexts();
const halves = (page) => page.evaluate(() => [...document.querySelectorAll(".lens-lr-two button")].filter((button) => !button.hasAttribute("aria-hidden")).map((button) => `${button.innerText.trim()}${button.getAttribute("aria-pressed") === "true" ? "*" : ""}`));
const icon = (page, name) => page.locator(`.lens-lr-icon[aria-label="${name}"]`);
/** The longest frame while something happens, and how many were longer than 50 ms. */
async function frames(page, run, ms = 700) {
  await page.evaluate(() => {
    const seen = (window.seenFrames = []);
    let last = performance.now();
    window.stopFrames = false;
    const tick = (now) => { seen.push(now - last); last = now; if (!window.stopFrames) requestAnimationFrame(tick); };
    requestAnimationFrame((now) => { last = now; requestAnimationFrame(tick); });
  });
  await run();
  await page.waitForTimeout(ms);
  return page.evaluate(() => { window.stopFrames = true; const all = window.seenFrames; return { longest: +Math.max(...all).toFixed(1), over50: all.filter((time) => time > 50).length, frames: all.length }; });
}

const ordinary = await startRailFixtureServer(process.env.LENS_TEST_DIST || "dist", buildLeftRailFixture());
const plenty = await startRailFixtureServer(process.env.LENS_TEST_DIST || "dist", buildLeftRailFixture({ agents: 143, channels: 24, projects: 66 }));
try {
  for (const [width, height] of [[1500, 1100], [2337, 1285], [895, 590]]) {
    const page = await open(ordinary, { width, height, storage: arrangedBefore() });
    const narrow = width < 1000;
    if (narrow) { await picture(page, `folded-${width}`); }
    const unfold = async () => { if (narrow && !(await page.locator(RAIL).count())) { await page.locator('button[aria-label="Expand rail"]').click(); await page.waitForTimeout(700); } };
    const go = async (name) => {
      if (narrow) { await page.locator(`.lens-lr-icon[aria-label="${name}"]`).first().click(); await page.waitForTimeout(900); await unfold(); } else await icon(page, name).click();
      await page.waitForTimeout(900);
    };
    await step(`${width} pictures`, async () => {
      await unfold();
      if (!narrow) { await page.locator(".nx-sess-open").nth(1).click(); await page.waitForTimeout(1200); }
      await unfold();
      await picture(page, `chat-${width}`);
      if (shots && !narrow) await page.screenshot({ path: join(shots, `full-${width}.png`) });
      await go("Action Board");
      await picture(page, `board-${width}`);
      await page.locator(".lens-lr-pull").click(); await still(page);
      await picture(page, `board-open-${width}`);
      await page.locator(".lens-lr-more").click(); await still(page);
      await picture(page, `board-more-${width}`);
      await page.locator(".lens-lr-pull").click(); await still(page);
      if (narrow) { await page.mouse.click(860, 300); await still(page); }
      for (const name of ["Agents", "Jobs", "Projects", "Files"]) { await go(name); await picture(page, `${name.toLowerCase()}-${width}`); }
      if (narrow) return;
      await page.locator('.lens-lr-two button').first().click(); await still(page);
      await page.locator('.lens-lr-group[data-group="projects"] .lens-lr-row').first().click(); await page.waitForTimeout(1200);
      await picture(page, `project-${width}`);
      if (shots) await page.screenshot({ path: join(shots, `full-project-${width}.png`) });
      await page.locator(".lens-lr-settings").click(); await page.waitForTimeout(1200);
      await picture(page, `settings-${width}`);
      if (shots) await page.screenshot({ path: join(shots, `full-settings-${width}.png`) });
      await page.locator('.lens-lr-two button').first().click(); await still(page);
      await page.locator(".lens-lr-edit").click(); await still(page);
      await picture(page, `edit-${width}`);
      await page.getByRole("button", { name: "Done", exact: true }).click();
      await page.locator('button[aria-label="Collapse rail"]').click(); await page.waitForTimeout(700);
      await picture(page, `folded-${width}`);
    });
    await step(`${width} no errors`, async () => assert.deepEqual(page.errors, []));
    await page.context().close();
  }

  const page = await open(ordinary, { width: 1500, height: 1100, storage: arrangedBefore() });
  await step("a chat has only the Workspace", async () => {
    await page.locator(".nx-sess-open").nth(1).click(); await page.waitForTimeout(1000);
    assert.deepEqual(await halves(page), ["Workspace*"]);
    assert.deepEqual((await text(page, ".lens-lr-group .lens-lr-fold")).map((name) => name.replace(/\s*\d+$/, "").trim()), ["Pinned", "Everybody else", "Channels", "Projects"]);
  });
  await step("every window brings its half, and the Workspace comes back where it was", async () => {
    const roll = page.locator('.lens-lr-roll[data-half="workspace"]');
    await roll.evaluate((element) => { element.scrollTop = 260; });
    await icon(page, "Action Board").click(); await page.waitForTimeout(900);
    assert.deepEqual(await halves(page), ["Workspace", "Action Board*"]);
    await page.locator(".lens-lr-two button").first().click(); await still(page);
    assert.equal(await roll.evaluate((element) => element.scrollTop), 260);
    await icon(page, "Jobs").click(); await page.waitForTimeout(900);
    assert.deepEqual(await halves(page), ["Workspace", "Jobs*"]);
    await icon(page, "Agents").click(); await page.waitForTimeout(900);
    assert.deepEqual(await halves(page), ["Workspace", "Agents*"]);
    await icon(page, "Files").click(); await page.waitForTimeout(1200);
    assert.deepEqual(await halves(page), ["Workspace", "Files*"]);
    await page.locator(".lens-lr-settings").click(); await page.waitForTimeout(900);
    assert.deepEqual(await halves(page), ["Workspace", "Settings*"]);
    await page.locator(".lens-lr-two button").first().click(); await still(page);
    assert.equal(await roll.evaluate((element) => element.scrollTop), 260);
  });
  await step("the lists of a half change its page", async () => {
    await icon(page, "Jobs").click(); await page.waitForTimeout(700);
    await page.locator('.lens-lr-lines button[title="Scheduled"]').click(); await still(page);
    assert.equal(await page.locator('.lens-lr-lines button[aria-current="page"]').innerText().then((name) => name.split("\n")[0]), "Scheduled");
    await icon(page, "Agents").click(); await page.waitForTimeout(700);
    await page.locator('.lens-lr-lines button[title="Working now"]').click(); await still(page);
    assert.match(await page.locator('[data-testid="nexus-agents-list"] h3').first().innerText(), /Working now/);
    await icon(page, "Action Board").click(); await page.waitForTimeout(700);
    await page.locator(".lens-board-rail-item", { hasText: "Inbox" }).click(); await still(page);
    assert.match(await page.locator('.lens-board-rail-item[data-active="true"]').first().innerText(), /Inbox/);
    await page.locator(".lens-lr-settings").click(); await page.waitForTimeout(700);
    assert.equal(await page.locator(".lens-page-side").count(), 0);
    await page.locator(".lens-lr-lines .lens-lr-row").nth(1).click(); await still(page);
    assert.equal(await page.locator('.lens-lr-lines .lens-lr-row[aria-current]').count(), 1);
  });
  await step("the drawer opens and shuts, its button stays, and it stays as it was left", async () => {
    const button = page.locator(".lens-lr-pull");
    const before = await button.boundingBox();
    await button.click(); await still(page);
    const names = await text(page, ".lens-lr-names .lens-lr-row > span");
    assert.deepEqual(names, ["Agents", "Jobs", "Action Board", "Projects", "Files", "More"]);
    const after = await button.boundingBox();
    assert.equal(Math.round(after.x + after.width), Math.round(before.x + before.width));
    assert.equal(Math.round(after.y), Math.round(before.y));
    await page.locator('.lens-lr-names [title="Jobs"]').click(); await page.waitForTimeout(600);
    assert.equal(await button.getAttribute("aria-expanded"), "true");
    await page.reload(); await page.waitForSelector(".lens-lr-names .lens-lr-row"); await page.waitForTimeout(1500);
    assert.equal(await button.getAttribute("aria-expanded"), "true");
  });
  await step("More: search, suggestion, plus and tick, undo, arrange, drag", async () => {
    await page.locator(".lens-lr-more").click(); await still(page);
    assert.match(await page.locator(".lens-lr-tip").innerText(), /You opened Browser 37 times in 30 days, and Jobs/);
    await page.locator('.lens-lr-find input[aria-label="Find a page"]').fill("libr");
    assert.deepEqual(await text(page, ".lens-lr-choice .lens-lr-row > span"), ["Libraries"]);
    await page.locator('.lens-lr-find input[aria-label="Find a page"]').fill("");
    await page.getByRole("button", { name: "Swap them" }).click(); await still(page);
    const inside = () => page.evaluate(() => JSON.parse(localStorage.getItem("lens.left-rail.v1")).pages);
    assert.equal((await inside())[1], "browser");
    await page.getByRole("button", { name: "Undo" }).click(); await still(page);
    assert.equal((await inside())[1], "extension:lens.nexus:nexus-jobs");
    await page.getByRole("button", { name: "Not now" }).click(); await still(page);
    assert.equal(await page.locator(".lens-lr-tip").count(), 0);
    await page.locator('.lens-lr-choice').first().hover();
    await page.getByRole("button", { name: "Put Browser into the rail" }).click(); await still(page);
    assert.equal((await inside()).at(-1), "browser");
    await page.locator('.lens-lr-choice [data-page="browser"]').dragTo(page.locator('.lens-lr-choice [data-page="files"]')); await still(page);
    assert.deepEqual((await inside()).slice(-2), ["browser", "files"]);
    await page.getByRole("button", { name: "Arrange by use" }).click(); await still(page);
    assert.deepEqual((await inside()).slice(0, 3), ["extension:lens.nexus:nexus-agents", "extension:lens.action-board:action-board", "browser"]);
    await page.getByRole("button", { name: "Take Browser out of the rail" }).click(); await still(page);
    assert(!(await inside()).includes("browser"));
    await page.locator('.lens-lr-find input[aria-label="Find a page"]').press("Escape"); await still(page);
    assert.equal(await page.locator(".lens-lr-every").count(), 0);
    await page.locator(".lens-lr-pull").click(); await still(page);
  });
  await step("the lines of agents and channels keep their tools", async () => {
    await page.locator(".lens-lr-two button").first().click(); await still(page);
    await page.locator('.lens-lr-roll[data-half="workspace"]').evaluate((element) => { element.scrollTop = 0; });
    const row = page.locator('.lens-lr-group[data-group="pinned"] .nx-sess-row').nth(3);
    await row.hover();
    await row.getByRole("button", { name: "Unpin" }).click(); await still(page);
    assert.equal(await page.locator('.lens-lr-group[data-group="pinned"] .nx-sess-row').count(), 5);
    const other = page.locator('.lens-lr-group[data-group="rest"] .nx-sess-row').first();
    await other.locator(".nx-sess-open").click({ button: "right" }); await still(page);
    assert((await page.locator('[role="menuitem"]').count()) > 4);
    await page.keyboard.press("Escape");
    await page.locator('.nx-chan-row').first().click({ button: "right" }); await still(page);
    assert((await page.locator('.nx-menu [role="menuitem"]').count()) > 3);
    await page.keyboard.press("Escape");
    await page.locator('.lens-lr-group[data-group="channels"] .lens-lr-heading').hover();
    await page.locator('button[aria-label="New channel"]').click(); await still(page);
    assert((await page.locator("[role=dialog]").count()) > 0);
    await page.keyboard.press("Escape"); await still(page);
    const close = page.locator('[role="dialog"] button[aria-label="Close"], [role="dialog"] button:has-text("Cancel")').first();
    if (await close.count()) await close.click();
    await still(page);
  });
  await step("groups fold, sections are chosen, and both are kept", async () => {
    await page.locator('.lens-lr-group[data-group="channels"] .lens-lr-fold').click(); await still(page);
    assert.equal(await page.locator(".nx-chan-item").count(), 0);
    await page.locator(".lens-lr-edit").click(); await still(page);
    await page.getByRole("switch", { name: "Projects" }).click();
    await page.getByRole("button", { name: "Done", exact: true }).click(); await still(page);
    await page.reload(); await page.waitForSelector(`${RAIL} .nx-sess-row`, { state: "attached" }); await page.waitForTimeout(1500);
    if (!(await page.locator('.lens-lr-two[data-tab]').count() === 0)) await page.locator(".lens-lr-two button").first().click();
    assert.equal(await page.locator('.lens-lr-group[data-group="projects"]').count(), 0);
    assert.equal(await page.locator(".nx-chan-item").count(), 0);
  });
  await step("every chosen account has its own small meter side by side, and a press opens them all", async () => {
    const meters = page.locator(".lens-nexus-usage-strip .lens-rl-meter");
    assert.equal(await meters.count(), 3);
    const boxes = await meters.evaluateAll((all) => all.map((one) => one.getBoundingClientRect().top));
    assert.equal(new Set(boxes.map(Math.round)).size, 1, "the meters stand below one another");
    await picture(page, "meters-1500");
    await page.locator(".lens-nexus-usage-strip .lens-rl-usage").click(); await still(page);
    assert((await page.locator("[role=dialog]").count()) > 0);
    await page.keyboard.press("Escape");
  });
  await step("folded: faces and pages, and the way back", async () => {
    await page.locator('button[aria-label="Collapse rail"]').click(); await page.waitForTimeout(700);
    const box = await page.locator('[data-testid="rail-spine"]').boundingBox();
    assert.equal(Math.round(box.width), 60);
    assert((await page.locator('[data-testid="rail-spine"] .nx-agent-ident-wrap').count()) > 5);
    await icon(page, "Action Board").click(); await page.waitForTimeout(700);
    await page.locator('.lens-lr-icon[aria-label="All pages"]').click(); await page.waitForTimeout(900);
    assert.equal(await page.locator(".lens-lr-every").count(), 1);
  });
  await step("no errors", async () => assert.deepEqual(page.errors, []));
  await page.context().close();

  const crowd = await open(plenty, { width: 1500, height: 1100, storage: arrangedBefore({ pinned: 20 }) });
  await step("many: capped, and searched", async () => {
    await crowd.locator(".nx-sess-open").nth(1).click(); await crowd.waitForTimeout(1000);
    await picture(crowd, "many-1500");
    assert.equal(await crowd.locator('.lens-lr-group[data-group="pinned"] .nx-sess-row').count(), 8);
    assert.equal(await crowd.locator('.lens-lr-group[data-group="rest"] .nx-sess-row').count(), 10);
    assert.match(await crowd.locator('.lens-lr-group[data-group="pinned"] .lens-lr-rest').innerText(), /12 more pinned/);
    const field = crowd.locator('.lens-lr-roll[data-half="workspace"] .lens-lr-find input');
    await field.fill("wade"); await still(crowd);
    assert((await text(crowd, ".nx-sess-title-name")).every((name) => /wade/i.test(name)));
    await icon(crowd, "Jobs").click(); await crowd.waitForTimeout(700);
    await crowd.locator(".lens-lr-two button").first().click(); await still(crowd);
    assert.equal(await field.inputValue(), "wade");
    await field.fill("nobody at all"); await still(crowd);
    assert(await crowd.locator(".lens-lr-none").isVisible());
    await field.fill("");
    await icon(crowd, "All pages").click(); await still(crowd);
    await picture(crowd, "many-more-1500");
    await crowd.locator(".lens-lr-pull").click(); await still(crowd);
  });
  await step("how smooth", async () => {
    const numbers = {};
    numbers["idle"] = await frames(crowd, async () => {});
    for (const name of ["Action Board", "Jobs", "Agents", "Files", "Projects"]) { await icon(crowd, name).click(); await crowd.waitForTimeout(900); }
    for (const name of ["Action Board", "Jobs", "Agents", "Files", "Projects"]) numbers[`to ${name}`] = await frames(crowd, () => icon(crowd, name).click());
    numbers["to the Workspace"] = await frames(crowd, () => crowd.locator(".lens-lr-two button").first().click());
    numbers["and back to the window"] = await frames(crowd, () => crowd.locator(".lens-lr-two button").nth(1).click());
    numbers["drawer up"] = await frames(crowd, () => crowd.locator(".lens-lr-pull").click());
    numbers["drawer down"] = await frames(crowd, () => crowd.locator(".lens-lr-pull").click());
    await crowd.locator(".lens-lr-two button").first().click(); await still(crowd);
    for (let press = 0; press < 4; press += 1) {
      const more = crowd.locator('.lens-lr-group[data-group="rest"] .lens-lr-rest');
      if (!/more/.test(await more.innerText())) break;
      numbers[`40 more, press ${press + 1}`] = await frames(crowd, () => more.click());
    }
    const shown = await crowd.locator('.lens-lr-roll[data-half="workspace"] .nx-sess-row').count();
    const box = await crowd.locator('.lens-lr-roll[data-half="workspace"]').boundingBox();
    await crowd.mouse.move(box.x + 100, box.y + 200);
    numbers[`scrolling ${shown} agents`] = await frames(crowd, async () => { for (let i = 0; i < 40; i += 1) { await crowd.mouse.wheel(0, 120); await crowd.waitForTimeout(16); } }, 300);
    console.table(numbers);
  });
  await step("many: no errors", async () => assert.deepEqual(crowd.errors, []));
} finally {
  await browser.close();
  await ordinary.close();
  await plenty.close();
}
if (failed.length) { console.log(`${failed.length} failed: ${failed.join("; ")}`); process.exitCode = 1; }
