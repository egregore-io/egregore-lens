/**
 * What a person has written and Lens has not yet stored, kept on this computer so that it
 * outlives the page: a quit, a crash, a store that does not answer. It holds any value under
 * any key and sends nothing by itself.
 *
 * Every page keeps its own. What a page that is gone has left is for whoever knows what to
 * do with it; a page that still runs keeps its text to itself.
 *
 * A phone keeps nothing here: what lies on it belongs in its locked store.
 */
const PREFIX = "lens.unsent:";
const PAGE_LOCK = "lens.unsent.page:";

let page: string | null = null;
function thisPage(): string {
  if (page) return page;
  page = Math.random().toString(36).slice(2) + Date.now().toString(36);
  // Held for as long as the page lives; the browser lets go of it when the page is gone.
  void navigator.locks?.request(PAGE_LOCK + page, () => new Promise<never>(() => undefined)).catch(() => undefined);
  return page;
}

const onPhone = () => document.documentElement.hasAttribute("data-lens-mobile");

// Keys whose durable localStorage checkpoint failed (or whose flush failed) veto whole-app restart
// until the text is either durably saved or discarded (`value === null`).
const unsavedKeys = new Set<string>();
const keptKeys = new Set<string>();
let flushFailed = false;
let reportedVeto = false;

function syncRestartVeto() {
  const veto = unsavedKeys.size > 0 || (flushFailed && keptKeys.size > 0);
  if (veto === reportedVeto) return;
  reportedVeto = veto;
  window.lensElectron?.durableDraftUnsafe?.(veto);
}

// The browser writes its storage to disk seconds later, and a crash would lose them.
const TO_DISK_MS = 250;
let toDisk: number | undefined;
let flushSeq = 0;
function writeToDisk() {
  const owner = window;
  toDisk ??= owner.setTimeout(() => {
    toDisk = undefined;
    const flush = owner.lensElectron?.flushStorage;
    if (typeof flush !== "function") return;
    const seq = ++flushSeq;
    void Promise.resolve(flush())
      .then((ok) => {
        if (seq !== flushSeq) return;
        flushFailed = ok === false;
        syncRestartVeto();
      })
      .catch(() => {
        if (seq !== flushSeq) return;
        flushFailed = true;
        syncRestartVeto();
      });
  }, TO_DISK_MS);
}

/** Each page writes under a name of its own: two windows on one ticket never replace each other's text. */
const nameOf = (key: string) => `${PREFIX}${key}@${thisPage()}`;

/** Keep `value` until it is stored; null forgets it. */
export function keepUnsent(key: string, value: unknown): void {
  if (onPhone()) return;
  if (value === null) {
    unsavedKeys.delete(key);
    keptKeys.delete(key);
    if (keptKeys.size === 0) flushFailed = false;
    syncRestartVeto();
    try {
      window.localStorage.removeItem(nameOf(key));
      writeToDisk();
    } catch {
      // No storage: nothing durable to remove.
    }
    return;
  }
  try {
    window.localStorage.setItem(nameOf(key), JSON.stringify(value));
    unsavedKeys.delete(key);
    keptKeys.add(key);
    syncRestartVeto();
    writeToDisk();
  } catch {
    // No room or no storage: the text is still on the page, so veto whole-app restart.
    unsavedKeys.add(key);
    syncRestartVeto();
  }
}

/** What a page that is gone has left. It stays here until `done`, whatever happens before. */
export type LeftUnsent = { key: string; value: unknown; done: () => void };

/** What pages that are gone have left under keys that start with `start`. */
export async function takeLeftUnsent(start: string): Promise<LeftUnsent[]> {
  const held = new Set((await navigator.locks?.query().catch(() => null))?.held?.map(lock => lock.name));
  const left: LeftUnsent[] = [];
  if (onPhone()) return left;
  const forget = (name: string) => {
    window.localStorage.removeItem(name);
    writeToDisk();
  };
  try {
    for (const name of Object.keys(window.localStorage).sort()) {
      if (!name.startsWith(PREFIX + start)) continue;
      const end = name.lastIndexOf("@");
      const writer = name.slice(end + 1);
      if (writer === thisPage() || held.has(PAGE_LOCK + writer)) continue;
      try {
        left.push({ key: name.slice(PREFIX.length, end), value: JSON.parse(window.localStorage.getItem(name)!), done: () => forget(name) });
      } catch {
        forget(name);
      }
    }
  } catch {
    // No storage: nothing was kept.
  }
  return left;
}

/**
 * One kind of text that waits for the person to send it: `keep` while it is written, and
 * `restore` hands over what a closed Lens had under this name, each window's on its own.
 */
export function unsentShelf<Value>(start: string) {
  let left: LeftUnsent[] | null = null;
  let reading: Promise<void> | null = null;
  const give = (name: string, to: (value: Value) => void) => {
    const mine = left!.filter(({ key }) => key === start + name);
    left = left!.filter((one) => !mine.includes(one));
    for (const { value, done } of mine) {
      to(value as Value);
      done();
    }
  };
  return {
    keep: (name: string, value: Value | null) => keepUnsent(start + name, value),
    /** `to` puts the value where it is kept again. */
    restore(name: string, to: (value: Value) => void): void {
      if (left) return give(name, to);
      reading ??= takeLeftUnsent(start).then((rows) => { left = rows; });
      void reading.then(() => give(name, to));
    },
  };
}
