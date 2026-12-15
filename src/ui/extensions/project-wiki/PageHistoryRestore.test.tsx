// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectDoc } from "@/ui/extensions/host";
import { ProjectDocumentView } from "./ProjectDocumentView";
import { createPageDraftStore, PageDraftsProvider, pageDraftKey } from "./pageDrafts";
import { registerPageHistoryDoor, type PageHistoryDoorProps } from "./pageSlots";
import { PageChangedError, type ProjectPageWriter } from "./ProjectPageSource";

vi.mock("@/ui/extensions/host", async importOriginal => ({
  ...await importOriginal<typeof import("@/ui/extensions/host")>(),
  AssistantMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));

const hash = "b".repeat(64);
const doc: ProjectDoc = {
  project_id: "p", kind: "docs", slug: "overview", title: "Overview", path: "/project/docs/overview.md",
  status: "draft", importance: "", updated_at: 1, wikilinks: [], metadata: {},
  content: "# Current\n", body: "# Current\n", sha256: hash,
};
const key = pageDraftKey("p", doc.path);
const historical = "# Before\r\n\r\nThis is older.\r\n";
const saved = { ...doc, content: historical, body: historical, sha256: "c".repeat(64) };
let unregister: () => void;
afterEach(() => { cleanup(); unregister?.(); });

function setup() {
  const store = createPageDraftStore();
  const writer = vi.fn<ProjectPageWriter>().mockResolvedValue(saved);
  const onSaved = vi.fn();
  let latest!: NonNullable<PageHistoryDoorProps["current"]>;
  unregister = registerPageHistoryDoor(({ current }) => {
    latest = current!;
    return null;
  });
  render(<PageDraftsProvider store={store}>
    <ProjectDocumentView projectId="p" doc={doc} error="" lookup={new Map()}
      commentState={{ result: null, loading: false, error: "", submitting: "" }}
      onCreateComment={vi.fn()} onReplyComment={vi.fn()} onResolveComment={vi.fn()}
      onFollowWikiLink={vi.fn()} onOpenTicket={vi.fn()} pageWriter={writer} onDocSaved={onSaved} />
  </PageDraftsProvider>);
  return { store, writer, onSaved, current: () => latest };
}

it("restores historical bytes as a guarded new save and updates the shared revision lineage", async () => {
  const { store, writer, onSaved, current } = setup();
  const before = current();
  expect(before.source).toBe(doc.content);
  await act(async () => { await before.restore!(historical, hash); });
  expect(writer).toHaveBeenCalledWith({
    projectId: "p", kind: "docs", slug: "overview", content: historical, expectedSha256: hash,
  });
  expect(onSaved).toHaveBeenCalledWith(saved);
  expect(current().sha256).toBe(saved.sha256);
  expect(store.get(key)).toBeUndefined();
  expect(store.editor(key)).toBeUndefined();
  expect(store.fence(key)).toBeUndefined();
  await expect(before.restore!(historical, hash)).rejects.toThrow("page changed");
  expect(writer).toHaveBeenCalledTimes(1);
});

it("checks the shared editor and unsaved text again at the click, including an old callback", async () => {
  const { store, writer, current } = setup();
  const original = current();
  const draft = { text: "Keep my changes", base: doc, baseSource: doc.content, landed: false };
  act(() => { store.claimEditor(key, { id: "another", place: "own-tab" }); });
  await expect(original.restore!(historical, hash)).rejects.toThrow("Finish or discard");
  act(() => { store.releaseEditor(key, "another"); store.set(key, draft); });
  await expect(original.restore!(historical, hash)).rejects.toThrow("Finish or discard");
  expect(store.get(key)).toEqual(draft);
  expect(writer).not.toHaveBeenCalled();
});

it("retains the original revision and releases the editor and save fence on a stale-file refusal", async () => {
  const { store, writer, onSaved, current } = setup();
  writer.mockRejectedValueOnce(new PageChangedError());
  await act(async () => {
    const pending = current().restore!(historical, hash);
    expect(store.fence(key)?.replaces).toBe(hash);
    expect(store.claimEditor(key, { id: "another", place: "own-tab" })).toBe(false);
    await expect(pending).rejects.toThrow("changed");
  });
  expect(store.fence(key)).toBeUndefined();
  expect(store.editor(key)).toBeUndefined();
  expect(store.receipts(key)).toEqual([]);
  expect(onSaved).not.toHaveBeenCalled();
});
