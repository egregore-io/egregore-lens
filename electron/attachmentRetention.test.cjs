"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_TOTAL_BYTES,
  pruneAttachments,
} = require("./attachmentRetention.cjs");
const { writeImageAttachmentTemp } = require("./imageAttachmentTemp.cjs");
const {
  createMobileDesktop,
  ensurePrivateSubdir,
  getActiveUploadPaths,
} = require("./mobileDesktop.cjs");

async function writeDatedFile(filePath, sizeBytes, mtimeMs) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, Buffer.alloc(sizeBytes, 0x61));
  const mtimeSec = mtimeMs / 1000;
  await fs.utimes(filePath, mtimeSec, mtimeSec);
}

test("retention deletes files older than 30 days and caps folder oldest-first with batch logs", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-t1893-ret-"));
  try {
    const attachmentsRoot = path.join(tmp, "data", "attachments");
    const mobileDir = path.join(attachmentsRoot, "mobile");
    const outsideDir = path.join(tmp, "outside");
    const outsideFile = path.join(outsideDir, "keep-me.png");

    const nowMs = Date.UTC(2026, 11, 19, 12, 0, 0);
    const dayMs = 24 * 60 * 60 * 1000;

    // Outside file linked via symlink inside attachmentsRoot must NEVER be deleted.
    await writeDatedFile(outsideFile, 500, nowMs - 60 * dayMs);
    await fs.mkdir(mobileDir, { recursive: true });
    await fs.symlink(outsideFile, path.join(attachmentsRoot, "escape-link.png"));

    // 2 expired files (> 30 days)
    const oldDesktop = path.join(attachmentsRoot, "old-desktop.png");
    const oldMobile = path.join(mobileDir, "old-mobile.png");
    await writeDatedFile(oldDesktop, 100, nowMs - 31 * dayMs);
    await writeDatedFile(oldMobile, 200, nowMs - 45 * dayMs);

    // 3 recent files (total 900 bytes); cap at 500 bytes -> oldest 2 (300 + 300) deleted, newest kept
    const recent1 = path.join(attachmentsRoot, "recent-1.png");
    const recent2 = path.join(mobileDir, "recent-2.png");
    const recent3 = path.join(attachmentsRoot, "recent-3.png");
    await writeDatedFile(recent1, 300, nowMs - 5 * dayMs);
    await writeDatedFile(recent2, 300, nowMs - 3 * dayMs);
    await writeDatedFile(recent3, 300, nowMs - 1 * dayMs);

    // Active in-progress chunked upload (.part-*) modified 5 min ago must be preserved
    const activePart = path.join(mobileDir, ".part-active-upload");
    await writeDatedFile(activePart, 100, nowMs - 5 * 60 * 1000);

    const batches = [];
    const result = await pruneAttachments({
      roots: [attachmentsRoot],
      maxAgeMs: DEFAULT_MAX_AGE_MS,
      maxTotalBytes: 500,
      nowMs,
      onBatch: (b) => {
        batches.push(b);
      },
    });

    assert.equal(batches.length, 2);
    assert.equal(batches[0].reason, "age_ttl");
    assert.equal(batches[0].deletedCount, 2);
    assert.equal(batches[0].deletedBytes, 300);

    assert.equal(batches[1].reason, "size_cap");
    assert.equal(batches[1].deletedCount, 2);
    assert.equal(batches[1].deletedBytes, 600);
    assert.equal(batches[1].remainingBytes, 400); // recent3 (300) + activePart (100)
    assert.equal(result.remainingBytes, 400);

    // Verify expected files deleted vs preserved
    await assert.rejects(() => fs.stat(oldDesktop));
    await assert.rejects(() => fs.stat(oldMobile));
    await assert.rejects(() => fs.stat(recent1));
    await assert.rejects(() => fs.stat(recent2));
    assert.ok((await fs.stat(recent3)).isFile());
    assert.ok((await fs.stat(activePart)).isFile());
    assert.ok((await fs.stat(outsideFile)).isFile());
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("defaults match Operator's 30-day / 2 GiB retention policy and desktop writes enforce 0700/0600", async () => {
  assert.equal(DEFAULT_MAX_AGE_MS, 30 * 24 * 60 * 60 * 1000);
  assert.equal(DEFAULT_MAX_TOTAL_BYTES, 2 * 1024 * 1024 * 1024);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-t1893-mode-"));
  try {
    const dataHome = path.join(tmp, "data");
    const attachmentsDir = path.join(dataHome, "attachments");
    const written = await writeImageAttachmentTemp(
      { name: "shot.png", mimeType: "image/png", bytes: Buffer.from([137, 80, 78, 71]) },
      { baseDir: attachmentsDir, allowedRoot: dataHome },
    );
    const dirMode = (await fs.stat(attachmentsDir)).mode & 0o777;
    const fileMode = (await fs.stat(written)).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("retention rejects symlinked attachments root while supporting symlinked dataHome", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-t1893-rootlink-"));
  try {
    const nowMs = Date.UTC(2026, 11, 19, 12, 0, 0);
    const dayMs = 24 * 60 * 60 * 1000;

    // Case A: attachments root itself is a symlink to an outside directory -> must NEVER follow or delete!
    const dataHome = path.join(tmp, "data");
    const outsideDir = path.join(tmp, "outside-precious");
    const precious = path.join(outsideDir, "precious.png");
    await writeDatedFile(precious, 256, nowMs - 90 * dayMs);
    await fs.mkdir(dataHome, { recursive: true });
    const symlinkedRoot = path.join(dataHome, "attachments");
    await fs.symlink(outsideDir, symlinkedRoot);

    const resStringRoot = await pruneAttachments({
      roots: [symlinkedRoot],
      maxAgeMs: DEFAULT_MAX_AGE_MS,
      maxTotalBytes: 0,
      nowMs,
    });
    assert.equal(resStringRoot.scannedCount, 0);
    assert.equal(resStringRoot.batches.length, 0);
    assert.ok((await fs.stat(precious)).isFile());

    const resScopedRoot = await pruneAttachments({
      roots: [{ rootDir: symlinkedRoot, allowedParent: dataHome }],
      maxAgeMs: DEFAULT_MAX_AGE_MS,
      maxTotalBytes: 0,
      nowMs,
    });
    assert.equal(resScopedRoot.scannedCount, 0);
    assert.equal(resScopedRoot.batches.length, 0);
    assert.ok((await fs.stat(precious)).isFile());

    // Case B: dataHome itself is a legitimate symlink, while dataHome/attachments is a real directory.
    const realData = path.join(tmp, "real-data");
    const dataLink = path.join(tmp, "data-link");
    const expired = path.join(realData, "attachments", "expired.png");
    await writeDatedFile(expired, 128, nowMs - 45 * dayMs);
    await fs.symlink(realData, dataLink);

    const resReal = await pruneAttachments({
      roots: [{ rootDir: path.join(dataLink, "attachments"), allowedParent: dataLink }],
      maxAgeMs: DEFAULT_MAX_AGE_MS,
      maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
      nowMs,
    });
    assert.equal(resReal.batches.length, 1);
    assert.equal(resReal.batches[0].deletedCount, 1);
    await assert.rejects(() => fs.stat(expired));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("containment checks reject outside/symlinked dirs BEFORE any mkdir or chmod", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-t1893-contain-"));
  try {
    const allowedRoot = path.join(tmp, "allowed");
    await fs.mkdir(allowedRoot, { recursive: true, mode: 0o700 });

    // Non-existent dir outside allowedRoot must NOT be created.
    const outsideMissing = path.join(tmp, "outside-missing", "nested");
    await assert.rejects(
      () =>
        writeImageAttachmentTemp(
          { name: "shot.png", mimeType: "image/png", bytes: Buffer.from([137, 80, 78, 71]) },
          { baseDir: outsideMissing, allowedRoot },
        ),
      /outside Lens temp storage/,
    );
    await assert.rejects(() => fs.lstat(path.join(tmp, "outside-missing")));

    // Existing dir outside allowedRoot must NOT be chmod'd.
    const outsideExisting = path.join(tmp, "outside-existing");
    await fs.mkdir(outsideExisting, { mode: 0o755 });
    await fs.chmod(outsideExisting, 0o755);
    await assert.rejects(
      () =>
        writeImageAttachmentTemp(
          { name: "shot.png", mimeType: "image/png", bytes: Buffer.from([137, 80, 78, 71]) },
          { baseDir: outsideExisting, allowedRoot },
        ),
      /outside Lens temp storage/,
    );
    assert.equal((await fs.stat(outsideExisting)).mode & 0o777, 0o755);

    // mobileDesktop ensurePrivateSubdir must NOT mkdir inside a symlinked attachments dir.
    const storageRoot = path.join(tmp, "storage");
    const escapeTarget = path.join(tmp, "escape-target");
    await fs.mkdir(storageRoot, { recursive: true, mode: 0o700 });
    await fs.mkdir(escapeTarget, { recursive: true, mode: 0o700 });
    await fs.symlink(escapeTarget, path.join(storageRoot, "attachments"));
    await assert.rejects(
      () => ensurePrivateSubdir(storageRoot, ["attachments", "mobile"]),
      /not private/,
    );
    await assert.rejects(() => fs.lstat(path.join(escapeTarget, "mobile")));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("retention preserves live active.part-* uploads past 1 hour and prunes orphaned ones", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-t1893-activepart-"));
  try {
    const dataHome = path.join(tmp, "data");
    const tempRoot = path.join(tmp, "temp");
    const desktop = createMobileDesktop(
      { createHost: () => null, invoke: async () => ({}), tempRoot, sessionsRoot: tmp, dataHome },
      () => {},
    );
    try {
      const started = await desktop.invoke("uploadAttachmentStart", {
        name: "large.bin",
        mimeType: "application/octet-stream",
        size: 1024,
        image: false,
      });
      const mobileDir = path.join(dataHome, "attachments", "mobile");
      const activePart = path.join(mobileDir, `.part-${started.uploadId}`);
      assert.ok(getActiveUploadPaths().includes(await fs.realpath(activePart)));

      const nowMs = Date.now();
      const threeHoursAgoSec = (nowMs - 3 * 60 * 60 * 1000) / 1000;
      await fs.utimes(activePart, threeHoursAgoSec, threeHoursAgoSec);

      const orphanPart = path.join(mobileDir, ".part-orphaned-crash");
      await writeDatedFile(orphanPart, 512, nowMs - 3 * 60 * 60 * 1000);

      const res = await pruneAttachments({
        roots: [{ rootDir: path.join(dataHome, "attachments"), allowedParent: dataHome }],
        maxAgeMs: 60 * 60 * 1000, // 1 hour
        maxTotalBytes: 0,
        nowMs,
        activePartPaths: getActiveUploadPaths,
      });

      // Active upload survived even at 3h old with maxTotalBytes=0; orphaned .part-* was pruned.
      assert.ok((await fs.stat(activePart)).isFile());
      await assert.rejects(() => fs.stat(orphanPart));
      assert.equal(res.batches.length, 1);
      assert.equal(res.batches[0].deletedCount, 1);
    } finally {
      desktop.close();
    }
    assert.equal(getActiveUploadPaths().length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("idle upload timer expires connected uploader, clears activeUploadPaths, logs cleanup, and cancels on finish/close", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-t1893-timer-"));
  try {
    const dataHome = path.join(tmp, "data");
    const tempRoot = path.join(tmp, "temp");
    let fakeNow = 1_700_000_000_000;
    let nextTimerId = 1;
    const timers = new Map();
    const logged = [];

    const scheduleTimer = (fn, delayMs) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: fakeNow + delayMs });
      return id;
    };
    const cancelTimer = (id) => {
      timers.delete(id);
    };
    const advanceTo = async (targetMs) => {
      fakeNow = targetMs;
      const due = [...timers.entries()].filter(([, t]) => t.at <= fakeNow);
      for (const [id, t] of due) {
        timers.delete(id);
        t.fn();
      }
      // Flush async cleanupUpload microtasks + fs ops.
      await new Promise((r) => setTimeout(r, 25));
    };

    const desktop = createMobileDesktop(
      {
        createHost: () => null,
        invoke: async (cmd, payload) => {
          if (cmd === "logs.append_nexus_events") logged.push(...(payload?.entries || []));
          return {};
        },
        tempRoot,
        sessionsRoot: tmp,
        dataHome,
        now: () => fakeNow,
        scheduleTimer,
        cancelTimer,
        uploadIdleTimeoutMs: 10_000,
        uploadMaxLifetimeMs: 25_000,
      },
      () => {},
    );

    try {
      // 1. Connected uploader starts an upload and goes idle with NO further requests.
      const idleStart = await desktop.invoke("uploadAttachmentStart", {
        name: "stalled.bin",
        mimeType: "application/octet-stream",
        size: 16,
        image: false,
      });
      const mobileDir = path.join(dataHome, "attachments", "mobile");
      const idlePart = path.join(mobileDir, `.part-${idleStart.uploadId}`);
      assert.equal(timers.size, 1);
      assert.ok(getActiveUploadPaths().includes(await fs.realpath(idlePart)));

      // Advance fake clock past idle deadline (10s): timer fires automatically with no peer request!
      await advanceTo(fakeNow + 10_000);
      assert.equal(getActiveUploadPaths().length, 0);
      await assert.rejects(() => fs.stat(idlePart));
      assert.ok(
        logged.some((e) => e.event === "lens.attachments.upload_expired" && e.data?.reason === "idle_timeout"),
      );
      await assert.rejects(
        () => desktop.invoke("uploadAttachmentFinish", { uploadId: idleStart.uploadId }),
        /expired/,
      );

      // 2. Chunked upload active past idle interval still hits max_lifetime deadline (25s).
      const longStart = await desktop.invoke("uploadAttachmentStart", {
        name: "slow.bin",
        mimeType: "application/octet-stream",
        size: 100,
        image: false,
      });
      const longPart = path.join(mobileDir, `.part-${longStart.uploadId}`);
      await advanceTo(fakeNow + 8_000);
      await desktop.invoke("uploadAttachmentChunk", {
        uploadId: longStart.uploadId,
        offset: 0,
        base64: Buffer.from("hello").toString("base64"),
      });
      // Advance 17_000ms more (total 25_000ms lifetime): max_lifetime timer fires even though idle was only 17s? Wait:
      // idle would fire at +10s, so write one more chunk at +9s, then advance +8s to hit +25s total lifetime.
      await advanceTo(fakeNow + 9_000);
      await desktop.invoke("uploadAttachmentChunk", {
        uploadId: longStart.uploadId,
        offset: 5,
        base64: Buffer.from("world").toString("base64"),
      });
      await advanceTo(fakeNow + 8_000);
      assert.equal(getActiveUploadPaths().length, 0);
      await assert.rejects(() => fs.stat(longPart));
      assert.ok(
        logged.some((e) => e.event === "lens.attachments.upload_expired" && e.data?.reason === "max_lifetime"),
      );

      // 3. Successful finish cancels its timer cleanly.
      const okStart = await desktop.invoke("uploadAttachmentStart", {
        name: "ok.txt",
        mimeType: "text/plain",
        size: 4,
        image: false,
      });
      assert.equal(timers.size, 1);
      await desktop.invoke("uploadAttachmentChunk", {
        uploadId: okStart.uploadId,
        offset: 0,
        base64: Buffer.from("done").toString("base64"),
      });
      const savedPath = await desktop.invoke("uploadAttachmentFinish", { uploadId: okStart.uploadId });
      assert.ok((await fs.stat(savedPath)).isFile());
      assert.equal(timers.size, 0);

      // 4. close() cancels pending timers for any in-flight uploads.
      await desktop.invoke("uploadAttachmentStart", {
        name: "closing.bin",
        mimeType: "application/octet-stream",
        size: 10,
        image: false,
      });
      assert.equal(timers.size, 1);
    } finally {
      desktop.close();
    }
    assert.equal(timers.size, 0);
    assert.equal(getActiveUploadPaths().length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
