// T-1806 (re-ported from T-910 story 4): pop-outs are real OS windows. Lens main makes them (the main window's own
// creator), moves tabs between windows as checked data, hands a terminal tab's PTY to the
// new window, returns a closed pop-out's tabs to the main window, and restores pop-outs
// one at a time.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createWorkbenchWindows } = require("./workbenchWindows.cjs");

function fakeWindow(id) {
  const win = new EventEmitter();
  win.webContents = new EventEmitter();
  win.webContents.id = id;
  win.destroyed = false;
  win.isDestroyed = () => win.destroyed;
  win.sent = [];
  win.focused = 0;
  win.focus = () => { win.focused += 1; };
  win.show = () => {};
  win.setTitle = (title) => { win.title = title; };
  win.close = () => {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    win.emit("close", event);
    if (event.defaultPrevented) return;
    win.destroyed = true;
    win.emit("closed");
  };
  return win;
}

function harness({ records = null, handOff } = {}) {
  let nextId = 1;
  const created = [];
  const stored = { value: records };
  const timers = [];
  const manager = createWorkbenchWindows({
    async createWindow({ windowId, bounds, onCreated }) {
      const win = fakeWindow(++nextId);
      win.windowId = windowId;
      win.bounds = bounds;
      created.push(win);
      onCreated(win);
      return win;
    },
    send(win, channel, payload) {
      win.sent.push({ channel, payload });
    },
    terminal: { handOff: handOff ?? (() => ({ handedOff: false })) },
    store: {
      read() {
        if (stored.value === "corrupt") throw new SyntaxError("bad json");
        return stored.value;
      },
      write(value) {
        stored.value = value;
      },
    },
    newWindowId: () => `popout-${created.length + 1}`,
    timers: {
      setTimeout(fn, ms) {
        const timer = { fn, ms, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimeout(timer) {
        if (timer) timer.cleared = true;
      },
    },
  });
  const main = fakeWindow(1);
  manager.attachMain(main);
  const event = (win) => ({ sender: win.webContents });
  const fire = (ms) => {
    for (const timer of timers) {
      if (!timer.cleared && timer.ms === ms) {
        timer.cleared = true;
        timer.fn();
      }
    }
  };
  return { manager, main, created, stored, event, fire, timers };
}

const tab = (surfaceId, extra = {}) => ({
  surfaceId,
  input: { kind: "chat", sessionId: `s-${surfaceId}`, title: surfaceId, surfaceId },
  state: { draft: { text: "hi" } },
  ...extra,
});

async function settle() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function lastInbox(win) {
  return win.sent.filter((entry) => entry.channel === "lens:window-inbox").at(-1)?.payload;
}

test("Pop out makes a pop-out window, delivers the tab with its state, and resolves once the pop-out takes it", async () => {
  const h = harness();
  const moving = h.manager.handlers["lens:window-move-tabs"](h.event(h.main), { target: { kind: "new" }, tabs: [tab("timber")] });
  await settle();
  assert.equal(h.created.length, 1);
  const popout = h.created[0];
  assert.match(popout.windowId, /^popout-/);
  // The new window pulls its inbox when its renderer is ready: the tab is waiting there.
  const inbox = h.manager.handlers["lens:window-take-inbox"](h.event(popout));
  assert.equal(inbox.windowId, popout.windowId);
  assert.equal(inbox.deliveries.length, 1);
  assert.deepEqual(inbox.deliveries[0].tabs[0].state, { draft: { text: "hi" } });
  assert.equal(inbox.deliveries[0].fromWindowId, "main");
  h.manager.onInboxAck(h.event(popout), { requestId: inbox.deliveries[0].requestId, ok: true, surfaceIds: ["timber"] });
  const result = await moving;
  assert.deepEqual(result, { ok: true, windowId: popout.windowId, surfaceIds: ["timber"] });
  assert.ok(popout.focused > 0, "the new window comes forward");
  assert.deepEqual(h.stored.value.popouts.map((record) => record.windowId), [popout.windowId]);
});

test("only the destination's own acknowledgement counts; a refusal rejects the move", async () => {
  const h = harness();
  const moving = h.manager.handlers["lens:window-move-tabs"](h.event(h.main), { target: { kind: "new" }, tabs: [tab("timber")] });
  await settle();
  const popout = h.created[0];
  const { deliveries } = h.manager.handlers["lens:window-take-inbox"](h.event(popout));
  // Another window cannot acknowledge for it.
  h.manager.onInboxAck(h.event(h.main), { requestId: deliveries[0].requestId, ok: true });
  h.manager.onInboxAck(h.event(popout), { requestId: deliveries[0].requestId, ok: false, error: "no room" });
  await assert.rejects(moving, /no room/);
});

test("a terminal tab's PTY is handed to the destination before it takes the tab, and handed back if it refuses", async () => {
  const calls = [];
  const h = harness({
    handOff(endpointId, from, to) {
      calls.push({ endpointId, from: from.id, to: to.id });
      return { handedOff: true };
    },
  });
  const popoutMove = h.manager.handlers["lens:window-move-tabs"](h.event(h.main), {
    target: { kind: "new" },
    tabs: [tab("shell", { terminalEndpointId: "local-shell:/repo" })],
  });
  await settle();
  const popout = h.created[0];
  assert.deepEqual(calls, [{ endpointId: "local-shell:/repo", from: 1, to: popout.webContents.id }]);
  const { deliveries } = h.manager.handlers["lens:window-take-inbox"](h.event(popout));
  assert.equal(deliveries[0].tabs[0].handedOff, true);
  h.manager.onInboxAck(h.event(popout), { requestId: deliveries[0].requestId, ok: false, error: "refused" });
  await assert.rejects(popoutMove, /refused/);
  assert.deepEqual(calls.at(-1), { endpointId: "local-shell:/repo", from: popout.webContents.id, to: 1 });
});

test("a PTY the source does not own stops the move before anything is delivered", async () => {
  const h = harness({
    handOff() {
      throw new Error("Terminal endpoint belongs to another window.");
    },
  });
  await assert.rejects(
    h.manager.handlers["lens:window-move-tabs"](h.event(h.main), {
      target: { kind: "new" },
      tabs: [tab("shell", { terminalEndpointId: "local-shell:/repo" })],
    }),
    /another window/,
  );
  assert.equal(h.created[0].destroyed, true, "the empty new window closes");
});

test("transfers are checked: plain JSON only, bounded, each tab keeps its own id, and only Lens windows may move tabs", async () => {
  const h = harness();
  const move = h.manager.handlers["lens:window-move-tabs"];
  await assert.rejects(move({ sender: {} }, { target: { kind: "new" }, tabs: [tab("a")] }), /Only a Lens window/);
  await assert.rejects(move(h.event(h.main), { target: { kind: "new" }, tabs: [{ ...tab("a"), input: { kind: "chat", surfaceId: "b" } }] }), /own surface id/);
  await assert.rejects(move(h.event(h.main), { target: { kind: "new" }, tabs: [{ ...tab("a"), state: { big: "x".repeat(300000) } }] }), /exceeds/);
  await assert.rejects(move(h.event(h.main), { target: { kind: "new" }, tabs: [{ ...tab("a"), state: { when: new Date() } }] }), /plain JSON/);
  await assert.rejects(move(h.event(h.main), { target: { kind: "window", windowId: "../x" }, tabs: [tab("a")] }), /names a new window/);
  await assert.rejects(move(h.event(h.main), { target: { kind: "window", windowId: "main" }, tabs: [tab("a")] }), /already in that window/);
  assert.equal(h.created.length, 0);
});

test("closing a pop-out asks it to return its tabs; a hung pop-out's saved tabs go to the main window, then it closes", async () => {
  const h = harness();
  const popoutEntry = await h.manager.openPopout({});
  const popout = popoutEntry.win;
  h.manager.handlers["lens:window-take-inbox"](h.event(h.main));
  popout.close();
  assert.equal(popout.destroyed, false, "the close waits for the tabs to come back");
  assert.ok(popout.sent.some((entry) => entry.channel === "lens:window-close-requested"));
  // The pop-out never answers: the main window adopts its saved layout.
  h.fire(6000);
  await settle();
  const delivery = lastInbox(h.main);
  assert.equal(delivery.adoptWindowId, popout.windowId);
  assert.equal(delivery.forgetWindowId, popout.windowId);
  h.manager.onInboxAck(h.event(h.main), { requestId: delivery.requestId, ok: true });
  await settle();
  assert.equal(popout.destroyed, true);
  assert.deepEqual(h.stored.value.popouts, []);
});

test("a pop-out that returns its tabs itself closes once the main window has them", async () => {
  const h = harness();
  const popout = (await h.manager.openPopout({})).win;
  h.manager.handlers["lens:window-take-inbox"](h.event(h.main));
  popout.close();
  const back = h.manager.handlers["lens:window-move-tabs"](h.event(popout), {
    target: { kind: "window", windowId: "main" },
    tabs: [tab("timber")],
    closeSource: true,
  });
  await settle();
  const delivery = lastInbox(h.main);
  assert.equal(delivery.forgetWindowId, popout.windowId);
  h.manager.onInboxAck(h.event(h.main), { requestId: delivery.requestId, ok: true, surfaceIds: ["timber"] });
  await back;
  assert.equal(popout.destroyed, true);
  assert.deepEqual(h.stored.value.popouts, []);
});

test("closing the main window ends the app: pop-outs close as they are and are kept for the next start", async () => {
  const h = harness();
  const popout = (await h.manager.openPopout({})).win;
  h.main.close();
  assert.equal(popout.destroyed, true);
  assert.deepEqual(h.stored.value.popouts.map((record) => record.windowId), [popout.windowId]);
});

test("restore opens saved pop-outs one at a time (each after the previous is ready) and adopts those past the cap", async () => {
  const saved = Array.from({ length: 8 }, (_, index) => ({ windowId: `popout-r${index}`, bounds: { width: 900, height: 700 } }));
  const h = harness({ records: { version: 1, popouts: saved } });
  h.manager.handlers["lens:window-take-inbox"](h.event(h.main));
  const restoring = h.manager.restore();
  await settle();
  assert.equal(h.created.length, 1, "the second waits for the first to be ready");
  h.manager.handlers["lens:window-take-inbox"](h.event(h.created[0]));
  await settle();
  assert.equal(h.created.length, 2);
  for (let index = 1; index < 6; index += 1) {
    h.manager.handlers["lens:window-take-inbox"](h.event(h.created[index]));
    await settle();
  }
  // Past the cap (6): their saved tabs go to the main window instead of another window.
  for (let index = 0; index < 2; index += 1) {
    const delivery = lastInbox(h.main);
    assert.ok(delivery?.adoptWindowId?.startsWith("popout-r"));
    h.manager.onInboxAck(h.event(h.main), { requestId: delivery.requestId, ok: true });
    await settle();
  }
  await restoring;
  assert.equal(h.created.length, 6);
  assert.deepEqual(h.created.map((win) => win.windowId), saved.slice(0, 6).map((record) => record.windowId));
  assert.deepEqual(h.stored.value.popouts.map((record) => record.windowId), saved.slice(0, 6).map((record) => record.windowId));
});

test("a missing or unreadable pop-out list restores nothing", async () => {
  for (const records of [null, "corrupt", { version: 99, popouts: [{ windowId: "popout-x" }] }]) {
    const h = harness({ records });
    await h.manager.restore();
    assert.equal(h.created.length, 0);
  }
});

test("focus another window's tab: that window gets the request and comes forward", async () => {
  const h = harness();
  const popout = (await h.manager.openPopout({})).win;
  assert.equal(
    h.manager.handlers["lens:window-focus-tab"](h.event(h.main), { windowId: popout.windowId, surfaceId: "timber", openFile: "/p/plan.md" }),
    true,
  );
  assert.deepEqual(popout.sent.at(-1), { channel: "lens:window-focus-tab", payload: { surfaceId: "timber", openFile: "/p/plan.md" } });
  assert.ok(popout.focused > 0);
  assert.throws(() => h.manager.handlers["lens:window-focus-tab"]({ sender: {} }, { windowId: "main", surfaceId: "x" }), /Only a Lens window/);
});

test("every window learns what the others hold", async () => {
  const h = harness();
  const popout = (await h.manager.openPopout({})).win;
  h.manager.handlers["lens:window-publish"](h.event(popout), { title: "Timber", surfaces: [{ id: "timber", kind: "chat" }] });
  const list = h.main.sent.filter((entry) => entry.channel === "lens:windows-changed").at(-1).payload;
  assert.deepEqual(list.map((entry) => [entry.windowId, entry.kind, entry.surfaces.length]), [
    ["main", "main", 0],
    [popout.windowId, "popout", 1],
  ]);
  assert.equal(popout.title, "Lens · Timber");
});

// --- T-1806: a pop-out's layout is mirrored in Lens main (the T-1724 storage-failure pattern) ---

const layoutOf = (surfaceId) =>
  JSON.stringify({ schemaVersion: 2, surfaces: { [surfaceId]: { id: surfaceId, kind: "chat" } }, regions: {} });

test("a pop-out's saved layout is mirrored on disk and handed back on restore, even when its renderer storage lost it", async () => {
  const h = harness();
  const popout = (await h.manager.openPopout({})).win;
  const save = h.manager.handlers["lens:window-save-layout"];
  assert.equal(save(h.event(popout), layoutOf("timber")), true);
  assert.equal(h.stored.value.popouts[0].layout, layoutOf("timber"));
  // The main window keeps its own saved layout: it never mirrors here.
  assert.equal(save(h.event(h.main), layoutOf("main")), false);
  // Next start: the restored pop-out is told its layout when it pulls its inbox.
  const next = harness({ records: h.stored.value });
  const restoring = next.manager.restore();
  await settle();
  const inbox = next.manager.handlers["lens:window-take-inbox"](next.event(next.created[0]));
  assert.equal(inbox.savedLayout, layoutOf("timber"));
  await restoring;
});

test("a hung pop-out's mirrored layout goes with its tabs to the main window on close", async () => {
  const h = harness();
  const popout = (await h.manager.openPopout({})).win;
  h.manager.handlers["lens:window-save-layout"](h.event(popout), layoutOf("timber"));
  h.manager.handlers["lens:window-take-inbox"](h.event(h.main));
  popout.close();
  h.fire(6000);
  await settle();
  const delivery = lastInbox(h.main);
  assert.equal(delivery.adoptWindowId, popout.windowId);
  assert.equal(delivery.adoptLayout, layoutOf("timber"));
  h.manager.onInboxAck(h.event(h.main), { requestId: delivery.requestId, ok: true });
  await settle();
  assert.equal(popout.destroyed, true);
  // Closed on purpose: a late save does not bring its record back.
  assert.equal(h.manager.handlers["lens:window-save-layout"](h.event(popout), layoutOf("late")), false);
  assert.deepEqual(h.stored.value.popouts, []);
});

test("saved layouts are checked: a bounded JSON object only", async () => {
  const h = harness();
  const popout = (await h.manager.openPopout({})).win;
  const save = h.manager.handlers["lens:window-save-layout"];
  for (const bad of ["", "not json", "[1,2]", '{"__proto__":{"x":1}}', 42, null, "x".repeat(2 * 1024 * 1024 + 1)]) {
    assert.throws(() => save(h.event(popout), bad), /Invalid window layout|Forbidden/);
  }
  assert.equal(h.stored.value.popouts[0].layout, undefined);
});

test("a subframe of a Lens window cannot drive the window IPC", async () => {
  const h = harness();
  const popout = (await h.manager.openPopout({})).win;
  popout.webContents.mainFrame = { url: "lens" };
  const fromSubframe = { sender: popout.webContents, senderFrame: { url: "lens#child" } };
  await assert.rejects(
    h.manager.handlers["lens:window-move-tabs"](fromSubframe, { target: { kind: "window", windowId: "main" }, tabs: [tab("timber")] }),
    /Only a Lens window/,
  );
  assert.equal(h.manager.handlers["lens:window-save-layout"](fromSubframe, layoutOf("timber")), false);
  assert.equal(h.manager.handlers["lens:window-close-self"](fromSubframe), false);
  assert.deepEqual(h.manager.handlers["lens:window-take-inbox"](fromSubframe), { windowId: null, deliveries: [] });
});
