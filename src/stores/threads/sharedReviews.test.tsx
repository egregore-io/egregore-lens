// @vitest-environment jsdom
// The review screen over the shared store: what is written stays in the field
// until the store has it, and is there again after a new start.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import type { FileReviewRuntime } from "@/runtime/types/reviews";
import type { ReviewCanvasRenderProps } from "@/ui/features/explorer/review/reviewTypes";
import { FileReviewHost } from "@/ui/features/explorer/review/FileReviewHost";
import { addChange, emptyDraft, textChange, type ElementInfo } from "@/ui/features/mockups/elementEdit/elementEditModel";
import { saveEditVersion } from "@/ui/features/mockups/elementEdit/elementEditSave";
import { reviewStore } from "@/reviews/__tests__/reviewStore";
import { refusal } from "./__tests__/guardedStore";
import { sharedReviews } from "./sharedReviews";

const screenOf = vi.hoisted(() => ({ runtime: { comments: {} as { review?: unknown } }, port: { subscribe: () => () => {} } }));
vi.mock("@/runtime", async (load) => ({ ...await load<object>(), useLensRuntimeOptional: () => screenOf.runtime }));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => screenOf.port }));
vi.mock("@/stores/extensions/commentDelivery", () => ({ useProjectCommentDelivery: () => ({ targets: [], loading: false, unavailableReason: null }) }));
vi.mock("@/ui/features/explorer/useFileReaderComments", () => ({ useActiveProjectId: () => "p", fileCommentProjectId: () => "p" }));
vi.mock("@/ui/features/explorer/review/ReviewPages", () => ({
  ReviewPages: (p: ReviewCanvasRenderProps) => (
    <div>
      <button onClick={() => p.onAnchor({ page: 1, x: 0.2, y: 0.3, width: 0.1, height: 0.2 })}>Pick area</button>
      {p.notes.map((note) => <i key={note.id} data-review-pin={note.id}>{note.number}</i>)}
      {p.card}
    </div>
  ),
}));
afterEach(cleanup);

function show(review: FileReviewRuntime, path: string) {
  screenOf.runtime.comments.review = review;
  render(<FileReviewHost path={path} kind="html" projectRoot={null} />);
}
const pins = () => [...document.querySelectorAll("[data-review-pin]")].map((pin) => pin.textContent);

it("keeps the words of a refused note in the field, and has the note after a new start", async () => {
  const world = reviewStore();
  const file = world.file("harbour.html", "<h1>The night watch</h1>");
  const desk = world.client();
  show(sharedReviews(() => desk), file);
  fireEvent.click(await screen.findByRole("button", { name: "Pick area" }));
  const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: /what should change/i });
  fireEvent.change(field, { target: { value: "Make the button wider" } });
  world.nexus.next("batch", { before: () => { throw refusal("rate_limited", "Too many writes"); } });
  const save = screen.getByRole("button", { name: /^save/i });
  fireEvent.click(save);
  expect(await screen.findByText(/Too many writes|Could not save/)).toBeTruthy();
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: /what should change/i }).value).toBe("Make the button wider");
  expect(world.nexus.rows("comment_entries")).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: /^save/i }));
  await waitFor(() => expect(pins()).toEqual(["1"]));
  cleanup();
  world.nexus.restart();
  const next = world.client("next start");
  show(sharedReviews(() => next), file);
  await waitFor(() => expect(pins()).toEqual(["1"]));
  expect(world.nexus.rows("comment_entries")).toEqual([expect.objectContaining({ body: "Make the button wider" })]);
});

it("offers to replace a copy from before, and leaves it alone until then", async () => {
  const world = reviewStore();
  const file = world.file("harbour.html", "<h1>The night watch</h1>");
  const before = JSON.stringify({ schema: "lens.file-review.v1", versions: [], marks: [] });
  world.file("harbour.html.review.json", before);
  const desk = world.client();
  const review = sharedReviews(() => desk);
  await review.note({ path: file, version: 1, page: 1, rect: [0, 0, 1, 1], body: "Wider" });
  show(review, file);
  const replace = await screen.findByRole("button", { name: "Replace it" });
  expect(replace.closest("[role=status]")!.textContent).toContain("is from before and was left as it is. Your notes work as usual.");
  expect(readFileSync(file + ".review.json", "utf8")).toBe(before);
  fireEvent.click(replace);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Replace it" })).toBeNull());
  expect(readFileSync(file + ".review.json", "utf8")).toContain("Wider");
});

it("offers only what the shared store has", async () => {
  const world = reviewStore();
  const desk = world.client();
  const review = sharedReviews(() => desk);
  const file = world.file("harbour.html", "<h1>The night watch</h1>");
  const opened = await review.open(file);
  expect(await review.content(file, 1)).toEqual({
    data_url: "data:text/html;base64," + btoa("<h1>The night watch</h1>"),
    source_hash: opened.versions[0].source_hash,
  });
  const saved = await review.recordSave({ path: file, kind: "auto_before_send" });
  expect(saved.versions).toHaveLength(2);
  expect(await review.restoreVersion(file, 1)).toEqual({ path: file, version: 1, hash: saved.versions[0].source_hash, size_bytes: 24,
    blob_path: null, data_url: "data:text/html;base64," + btoa("<h1>The night watch</h1>") });
  await expect(review.run(file)).rejects.toThrow("not available in the shared reviews yet");
});

it("lets mock-up element edits save a new version from shared review content", async () => {
  const world = reviewStore();
  const desk = world.client();
  const review = sharedReviews(() => desk);
  const original = "<!doctype html><html><body><h1>Harbour</h1></body></html>";
  const file = world.file("harbour.html", original);
  const opened = await review.open(file);
  const version = opened.versions[0]!;
  const element: ElementInfo = {
    selector: "body > h1", key: "element:1", tag: "h1", name: "Harbour", quote: "Harbour",
    size: [100, 20], rect: [0, 0, 0.2, 0.1], crumbs: [], parent: null, firstChild: null,
    text: "Harbour", icons: 0, children: [], childCount: 0, fontSize: 20,
    width: { mode: "auto", px: 100 }, height: { mode: "auto", px: 20 },
    // lens-style-allow: mock-up element colour (test data)
    color: { value: "#ffffff", token: null }, fill: { value: "transparent", token: null },
    padding: [0, 0, 0, 0], margin: [0, 0, 0, 0], gap: null, group: false, index: 0, siblings: 1,
    parentName: "Body", palette: { fills: [], texts: [], sizes: [] },
  };
  const draft = addChange(emptyDraft, textChange(element, "New harbour", { viewport: "desktop 1360" }));
  const writes: string[] = [];
  const saved = await saveEditVersion({
    workspace: {
      readFile: async (path) => ({
        path, contents: original, truncated: false, binary: false,
        content_hash: `sha256:${version.source_hash}`,
      }),
      readTree: async () => ({ root: { children: [{ name: "harbour.html" }] } }),
      saveBinaryFileCopy: async (input) => {
        writes.push(input.copyPath ?? "");
        return { path: input.copyPath ?? "", status: "saved", message: null };
      },
    },
    content: review.content,
    sourcePath: file,
    shown: { version: version.number, sourceHash: version.source_hash },
    draft,
    savedBy: "Operator",
    owner: null,
  });
  expect(saved.count).toBe(1);
  expect(saved.changedSince).toBe(false);
  expect(writes).toEqual([
    file.replace(/harbour\.html$/, "harbour-edit-1.html"),
    file.replace(/harbour\.html$/, "harbour-edit-1.html.edits.json"),
  ]);
});
