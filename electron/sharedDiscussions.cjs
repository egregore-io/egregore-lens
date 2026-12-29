"use strict";

// The shared discussions between the main process and the windows. A marker on the
// Board says that they are the ones that count. It is set once, at the start of Lens. What a data
// folder had before stays in it untouched, and is not shown (scripts/former-comments.mjs is the way back).
//   marker off                        today's comments
//   marker on, the host runs          the shared discussions
//   marker on, no Nexus               refused: nothing goes to the former store
// The windows have the words for each kind.
const REFUSAL = "Comments need Nexus, which cannot be reached right now.";
const ENDED = { ok: false, kind: "source_changed", message: "The connection to Nexus changed." };
const PLUGIN = { ok: false, kind: "plugin_required", message: "Comments need the Lens plugin for Nexus. Install or enable it and check access." };
const TOO_OLD = { ok: false, kind: "nexus_too_old", message: "Comments need a newer Nexus." };
const ON = "lens:discussions-on";
const CALL = "lens:discussions";
const WATCH = "lens:discussions-watch";
const UNWATCH = "lens:discussions-unwatch";
const BOARD = "lens:discussions-board";
const CHANGED = "lens:discussions-changed";
const CAPABILITIES = "lens:discussions-capabilities";
const REPLY_INSTRUCTION_SET = "lens:discussions-reply-instruction-set";

// Versions of files and design runs stay where they are. All else is a discussion.
const KEPT = /^comments\.(review_(open|content|edit|record_save|restore_version)|design_run_\w+)$/;

// Answers of Python that name the owner of a project page.
const PAGE = /^projects\.project_(docs_list|doc_(read|write|rename|promote))$/;

function missing(host) {
  host?.retryPlugin?.();
  if (host?.pluginRequired?.()) return PLUGIN;
  return host?.tooOld() ? TOO_OLD : { ok: false, kind: "nexus_away", message: REFUSAL };
}

let discussions = null;
/** The connection that the shared discussions have now, for the main process only. Null without one. */
const currentDiscussionVisit = () => discussions?.host()?.visit() ?? null;

const PYTHON_MS = 15_000;
// Where new discussions go on when the highest former number is not known.
const SAFE_NUMBER = 10_000;
// Only for the main process itself.
const INTERNAL = /^board\.(discussions_begin|discussion_(relinks|outcomes))$/;

/** `load`: the bundle of src/host/main.ts, asked for only when the marker is there. */
function createSharedDiscussions({ invoke, load, parts, warn }) {
  let store;
  let host = null;
  let stopped = false;
  let begun = null;
  let settle;
  const ready = new Promise(resolve => { settle = resolve; });
  const said = new Set();
  const say = event => { if (!said.has(event)) { said.add(event); warn(event); } };
  /** What the marker names, or null while today's comments are in use. Asking sets it. */
  async function marked() {
    if (store === undefined) {
      const answer = await invoke("board.discussions_begin", {});
      if (answer === undefined || typeof answer !== "object" || Array.isArray(answer)) throw new Error("Invalid Board discussion mode");
      store = answer;
    }
    return store;
  }

  async function begin() {
    try {
      if (await marked() && !stopped) {
        const started = load().localDiscussionsHost({ ...parts, invoke, warn,
          lastNumber: Number.isSafeInteger(store.last_number) && store.last_number >= 0 ? store.last_number : SAFE_NUMBER,
          pythonEvents: hear => { hearing.add(hear); return () => hearing.delete(hear); } });
        started.start();
        host = started;
      }
    } catch {
      say("threads.shared.start_failed");
    }
    settle(host);
  }
  // Decided once: every window and the host agree for as long as Lens runs.
  const operations = started => [
    ...Object.keys(started.comments).filter(name => typeof started.comments[name] === "function" && !name.startsWith("subscribe")),
    ...Object.keys(started.reviews ?? {}).map(name => "review." + name),
  ];

  /** Before any window. A Python that does not answer keeps no window closed for long. Never rejects. */
  function start() {
    begun ??= begin();
    return Promise.race([begun, new Promise(resolve => { setTimeout(resolve, PYTHON_MS).unref(); })]);
  }
  /** Why there is no connection now, in the kind that the windows have words for. */
  const without = () => missing(host);

  /** In front of Python, for every window and the phone. */
  function admit(command, run, args) {
    const rename = command === "workspace.rename_workspace_file";
    const records = command === "workspace.read_file_records";
    const relink = command === "projects.relink_project_runtime_link";
    // What still waits may be seen, not changed.
    const waiting = /^board\.discussion_(relinks|outcomes)$/.test(command) && !args?.done;
    if (INTERNAL.test(command) && !waiting) return Promise.reject(new Error("This is for Lens itself"));
    const answerDecision = command === "projects.action_decision_answer";
    const page = PAGE.test(command);
    if (!answerDecision && !rename && !records && !relink && !page && !command.startsWith("comments.")) return run();
    return ready.then(marked).then(async on => {
      if (!on) return run();
      if (answerDecision) {
        const answer = await run();
        const done = answer?.status !== "ok" || await host?.outcomes().catch(() => false);
        return done ? answer : { ...answer, discussions_pending: true };
      }
      if (relink) {
        // The link has moved already. Its files and discussions follow now, or as soon as they can.
        const answer = await run();
        const done = answer?.updated !== true || await host?.relinked().catch(() => false);
        return done ? answer : { ...answer, discussions_pending: true };
      }
      if (rename || records) {
        if (typeof args?.path !== "string") throw new Error("Expected a file path");
        if (host?.visit()) return (rename ? host.renaming(run) : host.records(run))(args.path);
        // Files remain usable while the store is down. Never claim its records moved.
        const answer = await run();
        return rename && answer?.status === "renamed" ? { ...answer, comments_stayed: true } : answer;
      }
      if (page) {
        let answer = await run();
        const renamedFrom = typeof answer?.renamed_from_path === "string" && answer.renamed_from_path
          ? answer.renamed_from_path
          : null;
        if (renamedFrom && typeof answer?.path === "string" && answer.path !== renamedFrom) {
          if (host?.visit() && typeof host.moved === "function") {
            const movedOk = await host.moved(renamedFrom, answer.path).catch(() => false);
            if (!movedOk) answer = { ...answer, comments_stayed: true };
          } else {
            return { ...answer, comments_stayed: true };
          }
        }
        const pages = Array.isArray(answer?.docs) ? answer.docs : answer?.path ? [answer] : [];
        if (!host?.visit() || !pages.length) return answer;
        // Without the owners the page or the list is still worth showing.
        const owned = await host.owned(pages).catch(() => pages);
        return answer.docs ? { ...answer, docs: owned } : owned[0];
      }
      if (!KEPT.test(command)) throw new Error(REFUSAL);
      const result = await run();
      // The pins of the former store are not shown.
      return result && Array.isArray(result.marks) ? { ...result, marks: [], suggestions: [] } : result;
    });
  }

  async function call(operation, args, phone) {
    let current = () => true;
    try {
      const started = await ready;
      const visit = started?.visit();
      if (!visit) return without();
      current = () => started.visit() === visit;
      if (!operations(started).includes(operation) || !Array.isArray(args)) {
        return { ok: false, kind: "unsupported", message: REFUSAL };
      }
      const review = operation.startsWith("review.");
      const commands = review ? started.reviews : started.comments;
      const run = () => {
        if (!current() || phone?.closed()) throw new Error(ENDED.message);
        return commands[review ? operation.slice(7) : operation](...args);
      };
      const value = phone ? await started.asPhoneOwner(phone.owner, run) : await run();
      return current() ? { ok: true, value } : ENDED;
    } catch (error) {
      if (!current()) return ENDED;
      return { ok: false, kind: typeof error?.kind === "string" ? error.kind : null, message: error?.message || "The request failed." };
    }
  }

  // Only the private, owner-authenticated Gateway socket creates this binding.
  async function phone(closed) {
    const started = await ready;
    if (!await marked()) return null;
    if (!started) throw new Error(REFUSAL);
    let refusal = null;
    let owner = null;
    // Asked again while there is nobody yet: a new Nexus learns who its person is.
    const identify = async () => {
      owner ??= await started.ownerId().catch(error => {
        refusal = { ok: false, kind: error?.kind ?? "person_unknown", message: error?.message || REFUSAL };
        return null;
      });
    };
    await identify();
    return {
      capabilities: {
        operations: operations(started),
        owner,
        localAgentRepliesOnly: process.platform === "win32",
        deliveryStates: Boolean(started.deliveryStates?.()),
      },
      boardChanged: id => { if (owner) started.boardChanged(typeof id === "string" ? id : null); },
      watch: changed => owner ? started.comments.subscribeChanges(changed) : () => {},
      async invoke({ operation, args }) {
        if (!owner) await identify();
        if (!owner) return refusal;
        if (closed()) return ENDED;
        const result = await call(operation, args, { owner, closed });
        if (result.ok && result.value?.bytes instanceof Uint8Array) {
          const { bytes, ...fields } = result.value;
          return { ok: true, value: fields, bytes: Buffer.from(bytes).toString("base64") };
        }
        return result;
      },
    };
  }

  function connect(ipcMain, assertWindow) {
    const watches = new Map();
    const capabilitySenders = new Set();
    const known = new WeakSet();
    function drop(sender) {
      const mine = watches.get(sender);
      watches.delete(sender);
      capabilitySenders.delete(sender);
      for (const stop of mine?.values() ?? []) stop();
    }
    const readCapabilities = async () => {
      const started = await ready;
      return { deliveryStates: Boolean(started?.deliveryStates?.()) };
    };
    pushCapabilities = () => {
      void readCapabilities().then(caps => {
        for (const sender of [...capabilitySenders]) {
          if (sender.isDestroyed?.()) {
            capabilitySenders.delete(sender);
            continue;
          }
          try { sender.send(CAPABILITIES, caps); } catch { capabilitySenders.delete(sender); }
        }
      });
    };
    function watchesOf(sender) {
      let mine = watches.get(sender);
      if (!mine) {
        if (!known.has(sender)) {
          known.add(sender);
          sender.once("destroyed", () => drop(sender));
          // A window that loads again watches anew.
          sender.on("did-start-navigation", details => { if (details.isMainFrame && !details.isSameDocument) drop(sender); });
        }
        watches.set(sender, mine = new Map());
      }
      return mine;
    }
    const allowed = event => { try { assertWindow(event); return true; } catch { return false; } };

    // The names of the comment commands, or null when the discussions are off.
    ipcMain.on(ON, async event => {
      const started = allowed(event) ? await ready : null;
      event.returnValue = started && operations(started);
    });
    ipcMain.handle(CALL, async (event, operation, args) => {
      try { assertWindow(event); } catch { return { ok: false, kind: "forbidden", message: REFUSAL }; }
      return call(operation, args);
    });
    ipcMain.handle(CAPABILITIES, async event => {
      if (!allowed(event)) return { deliveryStates: false };
      const { sender } = event;
      capabilitySenders.add(sender);
      if (!known.has(sender)) {
        known.add(sender);
        sender.once?.("destroyed", () => drop(sender));
      }
      return readCapabilities();
    });
    ipcMain.on(WATCH, async (event, id, subject) => {
      if (!allowed(event)) return;
      const { sender } = event;
      const mine = watchesOf(sender);
      if (mine.has(id)) return;
      mine.set(id, () => {});
      const comments = (await ready)?.comments;
      if (!comments || watches.get(sender) !== mine || !mine.has(id)) return;
      const changed = () => { if (!sender.isDestroyed()) sender.send(CHANGED, id); };
      mine.set(id, subject === null ? comments.subscribeChanges(changed) : comments.subscribeSubject(subject, changed));
    });
    ipcMain.on(UNWATCH, (event, id) => {
      const mine = watches.get(event.sender);
      mine?.get(id)?.();
      mine?.delete(id);
    });
    ipcMain.on(BOARD, (event, id) => { if (allowed(event)) host?.boardChanged(typeof id === "string" ? id : null); });
    ipcMain.on(REPLY_INSTRUCTION_SET, (event, config) => {
      if (!allowed(event)) return;
      const dataHome = parts?.dataHome;
      if (!dataHome) return;
      const fs = require("node:fs");
      const path = require("node:path");
      const filePath = path.join(dataHome, "comment-reply-instruction.json");
      try {
        if (!config || typeof config !== "object") {
          fs.rmSync(filePath, { force: true });
        } else {
          fs.mkdirSync(dataHome, { recursive: true });
          fs.writeFileSync(
            filePath,
            JSON.stringify({
              command: typeof config.command === "string" ? config.command : "",
              line: typeof config.line === "string" ? config.line : "",
            }) + "\n",
            { mode: 0o600 },
          );
        }
      } catch {
        // Best-effort sync to main process.
      }
    });
  }

  /** The checked bytes of one version, for the mock-up host. */
  const reviews = async () => {
    if (!await ready || !host?.visit()) throw new Error(without().message);
    return host.reviews;
  };
  const reviewContent = async (ref, version) => (await reviews()).content(ref, version);
  /** Which file a review names. A screen that only knows its path gets the one that is there now; its hash is checked in any case. */
  async function reviewOf(file, review) {
    if (review?.fileId !== undefined) return review;
    const known = await (await reviews()).peek({ path: file });
    if (!known) throw new Error("This mock-up has no stored version. Reopen it.");
    return { ...review, fileId: known.file_id, projectId: known.project_id };
  }
  // What Python says by itself, for the host: a ticket, a decision or a project changed. Null: Python started again.
  const hearing = new Set();
  function heard(event) {
    for (const hear of hearing) { try { hear(event); } catch { say("threads.python_event.failed"); } }
  }

  /** Whether the shared discussions are the ones that count. */
  const on = async () => { await ready; return !!await marked(); };
  const operationsWhenReady = async () => {
    const started = await ready;
    return started && operations(started);
  };
  const deliveryStatesWhenReady = async () => {
    const started = await ready;
    return Boolean(started?.deliveryStates?.());
  };
  let pushCapabilities = () => {};
  const notifyCapabilities = () => { pushCapabilities(); };

  return (discussions = { admit, connect, start, on, operationsWhenReady, deliveryStatesWhenReady, notifyCapabilities, phone, heard, reviewContent, reviewOf, host: () => host, stop: () => { stopped = true; host?.stop(); } });
}

/** A private frame that Python's reply door hands on. Always an answer, never a throw. */
async function answerThreadCli(message, load) {
  const { id, method, args, agentId } = message;
  const refused = (kind, text) => ({ type: "threadCliResult", id, ok: false, error: { kind, message: text } });
  try {
    // Nobody asks as an agent when a discussion is only read.
    if (typeof method !== "string" || (agentId !== null && (typeof agentId !== "string" || !agentId)) || !args || typeof args !== "object" || Array.isArray(args)) {
      return refused("invalid_request", "Invalid discussion command");
    }
    const visit = currentDiscussionVisit();
    if (!visit) return refused("unavailable", missing(discussions?.host()).message);
    const answer = await load().threadCli(visit).answer({ method, args, agentId });
    if (currentDiscussionVisit() !== visit) return refused(ENDED.kind, ENDED.message);
    return answer.ok ? { type: "threadCliResult", id, ok: true, result: answer.result } : refused(answer.kind, answer.message);
  } catch {
    return refused("internal_error", "The request failed.");
  }
}

module.exports = { answerThreadCli, createSharedDiscussions, currentDiscussionVisit, REFUSAL };
