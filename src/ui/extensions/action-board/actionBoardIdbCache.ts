// Async IndexedDB delta cache for Action Board items.
// Uses native structured clone (no JSON.stringify/parse on the main thread),
// writes only changed/deleted items per mutation, and defers flushes while
// active scrubbing is in progress.
import { isScrollActive, runWhenScrollIdle } from "@/lib/scrollActivity";
import type { ActionItem } from "./actionBoardModel";

const DB_NAME = "lens-action-board-cache-v1";
const DB_VERSION = 1;
const ITEMS_STORE = "items";
const META_STORE = "meta";

let dbPromise: Promise<IDBDatabase | null> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let cancelScrollIdle: (() => void) | null = null;
let pendingFullReplace: ActionItem[] | null = null;
const pendingUpserts = new Map<string, ActionItem>();
const pendingDeletes = new Set<string>();
let pendingHeadSeq: number | undefined;
let clearRequested = false;

export function isActionBoardIdbAvailable(): boolean {
  try {
    return typeof indexedDB !== "undefined" && typeof indexedDB.open === "function";
  } catch {
    return false;
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (!isActionBoardIdbAvailable()) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(ITEMS_STORE)) {
          db.createObjectStore(ITEMS_STORE, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE, { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

export async function readActionBoardIdbItems(): Promise<ActionItem[] | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise<ActionItem[] | null>((resolve) => {
    try {
      const tx = db.transaction(ITEMS_STORE, "readonly");
      const req = tx.objectStore(ITEMS_STORE).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as ActionItem[]) : [];
        rows.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));
        resolve(rows);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function flushNow(): Promise<void> {
  if (isScrollActive()) {
    scheduleFlush();
    return;
  }
  const doClear = clearRequested;
  const fullReplace = pendingFullReplace;
  const upserts = Array.from(pendingUpserts.values());
  const deletes = Array.from(pendingDeletes);
  const headSeq = pendingHeadSeq;
  clearRequested = false;
  pendingFullReplace = null;
  pendingUpserts.clear();
  pendingDeletes.clear();
  pendingHeadSeq = undefined;

  if (!doClear && !fullReplace && upserts.length === 0 && deletes.length === 0) {
    return;
  }
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction([ITEMS_STORE, META_STORE], "readwrite");
      const itemsStore = tx.objectStore(ITEMS_STORE);
      const metaStore = tx.objectStore(META_STORE);
      if (doClear || fullReplace) {
        itemsStore.clear();
      }
      if (fullReplace) {
        for (const item of fullReplace) {
          itemsStore.put(item);
        }
      } else {
        for (const id of deletes) {
          itemsStore.delete(id);
        }
        for (const item of upserts) {
          itemsStore.put(item);
        }
      }
      if (doClear && !fullReplace) {
        metaStore.delete("head");
      } else if (headSeq !== undefined) {
        metaStore.put({ key: "head", headSeq, updatedAt: Date.now() });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function scheduleFlush(): void {
  if (flushTimer !== null || cancelScrollIdle !== null) return;
  const enqueue = () => {
    cancelScrollIdle = null;
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushNow();
    }, 60);
  };
  if (isScrollActive()) {
    cancelScrollIdle = runWhenScrollIdle(enqueue);
  } else {
    enqueue();
  }
}

export function queueActionBoardIdbDelta(delta: {
  upserts?: readonly ActionItem[];
  deletes?: readonly string[];
  fullReplace?: readonly ActionItem[];
  headSeq?: number;
}): void {
  if (!isActionBoardIdbAvailable()) return;
  if (delta.headSeq !== undefined) pendingHeadSeq = delta.headSeq;
  if (delta.fullReplace) {
    clearRequested = false;
    pendingFullReplace = [...delta.fullReplace];
    pendingUpserts.clear();
    pendingDeletes.clear();
  } else {
    if (delta.upserts) {
      for (const item of delta.upserts) {
        pendingDeletes.delete(item.id);
        if (pendingFullReplace) {
          const idx = pendingFullReplace.findIndex((row) => row.id === item.id);
          if (idx >= 0) pendingFullReplace[idx] = item;
          else pendingFullReplace.push(item);
        } else {
          pendingUpserts.set(item.id, item);
        }
      }
    }
    if (delta.deletes) {
      for (const id of delta.deletes) {
        pendingUpserts.delete(id);
        if (pendingFullReplace) {
          pendingFullReplace = pendingFullReplace.filter((row) => row.id !== id);
        } else {
          pendingDeletes.add(id);
        }
      }
    }
  }
  scheduleFlush();
}

export function clearActionBoardIdbCache(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  cancelScrollIdle?.();
  cancelScrollIdle = null;
  pendingFullReplace = null;
  pendingUpserts.clear();
  pendingDeletes.clear();
  pendingHeadSeq = undefined;
  clearRequested = true;
  scheduleFlush();
}
