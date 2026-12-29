"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createMobileDesktop } = require("./mobileDesktop.cjs");
const { mobileMockups } = require("./mobileMockups.cjs");

test("mock-up bytes stay scoped to a live mobile owner and its asset root", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lens-mockups-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "index.html");
  await fs.writeFile(filePath, "<p>phone</p>");
  await fs.writeFile(path.join(dir, "app.css"), "p{color:white}");
  await fs.symlink("/outside/absent", path.join(dir, "other.css"));
  const owner = createMobileDesktop({}, () => {});
  const other = createMobileDesktop({}, () => {});
  const { token, url } = await owner.invoke("mockupOpen", { filePath });
  const read = name => mobileMockups.handle({ method: "GET", url: url.replace("index.html", name) });
  await other.invoke("mockupClose", { token });
  assert.equal((await read("index.html")).body.toString(), "<p>phone</p>");
  assert.equal((await read("app.css")).body.toString(), "p{color:white}");
  for (const name of [".env", "other.css", "..%2Fescape.css"]) assert.notEqual((await read(name)).status, 200);
  owner.close();
  other.close();
  assert.equal((await read("index.html")).status, 404);
});

test("a phone opens a stored version from the reviews the desktop shows", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lens-mockups-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "index.html");
  await fs.writeFile(filePath, "<p>newest</p>");
  const review = { version: 1, sourceHash: "a".repeat(64), fileId: "file_" + "b".repeat(32), projectId: null };
  const asked = [];
  const phone = createMobileDesktop({
    invoke: async () => { throw new Error("Unknown file review version"); },
    storedMockup: async (file, wanted) => { asked.push([file, wanted]); return "<p>first</p>"; },
  }, () => {});
  t.after(() => phone.close());
  const { url } = await phone.invoke("mockupOpen", { filePath, review });
  assert.equal((await mobileMockups.handle({ method: "GET", url })).body.toString(), "<p>first</p>");
  assert.deepEqual(asked, [[await fs.realpath(filePath), review]]);
});

test("the phone server hands the desktop's stored versions to every phone", async () => {
  const main = await fs.readFile(path.join(__dirname, "main.cjs"), "utf8");
  const server = main.slice(main.indexOf("return startMobileServer({"));
  assert.match(server.slice(0, server.indexOf("});")), /^\s+storedMockup,$/m);
});
