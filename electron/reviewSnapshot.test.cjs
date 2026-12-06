const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { clipReviewSnapshot, createReviewSnapshotHandler, encodeReviewSnapshot, storeReviewSnapshot } = require("./reviewSnapshot.cjs");

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XGf0AAAAASUVORK5CYII=", "base64");
const hash = createHash("sha256").update(png).digest("hex");
const viewport = { x: -1200, y: 1, width: 1200, height: 900 };

async function privateHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "lens-review-snapshot-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

test("clips client rectangles inwards in the window's own DIP viewport", () => {
  assert.deepEqual(clipReviewSnapshot({ x: 10.5, y: 20.1, width: 100, height: 85 }, viewport, 1.25), {
    x: 14, y: 26, width: 124, height: 105,
  });
  assert.deepEqual(clipReviewSnapshot({ x: -50, y: 855, width: 1325, height: 95 }, viewport, 1), {
    x: 0, y: 855, width: 1200, height: 45,
  });
});

test("rejects nonfinite, empty and off-screen clips rather than capturing the whole page", () => {
  for (const bounds of [
    undefined,
    { x: 0, y: Infinity, width: 650, height: 100 },
    { x: "5", y: 1, width: 10, height: 10 },
    { x: 5n, y: 1, width: 10, height: 10 },
    { x: 2, y: 2, width: 0, height: 100 },
    { x: 1200, y: 5, width: 8, height: 100 },
    { x: 0.1, y: 1, width: 0.5, height: 100 },
  ]) assert.throws(() => clipReviewSnapshot(bounds, viewport, 1), /bounds|visible review document/);
  assert.throws(() => clipReviewSnapshot({ x: 5, y: 5, width: 8, height: 8 }, viewport, -1), /invalid/i);
});

function fakeImage(width, height, encode, resizeCalls = []) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: ({ width: nextWidth, height: nextHeight, quality }) => {
      resizeCalls.push([nextWidth, nextHeight, quality]);
      return fakeImage(nextWidth, nextHeight, encode, resizeCalls);
    },
    toPNG: (options) => {
      assert.deepEqual(options, { scaleFactor: 1 });
      return encode(width, height);
    },
  };
}

function writeFakeHeader(width, height, length) {
  const bytes = Buffer.alloc(length);
  png.copy(bytes, 0, 0, 33);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

test("keeps aspect ratio, bounds the physical capture and shrinks a dense PNG further", () => {
  const calls = [];
  const image = fakeImage(2800, 1400, (width, height) =>
    writeFakeHeader(width, height, width >= 1500 ? 2 * 1024 * 1024 + 1 : 200), calls);
  const result = encodeReviewSnapshot(image);
  assert.deepEqual(calls, [[1600, 800, "best"], [1248, 624, "best"]]);
  assert.equal(result.readUInt32BE(16), 1248);
  assert.equal(result.readUInt32BE(20), 624);
  assert.equal(result.length, 200);
  assert.throws(() => encodeReviewSnapshot({ isEmpty: () => true }), /no visible/);
  assert.throws(() => encodeReviewSnapshot(fakeImage(65536, 65536, () => assert.fail())), /too large/);
});

test("refuses an invalid PNG or an image that cannot be reduced in bounded attempts", () => {
  let attempts = 0;
  const dense = writeFakeHeader(1600, 1600, 2 * 1024 * 1024 + 1);
  assert.throws(() => encodeReviewSnapshot(fakeImage(1600, 1600, () => { attempts++; return dense; })), /2 MiB/);
  assert.equal(attempts, 6);
  assert.throws(() => encodeReviewSnapshot(fakeImage(100, 100, () => Buffer.from("not PNG"))), /PNG image/);
});

test("publishes one private flat PNG for concurrent captures of the same bytes", async (t) => {
  const home = await privateHome(t);
  const base = path.join(home, "review-snapshots");
  const result = await Promise.all(Array.from({ length: 4 }, () => storeReviewSnapshot(home, png)));
  assert.deepEqual(result, Array.from({ length: 4 }, () => ({ sha256: hash })));
  assert.deepEqual(await fs.readdir(base), [`${hash}.png`]);
  const target = path.join(base, `${hash}.png`);
  assert.ok((await fs.readFile(target)).equals(png));
  if (process.platform !== "win32") {
    assert.equal((await fs.stat(base)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(target)).mode & 0o777, 0o400);
  }
});

test("refuses a symlinked storage directory or destination, without following either", { skip: process.platform === "win32" }, async (t) => {
  const home = await privateHome(t);
  const base = path.join(home, "review-snapshots");
  const elsewhere = path.join(home, "elsewhere");
  await fs.mkdir(elsewhere, { mode: 0o700 });
  await fs.symlink(elsewhere, base);
  await assert.rejects(storeReviewSnapshot(home, png), /directory is not private/);
  assert.deepEqual(await fs.readdir(elsewhere), []);

  await fs.unlink(base);
  await fs.mkdir(base, { mode: 0o700 });
  const otherFile = path.join(elsewhere, "other.png");
  await fs.writeFile(otherFile, png, { mode: 0o400 });
  const target = path.join(base, `${hash}.png`);
  await fs.symlink(otherFile, target);
  await assert.rejects(storeReviewSnapshot(home, png), /existing review snapshot/);
  assert.ok((await fs.lstat(target)).isSymbolicLink());
  assert.deepEqual(await fs.readdir(base), [`${hash}.png`]);
});

test("never overwrites a mismatching file at an existing hash address", async (t) => {
  const home = await privateHome(t);
  const base = path.join(home, "review-snapshots");
  await fs.mkdir(base, { mode: 0o700 });
  const target = path.join(base, `${hash}.png`);
  const differentBytes = Buffer.from(png);
  differentBytes[differentBytes.length - 1] ^= 1;
  await fs.writeFile(target, differentBytes, { mode: 0o600 });
  await assert.rejects(storeReviewSnapshot(home, png), /does not match its hash/);
  assert.ok((await fs.readFile(target)).equals(differentBytes));
  assert.deepEqual(await fs.readdir(base), [`${hash}.png`]);
});

test("captures only the exact top-frame sender and rejects a retired document before storing", async (t) => {
  const home = await privateHome(t);
  let live = true;
  let retireOnCapture = true;
  const clips = [];
  const sender = {
    mainFrame: {},
    getZoomFactor: () => 1,
    async capturePage(clip, options) {
      clips.push(clip);
      assert.deepEqual(options, { stayHidden: true });
      if (retireOnCapture) live = false;
      return fakeImage(1, 1, () => png);
    },
  };
  const handler = createReviewSnapshotHandler({
    captureTrustedDocument: (event) => event.sender === sender ? () => live : null,
    getWindow: (contents) => ({
      webContents: contents,
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      getContentBounds: () => viewport,
    }),
    getDisplayScale: () => 2,
    dataHome: () => home,
  });
  const bounds = { x: 21, y: 53, width: 25, height: 56 };
  await assert.rejects(handler({ sender, senderFrame: {} }, bounds), /Only the Lens workbench/);
  await assert.rejects(handler({ sender: {} }, bounds), /Only the Lens workbench/);
  assert.deepEqual(clips, []);

  const event = { sender, senderFrame: sender.mainFrame };
  await assert.rejects(handler(event, bounds), /window changed/);
  assert.deepEqual(await fs.readdir(home), []);
  live = true;
  retireOnCapture = false;
  assert.deepEqual(await handler(event, bounds), { sha256: hash });
  assert.deepEqual(clips, [bounds, bounds]); // Display scale never changes the DIP clip itself.
});
