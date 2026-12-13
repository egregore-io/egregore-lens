const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createMockupPicking, parseReport } = require("./mockupPicker.cjs");

function testGuest(zoom) {
  const guest = Object.assign(new EventEmitter(), {
    id: 1, hostWebContents: { getZoomFactor: () => zoom },
    executeJavaScriptInIsolatedWorld: async () => true,
  });
  const reports = [];
  createMockupPicking({ randomNonce: () => "test" }).set(guest, true, value => reports.push(value));
  return value => {
    guest.emit("console-message", { message: "lens-pick:test:" + JSON.stringify(value) });
    return reports.at(-1);
  };
}

const good = { type: "pick", key: "element:0.3.1", label: "div.s-row.quiet", quote: "Quiet hours", rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.05 } };

test("anchor geometry is bounded and a missing target is explicit", () => {
  const read = anchors => parseReport(JSON.stringify({ type: "anchors", anchors }));
  const anchor = { key: good.key, rect: [0.1, 0.2, 0.3, 0.4] };
  const missing = { key: "element:2", rect: null };
  assert.deepEqual(read([{ ...anchor, extra: "untrusted" }, missing]).anchors, [anchor, missing]);
  for (const bad of [null, [null], [good], [{ ...anchor, key: "body" }],
    [{ ...anchor, rect: [0, 0, 0, 2] }], Array(513).fill(anchor)]) {
    assert.equal(read(bad), null);
  }
});

test("a well-formed pick passes through with only its known fields", () => {
  assert.deepEqual(parseReport(JSON.stringify({ ...good, extra: "<script>" })), good);
});

test("malformed or oversized picks are dropped", () => {
  const bad = [
    "not json",
    JSON.stringify({ ...good, key: "html:0.1" }),
    JSON.stringify({ ...good, key: "element:0.a" }),
    JSON.stringify({ ...good, label: "x".repeat(81) }),
    JSON.stringify({ ...good, quote: "x".repeat(281) }),
    JSON.stringify({ ...good, rect: { ...good.rect, x: 1.5 } }),
    JSON.stringify({ ...good, rect: { ...good.rect, width: Number.NaN } }),
    JSON.stringify({ ...good, rect: null }),
    JSON.stringify({ ...good, type: undefined }),
    JSON.stringify({ type: "size", width: 0, height: 10 }),
    JSON.stringify({ type: "size", width: 10.5, height: 10 }),
    JSON.stringify({ type: "size", width: 10 }),
    "null",
  ];
  for (const text of bad) assert.equal(parseReport(text), null, text);
});

test("a size report carries whole CSS pixels only", () => {
  assert.deepEqual(parseReport(JSON.stringify({ type: "size", width: 1280, height: 2400, extra: 1 })), {
    type: "size",
    width: 1280,
    height: 2400,
  });
});

test("a 100dvh guest inside a zoomed workbench reaches a fixed height, not a feedback loop", () => {
  for (const zoom of [1, 1.095445156097412, 1.2]) {
    const send = testGuest(zoom);
    let height = 800;
    for (let frame = 0; frame < 20; frame++) {
      const size = send({ type: "size", width: 960, height: Math.round(height * zoom) });
      height = size.height;
    }
    assert.equal(height, 800);
  }
});

test("tall mock-ups keep their full height and page-relative pick coordinates", () => {
  const send = testGuest(1.25);
  assert.deepEqual(send({ type: "size", width: 1000, height: 50000 }), {
    type: "size", width: 800, height: 40000,
  });
  assert.deepEqual(send(good), good);
});
