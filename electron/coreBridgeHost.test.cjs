"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createCoreBridgeHost, runOneTimeTakeover } = require("./coreBridgeHost.cjs");

test("createCoreBridgeHost loads lazily, fails softly when bridge is away, and recovers on retry", async () => {
  let attempts = 0;
  const warnings = [];
  const host = createCoreBridgeHost({
    name: "plugins",
    load: () => ({ ok: true }),
    start: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("bridge offline");
      return { ready: true };
    },
    warn: (ev) => warnings.push(ev),
  });

  await assert.rejects(() => host.getService(), /bridge offline/);
  assert.equal(host.isAvailable(), false);
  assert.deepEqual(warnings, ["core.plugins.bridge_unavailable"]);

  const svc = await host.getService();
  assert.deepEqual(svc, { ready: true });
  assert.equal(host.isAvailable(), true);
  assert.equal(await host.getService(), svc);
  assert.equal(attempts, 2);
});

test("runOneTimeTakeover copies once and leaves legacy data untouched", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "core-bridge-takeover-"));
  try {
    const markerPath = path.join(dir, ".taken-over.json");
    let applied = 0;
    const first = await runOneTimeTakeover({
      markerPath,
      readLegacy: async () => ({ count: 2 }),
      apply: async (data) => {
        applied += data.count;
        return { copied: data.count };
      },
    });
    assert.equal(first.ran, true);
    assert.equal(applied, 2);
    assert.equal(fs.existsSync(markerPath), true);

    const second = await runOneTimeTakeover({
      markerPath,
      readLegacy: async () => ({ count: 99 }),
      apply: async () => {
        applied += 99;
        return {};
      },
    });
    assert.equal(second.ran, false);
    assert.equal(second.reason, "already_taken_over");
    assert.equal(applied, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
