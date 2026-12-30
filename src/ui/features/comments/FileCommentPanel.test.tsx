// @vitest-environment jsdom
// The panel beside the file: one section's threads through the shared
// CommentThreads (real port, real runtime bindings; only the backend behind
// `window.lensElectron` is fake), and a new comment placed on that block.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import * as domain from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { FileCommentPanel } from "./FileCommentPanel";
import { registerCommentVoice } from "./commentVoice";
import type { FileCommentFocus } from "./fileComments";
import { CODE_LINE_REFUSALS } from "./codeLineComments";

const backend = createFakeActionItemsBackend();
const PATH = "/repo/docs/plan.md";
const BLOCKS = [
  { start: 1, end: 1, kind: "heading" as const },
  { start: 3, end: 3, kind: "paragraph" as const },
  { start: 5, end: 7, kind: "table" as const },
];

async function fileThread(startLine: number, endLine: number, body: string) {
  const thread = await domain.openCommentThread({
    kind: "file", v: 1, path: PATH, startLine, endLine, block: "paragraph", anchor: `line ${startLine}`,
  });
  await domain.appendComment(thread.id, { kind: "note", body });
  return thread;
}

function focusOn(block: (typeof BLOCKS)[number]): Extract<FileCommentFocus, { kind: "place" }> {
  return {
    kind: "place", path: PATH, block, blocks: BLOCKS,
    placement: { startLine: block.start, endLine: block.end, block: block.kind, anchor: "| A | B |" },
  };
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("file comment panel", () => {
  it("dictates into a phone selection without saving, and refuses stale results after IME input", async () => {
    document.documentElement.setAttribute("data-lens-mobile", "");
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    let insert: ((text: string) => boolean) | undefined;
    const dispose = registerCommentVoice(({ capture }) =>
      <button type="button" onClick={() => { insert = capture()?.replace; }}>Dictate</button>);
    try {
      const port = createRuntimeCommentsPort(domainCommentsRuntime());
      render(<FileCommentPanel focus={focusOn(BLOCKS[2])} marks={[]} port={port} onClose={() => {}} onFocus={() => {}} />);
      const field = await screen.findByPlaceholderText("Write a comment") as HTMLTextAreaElement;
      fireEvent.input(field, { target: { value: "check old totals" } });
      field.setSelectionRange(6, 9);
      fireEvent.click(await screen.findByText("Dictate"));
      act(() => { expect(insert?.("new")).toBe(true); });
      expect(field.value).toBe("check new totals");
      fireEvent.click(screen.getByText("Dictate"));
      fireEvent.compositionStart(field);
      fireEvent.input(field, { target: { value: "typed" }, isComposing: true });
      fireEvent.compositionEnd(field);
      expect(field.value).toBe("typed");
      fireEvent.input(field, { target: { value: "check new totals" } });
      expect(insert?.("stale")).toBe(false);
      expect((await port.listThreads({kind:"file",path:PATH})).threads).toHaveLength(0);
    } finally {
      cleanup();
      dispose();
      vi.unstubAllGlobals();
      document.documentElement.removeAttribute("data-lens-mobile");
    }
  });
  it("lists file notes and navigates by exact alias", async () => {
    const thread = await fileThread(3, 3, "Check the paragraph");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const { threads } = await port.listThreads({ kind: "file", path: PATH });
    const onFocus = vi.fn();
    render(<FileCommentPanel focus={focusOn(BLOCKS[2])} marks={threads.map(({thread,entries}) =>
      ({thread, latest: entries.at(-1) ?? null}))} port={port} onClose={() => {}} onFocus={onFocus} />);
    fireEvent.click(screen.getByText("Check the paragraph"));
    const alias = threads.find(row => row.thread.id === thread.id)!.thread.alias;
    expect(onFocus).toHaveBeenCalledWith({ kind: "thread", path: PATH, threadAlias: alias });
  });
  it("keeps the anchored draft and its context through float and dock", async () => {
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    render(<FileCommentPanel focus={focusOn(BLOCKS[2])} marks={[]} port={port} onClose={() => {}} onFocus={() => {}} />);
    const field = await screen.findByPlaceholderText("Write a comment");
    fireEvent.change(field, { target: { value: "Check totals" } });
    expect(screen.getByText("| A | B |")).toBeTruthy();
    expect(screen.getByText(/No owner/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Float notes" }));
    expect(field.closest("[data-file-notes=float]")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dock notes" }));
    expect(screen.getByDisplayValue("Check totals")).toBe(field);
    expect(field.closest("[data-file-notes=dock]")).toBeTruthy();
  });
  it("opens only the detached discussion with its original excerpt, range and recorded change", async () => {
    const anchor = "- Original item\n  saved detail";
    const thread = await domain.openCommentThread({
      kind: "file", v: 1, path: PATH, block: "list_item", startLine: 3, endLine: 4, anchor,
    });
    await domain.appendComment(thread.id, { kind: "note", body: "Discuss the original item" });
    await fileThread(3, 4, "A different discussion here today");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const listed = await port.listThreads({ kind: "file", path: PATH });
    const item = listed.threads.find(row => row.thread.id === thread.id)!.thread;
    const marks = [{ thread: { ...item, location: { ...item.location!, state: "drifted" as const, changeAlias: "FC-1" } }, latest: null }];
    const focus: Extract<FileCommentFocus, { kind: "place" }> = {
      kind: "place", path: PATH, blocks: [], block: { start: 3, end: 4, kind: "list_item" },
      placement: { block: "list_item", startLine: 3, endLine: 4, anchor },
      originalOnly: true, threadAlias: item.alias, threadAliases: [item.alias], intent: "open",
    };
    const onFocus = vi.fn();
    render(<FileCommentPanel focus={focus} marks={marks} port={port} contents="Changed" onClose={() => undefined} onFocus={onFocus} />);
    expect(screen.getByText("Originally L3–4")).toBeTruthy();
    expect(screen.getByText("Outdated")).toBeTruthy();
    expect(screen.getByRole("blockquote").textContent).toBe(anchor);
    expect((await screen.findByRole("article")).textContent).toContain("Discuss the original item");
    expect(screen.queryByText("A different discussion here today")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show change FC-1" }));
    expect(onFocus).toHaveBeenCalledWith({ kind: "changes", path: PATH, changeAlias: "FC-1" });
  });

  it("shows a drifted thread as Outdated with its original anchor and quote until closed", async () => {
    const anchor = "- Old task line that was deleted";
    const quote = "Old task line";
    const thread = await domain.openCommentThread({
      kind: "file", v: 1, path: PATH, block: "list_item", startLine: 3, endLine: 3, anchor, quote,
    });
    await domain.appendComment(thread.id, { kind: "note", body: "Please keep this note visible" });
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const listed = await port.listThreads({ kind: "file", path: PATH });
    const item = listed.threads.find(row => row.thread.id === thread.id)!.thread;
    const marks = [{ thread: { ...item, location: { ...item.location!, state: "drifted" as const, changeAlias: "FC-2" } }, latest: null }];
    const focus = { ...focusOn(BLOCKS[1]), threadAlias: item.alias };
    render(<FileCommentPanel focus={focus} marks={marks} port={port} contents="Completely different text" onClose={() => undefined} onFocus={() => undefined} />);
    expect(screen.getByText("Outdated")).toBeTruthy();
    expect(screen.getByRole("blockquote").textContent).toBe(anchor);
    expect(screen.getByText(quote)).toBeTruthy();
    expect((await screen.findByRole("article")).textContent).toContain("Please keep this note visible");
  });

  it("review: the header range and the whole table have independent drafts", async () => {
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const base = focusOn({start:3,end:7,kind:"table"});
    const panel=(end:number)=><FileCommentPanel focus={{...base,placement:{...base.placement,endLine:end,anchor:"table through "+end}}}
      marks={[]} port={port} onClose={()=>{}} onFocus={()=>{}}/>;
    const pane=render(panel(5));
    const composer=()=>screen.findByRole("textbox",{name:"Start a comment thread"}) as Promise<HTMLTextAreaElement>;
    fireEvent.change(await composer(),{target:{value:"For 3–5 only"}});
    pane.rerender(panel(7));
    expect((await composer()).value).toBe("");
    pane.rerender(panel(5));
    expect((await composer()).value).toBe("For 3–5 only");
  });
  it("shows only the section's threads and places a new one on its lines", async () => {
    await fileThread(3, 3, "About the paragraph");
    await fileThread(6, 6, "About the table");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    render(<FileCommentPanel focus={focusOn(BLOCKS[2])} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    expect(within(panel).getByText("L5–7")).toBeTruthy();
    await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(1));
    expect(within(panel).getByRole("article").textContent).toContain("About the table");
    expect(within(panel).queryByText("About the paragraph")).toBeNull();

    fireEvent.click(within(panel).getByRole("button", { name: "New comment thread" }));
    const composer = await within(panel).findByRole("textbox", { name: "First comment of a new comment thread" });
    fireEvent.change(composer, { target: { value: "Who owns Build?" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(2));
    const opened = backend.state.calls.filter((call) => call.command === "comments.thread_open").at(-1);
    expect(opened?.args.subject).toEqual({
      kind: "file", v: 1, path: PATH, startLine: 5, endLine: 7, block: "table", anchor: "| A | B |",
    });
  });

  it("names the host's project on a new thread when no linked folder holds the file", async () => {
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    render(
      <FileCommentPanel focus={focusOn(BLOCKS[0])} marks={[]} port={port} projectId="p-active"
        onClose={() => undefined} onFocus={() => undefined} />,
    );
    const composer = await screen.findByRole("textbox", { name: "Start a comment thread" });
    fireEvent.change(composer, { target: { value: "Ask the PM" } });
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(1));
    const opened = backend.state.calls.filter((call) => call.command === "comments.thread_open").at(-1);
    expect(opened?.args.subject).toMatchObject({ kind: "file", path: PATH, projectId: "p-active" });
  });

  it("folds words into marks: the section's kind, the thread's count and state, the author", async () => {
    await fileThread(6, 6, "About the table");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    render(<FileCommentPanel focus={focusOn(BLOCKS[2])} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    // The kind is the icon's name and hover text, not a word beside the lines.
    expect(within(panel).getByRole("img", { name: "table" }).getAttribute("title")).toBe("table");
    const summary = (await within(panel).findByRole("article")).querySelector("summary")!;
    // The count is a pill with its words on hover; the words stay for screen readers.
    const count = summary.querySelector(".lens-comments-preview-count")!;
    expect(count.getAttribute("title")).toBe("1 comment");
    expect(count.querySelector(".lens-comments-sr-only")?.textContent).toBe("Discuss · ");
    expect(summary.querySelector(".lens-comments-preview-author")).toBeNull();
    expect(summary.querySelector(".lens-comments-avatar")?.getAttribute("title")).toBe("User");
    expect(summary.querySelector(".lens-comments-preview-text")?.getAttribute("title")).toBe("About the table");
  });

  it("keeps the thread it was opened on, by its alias, when its comment now sits elsewhere", async () => {
    const moved = await fileThread(3, 3, "Moved by an external edit");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    // Opened on the table's lines; the backend has since placed the thread on line 3.
    const focus = { ...focusOn(BLOCKS[2]), threadAlias: moved.ref };
    render(<FileCommentPanel focus={focus} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    expect((await within(panel).findByRole("article")).textContent).toContain("Moved by an external edit");
  });

  it("opening a range's threads shows exactly that set, by identity", async () => {
    const first = await fileThread(1, 1, "On line one");
    const third = await fileThread(3, 3, "On line three");
    await fileThread(5, 5, "On line five");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const focus: Extract<FileCommentFocus, { kind: "place" }> = {
      kind: "place", path: PATH, exact: true, intent: "open",
      threadAlias: first.ref, threadAliases: [first.ref, third.ref],
      block: { start: 1, end: 3, kind: "code" }, blocks: [{ start: 1, end: 3, kind: "code" }],
      placement: { startLine: 1, endLine: 3, block: "code", anchor: "a\nb\nc" },
    };
    render(<FileCommentPanel focus={focus} contents={"a\nb\nc\nd\ne\n"} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(2));
    expect(panel.textContent).toContain("On line one");
    expect(panel.textContent).toContain("On line three");
    expect(panel.textContent).not.toContain("On line five");
  });

  it("each fresh action decides the composer: Comment, Cancel, Comment reopens it; Open closes it, keeping the draft", async () => {
    const existing = await fileThread(2, 2, "Existing");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const create = (): Extract<FileCommentFocus, { kind: "place" }> => ({
      kind: "place", path: PATH, exact: true, intent: "create",
      block: { start: 2, end: 2, kind: "code" }, blocks: [{ start: 2, end: 2, kind: "code" }],
      placement: { startLine: 2, endLine: 2, block: "code", anchor: "b" },
    });
    const open = (): Extract<FileCommentFocus, { kind: "place" }> => ({ ...create(), intent: "open", threadAlias: existing.ref });
    const panel = (focus: Extract<FileCommentFocus, { kind: "place" }>) => (
      <FileCommentPanel focus={focus} contents={"a\nb\n"} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />
    );
    const newComposer = () => screen.queryByRole("textbox", { name: "First comment of a new comment thread" });
    const { rerender } = render(panel(create()));
    expect(await screen.findByRole("textbox", { name: "First comment of a new comment thread" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(newComposer()).toBeNull();
    // Comment again on the same lines: a new action, so the composer opens again.
    rerender(panel(create()));
    expect(await screen.findByRole("textbox", { name: "First comment of a new comment thread" })).toBeTruthy();
    fireEvent.change(newComposer()!, { target: { value: "half a thought" } });
    // Open comments: the new-thread composer closes, so the next text goes to the existing thread.
    rerender(panel(open()));
    await waitFor(() => expect(newComposer()).toBeNull());
    expect(await screen.findByRole("textbox", { name: `Comment on ${existing.ref}` })).toBeTruthy();
    // Comment again: the draft is still there.
    rerender(panel(create()));
    expect(((await screen.findByRole("textbox", { name: "First comment of a new comment thread" })) as HTMLTextAreaElement).value)
      .toBe("half a thought");
  });

  it("Comment on lines that already have a thread opens a new composer at once", async () => {
    await fileThread(2, 2, "Existing");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const focus: Extract<FileCommentFocus, { kind: "place" }> = {
      kind: "place", path: PATH, exact: true, intent: "create",
      block: { start: 2, end: 2, kind: "code" }, blocks: [{ start: 2, end: 2, kind: "code" }],
      placement: { startLine: 2, endLine: 2, block: "code", anchor: "b" },
    };
    render(<FileCommentPanel focus={focus} contents={"a\nb\n"} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    expect(await screen.findByRole("textbox", { name: "First comment of a new comment thread" })).toBeTruthy();
  });

  it("re-reads the saved file when the comment is saved: changed or unreadable lines keep the draft and send nothing", async () => {
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const focus: Extract<FileCommentFocus, { kind: "place" }> = {
      kind: "place", path: PATH, exact: true, intent: "create",
      block: { start: 1, end: 1, kind: "code" }, blocks: [{ start: 1, end: 1, kind: "code" }],
      placement: { startLine: 1, endLine: 1, block: "code", anchor: "oldValue" },
    };
    // Lens still shows oldValue; the file on disk already says changedValue.
    let read: () => Promise<{ contents: string; truncated: boolean }> = async () => ({ contents: "changedValue\n", truncated: false });
    render(
      <FileCommentPanel focus={focus} contents={"oldValue\n"} readSaved={() => read()} marks={[]} port={port}
        onClose={() => undefined} onFocus={() => undefined} />,
    );
    const composer = await screen.findByRole("textbox", { name: "Start a comment thread" });
    fireEvent.change(composer, { target: { value: "About oldValue" } });
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(backend.state.calls.some((call) => call.command === "comments.thread_open")).toBe(false);
    expect((screen.getByRole("textbox", { name: "Start a comment thread" }) as HTMLTextAreaElement).value).toBe("About oldValue");
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();

    read = async () => { throw new Error("EACCES"); };
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(backend.state.calls.some((call) => call.command === "comments.thread_open")).toBe(false);
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.unreadable })).toBeTruthy();

    // The file reads as shown again: now it saves.
    read = async () => ({ contents: "oldValue\n", truncated: false });
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(backend.state.calls.some((call) => call.command === "comments.thread_open")).toBe(true));
  });

  it("exact lines show only threads that start in them: a thread arriving elsewhere stays out", async () => {
    await fileThread(4, 4, "On line four");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const focus: Extract<FileCommentFocus, { kind: "place" }> = {
      kind: "place", path: PATH, exact: true,
      block: { start: 1, end: 1, kind: "code" }, blocks: [{ start: 1, end: 1, kind: "code" }],
      placement: { startLine: 1, endLine: 1, block: "code", anchor: "x" },
    };
    render(<FileCommentPanel focus={focus} contents={"x\n\n\ny\n"} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    expect(await screen.findByRole("textbox", { name: "Start a comment thread" })).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByText("On line four")).toBeNull();
    expect(screen.queryAllByRole("article")).toEqual([]);
  });

  it("the viewer's refusal (what is shown is not the saved file) holds a new comment at save time", async () => {
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const focus: Extract<FileCommentFocus, { kind: "place" }> = {
      kind: "place", path: PATH, exact: true,
      block: { start: 1, end: 1, kind: "code" }, blocks: [{ start: 1, end: 1, kind: "code" }],
      placement: { startLine: 1, endLine: 1, block: "code", anchor: "x" },
    };
    const { rerender } = render(
      <FileCommentPanel focus={focus} contents="x" marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />,
    );
    fireEvent.change(await screen.findByRole("textbox", { name: "Start a comment thread" }), { target: { value: "Hm" } });
    expect((screen.getByRole("button", { name: "Save comment" }) as HTMLButtonElement).disabled).toBe(false);
    // The panel was opened while the editor matched; then the draft changed.
    rerender(
      <FileCommentPanel focus={focus} contents="x" sourceBlocked={CODE_LINE_REFUSALS.unsaved} marks={[]} port={port}
        onClose={() => undefined} onFocus={() => undefined} />,
    );
    expect((screen.getByRole("button", { name: "Save comment" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.unsaved })).toBeTruthy();
  });

  it("refuses a new comment on exact lines the saved file no longer holds, and says why", async () => {
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const focus: Extract<FileCommentFocus, { kind: "place" }> = {
      kind: "place", path: PATH, exact: true,
      block: { start: 3, end: 3, kind: "code" }, blocks: [{ start: 3, end: 3, kind: "code" }],
      placement: { startLine: 3, endLine: 3, block: "code", anchor: "const a = 1;" },
    };
    const { rerender } = render(
      <FileCommentPanel focus={focus} contents={"x\n\nconst a = 1;\n"} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />,
    );
    const composer = await screen.findByRole("textbox", { name: "Start a comment thread" });
    fireEvent.change(composer, { target: { value: "Why one?" } });
    expect((screen.getByRole("button", { name: "Save comment" }) as HTMLButtonElement).disabled).toBe(false);
    // The file changed on disk while the panel was open.
    rerender(
      <FileCommentPanel focus={focus} contents={"x\n\nconst a = 2;\n"} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />,
    );
    expect((screen.getByRole("button", { name: "Save comment" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Start a comment thread" }), { key: "Enter", ctrlKey: true });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(backend.state.calls.some((call) => call.command === "comments.thread_open")).toBe(false);
  });

  it("starts with a composer when the section has no thread yet", async () => {
    await fileThread(3, 3, "About the paragraph");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    render(<FileCommentPanel focus={focusOn(BLOCKS[0])} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    expect(await screen.findByRole("textbox", { name: "Start a comment thread" })).toBeTruthy();
    expect(screen.queryAllByRole("article")).toEqual([]);
  });

  it("Show older comment threads expands closed older threads on this block past intermediate pages of other blocks", async () => {
    const oldest = await fileThread(6, 6, "Oldest closed note on the table");
    await domain.closeCommentThread(oldest.id);
    for (let i = 0; i < 23; i += 1) {
      const other = await fileThread(3, 3, `Other block thread ${i + 1}`);
      await domain.closeCommentThread(other.id);
    }
    await fileThread(6, 6, "Newest open note on the table");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const all = await port.listThreads({ kind: "file", path: PATH }, { entryLimit: 1, threadLimit: 50 });
    const marks = all.threads.map(({ thread, entries }) => ({ thread, latest: entries.at(-1) ?? null }));

    render(<FileCommentPanel focus={focusOn(BLOCKS[2])} marks={marks} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(1));
    expect(within(panel).getByRole("article").textContent).toContain("Newest open note on the table");

    const showOlder = within(panel).getByRole("button", { name: "Show older comment threads" });
    fireEvent.click(showOlder);
    await waitFor(() => expect(within(panel.querySelector<HTMLElement>(".lens-comments")!).getByRole("button", { name: "Resolved 1" })).toBeTruthy());
    fireEvent.click(within(panel.querySelector<HTMLElement>(".lens-comments")!).getByRole("button", { name: /^Resolved/ }));
    expect(within(panel).getAllByRole("article")).toHaveLength(2);
    expect(panel.textContent).toContain("Oldest closed note on the table");
    expect(within(panel).queryByRole("button", { name: "Show older comment threads" })).toBeNull();
  });

  it("hides Show older comment threads on a block with no older threads of its own and shows it where older closed threads exist", async () => {
    for (let i = 0; i < 14; i += 1) {
      const other = await fileThread(3, 3, `Closed paragraph thread ${i + 1}`);
      await domain.closeCommentThread(other.id);
    }
    await fileThread(6, 6, "Only thread on the table");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const all = await port.listThreads({ kind: "file", path: PATH }, { entryLimit: 1, threadLimit: 50 });
    const marks = all.threads.map(({ thread, entries }) => ({ thread, latest: entries.at(-1) ?? null }));

    const view = render(
      <FileCommentPanel focus={focusOn(BLOCKS[2])} marks={marks} port={port} onClose={() => undefined} onFocus={() => undefined} />,
    );
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(1));
    expect(within(panel).queryByRole("button", { name: "Show older comment threads" })).toBeNull();

    // Switching to the paragraph with 14 closed threads offers Show older and expands all 14.
    view.rerender(
      <FileCommentPanel focus={focusOn(BLOCKS[1])} marks={marks} port={port} onClose={() => undefined} onFocus={() => undefined} />,
    );
    await waitFor(() => expect(within(panel.querySelector<HTMLElement>(".lens-comments")!).getByRole("button", { name: "Resolved 9" })).toBeTruthy());
    fireEvent.click(within(panel.querySelector<HTMLElement>(".lens-comments")!).getByRole("button", { name: /^Resolved/ }));
    expect(within(panel).getAllByRole("article")).toHaveLength(9);
    fireEvent.click(within(panel).getByRole("button", { name: "Show older comment threads" }));
    await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(14));
    expect(panel.textContent).toContain("Closed paragraph thread 1");
    expect(within(panel).queryByRole("button", { name: "Show older comment threads" })).toBeNull();
  });

  it("review control: keyboard focus remains in the panel after the last matching thread removes Show older", async () => {
    for (let i = 0; i < 12; i += 1) await fileThread(3, 3, `Unrelated older thread ${i}`);
    await fileThread(6, 6, "Last older thread for this section");
    for (let i = 0; i < 12; i += 1) await fileThread(3, 3, `Unrelated newer thread ${i}`);
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const all = await port.listThreads({ kind: "file", path: PATH }, { entryLimit: 1, threadLimit: 50 });
    const marks = all.threads.map(({ thread, entries }) => ({ thread, latest: entries.at(-1) ?? null }));
    render(<FileCommentPanel focus={focusOn(BLOCKS[2])} marks={marks} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    const button = await within(panel).findByRole("button", { name: "Show older comment threads" });
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button, { detail: 0 });
    expect((await within(panel).findByRole("article")).textContent).toContain("Last older thread for this section");
    expect(within(panel).queryByRole("button", { name: "Show older comment threads" })).toBeNull();
    expect(panel.contains(document.activeElement)).toBe(true);
  });

  it("review control: outdated margin placement cannot hide a reachable older thread", async () => {
    const moved = await fileThread(6, 6, "An older thread whose anchor moved to the table");
    for (let i = 0; i < 14; i += 1) await fileThread(3, 3, `Newer paragraph thread ${i}`);
    await fileThread(6, 6, "Newest table thread");
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const all = await port.listThreads({ kind: "file", path: PATH }, { entryLimit: 1, threadLimit: 50 });
    // The independently refreshed panel reads the current store. The margin
    // still shows its last snapshot, taken before that older anchor moved.
    const marks = all.threads.map(({ thread, entries }) => ({
      thread: thread.id === moved.id ? { ...thread, location: { ...thread.location!, startLine: 3, endLine: 3 } } : thread,
      latest: entries.at(-1) ?? null,
    }));
    render(<FileCommentPanel focus={focusOn(BLOCKS[2])} marks={marks} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    expect((await within(panel).findByRole("article")).textContent).toContain("Newest table thread");
    fireEvent.click(within(panel).getByRole("button", { name: "Show older comment threads" }));
    await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(2));
    expect(panel.textContent).toContain("An older thread whose anchor moved to the table");
  });

  it("thread load review: keyboard focus survives a delayed no-more-matches probe with other sections remaining", async () => {
    for (let i = 0; i < 13; i += 1) await fileThread(3, 3, `Unrelated old ${i}`);
    await fileThread(6, 6, "Final matching older thread");
    for (let i = 0; i < 52; i += 1) await fileThread(3, 3, `Unrelated new ${i}`);
    const base = createRuntimeCommentsPort(domainCommentsRuntime());
    let loadedOlder = false;
    let releaseProbe: (() => void) | undefined;
    const port = {
      ...base,
      listThreads: async (...args: Parameters<typeof base.listThreads>) => {
        const page = await base.listThreads(...args);
        if (args[1]?.olderThan !== undefined) {
          if ((args[1]?.entryLimit ?? 20) > 1) loadedOlder = true;
          else if (loadedOlder && !releaseProbe) {
            await new Promise<void>((resolve) => { releaseProbe = resolve; });
          }
        }
        return page;
      },
    };
    render(<FileCommentPanel focus={focusOn(BLOCKS[2])} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />);
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    const pager = await within(panel).findByRole("button", { name: "Show older comment threads" });
    pager.focus();
    fireEvent.click(pager, { detail: 0 });
    await waitFor(() => expect(releaseProbe).toBeTypeOf("function"));
    expect((await within(panel).findByRole("article")).textContent).toContain("Final matching older thread");
    await act(async () => releaseProbe?.());
    expect(within(panel).queryByRole("button", { name: "Show older comment threads" })).toBeNull();
    expect(panel.contains(document.activeElement)).toBe(true);
  });

  it("does not steal focus when the user moves elsewhere while Show older is loading", async () => {
    for (let i = 0; i < 12; i += 1) await fileThread(3, 3, `Unrelated older thread ${i}`);
    await fileThread(6, 6, "Last older thread for this section");
    for (let i = 0; i < 12; i += 1) await fileThread(3, 3, `Unrelated newer thread ${i}`);
    const basePort = createRuntimeCommentsPort(domainCommentsRuntime());
    let releasePage!: () => void;
    let held = false;
    const port = {
      ...basePort,
      listThreads: async (...args: Parameters<typeof basePort.listThreads>) => {
        const result = await basePort.listThreads(...args);
        if (!held && args[1]?.olderThan !== undefined && (args[1]?.entryLimit ?? 20) > 1) {
          held = true;
          await new Promise<void>((resolve) => {
            releasePage = resolve;
          });
        }
        return result;
      },
    };
    render(
      <>
        <button type="button">Outside control</button>
        <FileCommentPanel focus={focusOn(BLOCKS[2])} marks={[]} port={port} onClose={() => undefined} onFocus={() => undefined} />
      </>,
    );
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    const button = await within(panel).findByRole("button", { name: "Show older comment threads" });
    const outside = screen.getByRole("button", { name: "Outside control" });
    button.focus();
    fireEvent.click(button, { detail: 0 });
    await waitFor(() => expect(held).toBe(true));
    outside.focus();
    expect(document.activeElement).toBe(outside);
    await act(async () => {
      releasePage();
    });
    expect((await within(panel).findByRole("article")).textContent).toContain("Last older thread for this section");
    expect(within(panel).queryByRole("button", { name: "Show older comment threads" })).toBeNull();
    expect(document.activeElement).toBe(outside);
  });

  it("(Operator 12-10): the file owner leads the composer as its chip, with no draft owner pill or picker, and Save works in both new & reply composers for code and markdown files", async () => {
    const PY_PATH = "/home/user/Downloads/temp/python-refresher.py";
    const PY_CONTENTS = "def greet():\n    return 'hi'\n";
    const existing = await domain.openCommentThread({
      kind: "file",
      v: 1,
      path: PY_PATH,
      startLine: 1,
      endLine: 1,
      block: "code",
      anchor: "def greet():",
    });
    await domain.appendComment(existing.id, { kind: "note", body: "Initial draft note" });
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const nelTarget = {
      linkId: "link-nel",
      label: "nel",
      recipient: {
        projectId: "proj-1",
        kind: "nexus_agent",
        source: "http://127.0.0.1:8788",
        targetId: "a_nel",
      },
      state: "online" as const,
    };
    const delivery = {
      loading: false,
      targets: [nelTarget],
      projectManagerLinkId: null,
      ownerLinkId: null,
      unavailableReason: null,
      send: vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m-1" })),
    };

    const focus: Extract<FileCommentFocus, { kind: "place" }> = {
      kind: "place",
      path: PY_PATH,
      exact: true,
      intent: "open",
      threadAlias: existing.ref,
      block: { start: 1, end: 1, kind: "code" },
      blocks: [{ start: 1, end: 1, kind: "code" }],
      placement: { startLine: 1, endLine: 1, block: "code", anchor: "def greet():" },
    };

    const { rerender } = render(
      <FileCommentPanel
        focus={focus}
        marks={[]}
        port={port}
        delivery={delivery}
        contents={PY_CONTENTS}
        readSaved={async () => ({ contents: PY_CONTENTS, truncated: false })}
        onClose={() => undefined}
        onFocus={() => undefined}
      />,
    );

    // Reply composer Save on non-project code file works cleanly
    const replyBox = await screen.findByRole("textbox", { name: `Comment on ${existing.ref}` });
    fireEvent.change(replyBox, { target: { value: "fdaf" } });
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await within(await screen.findByRole("listitem", { name: `Comment ${existing.ref}#2` })).findByText("fdaf");

    // The draft owner pill and its inline pickers are retired: no "Draft · …" pill, no "Pick owner" on the draft
    expect(screen.queryByRole("button", { name: /Draft · /i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Pick owner/i })).toBeNull();
    expect(screen.queryByRole("menuitemradio")).toBeNull();
    // With no owner, nothing leads the field: the comment goes only to whom it mentions
    fireEvent.change(replyBox, { target: { value: "no owner yet" } });
    expect(replyBox.closest(".lens-comments-mention-field")?.querySelector('[data-owner="true"]') ?? null).toBeNull();
    fireEvent.change(replyBox, { target: { value: "" } });

    // When owner updates to @nel, draft pill updates and new-thread Save works on code file too
    rerender(
      <FileCommentPanel
        focus={{
          kind: "place",
          path: PY_PATH,
          exact: true,
          intent: "create",
          block: { start: 2, end: 2, kind: "code" },
          blocks: [{ start: 2, end: 2, kind: "code" }],
          placement: { startLine: 2, endLine: 2, block: "code", anchor: "    return 'hi'" },
        }}
        marks={[]}
        port={port}
        delivery={{ ...delivery, ownerLinkId: nelTarget.linkId }}
        contents={PY_CONTENTS}
        readSaved={async () => ({ contents: PY_CONTENTS, truncated: false })}
        onClose={() => undefined}
        onFocus={() => undefined}
      />,
    );
    // The owner (the file's, as ownerLinkId) is the composer's LEADING chip while writing; no draft pill
    const ownedBox = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    fireEvent.change(ownedBox, { target: { value: "Please rename greet" } });
    const lead = await waitFor(() => {
      const chip = ownedBox.closest(".lens-comments-mention-field")!
        .querySelector(".lens-comments-mention-ink .lens-comments-mention-chip");
      expect(chip).not.toBeNull();
      return chip!;
    });
    expect(lead.getAttribute("data-owner")).toBe("true");
    expect(lead.getAttribute("data-mention")).toBe("nel");
    expect(screen.queryByRole("button", { name: /Draft · /i })).toBeNull();
    fireEvent.change(ownedBox, { target: { value: "" } });

    // Also verify new-comment Save works on a non-project code file with no owner
    rerender(
      <FileCommentPanel
        focus={{
          kind: "place",
          path: PY_PATH,
          exact: true,
          intent: "create",
          block: { start: 2, end: 2, kind: "code" },
          blocks: [{ start: 2, end: 2, kind: "code" }],
          placement: { startLine: 2, endLine: 2, block: "code", anchor: "    return 'hi'" },
        }}
        marks={[]}
        port={port}
        delivery={delivery}
        contents={PY_CONTENTS}
        readSaved={async () => ({ contents: PY_CONTENTS, truncated: false })}
        onClose={() => undefined}
        onFocus={() => undefined}
      />,
    );
    const newBox = await screen.findByRole("textbox", { name: "Start a comment thread" });
    fireEvent.change(newBox, { target: { value: "New code line draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await within(await screen.findByRole("listitem", { name: `Comment TH-2#1` })).findByText("New code line draft");

    // Also verify Save in both new & reply composers works cleanly on a non-project Markdown file
    const MD_PATH = "/home/user/Downloads/temp/notes.md";
    const mdThread = await domain.openCommentThread({
      kind: "file",
      v: 1,
      path: MD_PATH,
      startLine: 1,
      endLine: 1,
      block: "paragraph",
      anchor: "Hello markdown",
    });
    await domain.appendComment(mdThread.id, { kind: "note", body: "Initial md note" });
    rerender(
      <FileCommentPanel
        focus={{
          kind: "place",
          path: MD_PATH,
          intent: "open",
          threadAlias: mdThread.ref,
          block: { start: 1, end: 1, kind: "paragraph" },
          blocks: [{ start: 1, end: 1, kind: "paragraph" }],
          placement: { startLine: 1, endLine: 1, block: "paragraph", anchor: "Hello markdown" },
        }}
        marks={[]}
        port={port}
        delivery={delivery}
        contents={"Hello markdown\n"}
        onClose={() => undefined}
        onFocus={() => undefined}
      />,
    );
    const mdReplyBox = await screen.findByRole("textbox", { name: `Comment on ${mdThread.ref}` });
    fireEvent.change(mdReplyBox, { target: { value: "Markdown reply draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await within(await screen.findByRole("listitem", { name: `Comment ${mdThread.ref}#2` })).findByText("Markdown reply draft");
  });
});
