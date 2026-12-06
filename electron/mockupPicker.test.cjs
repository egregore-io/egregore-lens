const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseReport } = require("./mockupPicker.cjs");

const good = { type: "pick", key: "element:0.3.1", label: "div.s-row.quiet", quote: "Quiet hours", rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.05 } };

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
