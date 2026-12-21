import assert from "node:assert/strict";
import test from "node:test";
import {
  RAIL_GATE_DESKTOP_WIDTHS,
  RAIL_GATE_PHONE_WIDTHS,
  RAIL_GATE_TEXT_SIZES,
  RIGHT_RAIL_BAD_SIZES,
  RIGHT_RAIL_GATE_VIEWPORTS,
  buildWorkspaceRailFixture,
  evaluateRailLayout,
  evaluateRightRailLayout,
} from "./workspace-rail-layout-gate.mjs";

const clean = () => ({
  rail: true,
  railWidth: 320,
  scrollers: [{ name: "rail", scrollWidth: 320, clientWidth: 320 }],
  escapes: [],
  clipped: [],
  overlaps: [],
  edit: { inViewport: true, hit: true, hitBy: "lens-ws-customize", opens: true },
  settings: { inViewport: true, hit: true, hitBy: "lens-rl-row" },
  pair: { stacked: false, sideBySide: true, expectStacked: false },
  dock: { bar: 38, tabWidth: 50, tabHeight: 28, rootScale: 1 },
  openTabs: false,
});

test("rail gate fixture has long names and enough rows to fill every section", () => {
  const { members, threads, projects, items } = buildWorkspaceRailFixture();
  assert.ok(members.length >= 8);
  assert.ok(threads.length >= 5);
  assert.ok(projects.length >= 4);
  assert.ok(items.filter((i) => i.owner === "human").length >= 4);
  for (const rows of [members, threads, projects]) assert.ok(rows.some((row) => row.name.length > 40));
});

test("rail gate covers both sides of the breakpoint, both text sizes and the phone", () => {
  assert.ok(RAIL_GATE_DESKTOP_WIDTHS.includes("min") && RAIL_GATE_DESKTOP_WIDTHS.includes("max"));
  assert.ok(RAIL_GATE_DESKTOP_WIDTHS.some((w) => typeof w === "number" && w < 301));
  assert.ok(RAIL_GATE_DESKTOP_WIDTHS.some((w) => typeof w === "number" && w > 304));
  assert.ok(RAIL_GATE_TEXT_SIZES.large > RAIL_GATE_TEXT_SIZES.default);
  assert.deepEqual(RAIL_GATE_PHONE_WIDTHS, [360, 390, 430]);
});

test("a clean width passes", () => {
  assert.deepEqual(evaluateRailLayout(clean()), []);
});

test("each regression the gate guards fails the width", () => {
  const cases = [
    [(r) => { r.scrollers.push({ name: "lens-ws-section", scrollWidth: 340, clientWidth: 300 }); }, /horizontal overflow/],
    [(r) => { r.escapes.push({ name: "lens-ws-count", by: 12 }); }, /extends past the rail/],
    [(r) => { r.clipped.push("nx-workspace-more[Show all 9] label wraps onto 2 lines"); }, /wraps/],
    [(r) => { r.overlaps.push(["button[Agents]", "nx-ws-person"]); }, /overlap/],
    [(r) => { r.openTabs = true; }, /Open tabs/],
    [(r) => { r.edit.hit = false; r.edit.hitBy = "lens-tile-split-handle"; }, /covered/],
    [(r) => { r.edit.inViewport = false; }, /outside the viewport/],
    [(r) => { r.edit.opens = false; }, /did not open/],
    [(r) => { r.edit = null; }, /missing/],
    [(r) => { r.pair = { stacked: true, sideBySide: false, expectStacked: false }; }, /stacked at/],
    [(r) => { r.pair = { stacked: false, sideBySide: true, expectStacked: true }; }, /side by side at/],
    [(r) => { r.dock.bar = 32; }, /dock is 32px/],
    [(r) => { r.minWidth = true; r.railWidth = 29; }, /narrowest width is 29px/],
    [(r) => { r.maxWidth = true; r.railWidth = 1399; }, /widest width is 1399px/],
  ];
  for (const [mutate, message] of cases) {
    const report = clean();
    mutate(report);
    const failures = evaluateRailLayout(report);
    assert.ok(failures.some((f) => message.test(f)), `${message}: ${JSON.stringify(failures)}`);
  }
});

test("the dock follows the text size on the desktop and keeps 44px touch targets on the phone", () => {
  const large = clean();
  large.dock = { bar: 46.4, tabWidth: 60, tabHeight: 34, rootScale: 1.22 };
  assert.deepEqual(evaluateRailLayout(large, { uiSize: 22 }), []);
  large.dock.bar = 38;
  assert.ok(evaluateRailLayout(large, { uiSize: 22 }).some((f) => /dock/.test(f)));
  const phone = clean();
  phone.dock = { bar: 56, tabWidth: 70, tabHeight: 44, rootScale: 0.83 };
  assert.deepEqual(evaluateRailLayout(phone, { phone: true }), []);
  phone.dock.tabHeight = 30;
  assert.ok(evaluateRailLayout(phone, { phone: true }).some((f) => /touch target/.test(f)));
});

const cleanRight = () => ({
  side: { width: 381, height: 1077, left: 1181 },
  chat: { width: 883, left: 292 },
  maximized: false,
  overChat: [],
  escapes: [],
  hitsOverChat: [],
  filesHeadPainted: true,
  actions: [
    { name: "Read mode", found: true, inside: true, hit: true, hitBy: "file-mode-option" },
    { name: "Edit file", found: true, inside: true, hit: true, hitBy: "file-mode-option" },
  ],
  body: { inside: true, hit: true, hitBy: "cm-line", height: 23 },
  mainTitle: { inside: true, hit: true, hitBy: "lens-surface-frame-title" },
  headerSeatPainted: false,
  railOverlap: false,
  minPx: 272,
  maxPx: 862,
});

test("right rail gate covers Operator's window, a narrower one and damaged stored widths", () => {
  assert.deepEqual(RIGHT_RAIL_GATE_VIEWPORTS[0], { name: "host", width: 1568, height: 1121 });
  assert.ok(RIGHT_RAIL_GATE_VIEWPORTS.some((v) => v.width < 1568 && v.width >= 1000));
  for (const bad of [0, null]) assert.ok(RIGHT_RAIL_BAD_SIZES.includes(bad));
});

test("right rail verdict passes a clean rail in every state", () => {
  assert.deepEqual(evaluateRightRailLayout(cleanRight(), { state: "expanded" }), []);
  assert.deepEqual(evaluateRightRailLayout({ ...cleanRight(), side: null, filesHeadPainted: false, actions: [], body: null }, { state: "collapsed" }), []);
  assert.deepEqual(evaluateRightRailLayout({ ...cleanRight(), maximized: true, filesHeadPainted: false }, { state: "maximized" }), []);
});

test("right rail verdict flags Operator's state: toolbar over an expanded chat", () => {
  const fails = evaluateRightRailLayout({
    ...cleanRight(),
    maximized: true,
    overChat: [{ name: "lens-button[python-drills.py]", box: "1313,90,132,28" }],
    hitsOverChat: ["1128,90"],
    headerSeatPainted: true,
  }, { state: "maximized" });
  assert.ok(fails.some((f) => /paint over the chat column/.test(f)));
  assert.ok(fails.some((f) => /takes clicks over the chat/.test(f)));
  assert.ok(fails.some((f) => /Files toolbar paints over the expanded chat/.test(f)));
  assert.ok(fails.some((f) => /header seat/.test(f)));
});

test("right rail verdict flags a sliver, a hidden body, a cut toolbar and a covered title", () => {
  const fails = evaluateRightRailLayout({
    ...cleanRight(),
    side: { width: 63, height: 1077, left: 1499 },
    actions: [{ name: "Read mode", found: true, inside: false, hit: false, hitBy: "nothing" }, { name: "Edit file", found: false }],
    body: { inside: false, hit: false, hitBy: "nothing", height: 924 },
    mainTitle: { inside: true, hit: false, hitBy: "files-rail-head" },
    escapes: [{ name: "files-rail-head", by: 300 }],
  }, { state: "expanded" });
  for (const pattern of [/at least 272px/, /Read mode is cut off/, /Edit file is missing/, /file body is hidden/, /title is cut or covered/, /extends past the right rail/])
    assert.ok(fails.some((f) => pattern.test(f)), String(pattern));
  assert.ok(evaluateRightRailLayout({ ...cleanRight(), side: { width: 1143, height: 1, left: 0 } }, { state: "expanded" })
    .some((f) => /at most 862px/.test(f)));
});
