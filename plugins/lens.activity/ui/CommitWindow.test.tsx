// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommentsPort, CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { createChangesStore, type CommitWindowDetail } from "./changesStore";
import { CommitWindow } from "./CommitWindow";

afterEach(cleanup);

function makeCommitDetail(overrides: Partial<CommitWindowDetail> = {}): CommitWindowDetail {
  return {
    projectId: "proj-1",
    repoId: "repo-1",
    repoLabel: "demo",
    repoPath: "/repo/demo",
    oid: "af5c1e35796c882a3fc196da2778c0075bbc3a9d",
    shortOid: "af5c1e35",
    baseOid: "0".repeat(40),
    subject: "feat: keep filter guard on list",
    title: "Keep filter guard on list",
    body: "",
    committedAt: Date.now() - 3 * 3600_000,
    agents: [{ id: "a_maker", name: "Builder", avatarSeed: "Builder" }],
    makers: ["Builder"],
    tickets: [{ itemId: "item-1", ref: "T-42", title: "Filter guard", status: "in_review" }],
    files: [
      {
        path: "src/filter.ts",
        name: "filter.ts",
        directory: "src",
        oldPath: null,
        additions: 1,
        deletions: 1,
        binary: false,
        isTest: false,
      },
    ],
    diffs: [
      {
        path: "src/filter.ts",
        name: "filter.ts",
        directory: "src",
        isTest: false,
        binary: false,
        movedLines: 0,
        truncated: false,
        hunks: [
          {
            oldStart: 10,
            newStart: 10,
            truncated: false,
            lines: [
              { kind: "context", oldLine: 10, newLine: 10, text: "  const check = true;" },
              {
                kind: "del",
                oldLine: 11,
                newLine: null,
                text: "    return oldValue;",
                changedSpan: [11, 19],
              },
              {
                kind: "add",
                oldLine: null,
                newLine: 11,
                text: "    return nextValue;",
                changedSpan: [11, 20],
              },
            ],
          },
        ],
      },
    ],
    filesCount: 1,
    filesTruncated: false,
    truncated: false,
    additions: 1,
    deletions: 1,
    partOf: {
      changeKey: "repo-1:merge:" + "1".repeat(40),
      repoId: "repo-1",
      oid: "1".repeat(40),
      branch: null,
      merged: true,
      title: "Filter improvements",
      inYourLens: false,
    },
    ...overrides,
  };
}

function makeStore(detail: CommitWindowDetail | Error) {
  return createChangesStore({
    backend: {
      invoke: vi.fn(async (verb: string) => {
        if (verb === "commit_detail") {
          if (detail instanceof Error) throw detail;
          return detail;
        }
        return { ok: true };
      }),
    },
    lanes: { subscribe: vi.fn() },
  } as never);
}

describe("CommitWindow", () => {
  it("renders single-file commit without left nav, shows Part of link, and preserves indent CSS var", async () => {
    const detail = makeCommitDetail();
    const store = makeStore(detail);
    const close = vi.fn();
    const open = vi.fn(() => true);
    const onOpenChange = vi.fn();

    render(
      <CommitWindow
        store={store}
        projectId="proj-1"
        target={{ sha: detail.shortOid }}
        close={close}
        open={open}
        onOpenChange={onOpenChange}
      />,
    );

    await screen.findByRole("heading", { name: "Keep filter guard on list" });
    expect(screen.getByText("Builder")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Changed files" })).toBeNull();

    // Wrapped code line preserves leading indent via --indent-ch
    const addLine = screen.getByText(/nextValue/).closest(".chg-ln-code") as HTMLElement | null;
    expect(addLine?.style.getPropertyValue("--indent-ch")).toBe("4ch");

    // Ticket button opens ticket and closes modal
    fireEvent.click(screen.getByRole("button", { name: /T-42/ }));
    expect(open).toHaveBeenCalledWith("T-42", expect.anything());

    // Part of button shows "Not released yet" and opens the containing change
    const partBtn = screen.getByRole("button", { name: /Part of Filter improvements/ });
    expect(partBtn.textContent).toContain("Not released yet");
    fireEvent.click(partBtn);
    expect(onOpenChange).toHaveBeenCalledWith("proj-1", detail.partOf);
  });

  it("hides maker when unknown, hides Part of when null, and hides lens status when unknown", async () => {
    const detail = makeCommitDetail({
      agents: [],
      makers: [],
      partOf: null,
    });
    const store = makeStore(detail);
    render(
      <CommitWindow
        store={store}
        projectId="proj-1"
        target={{ sha: detail.shortOid }}
        close={vi.fn()}
        onOpenChange={vi.fn()}
      />,
    );
    await screen.findByRole("heading", { name: "Keep filter guard on list" });
    expect(screen.queryByText("Builder")).toBeNull();
    expect(screen.queryByRole("button", { name: /Part of/ })).toBeNull();
    expect(screen.queryByText(/[Rr]eleased/)).toBeNull();
    expect(screen.queryByText(/Not in your Lens/)).toBeNull();
  });

  it("shows left file nav for multi-file commits with tests folded by default and lets user comment with commit revision", async () => {
    const detail = makeCommitDetail({
      filesCount: 2,
      additions: 12,
      deletions: 3,
      files: [
        { path: "src/core.ts", name: "core.ts", directory: "src", oldPath: null, additions: 4, deletions: 3, binary: false, isTest: false },
        { path: "src/core.test.ts", name: "core.test.ts", directory: "src", oldPath: null, additions: 8, deletions: 0, binary: false, isTest: true },
      ],
      diffs: [
        {
          path: "src/core.ts",
          name: "core.ts",
          directory: "src",
          isTest: false,
          binary: false,
          movedLines: 0,
          truncated: true,
          hunks: [
            {
              oldStart: 1,
              newStart: 1,
              truncated: false,
              lines: [{ kind: "add", oldLine: null, newLine: 1, text: "export const ok = true;" }],
            },
          ],
        },
        {
          path: "src/core.test.ts",
          name: "core.test.ts",
          directory: "src",
          isTest: true,
          binary: false,
          movedLines: 0,
          truncated: false,
          hunks: [
            {
              oldStart: 1,
              newStart: 1,
              truncated: false,
              lines: [{ kind: "add", oldLine: null, newLine: 1, text: "expect(ok).toBe(true);" }],
            },
          ],
        },
      ],
    });
    const openWithEntry = vi.fn(async (_subject: CommentSubjectInput, _body: string, _reqId?: string) => ({
      thread: {
        id: "th-1",
        alias: "TH-1",
        state: "open" as const,
        title: null,
        subjectAlias: null,
        projectId: "proj-1",
        entryCount: 1,
        createdAt: Date.now(),
        closedAt: null,
        location: {
          path: "/repo/demo/src/core.ts",
          startLine: 1,
          endLine: 1,
          placedStartLine: 1,
          placedEndLine: 1,
          block: "code",
          anchor: "export const ok = true;",
          revision: { commit: detail.oid },
        },
      },
      entry: {
        id: "e-1",
        alias: "TH-1#1",
        number: 1,
        threadId: "th-1",
        body: "Check null case",
        author: { kind: "user" as const, label: "You" },
        provenance: "local" as const,
        createdAt: Date.now(),
        delivery: [],
      },
    }));
    const port: CommentsPort = {
      subjectKey: (s: CommentSubjectInput) => (s.kind === "file" ? `file:${s.path}` : "other"),
      listThreads: vi.fn(async () => ({ threads: [], olderThreads: null })),
      listProjectSurfaceThreads: vi.fn(async () => []),
      listEntries: vi.fn(async () => ({ entries: [], olderEntries: null })),
      openThread: vi.fn(async (s: CommentSubjectInput) => (await openWithEntry(s, "")).thread),
      openWithEntry: openWithEntry as never,
      appendComment: vi.fn(async () => ({
        id: "e-1",
        alias: "TH-1#1",
        number: 1,
        threadId: "th-1",
        body: "Check null case",
        author: { kind: "user" as const, label: "You" },
        provenance: "local" as const,
        createdAt: Date.now(),
        delivery: [],
      })),
      closeThread: vi.fn(),
      reopenThread: vi.fn(),
      listRecipients: vi.fn(async () => []),
      addRecipient: vi.fn(),
      removeRecipient: vi.fn(),
      subscribe: vi.fn(() => () => {}),
    } as unknown as CommentsPort;

    render(
      <CommitWindow
        store={makeStore(detail)}
        projectId="proj-1"
        target={{ sha: detail.shortOid }}
        close={vi.fn()}
        onOpenChange={vi.fn()}
        commentsPort={port}
        commentDelivery={null}
      />,
    );

    await screen.findByRole("navigation", { name: "Changed files" });
    // Source file open + shows truncated notice; test file folded by default
    expect(screen.getByText("The rest of this file is not shown")).toBeTruthy();
    expect(screen.queryByText(/expect\(ok\)/)).toBeNull();

    // Clicking + on line 1 opens shared Lens CommentThreads and saves with revision.commit = detail.oid
    fireEvent.click(screen.getByRole("button", { name: /Comment on line 1 of core\.ts/ }));
    const commentsAside = await screen.findByRole("complementary", { name: "Comments" });
    const composer = await within(commentsAside).findByRole("textbox");
    fireEvent.change(composer, { target: { value: "Check null case" } });
    fireEvent.click(within(commentsAside).getByRole("button", { name: /^Save/i }));

    await waitFor(() => expect(openWithEntry).toHaveBeenCalledTimes(1));
    expect(openWithEntry.mock.calls[0]![0]).toMatchObject({
      kind: "file",
      projectId: "proj-1",
      path: "/repo/demo/src/core.ts",
      placement: {
        startLine: 1,
        endLine: 1,
        revision: { commit: detail.oid },
      },
    });
    expect(openWithEntry.mock.calls[0]![1]).toBe("Check null case");
  });

  it("opens the commit as a diff that stays, and makes way for it", async () => {
    const detail = makeCommitDetail();
    const close = vi.fn();
    const onOpenDiff = vi.fn();
    render(<CommitWindow store={makeStore(detail)} projectId="proj-1" target={{ sha: detail.shortOid }} close={close} onOpenChange={vi.fn()} onOpenDiff={onOpenDiff} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open diff" }));
    expect(close).toHaveBeenCalledWith({ restoreFocus: false });
    expect(onOpenDiff).toHaveBeenCalledWith(expect.objectContaining({ oid: detail.oid, repoId: detail.repoId }));
  });

  it("supports several commits behind one reference and handles not-found cleanly", async () => {
    const detail = makeCommitDetail();
    const store = makeStore(detail);
    const commits = [
      { oid: detail.oid, prefix: "af5c1e35", subject: "First referenced commit" },
      { oid: "2".repeat(40), prefix: "22222222", subject: "Second referenced commit" },
    ];
    render(
      <CommitWindow
        store={store}
        projectId="proj-1"
        target={{ sha: detail.oid }}
        commits={commits}
        close={vi.fn()}
        onOpenChange={vi.fn()}
      />,
    );
    await screen.findByRole("heading", { name: "2 referenced commits" });
    fireEvent.click(screen.getByRole("button", { name: /First referenced commit/ }));
    await screen.findByRole("heading", { name: "Keep filter guard on list" });
    fireEvent.click(screen.getByRole("button", { name: /All 2 commits/ }));
    await screen.findByRole("heading", { name: "2 referenced commits" });

    cleanup();
    render(
      <CommitWindow
        store={makeStore(new Error("Commit not found"))}
        projectId="proj-1"
        target={{ sha: "deadbeef" }}
        close={vi.fn()}
        onOpenChange={vi.fn()}
      />,
    );
    await screen.findByText(/Commit deadbeef was not found/);
  });
});
