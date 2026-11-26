// @vitest-environment jsdom
// The change log of a commented file: each observed change with its counts,
// its short diff and the comments it moved; a moved comment opens its thread.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommentFileChangeView, CommentsChange, CommentsPort } from "@/ports/comments/CommentsPort";
import type { FileCommentMark } from "./useFileComments";
import { FileChangeLog } from "./FileChangeLog";

const PATH = "/repo/docs/plan.md";

const CHANGE = {
  id: "c2",
  alias: "FC-2",
  path: PATH,
  changedAt: Date.now() - 5 * 60_000,
  author: null,
  added: 2,
  removed: 1,
  diff: "@@ -3 +3,2 @@\n-Old sentence.\n+New sentence.\n+Another one.",
  moved: [
    { threadId: "t1", threadAlias: "TH-1", state: "placed", fromLines: [5, 7], toLines: [6, 8] },
    { threadId: "t2", threadAlias: "TH-2", state: "drifted", fromLines: [3, 3], toLines: [3, 3] },
  ],
} as CommentFileChangeView;

function fakePort(changes: CommentFileChangeView[]) {
  let listener: ((change: CommentsChange) => void) | null = null;
  const listFileChanges = vi.fn(async () => ({ path: PATH, changes, olderChanges: null }));
  const port = {
    listFileChanges,
    subscribe: (next: (change: CommentsChange) => void) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
  } as unknown as CommentsPort;
  return { port, listFileChanges, emit: (change: CommentsChange) => listener?.(change) };
}

afterEach(cleanup);

describe("file change log", () => {
  it("shows when, how much and the diff of each change, and opens moved comments", async () => {
    const { port } = fakePort([CHANGE]);
    const onOpenThread = vi.fn();
    render(<FileChangeLog path={PATH} port={port} focusAlias="FC-2" onClose={() => undefined} onOpenThread={onOpenThread} />);
    const entry = await screen.findByRole("listitem", { name: "FC-2: 2 lines added, 1 removed" });
    expect(entry.getAttribute("data-focused")).toBe("true");
    expect(within(entry).getByText("5m ago")).toBeTruthy();
    expect(within(entry).getByText("+2")).toBeTruthy();
    expect(within(entry).getByText("−1")).toBeTruthy();
    const diff = entry.querySelector("pre")!;
    expect([...diff.querySelectorAll("span")].map((line) => line.getAttribute("data-tone"))).toEqual([
      "hunk", "removed", "added", "added",
    ]);
    fireEvent.click(within(entry).getByRole("button", { name: "Open TH-2, drifted L3 → L3" }));
    expect(onOpenThread).toHaveBeenCalledWith("TH-2");
    expect(within(entry).getByRole("button", { name: "Open TH-1, moved L5–7 → L6–8" })).toBeTruthy();
  });

  it("opens the original list item from its recorded change without a second link or a destination", async () => {
    const { port } = fakePort([CHANGE]);
    const onOpenThread = vi.fn();
    const mark: FileCommentMark = {
      latest: null,
      thread: {
        id: "t2", alias: "TH-2", state: "open", title: null, subjectAlias: null, entryCount: 1, createdAt: 1, closedAt: null,
        location: {
          path: PATH, block: "list_item", anchor: "- Original", startLine: 3, endLine: 3,
          placedStartLine: 1, placedEndLine: 2, state: "drifted", changeAlias: "FC-2",
        },
      },
    };
    render(<FileChangeLog path={PATH} port={port} marks={[mark]} onClose={() => undefined} onOpenThread={onOpenThread} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open TH-2, drifted from L1–2" }));
    expect(onOpenThread).toHaveBeenCalledWith("TH-2");
    expect(screen.getAllByRole("button", { name: /Open TH-2/ })).toHaveLength(1);
  });

  it("reads again when the file changes, and says when nothing changed yet", async () => {
    const { port, listFileChanges, emit } = fakePort([]);
    render(<FileChangeLog path={PATH} port={port} onClose={() => undefined} onOpenThread={() => undefined} />);
    expect(await screen.findByText("No changes yet.")).toBeTruthy();
    emit({ threadId: null, subjectKind: "file", subjectKey: PATH, change: "file_changed" });
    expect(listFileChanges).toHaveBeenCalledTimes(2);
  });
});
