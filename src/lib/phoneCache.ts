// Read projections only. The Gateway releases the encryption key on an
// authenticated pong; neither the key nor a reusable login is persisted.
const name = "lens-phone-v1";
const enc = new TextEncoder();
const warmKeys = [
  "lens.nexus.fleetStatusCache.v1", "lens.nexus.runtimeSnapshotCache.v1",
  ...["items:cache:v2", "tracks:cache:v1", "selected", "assistant-session"]
    .map(k => "lens:extension:action-board:" + k),
];
const sync = new Map<string, string>();
const resets = new Set<() => void>();
type Owner = { key: CryptoKey; scope: string; db: IDBDatabase };
let owner: Owner | undefined;
let generation = 0;
let revoked = false;
let bus: BroadcastChannel | undefined;
const writes = new Map<string, Promise<void>>();

export function phoneCacheActive() { return !!owner; }
export function subscribePhoneCacheReset(fn: () => void) {
  resets.add(fn);
  return () => { resets.delete(fn); };
}
export async function digestText(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}
function database() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      for (const key of ["rows", "sizes", "meta"]) req.result.createObjectStore(key);
    };
    req.onblocked = req.onerror = () => reject(new Error("Local projections unavailable"));
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}
function finished(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}
async function resetStore(db: IDBDatabase, next?: string, previous?: string, signal?: AbortSignal) {
  const tx = db.transaction(["meta", "rows", "sizes"], "readwrite");
  const abort = () => { try { tx.abort(); } catch { /* already settled */ } };
  signal?.addEventListener("abort", abort, { once: true });
  const meta = tx.objectStore("meta");
  const read = meta.get("scope");
  read.onsuccess = () => {
    if (next && read.result === next) return;
    if (previous && previous !== read.result) return;
    tx.objectStore("rows").clear();
    tx.objectStore("sizes").clear();
    if (next) meta.put(next, "scope");
    else meta.clear();
  };
  try { await finished(tx); } finally { signal?.removeEventListener("abort", abort); }
}
function forget() {
  generation++;
  revoked = true;
  owner = undefined;
  sync.clear();
  writes.clear();
  for (const fn of [...resets]) {
    try { fn(); } catch { /* A failed listener must not prevent erasure. */ }
  }
}
export function clearLegacyPhoneProjections() {
  for (const key of [...warmKeys, "lens:extension:action-board:items:v1", "lens:extension:action-board:items:v1.bak",
    "lens:extension:action-board:items:v1:migrated-to-sqlite"]) {
    try { localStorage.removeItem(key); } catch { /* storage disabled */ }
  }
}
export async function wipePhoneCache() {
  const old = owner;
  forget();
  clearLegacyPhoneProjections();
  try { if (old) bus?.postMessage({ revoked: old.scope }); } catch { /* still purge locally */ }
  try {
    const db = old?.db ?? await database();
    try { await resetStore(db, undefined, old?.scope); } finally { db.close(); }
  } catch { /* no key remains */ }
}

export async function activatePhoneCache(raw: unknown) {
  clearLegacyPhoneProjections();
  if (typeof raw !== "string" || !/^[0-9a-f]{64}$/.test(raw)) {
    if (owner) { await wipePhoneCache(); return false; }
    return true; // Older Gateway: live IPC only.
  }
  const attempt = ++generation;
  const prior = owner;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>(resolve => {
    timer = setTimeout(() => {
      if (generation !== attempt) { resolve(false); return; }
      controller.abort();
      owner?.db.close();
      forget();
      console.warn("mobile.cache.activation_timeout", { budgetMs: 1500 });
      // A pre-existing owner whose scope could not be verified must remount.
      resolve(!prior);
    }, 1500);
  });
  try {
    return await Promise.race([initializePhoneCache(raw, attempt, controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function initializePhoneCache(raw: string, attempt: number, signal: AbortSignal) {
  let db: IDBDatabase | undefined;
  try {
    const scope = await digestText("scope:" + raw);
    if (attempt !== generation) return false;
    if (owner?.scope === scope) return true;
    if (owner) { await wipePhoneCache(); return false; } // Remount before changing owner.
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(raw.match(/../g)!, h => parseInt(h, 16)),
      "AES-GCM", false, ["encrypt", "decrypt"]);
    db = await database();
    if (attempt !== generation) { db.close(); return false; }
    await resetStore(db, scope, undefined, signal);
    if (attempt !== generation) { db.close(); return false; }
    owner = { db, scope, key };
    revoked = false;
    if (!bus && typeof BroadcastChannel !== "undefined") {
      bus = new BroadcastChannel(name);
      bus.onmessage = ({ data }) => {
        if (owner && (data?.revoked === owner.scope || (data?.active && data.active !== owner.scope))) {
          owner.db.close();
          forget();
          location.reload();
        }
      };
    }
    bus?.postMessage({ active: scope });
    await Promise.all(warmKeys.map(async k => {
      const value = await phoneRead<string>(k);
      if (attempt === generation && typeof value === "string") sync.set(k, value);
    }));
    return attempt === generation;
  } catch {
    db?.close();
    if (attempt === generation && owner) { forget(); return false; }
    return true; // Private mode or blocked storage must not block live reads.
  }
}

export async function phoneRead<T>(key: string): Promise<T | undefined> {
  const ctx = owner;
  if (!ctx) return;
  try {
    await writes.get(key);
    const id = await digestText(key);
    const tx = ctx.db.transaction("rows");
    const req = tx.objectStore("rows").get(id);
    await finished(tx);
    if (!req.result || ctx !== owner) return;
    const { iv, bytes } = req.result;
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(id) }, ctx.key, bytes);
    if (ctx === owner) return JSON.parse(new TextDecoder().decode(plain));
  } catch { /* Corrupt, evicted or inaccessible rows are misses. */ }
}

async function store(ctx: Owner, key: string, payload?: string | Uint8Array) {
  const id = await digestText(key);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = payload === undefined
    ? undefined
    : (typeof payload === "string" ? enc.encode(payload) : payload);
  const bytes = plain === undefined ? undefined : await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(id) }, ctx.key, plain);
  if (owner !== ctx) return;
  const tx = ctx.db.transaction(["meta", "rows", "sizes"], "readwrite");
  const check = tx.objectStore("meta").get("scope");
  check.onsuccess = () => {
    if (check.result !== ctx.scope || owner !== ctx) return;
    const rows = tx.objectStore("rows");
    const sizes = tx.objectStore("sizes");
    if (!bytes || bytes.byteLength > 8 * 1024 * 1024 + 16) {
      rows.delete(id);
      sizes.delete(id);
      return;
    }
    rows.put({ iv, bytes }, id);
    sizes.put({ id, at: Date.now(), size: bytes.byteLength }, id);
    // Prune metadata, never scan or decrypt histories for eviction.
    const all = sizes.getAll();
    all.onsuccess = () => {
      let total = 0;
      all.result.sort((a, b) => b.at - a.at).forEach(({ id, size }, i) => {
        if ((total += size) > 32 * 1024 * 1024 || i >= 256) {
          rows.delete(id);
          sizes.delete(id);
        }
      });
    };
  };
  await finished(tx);
}
let serializeWorker: Worker | null | undefined;
let serializeSeq = 0;
type WorkerReply = { id: number; bytes?: Uint8Array; ok?: boolean; match?: boolean };
const serializePending = new Map<number, (reply: WorkerReply | undefined) => void>();

function getSerializeWorker(): Worker | null {
  if (serializeWorker !== undefined) return serializeWorker;
  if (typeof Worker !== "function") {
    serializeWorker = null;
    return null;
  }
  try {
    const worker = new Worker(new URL("./phoneCache.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<WorkerReply>) => {
      const resolve = serializePending.get(event.data.id);
      if (!resolve) return;
      serializePending.delete(event.data.id);
      resolve(event.data);
    };
    worker.onerror = () => {
      for (const resolve of serializePending.values()) resolve(undefined);
      serializePending.clear();
      worker.terminate();
      serializeWorker = null;
    };
    serializeWorker = worker;
    return worker;
  } catch {
    serializeWorker = null;
    return null;
  }
}

function serializeOffMainThread(value: unknown): Promise<Uint8Array | undefined> {
  const worker = getSerializeWorker();
  if (!worker) return Promise.resolve(undefined);
  const id = ++serializeSeq;
  return new Promise<Uint8Array | undefined>((resolve) => {
    serializePending.set(id, (reply) => resolve(reply?.bytes));
    try {
      worker.postMessage({ id, value });
    } catch {
      serializePending.delete(id);
      resolve(undefined);
    }
  });
}

export function phoneVerifyAndEncodeReplica(
  revision: string,
  value: unknown,
): Promise<{ match: boolean; bytes?: Uint8Array } | undefined> {
  const worker = getSerializeWorker();
  if (!worker) return Promise.resolve(undefined);
  const id = ++serializeSeq;
  return new Promise<{ match: boolean; bytes?: Uint8Array } | undefined>((resolve) => {
    serializePending.set(id, (reply) => {
      if (!reply || reply.ok !== true) return resolve(undefined);
      resolve({ match: reply.match === true, bytes: reply.bytes });
    });
    try {
      worker.postMessage({ id, op: "replica", revision, value });
    } catch {
      serializePending.delete(id);
      resolve(undefined);
    }
  });
}

export function phoneWriteEncoded(key: string, bytes: Uint8Array): Promise<void> {
  const ctx = owner;
  if (!ctx) return Promise.resolve();
  const work = (writes.get(key) ?? Promise.resolve())
    .then(async () => {
      if (owner !== ctx) return;
      return store(ctx, key, bytes);
    })
    .catch(() => {}).finally(() => { if (writes.get(key) === work) writes.delete(key); });
  writes.set(key, work);
  return work;
}

export function phoneWrite(key: string, value: unknown): Promise<void> {
  const ctx = owner;
  if (!ctx) return Promise.resolve();
  const isObject = typeof value === "object" && value !== null;
  const useWorker = isObject && getSerializeWorker() !== null;
  let json: string | undefined;
  if (!useWorker) {
    try { json = JSON.stringify(value); } catch { return Promise.resolve(); }
  }
  const work = (writes.get(key) ?? Promise.resolve())
    .then(async () => {
      if (owner !== ctx) return;
      const encoded = useWorker ? await serializeOffMainThread(value) : json;
      if (owner !== ctx) return;
      if (useWorker && encoded === undefined) return;
      return store(ctx, key, encoded);
    })
    .catch(() => {}).finally(() => { if (writes.get(key) === work) writes.delete(key); });
  writes.set(key, work);
  return work;
}

export const phoneStorage = {
  getItem(key: string) { return sync.get(key) ?? null; },
  setItem(key: string, value: string) {
    if (revoked || sync.get(key) === value) return;
    sync.set(key, value);
    void phoneWrite(key, value);
  },
  removeItem(key: string) {
    sync.delete(key);
    void phoneWrite(key, undefined);
  },
};
