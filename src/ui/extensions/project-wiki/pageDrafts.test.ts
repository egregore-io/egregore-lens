// Page drafts and their save fences (iteration 6, Reviewer's hold 3 finding 2).
import { describe, expect, it } from "vitest";
import { createPageDraftStore, pageDraftKey, pageEditRevision } from "./pageDrafts";
import type { ProjectDoc } from "@/ui/extensions/host";

const KEY = pageDraftKey("project-1", "/home/user/project/.internal/docs/page.md");
const BASE = { path: "/home/user/project/.internal/docs/page.md", content: "base" } as ProjectDoc;

describe("page save fences", () => {
  it("one send at a time per page; only the send that took the fence releases it", () => {
    const store = createPageDraftStore();
    const first = store.beginSave(KEY, "A");
    expect(first).not.toBeNull();
    expect(store.beginSave(KEY, "B")).toBeNull();
    store.endSave(KEY, first!.id + 1);
    expect(store.fence(KEY)).toEqual(first);
    store.endSave(KEY, first!.id);
    expect(store.fence(KEY)).toBeUndefined();
    const second = store.beginSave(KEY, "B");
    // A late cleanup of the first send leaves the second send's fence alone.
    store.endSave(KEY, first!.id);
    expect(store.fence(KEY)).toEqual(second);
  });

  it("discarding the draft leaves a send's fence in place", () => {
    const store = createPageDraftStore();
    store.set(KEY, { text: "A", base: BASE, baseSource: "base", landed: false });
    const fence = store.beginSave(KEY, "A");
    store.set(KEY, undefined);
    expect(store.get(KEY)).toBeUndefined();
    expect(store.fence(KEY)).toEqual(fence);
  });
});

describe("one editor per page", () => {
  it("a second view cannot claim Edit; taking it over moves it; only the holder releases it", () => {
    const store = createPageDraftStore();
    const nerve = { id: "a", place: "nerve-center" } as const;
    const tab = { id: "b", place: "own-tab" } as const;
    expect(store.claimEditor(KEY, nerve)).toBe(true);
    expect(store.claimEditor(KEY, tab)).toBe(false);
    expect(store.editor(KEY)).toEqual(nerve);
    store.takeEditor(KEY, tab);
    expect(store.editor(KEY)).toEqual(tab);
    store.releaseEditor(KEY, nerve.id);
    expect(store.editor(KEY)).toEqual(tab);
    store.releaseEditor(KEY, tab.id);
    expect(store.editor(KEY)).toBeUndefined();
  });
});

describe("the edit base by save lineage (hold 6)", () => {
  const doc = (sha: string, updatedAt: number) => ({ ...BASE, sha256: sha, updated_at: updatedAt }) as ProjectDoc;

  it("a read of exactly what a save replaced edits from the save, whatever the file times", () => {
    const saved = doc("sha-A", 100);
    expect(pageEditRevision(doc("sha-0", 100), [{ replaced: "sha-0", doc: saved }])).toBe(saved);
    expect(pageEditRevision(doc("sha-0", 900), [{ replaced: "sha-0", doc: saved }])).toBe(saved);
  });

  it("a read of the save's result stays on it, and a newer outside change stands", () => {
    const receipts = [{ replaced: "sha-0", doc: doc("sha-A", 100) }];
    expect(pageEditRevision(doc("sha-A", 100), receipts).sha256).toBe("sha-A");
    const outside = doc("sha-X", 1);
    expect(pageEditRevision(outside, receipts)).toBe(outside);
  });

  it("follows a chain of saves, and a read with no hash stands", () => {
    const b = doc("sha-B", 1);
    const receipts = [
      { replaced: "sha-0", doc: doc("sha-A", 1) },
      { replaced: "sha-A", doc: b },
    ];
    expect(pageEditRevision(doc("sha-0", 1), receipts)).toBe(b);
    const unhashed = { ...BASE } as ProjectDoc;
    expect(pageEditRevision(unhashed, receipts)).toBe(unhashed);
  });

  it("conflict recovery clears the receipts", () => {
    const store = createPageDraftStore();
    store.recordSave(KEY, { replaced: "sha-0", doc: doc("sha-A", 1) });
    expect(store.receipts(KEY)).toHaveLength(1);
    store.clearReceipts(KEY);
    expect(store.receipts(KEY)).toHaveLength(0);
  });
});

describe("the edit base cannot cycle (hold 7)", () => {
  const doc = (sha: string) => ({ ...BASE, sha256: sha, updated_at: 1 }) as ProjectDoc;
  // Saves A -> B, then B -> A (a restore), then A -> C.
  const restore = [
    { replaced: "sha-A", doc: doc("sha-B") },
    { replaced: "sha-B", doc: doc("sha-A") },
    { replaced: "sha-A", doc: doc("sha-C") },
  ];

  it("from a stale A, A to B, B to A, A to C reaches C", () => {
    expect(pageEditRevision(doc("sha-A"), restore).sha256).toBe("sha-C");
  });

  it("from a stale B, the same chain reaches C", () => {
    expect(pageEditRevision(doc("sha-B"), restore).sha256).toBe("sha-C");
  });

  it("a no-op save A to A, then A to B, reaches B", () => {
    const chain = [
      { replaced: "sha-A", doc: doc("sha-A") },
      { replaced: "sha-A", doc: doc("sha-B") },
    ];
    expect(pageEditRevision(doc("sha-A"), chain).sha256).toBe("sha-B");
  });

  it("a sha the chain never saw is an outside change: the read stands", () => {
    const outside = doc("sha-X");
    expect(pageEditRevision(outside, restore)).toBe(outside);
  });
});

describe("persisted page review drafts", () => {
  function memoryStorage() {
    const backing = new Map<string, string>();
    return {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => { backing.set(key, value); },
      removeItem: (key: string) => { backing.delete(key); },
      backing,
    };
  }

  it("restores staged or failed review notes across store reload without sticking busy", () => {
    const storage = memoryStorage();
    const first = createPageDraftStore({ storage });
    const note = {
      body: "Do not lose this inline review note",
      source: "# Page\n\nBody",
      placement: { startLine: 3, endLine: 3, block: "paragraph" as const, anchor: "Body" },
      recipient: "local",
      recipients: [],
      error: "Lens is busy right now. Please try again in a moment.",
    };
    first.setReview(KEY, { notes: [note], busy: true });

    const reloaded = createPageDraftStore({ storage });
    expect(reloaded.review(KEY)).toEqual({ notes: [note], busy: false });

    reloaded.setReview(KEY, { notes: [], busy: false });
    expect(storage.backing.size).toBe(0);
    expect(createPageDraftStore({ storage }).review(KEY)).toBeUndefined();
  });

  it("persists review drafts separately per page across concurrent stores for save and removal", () => {
    const storage = memoryStorage();
    const keyA = pageDraftKey("proj-1", "docs/page-a.md");
    const keyB = pageDraftKey("proj-1", "docs/page-b.md");
    const noteA = {
      body: "Note on page A",
      source: "# Page A\n\nAlpha",
      placement: { startLine: 3, endLine: 3, block: "paragraph" as const, anchor: "Alpha" },
      recipient: "local",
      recipients: [],
      error: "Busy",
    };
    const noteB = {
      body: "Note on page B",
      source: "# Page B\n\nBeta",
      placement: { startLine: 3, endLine: 3, block: "paragraph" as const, anchor: "Beta" },
      recipient: "local",
      recipients: [],
      error: "Busy",
    };

    // Both windows create their stores before either saves.
    const storeA = createPageDraftStore({ storage });
    const storeB = createPageDraftStore({ storage });

    storeA.setReview(keyA, { notes: [noteA], busy: false });
    storeB.setReview(keyB, { notes: [noteB], busy: false });

    // Reloading sees both pages intact (storeB never clobbered storeA's save).
    const reloadedAfterSave = createPageDraftStore({ storage });
    expect(reloadedAfterSave.review(keyA)).toEqual({ notes: [noteA], busy: false });
    expect(reloadedAfterSave.review(keyB)).toEqual({ notes: [noteB], busy: false });

    // Removing page A from storeA leaves page B intact in both storeB and a fresh store.
    storeA.setReview(keyA, { notes: [], busy: false });
    expect(storeB.review(keyA)).toBeUndefined();
    expect(storeB.review(keyB)).toEqual({ notes: [noteB], busy: false });

    const reloadedAfterRemove = createPageDraftStore({ storage });
    expect(reloadedAfterRemove.review(keyA)).toBeUndefined();
    expect(reloadedAfterRemove.review(keyB)).toEqual({ notes: [noteB], busy: false });
  });

  it("retains in-memory edits and removals when storage setItem or removeItem fails", () => {
    const backing = new Map<string, string>();
    let failSet = false;
    let failRemove = false;
    const flakyStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (failSet) throw new DOMException("Quota exceeded", "QuotaExceededError");
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        if (failRemove) throw new Error("Storage unavailable");
        backing.delete(key);
      },
    };
    const firstNote = {
      body: "first",
      source: "# Page\n\nBody",
      placement: { startLine: 3, endLine: 3, block: "paragraph" as const, anchor: "Body" },
      recipient: "local",
      recipients: [],
    };
    const editedNote = { ...firstNote, body: "edited" };

    const store = createPageDraftStore({ storage: flakyStorage });
    store.setReview(KEY, { notes: [firstNote], busy: false });
    expect(store.review(KEY)).toEqual({ notes: [firstNote], busy: false });

    // Overwrite failure: must keep the newer in-memory edit instead of reverting to stale storage.
    failSet = true;
    store.setReview(KEY, { notes: [editedNote], busy: false });
    expect(store.review(KEY)).toEqual({ notes: [editedNote], busy: false });

    // Removal failure: must keep the removal in memory instead of resurrecting stale storage.
    failSet = false;
    failRemove = true;
    store.setReview(KEY, { notes: [], busy: false });
    expect(store.review(KEY)).toBeUndefined();

    // Even when a fresh store had never read the page before a failed write, in-memory state holds.
    const freshStore = createPageDraftStore({ storage: flakyStorage });
    failSet = true;
    freshStore.setReview(KEY, { notes: [editedNote], busy: false });
    expect(freshStore.review(KEY)).toEqual({ notes: [editedNote], busy: false });
  });
});
