// @vitest-environment jsdom
// Row and range comments through the whole reader: the source-mapped
// Markdown inside the real margin, the real panel beside it, the real comments
// port and file-comment watch (only the backend behind `window.lensElectron`
// is fake). What a person chose is what a new thread is opened on: a refresh
// never widens it, a draft and a recipient choice belong to that placement,
// and lines that cannot be stored whole, or no longer hold their text, refuse
// a new thread and keep the draft.
import { createHash } from "node:crypto";
import { useMemo, useState } from "react";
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
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import {
  CODE_LINE_REFUSALS,
  FileCommentMarks,
  FileCommentPanel,
  useFileComments,
  type FileCommentFocus,
} from "@/ui/features/comments/fileReader";
import { SourceMappedMarkdown } from "./SourceMappedMarkdown";

const backend = createFakeActionItemsBackend();
const PATH = "/repo/docs/plan.md";
const DOC = [
  "# Plan", // 1
  "",
  "| Step | Owner |", // 3: header row
  "| ---- | ----- |", // 4
  "| Build | Ace |", // 5
  "| Test | Grace |", // 6
  "| Ship | Linus |", // 7
  "",
  "Done.", // 9
].join("\n");

const lineText = (text: string, start: number, end: number) => text.split("\n").slice(start - 1, end).join("\n");

const COORDINATOR: CommentDeliveryTarget = {
  linkId: "link-t",
  label: "triage",
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_triage" },
  state: "online",
};
const WORKER: CommentDeliveryTarget = {
  linkId: "link-b",
  label: "bot",
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_bot" },
  state: "online",
};

type ReaderProps = {
  marginKey?: string;
  readSaved?: () => Promise<{contents: string; truncated: boolean}>;
  contents: string;
  /** The saved file was read cut short (its last line is incomplete). */
  cutShort?: boolean;
  delivery?: CommentDelivery | null;
  initial?: FileCommentFocus | null;
  onFocus?: (focus: FileCommentFocus) => void;
  /** Another value: another comments port (the owner replaced). */
  portKey?: string;
};

/** What a fresh read of the saved file returns. */
type Saved = Awaited<ReturnType<NonNullable<ReaderProps["readSaved"]>>>;
const fresh = (text: string): Saved => ({ contents: text, truncated: false });

/** The reader's host as useFileReaderComments wires it: margin, panel and watch over one port. */
function Reader({ contents, cutShort = false, delivery = null, initial = null, onFocus, readSaved, marginKey, portKey }: ReaderProps) {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a new key is a new owner
  const port = useMemo(() => createRuntimeCommentsPort(domainCommentsRuntime()), [portKey]);
  const comments = useFileComments(port, PATH);
  const [focus, setFocus] = useState<FileCommentFocus | null>(initial);
  const focusOn = (next: FileCommentFocus) => {
    onFocus?.(next);
    setFocus(next);
  };
  // The saved file as shown, and as a fresh read returns it.
  const contentHash = cutShort ? null : "sha256:" + createHash("sha256").update(contents).digest("hex");
  const saved = { contents, truncated: cutShort, contentHash };
  return (
    <>
      {marginKey !== "source" && <FileCommentMarks key={marginKey} path={PATH} contents={contents} contentHash={contentHash} marks={comments.marks} focus={focus} onFocus={focusOn}>
        <SourceMappedMarkdown markdown={contents} />
      </FileCommentMarks>}
      {focus?.kind === "place" ? (
        <FileCommentPanel
          focus={focus}
          marks={comments.marks}
          port={port}
          delivery={delivery}
          {...saved}
          readSaved={readSaved ?? (async () => saved)}
          onClose={() => setFocus(null)}
          onFocus={focusOn}
        />
      ) : null}
    </>
  );
}

const opened = () => backend.state.calls.filter((call) => call.command === "comments.thread_open");
const composer = () => screen.findByRole("textbox", { name: "Start a comment thread" }) as Promise<HTMLTextAreaElement>;
const save = () => screen.getByRole("button", { name: "Save comment" }) as HTMLButtonElement;
/**
 * slice 3: there is no recipient picker. The explicit choice is an @mention of reviewer
 * picked from the list: the draft keeps "@reviewer" (drawn as reviewer's chip in the field) and the
 * send action names reviewer. Keep the original name to verify restoration.
 */
let workerSend = "";
const NO_JOIN = /later comments|joins/i;
async function chooseWorker() {
  expect(screen.queryByRole("button", { name: /^Change recipient/ })).toBeNull();
  const field = await composer();
  const text = `${field.value} @bo`;
  fireEvent.change(field, { target: { value: text } });
  field.setSelectionRange(text.length, text.length);
  fireEvent.change(field, { target: { value: text } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(field.value).toBe(`${text.slice(0, -2)}bot `);
  // The owner's chip (manager's, when she owns the file) leads the field apart from the mentions.
  expect([...field.closest(".lens-comments-mention-field")!.querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip:not([data-owner='true'])")]
    .map((chip) => chip.getAttribute("data-mention"))).toEqual(["bot"]);
  workerSend = await waitFor(() => {
    const label = screen.getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? "")
      .find((name) => /^Send to /.test(name) && /\bbot\b/.test(name));
    expect(label).toBeTruthy();
    //: no sticky membership, so no Send says reviewer joins the thread it opens.
    expect(screen.getByRole("button", { name: label! }).getAttribute("title") ?? "").not.toMatch(NO_JOIN);
    return label!;
  });
}
const settle = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
});

async function chooseRows(first: string, last: string) {
  fireEvent.click(await screen.findByRole("button", { name: first }));
  fireEvent.click(screen.getByRole("button", { name: last }), { shiftKey: true });
}

async function fileThread(startLine: number, endLine: number, contents: string, body: string) {
  const thread = await domain.openCommentThread({
    kind: "file", v: 1, path: PATH, startLine, endLine, block: "table", anchor: lineText(contents, startLine, endLine),
  });
  await domain.appendComment(thread.id, { kind: "note", body });
  return thread;
}

// The margin measures again when the document's size changes (a ResizeObserver
// in the app); the renderer may draw new text after the margin's first look.
const observers = new Set<() => void>();
const remeasure = () => act(async () => {
  for (const measure of observers) measure();
});

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("ResizeObserver", class {
    private readonly callback: () => void;
    constructor(callback: () => void) {
      this.callback = callback;
      observers.add(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {
      observers.delete(this.callback);
    }
  });
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await settle();
  observers.clear();
  vi.unstubAllGlobals();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("persisted list placements", () => {
  const original = "- First";
  const extended = original + "\n- Second";
  const itemBadge = /^1 comment on this item \(L1\)/;
  const listBadge = /^1 comment on this list \(L1–2\)/;

  it("keeps a legacy whole-list thread on its list when another item is appended", async () => {
    const thread = await domain.openCommentThread({
      kind: "file", v: 1, path: PATH, block: "list", startLine: 1, endLine: 1, anchor: original,
    });
    await domain.appendComment(thread.id, { kind: "note", body: "Discuss the whole list" });
    const firstRead = render(<Reader contents={original} />);
    expect(await screen.findByRole("button", { name: /^1 comment on this list \(L1\)/ })).toBeTruthy();
    firstRead.unmount();

    render(<Reader contents={extended} />);
    expect(await screen.findByRole("button", { name: listBadge })).toBeTruthy();
    expect(screen.queryByRole("button", { name: itemBadge })).toBeNull();
  });

  it.each([
    { name: "item", block: "list_item", badge: itemBadge },
    { name: "list", block: "list", badge: listBadge },
  ])("restores the explicit $name choice from the same one-line anchor", async ({ name, block, badge }) => {
    const firstRead = render(<Reader contents={original} />);
    fireEvent.click(await screen.findByRole("button", { name: `Comment on this ${name} (L1)` }));
    fireEvent.change(await composer(), { target: { value: `Discuss this ${name}` } });
    fireEvent.click(save());
    await waitFor(() => expect(opened()).toHaveLength(1));
    expect.soft(opened()[0]!.args.subject).toMatchObject({ block, startLine: 1, endLine: 1, anchor: original });
    await waitFor(() => expect(backend.state.calls.some(call => call.command === "comments.entry_append")).toBe(true));
    firstRead.unmount();

    const sameContents = render(<Reader contents={original} />);
    expect(await screen.findByRole("button", { name: new RegExp(`^1 comment on this ${name} \\(L1\\)`) })).toBeTruthy();
    sameContents.unmount();
    render(<Reader contents={extended} />);
    await screen.findByRole("button", { name: "Comment on this item (L2)" });
    expect(await screen.findByRole("button", { name: badge })).toBeTruthy();
    expect(screen.queryByRole("button", { name: name === "list" ? itemBadge : listBadge })).toBeNull();
  });

  it.each([
    { contents: original, listLines: "L1", endLine: 1 },
    { contents: extended, listLines: "L1–2", endLine: 2 },
  ])("keeps both the item and the list threads after picking their margin controls on $listLines", async ({ contents, listLines, endLine }) => {
    const firstRead = render(<Reader contents={contents} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this item (L1)" }));
    fireEvent.change(await composer(), { target: { value: "Only the first item" } });
    fireEvent.click(save());
    await waitFor(() => expect(opened()).toHaveLength(1));
    expect.soft(opened()[0]!.args.subject).toMatchObject({ block: "list_item", startLine: 1, endLine: 1, anchor: original });
    await waitFor(() => expect(backend.state.calls.some(call => call.command === "comments.entry_append")).toBe(true));
    firstRead.unmount();

    const secondRead = render(<Reader contents={contents} />);
    fireEvent.click(await screen.findByRole("button", { name: `Comment on this list (${listLines})` }));
    fireEvent.change(await composer(), { target: { value: "Both items" } });
    fireEvent.click(save());
    await waitFor(() => expect(opened()).toHaveLength(2));
    expect(opened()[1]!.args.subject).toMatchObject({ block: "list", startLine: 1, endLine, anchor: contents });
    await waitFor(() => expect(backend.state.calls.filter(call => call.command === "comments.entry_append")).toHaveLength(2));
    secondRead.unmount();

    render(<Reader contents={contents} />);
    expect(await screen.findByRole("button", { name: new RegExp(`^1 comment on this list \\(${listLines}\\)`) })).toBeTruthy();
    expect(screen.getByRole("button", { name: itemBadge })).toBeTruthy();
  });
});

describe("the placement a person chose", () => {
  it("after one of two adjacent identical rows disappears, neither draft is proved on the survivor", async () => {
    const twin = DOC.replace("| Test | Grace |", "| Test | Grace |\n| Test | Grace |");
    const view = render(<Reader contents={twin} />);
    fireEvent.click(await screen.findByRole("button", {name:"Comment on this row (L6)"}));
    fireEvent.change(await composer(), {target:{value:"for first only"}});
    fireEvent.click(screen.getByRole("button", {name:"Comment on this row (L7)"}));
    fireEvent.change(await composer(), {target:{value:"for second only"}});
    view.rerender(<Reader contents={DOC}/>);
    await remeasure(); await settle();
    fireEvent.keyDown(await composer(), {key:"Enter", ctrlKey:true});
    await settle(); expect(opened()).toHaveLength(0);
  });
  it("a second reader for the same path cannot retire the first reader's still-current pick", async () => {
    const original = render(<Reader contents={DOC}/>);
    fireEvent.click(await screen.findByRole("button", {name:"Comment on this row (L6)"}));
    fireEvent.change(await composer(), {target:{value:"still for Grace"}});
    const other = render(<Reader contents={DOC.replace("Grace","Jean")}/>);
    fireEvent.click(await within(other.container).findByRole("button", {name:"Comment on this row (L6)"}));
    await settle(); other.unmount();
    original.rerender(<Reader marginKey="source" contents={DOC}/>);
    original.rerender(<Reader marginKey="preview" contents={DOC}/>);
    await remeasure(); await settle();
    fireEvent.keyDown(await composer(), {key:"Enter", ctrlKey:true});
    await settle(); expect(opened()).toHaveLength(1);
  });
  it("probe: adjacent duplicate must refuse ambiguous save", async () => {
    const view = render(<Reader contents={DOC} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "Only original Grace" } });
    const changed = DOC.replace("| Test | Grace |", "| Test | Grace |\n| Test | Grace |");
    view.rerender(<Reader contents={changed} />);
    await waitFor(() => expect(screen.getAllByText("Grace")).toHaveLength(2));
    await remeasure(); await settle();
    fireEvent.keyDown(await composer(), { key: "Enter", ctrlKey: true });
    await settle(); expect(opened().map(c=>c.args.subject)).toEqual([]);
  });
  it("probe: unmapped duplicate at old coordinate stays unproved", async () => {
    const view = render(<Reader contents={DOC} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "Only original Grace" } });
    const changed = DOC.replace("# Plan", "# Different").replace("| Ship | Linus |", "| Test | Grace |").replace("Done.", "Other ending.");
    view.rerender(<Reader contents={changed} />);
    await waitFor(() => expect(screen.getAllByText("Grace")).toHaveLength(2));
    await remeasure(); await settle();
    fireEvent.keyDown(await composer(), { key: "Enter", ctrlKey: true });
    await settle(); expect(opened().map(c=>c.args.subject)).toEqual([]);
  });
  it("probe: section changes outside storage limit are not exact match", async () => {
    const doc = 'a'.repeat(5200)+' old tail';
    const view = render(<Reader contents={doc}/>);
    fireEvent.click(await screen.findByRole("button",{name:/Comment on this .*L1\)/}));
    fireEvent.change(await composer(),{target:{value:"old tail"}});
    view.rerender(<Reader contents={doc.replace('old tail','other tail')} />);
    await remeasure(); await settle();
    fireEvent.keyDown(await composer(), {key:"Enter",ctrlKey:true});
    await settle(); expect(opened().length).toBe(0);
  });
  it("probe: code exact focus is not widened on switch to rendered view", async () => {
    const long = 'a'.repeat(5001);
    const initial: FileCommentFocus = {kind:"place",path:PATH, exact:true,block:{kind:"block",start:1,end:1}, blocks:[],placement:{startLine:1,endLine:1,block:"block",anchor:""}};
    render(<Reader contents={long} initial={initial}/>);
    await settle(); await remeasure();
    fireEvent.change(await composer(),{target:{value:"can't store"}});
    fireEvent.keyDown(await composer(), {key:"Enter",ctrlKey:true});
    await settle(); expect(opened().length).toBe(0);
  });
  it("probe: no section after empty document", async () => {
    const view = render(<Reader contents={DOC}/>);
    fireEvent.click(await screen.findByRole("button",{name:"Comment on this table (L3–7)"}));
    fireEvent.change(await composer(),{target:{value:"old table"}});
    view.rerender(<Reader contents=""/>);
    await remeasure(); await settle();
    fireEvent.keyDown(await composer(), {key:"Enter",ctrlKey:true});
    await settle(); expect(opened().length).toBe(0);
  });
  it("probe: exact pick of one whole section moves to the unique matching coextensive inner table", async () => {
    const quoted = "> | A | B |\n> | - | - |\n> | 1 | 2 |";
    const doc = "# Start\n\n"+quoted+"\n\nDone.";
    const view = render(<Reader contents={doc}/>);
    fireEvent.click(await screen.findByRole("button",{name:"Comment on this table (L3–5)"}));
    fireEvent.change(await composer(),{target:{value:"the table"}});
    const moved = "# Other\n\nHere\n\n"+quoted+"\n\nOther.";
    view.rerender(<Reader contents={moved}/>);
    await screen.findByText("Here"); await remeasure(); await settle();
    fireEvent.keyDown(await composer(), {key:"Enter",ctrlKey:true});
    // Inverted under the smaller rule (no lineage inferred): first and last lines changed, so nothing
    // around the edit proves the table moved; it is not followed, nothing opens, and the panel asks again.
    await settle(); expect(opened().map(c=>c.args.subject)).toEqual([]);
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();
  });
  it("review: a quote containing only a table still opens a header range on the table", async () => {
    const doc = ["> | Key | Value |", "> | --- | --- |", "> | Apple | Red |", "> | Pear | Green |"].join("\n");
    const onFocus = vi.fn();
    render(<Reader contents={doc} onFocus={onFocus}/>);
    await chooseRows("Comment on this header row (L1)", "Comment on this row (L3)");
    expect(onFocus.mock.lastCall![0].block.kind).toBe("table");
  });
  it("review: an exact row found only in a fenced code example cannot silently become a table comment there", async () => {
    const view = render(<Reader contents={DOC}/>);
    fireEvent.click(await screen.findByRole("button", {name:"Comment on this row (L5)"}));
    const changed = "# Notes\n\n```md\n| Build | Ace |\n```\n";
    view.rerender(<Reader contents={changed}/>);
    await remeasure(); await settle();
    fireEvent.change(await composer(), { target:{ value:"This was a table row" } });
    expect.soft(save().disabled).toBe(true);
    fireEvent.keyDown(await composer(), {key:"Enter",ctrlKey:true}); await settle();
    expect(opened()).toHaveLength(0);
  });
  it("is what a new thread is opened on, after the document re-renders", async () => {
    const view = render(<Reader contents={DOC} />);
    await chooseRows("Comment on this header row (L3)", "Comment on this row (L5)");
    view.rerender(<Reader contents={`${DOC}\n\nUnrelated note`} />);
    await screen.findByText("Unrelated note");
    await remeasure();
    fireEvent.change(await composer(), { target: { value: "Header to Build" } });
    fireEvent.click(save());
    await waitFor(() => expect(opened()).toHaveLength(1));
    expect(opened()[0]!.args.subject).toEqual({
      kind: "file", v: 1, path: PATH, startLine: 3, endLine: 5, block: "table", anchor: lineText(DOC, 3, 5),
    });
  });

  it("keeps its own draft and recipient choice, and coming back to it restores both", async () => {
    const delivery: CommentDelivery = {
      //: manager is the file's owner (every comment goes to her plus its mentions); the PM is no default.
    targets: [COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId, ownerLinkId: COORDINATOR.linkId, unavailableReason: null,
      send: vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m_1" })),
    };
    render(<Reader contents={DOC} delivery={delivery} />);
    await chooseRows("Comment on this header row (L3)", "Comment on this row (L5)");
    fireEvent.change(await composer(), { target: { value: "For 3–5 only" } });
    await chooseWorker();

    // The whole table is another placement: its own empty draft, the default recipient.
    fireEvent.click(screen.getByRole("button", { name: "Comment on this table (L3–7)" }));
    expect((await composer()).value).toBe("");
    expect((await screen.findByRole("button", { name: "Send to triage" })).getAttribute("title") ?? "").not.toMatch(NO_JOIN);

    await chooseRows("Comment on this header row (L3)", "Comment on this row (L5)");
    expect((await composer()).value).toBe("For 3–5 only @bot ");
    expect(await screen.findByRole("button", { name: workerSend })).toBeTruthy();
  });

  it("follows its rows when their text moved and is found once", async () => {
    const onFocus = vi.fn();
    const view = render(<Reader contents={DOC} onFocus={onFocus} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    const moved = DOC.replace("# Plan\n", "# Plan\n\nAn intro.\n");
    view.rerender(<Reader contents={moved} onFocus={onFocus} />);
    await screen.findByText("An intro.");
    await remeasure();
    fireEvent.change(await composer(), { target: { value: "Who tests?" } });
    fireEvent.click(save());
    await waitFor(() => expect(opened()).toHaveLength(1));
    expect(opened()[0]!.args.subject).toMatchObject({ startLine: 8, endLine: 8, anchor: "| Test | Grace |" });
  });

  it("keeps the text and asks to choose again when its rows changed or became ambiguous, never widening", async () => {
    const onFocus = vi.fn();
    const view = render(<Reader contents={DOC} onFocus={onFocus} />);
    await chooseRows("Comment on this row (L5)", "Comment on this row (L6)");
    fireEvent.change(await composer(), { target: { value: "Check these" } });
    const changed = DOC.replace("| Build | Ace |", "| Build | Ace Lovelace |");
    view.rerender(<Reader contents={changed} onFocus={onFocus} />);
    await screen.findByText("Ace Lovelace");
    await remeasure();
    const kept = onFocus.mock.lastCall![0] as Extract<FileCommentFocus, { kind: "place" }>;
    expect(kept.placement).toEqual({ startLine: 5, endLine: 6, block: "table", anchor: lineText(DOC, 5, 6) });
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.keyDown(await composer(), { key: "Enter", ctrlKey: true });
    await settle();
    expect(opened()).toEqual([]);
    expect((await composer()).value).toBe("Check these");

    // Its text gone from its row and found in two rendered rows elsewhere: no place to guess.
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L6)" }));
    const twice = `${DOC.replace("| Test | Grace |", "| Test | Hopper |")}\n\n| Who | Name |\n| --- | ---- |\n| Test | Grace |\n| Test | Grace |`;
    view.rerender(<Reader contents={twice} onFocus={onFocus} />);
    await waitFor(() => expect(screen.getAllByText("Grace")).toHaveLength(2));
    await remeasure();
    expect((onFocus.mock.lastCall![0] as Extract<FileCommentFocus, { kind: "place" }>).placement)
      .toMatchObject({ startLine: 6, endLine: 6, anchor: "| Test | Grace |" });
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();
  });
});

describe("tables inside a quote", () => {
  const QUOTE = [
    "# Plan", // 1
    "",
    "> | A | B |", // 3: first table
    "> | - | - |",
    "> | 1 | 2 |", // 5
    ">",
    "> Between the tables.", // 7
    ">",
    "> | C | D |", // 9: second table
    "> | - | - |",
    "> | 3 | 4 |", // 11
    "",
  ].join("\n");

  it("show each table's header-range threads on that table and its whole-quote threads on the quote", async () => {
    await fileThread(3, 5, QUOTE, "First table, header to row");
    await fileThread(9, 10, QUOTE, "Second table, header range");
    await fileThread(3, 11, QUOTE, "The whole quote");
    render(<Reader contents={QUOTE} />);
    const first = await screen.findByRole("button", { name: /^1 comment on this table \(L3–5\)/ });
    const second = screen.getByRole("button", { name: /^1 comment on this table \(L9–11\)/ });
    const quote = screen.getByRole("button", { name: /^1 comment on this quote \(L3–11\)/ });
    const panelText = async () => {
      const panel = await screen.findByRole("complementary", { name: "File comments" });
      await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(1));
      return panel.textContent ?? "";
    };
    fireEvent.click(second);
    expect(await panelText()).toContain("Second table, header range");
    fireEvent.click(first);
    expect(await panelText()).toContain("First table, header to row");
    fireEvent.click(quote);
    expect(await panelText()).toContain("The whole quote");
  });

  it("opens a range from the second table's header row on that table, and reopens its thread there", async () => {
    const onFocus = vi.fn();
    const view = render(<Reader contents={QUOTE} onFocus={onFocus} />);
    await chooseRows("Comment on this header row (L9)", "Comment on this row (L11)");
    expect(onFocus.mock.lastCall![0]).toEqual(expect.objectContaining({
      block: { start: 9, end: 11, kind: "table", inner: true },
      placement: { startLine: 9, endLine: 11, block: "table", anchor: lineText(QUOTE, 9, 11) },
    }));
    view.unmount();

    const thread = await fileThread(9, 11, QUOTE, "On the second table");
    await fileThread(3, 5, QUOTE, "On the first table");
    render(<Reader contents={QUOTE} onFocus={onFocus} initial={{ kind: "thread", path: PATH, threadAlias: thread.ref }} />);
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(1));
    expect(panel.textContent).toContain("On the second table");
    expect(onFocus.mock.lastCall![0]).toEqual(expect.objectContaining({ block: { start: 9, end: 11, kind: "table", inner: true } }));
  });
});

describe("rows that cannot be stored whole", () => {
  async function refusedOn(row: string, reason: string) {
    fireEvent.click(await screen.findByRole("button", { name: row }));
    fireEvent.change(await composer(), { target: { value: "Keep me" } });
    expect(screen.getByRole("img", { name: reason })).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.keyDown(await composer(), { key: "Enter", ctrlKey: true });
    await settle();
    expect(opened()).toEqual([]);
    expect((await composer()).value).toBe("Keep me");
  }

  it("refuses a row longer than an anchor holds, keeping the draft", async () => {
    const long = DOC.replace("| Test | Grace |", `| Test | ${"g".repeat(5001)} |`);
    render(<Reader contents={long} />);
    await refusedOn("Comment on this row (L6)", CODE_LINE_REFUSALS.lineTooLong);
  });

  it("refuses rows that together exceed an anchor, and takes each of them alone", async () => {
    const wide = DOC.replace("| Build | Ace |", `| Build | ${"a".repeat(3000)} |`)
      .replace("| Test | Grace |", `| Test | ${"g".repeat(3000)} |`);
    render(<Reader contents={wide} />);
    await chooseRows("Comment on this row (L5)", "Comment on this row (L6)");
    fireEvent.change(await composer(), { target: { value: "Both" } });
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.tooManyLines })).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L5)" }));
    fireEvent.change(await composer(), { target: { value: "Build alone" } });
    expect(save().disabled).toBe(false);
  });

  it("refuses the row a cut-short preview ends inside, and takes the complete row before it", async () => {
    // The file was read cut short partway through its last row.
    const cut = `${lineText(DOC, 1, 6)}\n| Ship | Lin`;
    render(<Reader contents={cut} cutShort />);
    await refusedOn("Comment on this row (L7)", CODE_LINE_REFUSALS.truncated);
    await chooseRows("Comment on this row (L6)", "Comment on this row (L7)");
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.truncated })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "Grace tests" } });
    fireEvent.click(save());
    await waitFor(() => expect(opened()).toHaveLength(1));
    expect(opened()[0]!.args.subject).toMatchObject({ startLine: 6, endLine: 6, anchor: "| Test | Grace |" });
  });
});

describe("a placement's own identity", () => {
  it("private witness: a separate new thread draft is not authorized by refreshing the displayed thread", async () => {
    const seed = await fileThread(6, 6, DOC, "Existing discussion");
    const observed = vi.fn();
    const view = render(<Reader contents={DOC} onFocus={observed} />);
    fireEvent.click(await screen.findByRole("button", {name:/^1 comment on this row \(L6\)/}));
    await remeasure(); await settle();
    const before = observed.mock.lastCall![0];
    expect(before.threadAlias).toBe(seed.ref);
    fireEvent.click(await screen.findByRole("button", {name:"New comment thread"}));
    const box = () => screen.findByRole("textbox", {name:"First comment of a new comment thread"});
    fireEvent.change(await box(), {target:{value:"Only for original row"}});
    const changed = DOC.replace("# Plan", "# Renamed").replace("Done.", "Finished.");
    view.rerender(<Reader contents={changed} onFocus={observed} />);
    await screen.findByText("Finished."); await remeasure(); await settle();
    const after = observed.mock.lastCall![0];
    expect(after.threadAlias).toBe(seed.ref);
    expect((await box() as HTMLTextAreaElement).value).toBe("Only for original row");
    expect.soft(after.choice.id === before.choice.id && after.choice.proved).toBe(false);
    fireEvent.keyDown(await box(), {key:"Enter",ctrlKey:true});
    await settle();
    const writes = backend.state.calls.filter(c => c.command === "comments.thread_open" || c.command === "comments.entry_append");
    console.info("private witness writes", JSON.stringify(writes));
    expect(opened()).toHaveLength(1);
  });
  it("keeps showing an opened thread after a refresh it cannot prove, refuses its new-thread draft, and saves it only after an explicit re-pick", async () => {
    await fileThread(6, 6, DOC, "Existing discussion");
    const view = render(<Reader contents={DOC} />);
    fireEvent.click(await screen.findByRole("button", { name: /^1 comment on this row \(L6\)/ }));
    fireEvent.click(await screen.findByRole("button", { name: "New comment thread" }));
    const box = () => screen.findByRole("textbox", { name: "First comment of a new comment thread" }) as Promise<HTMLTextAreaElement>;
    fireEvent.change(await box(), { target: { value: "Only for original row" } });
    const writes = () => backend.state.calls.filter((call) => call.command === "comments.thread_open" || call.command === "comments.entry_append");
    const seeded = writes().length;
    const changed = DOC.replace("# Plan", "# Renamed").replace("Done.", "Finished.");
    view.rerender(<Reader contents={changed} />);
    await screen.findByText("Finished.");
    await remeasure();
    await settle();
    // The existing thread is still shown; the separate new draft is kept and refused.
    const panel = screen.getByRole("complementary", { name: "File comments" });
    expect(panel.textContent).toContain("Existing discussion");
    expect((await box()).value).toBe("Only for original row");
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();
    fireEvent.keyDown(await box(), { key: "Enter", ctrlKey: true });
    await settle();
    expect(writes()).toHaveLength(seeded);
    // The person picks that row again: now the draft opens a new thread there.
    fireEvent.click(screen.getByRole("button", { name: /^1 comment on this row \(L6\)/ }));
    expect((await box()).value).toBe("Only for original row");
    fireEvent.keyDown(await box(), { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(opened()).toHaveLength(2));
    expect(opened()[1]!.args.subject).toMatchObject({ startLine: 6, endLine: 6, anchor: "| Test | Grace |" });
  });
  it("Worker probe: a source-mode draft is not discarded on switching to preview", async () => {
    const block = {start:1, end:1, kind:"block" as const};
    const initial = {kind:"place" as const, path:PATH, block, blocks:[block], exact:true, intent:"create" as const, placement:{block:"block" as const, startLine:1, endLine:1, anchor:"# Plan"}};
    const host = delivery();
    const view = render(<Reader contents={DOC} marginKey="source" initial={initial} delivery={host}/>);
    fireEvent.change(await composer(), {target:{value:"The heading"}});
    await chooseWorker();
    view.rerender(<Reader contents={DOC} delivery={host}/>);
    await remeasure(); await settle();
    expect.soft((await composer()).value).toBe("The heading @bot ");
    expect(screen.queryByRole("button", {name:workerSend})).not.toBeNull();
  });
  it("Worker probe: two distinct drafts on identical rows do not both collapse onto the survivor", async () => {
    const twin = DOC.replace("| Ship | Linus |", "| Ship | Linus |\n| Test | Grace |");
    const host = delivery();
    const view = render(<Reader contents={twin} delivery={host}/>);
    fireEvent.click(await screen.findByRole("button", {name:"Comment on this row (L6)"}));
    fireEvent.change(await composer(), {target:{value:"first Grace"}});
    await chooseWorker();
    fireEvent.click(await screen.findByRole("button", {name:"Comment on this row (L8)"}));
    fireEvent.change(await composer(), {target:{value:"second Grace"}});
    const after = twin.replace("| Test | Grace |\n", "");
    view.rerender(<Reader contents={after} delivery={host}/>);
    await remeasure(); await settle();
    expect((await composer()).value).toBe("second Grace");
    fireEvent.click(await screen.findByRole("button", {name:"Comment on this row (L7)"}));
    expect.soft((await composer()).value).toBe("second Grace");
    expect(screen.queryByRole("button", {name:"Send to triage"})).not.toBeNull();
    expect(screen.getByRole("button", { name: "Send to triage" }).getAttribute("title") ?? "").not.toMatch(NO_JOIN);
  });
  it("Worker probe: remounting the margin must not let a stale table proof save into a fence", async () => {
    const view = render(<Reader contents={DOC} marginKey="first"/>);
    fireEvent.click(await screen.findByRole("button", {name:"Comment on this row (L6)"}));
    fireEvent.change(await composer(), {target:{value:"For a row, not a code sample"}});
    const fenced = DOC.replace("# Plan\n\n", "# Plan\n```md\n");
    view.rerender(<Reader contents={fenced} marginKey="second"/>);
    await remeasure(); await settle();
    expect(screen.queryByRole("button", {name:"Comment on this row (L6)"})).toBeNull();
    fireEvent.click(save());
    await settle();
    expect(opened()).toHaveLength(0);
  });
  it("Worker probe: toggling Preview -> Source -> Preview retains the selected recipient and draft", async () => {
    const host = delivery();
    const view = render(<Reader contents={DOC} marginKey="first" delivery={host}/>);
    fireEvent.click(await screen.findByRole("button", {name:"Comment on this row (L6)"}));
    fireEvent.change(await composer(), {target:{value:"For Grace"}});
    await chooseWorker();
    view.rerender(<Reader contents={DOC} marginKey="second" delivery={host}/>);
    await remeasure(); await settle();
    fireEvent.click(await screen.findByRole("button", {name:"Comment on this row (L6)"}));
    expect.soft((await composer()).value).toBe("For Grace @bot ");
    expect(screen.queryByRole("button", {name:workerSend})).not.toBeNull();
  });
  const delivery = (): CommentDelivery => ({
    //: manager is the file's owner (every comment goes to her plus its mentions); the PM is no default.
    targets: [COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId, ownerLinkId: COORDINATOR.linkId, unavailableReason: null,
    send: vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m_1" })),
  });

  it("moves a draft and its recipient choice with their row on a proved move, never to the row now at its old line", async () => {
    const host = delivery();
    const view = render(<Reader contents={DOC} delivery={host} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "for Grace" } });
    await chooseWorker();
    const moved = DOC.replace("| Build | Ace |", "| New | Here |\n| Build | Ace |");
    view.rerender(<Reader contents={moved} delivery={host} />);
    await screen.findByText("New");
    await remeasure();
    expect(screen.getByText("L7")).toBeTruthy();
    expect((await composer()).value).toBe("for Grace @bot ");
    expect(screen.getByRole("button", { name: workerSend })).toBeTruthy();
    // The row now at L6 is another row: its own empty draft, the default recipient.
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L6)" }));
    expect((await composer()).value).toBe("");
    expect((await screen.findByRole("button", { name: "Send to triage" })).getAttribute("title") ?? "").not.toMatch(NO_JOIN);
  });

  it("follows a row past an identical row inserted above it, by the unchanged lines around the edit", async () => {
    const view = render(<Reader contents={DOC} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "for Grace" } });
    const twin = DOC.replace("| Build | Ace |", "| Test | Grace |\n| Build | Ace |");
    view.rerender(<Reader contents={twin} />);
    await waitFor(() => expect(screen.getAllByText("Grace")).toHaveLength(2));
    await remeasure();
    expect(screen.getByText("L7")).toBeTruthy();
    expect((await composer()).value).toBe("for Grace");
    fireEvent.click(save());
    await waitFor(() => expect(opened()).toHaveLength(1));
    expect(opened()[0]!.args.subject).toMatchObject({ startLine: 7, endLine: 7, anchor: "| Test | Grace |" });
  });

  it("keeps an exact range and the whole-table control apart with the same lines: a refused range draft is never sendable from the table", async () => {
    const wide = DOC.replace("| Test | Grace |", `| Test | ${"g".repeat(5001)} |`);
    render(<Reader contents={wide} />);
    await chooseRows("Comment on this header row (L3)", "Comment on this row (L7)");
    fireEvent.change(await composer(), { target: { value: "All rows only" } });
    expect(save().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Comment on this table (L3–7)" }));
    expect((await composer()).value).toBe("");
    fireEvent.keyDown(await composer(), { key: "Enter", ctrlKey: true });
    await settle();
    expect(opened()).toEqual([]);
    // The range again: its own draft, still refused.
    await chooseRows("Comment on this header row (L3)", "Comment on this row (L7)");
    expect((await composer()).value).toBe("All rows only");
    expect(save().disabled).toBe(true);
  });

  it("saves the comment on the row that was pressed when it is replaced and another row chosen before the read returned", async () => {
    let resolve!: (value: Saved) => void;
    const readSaved = vi.fn(() => new Promise<Saved>((done) => {
      resolve = done;
    }));
    const view = render(<Reader contents={DOC} readSaved={readSaved} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "Grace, please verify" } });
    fireEvent.click(save());
    expect(readSaved).toHaveBeenCalledOnce();
    const after = DOC.replace("| Test | Grace |", "| Print | Other |");
    view.rerender(<Reader contents={after} readSaved={readSaved} />);
    await screen.findByText("Print");
    await remeasure();
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L6)" }));
    await act(async () => {
      resolve(fresh(DOC));
    });
    await settle();
    // The press decided the place, and what was read still has that row there. The words go nowhere else.
    expect(opened()).toMatchObject([{ args: { subject: { startLine: 6, anchor: "| Test | Grace |" } } }]);
    expect(screen.queryByDisplayValue("Grace, please verify")).toBeNull();
  });

  it("opens nothing when a proved move happens while a save's read is pending; the draft stays and the next save goes to the moved row", async () => {
    let resolve!: (value: Saved) => void;
    let reads = 0;
    const moved = DOC.replace("| Build | Ace |", "| New | Here |\n| Build | Ace |");
    const readSaved = vi.fn(() => {
      reads += 1;
      return reads === 1
        ? new Promise<Saved>((done) => {
          resolve = done;
        })
        : Promise.resolve(fresh(moved));
    });
    const view = render(<Reader contents={DOC} readSaved={readSaved} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "Grace, please verify" } });
    fireEvent.click(save());
    view.rerender(<Reader contents={moved} readSaved={readSaved} />);
    await screen.findByText("New");
    await remeasure();
    await act(async () => {
      resolve(fresh(DOC));
    });
    await settle();
    expect(opened()).toEqual([]);
    expect((await composer()).value).toBe("Grace, please verify");
    fireEvent.click(save());
    await waitFor(() => expect(opened()).toHaveLength(1));
    expect(opened()[0]!.args.subject).toMatchObject({ startLine: 7, endLine: 7, anchor: "| Test | Grace |" });
  });

  it("does not follow a row whose text now exists only in a fenced example; the draft stays and nothing opens", async () => {
    const view = render(<Reader contents={DOC} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    const moved = `${DOC.replace("| Test | Grace |", "| Test | Grace H. |")}\n\n~~~\n| Test | Grace |\n~~~`;
    view.rerender(<Reader contents={moved} />);
    await screen.findByText("Grace H.");
    await remeasure();
    fireEvent.change(await composer(), { target: { value: "for Grace" } });
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.keyDown(await composer(), { key: "Enter", ctrlKey: true });
    await settle();
    expect(opened()).toEqual([]);
    expect((await composer()).value).toBe("for Grace");
  });

  it("opens nothing when the fresh read at save is not the document shown, even with the row's text still on its line", async () => {
    // On disk the table now sits inside an open code fence: line 6 reads the same, but it is no table row.
    const fenced = DOC.replace("# Plan\n\n", "# Plan\n```md\n");
    render(<Reader contents={DOC} readSaved={async () => fresh(fenced)} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "Grace tests" } });
    fireEvent.click(save());
    await settle();
    expect(opened()).toEqual([]);
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();
    expect((await composer()).value).toBe("Grace tests");
  });

  it("gives a lost pick's draft back on an explicit pick of its text only when that pick is the one lost pick of that text", async () => {
    const view = render(<Reader contents={DOC} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "only Grace" } });
    // First and last lines both changed: nothing around the edit proves where the row went.
    const changed = DOC.replace("# Plan", "# Renamed").replace("Done.", "Finished.");
    view.rerender(<Reader contents={changed} />);
    await screen.findByText("Finished.");
    await remeasure();
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();
    expect((await composer()).value).toBe("only Grace");
    // A re-measure alone never proves it again.
    await remeasure();
    await settle();
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();
    // The person picks that row again: the one lost pick of this text comes back with its draft.
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L6)" }));
    expect((await composer()).value).toBe("only Grace");
    expect(save().disabled).toBe(false);
  });

  it("gives no draft back when two lost picks have the re-picked text", async () => {
    const twin = DOC.replace("| Ship | Linus |", "| Ship | Linus |\n| Test | Grace |");
    const view = render(<Reader contents={twin} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "first Grace" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L8)" }));
    fireEvent.change(await composer(), { target: { value: "second Grace" } });
    const changed = twin.replace("# Plan", "# Renamed").replace("Done.", "Finished.");
    view.rerender(<Reader contents={changed} />);
    await screen.findByText("Finished.");
    await remeasure();
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L6)" }));
    expect((await composer()).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L8)" }));
    expect((await composer()).value).toBe("");
  });

  it("does not save on an old proof while the reader shows the source and the file changed", async () => {
    const view = render(<Reader contents={DOC} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "row note" } });
    // The margin is gone (source view) and the table is now inside a code fence; line 6 reads the same.
    const fenced = DOC.replace("# Plan\n\n", "# Plan\n```md\n");
    view.rerender(<Reader contents={fenced} marginKey="source" />);
    await settle();
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();
    fireEvent.keyDown(await composer(), { key: "Enter", ctrlKey: true });
    await settle();
    expect(opened()).toEqual([]);
    expect((await composer()).value).toBe("row note");
  });

  it("proves neither twin after one of two adjacent identical rows is removed; a new pick there inherits neither draft nor recipient", async () => {
    const host = delivery();
    const twin = DOC.replace("| Test | Grace |", "| Test | Grace |\n| Test | Grace |");
    const view = render(<Reader contents={twin} delivery={host} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "for first only" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L7)" }));
    fireEvent.change(await composer(), { target: { value: "for second only" } });
    await chooseWorker();
    view.rerender(<Reader contents={DOC} delivery={host} />);
    await remeasure();
    await settle();
    // The second pick (open) is refused, its words kept.
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();
    expect((await composer()).value).toBe("for second only @bot ");
    fireEvent.keyDown(await composer(), { key: "Enter", ctrlKey: true });
    await settle();
    expect(opened()).toEqual([]);
    // The surviving row picked again: a new pick, neither old draft nor the chosen recipient.
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L6)" }));
    expect((await composer()).value).toBe("");
    expect((await screen.findByRole("button", { name: "Send to triage" })).getAttribute("title") ?? "").not.toMatch(NO_JOIN);
  });

  it("retires a reader's picks when its comments owner is replaced; a new pick there saves", async () => {
    const view = render(<Reader contents={DOC} />);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this row (L6)" }));
    view.rerender(<Reader contents={DOC} portKey="replaced" />);
    await settle();
    fireEvent.change(await composer(), { target: { value: "after the owner changed" } });
    expect(screen.getByRole("img", { name: CODE_LINE_REFUSALS.changed })).toBeTruthy();
    fireEvent.keyDown(await composer(), { key: "Enter", ctrlKey: true });
    await settle();
    expect(opened()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Comment on this row (L6)" }));
    fireEvent.change(await composer(), { target: { value: "picked again" } });
    fireEvent.click(save());
    await waitFor(() => expect(opened()).toHaveLength(1));
    expect(opened()[0]!.args.subject).toMatchObject({ startLine: 6, endLine: 6, anchor: "| Test | Grace |" });
  });
});

describe("a table told from its container by its own source span", () => {
  it("stores a table thread and a whole-quote thread with different kinds when a quote holds only a table", async () => {
    const quote = ["> | Key | Value |", "> | --- | --- |", "> | Apple | Red |", "> | Pear | Green |"].join("\n");
    const view = render(<Reader contents={quote} />);
    await chooseRows("Comment on this header row (L1)", "Comment on this row (L4)");
    fireEvent.change(await composer(), { target: { value: "The table" } });
    fireEvent.click(save());
    await waitFor(() => expect(opened()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Comment on this quote (L1–4)" }));
    fireEvent.change(await composer(), { target: { value: "The quote" } });
    fireEvent.click(save());
    await waitFor(() => expect(opened()).toHaveLength(2));
    expect(opened().map((call) => (call.args.subject as { block: string }).block)).toEqual(["table", "blockquote"]);
    // Opened again (this harness hears no change events): each shows on its own
    // mark, and its panel holds only its own thread.
    view.unmount();
    render(<Reader contents={quote} />);
    const table = await screen.findByRole("button", { name: /^1 comment on this table \(L1–4\)/ });
    const whole = await screen.findByRole("button", { name: /^1 comment on this quote \(L1–4\)/ });
    fireEvent.click(table);
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(1));
    expect(panel.textContent).toContain("The table");
    fireEvent.click(whole);
    await waitFor(() => expect(within(panel).getAllByRole("article")).toHaveLength(1));
    await waitFor(() => expect(panel.textContent).toContain("The quote"));
  });

  it("keeps a list that holds only a table apart from that table", async () => {
    const list = ["- | Key | Value |", "  | --- | --- |", "  | Apple | Red |"].join("\n");
    const onFocus = vi.fn();
    render(<Reader contents={list} onFocus={onFocus} />);
    await chooseRows("Comment on this header row (L1)", "Comment on this row (L3)");
    expect(onFocus.mock.lastCall![0]).toEqual(expect.objectContaining({
      block: expect.objectContaining({ start: 1, end: 3, kind: "table", inner: true }),
    }));
    expect(screen.getByRole("button", { name: "Comment on this list (L1–3)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Comment on this table (L1–3)" })).toBeTruthy();
  });

  it("gives a table with no body rows one table control spanning its delimiter, alone or in a quote", async () => {
    const view = render(<Reader contents={["| A | B |", "| - | - |", "", "Done."].join("\n")} />);
    expect(await screen.findByRole("button", { name: "Comment on this header row (L1)" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Comment on this table/ }).map((button) => button.getAttribute("aria-label")))
      .toEqual(["Comment on this table (L1–2)"]);
    view.unmount();
    render(<Reader contents={["> | A | B |", "> | - | - |", "", "Done."].join("\n")} />);
    expect(await screen.findByRole("button", { name: "Comment on this table (L1–2)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Comment on this quote (L1–2)" })).toBeTruthy();
  });
});
