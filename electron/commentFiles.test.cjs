"use strict";
const assert = require("node:assert/strict");
const { afterEach, beforeEach, describe, it } = require("node:test");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { cleanName, createCommentFiles, LIMITS } = require("./commentFiles.cjs");
const { createCommentFileService } = require("./commentFileService.cjs");

const one = "a".repeat(32), other = "b".repeat(32);
let home, root, started;
const start = (more = {}) => {
  const files = createCommentFiles({ root, ...more });
  started.push(files);
  return files;
};
const until = async (files, id, status) => {
  for (let i = 0; i < 200 && (await files.state(id))?.status !== status; i++) await new Promise(done => setTimeout(done, 5));
  assert.equal((await files.state(id))?.status, status);
};
const source = async (name, content) => {
  const place = path.join(home, name);
  await fs.writeFile(place, content);
  return { name, type: "text/plain", size: Buffer.byteLength(content), source: place };
};
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "comment-files-"));
  root = path.join(home, "store");
  started = [];
});
afterEach(async () => {
  await Promise.all(started.map(files => files.close()));
  await fs.rm(home, { recursive: true, force: true });
});

describe("the files of comments", () => {
  it("copies a chosen file to the place that was known from the start", async () => {
    const states = [];
    const files = start({ onState: (_id, { status }) => states.push(status) });
    await files.create({ id: one, ...await source("plan.txt", "The plan") });
    await until(files, one, "ready");
    assert.equal(states[0], "waiting");
    const place = await files.locate(one);
    assert.equal(place, path.join(await fs.realpath(root), one, "plan.txt"));
    assert.equal(await fs.readFile(place, "utf8"), "The plan");
  });

  it("takes a pasted one in pieces, each of them once", async () => {
    const files = start();
    await files.create({ id: one, name: "shot.png", type: "image/png", size: 6 });
    assert.deepEqual(await files.write(one, 0, Buffer.from("abc")), { received: 3 });
    assert.deepEqual(await files.write(one, 0, Buffer.from("abc")), { received: 3 });
    assert.equal(await files.locate(one), null);
    assert.deepEqual(await files.write(one, 3, Buffer.from("def")), { received: 6 });
    assert.equal((await files.read(one)).toString(), "abcdef");
  });

  it("says why it could not, and tries again where that can help", async () => {
    const files = start();
    const later = path.join(home, "later.txt");
    await files.create({ id: one, name: "later.txt", type: "", size: 3, source: later });
    await until(files, one, "failed");
    assert.deepEqual(await files.state(one), { status: "failed", reason: "source_missing", retry: true });
    await fs.writeFile(later, "now");
    await files.retry(one);
    await until(files, one, "ready");
    await files.create({ id: other, name: "big", type: "", size: LIMITS.bytes + 1 });
    assert.deepEqual(await files.state(other), { status: "failed", reason: "too_large", retry: false });
  });

  it("goes on after a restart, but not with what was only pasted", async () => {
    const before = start();
    await before.create({ id: one, ...await source("whole.txt", "whole") });
    await until(before, one, "ready");
    await before.create({ id: other, name: "half.png", type: "image/png", size: 6 });
    await before.write(other, 0, Buffer.from("abc"));
    await before.close();
    const after = start();
    assert.deepEqual(await after.state(one), { status: "ready" });
    assert.deepEqual(await after.state(other), { status: "failed", reason: "interrupted", retry: false });
    assert.equal(await after.state("c".repeat(32)), null);
  });

  it("clears what was never sent, and never what a comment names", async () => {
    let now = Date.now();
    const files = start({ now: () => now });
    await files.create({ id: one, ...await source("sent.txt", "sent") });
    await files.create({ id: other, ...await source("unsent.txt", "unsent") });
    await until(files, one, "ready");
    await until(files, other, "ready");
    await files.keep([one]);
    await files.remove(one);
    assert.deepEqual(await files.state(one), { status: "ready" });
    await files.close();
    now += 31 * 86_400_000;
    const after = start({ now: () => now });
    assert.deepEqual(await after.state(one), { status: "ready" });
    assert.equal(await after.state(other), null);
    assert.deepEqual(await fs.readdir(root), [one]);
  });

  it("removes one that is still being copied, and says when a stored one is gone", async () => {
    const files = start();
    await files.create({ id: one, ...await source("a.txt", "a") });
    await files.remove(one);
    assert.equal(await files.state(one), null);
    await files.create({ id: other, ...await source("b.txt", "b") });
    await until(files, other, "ready");
    await fs.rm(path.join(root, other, "b.txt"));
    assert.deepEqual(await files.state(other), { status: "missing" });
  });

  it("follows no link out of its folder", async () => {
    const files = start();
    await files.create({ id: one, ...await source("a.txt", "a") });
    await until(files, one, "ready");
    await fs.rm(path.join(root, one, "a.txt"));
    await fs.symlink(path.join(home, "a.txt"), path.join(root, one, "a.txt"));
    assert.equal(await files.locate(one), null);
    await assert.rejects(files.create({ id: "../up", name: "x", type: "", size: 1 }), /Invalid file/);
  });

  it("cleans names", () => {
    for (const [name, clean] of [["../../etc/passwd", "passwd"], ["C:\\a\\b.txt", "b.txt"], ["one, two.pdf", "one_ two.pdf"], ["..", "file"],
    ["con.txt", "_con.txt"], ["about.json", "_about.json"], ["a\nb.png", "a_b.png"]]) {
      assert.equal(cleanName(name), clean);
    }
  });
});

describe("the process that stores them", () => {
  it("answers windows, keeps `keep` for itself and starts again after it died", async () => {
    const workers = [];
    const fork = () => {
      const worker = Object.assign(new EventEmitter(), { killed: 0, kill() { worker.killed++; },
        postMessage: ({ call, operation }) => operation !== "write" && queueMicrotask(() => worker.emit("message", { call, value: operation })) });
      workers.push(worker);
      return worker;
    };
    const states = [];
    const service = createCommentFileService({ root: "/store", fork, onState: (...state) => states.push(state) });
    assert.equal(workers.length, 0);
    assert.equal(await service.fromWindow("state", [one]), "state");
    await assert.rejects(service.fromWindow("keep", [[one]]), /Unknown request/);
    await assert.rejects(service.fromWindow("close", []), /Unknown request/);
    workers[0].emit("message", { id: one, state: { status: "ready" } });
    assert.deepEqual(states, [[one, { status: "ready" }]]);
    const cut = service.fromWindow("write", [one, 0, null]);
    workers[0].emit("exit", 1);
    await assert.rejects(cut, /interrupted/);
    assert.equal(await service.keep([one]), "keep");
    assert.equal(workers.length, 2);
    assert.equal(service.pathOf(one, "a, b.txt"), path.join("/store", one, "a_ b.txt"));
    assert.equal(service.pathOf("..", "a"), null);
    await service.stop();
    assert.equal(workers[1].killed, 1);
    await assert.rejects(service.keep([one]), /closing/);
  });
});
