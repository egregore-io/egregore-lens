// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentEntryView,
  CommentFileOwnershipView,
  CommentFileOwnerView,
  CommentThreadView,
  DeliveringCommentsPort,
} from "@/ports/comments/CommentsPort";
import type { ParsedPage } from "../pageFormat/types";
import { pageCommentBlocks, type PageCommentBlock } from "./pageCommentBlocks";
import {
  PageCommentBlockFrame,
  PageCommentsLayer,
  PageCommentsProvider,
  PageOwnerChip,
  usePageCommentsContext,
} from "./PageComments";

afterEach(cleanup);

const PATH = "/home/user/project/.nerve/briefs/close-brief.md";
const SOURCE = [
  "---",
  "author: Planner",
  "---",
  "",
  "# Close brief",
  "",
  "Five tickets close today. One needs your word.",
  "",
  '<TicketClose id="T-603" allowNote>',
  "  <MessagePM />",
  "</TicketClose>",
  "",
].join("\n");
const PAGE: ParsedPage = {
  frontmatter: { author: "Planner", plugins: [], raw: {} },
  bodyStartLine: 4,
  nodes: [
    { type: "markdown", markdown: "", range: { startLine: 4, endLine: 8 } },
    { type: "component", tag: "TicketClose", props: { id: "T-603" }, children: [], range: { startLine: 9, endLine: 11 }, selfClosing: false },
  ],
};
const BLOCKS: PageCommentBlock[] = pageCommentBlocks(PAGE, SOURCE.split("\n"));

function target(name: string): CommentDeliveryTarget {
  return {
    linkId: `link-${name}`,
    label: name,
    recipient: { projectId: "proj-1", kind: "nexus_agent", source: "http://127.0.0.1:8788", targetId: `a_${name}` },
    state: "online",
  };
}
const COORDINATOR = target("triage");
const SCRIBE = target("Planner");
const DESIGNER = target("pilot");

function threadOn(alias: string, start: number, end: number): CommentThreadView {
  return {
    id: `id-${alias}`,
    alias,
    state: "open",
    title: null,
    subjectAlias: null,
    projectId: "proj-1",
    entryCount: 1,
    createdAt: 1,
    closedAt: null,
    location: {
      path: PATH,
      startLine: start,
      endLine: end,
      placedStartLine: start,
      placedEndLine: end,
      block: "paragraph",
      anchor: "anchor",
      state: "placed",
      changeAlias: null,
    },
  };
}

function draft(thread: CommentThreadView, body: string): CommentEntryView {
  return {
    id: `entry-${thread.id}`,
    alias: `${thread.alias}#1`,
    threadId: thread.id,
    number: 1,
    author: { kind: "user", label: "Host" },
    provenance: "local",
    body,
    createdAt: thread.createdAt,
    delivery: [],
  };
}

function setup({
  owner = null,
  threads = [],
  enabled = true,
  author = "Planner",
  targets = [COORDINATOR, SCRIBE, DESIGNER],
  withChip = true,
  pageAuthor,
  withProbe = false,
  legacyOwner = null,
  readRevision,
}: {
  owner?: CommentFileOwnerView | null;
  threads?: CommentThreadView[];
  enabled?: boolean;
  /** The page's header `author:`; the backend lets it stand in while no owner was ever set. */
  author?: string | null;
  targets?: CommentDeliveryTarget[];
  withChip?: boolean;
  /** The header author of the revision the page shows (undefined: not checked). */
  pageAuthor?: string | null;
  /** Draws what the comment panel would route by (its delivery's default recipient). */
  withProbe?: boolean;
  /** A legacy `.mockup-owner` sidecar, read after the header author (source mockup_owner). */
  legacyOwner?: string | null;
  readRevision?: () => Promise<string | null>;
}) {
  // Mirrors comments.file_owner_get: the stored owner, else the header author
  // while no owner was ever set; a cleared owner (tombstone) reads none.
  let stored: CommentFileOwnerView | null | "cleared" | undefined = owner ?? undefined;
  const read = (): CommentFileOwnershipView => {
    const base = { path: PATH, storageKind: "record" as const, projectId: "proj-1" };
    if (stored === "cleared") return { ...base, owner: null, source: "none" };
    if (stored) return { ...base, owner: stored, source: "record" };
    if (author) return { ...base, owner: { kind: "agent", id: author, label: author, recipient: null }, source: "page_author" };
    if (legacyOwner) return { ...base, owner: { kind: "agent", id: legacyOwner, label: legacyOwner, recipient: null }, source: "mockup_owner" };
    return { ...base, owner: null, source: "none" };
  };
  let ownership = read();
  const pages = threads.map((thread) => ({ thread, entries: [draft(thread, `Note on ${thread.alias}`)], olderEntries: null }));
  const unsent = pages.map(({ thread, entries }) => ({ thread, entry: entries[0] }));
  const port: DeliveringCommentsPort = {
    subjectKey: () => `file:${PATH}`,
    listThreads: vi.fn(async () => ({ threads: pages, olderThreads: null })),
    listEntries: vi.fn(async (threadId: string) => ({ threadId, entries: [], olderEntries: null })),
    openThread: vi.fn(),
    appendComment: vi.fn(),
    closeThread: vi.fn(),
    reopenThread: vi.fn(),
    listRecipients: vi.fn(async () => []),
    listRecipientContext: vi.fn(async () => ({ recipients: [], repliers: [] })),
    addRecipient: vi.fn(async (threadId, recipient) => ({
      id: `rec-${threadId}`,
      projectId: recipient.projectId,
      kind: recipient.kind,
      source: recipient.source,
      targetId: recipient.targetId,
      label: recipient.targetId,
      removed: false,
    })),
    removeRecipient: vi.fn(),
    addressEntry: vi.fn(async (entryId, recipients) => ({
      entryId,
      entryAlias: `${entryId}#1`,
      replayed: false,
      recipients: [
        {
          snapshotId: `snap-${entryId}`,
          recipient: ownership.owner?.recipient ?? COORDINATOR.recipient,
          label: recipients[0].label,
          deliveryState: null,
          message: JSON.stringify({ payload: { at: PATH } }),
        },
      ],
    })),
    recordReceipt: vi.fn(async () => undefined),
    observeFile: vi.fn(async () => ({ path: PATH, tracked: true, exists: true, changed: false, change: null, projectId: "proj-1" })),
    getFileOwner: vi.fn(async () => (ownership = read())),
    setFileOwner: vi.fn(async (_path, next) => {
      stored = next ?? "cleared";
      return (ownership = read());
    }),
    listFileUnsent: vi.fn(async () => unsent),
    subscribe: () => () => undefined,
  };
  const send = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted" as const, providerId: "nexus", messageId: "message-1" }));
  const delivery: CommentDelivery = {
    targets,
    projectManagerLinkId: DESIGNER.linkId,
    ownerLinkId: null,
    unavailableReason: null,
    send,
  };
  // The revision the page shows (showRevision swaps it, as a same-page refresh does).
  let shownSource = SOURCE;
  let shownAuthor = pageAuthor;
  const page = () => (
    <PageCommentsProvider
      pagePath={PATH}
      projectId="proj-1"
      source={shownSource}
      blocks={BLOCKS}
      enabled={enabled}
      port={port}
      delivery={delivery}
      pageAuthor={shownAuthor}
      readRevision={readRevision}
    >
      {withChip ? <PageOwnerChip /> : null}
      {withProbe ? <PanelDeliveryProbe /> : null}
      <PageCommentsLayer>
        {BLOCKS.map((block) => (
          <PageCommentBlockFrame key={block.id} blockId={block.id}>
            <p>{block.kind === "component" ? "Ticket T-603" : "Five tickets close today. One needs your word."}</p>
          </PageCommentBlockFrame>
        ))}
      </PageCommentsLayer>
    </PageCommentsProvider>
  );
  const view = render(page());
  /** The same open page shows a new revision of its file (header author included). */
  const showRevision = (source: string, author: string | null | undefined) => {
    shownSource = source;
    shownAuthor = author;
    view.rerender(page());
  };
  /** Leave the page and open it again (a new visit, same backend). */
  const reopen = () => {
    view.unmount();
    return render(page());
  };
  return { port, send, view, reopen, showRevision };
}

/** The comment panel's delivery as the page hands it over: its default recipient. */
function PanelDeliveryProbe() {
  const controller = usePageCommentsContext();
  const panel = controller?.panelDelivery ?? null;
  return (
    <span
      data-testid="panel-delivery"
      data-settled={controller?.ownership.ownership ? "true" : "false"}
      data-asker={panel?.ownerLinkId ?? ""}
      data-pm={panel?.projectManagerLinkId ?? ""}
    />
  );
}

const AGENT_COORDINATOR: CommentFileOwnerView = { kind: "agent", id: "triage", label: "triage", recipient: COORDINATOR.recipient };
const OPERATOR: CommentFileOwnerView = { kind: "human", id: "host", label: "Host", recipient: null };

describe("page owner chip (C-056)", () => {
  it("shows the file owner, not the frontmatter author, when the file has one", async () => {
    setup({ owner: AGENT_COORDINATOR });
    expect(await screen.findByRole("button", { name: "File owner: @triage" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "File owner: @Planner" })).toBeNull();
  });

  it("shows the frontmatter author the same way while the file has no owner", async () => {
    const { view } = setup({});
    expect(await screen.findByRole("button", { name: "File owner: @Planner" })).toBeTruthy();
    expect(view.container.querySelector('[data-owner-source="author"]')).toBeTruthy();
  });

  it("shows Unassigned after the person clears the owner, without bringing the author back", async () => {
    const { port } = setup({});
    fireEvent.click(await screen.findByRole("button", { name: "File owner: @Planner" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Unassigned/ }));
    await waitFor(() => expect(port.setFileOwner).toHaveBeenCalledWith(PATH, null));
    expect(await screen.findByRole("button", { name: "File owner: Unassigned" })).toBeTruthy();
  });

  it("keeps Unassigned when the page is opened again: a cleared owner is not a page never given one", async () => {
    const { port, reopen } = setup({});
    fireEvent.click(await screen.findByRole("button", { name: "File owner: @Planner" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Unassigned/ }));
    await waitFor(() => expect(port.setFileOwner).toHaveBeenCalledWith(PATH, null));
    const again = reopen();
    expect(await screen.findByRole("button", { name: "File owner: Unassigned" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "File owner: @Planner" })).toBeNull();
    expect(again.container.querySelector('[data-owner-source="none"]')).toBeTruthy();
  });

  it("says the owner comes from the page's author while the author stands in", async () => {
    setup({});
    const chip = await screen.findByRole("button", { name: "File owner: @Planner" });
    expect(chip.getAttribute("title")).toContain("From the page's author line");
    expect(chip.getAttribute("title")).not.toContain("No owner assigned");
  });
});

describe("comments on page parts (C-057)", () => {
  it("puts a comment button on each part with the count of comments on it, and opens the panel on it", async () => {
    setup({ owner: AGENT_COORDINATOR, threads: [threadOn("TH-1", 9, 11), threadOn("TH-2", 9, 11)] });
    const counted = await screen.findByRole("button", { name: "2 comments here" });
    expect(screen.getByRole("button", { name: "Comment here" })).toBeTruthy();
    fireEvent.click(counted);
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    expect(within(panel).getByText("L9–11")).toBeTruthy();
  });

  it("offers Comment on selected words and opens the panel on them with the words quoted", async () => {
    const { view } = setup({ owner: AGENT_COORDINATOR });
    await screen.findAllByRole("button", { name: "Comment here" });
    const words = view.container.querySelector('[data-page-block-id="page-block-0"] p')!.firstChild!;
    const range = document.createRange();
    range.setStart(words, 30);
    range.setEnd(words, 45);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.mouseUp(view.container.querySelector(".lens-page-comments-body")!);
    fireEvent.click(await screen.findByRole("button", { name: "Comment" }));
    const panel = await screen.findByRole("complementary", { name: "File comments" });
    expect(within(panel).getByText("L7")).toBeTruthy();
    expect(panel.querySelector("q")?.textContent).toBe("needs your word");
  });

  it("draws no comment buttons or drafts bar where the template turns comments off, but keeps the owner chip", async () => {
    setup({ owner: AGENT_COORDINATOR, enabled: false });
    expect(await screen.findByRole("button", { name: "File owner: @triage" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Comment here|comments here/ })).toBeNull();
    expect(screen.queryByLabelText("Draft comments on this page")).toBeNull();
  });
});

describe("drafts to the owner (C-058)", () => {
  const two = () => [threadOn("TH-1", 9, 11), threadOn("TH-2", 7, 7)];

  it("sends N drafts to the agent owner with one receipt per comment", async () => {
    const { send, port } = setup({ owner: AGENT_COORDINATOR, threads: two() });
    expect(await screen.findByText("2 draft comments on this page")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Send 2 comments to @triage" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[0][0]).toBe(COORDINATOR);
    expect(port.addressEntry).toHaveBeenCalledTimes(2);
  });

  it("saves the drafts here when the owner is Operator, and pings nobody", async () => {
    const { send } = setup({ owner: OPERATOR, threads: two() });
    fireEvent.click(await screen.findByRole("button", { name: "Save 2 notes for Host" }));
    expect(await screen.findByText("Saved 2 local notes")).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
  });

  it("asks for an owner when there is none: Assign PM or pick one", async () => {
    const { send } = setup({ threads: two(), author: null, withChip: false });
    expect(await screen.findByRole("button", { name: "Assign PM @pilot" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Pick owner to send 2 comments" }));
    expect(await screen.findByLabelText("Change file owner")).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
  });

  it("sending to the author shown as owner makes them the owner first, then sends each comment", async () => {
    const { send, port } = setup({ threads: two() });
    fireEvent.click(await screen.findByRole("button", { name: "Send 2 comments to @Planner" }));
    await waitFor(() =>
      expect(port.setFileOwner).toHaveBeenCalledWith(PATH, {
        kind: "agent",
        id: "Planner",
        label: "Planner",
        recipient: SCRIBE.recipient,
      }),
    );
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[0][0]).toBe(SCRIBE);
  });

  it("never adopts or sends to an author the shown revision no longer names", async () => {
    // The backend still reads Visitor; the page on screen now says `author: Ari`.
    const { send, port } = setup({ threads: two(), pageAuthor: "Ari" });
    await waitFor(() => expect(port.getFileOwner).toHaveBeenCalled());
    await screen.findByText(/2 draft comments on this page/);
    expect(screen.queryByRole("button", { name: "Send 2 comments to @Planner" })).toBeNull();
    expect(screen.queryByRole("button", { name: "File owner: @Planner" })).toBeNull();
    expect(port.setFileOwner).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("the comment panel never defaults to an author the shown revision no longer names", async () => {
    // Reviewer, hold 3 finding 3: the backend still reads Visitor (its re-read is held); the page says Ari.
    setup({ pageAuthor: "Ari", withProbe: true });
    const probe = await screen.findByTestId("panel-delivery");
    await waitFor(() => expect(probe.getAttribute("data-settled")).toBe("true"));
    expect(probe.getAttribute("data-asker")).toBe("");
    expect(probe.getAttribute("data-pm")).toBe("");
  });

  it("the comment panel defaults to the author while the shown revision names them", async () => {
    setup({ pageAuthor: "Planner", withProbe: true });
    const probe = await screen.findByTestId("panel-delivery");
    await waitFor(() => expect(probe.getAttribute("data-asker")).toBe(SCRIBE.linkId));
  });

  // Reviewer, hold 4 finding 2: a cached legacy owner (no header author, .mockup-owner Visitor)
  // is no default on a new revision naming Ari while the owner re-read is out or failed.
  for (const reread of ["pending", "failed", "succeeds"] as const) {
    it(`a cached .mockup-owner is no default on a new revision naming an author when its re-read ${reread === "succeeds" ? "returns the sidecar again" : `is ${reread}`}`, async () => {
      const { port, showRevision } = setup({ author: null, legacyOwner: "Planner", pageAuthor: null, withProbe: true });
      const probe = await screen.findByTestId("panel-delivery");
      await waitFor(() => expect(probe.getAttribute("data-asker")).toBe(SCRIBE.linkId));
      expect(await screen.findByRole("button", { name: "File owner: @Planner" })).toBeTruthy();
      // Reviewer, hold 5: the re-read succeeds but reads a disk with no author, so the
      // backend answers the sidecar again, stamped for the revision naming Ari.
      const sidecar: CommentFileOwnershipView = {
        path: PATH,
        storageKind: "record",
        projectId: "proj-1",
        owner: { kind: "agent", id: "Planner", label: "Planner", recipient: null },
        source: "mockup_owner",
      };
      const readsBefore = vi.mocked(port.getFileOwner!).mock.calls.length;
      vi.mocked(port.getFileOwner!).mockImplementation(
        reread === "pending"
          ? () => new Promise(() => undefined)
          : reread === "failed"
            ? async () => {
                throw new Error("owner read failed");
              }
            : async () => sidecar,
      );
      showRevision(SOURCE.replace("author: Planner", "author: Ari"), "Ari");
      if (reread === "succeeds") {
        await waitFor(() => expect(vi.mocked(port.getFileOwner!).mock.calls.length).toBeGreaterThan(readsBefore));
      }
      await waitFor(() => expect(probe.getAttribute("data-asker")).toBe(""));
      expect(probe.getAttribute("data-pm")).toBe("");
      expect(screen.queryByRole("button", { name: "File owner: @Planner" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Send .* to @Planner/ })).toBeNull();
    });
  }

  it("a stored owner stays the default across a new revision", async () => {
    const { showRevision } = setup({ owner: AGENT_COORDINATOR, withProbe: true });
    const probe = await screen.findByTestId("panel-delivery");
    await waitFor(() => expect(probe.getAttribute("data-asker")).toBe(COORDINATOR.linkId));
    showRevision(SOURCE.replace("author: Planner", "author: Ari"), "Ari");
    expect(probe.getAttribute("data-asker")).toBe(COORDINATOR.linkId);
  });
});

describe("page review notes", () => {
  async function add(message: string, index: number) {
    fireEvent.click(screen.getAllByRole("button", {name:"Comment here"})[index]!);
    fireEvent.change(await screen.findByLabelText("Review note"), {target:{value:message}});
    fireEvent.click(screen.getByRole("button", {name:"Add to review"}));
  }

  it("sends a review together, preserving the failed note without duplicating a delivered one", async () => {
    const {send, port} = setup({owner:AGENT_COORDINATOR, readRevision:async () => SOURCE});
    const a = threadOn("TH-1",5,7), b = threadOn("TH-2",9,11);
    vi.mocked(port.openThread).mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    vi.mocked(port.appendComment).mockResolvedValueOnce(draft(a,"First")).mockResolvedValueOnce(draft(b,"Second"));
    send.mockResolvedValueOnce({status:"accepted",providerId:"nexus",messageId:"one"})
      .mockResolvedValueOnce({status:"refused",reason:"Peer unreachable"});
    await screen.findByText(/Triage/i);
    await add("First",0);
    await add("Second",1);
    expect(port.appendComment).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"Send 2 together"}));
    await screen.findByText(/Peer unreachable/);
    fireEvent.click(screen.getByRole("button",{name:"Retry unsent"}));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(port.appendComment).toHaveBeenCalledTimes(2);
    expect(vi.mocked(port.addressEntry!).mock.calls.map(call => call[0]))
      .toEqual(["entry-"+a.id,"entry-"+b.id,"entry-"+b.id]);
  });

  it("refuses to move a draft to a different saved revision and allows discard", async () => {
    const {port} = setup({owner:AGENT_COORDINATOR, readRevision:async () => "Different"});
    await screen.findByText(/Triage/i);
    await add("On this part",0);
    fireEvent.click(screen.getByRole("button",{name:"Send 1 together"}));
    await screen.findByText(/page changed/i);
    expect(port.openThread).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"Discard"}));
    expect(screen.queryByText("On this part")).toBeNull();
  });

  it("keeps a staged inline note with humanized copy and retries after a bridge busy failure", async () => {
    const readRevision = vi.fn()
      .mockRejectedValueOnce(new Error("Electron bridge is busy (invoke queue capacity exceeded)"))
      .mockResolvedValueOnce(SOURCE);
    const {port} = setup({author:null, readRevision});
    const thread = threadOn("TH-55", 5, 7);
    const entry = draft(thread, "Keep this inline note across busy boot");
    vi.mocked(port.openThread).mockResolvedValueOnce(thread);
    vi.mocked(port.appendComment).mockResolvedValueOnce(entry);

    fireEvent.click(screen.getAllByRole("button",{name:"Comment here"})[0]!);
    fireEvent.change(await screen.findByLabelText("Review note"), {target:{value:entry.body}});
    fireEvent.click(screen.getByRole("button", { name: "Recipient" }));
    fireEvent.click(await screen.findByRole("option", { name: "Save here only" }));
    fireEvent.click(screen.getByRole("button",{name:"Add to review"}));
    fireEvent.click(screen.getByRole("button",{name:"Save here"}));

    await screen.findByText("Lens is busy right now. Please try again in a moment.");
    expect(screen.queryByText(/invoke queue capacity exceeded/i)).toBeNull();
    expect(screen.getByText(entry.body)).toBeTruthy();
    expect(port.openThread).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button",{name:"Retry unsent"}));
    await waitFor(() => expect(port.openThread).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(port.appendComment).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("button",{name:"Retry unsent"})).toBeNull());
  });
});

describe("reading saved local page notes", () => {
  it("keeps an unsent note readable on the page and opens its exact thread without sending", async () => {
    const note = threadOn("TH-42", 9, 11);
    const {send} = setup({author:null,threads:[note],readRevision:async () => SOURCE});
    const saved = await screen.findByRole("region",{name:"Saved on this page"});
    await waitFor(() => expect(saved.textContent).toContain("Note on TH-42"));
    expect(within(saved).getByText(/Nobody has been notified/)).toBeTruthy();
    expect(within(saved).getByText(/Choose an owner to send later/)).toBeTruthy();
    fireEvent.click(within(saved).getByRole("button",{name:"Open thread TH-42"}));
    expect(await screen.findByRole("complementary",{name:/comments/i})).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps local notes unsent even when an agent is already assigned until explicitly sent", async () => {
    const thread = threadOn("TH-43", 9, 11);
    const {send,port} = setup({owner:AGENT_COORDINATOR, threads:[thread], readRevision:async () => SOURCE});
    const saved = await screen.findByRole("region",{name:"Saved on this page"});
    await waitFor(() => expect(saved.textContent).toContain("Note on TH-43"));
    const button = await screen.findByRole("button",{name:"Send 1 comment to @triage"});
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0]).toBe(COORDINATOR);
    expect(vi.mocked(port.addressEntry!).mock.calls[0]![0]).toBe("entry-"+thread.id);
    expect(port.appendComment).not.toHaveBeenCalled();
  });

  it("saves an unassigned review locally without notifying anyone", async () => {
    const {send,port} = setup({author:null,readRevision:async () => SOURCE});
    const thread = threadOn("TH-41", 5, 7);
    const entry = draft(thread,"This is a private review note.");
    vi.mocked(port.openThread).mockResolvedValue(thread);
    vi.mocked(port.appendComment).mockImplementation(async () => {
      vi.mocked(port.listFileUnsent!).mockResolvedValue([{thread,entry}]);
      vi.mocked(port.listThreads).mockResolvedValue({
        threads:[{thread,entries:[entry],olderEntries:null}],olderThreads:null,
      });
      return entry;
    });
    fireEvent.click(screen.getAllByRole("button",{name:"Comment here"})[0]!);
    fireEvent.change(screen.getByLabelText("Review note"),{target:{value:entry.body}});
    fireEvent.click(screen.getByRole("button", { name: "Recipient" }));
    fireEvent.click(await screen.findByRole("option", { name: "Save here only" }));
    fireEvent.click(screen.getByRole("button",{name:"Add to review"}));
    fireEvent.click(screen.getByRole("button",{name:"Save here"}));
    const saved = await screen.findByRole("region",{name:"Saved on this page"});
    expect(within(saved).getByText(entry.body)).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
    expect(port.addressEntry).not.toHaveBeenCalled();
    expect(await screen.findByRole("button",{name:"Pick owner to send 1 comment"})).toBeTruthy();
  });
});
