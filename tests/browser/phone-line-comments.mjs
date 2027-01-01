// LENS_PROBE_EDITOR=1 node tests/browser/mobile-workbench.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const markdown = process.env.LENS_PROBE_MARKDOWN === "1";
const name = markdown ? "guide.md" : "plain.txt";
export function editorFixture() {
  const path = "/fixture/" + name;
  const contents = Array.from({ length: 180 }, (_, i) => "Line " + (i + 1) + " move zebra peach walnut.").join(markdown ? "\n\n" : "\n");
  const sha256 = createHash("sha256").update(contents).digest("hex");
  return {
    "workspace.read_workspace_tree": { path: "/fixture", root: { name: "fixture", path: "/fixture",
      is_dir: true, children: [{ name, path, is_dir: false, children: [] }] } },
    "workspace.read_workspace_file": { path, contents, lines: contents.split("\n").length, tokens: 1800, size_bytes: contents.length,
      truncated: false, binary: false, content_hash: sha256 },
    "workspace.begin_file_edit": { path, editable: true, reason: null, grant_id: "mock", text: contents,
      size_bytes: contents.length, sha256, line_ending: "lf", bom: false },
    "comments.threads_list": { threads: [] },
    "comments.file_unsent_list": { items: [] },
  };
}

export async function openEditorFixture(page, nav) {
  await nav.getByRole("button", { name: "Chats", exact: true }).tap();
  const more = page.locator("[data-phone-more-drawer]");
  await more.getByRole("button", { name: "Workspace", exact: true }).tap();
  await more.getByRole("button", { name: "Files", exact: true }).tap();
  await more.waitFor({ state: "hidden" });
  const file = page.getByText(name, { exact: true }).first();
  await file.waitFor();
  assert.equal(await page.locator('[data-floating-overlay]:visible, [data-frame-action="more"]:visible, .lens-composer-input:visible').count(), 0,
    "Files is a full phone page, without desktop pane actions or the conversation beneath it");
  if (markdown) {
    const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await settle();
    const before = await page.evaluate(() => history.state.at);
    await file.tap();
    const open = page.getByRole("button", { name: "Open file", exact: true });
    await open.waitFor();
    await settle();
    assert.equal(await page.evaluate(() => history.state.at), before, "File peek must not push history");
    await open.tap();
    await open.waitFor({ state: "hidden" });
  } else {
    await file.tap({ trial: true });
    const tile = await file.boundingBox();
    const tap = () => page.touchscreen.tap(tile.x + tile.width / 2, tile.y + tile.height / 2);
    await tap();
    await page.locator(".lens-phone-sheet-overlay").waitFor();
    await tap();
  }
  return name;
}

export async function checkLineComments(page, nav) {
  await openEditorFixture(page, nav);
  if (!markdown) await selectLines(page);
  const label = markdown ? "Comment on this paragraph (L9)" : "Comment on lines 6 to 10";
  const comment = page.getByRole("button", { name: label });
  await comment.waitFor({ timeout: 12000 });
  const box = await comment.boundingBox();
  assert(box.width >= 44 && box.height >= 44 && box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
  await comment.tap();
  await checkKeyboard(page);
  console.log(name, "390px touch: comment and keyboard passed");
}

async function selectLines(page) {
  const gutter = page.locator(".cm-lineNumbers .cm-gutterElement");
  const cell = line => gutter.filter({ hasText: new RegExp("^" + line + "$") }).last();
  await cell(13).waitFor({ timeout: 12000 });
  await page.evaluate(() => document.fonts.ready);
  const cdp = await page.context().newCDPSession(page);
  const drag = async (from, to, content = false) => {
    const point = line => cell(line).evaluate(el => {
      const box = el.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    const start = await point(from);
    if (content) start.x = 190;
    const end = await point(to);
    const touch = (type, touchPoints) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
    await touch("touchStart", [start]);
    for (let i = 1; i <= 10; i++) {
      await touch("touchMove", [{ x: start.x, y: start.y + (end.y - start.y) * i / 10 }]);
      await page.waitForTimeout(28);
    }
    await touch("touchEnd", []);
  };
  const chosen = page.locator(".cm-lineNumbers .cm-lens-chosen-gutter");
  const scroller = page.locator(".cm-scroller").first();
  await drag(13, 5, true);
  await page.waitForTimeout(300);
  assert(await scroller.evaluate(el => el.scrollTop > 0), "The text area must still scroll");
  assert.equal(await chosen.count(), 0);
  await scroller.evaluate(el => { el.scrollTop = 0; });
  await page.waitForTimeout(150);
  await drag(13, 5);
  assert.deepEqual(await chosen.allTextContents(), Array.from({ length: 9 }, (_, i) => String(i + 5)));
  assert.equal(await scroller.evaluate(el => el.scrollTop), 0);
  await drag(5, 8);
  assert.deepEqual(await chosen.allTextContents(), ["8", "9", "10", "11", "12", "13"]);
  await cell(6).tap();
  await cell(10).tap();
}

async function checkKeyboard(page) {
  const panel = page.locator(".lens-file-comment-panel");
  const draft = panel.locator("textarea.lens-comments-input");
  await draft.waitFor();
  assert(await draft.evaluate(el => {
    const b = el.getBoundingClientRect();
    return document.elementFromPoint(b.left + 55, b.top + 10) === el;
  }), "Comment button must not cover the draft");
  await draft.tap();
  await draft.fill("A note");
  await page.setViewportSize({ width: 390, height: 430 });
  await page.waitForTimeout(250);
  for (const locator of [draft, panel.getByRole("button", { name: "Save comment" })]) {
    await locator.waitFor();
    assert(await locator.evaluate(el => {
      const b = el.getBoundingClientRect();
      return [b.top + 2, b.bottom - 2].every(y => el.contains(document.elementFromPoint(b.x + b.width / 2, y)));
    }), "Draft and Save must remain above the keyboard");
  }
}
