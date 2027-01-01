const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { answerThreadCli, createSharedDiscussions, currentDiscussionVisit, REFUSAL } = require("./sharedDiscussions.cjs");

/** `marker`: what the Board names when Lens starts, or null on a folder with discussions of before. */
function lens({ marker = null, load, begin = true, old = false } = {}) {
  const python = [];
  const warned = [];
  const calls = [];
  const host = { started: 0, stopped: 0, listeners: new Set(), boards: [] };
  const board = { marker };
  const comments = {
    listThreads: async (...args) => { calls.push(args); return { threads: [] }; },
    append: async () => { throw Object.assign(new Error("It was closed"), { kind: "conflict" }); },
    subscribeSubject: (subject, changed) => { host.listeners.add(changed); host.subject = subject; return () => host.listeners.delete(changed); },
    subscribeChanges: changed => { host.listeners.add(changed); return () => host.listeners.delete(changed); },
  };
  let visit = { id: 1 };
  const reviews = {
    content: async (...args) => { calls.push(["content", ...args]); return { path: "/w/pier.html", bytes: new Uint8Array([1]), sha256: "a" }; },
    peek: async ({ path }) => (path === "/w/pier.html" ? { file_id: "file_1", project_id: "p" } : null),
    note: async input => { calls.push(["note", input]); return { marks: [1] }; },
  };
  const bundle = { localDiscussionsHost: () => ({ comments, reviews,
    renaming: run => async path => { calls.push(["rename", path]); return run(); },
    moved: async (fromPath, toPath) => { calls.push(["moved", fromPath, toPath]); return true; },
    owned: async pages => { calls.push(["owned", pages.length]); return pages.map(page => ({ ...page, page_owner: "Kit" })); },
    records: read => async path => { calls.push(["records", path]); return { ...await read(), comments: 0 }; },
    start: () => { host.started++; }, stop: () => { host.stopped++; }, tooOld: () => old, pluginRequired: () => host.missing, retryPlugin: () => { host.requested = true; },
    outcomes: () => comments.outcomes(), relinked: () => comments.relinked(), visit: () => visit, boardChanged: id => host.boards.push(id) }) };
  const discussions = createSharedDiscussions({ parts: {}, load: load ?? (() => bundle), warn: event => warned.push(event),
    invoke: async command => {
      assert.equal(command, "board.discussions_begin");
      if (board.marker instanceof Error) throw board.marker;
      return board.marker;
    } });
  const run = (command, answer = "from Python") => discussions.admit(command, async () => { python.push(command); return answer; });
  const began = begin ? discussions.start() : null;
  return { discussions, run, python, warned, calls, host, bundle, board, comments, began, visit, lose() { visit = null; }, change() { visit = { id: 2 }; } };
}
const ON = { profile: "this one" };
const settle = () => new Promise(resolve => setImmediate(resolve));

function windows(discussions) {
  const handlers = new Map();
  const ipcMain = { on: (channel, run) => handlers.set(channel, run), handle: (channel, run) => handlers.set(channel, run) };
  discussions.connect(ipcMain, event => { if (event.stranger) throw new Error("Only the Lens window"); });
  const sender = Object.assign(new EventEmitter(), { sent: [], isDestroyed: () => false, send(...message) { this.sent.push(message); } });
  return { sender, to: (channel, ...args) => handlers.get(channel)({ sender }, ...args),
    stranger: (channel, ...args) => handlers.get(channel)({ sender, stranger: true }, ...args) };
}
async function on(discussions) {
  const event = {};
  const handlers = new Map();
  discussions.connect({ on: (channel, run) => handlers.set(channel, run), handle() {} }, () => {});
  await handlers.get("lens:discussions-on")(event);
  return event.returnValue;
}

test("on a folder with discussions of before today's comments run, and nothing is loaded", async () => {
  const { discussions, run, python, warned, host, began } = lens({ load: () => { throw new Error("not asked for"); } });
  await began;
  assert.equal(await on(discussions), null);
  assert.equal(await run("comments.entry_append"), "from Python");
  assert.deepEqual(await run("comments.review_open", { marks: [1], suggestions: [2] }), { marks: [1], suggestions: [2] });
  assert.deepEqual(python, ["comments.entry_append", "comments.review_open"]);
  assert.deepEqual([host.started, warned], [0, []]);
  assert.equal(currentDiscussionVisit(), null);
});

test("nobody is let in to comments before it is settled where they live, and everything else goes on", async () => {
  const { discussions, run, python, host } = lens({ marker: ON, begin: false });
  const asked = [run("comments.threads_list"), on(discussions)].map(one => one.then(value => value, error => error.message));
  assert.equal(await Promise.race([...asked, settle().then(settle).then(() => "still waiting")]), "still waiting");
  assert.equal(await run("board.item_get"), "from Python");
  await discussions.start();
  assert.deepEqual(await Promise.all(asked), [REFUSAL, ["listThreads", "append", "review.content", "review.peek", "review.note"]]);
  await discussions.start();
  assert.deepEqual([python, host.started], [["board.item_get"], 1]);
});

test("neither a window nor the phone reaches what only the start of Lens may do", async () => {
  const { discussions, run, python } = lens({ marker: ON });
  for (const command of ["board.discussions_begin"]) {
    await assert.rejects(run(command), { message: "This is for Lens itself" });
  }
  // What still waits may be seen, not changed.
  for (const command of ["board.discussion_relinks", "board.discussion_outcomes"]) {
    await assert.rejects(discussions.admit(command, async () => "changed", { done: "1" }), { message: "This is for Lens itself" });
    assert.equal(await run(command), "from Python");
  }
  assert.deepEqual(python, ["board.discussion_relinks", "board.discussion_outcomes"]);
});

test("with the marker the shared discussions run", async () => {
  const { discussions, run, python, warned, host, visit, began } = lens({ marker: ON });
  await began;
  assert.deepEqual(await on(discussions), ["listThreads", "append", "review.content", "review.peek", "review.note"]);
  assert.equal(host.started, 1);
  assert.equal(currentDiscussionVisit(), visit);
  await assert.rejects(run("comments.entry_append"), { message: REFUSAL });
  assert.deepEqual(python, []);
  assert.deepEqual(warned, []);
  discussions.stop();
  assert.equal(host.stopped, 1);
});

test("with the marker, when the host does not start, comments are refused and never go to the former store", async () => {
  const { discussions, run, python, warned } = lens({ marker: ON, load: () => { throw new Error("missing"); } });
  assert.equal(await on(discussions), null);
  for (const command of ["comments.thread_open", "comments.entry_append", "comments.threads_list", "comments.agent_reply", "comments.review_note",
    "comments.review_keep", "comments.review_remove", "comments.review_send_entry", "comments.review_suggestion_create", "comments.something_new"]) {
    await assert.rejects(run(command), { message: REFUSAL });
  }
  assert.deepEqual(python, []);
  // Files can still be read and saved. Their former pins are not shown.
  assert.deepEqual(await run("comments.review_open", { versions: [1], marks: [1], suggestions: [2] }), { versions: [1], marks: [], suggestions: [] });
  await assert.rejects(run("comments.file_owner_get"), { message: REFUSAL });
  assert.equal(await run("board.item_get"), "from Python");
  assert.deepEqual(warned, ["threads.shared.start_failed"]);
});

test("a project page and the list of pages name the owner that was set, and come without one while Nexus is away", async () => {
  const { discussions, calls, began, ...world } = lens({ marker: ON });
  await began;
  const list = { kind: "plans", docs: [{ path: "/a.md" }, { path: "/b.md" }] };
  const ask = (command, answer) => discussions.admit(command, async () => answer);
  assert.deepEqual((await ask("projects.project_docs_list", list)).docs.map(page => page.page_owner), ["Kit", "Kit"]);
  assert.equal((await ask("projects.project_doc_read", { path: "/a.md", content: "x" })).page_owner, "Kit");
  assert.deepEqual(calls.filter(([name]) => name === "owned"), [["owned", 2], ["owned", 1]]);
  world.lose();
  assert.deepEqual(await ask("projects.project_docs_list", list), list);
});

test("asks for the marker again when it could not be read, and does not guess meanwhile", async () => {
  const { run, board, warned, began } = lens({ marker: new Error("Python is not ready") });
  await began;
  await assert.rejects(run("comments.entry_append"), { message: "Python is not ready" });
  board.marker = null;
  assert.equal(await run("comments.entry_append"), "from Python");
  assert.deepEqual(warned, ["threads.shared.start_failed"]);
});

test("an answer that names no store and is not none is no answer", async () => {
  for (const wrong of [1, true, "true", []]) {
    const { discussions, run, python, host, warned } = lens({ marker: wrong });
    assert.equal(await on(discussions), null);
    await assert.rejects(run("comments.entry_append"), { message: "Invalid Board discussion mode" });
    assert.deepEqual([python, host.started, warned], [[], 0, ["threads.shared.start_failed"]]);
  }
});

test("an answer that was asked for before the connection changed is not shown", async () => {
  for (const next of ["lose", "change"]) {
    const { discussions, comments, ...world } = lens({ marker: ON });
    const { to } = windows(discussions);
    let answer;
    comments.listThreads = () => new Promise(resolve => { answer = resolve; });
    const asked = to("lens:discussions", "listThreads", [{ subject: 1 }]);
    await settle();
    world[next]();
    answer({ threads: ["from before"] });
    const got = await asked;
    assert.deepEqual([got.ok, got.kind], [false, "source_changed"]);
    assert.doesNotMatch(JSON.stringify(got), /from before/);
  }
});

test("without a connection from the start the discussions are only not available", async () => {
  const { discussions, lose } = lens({ marker: ON });
  lose();
  assert.deepEqual(await windows(discussions).to("lens:discussions", "listThreads", []), { ok: false, kind: "nexus_away", message: REFUSAL });
});

test("an older Nexus is said as what it is, to windows and to agents", async () => {
  const { discussions, lose, began } = lens({ marker: ON, old: true });
  await began;
  lose();
  const message = "Comments need a newer Nexus.";
  assert.deepEqual(await windows(discussions).to("lens:discussions", "append", ["t", {}]), { ok: false, kind: "nexus_too_old", message });
  const answer = await answerThreadCli({ id: "1", method: "comments.entries_list", args: {}, agentId: null }, () => ({}));
  assert.equal(answer.error.message, message);
});

test("nothing starts any more when Lens closes before the marker was read", async () => {
  const { discussions, host } = lens({ marker: ON });
  discussions.stop();
  assert.equal(await on(discussions), null);
  assert.equal(host.started, 0);
});

test("the host follows disk renames and leaves Python in charge of the file", async () => {
  const { discussions, calls, lose } = lens({ marker: ON });
  const args = { path: "/plan.md", name: "notes.md" };
  const result = { status: "renamed", path: "/notes.md" };
  let writes = 0;
  const rename = () => discussions.admit("workspace.rename_workspace_file", async () => { writes++; return result; }, args);
  assert.deepEqual(await discussions.admit("workspace.read_file_records",
    async () => ({ comments: 2, earlier_versions: true }), args), { comments: 0, earlier_versions: true });
  assert.equal(await rename(), result);
  assert.deepEqual(calls, [["records", args.path], ["rename", args.path]]);
  lose();
  assert.deepEqual(await rename(), { ...result, comments_stayed: true });
  assert.equal(writes, 2);
});

test("after a relink the discussions follow, or the answer says that they still have to", async () => {
  const relink = (discussions, answer) => discussions.admit("projects.relink_project_runtime_link", async () => answer, {});
  const on = lens({ marker: ON });
  let done = true;
  let asked = 0;
  on.comments.relinked = async () => { asked++; if (done === null) throw new Error("lost"); return done; };
  await settle();
  assert.deepEqual(await relink(on.discussions, { updated: true, link: 1 }), { updated: true, link: 1 });
  assert.deepEqual(await relink(on.discussions, { updated: false }), { updated: false });
  assert.equal(asked, 1);
  for (done of [false, null]) {
    assert.deepEqual(await relink(on.discussions, { updated: true, link: 1 }), { updated: true, link: 1, discussions_pending: true });
  }
  const off = lens();
  assert.deepEqual(await relink(off.discussions, { updated: true }), { updated: true });
  const without = lens({ marker: ON, load: () => { throw new Error("missing"); } });
  assert.deepEqual(await relink(without.discussions, { updated: true }), { updated: true, discussions_pending: true });
});

test("a window reaches the comment commands and nothing else", async () => {
  const { discussions, calls, lose } = lens({ marker: ON });
  const { to, stranger } = windows(discussions);
  assert.deepEqual(await to("lens:discussions", "listThreads", [{ subject: 1 }, undefined]), { ok: true, value: { threads: [] } });
  assert.deepEqual(calls, [[{ subject: 1 }, undefined]]);
  assert.deepEqual(await to("lens:discussions", "append", []), { ok: false, kind: "conflict", message: "It was closed" });
  for (const operation of ["visit", "stop", "constructor", "__proto__", "subscribeSubject", "toString", 7]) {
    assert.deepEqual(await to("lens:discussions", operation, []), { ok: false, kind: "unsupported", message: REFUSAL });
  }
  assert.equal((await stranger("lens:discussions", "listThreads", [])).ok, false);
  // The connection to Nexus ended.
  lose();
  assert.deepEqual(await to("lens:discussions", "listThreads", []), { ok: false, kind: "nexus_away", message: REFUSAL });
  assert.equal(calls.length, 1);
});

test("a watch belongs to the page that began it", async () => {
  const { discussions, host } = lens({ marker: ON });
  const { to, stranger, sender } = windows(discussions);
  await to("lens:discussions-watch", 1, { kind: "task", taskId: "a" });
  await to("lens:discussions-watch", 2, null);
  stranger("lens:discussions-watch", 3, null);
  await settle();
  assert.deepEqual(host.subject, { kind: "task", taskId: "a" });
  assert.equal(host.listeners.size, 2);
  host.listeners.forEach(changed => changed());
  assert.deepEqual(sender.sent, [["lens:discussions-changed", 1], ["lens:discussions-changed", 2]]);
  to("lens:discussions-unwatch", 1);
  assert.equal(host.listeners.size, 1);
  sender.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
  sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  assert.equal(host.listeners.size, 1);
  sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(host.listeners.size, 0);
  // Ended again before the host was there.
  const waiting = to("lens:discussions-watch", 1, null);
  to("lens:discussions-unwatch", 1);
  await waiting;
  assert.equal(host.listeners.size, 0);
  to("lens:discussions-board", "ticket");
  to("lens:discussions-board", {});
  assert.deepEqual(host.boards, ["ticket", null]);
});

test("a private frame always gets an answer with its own ID", async () => {
  const frame = { type: "threadCli", id: 4, method: "comments.agent_reply", args: { ref: "TH-1:001", body: "Done" }, agentId: "agent" };
  const refusal = (kind, message) => ({ type: "threadCliResult", id: 4, ok: false, error: { kind, message } });
  const none = lens({ marker: ON, load: () => { throw new Error("missing"); } });
  assert.deepEqual(await answerThreadCli(frame, () => none.bundle), refusal("unavailable", REFUSAL));
  const { discussions, bundle, visit } = lens({ marker: ON });
  await on(discussions);
  const seen = [];
  const answering = answer => () => ({ threadCli: given => ({ answer: async asked => { seen.push([given, asked]); return answer(); } }) });
  assert.deepEqual(await answerThreadCli(frame, answering(() => ({ ok: true, result: { id: "e" } }))), { type: "threadCliResult", id: 4, ok: true, result: { id: "e" } });
  assert.deepEqual(seen, [[visit, { method: frame.method, args: frame.args, agentId: "agent" }]]);
  assert.deepEqual(await answerThreadCli(frame, answering(() => ({ ok: false, kind: "conflict", message: "Closed" }))), refusal("conflict", "Closed"));
  assert.deepEqual(await answerThreadCli(frame, answering(() => { throw new Error("secret"); })), refusal("internal_error", "The request failed."));
  for (const wrong of [{ method: 1 }, { args: [] }, { args: null }, { agentId: "" }, { agentId: undefined }]) {
    assert.deepEqual(await answerThreadCli({ ...frame, ...wrong }, () => bundle), refusal("invalid_request", "Invalid discussion command"));
  }
});

test("the windows reach the shared reviews by name, and the mock-up host their checked bytes", async () => {
  const { discussions, calls, lose } = lens({ marker: ON });
  assert.deepEqual((await on(discussions)).filter(name => name.startsWith("review.")), ["review.content", "review.peek", "review.note"]);
  const { to } = windows(discussions);
  assert.deepEqual(await to("lens:discussions", "review.note", [{ body: "Wider" }]), { ok: true, value: { marks: [1] } });
  assert.deepEqual(calls, [["note", { body: "Wider" }]]);
  assert.equal((await to("lens:discussions", "review.agentReturn", [])).kind, "unsupported");
  assert.equal(await discussions.on(), true);
  const review = await discussions.reviewOf("/w/pier.html", { version: 2, sourceHash: "a" });
  assert.deepEqual(review, { version: 2, sourceHash: "a", fileId: "file_1", projectId: "p" });
  assert.equal((await discussions.reviewContent({ fileId: "file_1", projectId: "p" }, 2)).sha256, "a");
  assert.equal(await discussions.reviewOf("/w/pier.html", { ...review, fileId: "file_2" }).then(({ fileId }) => fileId), "file_2");
  await assert.rejects(discussions.reviewOf("/w/other.html", { version: 1 }), /no stored version/);
  lose();
  await assert.rejects(discussions.reviewContent({}, 1), new RegExp(REFUSAL));
  assert.equal(await lens({}).discussions.on(), false);
});

test("a committed answer reports pending discussion work without repeating the decision", async () => {
  const { run, comments, python } = lens({ marker: ON });
  let attempts = 0;
  comments.outcomes = async () => { attempts++; return false; };
  const command = "projects.action_decision_answer";
  assert.deepEqual(await run(command, { status: "conflict" }), { status: "conflict" });
  assert.deepEqual(await run(command, { status: "ok" }), { status: "ok", discussions_pending: true });
  assert.equal(attempts, 1);
  assert.deepEqual(python, [command, command]);
});

test("a plugin refusal gives windows an action and a new use wakes the host", async () => {
  const { discussions, began, lose, host } = lens({ marker: ON });
  await began;
  lose();
  host.missing = true;
  const result = await windows(discussions).to("lens:discussions", "listThreads", []);
  assert.equal(result.kind, "plugin_required");
  assert.match(result.message, /Install or enable/);
  assert.equal(host.requested, true);
});

test("a paired owner uses the same commands and gets pushes until the phone disconnects", async () => {
  const { discussions, began, host, python, calls } = lens({ marker: ON });
  await began;
  const live = discussions.host();
  live.comments.deliver = async (entry, input) => {
    calls.push([entry, input]);
    return { recipients: input.recipients.map(({ recipient }) => ({ recipient, state: "sent" })) };
  };
  const owner = "h_" + "b".repeat(32);
  live.ownerId = async () => owner;
  live.asPhoneOwner = async (id, run) => {
    assert.equal(id, owner);
    return run();
  };
  const { createMobilePeer } = require("./mobilePeer.cjs");
  const frames = [];
  const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, bufferedAmount: 0,
    send: text => frames.push(JSON.parse(text)) });
  const peer = createMobilePeer(socket, { invoke: () => assert.fail("unexpected Python invoke") },
    { count: 0, bytes: 0 }, discussions.phone);
  let id = 0;
  const send = message => socket.emit("message", Buffer.from(JSON.stringify(message)), false);
  async function invoke(command, args = {}) {
    send({ type: "invoke", id: String(++id), command, args });
    await settle();
    return frames.at(-1).envelope.value;
  }
  const caps = await invoke("comments.capabilities");
  assert.ok(caps.operations.includes("listThreads"));
  assert.equal(caps.deliveryStates, false);
  assert.equal(await discussions.deliveryStatesWhenReady(), false);
  live.deliveryStates = () => true;
  const enabledCaps = await invoke("comments.capabilities");
  assert.equal(enabledCaps.deliveryStates, true);
  assert.equal(await discussions.deliveryStatesWhenReady(), true);
  live.deliveryStates = () => false;
  const event = "lens:phone-discussions";
  send({ type: "subscribe", event });
  assert.equal(host.listeners.size, 1);
  const input = { operation: "listThreads", args: [{}], owner: "forged" };
  assert.deepEqual(await invoke("comments.discussion", input), { ok: true, value: { threads: [] } });
  assert.deepEqual(calls, [[{}]]);
  const recipient = { project_id: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_worker" };
  const args = ["entry", { recipients: [{ agent_id: "a_worker", label: "Worker", recipient }] }];
  assert.deepEqual(await invoke("comments.discussion", { operation: "deliver", args }), {
    ok: true, value: { recipients: [{ recipient, state: "sent" }] },
  });
  assert.deepEqual(calls.slice(1), [args]);
  assert.equal((await invoke("comments.discussion", { operation: "append", args: [] })).kind, "conflict");
  assert.equal((await invoke("comments.discussion", { operation: "constructor", args: [] })).kind, "unsupported");
  assert.equal((await invoke("comments.discussion", { operation: "review.content", args: [] })).bytes, "AQ==");
  for (const notify of host.listeners) notify();
  assert.deepEqual(frames.at(-1), { type: "event", event, payload: null });
  peer.close();
  assert.equal(host.listeners.size, 0);
  assert.deepEqual(python, []);
});

test("without a unique owner the phone cannot read or write, and marker-off stays on the former path", async () => {
  const off = lens();
  await off.began;
  assert.equal(await off.discussions.phone(() => false), null);
  const { discussions, began, calls } = lens({ marker: ON });
  await began;
  discussions.host().ownerId = async () => { throw new Error("ambiguous"); };
  const phone = await discussions.phone(() => false);
  for (const operation of ["listThreads", "append"]) {
    assert.equal((await phone.invoke({ operation, args: [] })).kind, "person_unknown");
  }
  assert.deepEqual(calls, []);
});

test("renaming a project page via write or rename moves its file identity before resolving owners", async () => {
  const { discussions, calls, began, ...world } = lens({ marker: ON });
  await began;
  const ask = (command, answer) => discussions.admit(command, async () => answer);

  const written = await ask("projects.project_doc_write", {
    path: "/proj/docs/new-title.md",
    renamed_from_path: "/proj/docs/old-title.md",
    redirected_from: "old-title",
  });
  assert.equal(written.page_owner, "Kit");
  assert.deepEqual(calls, [
    ["moved", "/proj/docs/old-title.md", "/proj/docs/new-title.md"],
    ["owned", 1],
  ]);

  calls.length = 0;
  const renamed = await ask("projects.project_doc_rename", {
    path: "/proj/plans/final-plan.md",
    renamed_from_path: "/proj/plans/draft-plan.md",
    redirected_from: "draft-plan",
  });
  assert.equal(renamed.page_owner, "Kit");
  assert.deepEqual(calls, [
    ["moved", "/proj/plans/draft-plan.md", "/proj/plans/final-plan.md"],
    ["owned", 1],
  ]);

  // While Nexus is unreachable, the page still saves and flags comments_stayed.
  world.lose();
  const offline = await ask("projects.project_doc_rename", {
    path: "/proj/plans/offline-new.md",
    renamed_from_path: "/proj/plans/offline-old.md",
  });
  assert.equal(offline.comments_stayed, true);
});

test("propagates delivery_states capability from cold boot through connect, reconnect, and loss", async () => {
  const { createBridgeLiveHost } = require("./bridgeLiveHost.cjs");
  let emitBridgeEvent = null;
  const bridgeLiveHost = createBridgeLiveHost({
    nexusHome: "/tmp/synthetic-nexus",
    load: () => ({
      createBridgeLiveClient: ({ onEvent }) => {
        emitBridgeEvent = onEvent;
        return { start() {}, stop() {}, resetOffsets() {} };
      },
    }),
  });
  const deliveryStatesEnabled = () => {
    const caps = bridgeLiveHost.getStatus()?.capabilities;
    return Array.isArray(caps) && caps.includes("delivery_states");
  };
  const { discussions, began } = lens({
    marker: ON,
    parts: { deliveryStatesEnabled },
  });
  await began;
  discussions.host().deliveryStates = deliveryStatesEnabled;

  const handlers = new Map();
  const listeners = new Map();
  const ipcMain = {
    handle: (ch, fn) => handlers.set(ch, fn),
    on: (ch, fn) => listeners.set(ch, fn),
  };
  const pushed = [];
  const sender = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: (ch, payload) => pushed.push([ch, payload]),
  });

  bridgeLiveHost.connect(ipcMain, () => {});
  bridgeLiveHost.onStatusChange(() => discussions.notifyCapabilities());
  discussions.connect(ipcMain, () => {});

  // Cold boot: before bridgeLiveHost starts, deliveryStates is false.
  assert.equal(await discussions.deliveryStatesWhenReady(), false);
  const initialCaps = await handlers.get("lens:discussions-capabilities")({ sender });
  assert.deepEqual(initialCaps, { deliveryStates: false });

  // Renderer triggers lazy bridge startup via status read, then bridge advertises delivery_states.
  await handlers.get("lens:bridge-live-status")({});
  emitBridgeEvent({
    type: "status",
    status: { available: true, capabilities: ["live_wal", "delivery_states"] },
  });
  await settle();
  assert.deepEqual(pushed.at(-1), ["lens:discussions-capabilities", { deliveryStates: true }]);
  assert.equal(await discussions.deliveryStatesWhenReady(), true);

  // Reconnect without delivery_states drops UI back to false without reload.
  emitBridgeEvent({
    type: "status",
    status: { available: true, capabilities: ["live_wal"] },
  });
  await settle();
  assert.deepEqual(pushed.at(-1), ["lens:discussions-capabilities", { deliveryStates: false }]);

  // Re-advertise then stop cleanly.
  emitBridgeEvent({
    type: "status",
    status: { available: true, capabilities: ["live_wal", "delivery_states"] },
  });
  await settle();
  assert.deepEqual(pushed.at(-1), ["lens:discussions-capabilities", { deliveryStates: true }]);
  bridgeLiveHost.stop();
  await settle();
  assert.deepEqual(pushed.at(-1), ["lens:discussions-capabilities", { deliveryStates: false }]);
});

test("capabilities pull before watch still drops old watches on main-frame navigation", async () => {
  const { discussions, began } = lens({ marker: ON });
  await began;
  const host = discussions.host();
  const subjectListeners = new Map();
  host.comments.subscribeSubject = (subject, listener) => {
    const key = subject.id;
    subjectListeners.set(key, listener);
    return () => { if (subjectListeners.get(key) === listener) subjectListeners.delete(key); };
  };

  const handlers = new Map();
  const listeners = new Map();
  const ipcMain = {
    handle: (ch, fn) => handlers.set(ch, fn),
    on: (ch, fn) => listeners.set(ch, fn),
  };
  discussions.connect(ipcMain, () => {});

  const sent = [];
  const sender = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: (ch, payload) => sent.push([ch, payload]),
  });

  // Capabilities pull happens first before WATCH.
  await handlers.get("lens:discussions-capabilities")({ sender });
  listeners.get("lens:discussions-watch")({ sender }, "w1", { id: "A" });
  await settle();
  assert.equal(subjectListeners.has("A"), true);

  // Main-frame navigation must drop watch A so reusing w1 binds B cleanly.
  sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(subjectListeners.has("A"), false);

  listeners.get("lens:discussions-watch")({ sender }, "w1", { id: "B" });
  await settle();
  assert.equal(subjectListeners.has("B"), true);

  subjectListeners.get("A")?.();
  subjectListeners.get("B")();
  assert.deepEqual(sent, [["lens:discussions-changed", "w1"]]);
});
