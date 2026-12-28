const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { choicesFileOf, readChoices, saveChoice } = require("./mockupChoices.cjs");
const { createMockupHost } = require("./mockupHostCore.cjs");
const { createMockupPicking, parseReport } = require("./mockupPicker.cjs");

async function mockup(t) {
  const folder = await fsp.mkdtemp(path.join(os.tmpdir(), "chairs-"));
  t.after(() => fsp.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "chairs.html");
  await fsp.writeFile(file, "<p>Chairs</p>");
  return { folder, file };
}
const pick = (question, choice, chosen = true) => ({ question, choice, chosen });

test("a choice is saved beside the mock-up, another one takes its place, and it can be taken back", async (t) => {
  const { folder, file } = await mockup(t);
  assert.deepEqual(await readChoices(file), {});
  await saveChoice(file, pick("Which chair?", "A"), () => "then");
  assert.deepEqual(await saveChoice(file, pick("Which chair?", "B"), () => "now"), { "Which chair?": "B" });
  await saveChoice(file, pick("Which table?", "C"), () => "now");
  assert.deepEqual(JSON.parse(await fsp.readFile(path.join(folder, "chairs.choices.json"), "utf8")), {
    schema: "lens.mockup-choices", version: 1, mockup: "chairs.html",
    choices: [{ question: "Which chair?", choice: "B", at: "now" }, { question: "Which table?", choice: "C", at: "now" }],
  });
  assert.deepEqual(await saveChoice(file, pick("Which chair?", "B", false)), { "Which table?": "C" });
});

test("quick presses do not write over each other and leave nothing behind", async (t) => {
  const { folder, file } = await mockup(t);
  await Promise.all(Array.from({ length: 20 }, (_, n) => saveChoice(file, pick(`Question ${n}`, "A"))));
  assert.equal(Object.keys(await readChoices(file)).length, 20);
  assert.deepEqual((await fsp.readdir(folder)).sort(), ["chairs.choices.json", "chairs.html"]);
});

test("a file of somebody else and a link are left alone", async (t) => {
  const { folder, file } = await mockup(t);
  await fsp.writeFile(choicesFileOf(file), '{"mine":true}');
  await assert.rejects(saveChoice(file, pick("Which chair?", "A")));
  assert.equal(await fsp.readFile(choicesFileOf(file), "utf8"), '{"mine":true}');
  await fsp.rm(choicesFileOf(file));
  await fsp.symlink(path.join(folder, "elsewhere.json"), choicesFileOf(file));
  await fsp.writeFile(path.join(folder, "elsewhere.json"), "{}");
  await assert.rejects(saveChoice(file, pick("Which chair?", "A")));
  assert.equal(await fsp.readFile(path.join(folder, "elsewhere.json"), "utf8"), "{}");
});

test("only a bounded choice comes out of the page", () => {
  const read = (value) => parseReport(JSON.stringify({ type: "choice", ...value }));
  assert.deepEqual(read({ ...pick("Which chair?", "A"), path: "/etc" }), { type: "choice", ...pick("Which chair?", "A") });
  for (const bad of [pick("", "A"), pick("Which chair?", " "), pick("x".repeat(201), "A"), pick("a\nb", "A"), pick("Which chair?", "A", "yes")]) assert.equal(read(bad), null);
});

test("a choice is told in Look and in Note, and not while the page is edited; what was chosen is shown again", async () => {
  const run = [];
  const guest = Object.assign(new EventEmitter(), { id: 1, executeJavaScriptInIsolatedWorld: async (_world, [{ code }]) => { run.push(code); return true; } });
  const told = [];
  const picking = createMockupPicking({ randomNonce: () => "n" });
  const press = () => guest.emit("console-message", { message: "lens-pick:n:" + JSON.stringify({ type: "choice", ...pick("Which chair?", "A") }) });
  const arm = (note, edit = null) => picking.set(guest, note, (report) => told.push(report), [], undefined, [], edit, null, async () => ({ "Which chair?": "B" }));
  await arm(false);
  press();
  await arm(true);
  press();
  assert.equal(told.length, 2);
  await arm(false, { on: true, ops: [], select: null, marks: [], hot: null });
  press();
  assert.equal(told.length, 2);
  assert.ok(run[0].includes('{"Which chair?":"B"}'));
});

test("only the window that shows a mock-up learns which file it is", () => {
  const host = createMockupHost({ token: () => "one" });
  host.open({ root: "/m", file: "/m/chairs.html", html: "", owner: 1 });
  assert.equal(host.fileOf("one", 1), "/m/chairs.html");
  assert.equal(host.fileOf("one", 2), null);
  assert.equal(host.fileOf("two", 1), null);
});

test("a window that is behind takes back nothing that was chosen elsewhere since", async (t) => {
  const { file } = await mockup(t);
  await saveChoice(file, pick("Which chair?", "Blue"));
  await saveChoice(file, pick("Which chair?", "Red"));
  assert.deepEqual(await saveChoice(file, pick("Which chair?", "Blue", false)), { "Which chair?": "Red" });
  assert.deepEqual(await readChoices(file), { "Which chair?": "Red" });
});

test("two pages of nearly the same name keep their own answers, also when both are pressed at once", async (t) => {
  const { folder, file } = await mockup(t);
  const other = path.join(folder, "chairs.htm");
  await Promise.all([saveChoice(file, pick("Which chair?", "A")), saveChoice(other, pick("Which chair?", "B"))]);
  assert.deepEqual([await readChoices(file), await readChoices(other)], [{ "Which chair?": "A" }, { "Which chair?": "B" }]);
  // Their files of choices have the same name: the first one keeps it.
  const third = path.join(folder, "chairs.htm.html");
  await assert.rejects(saveChoice(third, pick("Which chair?", "C")));
  assert.deepEqual(await readChoices(other), { "Which chair?": "B" });
});

test("what a newer Lens wrote is neither shown nor written over", async (t) => {
  const { file } = await mockup(t);
  const newer = JSON.stringify({ schema: "lens.mockup-choices", version: 2, mockup: "chairs.html", choices: [] });
  await fsp.writeFile(choicesFileOf(file), newer);
  await assert.rejects(readChoices(file));
  await assert.rejects(saveChoice(file, pick("Which chair?", "A")));
  assert.equal(await fsp.readFile(choicesFileOf(file), "utf8"), newer);
});
