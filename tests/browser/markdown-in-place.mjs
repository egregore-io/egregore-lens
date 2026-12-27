// Chromium check of Markdown written in place: the real Files viewer with its
// bar over a small disk, driven by real key presses, a real pointer and an
// input method. Marks, tables, borders, check boxes, saving, Vim and size.
//
// Run: node tests/browser/markdown-in-place.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../", import.meta.url));
const built = process.env.LENS_FIXTURE_DIST;
const out = process.argv[2] === "--build" ? process.argv[3] : built ?? await mkdtemp(join(tmpdir(), "lens-markdown-in-place-"));
const shots = process.env.LENS_SHOTS;
const only = process.env.LENS_ONLY;
const ORIGIN = "http://fixture.invalid";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

if (process.argv[2] === "--build") {
  const { build } = await import("vite");
  const { default: react } = await import("@vitejs/plugin-react");
  await build({
    configFile: false,
    root: join(root, "tests/browser/fixtures/markdown-in-place"),
    base: "./",
    logLevel: "error",
    plugins: [react()],
    resolve: {
      alias: {
        "@lens/plugin": join(root, "src/plugin/index.ts"),
        "lucide-react": join(root, "src/ui/design/icons/lensIcons.ts"),
        "lucide-stock": join(root, "node_modules/lucide-react/dist/esm/lucide-react.mjs"),
        "@": join(root, "src"),
      },
      dedupe: ["react", "react-dom", "@codemirror/state", "@codemirror/view", "@codemirror/language", "@lezer/common", "@lezer/highlight"],
    },
    define: { __LENS_VERSION__: '"fixture"', __LENS_EDITOR_PREVIEW__: "false", __LENS_EGREGORE_CHAT__: "false", __LENS_PANE_SPLITTING__: "true" },
    build: { outDir: out, emptyOutDir: true, minify: false, reportCompressedSize: false, chunkSizeWarningLimit: 1e9 },
  });
  process.exit(0);
}

const failures = [];
let checks = 0;
let browser;

async function open(query = "", viewport = { width: 1000, height: 950 }) {
  const page = await browser.newPage({ viewport });
  page.setDefaultTimeout(8_000);
  page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    try {
      return await route.fulfill({
        body: await readFile(join(out, decodeURIComponent(url.pathname))),
        contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream",
      });
    } catch {
      return route.fulfill({ status: 404, body: "" });
    }
  });
  await page.goto(`${ORIGIN}/index.html${query}`);
  await page.locator(".cm-content, .markdown-file-preview").first().waitFor();
  await page.waitForTimeout(250);
  return page;
}

async function check(name, run, query, viewport) {
  if (only && !name.includes(only)) return;
  checks += 1;
  const page = await open(query, viewport);
  try {
    await run(page);
  } catch (error) {
    failures.push(`${name}: ${error.message.split("\n").slice(0, 6).join(" | ")}`);
    if (shots) await page.screenshot({ path: join(shots, `failed-${checks}.png`) });
  }
  await page.close();
}

const text = (page) => page.evaluate(() => window.editor().state.doc.toString());
const line = (page, words) => page.locator(".lens-md-written > .cm-scroller > .cm-content > .cm-line", { hasText: words }).first();
const lineText = (page, words) => line(page, words).evaluate((node) => node.innerText.replace(/\u200b/g, ""));
const cell = (page, row, column) => page.locator(".lens-md-table tr").nth(row).locator("th, td").nth(column);
const settle = (page) => page.waitForTimeout(80);
const placeAt = (page, words, offset = 0) => page.evaluate(([find, by]) => {
  const view = window.editor();
  view.focus();
  view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf(find) + by }, scrollIntoView: true });
}, [words, offset]);

try {
  // The build takes about 2 GB, more than Node allows itself on some machines.
  // It has a process of its own, so nothing of it is held while the browser runs.
  if (!built) execFileSync(process.execPath, ["--max-old-space-size=4096", fileURLToPath(import.meta.url), "--build", out], { stdio: "inherit" });
  if (shots) await mkdir(shots, { recursive: true });
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });

  await check("opening shows finished text and begins nothing", async (page) => {
    assert.equal(await lineText(page, "Release notes"), "Release notes");
    assert.ok(!(await lineText(page, "Every part")).includes("*"));
    assert.equal(await page.evaluate(() => window.disk.opens), 0);
  });

  await check("a click into bold text shows its marks and no others", async (page) => {
    await line(page, "Every part").getByText("new look").click();
    await settle(page);
    const shown = await lineText(page, "Every part");
    assert.ok(shown.includes("**new look**"), shown);
    assert.ok(!shown.includes("*stands*"), shown);
    await line(page, "Rules that hold").click();
    await settle(page);
    assert.equal(await lineText(page, "Rules that hold"), "## Rules that hold everywhere");
    assert.ok(!(await lineText(page, "Every part")).includes("**"));
  });

  await check("arrow keys go through hidden marks one place at a time", async (page) => {
    await placeAt(page, "**new look**", -1);
    const places = [];
    for (let i = 0; i < 13; i += 1) {
      await page.keyboard.press("ArrowRight");
      places.push(await page.evaluate(() => window.editor().state.selection.main.head));
    }
    assert.deepEqual(places, places.map((_, i) => places[0] + i));
    await page.keyboard.type("!");
    assert.ok((await text(page)).includes("**new look**! of"), "typed behind the marks");
  });

  await check("letters typed at every speed all arrive in the edit they begin", async (page) => {
    for (const delay of [0, 3, 7, 11, 16, 23]) {
      const words = ` ${"abcdefghijklmnop ".repeat(2)}${delay}.`;
      await placeAt(page, "Write here.", 11);
      await page.keyboard.type(words, { delay });
      await page.keyboard.press("Control+s");
      await page.keyboard.type("Go on.");
      await page.keyboard.press("Control+s");
      await page.waitForFunction((typed) => window.disk.text.includes(`Write here.${typed}`), `${words}Go on.`);
      await settle(page);
    }
  });

  await check("the end and the beginning of a line are outside marks one does not see", async (page) => {
    const before = await text(page);
    await placeAt(page, "Write here.", 0);
    await page.keyboard.type("**one** and *two*");
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await line(page, "one and").getByText("and").click();
    await page.keyboard.press("Home");
    await page.keyboard.type("?");
    assert.equal(await text(page), before.replace("Write here.", "?**one** and *two*!\nWrite here."));
    await cell(page, 2, 1).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" soon");
    assert.ok((await text(page)).includes("| **To build** soon |"), await text(page));
  });

  await check("typing begins one edit, every letter arrives, and Save writes only that", async (page) => {
    const before = await text(page);
    await page.evaluate(() => {
      window.alerts = 0;
      new MutationObserver(() => { window.alerts += document.querySelectorAll("[role=alert]").length; })
        .observe(document.body, { childList: true, subtree: true });
    });
    await line(page, "Write here.").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" And on, without waiting.", { delay: 5 });
    await page.keyboard.press("Control+s");
    await page.waitForFunction(() => window.disk.saves.length === 1);
    assert.equal(await page.evaluate(() => window.disk.text), before.replace("Write here.", "Write here. And on, without waiting."));
    assert.equal(await page.evaluate(() => window.disk.opens), 1);
    assert.equal(await page.evaluate(() => window.alerts), 0, "no notice comes and goes with the first letter");
    await page.keyboard.type("!");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForFunction(() => window.disk.saves.length === 2);
    assert.ok((await page.evaluate(() => window.disk.text)).includes("waiting.!"));
    await settle(page);
    await page.keyboard.press("Control+z");
    assert.ok(!(await text(page)).includes("waiting.!"), "undo reaches back over a save");
  });

  await check("selecting with the pointer keeps the text still and copies Markdown", async (page) => {
    const words = await line(page, "Every part").getByText("new look").boundingBox();
    await page.mouse.move(words.x - 30, words.y + 8);
    await page.mouse.down();
    await page.mouse.move(words.x + words.width + 40, words.y + 8, { steps: 8 });
    assert.ok(!(await lineText(page, "Every part")).includes("**"), "marks wait for the pointer");
    await page.mouse.up();
    await settle(page);
    assert.ok((await lineText(page, "Every part")).includes("**new look**"));
    const chosen = await page.evaluate(() => { const { state } = window.editor(); return state.sliceDoc(state.selection.main.from, state.selection.main.to); });
    assert.ok(chosen.includes("**new look**"), chosen);
  });

  await check("a check box is ticked by click and by Space, as one step", async (page) => {
    const before = await text(page);
    await page.evaluate(() => window.editor().scrollDOM.scrollTo(0, 1e6));
    await settle(page);
    await page.getByRole("checkbox", { name: "This editor" }).click();
    assert.equal(await text(page), before.replace("- [ ] This editor", "- [x] This editor"));
    await page.getByRole("checkbox", { name: "The composer" }).focus();
    await page.keyboard.press("Space");
    assert.ok((await text(page)).includes("- [x] The composer"));
    await line(page, "Write here.").click();
    await page.keyboard.press("Control+z");
    await page.keyboard.press("Control+z");
    assert.equal(await text(page), before);
  });

  await check("cells are written in place, Tab goes on and adds a row", async (page) => {
    const before = await text(page);
    const height = async () => Math.round((await cell(page, 2, 1).boundingBox()).height);
    const shut = await height();
    await cell(page, 2, 1).click();
    assert.equal(await height(), shut, "a cell keeps its height when it is written in");
    await cell(page, 1, 1).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" | now \\");
    assert.equal(await text(page), before.replace("| In use |", "| In use \\| now \\ |"));
    await page.keyboard.press("Tab");
    await page.keyboard.type("Dee");
    assert.ok((await text(page)).includes("now \\ | Dee | files-v8 |"));
    await cell(page, 3, 3).click();
    await page.keyboard.type("last");
    await page.keyboard.press("Tab");
    await page.keyboard.type("New");
    assert.ok((await text(page)).includes("| Cyd | last |\n| New |  |  |  |\n\n## Next"), await text(page));
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.type("x");
    assert.ok((await text(page)).includes("| Cyd | x |"));
    for (let i = 0; i < 40; i += 1) await page.keyboard.press("Control+z");
    assert.equal(await text(page), before);
  });

  await check("Enter goes down, arrows go in and out, and a word under the table stays out of it", async (page) => {
    await placeAt(page, "## Where each part stands", 25);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.type("A ");
    assert.ok((await text(page)).includes("| A Part |"), await text(page));
    await page.keyboard.press("Enter");
    await page.keyboard.type("B");
    assert.ok((await text(page)).includes("two sizesB |"));
    await page.keyboard.press("Control+s");
    await page.waitForFunction(() => window.disk.text.includes("two sizesB |"));
    await page.keyboard.type("!");
    assert.ok((await text(page)).includes("two sizesB! |"), "Save leaves the cursor in the cell");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.type("Below");
    assert.ok((await text(page)).includes("| Cyd | |\n\nBelow\n## Next"), await text(page));
  });

  await check("Enter in the last row makes the next one, Escape leaves the table", async (page) => {
    await cell(page, 3, 1).click();
    await page.keyboard.press("Enter");
    await page.keyboard.type("Next");
    assert.ok((await text(page)).includes("| Cyd | |\n|  | Next |  |  |\n"), await text(page));
    await page.keyboard.press("Escape");
    await page.keyboard.type("Out");
    assert.ok((await text(page)).includes("|  | Next |  |  |\n\nOut\n## Next"), await text(page));
  });

  await check("+ adds a row and a column, each one step back", async (page) => {
    const before = await text(page);
    await page.locator(".lens-md-table").hover();
    await page.getByRole("button", { name: "Add a column" }).click();
    await page.keyboard.type("Fifth");
    let now = await text(page);
    assert.ok(now.includes("| Approved picture | Fifth |\n| --- | :-- | :-: | --: | --- |\n"), now);
    await page.getByRole("button", { name: "Add a row" }).click();
    now = await text(page);
    assert.ok(now.includes("| Cyd | |  |\n|  |  |  |  |  |\n"), now);
    await page.keyboard.press("Control+z");
    assert.ok(!(await text(page)).includes("|  |  |  |  |  |"));
    await page.keyboard.press("Control+z");
    await page.keyboard.press("Control+z");
    assert.equal(await text(page), before);
  });

  await check("a border is pulled by pointer and keys, fitted, kept, and never in the file", async (page) => {
    const before = await text(page);
    const border = page.getByRole("separator", { name: "Width of Part" });
    const width = async () => Math.round((await cell(page, 0, 0).boundingBox()).width);
    const start = await width();
    const box = await border.boundingBox();
    await page.mouse.move(box.x + 5, box.y + 40);
    await page.mouse.down();
    await page.mouse.move(box.x + 85, box.y + 40, { steps: 6 });
    await page.mouse.up();
    assert.ok(Math.abs(await width() - start - 80) <= 2, `${start} -> ${await width()}`);
    await border.focus();
    await page.keyboard.press("ArrowLeft");
    const pulled = await width();
    assert.ok(Math.abs(pulled - start - 68) <= 2);
    if (shots) await page.screenshot({ path: join(shots, "pulled.png") });
    assert.equal(await text(page), before);
    assert.equal(await page.evaluate(() => window.disk.opens), 0);
    await page.reload();
    await page.locator(".lens-md-table").waitFor();
    assert.equal(await width(), pulled, "kept");
    const again = await border.boundingBox();
    await page.mouse.dblclick(again.x + 5, again.y + 40);
    assert.ok((await cell(page, 1, 0).boundingBox()).height < 50, "fits on one line");
  });

  await check("an input method writes in the text, in bold and in a cell", async (page) => {
    const cdp = await page.context().newCDPSession(page);
    const compose = async (words, last) => {
      for (let i = 1; i <= words.length; i += 1) {
        await cdp.send("Input.imeSetComposition", { text: words.slice(0, i), selectionStart: i, selectionEnd: i });
        await page.waitForTimeout(30);
      }
      await cdp.send("Input.insertText", { text: last });
      await page.waitForTimeout(60);
    };
    await placeAt(page, "new look**", 8);
    await settle(page);
    await compose("にほん", "日本");
    assert.ok((await text(page)).includes("**new look日本**"), (await text(page)).slice(0, 200));
    await cell(page, 2, 0).click();
    await page.keyboard.press("End");
    await compose("ご", "語");
    assert.ok((await text(page)).includes("| Composer語 |"));
    await page.keyboard.press("Control+z");
    assert.ok((await text(page)).includes("| Composer |"));
  });

  await check("find shows its match inside a table and goes back to the text", async (page) => {
    await line(page, "Every part").click();
    await page.keyboard.press("Control+f");
    await page.keyboard.type("Composer");
    await page.keyboard.press("Enter");
    await settle(page);
    assert.equal(await page.locator(".cm-searchMatch-selected").innerText(), "Composer");
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      const view = window.editor();
      const at = view.state.doc.toString().indexOf("**new look**");
      view.focus();
      view.dispatch({ selection: { anchor: at + 2 } });
    });
    await page.keyboard.type("x");
    assert.ok((await text(page)).includes("**xnew look**"));
  });

  await check("Vim moves through marks and into the text of a table", async (page) => {
    await placeAt(page, "## Where each part stands", 0);
    await page.locator(".cm-vim-panel").waitFor();
    await page.keyboard.press("j");
    await page.keyboard.press("j");
    await settle(page);
    assert.equal(await page.locator(".lens-md-table").count(), 0, "its own text while the cursor is in it");
    await page.keyboard.type("wcwName");
    await page.keyboard.press("Escape");
    assert.ok((await text(page)).includes("| Name | State |"), await text(page));
    for (let i = 0; i < 6; i += 1) await page.keyboard.press("j");
    await settle(page);
    assert.equal(await page.locator(".lens-md-table").count(), 1);
    await page.keyboard.press("u");
    assert.ok((await text(page)).includes("| Part | State |"));
  }, "?vim");

  await check("without Vim nothing of it shows", async (page) => {
    await line(page, "Every part").click();
    await page.keyboard.type("j");
    assert.equal(await page.locator(".cm-vim-panel, .cm-fat-cursor").count(), 0);
    assert.ok((await text(page)).includes("j"));
  });

  await check("the ways to see it: one chord, one text, one history", async (page) => {
    await line(page, "Write here.").click();
    await page.keyboard.type("x");
    const now = await text(page);
    await page.keyboard.press("Control+k");
    await page.keyboard.press("Control+d");
    await settle(page);
    assert.ok((await page.locator(".cm-content").innerText()).includes("# Release notes"));
    assert.equal(await text(page), now);
    await page.keyboard.press("Control+z");
    assert.notEqual(await text(page), now);
    await page.getByRole("button", { name: /How to see this file/ }).click();
    await page.getByRole("button", { name: "Reading only" }).click();
    await page.locator(".markdown-file-preview h1").waitFor();
    await page.reload();
    await page.locator(".markdown-file-preview h1").waitFor();
  });

  await check("boxes are ticked while reading, in order, and saved at once", async (page) => {
    await page.getByRole("button", { name: /How to see this file/ }).click();
    await page.getByRole("button", { name: "Reading only" }).click();
    const first = page.getByRole("checkbox", { name: "This editor" });
    await first.click();
    await page.getByRole("checkbox", { name: "The composer" }).click();
    await first.focus();
    await page.keyboard.press("Space");
    await page.waitForFunction(() => window.disk.saves.length === 3);
    const saves = await page.evaluate(() => window.disk.saves.map((save) => save.match(/\[[ x]\]/g).join("")));
    assert.deepEqual(saves, ["[x][x][ ]", "[x][x][x]", "[x][ ][x]"]);
    assert.equal(await page.locator(".cm-editor").count(), 0);
    await page.locator(".markdown-file-preview table").hover();
    const covered = await page.evaluate(() => {
      const copy = document.querySelector(".lens-chat-table__copy").getBoundingClientRect();
      return [...document.querySelectorAll(".markdown-file-preview th")].filter((head) => {
        const box = head.getBoundingClientRect();
        return box.left < copy.right && box.right > copy.left && box.top < copy.bottom - 0.5 && box.bottom > copy.top;
      }).length;
    });
    assert.equal(covered, 0, "Copy lies on no heading");
  });

  for (const [size, viewport] of [["large", { width: 1000, height: 950 }], ["small", { width: 600, height: 950 }], ["narrow", { width: 340, height: 950 }]]) {
    await check(`a table is the same while reading, its pulled widths too: ${size}`, async (page) => {
      const measure = (root) => page.evaluate((from) => [...document.querySelectorAll(`${from} th`)].map((head) => Math.round(head.getBoundingClientRect().width)), root);
      // The list beside the file may still be finding its own width.
      const widths = async (root) => {
        for (let last = await measure(root); ;) {
          await page.waitForTimeout(150);
          const now = await measure(root);
          if (now.length && String(now) === String(last)) return now;
          last = now;
        }
      };
      const go = async (name) => {
        await page.getByRole("button", { name: /How to see this file/ }).click();
        await page.getByRole("button", { name }).click();
        await settle(page);
      };
      const same = (read, written) => assert.ok(read.length === 4 && read.every((width, i) => Math.abs(width - written[i]) <= 2), `${read} is not ${written}`);
      const first = await widths(".lens-md-written");
      await go("Reading only");
      await page.locator(".markdown-file-preview table").waitFor();
      same(await widths(".markdown-file-preview"), first);
      const brokenIn = (root) => page.evaluate((from) => [...document.querySelectorAll(`${from} .lens-md-table :is(th, td)`)].flatMap((cell) => {
        const text = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        const found = [];
        while (text.nextNode()) {
          for (const word of text.currentNode.data.matchAll(/\w+/g)) {
            const range = document.createRange();
            range.setStart(text.currentNode, word.index);
            range.setEnd(text.currentNode, word.index + word[0].length);
            if (new Set([...range.getClientRects()].map((box) => Math.round(box.top))).size > 1) found.push(word[0]);
          }
        }
        return found;
      }), root);
      assert.deepEqual(await brokenIn(".markdown-file-preview"), []);
      assert.equal(await page.evaluate(() => {
        const text = document.querySelector(".markdown-file-preview");
        return text.scrollWidth - text.clientWidth;
      }), 0, "the page itself does not scroll sideways");
      assert.equal(await page.locator(".markdown-file-preview mark").innerText(), "ever");
      await go("Written in place");
      const border = page.getByRole("separator", { name: "Width of State" });
      await border.focus();
      for (let i = 0; i < 5; i += 1) await page.keyboard.press("ArrowRight");
      const pulled = await widths(".lens-md-written");
      assert.ok(pulled[1] - first[1] >= 55, `${first} -> ${pulled}`);
      assert.deepEqual(await brokenIn(".lens-md-written"), [], "the other columns keep the room their words need");
      await go("Reading only");
      await page.locator(".markdown-file-preview table").waitFor();
      same(await widths(".markdown-file-preview"), pulled);
    }, "", viewport);
  }

  await check("a file of two megabytes stays quick to write in", async (page) => {
    await page.waitForTimeout(1500);
    await line(page, "Every part").click();
    await page.keyboard.press("End");
    const times = await page.evaluate(async () => {
      const view = window.editor();
      const spent = [];
      for (let i = 0; i < 40; i += 1) {
        const at = view.state.selection.main.head;
        const start = performance.now();
        view.dispatch({ changes: { from: at, insert: "a" }, selection: { anchor: at + 1 }, userEvent: "input.type" });
        view.contentDOM.getBoundingClientRect();
        spent.push(performance.now() - start);
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      return spent.sort((a, b) => a - b);
    });
    const half = times[20];
    console.log(`2 MB: a key takes ${half.toFixed(1)} ms, the slowest of 40 ${times.at(-1).toFixed(1)} ms`);
    assert.ok(half < 50, `${half} ms`);
  }, "?mb=2");
} finally {
  await browser?.close();
  if (!built) await rm(out, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`${failures.length} of ${checks} failed:\n- ${failures.join("\n- ")}`);
  process.exitCode = 1;
} else console.log(`markdown in place: ${checks} checks passed`);
