const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createSharedProjects, REFUSAL, CHANNELS } = require("./sharedProjects.cjs");

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup({ load, begin = true, old = false } = {}) {
  const warned = [];
  const calls = [];
  const hostState = {
    started: 0,
    stopped: 0,
    allListeners: new Set(),
    projectListeners: new Map(),
    missing: false,
    requested: false,
  };
  let visit = { id: 1 };

  const projects = {
    listProjects: async () => {
      calls.push(["listProjects"]);
      return [{ id: "p1", name: "Core" }];
    },
    getProject: async id => {
      calls.push(["getProject", id]);
      return { id, name: "Core" };
    },
    getProjectEnabledPlugins: async id => {
      calls.push(["getProjectEnabledPlugins", id]);
      return id === "p1" ? ["lens.board"] : [];
    },
    createProject: async input => {
      calls.push(["createProject", input]);
      return { id: "p1", ...input, version: 1 };
    },
    updateProject: async (id, input) => {
      calls.push(["updateProject", id, input]);
      throw Object.assign(new Error("Version mismatch"), { kind: "version_conflict" });
    },
    deleteProject: async id => {
      calls.push(["deleteProject", id]);
      return { deleted: true, projectId: id };
    },
    addMember: async (id, input) => {
      calls.push(["addMember", id, input]);
      return { id, members: [input] };
    },
    removeMember: async (id, input) => {
      calls.push(["removeMember", id, input]);
      return { id, members: [] };
    },
    enablePlugin: async (id, input) => {
      calls.push(["enablePlugin", id, input]);
      return { id, enabledPlugins: [input.pluginId] };
    },
    disablePlugin: async (id, input) => {
      calls.push(["disablePlugin", id, input]);
      return { id, enabledPlugins: [] };
    },
    subscribeChanges: listener => {
      hostState.allListeners.add(listener);
      return () => hostState.allListeners.delete(listener);
    },
    subscribeProject: (projectId, listener) => {
      let bucket = hostState.projectListeners.get(projectId);
      if (!bucket) hostState.projectListeners.set(projectId, (bucket = new Set()));
      bucket.add(listener);
      return () => {
        bucket.delete(listener);
        if (bucket.size === 0) hostState.projectListeners.delete(projectId);
      };
    },
    internalHelper: () => "secret",
  };

  const bundle = {
    localProjectsHost: () => ({
      projects,
      start: () => { hostState.started++; },
      stop: () => { hostState.stopped++; },
      visit: () => visit,
      tooOld: () => old,
      pluginRequired: () => hostState.missing,
      retryPlugin: () => { hostState.requested = true; },
    }),
  };

  const shared = createSharedProjects({
    load: load ?? (() => bundle),
    parts: {},
    warn: event => warned.push(event),
  });
  const began = begin ? shared.start() : null;

  return {
    shared,
    projects,
    calls,
    warned,
    hostState,
    began,
    lose: () => { visit = null; },
    changeVisit: () => { visit = { id: 2 }; },
    emitChange: event => {
      for (const listener of [...hostState.allListeners]) listener(event);
      if (event.projectId) {
        for (const listener of [...(hostState.projectListeners.get(event.projectId) ?? [])]) {
          listener(event);
        }
      }
    },
  };
}

function connectWindows(shared) {
  const handlers = new Map();
  const ipcMain = {
    on: (channel, fn) => handlers.set(channel, fn),
    handle: (channel, fn) => handlers.set(channel, fn),
  };
  shared.connect(ipcMain, event => {
    if (event.stranger) throw new Error("Forbidden window");
  });

  function makeWindow() {
    const sender = Object.assign(new EventEmitter(), {
      sent: [],
      destroyed: false,
      isDestroyed() { return this.destroyed; },
      send(...message) { this.sent.push(message); },
    });
    return {
      sender,
      to: (channel, ...args) => handlers.get(channel)({ sender }, ...args),
      stranger: (channel, ...args) => handlers.get(channel)({ sender, stranger: true }, ...args),
    };
  }

  return { makeWindow, handlers };
}

test("exposes only allowlisted project operations to authorized windows", async () => {
  const { shared, calls, began } = setup();
  await began;
  const { makeWindow } = connectWindows(shared);
  const win = makeWindow();

  const onEvent = { sender: win.sender };
  await connectWindows(shared).handlers.get(CHANNELS.ON)(onEvent);
  assert.deepEqual(onEvent.returnValue, [
    "listProjects",
    "getProject",
    "getProjectEnabledPlugins",
    "createProject",
    "updateProject",
    "deleteProject",
    "addMember",
    "removeMember",
    "enablePlugin",
    "disablePlugin",
  ]);

  assert.deepEqual(await win.to(CHANNELS.CALL, "listProjects", []), {
    ok: true,
    value: [{ id: "p1", name: "Core" }],
  });
  assert.deepEqual(await win.to(CHANNELS.CALL, "updateProject", ["p1", { expectedVersion: 1 }]), {
    ok: false,
    kind: "version_conflict",
    message: "Version mismatch",
  });
  for (const blocked of ["internalHelper", "subscribeChanges", "constructor", "__proto__", 42]) {
    assert.deepEqual(await win.to(CHANNELS.CALL, blocked, []), {
      ok: false,
      kind: "unsupported",
      message: REFUSAL,
    });
  }
  assert.deepEqual(await win.stranger(CHANNELS.CALL, "listProjects", []), {
    ok: false,
    kind: "forbidden",
    message: REFUSAL,
  });
  assert.equal(calls.length, 2);
});

test("rejects stale responses if the connection visit changes mid-request", async () => {
  for (const transition of ["lose", "changeVisit"]) {
    const world = setup();
    await world.began;
    const { makeWindow } = connectWindows(world.shared);
    const win = makeWindow();

    let resolvePending;
    world.projects.listProjects = () => new Promise(resolve => { resolvePending = resolve; });
    const pending = win.to(CHANNELS.CALL, "listProjects", []);
    await settle();
    world[transition]();
    resolvePending([{ id: "stale" }]);
    const result = await pending;
    assert.deepEqual([result.ok, result.kind], [false, "source_changed"]);
    assert.doesNotMatch(JSON.stringify(result), /stale/);
  }
});

test("propagates change events across multiple windows and cleans up on unwatch, navigation, and destroy", async () => {
  const world = setup();
  await world.began;
  const { makeWindow } = connectWindows(world.shared);
  const winA = makeWindow();
  const winB = makeWindow();

  await winA.to(CHANNELS.WATCH, 1, null);
  await winA.to(CHANNELS.WATCH, 2, "p1");
  await winB.to(CHANNELS.WATCH, 10, "p1");
  await winB.stranger(CHANNELS.WATCH, 99, null);
  await settle();

  assert.equal(world.hostState.allListeners.size, 1);
  assert.equal(world.hostState.projectListeners.get("p1")?.size, 2);

  const event = { kind: "updated", projectId: "p1", version: 2, seq: 5, revision: 5 };
  world.emitChange(event);

  assert.deepEqual(winA.sender.sent, [
    [CHANNELS.CHANGED, 1, event],
    [CHANNELS.CHANGED, 2, event],
  ]);
  assert.deepEqual(winB.sender.sent, [[CHANNELS.CHANGED, 10, event]]);

  // Unwatch single subscription
  winA.to(CHANNELS.UNWATCH, 2);
  assert.equal(world.hostState.projectListeners.get("p1")?.size, 1);

  // Same-document and subframe navigation keep watches alive
  winA.sender.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
  winA.sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  assert.equal(world.hostState.allListeners.size, 1);

  // Main-frame cross-document navigation tears down all watches for that window
  winA.sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(world.hostState.allListeners.size, 0);

  // Window destroy tears down winB's watches
  winB.sender.destroyed = true;
  winB.sender.emit("destroyed");
  assert.equal(world.hostState.projectListeners.size, 0);
});

test("reports nexus_away, plugin_required, nexus_too_old, and start failure cleanly", async () => {
  const away = setup();
  await away.began;
  away.lose();
  const winAway = connectWindows(away.shared).makeWindow();
  assert.deepEqual(await winAway.to(CHANNELS.CALL, "listProjects", []), {
    ok: false,
    kind: "nexus_away",
    message: REFUSAL,
  });

  away.hostState.missing = true;
  const pluginResult = await winAway.to(CHANNELS.CALL, "listProjects", []);
  assert.equal(pluginResult.kind, "plugin_required");
  assert.equal(away.hostState.requested, true);

  const older = setup({ old: true });
  await older.began;
  older.lose();
  const winOld = connectWindows(older.shared).makeWindow();
  assert.equal((await winOld.to(CHANNELS.CALL, "listProjects", [])).kind, "nexus_too_old");

  const broken = setup({ load: () => { throw new Error("bundle missing"); } });
  await broken.began;
  assert.equal(await broken.shared.on(), false);
  assert.deepEqual(broken.warned, ["projects.shared.start_failed"]);
});
