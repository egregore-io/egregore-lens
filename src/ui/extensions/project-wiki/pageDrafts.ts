// Unsaved page text and its save, owned above the page view (iteration 6, C-048).
//
// One draft per page (project + file path). Page hosts (the Nerve Center tab, the
// projects dashboard, a document tab) share one app-wide store, so no way out of a
// page drops it: Read, a breadcrumb, another dashboard tab, Back, or a sibling tab in
// the same leaf (which unmounts the host) all keep it. Only Save or Discard changes
// drops it. A save's
// completion settles here too, against the text that was sent, so a late save never
// erases newer text typed after it.
import { createContext, createElement, useContext, useState, useSyncExternalStore, type ReactNode } from "react";
import type { NoteReview } from "./pageComments/PageNoteReview";
import type { ProjectDoc } from "@/ui/extensions/host";

export type PageDraft = Readonly<{
  /** The editor's text now. */
  text: string;
  /** The revision the text was typed on: a save sends its hash (C-048). */
  base: ProjectDoc;
  /** That revision's source. */
  baseSource: string;
  /** An earlier save landed while newer text was kept on top of it. */
  landed: boolean;
}>;

/**
 * A page's save in flight. It is kept apart from the draft: Discard drops the text,
 * never the fence, so no second write goes out before this one settles, and only the
 * send that took the fence (by its id) releases it.
 */
export type PageSaveFence = Readonly<{
  id: number;
  sent: string;
  /** The sha256 of the revision this save replaces (its expected_sha256), when known. */
  replaces: string | null;
}>;

/**
 * A save confirmed in one copy of a page, by lineage: the revision it replaced and
 * the revision it wrote. A copy whose read is exactly what the save replaced edits
 * from `doc`; any other read (the written revision, or a newer change from outside)
 * stands. File times never decide it.
 */
export type PageSaveReceipt = Readonly<{ replaced: string; doc: ProjectDoc }>;

/**
 * The one editor a page has at a time (a page open in the Nerve Center and in its
 * own tab has two views). `place` says where it is, so the other copy can offer a
 * way there.
 */
export type PageEditorClaim = Readonly<{ id: string; place: "nerve-center" | "own-tab" }>;

export type PageDraftStore = Readonly<{
  get(key: string): PageDraft | undefined;
  review(key: string): NoteReview | undefined;
  setReview(key: string, next: NoteReview): void;
  set(key: string, next: PageDraft | undefined): void;
  /** The page's save in flight, if any. */
  fence(key: string): PageSaveFence | undefined;
  /** Takes the page's fence for a send; null while another send holds it. */
  beginSave(key: string, sent: string, replaces?: string | null): PageSaveFence | null;
  /** Releases the fence if (and only if) `id` still holds it. */
  endSave(key: string, id: number): void;
  /** The page's editor, if one is open. */
  editor(key: string): PageEditorClaim | undefined;
  /** Opens Edit for `claim` unless another view already edits the page. */
  claimEditor(key: string, claim: PageEditorClaim): boolean;
  /** Moves Edit to `claim`; the other view goes back to Read (the text stays). */
  takeEditor(key: string, claim: PageEditorClaim): void;
  /** Closes Edit if (and only if) view `id` holds it. */
  releaseEditor(key: string, id: string): void;
  /**
   * The page's confirmed saves (PageSaveReceipt), oldest first. Every copy of the page
   * sees them, so Edit opened in a copy that read a replaced revision starts from the
   * save that followed it (and the saves after that).
   */
  receipts(key: string): readonly PageSaveReceipt[];
  /** Adds a confirmed save. */
  recordSave(key: string, receipt: PageSaveReceipt): void;
  /** Conflict recovery or an unknown lineage: a fresh read is the only authority. */
  clearReceipts(key: string): void;
  subscribe(listener: () => void): () => void;
}>;

const NO_RECEIPTS: readonly PageSaveReceipt[] = [];
const RECEIPTS_KEPT = 8;
const REVIEW_DRAFTS_STORAGE_KEY = "lens:page-review-drafts";

export type ReviewDraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type PageDraftStoreOptions = Readonly<{
  storage?: ReviewDraftStorage | null;
  storageKey?: string;
}>;

function safeBrowserStorage(): ReviewDraftStorage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Storage unavailable in restricted environments.
  }
  return null;
}

function isPersistedReviewNote(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const note = value as Record<string, unknown>;
  return (
    typeof note.body === "string" &&
    typeof note.source === "string" &&
    typeof note.recipient === "string" &&
    Array.isArray(note.recipients) &&
    Boolean(note.placement && typeof note.placement === "object")
  );
}

function reviewStorageKey(storagePrefix: string, pageKey: string): string {
  return `${storagePrefix}:${encodeURIComponent(pageKey)}`;
}

function parsePersistedReview(raw: string | null): NoteReview | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const notes = (parsed as { notes?: unknown }).notes;
    if (!Array.isArray(notes)) return undefined;
    const valid = notes.filter(isPersistedReviewNote) as NoteReview["notes"];
    return valid.length > 0 ? { notes: valid, busy: false } : undefined;
  } catch {
    return undefined;
  }
}

type ReadRawResult = { ok: true; raw: string | null } | { ok: false };
type PersistResult = { ok: true; raw: string | null } | { ok: false };

function readRawPersistedReview(
  storage: ReviewDraftStorage | null | undefined,
  storagePrefix: string,
  pageKey: string,
): ReadRawResult {
  if (!storage) return { ok: true, raw: null };
  try {
    return { ok: true, raw: storage.getItem(reviewStorageKey(storagePrefix, pageKey)) };
  } catch {
    return { ok: false };
  }
}

function persistPageReview(
  storage: ReviewDraftStorage | null | undefined,
  storagePrefix: string,
  pageKey: string,
  next: NoteReview,
): PersistResult {
  if (!storage) return { ok: true, raw: null };
  const itemKey = reviewStorageKey(storagePrefix, pageKey);
  try {
    if (next.notes.length === 0) {
      storage.removeItem(itemKey);
      return { ok: true, raw: null };
    }
    const serialized = JSON.stringify({ notes: next.notes });
    storage.setItem(itemKey, serialized);
    return { ok: true, raw: serialized };
  } catch {
    // Best-effort persistence: never block editing or revert in-memory edits on storage I/O errors.
    return { ok: false };
  }
}

export function createPageDraftStore(options?: PageDraftStoreOptions): PageDraftStore {
  const storage = options?.storage ?? null;
  const storageKey = options?.storageKey ?? REVIEW_DRAFTS_STORAGE_KEY;
  const drafts = new Map<string, PageDraft>();
  const reviews = new Map<string, NoteReview>();
  const persistedRawByPage = new Map<string, string | null>();
  const fences = new Map<string, PageSaveFence>();
  const editors = new Map<string, PageEditorClaim>();
  const receipts = new Map<string, readonly PageSaveReceipt[]>();
  const listeners = new Set<() => void>();
  let nextSave = 0;
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    get: (key) => drafts.get(key),
    review: (key) => {
      if (!storage) return reviews.get(key);
      const read = readRawPersistedReview(storage, storageKey, key);
      if (!read.ok) return reviews.get(key);
      if (persistedRawByPage.has(key) && persistedRawByPage.get(key) === read.raw) {
        return reviews.get(key);
      }
      persistedRawByPage.set(key, read.raw);
      const loaded = parsePersistedReview(read.raw);
      if (loaded) reviews.set(key, loaded);
      else reviews.delete(key);
      return loaded;
    },
    setReview: (key, next) => {
      if (next.notes.length || next.busy) reviews.set(key, next);
      else reviews.delete(key);
      if (storage) {
        const result = persistPageReview(storage, storageKey, key, next);
        if (result.ok) {
          persistedRawByPage.set(key, result.raw);
        } else {
          const current = readRawPersistedReview(storage, storageKey, key);
          if (current.ok) persistedRawByPage.set(key, current.raw);
        }
      }
      notify();
    },
    set: (key, next) => {
      if (drafts.get(key) === next) return;
      if (next) drafts.set(key, next);
      else drafts.delete(key);
      notify();
    },
    fence: (key) => fences.get(key),
    beginSave: (key, sent, replaces = null) => {
      if (fences.has(key)) return null;
      nextSave += 1;
      const fence = { id: nextSave, sent, replaces };
      fences.set(key, fence);
      notify();
      return fence;
    },
    endSave: (key, id) => {
      if (fences.get(key)?.id !== id) return;
      fences.delete(key);
      notify();
    },
    editor: (key) => editors.get(key),
    claimEditor: (key, claim) => {
      const held = editors.get(key);
      if (held && held.id !== claim.id) return false;
      if (!held) {
        editors.set(key, claim);
        notify();
      }
      return true;
    },
    takeEditor: (key, claim) => {
      if (editors.get(key)?.id === claim.id) return;
      editors.set(key, claim);
      notify();
    },
    releaseEditor: (key, id) => {
      if (editors.get(key)?.id !== id) return;
      editors.delete(key);
      notify();
    },
    receipts: (key) => receipts.get(key) ?? NO_RECEIPTS,
    recordSave: (key, receipt) => {
      // A short chain is enough: copies left further behind read the page again.
      receipts.set(key, [...(receipts.get(key) ?? NO_RECEIPTS), receipt].slice(-RECEIPTS_KEPT));
      notify();
    },
    clearReceipts: (key) => {
      if (!receipts.has(key)) return;
      receipts.delete(key);
      notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The draft of one page: the project and the page file. */
export function pageDraftKey(projectId: string, path: string): string {
  return `${projectId}\u0000${path}`;
}

const PageDraftsContext = createContext<PageDraftStore | null>(null);

/**
 * The app's page drafts: one store above every page host, outliving any host's
 * mount (a sibling tab in the same leaf unmounts the host). Keyed per page.
 */
export const APP_PAGE_DRAFTS: PageDraftStore = createPageDraftStore({
  storage: safeBrowserStorage(),
});

/**
 * Gives page hosts their drafts: the given store (tests), else an outer
 * provider's, else the app's.
 */
export function PageDraftsProvider({ store, children }: { store?: PageDraftStore; children: ReactNode }) {
  const outer = useContext(PageDraftsContext);
  if (!store && outer) return children;
  return createElement(PageDraftsContext.Provider, { value: store ?? APP_PAGE_DRAFTS }, children);
}

/** The nearest page draft store; a page with no host around it keeps its own. */
export function usePageDraftStore(): PageDraftStore {
  const provided = useContext(PageDraftsContext);
  const [own] = useState(createPageDraftStore);
  return provided ?? own;
}

/** One page's draft, re-rendering when it changes. */
export function usePageDraft(store: PageDraftStore, key: string): PageDraft | undefined {
  return useSyncExternalStore(store.subscribe, () => store.get(key), () => store.get(key));
}

/** One page's editor, re-rendering when it changes. */
export function usePageEditor(store: PageDraftStore, key: string): PageEditorClaim | undefined {
  return useSyncExternalStore(store.subscribe, () => store.editor(key), () => store.editor(key));
}

/** The page's confirmed saves, re-rendering when they change. */
export function usePageSaveReceipts(store: PageDraftStore, key: string): readonly PageSaveReceipt[] {
  return useSyncExternalStore(store.subscribe, () => store.receipts(key), () => store.receipts(key));
}

/**
 * The revision a copy edits from. The receipts are this page's confirmed saves in
 * order, each made from the head of its time, so the last one's result is the head.
 * A read whose sha256 appears anywhere in that chain (as a revision a save replaced
 * or wrote) is on the known lineage: it edits from the head. A read of anything else
 * is an outside change and stands, as does a read with no hash. No walk, so a
 * restore (A to B to A) or a no-op save (A to A) cannot loop. File times never decide it.
 */
export function pageEditRevision(read: ProjectDoc, receipts: readonly PageSaveReceipt[]): ProjectDoc {
  const head = receipts[receipts.length - 1];
  const sha = read.sha256;
  if (!head || !sha) return read;
  const onLineage = receipts.some((receipt) => receipt.replaced === sha || receipt.doc.sha256 === sha);
  return onLineage ? head.doc : read;
}

/** One page's save in flight, re-rendering when it changes. */
export function usePageSaveFence(store: PageDraftStore, key: string): PageSaveFence | undefined {
  return useSyncExternalStore(store.subscribe, () => store.fence(key), () => store.fence(key));
}
