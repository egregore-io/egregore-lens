"use strict";
const assert = require("node:assert/strict");
const { describe, it, beforeEach, afterEach } = require("node:test");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createFileWatch } = require("./fileWatch.cjs");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

describe("the watch on the file that is shown", () => {
  let dir, file, told, opened, watch;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "file-watch-")));
    file = path.join(dir, "plan.md");
    fs.writeFileSync(file, "one");
    told = [];
    opened = 0;
    watch = createFileWatch({ tell: (owner, shown) => told.push([owner, shown]), gatherMs: 30,
      watchFolder: (...args) => { opened++; return fs.watch(...args); } });
  });
  afterEach(() => { watch.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const until = async (count) => { for (let i = 0; i < 100 && told.length < count; i++) await wait(10); };

  it("tells once of several writes that come together, and not of a neighbour", async () => {
    watch.add(1, file);
    fs.writeFileSync(path.join(dir, "other.md"), "x");
    await wait(80);
    assert.deepEqual(told, []);
    fs.writeFileSync(file, "two");
    fs.appendFileSync(file, " and three");
    await until(1);
    await wait(80);
    assert.deepEqual(told, [[1, file]]);
  });

  it("notices an editor that writes a new file and gives it the old name, again and again", async () => {
    watch.add(1, file);
    for (const text of ["two", "three"]) {
      const before = told.length;
      fs.writeFileSync(file + ".new", text);
      fs.renameSync(file + ".new", file);
      await until(before + 1);
      assert.ok(told.length > before);
      await wait(60);
    }
  });

  it("is one watch for all who show the file, and goes with the last of them", async () => {
    watch.add(1, file);
    watch.add(1, file);
    watch.add(2, file);
    assert.equal(opened, 1);
    watch.remove(1, file);
    fs.writeFileSync(file, "two");
    await until(2);
    assert.deepEqual(told.map(([owner]) => owner).sort(), [1, 2]);
    watch.removeOwner(1);
    watch.remove(2, file);
    assert.equal(watch.count(), 0);
    fs.writeFileSync(file, "three");
    await wait(80);
    assert.equal(told.length, 2);
  });

  it("follows a link to the file it names, and stays quiet about a folder that is not there", async () => {
    const link = path.join(dir, "links");
    fs.mkdirSync(link);
    fs.symlinkSync(file, path.join(link, "plan.md"));
    watch.add(1, path.join(link, "plan.md"));
    watch.add(1, path.join(dir, "gone", "x.md"));
    assert.equal(watch.count(), 1);
    fs.writeFileSync(file, "two");
    await until(1);
    assert.deepEqual(told, [[1, path.join(link, "plan.md")]]);
  });
});
