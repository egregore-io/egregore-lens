"use strict";

// The files and pictures of comments, on this computer. Each has a folder of its own, named by its ID, with the file
// under a cleaned name and a note of what it is. The place is fixed from the start, so a comment can go out with it
// while the copy is still running. What a saved comment names is kept; what was never sent is cleared after a while.
const fs = require("node:fs/promises");
const path = require("node:path");

const LIMITS = Object.freeze({ count: 10, bytes: 50 * 1024 * 1024 });
const UNSENT_DAYS = 30;
const PIECE = 1024 * 1024;
const TELL_MS = 250;
const ID = /^[0-9a-f]{32}$/;
const ABOUT = "about.json";
const PART = "arriving.part";
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

const isId = id => typeof id === "string" && ID.test(id);
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

async function renameWithRetry(from, to) {
  const maxAttempts = process.platform === "win32" ? 5 : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (attempt >= maxAttempts || !RETRYABLE_RENAME_CODES.has(error?.code)) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 20 * attempt));
    }
  }
}

/** A name that every system takes, and that stays one word in a list of paths. */
function cleanName(name) {
  const base = String(name).split(/[\\/]/).at(-1)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"|?*,]/g, "_").replace(/^\.+/, "").replace(/[. ]+$/, "").trim();
  const dot = base.lastIndexOf(".");
  const end = dot > 0 ? base.slice(dot).slice(0, 20) : "";
  const stem = [...(dot > 0 ? base.slice(0, dot) : base)].slice(0, 80).join("") || "file";
  const whole = stem + end;
  return whole === ABOUT || whole === PART || RESERVED.test(whole) ? "_" + whole : whole;
}

const pathOf = (root, id, name) => path.join(root, id, cleanName(name));

class Refused extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
function reasonOf(error) {
  if (error instanceof Refused) return error.reason;
  switch (error?.code) {
    case "ENOENT": return "source_missing";
    case "EBUSY": case "EPERM": case "EACCES": return "source_busy";
    case "ENOSPC": case "EDQUOT": return "no_space";
    default: return "other";
  }
}

/** `onState(id, state)`: on every change, while a copy runs at most four times a second. */
function createCommentFiles({ root, onState = () => {}, now = Date.now }) {
  const items = new Map();
  let closed = false;

  const folder = id => path.join(root, id);
  const tell = (item, state) => {
    item.state = state;
    if (!closed) onState(item.id, state);
  };
  const progressed = item => {
    if (now() - item.told < TELL_MS) return;
    item.told = now();
    tell(item, { status: "uploading", progress: item.size ? item.received / item.size : 0 });
  };
  const write = async item => {
    const { id, name, type, size, source, kept, at } = item;
    const target = path.join(folder(id), ABOUT);
    await fs.writeFile(target + ".new", JSON.stringify({ name, type, size, source, kept, at }), { mode: 0o600 });
    await renameWithRetry(target + ".new", target);
  };
  /** One step after the other for each file. */
  const inTurn = (item, step) => {
    const turn = item.turn.then(step);
    item.turn = turn.catch(() => {});
    return turn;
  };

  async function finish(item) {
    await item.handle?.close();
    item.handle = null;
    const part = path.join(folder(item.id), PART);
    if ((await fs.stat(part)).size !== item.size) throw new Refused("source_changed");
    await renameWithRetry(part, pathOf(root, item.id, item.name));
    tell(item, { status: "ready" });
  }
  async function fail(item, error) {
    await item.handle?.close().catch(() => {});
    item.handle = null;
    if (!item.gone && !closed) tell(item, { status: "failed", reason: reasonOf(error), retry: Boolean(item.source) });
  }
  async function begin(item) {
    await fs.mkdir(folder(item.id), { recursive: true, mode: 0o700 });
    await write(item);
    item.received = 0;
    item.told = 0;
    item.handle = await fs.open(path.join(folder(item.id), PART), "w", 0o600);
  }
  async function copy(item) {
    let from;
    try {
      await begin(item);
      from = await fs.open(item.source, "r");
      const found = await from.stat();
      if (!found.isFile()) throw new Refused("source_missing");
      if (found.size !== item.size) throw new Refused("source_changed");
      const piece = Buffer.allocUnsafe(Math.min(PIECE, Math.max(1, item.size)));
      while (!item.gone && !closed) {
        const { bytesRead } = await from.read(piece, 0, piece.length, null);
        if (!bytesRead) break;
        if (item.received + bytesRead > item.size) throw new Refused("source_changed");
        await item.handle.writeFile(piece.subarray(0, bytesRead));
        item.received += bytesRead;
        progressed(item);
      }
      if (!item.gone && !closed) await finish(item);
    } catch (error) {
      await fail(item, error);
    } finally {
      await from?.close().catch(() => {});
    }
  }
  const erase = id => fs.rm(folder(id), { recursive: true, force: true });

  async function restore(id) {
    let about;
    try { about = JSON.parse(await fs.readFile(path.join(folder(id), ABOUT), "utf8")); } catch { return; }
    if (typeof about?.name !== "string" || !Number.isSafeInteger(about.size)) return;
    if (!about.kept && now() - about.at > UNSENT_DAYS * 86_400_000) return erase(id);
    const item = { ...about, id, received: 0, told: 0, turn: Promise.resolve(), handle: null, state: null };
    items.set(id, item);
    const whole = await fs.stat(pathOf(root, id, about.name)).catch(() => null);
    if (whole?.isFile() && whole.size === about.size) return tell(item, { status: "ready" });
    if (!about.source) return tell(item, { status: "failed", reason: "interrupted", retry: false });
    tell(item, { status: "waiting" });
    void inTurn(item, () => copy(item));
  }
  const ready = (async () => {
    const names = await fs.readdir(root).catch(() => []);
    await Promise.all(names.filter(isId).map(id => restore(id).catch(() => {})));
  })();

  return {
    ready,
    /** The same again changes nothing. */
    async create({ id, name, type, size, source }) {
      await ready;
      if (!isId(id) || typeof name !== "string" || !name.trim() || typeof type !== "string"
          || !Number.isSafeInteger(size) || size < 0 || (source !== undefined && !path.isAbsolute(source))) {
        throw new Error("Invalid file");
      }
      if (items.has(id)) return;
      const item = { id, name, type, size, source, kept: false, at: now(), received: 0, told: 0, turn: Promise.resolve(), handle: null };
      items.set(id, item);
      if (size > LIMITS.bytes) return tell(item, { status: "failed", reason: "too_large", retry: false });
      tell(item, { status: "waiting" });
      if (source) void inTurn(item, () => copy(item));
      else await inTurn(item, () => begin(item)).catch(error => fail(item, error));
    },
    /** The next piece of a pasted file. One that is there already does no harm. */
    async write(id, offset, bytes) {
      const item = items.get(id);
      if (!item || item.source) throw new Error("Unknown file");
      return inTurn(item, async () => {
        if (!item.handle) return { received: item.received };
        try {
          const data = Buffer.from(bytes);
          if (offset === item.received) {
            if (item.received + data.length > item.size) throw new Refused("source_changed");
            await item.handle.writeFile(data);
            item.received += data.length;
            if (item.received === item.size) await finish(item);
            else progressed(item);
          }
        } catch (error) {
          await fail(item, error);
        }
        return { received: item.received };
      });
    },
    async state(id) {
      await ready;
      const item = items.get(id);
      if (!item) return null;
      if (item.state.status === "ready" && !(await fs.stat(pathOf(root, id, item.name)).catch(() => null))) {
        tell(item, { status: "missing" });
      }
      return item.state;
    },
    async retry(id) {
      const item = items.get(id);
      if (!item?.source || item.state.status !== "failed") return;
      tell(item, { status: "waiting" });
      void inTurn(item, () => copy(item));
    },
    /** Only what no saved comment names. */
    async remove(id) {
      await ready;
      const item = items.get(id);
      if (!item || item.kept) return;
      item.gone = true;
      await inTurn(item, async () => {
        if (item.kept) { item.gone = false; return; }
        await item.handle?.close().catch(() => {});
        items.delete(id);
        await erase(id);
      });
    },
    async keep(ids) {
      await ready;
      for (const id of ids) {
        const item = items.get(id);
        if (!item || item.kept) continue;
        item.kept = true;
        await inTurn(item, () => write(item)).catch(() => {});
      }
    },
    /** The bytes of a small enough file that is there whole. */
    async read(id) {
      const place = await this.locate(id);
      return place && fs.readFile(place);
    },
    /** Where it really is, or null. */
    async locate(id) {
      await ready;
      const item = items.get(id);
      if (item?.state.status !== "ready") return null;
      const place = pathOf(root, id, item.name);
      const [real, home, found] = await Promise.all([fs.realpath(place), fs.realpath(root), fs.lstat(place)]).catch(() => []);
      return found?.isFile() && real === path.join(home, id, cleanName(item.name)) ? real : null;
    },
    async close() {
      closed = true;
      await Promise.all([...items.values()].map(item => item.turn));
      await Promise.all([...items.values()].map(item => item.handle?.close().catch(() => {})));
    },
  };
}

module.exports = { createCommentFiles, cleanName, pathOf, isId, LIMITS };
