"use strict";

const { createHash } = require("node:crypto");
const reads = new Set(require("./mobileReplica.json"));
// The live tail of a chat, too. It is no ordinary read (it starts the observer), so it is not in that list. Its
// arguments change with every mount; what the peer holds is a tail of the same chat all the same.
const TAIL = "nexus.observe_tail";
const scopeOf = (command, args) => JSON.stringify([command, command === TAIL
  ? [args?.agentId ?? args?.name, args?.sessionId ?? null, args?.node ?? null, args?.gateway ?? args?.expectedGatewayUrl ?? null] : args]);
const sha = text => createHash("sha256").update(text).digest("hex");

// One cache per mobile server, not per connection. Reconnects can reuse a
// revision, but neither arguments nor response content live in this cache.
const indexes = new WeakMap();
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_HASHES = 32768;
const MAX_ENTRY_HASHES = 8192;
const MAX_ENTRIES = 96;
const MAX_OPS = 64;
// Wire cost of adding "base", "ops" (exclusive of its contents) and
// replacing the original JSON value with null.
const DELTA_OVERHEAD = ',"base":"","ops":'.length + 64 + "null".length;

function remember(index, key, entry) {
  index.entries.set(key, entry);
  index.size += entry.size;
  while (index.size > MAX_HASHES || index.entries.size > MAX_ENTRIES) {
    const oldest = index.entries.keys().next().value;
    index.size -= index.entries.get(oldest).size;
    index.entries.delete(oldest);
  }
}

// A list has one digest per row. For objects retain the key-order digest,
// not the keys themselves (some dictionaries are keyed by user data).
function summarize(value, entry, depth = 0) {
  const count = n => {
    entry.size += n;
    if (entry.size > MAX_ENTRY_HASHES) throw new RangeError("Index limit");
  };
  if (Array.isArray(value)) {
    count(value.length);
    return { rows: value.map(item => sha(JSON.stringify(item))) };
  }
  if (value && typeof value === "object" && depth < 4) {
    const keys = Object.keys(value);
    count(1);
    if (keys.length <= 256 && !keys.some(k => k === "__proto__" || k === "constructor" || k === "prototype")) {
      return {
        keys: sha(JSON.stringify(keys)),
        children: keys.map(key => summarize(value[key], entry, depth + 1)),
      };
    }
  }
  count(1);
  return { leaf: sha(JSON.stringify(value)) };
}

// Splice in current coordinates. Preserve matching runs, including the
// overlap of a fixed-size history window that shed old rows on append.
function spliceRows(old, rows, value, path, ops) {
  let start = 0;
  while (start < rows.length && old[start] === rows[start]) start++;
  let end = rows.length, priorEnd = old.length;
  while (end > start && priorEnd > start && old[priorEnd - 1] === rows[end - 1]) {
    end--;
    priorEnd--;
  }
  if (start === end && start === priorEnd) return;
  const positions = new Map();
  for (let i = start; i < priorEnd; i++) positions.set(old[i], i);
  let from = start, at = start;
  for (let i = start; i <= end && ops.length <= MAX_OPS; i++) {
    const match = i === end ? priorEnd : positions.get(rows[i]);
    if (match === undefined || match < from) continue;
    if (match !== from || i !== at) ops.push([path, at, match - from, value.slice(at, i)]);
    from = match + 1;
    at = i + 1;
  }
}

function collect(old, next, value, path, ops) {
  if (ops.length > MAX_OPS) return;
  if (next.rows && old.rows) return spliceRows(old.rows, next.rows, value, path, ops);
  if (next.keys && next.keys === old.keys) {
    Object.keys(value).forEach((key, i) => {
      collect(old.children[i], next.children[i], value[key], [...path, key], ops);
    });
  } else if (!next.leaf || next.leaf !== old.leaf) {
    // A changed key set replaces its branch; never infer removed key names.
    ops.push([path, value]);
  }
}

// Always called AFTER the authoritative invoke. A base only describes
// bytes the peer already has; all outgoing values come from this response.
function replicaResult(server, request, frame) {
  const { command, args, replica } = request;
  if (request.type !== "invoke" || !(reads.has(command) || command === TAIL) || replica?.v !== 1 ||
      !(replica.base === null || (typeof replica.base === "string" && /^[0-9a-f]{64}$/.test(replica.base))) ||
      !frame.envelope.__lensInvokeResult) return frame;
  try {
    const { value } = frame.envelope;
    const scope = scopeOf(command, args);
    if (scope.length > 16384 || value?.ok === false) return frame;
    const text = JSON.stringify(value);
    if (text.length > MAX_BYTES) return frame;
    const bytes = Buffer.byteLength(text);
    if (bytes > MAX_BYTES) return frame;
    const revision = sha(text);
    const response = { ...frame, replica: { v: 1, revision } };
    let index = indexes.get(server);
    if (!index) {
      index = { entries: new Map(), size: 0 };
      indexes.set(server, index);
    }
    const key = sha(scope);
    const base = replica.base;
    const old = base && index.entries.get(key + base);
    let next = index.entries.get(key + revision);
    if (!next) {
      next = { size: 2 };
      next.tree = summarize(value, next);
      remember(index, key + revision, next);
    }
    if (!old) return response;
    const ops = [];
    if (old !== next) collect(old.tree, next.tree, value, [], ops);
    if (ops.length > MAX_OPS || DELTA_OVERHEAD + Buffer.byteLength(JSON.stringify(ops)) >= bytes) {
      return response;
    }
    return {
      ...frame,
      envelope: { ...frame.envelope, value: null },
      replica: { v: 1, revision, base, ops },
    };
  } catch {
    // An unsupported or oversized snapshot is an ordinary uncached answer.
    return frame;
  }
}

module.exports = { replicaResult, scopeOf };
