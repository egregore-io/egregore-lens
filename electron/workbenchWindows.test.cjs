// (shared window handling): pop-outs are real OS windows. Lens main makes them (the main window's own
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

function harness({ records = null, handOff, deferQuit } = {}) {
  let nextId = 1;
  const created = [];
  const stored = { value: records };
  const timers = [];
  const logged = [];
  const manager = createWorkbenchWindows({
    deferQuit,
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
    log: (_tag, event, _summary, _level, outcome, data) => logged.push([event, outcome, data]),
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
  return { manager, main, created, stored, event, fire, timers, logged };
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
  const moving = h.manager.handlers["lens:window-move-tabs"](h.event(h.main), { target: { kind: "new" }, tabs: [tab("tech")] });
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
  h.manager.onInboxAck(h.event(popout), { requestId: inbox.deliveries[0].requestId, ok: true, surfaceIds: ["tech"] });
  const result = await moving;
  assert.deepEqual(result, { ok: true, windowId: popout.windowId, surfaceIds: ["tech"] });
  assert.ok(popout.focused > 0, "the new window comes forward");
  assert.deepEqual(h.stored.value.popouts.map((record) => record.windowId), [popout.windowId]);
});

test("only the destination's own acknowledgement counts; a refusal rejects the move", async () => {
  const h = harness();
  const moving = h.manager.handlers["lens:window-move-tabs"](h.event(h.main), { target: { kind: "new" }, tabs: [tab("tech")] });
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
    tabs: [tab("tech")],
    closeSource: true,
  });
  await settle();
  const delivery = lastInbox(h.main);
  assert.equal(delivery.forgetWindowId, popout.windowId);
  h.manager.onInboxAck(h.event(h.main), { requestId: delivery.requestId, ok: true, surfaceIds: ["tech"] });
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
    h.manager.handlers["lens:window-focus-tab"](h.event(h.main), { windowId: popout.windowId, surfaceId: "tech", openFile: "/p/plan.md" }),
    true,
  );
  assert.deepEqual(popout.sent.at(-1), { channel: "lens:window-focus-tab", payload: { surfaceId: "tech", openFile: "/p/plan.md" } });
  assert.ok(popout.focused > 0);
  assert.throws(() => h.manager.handlers["lens:window-focus-tab"]({ sender: {} }, { windowId: "main", surfaceId: "x" }), /Only a Lens window/);
});

test("every window learns what the others hold", async () => {
  const h = harness();
  const popout = (await h.manager.openPopout({})).win;
  h.manager.handlers["lens:window-publish"](h.event(popout), { title: "Tech", surfaces: [{ id: "tech", kind: "chat" }] });
  const list = h.main.sent.filter((entry) => entry.channel === "lens:windows-changed").at(-1).payload;
  assert.deepEqual(list.map((entry) => [entry.windowId, entry.kind, entry.surfaces.length]), [
    ["main", "main", 0],
    [popout.windowId, "popout", 1],
  ]);
  assert.equal(popout.title, "Lens · Tech");
});

// --- a pop-out's layout is mirrored in Lens main (the storage-failure pattern) ---

const layoutOf = (surfaceId) =>
  JSON.stringify({ schemaVersion: 2, surfaces: { [surfaceId]: { id: surfaceId, kind: "chat" } }, regions: {} });

test("a pop-out's saved layout is mirrored on disk and handed back on restore, even when its renderer storage lost it", async () => {
  const h = harness();
  const popout = (await h.manager.openPopout({})).win;
  const save = h.manager.handlers["lens:window-save-layout"];
  assert.equal(save(h.event(popout), layoutOf("tech")), true);
  assert.equal(h.stored.value.popouts[0].layout, layoutOf("tech"));
  // The main window keeps its own saved layout: it never mirrors here.
  assert.equal(save(h.event(h.main), layoutOf("main")), false);
  // Next start: the restored pop-out is told its layout when it pulls its inbox.
  const next = harness({ records: h.stored.value });
  const restoring = next.manager.restore();
  await settle();
  const inbox = next.manager.handlers["lens:window-take-inbox"](next.event(next.created[0]));
  assert.equal(inbox.savedLayout, layoutOf("tech"));
  await restoring;
});

test("a hung pop-out's mirrored layout goes with its tabs to the main window on close", async () => {
  const h = harness();
  const popout = (await h.manager.openPopout({})).win;
  h.manager.handlers["lens:window-save-layout"](h.event(popout), layoutOf("tech"));
  h.manager.handlers["lens:window-take-inbox"](h.event(h.main));
  popout.close();
  h.fire(6000);
  await settle();
  const delivery = lastInbox(h.main);
  assert.equal(delivery.adoptWindowId, popout.windowId);
  assert.equal(delivery.adoptLayout, layoutOf("tech"));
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
    h.manager.handlers["lens:window-move-tabs"](fromSubframe, { target: { kind: "window", windowId: "main" }, tabs: [tab("tech")] }),
    /Only a Lens window/,
  );
  assert.equal(h.manager.handlers["lens:window-save-layout"](fromSubframe, layoutOf("tech")), false);
  assert.equal(h.manager.handlers["lens:window-close-self"](fromSubframe), false);
  assert.deepEqual(h.manager.handlers["lens:window-take-inbox"](fromSubframe), { windowId: null, deliveries: [] });
});

const vanish = (win) => { win.destroyed = true; win.emit("closed"); };

test("a separate window that nobody closed comes back where it stood, with its tabs, and stays away after a few times", async () => {
  const h = harness();
  const bounds = { x: 10, y: 20, width: 900, height: 700 };
  const opened = await h.manager.openPopout({ windowId: "popout-kept", bounds });
  const layout = JSON.stringify({ surfaces: { files: { kind: "files" } } });
  h.manager.handlers["lens:window-save-layout"](h.event(opened.win), layout);
  for (let times = 1; times <= 3; times += 1) {
    vanish(h.created.at(-1));
    await settle();
    assert.equal(h.created.length, times + 1);
    assert.deepEqual([h.created.at(-1).windowId, h.created.at(-1).bounds], ["popout-kept", bounds]);
    assert.equal(h.manager.handlers["lens:window-take-inbox"](h.event(h.created.at(-1))).savedLayout, layout);
  }
  vanish(h.created.at(-1));
  await settle();
  assert.equal(h.created.length, 4);
  assert.deepEqual(h.logged.map(([event, outcome]) => [event, outcome]), [
    ...[1, 2, 3].flatMap(() => [["lens.window.closed", "vanished"], ["lens.window.brought_back", "recovered"]]), ["lens.window.closed", "vanished"], ["lens.window.brought_back", "given_up"],
  ]);
  // Its tabs are not lost: the next start of Lens opens it again.
  assert.deepEqual(h.stored.value.popouts.map(({ windowId }) => windowId), ["popout-kept"]);
});

test("a separate window that closes for a reason says which, and does not come back", async () => {
  const h = harness();
  const refused = h.manager.handlers["lens:window-move-tabs"](h.event(h.main), { target: { kind: "new" }, tabs: [tab("tech")] });
  refused.catch(() => undefined);
  await settle();
  h.fire(10_000);
  await assert.rejects(refused, /did not take the tabs/);
  const empty = await h.manager.openPopout({ windowId: "popout-empty" });
  h.manager.handlers["lens:window-close-self"](h.event(empty.win));
  const last = await h.manager.openPopout({ windowId: "popout-last" });
  h.main.close();
  await settle();
  assert.equal(last.win.destroyed, true);
  assert.deepEqual(h.logged.map(([event, cause]) => [event, cause]), ["tabs_not_taken", "empty", "quit"].map((cause) => ["lens.window.closed", cause]));
  assert.equal(h.created.length, 3);
});

test("saveLayout before takeInbox never overwrites a restored pop-out's mirrored layout", async () => {
  const h = harness();
  const kept = JSON.stringify({ surfaces: { mockups: { kind: "mockups" } } });
  const empty = JSON.stringify({ surfaces: { filler: { kind: "chat" } } });
  h.stored.value = { version: 1, popouts: [{ windowId: "popout-restored", bounds: null, layout: kept }] };
  const restorePromise = h.manager.restore();
  await settle();
  const restored = h.created[0];
  // Early saveLayout before takeInbox must be refused so the mirrored layout survives.
  assert.equal(h.manager.handlers["lens:window-save-layout"](h.event(restored), empty), false);
  const inbox = h.manager.handlers["lens:window-take-inbox"](h.event(restored));
  assert.equal(inbox.savedLayout, kept);
  await restorePromise;
  // Once ready, subsequent layout saves succeed.
  assert.equal(h.manager.handlers["lens:window-save-layout"](h.event(restored), empty), true);
});

test("window close logging distinguishes titlebar close from external OS/renderer close", async () => {
  const h = harness();
  h.manager.handlers["lens:window-take-inbox"](h.event(h.main));

  const a = await h.manager.openPopout({ windowId: "popout-titlebar" });
  h.manager.noteWindowCommandClose(a.win.webContents);
  a.win.close();
  h.fire(6000);
  await settle();
  const deliveryA = lastInbox(h.main);
  h.manager.onInboxAck(h.event(h.main), { requestId: deliveryA.requestId, ok: true });
  await settle();

  const b = await h.manager.openPopout({ windowId: "popout-os" });
  b.win.close();
  h.fire(6000);
  await settle();
  const deliveryB = lastInbox(h.main);
  h.manager.onInboxAck(h.event(h.main), { requestId: deliveryB.requestId, ok: true });
  await settle();

  const origins = h.logged.filter(([event]) => event === "lens.window.closed").map(([, , data]) => data.origin);
  assert.deepEqual(origins, ["titlebar", "os_or_renderer"]);
});

test("closing a pop-out cancels the fallback kill timer once moveTabs begins, even on validation error or slow ack", async () => {
  const h = harness();
  h.manager.handlers["lens:window-take-inbox"](h.event(h.main));

  const oversize = await h.manager.openPopout({ windowId: "popout-oversize" });
  oversize.win.close();
  const hugeState = { "file-edits": { text: "x".repeat(300_000) } };
  await assert.rejects(
    h.manager.handlers["lens:window-move-tabs"](h.event(oversize.win), {
      target: { kind: "window", windowId: "main" },
      tabs: [tab("files-big", { state: hugeState })],
      closeSource: true,
    }),
    /exceeds/,
  );
  h.fire(6000);
  await settle();
  assert.equal(oversize.win.destroyed, false);
  assert.equal(lastInbox(h.main), undefined);

  const slow = await h.manager.openPopout({ windowId: "popout-slow" });
  slow.win.close();
  const movePromise = h.manager.handlers["lens:window-move-tabs"](h.event(slow.win), {
    target: { kind: "window", windowId: "main" },
    tabs: [tab("chat-slow")],
    closeSource: true,
  });
  await settle();
  h.fire(6000);
  await settle();
  assert.equal(slow.win.destroyed, false);
  const delivery = lastInbox(h.main);
  assert.equal(delivery.tabs.length, 1);
  assert.equal(delivery.tabs[0].surfaceId, "chat-slow");
  h.manager.onInboxAck(h.event(h.main), { requestId: delivery.requestId, ok: true, surfaceIds: ["chat-slow"] });
  await movePromise;
  assert.equal(slow.win.destroyed, true);
});

test("closing a pop-out waits for an in-flight outbound move from that pop-out before destroying it", async () => {
  const h = harness();
  h.manager.handlers["lens:window-take-inbox"](h.event(h.main));
  const source = await h.manager.openPopout({ windowId: "popout-mid-transfer" });
  const peer = await h.manager.openPopout({ windowId: "popout-peer" });
  h.manager.handlers["lens:window-take-inbox"](h.event(peer.win));

  const firstMove = h.manager.handlers["lens:window-move-tabs"](h.event(source.win), {
    target: { kind: "window", windowId: "popout-peer" },
    tabs: [tab("shell-mid")],
  });
  await settle();
  const peerDelivery = lastInbox(peer.win);
  assert.equal(peerDelivery.tabs[0].surfaceId, "shell-mid");

  const closeMove = h.manager.handlers["lens:window-move-tabs"](h.event(source.win), {
    target: { kind: "window", windowId: "main" },
    tabs: [tab("chat-other")],
    closeSource: true,
  });
  await settle();
  const mainDelivery = lastInbox(h.main);
  h.manager.onInboxAck(h.event(h.main), { requestId: mainDelivery.requestId, ok: true, surfaceIds: ["chat-other"] });
  await settle();
  assert.equal(source.win.destroyed, false);

  h.manager.onInboxAck(h.event(peer.win), { requestId: peerDelivery.requestId, ok: true, surfaceIds: ["shell-mid"] });
  await Promise.all([firstMove, closeMove]);
  assert.equal(source.win.destroyed, true);
});

test("startup restore keeps overflow and failed pop-outs persisted until main actually adopts them", async () => {
  const failOpenFor = "popout-fail";
  const created = [];
  const stored = {
    value: {
      version: 1,
      popouts: [
        { windowId: "popout-ok", bounds: null, layout: JSON.stringify({ surfaces: { a: { kind: "chat" } } }) },
        { windowId: "popout-fail", bounds: null, layout: JSON.stringify({ surfaces: { b: { kind: "chat" } } }) },
        { windowId: "popout-overflow", bounds: null, layout: JSON.stringify({ surfaces: { c: { kind: "chat" } } }) },
      ],
    },
  };
  const timers = [];
  const logged = [];
  let nextId = 1;
  const manager = createWorkbenchWindows({
    maxRestore: 2,
    async createWindow({ windowId, bounds, onCreated }) {
      if (windowId === failOpenFor) throw new Error("window creation failed");
      const win = fakeWindow(++nextId);
      win.windowId = windowId;
      win.bounds = bounds;
      created.push(win);
      onCreated(win);
      return win;
    },
    send(win, channel, payload) { win.sent.push({ channel, payload }); },
    terminal: { handOff: () => ({ handedOff: false }) },
    store: { read: () => stored.value, write: (v) => { stored.value = v; } },
    newWindowId: () => `popout-new-${created.length + 1}`,
    log: (_tag, event, _summary, _level, outcome, data) => logged.push([event, outcome, data]),
    timers: {
      setTimeout(fn, ms) { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
      clearTimeout(t) { if (t) t.cleared = true; },
    },
  });
  const main = fakeWindow(1);
  manager.attachMain(main);
  const event = (win) => ({ sender: win.webContents });
  manager.handlers["lens:window-take-inbox"](event(main));

  const restorePromise = manager.restore();
  await settle();
  manager.handlers["lens:window-take-inbox"](event(created[0]));
  await settle();

  const failDelivery = lastInbox(main);
  assert.equal(failDelivery?.adoptWindowId, "popout-fail");
  assert.ok(stored.value.popouts.some((p) => p.windowId === "popout-fail"));
  manager.onInboxAck(event(main), { requestId: failDelivery.requestId, ok: true, surfaceIds: ["b"] });
  await settle();
  assert.equal(stored.value.popouts.some((p) => p.windowId === "popout-fail"), false);

  const overflowDelivery = lastInbox(main);
  assert.equal(overflowDelivery?.adoptWindowId, "popout-overflow");
  assert.ok(stored.value.popouts.some((p) => p.windowId === "popout-overflow"));
  manager.onInboxAck(event(main), { requestId: overflowDelivery.requestId, ok: false, error: "busy" });
  await restorePromise;
  assert.ok(stored.value.popouts.some((p) => p.windowId === "popout-overflow"));
  assert.ok(logged.some(([ev]) => ev === "lens.window.restore_adopt_failed"));
});

test("pop-out remains closable after either a single-batch or non-final multi-batch close transfer fails", async () => {
  const h = harness();
  h.manager.handlers["lens:window-take-inbox"](h.event(h.main));

  // Single-batch close transfer rejected by main ack.
  const single = await h.manager.openPopout({ windowId: "popout-retry-single" });
  single.win.close();
  const singleCloseReqsBefore = single.win.sent.filter((m) => m.channel === "lens:window-close-requested").length;
  assert.equal(singleCloseReqsBefore, 1);

  const failSingle = h.manager.handlers["lens:window-move-tabs"](h.event(single.win), {
    target: { kind: "window", windowId: "main" },
    tabs: [tab("chat-single")],
    closeSource: true,
  });
  await settle();
  const initialDelivery = lastInbox(h.main);
  h.manager.onInboxAck(h.event(h.main), { requestId: initialDelivery.requestId, ok: false, error: "main busy" });
  await assert.rejects(failSingle, /main busy/);
  assert.equal(single.win.destroyed, false);

  // Clicking close a second time must re-request close (entry.closing was rolled back).
  single.win.close();
  const singleCloseReqsAfter = single.win.sent.filter((m) => m.channel === "lens:window-close-requested").length;
  assert.equal(singleCloseReqsAfter, 2);
  const retrySingle = h.manager.handlers["lens:window-move-tabs"](h.event(single.win), {
    target: { kind: "window", windowId: "main" },
    tabs: [tab("chat-single")],
    closeSource: true,
  });
  await settle();
  const retryDelivery = lastInbox(h.main);
  h.manager.onInboxAck(h.event(h.main), { requestId: retryDelivery.requestId, ok: true, surfaceIds: ["chat-single"] });
  await retrySingle;
  assert.equal(single.win.destroyed, true);

  // Non-final batch of a multi-batch close (closeSource omitted while source.closing is true) fails.
  const batched = await h.manager.openPopout({ windowId: "popout-retry-batch" });
  batched.win.close();
  assert.equal(batched.win.sent.filter((m) => m.channel === "lens:window-close-requested").length, 1);

  const failFirstBatch = h.manager.handlers["lens:window-move-tabs"](h.event(batched.win), {
    target: { kind: "window", windowId: "main" },
    tabs: [tab("chat-first-batch")],
  });
  await settle();
  const batchDelivery = lastInbox(h.main);
  h.manager.onInboxAck(h.event(h.main), { requestId: batchDelivery.requestId, ok: false, error: "first batch failed" });
  await assert.rejects(failFirstBatch, /first batch failed/);
  assert.equal(batched.win.destroyed, false);

  batched.win.close();
  assert.equal(batched.win.sent.filter((m) => m.channel === "lens:window-close-requested").length, 2);
});

test("acknowledged pop-out close waits past 6s for delayed peer ACK without firing stale fallback; hung fallback fences late live return", async () => {
  const h = harness();
  h.manager.handlers["lens:window-take-inbox"](h.event(h.main));

  const source = await h.manager.openPopout({ windowId: "popout-delayed-peer" });
  const peer = await h.manager.openPopout({ windowId: "popout-slow-peer" });
  h.manager.handlers["lens:window-take-inbox"](h.event(source.win));
  h.manager.handlers["lens:window-take-inbox"](h.event(peer.win));

  // Pop-out mirrors stale layout containing both tabA and tabB before dragging tabA to peer.
  const staleLayout = JSON.stringify({
    schemaVersion: 2,
    regions: { main: { tree: { type: "leaf", id: "l", surfaceId: "tabA", tabSurfaceIds: ["tabA", "tabB"] } } },
    surfaces: { tabA: { id: "tabA", kind: "chat" }, tabB: { id: "tabB", kind: "chat" } },
  });
  h.manager.handlers["lens:window-save-layout"](h.event(source.win), staleLayout);

  // Drag tabA to peer (peer will not ACK until past the 6s close timeout).
  const dragMove = h.manager.handlers["lens:window-move-tabs"](h.event(source.win), {
    target: { kind: "window", windowId: "popout-slow-peer" },
    tabs: [tab("tabA")],
  });
  await settle();
  const peerDelivery = lastInbox(peer.win);
  assert.equal(peerDelivery.tabs[0].surfaceId, "tabA");

  // User closes pop-out while tabA is still awaiting peer ACK; renderer immediately acknowledges close.
  source.win.close();
  assert.equal(source.win.sent.filter((m) => m.channel === "lens:window-close-requested").length, 1);
  h.manager.onCloseAck(h.event(source.win));

  // Timer advances past 6s: fallback MUST NOT fire while renderer acknowledged close and awaits peer ACK.
  h.fire(6000);
  await settle();
  assert.equal(lastInbox(h.main), undefined);
  assert.equal(source.win.destroyed, false);

  // At 7s peer ACKs tabA; renderer releases tabA and returns only tabB to main.
  h.manager.onInboxAck(h.event(peer.win), { requestId: peerDelivery.requestId, ok: true, surfaceIds: ["tabA"] });
  await dragMove;
  const closeMove = h.manager.handlers["lens:window-move-tabs"](h.event(source.win), {
    target: { kind: "window", windowId: "main" },
    tabs: [tab("tabB")],
    closeSource: true,
  });
  await settle();
  const mainDelivery = lastInbox(h.main);
  assert.deepEqual(mainDelivery.tabs.map((t) => t.surfaceId), ["tabB"]);
  assert.equal(mainDelivery.adoptLayout, undefined);
  h.manager.onInboxAck(h.event(h.main), { requestId: mainDelivery.requestId, ok: true, surfaceIds: ["tabB"] });
  await closeMove;
  assert.equal(source.win.destroyed, true);

  // Hung renderer (no close ack) triggers fallback at 6s and fences any late live return from source.
  const hung = await h.manager.openPopout({ windowId: "popout-hung-fenced" });
  h.manager.handlers["lens:window-take-inbox"](h.event(hung.win));
  hung.win.close();
  h.fire(6000);
  await settle();
  await assert.rejects(
    h.manager.handlers["lens:window-move-tabs"](h.event(hung.win), {
      target: { kind: "window", windowId: "main" },
      tabs: [tab("tabB")],
      closeSource: true,
    }),
    /already returning/,
  );
  const fallbackDelivery = lastInbox(h.main);
  assert.equal(fallbackDelivery.adoptWindowId, "popout-hung-fenced");
  h.manager.onInboxAck(h.event(h.main), { requestId: fallbackDelivery.requestId, ok: true, surfaceIds: [] });
  await settle();
  assert.equal(hung.win.destroyed, true);
});

test("closing pop-out settles dispatched inbound transfers by actual ACK, rejects undispatched and late arrivals, and preserves PTY chain without rollback", async () => {
  const handoffs = [];
  const h = harness({
    handOff: (endpointId, from, to) => {
      handoffs.push({ endpointId, from, to });
      return { handedOff: true };
    },
  });
  h.manager.handlers["lens:window-take-inbox"](h.event(h.main));

  // Part A: Undispatched delivery to a not-yet-ready pop-out is rejected immediately on close with PTY handback.
  const unreadyClosing = await h.manager.openPopout({ windowId: "popout-unready-closing" });
  const senderWin = await h.manager.openPopout({ windowId: "popout-sender-src" });
  h.manager.handlers["lens:window-take-inbox"](h.event(senderWin.win));
  const undispatchedInbound = h.manager.handlers["lens:window-move-tabs"](h.event(senderWin.win), {
    target: { kind: "window", windowId: "popout-unready-closing" },
    tabs: [tab("tab-undispatched", { terminalEndpointId: "pty-undispatched" })],
  });
  await settle();
  assert.equal(handoffs.length, 1);
  unreadyClosing.win.close();
  await assert.rejects(undispatchedInbound, /closing/);
  assert.equal(handoffs.length, 2);
  assert.equal(handoffs[1].to, senderWin.win.webContents);

  // Part B: Dispatched delivery to ready pop-out P where P adopts C before close and Main receives
  // P's positive ACK after OS close begins -> C survives once in Main and PTY follows Q -> P -> Main
  // with zero rollback to Q, while new arrivals to P after close begins are rejected.
  handoffs.length = 0;
  const closingWin = await h.manager.openPopout({ windowId: "popout-closing-dest" });
  h.manager.handlers["lens:window-take-inbox"](h.event(closingWin.win));

  const dispatchedInbound = h.manager.handlers["lens:window-move-tabs"](h.event(senderWin.win), {
    target: { kind: "window", windowId: "popout-closing-dest" },
    tabs: [tab("tab-adopted-c", { terminalEndpointId: "pty-c" })],
  });
  await settle();
  const cDelivery = lastInbox(closingWin.win);
  assert.equal(cDelivery.tabs[0].surfaceId, "tab-adopted-c");
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].from, senderWin.win.webContents);
  assert.equal(handoffs[0].to, closingWin.win.webContents);

  // OS close reaches Main BEFORE P's positive ACK for C arrives.
  closingWin.win.close();
  h.manager.onCloseAck(h.event(closingWin.win));

  // New arrivals into closingWin are immediately fenced out.
  await assert.rejects(
    h.manager.handlers["lens:window-move-tabs"](h.event(senderWin.win), {
      target: { kind: "window", windowId: "popout-closing-dest" },
      tabs: [tab("tab-late-inbound")],
    }),
    /closing/,
  );

  // Main now receives P's positive ACK for C: senderWin's move resolves cleanly (no rollback!).
  h.manager.onInboxAck(h.event(closingWin.win), {
    requestId: cDelivery.requestId,
    ok: true,
    surfaceIds: ["tab-adopted-c"],
  });
  await dispatchedInbound;
  assert.equal(handoffs.length, 1, "positive ACK must settle without rolling PTY back to senderWin");

  // P returns both its original tab and adopted C (with pty-c) to Main and closes.
  const closeMove = h.manager.handlers["lens:window-move-tabs"](h.event(closingWin.win), {
    target: { kind: "window", windowId: "main" },
    tabs: [tab("tab-original"), tab("tab-adopted-c", { terminalEndpointId: "pty-c" })],
    closeSource: true,
  });
  await settle();
  const mainDelivery = lastInbox(h.main);
  assert.deepEqual(mainDelivery.tabs.map((t) => t.surfaceId), ["tab-original", "tab-adopted-c"]);
  h.manager.onInboxAck(h.event(h.main), {
    requestId: mainDelivery.requestId,
    ok: true,
    surfaceIds: ["tab-original", "tab-adopted-c"],
  });
  await closeMove;
  assert.equal(closingWin.win.destroyed, true);
  assert.equal(handoffs.length, 2, "PTY must follow Q -> P -> Main with zero rollback");
  assert.equal(handoffs[0].from, senderWin.win.webContents);
  assert.equal(handoffs[0].to, closingWin.win.webContents);
  assert.equal(handoffs[1].from, closingWin.win.webContents);
  assert.equal(handoffs[1].to, h.main.webContents);
});

test("closeSelf waiting on an unacknowledged dispatched inbound delivery finishes closing when ackTimeoutMs expires", async () => {
  const h = harness();
  h.manager.handlers["lens:window-take-inbox"](h.event(h.main));
  const closingWin = await h.manager.openPopout({ windowId: "popout-timeout-close" });
  const senderWin = await h.manager.openPopout({ windowId: "popout-timeout-sender" });
  h.manager.handlers["lens:window-take-inbox"](h.event(closingWin.win));
  h.manager.handlers["lens:window-take-inbox"](h.event(senderWin.win));

  const inbound = h.manager.handlers["lens:window-move-tabs"](h.event(senderWin.win), {
    target: { kind: "window", windowId: "popout-timeout-close" },
    tabs: [tab("tab-unacked")],
  });
  await settle();
  assert.equal(lastInbox(closingWin.win)?.tabs[0]?.surfaceId, "tab-unacked");

  const closeSelfPromise = h.manager.handlers["lens:window-close-self"](h.event(closingWin.win));
  await settle();
  assert.equal(closingWin.win.destroyed, false);

  h.fire(10_000);
  await assert.rejects(inbound, /in time/);
  assert.equal(await closeSelfPromise, true);
  assert.equal(closingWin.win.destroyed, true);
});

test("Keep open preserves the main window, pop-outs and live bridge until Close is chosen", async () => {
  const { createQuitGuard } = require("./closingLens.cjs");
  const { installGracefulBridgeQuit } = require("./bridgeShutdown.cjs");
  const app = new EventEmitter();
  app.quit = () => app.emit("before-quit", { preventDefault() { this.defaultPrevented = true; } });
  let stops = 0;
  const prompts = [];
  const deferQuit = createQuitGuard({
    platform: "linux", getStatus: () => ({ ownership: "supervised", pid: 47 }),
    query: async () => ({ ok: true, workingAgents: [{}, {}] }),
    dialog: { showMessageBox: async (options) => ({ response: prompts.push(options) - 1 }) },
    quit: app.quit, bypass: () => false,
  });
  const { main, manager } = harness({ deferQuit });
  const other = await manager.openPopout();
  app.on("before-quit", deferQuit);
  installGracefulBridgeQuit({
    app, bridge: { isRunning: () => true, stopGracefully: async () => { stops++; } },
    onQuitting: () => main.close(),
  });
  main.close();
  app.quit();
  await settle();
  assert.deepEqual([prompts.length, prompts[0].defaultId, prompts[0].cancelId], [1, 0, 0]);
  assert.deepEqual([stops, main.destroyed, other.win.destroyed], [0, false, false]);
  app.quit();
  await settle();
  assert.deepEqual([prompts.length, stops, main.destroyed, other.win.destroyed], [2, 1, true, true]);
});
