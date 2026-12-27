// Chromium check of the Projects Center in Obsidian Deco, with made-up projects
// (fixtures/projects-center). No application, backend or network.
//
// At 340, 740, 1400 and 2322 px, dark and light: nothing scrolls sideways,
// Today itself never scrolls (only its two parts do), and the first matter's
// answers are in sight. Then the whole way once by keyboard: a thread is read,
// an answer is given and undone, and with little room a project is reached.
//
// Run: timeout 300s node tests/browser/projects-center.mjs
// LENS_SHOT=/path/folder also writes the pictures there.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { chromium } from "playwright";

// LENS_TEST_DIST: a folder the fixture was built into already.
const built = process.env.LENS_TEST_DIST;
const out = built ?? await mkdtemp(join(tmpdir(), "lens-projects-center-"));
const ORIGIN = "http://fixture.invalid";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const shots = process.env.LENS_SHOT;

let browser;
try {
  if (!built) await (await import("./fixtures/projects-center/build.mjs")).buildProjectsCenter(out);
  // The cloth behind the page is drawn by a graphics card only. The pictures ask for one.
  const args = shots ? ["--use-angle=gl-egl", "--ignore-gpu-blocklist", "--enable-gpu"] : [];
  browser = await chromium.launch({ headless: true, timeout: 20_000, args, executablePath: process.env.LENS_CHROMIUM || undefined });
  const open = async (width, height, query = "") => {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(8_000);
    page.faults = [];
    page.on("pageerror", error => page.faults.push(error.message));
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== ORIGIN) return route.abort();
      try {
        const body = await readFile(join(out, decodeURIComponent(url.pathname)));
        return route.fulfill({ status: 200, body, contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream" });
      } catch { return route.fulfill({ status: 404, body: "" }); }
    });
    await page.goto(`${ORIGIN}/index.html${query}`);
    await page.getByRole("heading", { level: 1, name: "Five things need you" }).waitFor();
    await page.getByRole("button", { name: /^Thread, 2 comments/ }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    return page;
  };
  const focused = page => page.evaluate(() => document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent);
  const sideways = page => page.evaluate(() => [...document.querySelectorAll("*")]
    .filter(node => node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(node).overflowX)).map(node => node.className));

  for (const [width, height] of [[340, 747], [740, 924], [1400, 854], [2322, 1254]]) for (const mode of ["dark", "light"]) {
    const page = await open(width, height, `?mode=${mode}`);
    const at = `${width} ${mode}`;
    if (shots) await page.screenshot({ path: join(shots, `${width}-${mode}.png`) });
    assert.deepEqual(await sideways(page), [], `${at}: nothing scrolls sideways`);
    const today = await page.evaluate(() => {
      const box = document.querySelector(".projects-today");
      const answers = document.querySelector(".lens-need :is(.lens-need-answers, .lens-need-actions)").getBoundingClientRect();
      const needs = document.querySelector(".projects-today-needs").getBoundingClientRect();
      const rest = document.querySelector(".projects-today-rest").getBoundingClientRect();
      return { over: box.scrollHeight - box.clientHeight, answers: answers.bottom <= needs.bottom, rest: rest.bottom <= innerHeight && rest.height > 60 };
    });
    assert.ok(today.over <= 1, `${at}: Today fits its page`);
    assert.ok(today.answers, `${at}: the first card's answers are in sight`);
    assert.ok(today.rest, `${at}: what stands beside it is in sight`);
    assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /\b(?:th_|h_|a_|board-)\w+/, `${at}: no stored id is shown`);
    assert.deepEqual(page.faults, []);
    await page.close();
  }

  const wide = await open(1400, 854);
  const cloth = await wide.evaluateHandle(() => document.querySelector(".lens-cloth"));
  await wide.locator("[data-project-open=lantern]").click();
  await wide.getByRole("heading", { level: 1, name: "Lantern" }).waitFor();
  assert.ok(await cloth.evaluate(node => node === document.querySelector(".lens-cloth")), "one cloth lies behind every page");
  await wide.getByRole("navigation", { name: "Projects" }).getByRole("button", { name: /^Today/ }).click();
  await wide.getByRole("button", { name: /^Thread, 2 comments/ }).press("Enter");
  await wide.getByRole("textbox", { name: "Comment on TH-1" }).waitFor();
  await wide.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");
  await wide.keyboard.press("Escape");
  assert.match(await focused(wide), /^Thread, 2 comments/, "Escape closes the thread and goes back to its button");
  await wide.getByRole("button", { name: /^The open ones/ }).press("Enter");
  await wide.getByRole("heading", { level: 1, name: "Four things need you" }).waitFor();
  await wide.waitForFunction(() => document.activeElement?.textContent === "Undo");
  await wide.keyboard.press("Enter");
  await wide.getByRole("heading", { level: 1, name: "Five things need you" }).waitFor();
  assert.deepEqual(wide.faults, []);

  const narrow = await open(340, 747);
  await narrow.getByRole("button", { name: "Projects", exact: true }).click();
  await narrow.getByRole("navigation", { name: "Projects" }).getByRole("button", { name: /^Lantern/ }).click();
  await narrow.getByRole("heading", { level: 1, name: "Lantern" }).waitFor();
  assert.deepEqual(await sideways(narrow), [], "a project's page never scrolls sideways");
  await narrow.getByRole("button", { name: "Today", exact: true }).click();
  await narrow.getByRole("searchbox").fill("harb");
  await narrow.getByRole("navigation", { name: "Projects" }).getByRole("button", { name: /^Harbor/ }).waitFor();
  assert.deepEqual(narrow.faults, []);
  console.log("projects center: passed");
} finally {
  await browser?.close();
  if (!built) await rm(out, { recursive: true, force: true });
}
