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
  const hidden = { ...missing, hidden: true };
  assert.deepEqual(read([hidden, { ...missing, hidden: "yes" }, { ...anchor, hidden: true }]).anchors, [hidden, missing, anchor]);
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

test("a size report carries whole CSS pixels only, with the guest's scroll top (C47 R board)", () => {
  assert.deepEqual(parseReport(JSON.stringify({ type: "size", width: 1280, height: 2400, extra: 1 })), {
    type: "size",
    width: 1280,
    height: 2400,
    top: 0,
  });
  assert.deepEqual(parseReport(JSON.stringify({ type: "size", width: 1360, height: 2400, top: 640 })), {
    type: "size",
    width: 1360,
    height: 2400,
    top: 640,
  });
  for (const top of [-1, 1.5, "3", 2_000_000]) {
    assert.equal(parseReport(JSON.stringify({ type: "size", width: 1360, height: 2400, top })), null, String(top));
  }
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
    type: "size", width: 800, height: 40000, top: 0,
  });
  assert.deepEqual(send(good), good);
});

test("a design run board's saved text edits reach the guest only as bounded key/text pairs (C47 R)", async () => {
  const guest = Object.assign(new EventEmitter(), {
    id: 7, hostWebContents: { getZoomFactor: () => 1 }, calls: [],
    executeJavaScriptInIsolatedWorld: async (_world, scripts) => { guest.calls.push(scripts[0].code); return true; },
  });
  const picking = createMockupPicking({ randomNonce: () => "n" });
  await picking.set(guest, false, () => {}, [], undefined, [
    { key: "element:0.1", text: "Your agents" },
    { key: "not-a-key", text: "x" },
    { key: "element:0.2", text: "y".repeat(4001) },
  ]);
  const code = guest.calls.at(-1);
  assert.match(code, /"element:0\.1","text":"Your agents"/);
  assert.doesNotMatch(code, /not-a-key/);
  assert.doesNotMatch(code, /y{4001}/);
});

// Edit (an element). Lens arms the guest with a checked change set; the page reports what the
// inspector shows, bounded; inspect reports pass only while Edit is on.
test("an edit spec reaches the page checked: unknown kinds, unsafe values and bad keys are dropped", async () => {
  const { sanitizeEditSpec } = require("./mockupPicker.cjs");
  const spec = sanitizeEditSpec({
    on: true,
    ops: [
      { id: "a", kind: "text", selector: "main#app > h2:nth-of-type(2)", text: "Connected services" },
      { id: "b", kind: "style", selector: "div.actions", set: { gap: "12px" } },
      { id: "c", kind: "style", selector: "p", set: { color: "url(javascript:alert(1))" } },
      { id: "d", kind: "style", selector: "p", set: { "background-image": "none" } },
      { id: "e", kind: "script", selector: "p" },
      { id: "f", kind: "move", selector: "p", dir: 3 },
    ],
    select: { serial: 4, key: "element:2.4", selector: "p" },
    marks: [{ n: 1, selector: "h2" }, { n: "x", selector: "p" }],
    hot: "h2",
  });
  assert.deepEqual(spec.ops.map((op) => op.id), ["a", "b"]);
  assert.deepEqual(spec.select, { serial: 4, key: "element:2.4", selector: "p" });
  assert.deepEqual(spec.marks, [{ n: 1, selector: "h2" }]);
  assert.equal(sanitizeEditSpec({ on: false }), null);
  assert.equal(sanitizeEditSpec(null), null);
});

test("the guest is armed with the engine and the checked spec; inspect reports pass only while editing", async () => {
  const codes = [];
  const guest = Object.assign(new EventEmitter(), {
    id: 7, hostWebContents: { getZoomFactor: () => 1 },
    executeJavaScriptInIsolatedWorld: async (_world, scripts) => { codes.push(scripts[0].code); return true; },
  });
  const reports = [];
  const picking = createMockupPicking({ randomNonce: () => "n" });
  await picking.set(guest, false, (r) => reports.push(r), [], undefined, [],
    { on: true, ops: [{ id: "a", kind: "remove", selector: "div.later" }, { id: "z", kind: "eval", selector: "p" }], select: null, marks: [], hot: null });
  assert.match(codes[0], /^function mockupEditEngine\(doc\)/);
  assert.match(codes[0], /"div\.later"/);
  assert.doesNotMatch(codes[0], /"eval"/);
  const info = { selector: "button", tag: "button", name: "Sync now", rect: [0.1, 0.2, 0.1, 0.05], size: [118, 40],
    color: { value: "#ffffff", token: null }, fill: { value: "#121212", token: "--lens-bg-tertiary" }, script: "drop me" };
  guest.emit("console-message", { message: "lens-pick:n:" + JSON.stringify({ type: "inspect", info, failed: ["a"] }) });
  assert.equal(reports.at(-1).type, "inspect");
  assert.equal(reports.at(-1).info.name, "Sync now");
  assert.equal(reports.at(-1).info.script, undefined);
  assert.deepEqual(reports.at(-1).failed, ["a"]);
  // A colour that is not a colour, or a rect off the page, refuses the report.
  assert.equal(parseReport(JSON.stringify({ type: "inspect", info: { ...info, rect: [0, 0, 2, 1] } })), null);
  assert.equal(parseReport(JSON.stringify({ type: "inspect", info: { ...info, fill: { value: "red;x", token: null } } })).info.fill.value, "transparent");
  // Leaving Edit: the page's inspect reports are not passed on.
  await picking.set(guest, false, (r) => reports.push(r), [], undefined, [], null);
  const count = reports.length;
  guest.emit("console-message", { message: "lens-pick:n:" + JSON.stringify({ type: "inspect", info, failed: [] }) });
  assert.equal(reports.length, count);
});

test("sanitizePickerTheme validates colors and clamps scale, rejecting CSS injection", async () => {
  const { sanitizePickerTheme } = require("./mockupPicker.cjs");
  assert.deepEqual(sanitizePickerTheme(null), { accent: "#2563eb", onAccent: "#ffffff", scale: 1 });
  assert.deepEqual(
    sanitizePickerTheme({ accent: "#16a34a", onAccent: "#111111", scale: 24 / 17 }),
    { accent: "#16a34a", onAccent: "#111111", scale: 1.412 },
  );
  assert.deepEqual(
    sanitizePickerTheme({ accent: "rgb(217, 119, 6)", onAccent: "hsl(0 0% 100%)", scale: 0.2 }),
    { accent: "rgb(217, 119, 6)", onAccent: "hsl(0 0% 100%)", scale: 0.75 },
  );
  assert.deepEqual(
    sanitizePickerTheme({ accent: "#16a34a;background:url(evil)", onAccent: "expression(1)", scale: 9 }),
    { accent: "#2563eb", onAccent: "#ffffff", scale: 1.6 },
  );

  const codes = [];
  const guest = Object.assign(new EventEmitter(), {
    id: 9, hostWebContents: { getZoomFactor: () => 1 },
    executeJavaScriptInIsolatedWorld: async (_world, scripts) => { codes.push(scripts[0].code); return true; },
  });
  const picking = createMockupPicking({ randomNonce: () => "t" });
  await picking.set(guest, true, () => {}, [], undefined, [], null, {
    accent: "#d97706",
    onAccent: "#111111",
    scale: 1.412,
  });
  assert.match(codes[0], /"accent":"#d97706","onAccent":"#111111","scale":1\.412/);
});
