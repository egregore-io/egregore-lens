// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
  act,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReviewFile, ReviewMark } from "@/runtime/types/reviews";
import type { ReviewCanvasRenderProps } from "./reviewTypes";
import { fileOwnerRecipient, type CommentsChange, type CommentRecipientView } from "@/ports/comments/CommentsPort";
import { addressingPort, nexusSend, rosterAgent } from "./reviewSendTestKit";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { FileReviewHost } from "./FileReviewHost";

const fixture = vi.hoisted(() => {
  const review = {
    open: vi.fn(),
    content: vi.fn(),
    note: vi.fn(),
    edit: vi.fn(),
    keep: vi.fn(),
    remove: vi.fn(),
    sendEntry: vi.fn(),
  };
  const port = {
    subscribe: vi.fn(),
    appendComment: vi.fn(),
    listRecipients: vi.fn(async (_id: string): Promise<CommentRecipientView[]> => []),
    closeThread: vi.fn(),
    reopenThread: vi.fn(),
    addressEntry: vi.fn(),
    recordReceipt: vi.fn(),
  };
  const target: CommentDeliveryTarget = {
    linkId: "link-a",
    label: "Triage",
    state: "online",
    recipient: { projectId: "p", kind: "agent", source: "test", targetId: "a" },
  };
  const delivery = {
    projectManagerLinkId: "link-a",
    targets: [target],
    loading: false,
    unavailableReason: null,
  };
  return {
    review,
    runtime: { comments: { review } },
    port,
    target,
    delivery,
    projectDeliveryFor: vi.fn<(_projectId: string | null) => CommentDelivery | undefined>(),
  };
});
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => fixture.runtime }));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({
  useRuntimeCommentsPort: () => fixture.port,
}));
vi.mock("@/stores/extensions/commentDelivery", () => ({
  useProjectCommentDelivery: ({ projectId }: { projectId: string | null }) => fixture.projectDeliveryFor(projectId) ?? fixture.delivery,
}));
vi.mock("../useFileReaderComments", () => ({
  useActiveProjectId: () => "p",
  fileCommentProjectId: ({
    fileProjectId,
    activeProjectId,
  }: {
    fileProjectId: string | null;
    activeProjectId: string | null;
  }) => fileProjectId ?? activeProjectId,
}));
vi.mock("./ReviewPages", () => ({
  ReviewPages: (p: ReviewCanvasRenderProps & { dataUrl: string; kind: string }) => p.kind === "html" ? (
    <div className="review-page-scroll">
      <div className="review-sheet-html">
        <img className="review-page-source" alt="Mock-up page" src={p.dataUrl} />
        <span>{p.dataUrl}</span>
        {p.notes.map((note) => <button key={note.id} data-review-pin={note.id}>{note.number}</button>)}
      </div>
      {p.card}
    </div>
  ) : (
    <div>
      <span>{p.dataUrl}</span>
      <button
        onClick={() =>
          p.onAnchor({ page: 1, x: 0.2, y: 0.3, width: 0.1, height: 0.2 })
        }
      >
        Pick area
      </button>
      {p.card}
    </div>
  ),
}));
const doc = (path = "/sample.pdf"): ReviewFile => ({
  path,
  project_id: "p",
  versions: [
    {
      number: 1,
      hash: "h1",
      source_hash: "h1",
      author: "File",
      created_at: 1,
      edits: [],
      texts: {},
    },
  ],
  marks: [],
  suggestions: [],
  sidecar_error: null,
  created_thread_id: null,
});
function mark(): ReviewMark {
  return {
    number: 1,
    thread: { id: "thread", state: "open", project_id: "p" },
    entries: [
      {
        id: "entry",
        number: 1,
        thread_id: "thread",
        kind: "note",
        source: "local_user",
        author: { type: "user", id: "op", label: "Host" },
        body: "Align here",
        created_at: Date.now(),
        recipients: [],
      },
    ],
    version: 1,
    page: 1,
    rect: [0, 0.1, 0.2, 0.3],
    key: null,
    quote: null,
    kept_version: null,
    addressed_version: null,
    sent: false,
    working: false,
    agent: null,
  } as unknown as ReviewMark;
}
let emit: (change: CommentsChange) => void;
/** The saved text of each entry, as the store's message for it. */
const entryText = new Map<string, string>();
/** slice 1: the page's one Send control. */
const sendIsland = () => screen.findByRole("group", { name: "Send waiting notes" });
const open = (path = "/sample.pdf") => (
  <FileReviewHost path={path} kind="pdf" projectRoot="/repo" />
);
beforeEach(() => {
  vi.resetAllMocks();
  fixture.port.subscribe.mockImplementation((cb) => {
    emit = cb;
    return () => {};
  });
  fixture.review.open.mockImplementation(async (path) => doc(path));
  fixture.review.content.mockImplementation(async (_path, n) => ({
    data_url: "bytes-" + n,
  }));
  // The store's addressEntry hands back each recipient's message: the comment's text.
  const kit = addressingPort((entryId) => entryText.get(entryId) ?? `comment ${entryId}`);
  fixture.port.addressEntry.mockImplementation(kit.addressEntry);
  fixture.port.recordReceipt.mockImplementation(kit.recordReceipt);
  entryText.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("reads immutable bytes and sends the selected region and exact version to the real note command", async () => {
  const updated = { ...doc(), marks: [mark()], created_thread_id: "thread" };
  fixture.review.note.mockResolvedValue(updated);
  render(open());
  await screen.findByText("bytes-1");
  fireEvent.click(screen.getByText("Pick area"));
  const input = screen.getByRole("textbox", { name: /what should change/i });
  fireEvent.change(input, { target: { value: "Align here" } });
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() =>
    expect(fixture.review.note).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/sample.pdf",
        version: 1,
        page: 1,
        rect: [0.2, 0.3, 0.1, 0.2],
        body: "Align here",
      }),
    ),
  );
  expect(fixture.review.note.mock.calls[0]?.[0]).not.toHaveProperty("author");
  expect(await screen.findByRole("textbox", { name: "Reply" })).toBeTruthy();
});

it("refreshes matching real discussion events and keeps an explicitly selected historical rendition", async () => {
  let value = doc();
  fixture.review.open.mockImplementation(async () => value);
  render(open());
  await screen.findByText("bytes-1");
  value = {
    ...value,
    versions: [
      ...value.versions,
      {
        ...value.versions[0],
        number: 2,
        hash: "h2",
        source_hash: "h2",
        author: "Agent",
      },
    ],
  };
  await act(async () =>
    emit({
      threadId: null,
      subjectKind: "file_mark",
      subjectKey: value.path,
      change: "reply",
    }),
  );
  await screen.findByText("bytes-2");
  fireEvent.click(screen.getByRole("button", { name: "v1" }));
  await screen.findByText("bytes-1");
  value = {
    ...value,
    versions: [
      ...value.versions,
      { ...value.versions[1], number: 3, hash: "h3", source_hash: "h3" },
    ],
  };
  await act(async () =>
    emit({
      threadId: null,
      subjectKind: "file_mark",
      subjectKey: value.path,
      change: "reply",
    }),
  );
  await screen.findByRole("button", { name: "v3" });
  expect(screen.getByText("bytes-1")).toBeTruthy();
});


const source = "http://127.0.0.1:8765";

function htmlOwner(agentId: string, label: string, state: CommentDeliveryTarget["state"] = "online"): CommentDeliveryTarget {
  const direct = { providerId: "lens.nexus", gatewayUrl: source, agentId, node: null };
  return { linkId: agentId, recipient: fileOwnerRecipient(direct), label, state, direct };
}

function htmlDelivery(targets: readonly CommentDeliveryTarget[], rosterTargets: readonly CommentDeliveryTarget[] = []): CommentDelivery {
  return {
    targets, rosterTargets, projectManagerLinkId: null, ownerLinkId: null,
    unavailableReason: null,
    send: vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "fixture-accepted" })),
  };
}

function namedMark(threadId: string, entryId: string, projectId: string | null, number: number, body: string) {
  const stored = mark();
  stored.thread = { ...stored.thread, id: threadId, project_id: projectId };
  stored.entries[0] = { ...stored.entries[0], id: entryId, thread_id: threadId, body };
  stored.number = number;
  entryText.set(entryId, body);
  return stored;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

async function setHtmlViewport(container: HTMLElement, ...ids: string[]) {
  const image = await screen.findByRole("img", { name: "Mock-up page" });
  Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 480 } });
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(700);
  const rect = (selector: string, bounds: DOMRect) => {
    vi.spyOn(container.querySelector<HTMLElement>(selector)!, "getBoundingClientRect").mockReturnValue(bounds);
  };
  rect(".review-page-scroll", new DOMRect(20, 80, 480, 400));
  rect(".review-sheet-html", new DOMRect(30, 100, 470, 800));
  ids.forEach((id, i) => rect(`[data-review-pin="${id}"]`, new DOMRect(60, 115 + i * 40, 20, 20)));
}

/**
 * A standalone HTML file whose owner is `owner`, with `notes` waiting, and Nexus's DM `send`.
 * `capture` is the screenshot bridge: sends never call it.
 */
function standaloneHtml(path: string, owner: CommentDeliveryTarget | null, notes: ReviewMark[], delivery: CommentDelivery) {
  const file = { ...doc(path), project_id: null, marks: notes };
  fixture.review.open.mockImplementation(async () => file);
  fixture.review.sendEntry.mockImplementation(async (_path: string, threadId: string) =>
    file.marks.find((m) => m.thread.id === threadId)!.entries.at(-1)!);
  const capture = vi.fn(async () => ({ sha256: "a".repeat(64) }));
  vi.stubGlobal("lensElectron", { captureReviewSnapshot: capture });
  const view = (next: CommentDelivery = delivery, target: CommentDeliveryTarget | null = owner) => (
    <FileReviewHost path={path} kind="html" projectRoot={null}
      standaloneAgent={{ path, target, delivery: next, saving: false, selectOwner: vi.fn() }} />
  );
  return { file, capture, view };
}

const sentTo = (send: CommentDelivery["send"]) =>
  (send as ReturnType<typeof vi.fn>).mock.calls.map(([target, message]) => [
    (target as CommentDeliveryTarget).direct?.agentId ?? (target as CommentDeliveryTarget).recipient.targetId,
    (message as { text: string }).text,
  ]);


// Send sends each waiting note to its owner plus the agents its own text
// mentions, resolved at the click; one ordinary Nexus send per recipient, the text only.
it("Files HTML: a waiting note goes to the owner then @worker, one Nexus send each with its text; a note naming the owner goes to the owner once; nothing is captured or attached", async () => {
  const path = "/owned.html";
  const coordinator = htmlOwner("a_triage", "triage");
  const worker = rosterAgent("a_bot", "bot");
  const nexus = nexusSend();
  const delivery = { ...htmlDelivery([coordinator], [worker]), send: nexus.send };
  const notes = [
    namedMark("mark-1", "entry-1", null, 1, "@triage ask @bot to tighten this"),
    namedMark("mark-2", "entry-2", null, 2, "@triage shorter, thanks @triage"),
  ];
  const { capture, view } = standaloneHtml(path, coordinator, notes, delivery);
  const { container } = render(view());
  await setHtmlViewport(container, "mark-1", "mark-2");
  const bar = await sendIsland();
  expect(within(bar).queryByRole("button", { name: "Include screenshot" })).toBeNull();
  fireEvent.click(within(bar).getByRole("button", { name: "Send 2 to triage, bot" }));
  await waitFor(() => expect(nexus.send).toHaveBeenCalledTimes(3));
  expect(sentTo(nexus.send)).toEqual([
    ["a_triage", "@triage ask @bot to tighten this"],
    ["a_bot", "@triage ask @bot to tighten this"],
    ["a_triage", "@triage shorter, thanks @triage"],
  ]);
  expect(fixture.review.sendEntry.mock.calls).toEqual([[path, "mark-1", 1, "entry-1"], [path, "mark-2", 1, "entry-2"]]);
  expect(nexus.calls.every(([, text]) => !/Attachments|snapshot/i.test(text))).toBe(true);
  expect(capture).not.toHaveBeenCalled();
  expect(within(await sendIsland()).getByRole("status").textContent).toBe("Sent to @triage @bot");
});

it("Files HTML: Nexus's error for one recipient is shown in its words, the other is still sent, and there is no Retry", async () => {
  const path = "/refused.html";
  const coordinator = htmlOwner("a_triage", "triage");
  const worker = rosterAgent("a_bot", "bot");
  const nexus = nexusSend({ triage: "Gateway refused: session closed" });
  const delivery = { ...htmlDelivery([coordinator], [worker]), send: nexus.send };
  const { view } = standaloneHtml(path, coordinator, [namedMark("mark-1", "entry-1", null, 1, "@triage and @bot")], delivery);
  render(view());
  fireEvent.click(within(await sendIsland()).getByRole("button", { name: "Send 1 to triage, bot" }));
  const alert = await within(await sendIsland()).findByRole("alert");
  expect(alert.textContent).toBe("Not sent to @triage: Gateway refused: session closed");
  expect(within(await sendIsland()).getByRole("status").textContent).toBe("Sent to @bot");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(nexus.send).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
});

it("Files HTML: an owner id that is not a live agent gets nothing and is said unreachable; the mention still gets it; an unknown @name is not a live agent", async () => {
  const path = "/gone-owner.html";
  const gone = htmlOwner("a_triage", "triage", "unavailable");
  const worker = rosterAgent("a_bot", "bot");
  const nexus = nexusSend();
  const delivery = { ...htmlDelivery([gone], [worker]), send: nexus.send };
  const { view } = standaloneHtml(path, gone, [namedMark("mark-1", "entry-1", null, 1, "@triage @bot fix the label, cc @zed")], delivery);
  render(view());
  fireEvent.click(within(await sendIsland()).getByRole("button", { name: "Send 1 to bot" }));
  await waitFor(() => expect(nexus.send).toHaveBeenCalledTimes(1));
  expect(sentTo(nexus.send)).toEqual([["a_bot", "@triage @bot fix the label, cc @zed"]]);
  const bar = await sendIsland();
  await waitFor(() => expect(within(bar).getAllByRole("alert").map((line) => line.textContent)).toEqual([
    "The owner triage isn't a live agent, so it was not sent to them.",
    "@zed isn't a live agent.",
  ]));
});

it("Files HTML: Send resolves @worker from the delivery current at the click, not the one shown when the note was saved", async () => {
  const path = "/send-time.html";
  const coordinator = htmlOwner("a_triage", "triage");
  const nexus = nexusSend();
  const before = { ...htmlDelivery([coordinator], [rosterAgent("bot-1", "bot")]), send: nexus.send };
  const after = { ...htmlDelivery([coordinator], [rosterAgent("bot-2", "bot")]), send: nexus.send };
  const { view } = standaloneHtml(path, coordinator, [namedMark("mark-1", "entry-1", null, 1, "@triage @bot align")], before);
  const rendered = render(view(before));
  await sendIsland();
  // reviewer is replaced by another agent named reviewer after the note was saved.
  rendered.rerender(view(after));
  fireEvent.click(within(await sendIsland()).getByRole("button", { name: "Send 1 to triage, bot" }));
  await waitFor(() => expect(nexus.send).toHaveBeenCalledTimes(2));
  expect(sentTo(nexus.send).map(([agent]) => agent)).toEqual(["a_triage", "bot-2"]);
});

it("a PDF or image reviewed in Files sends each waiting note to its owner through the simple send", async () => {
  const item = mark();
  item.thread = { ...item.thread, project_id: null };
  entryText.set("entry", "Align here");
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null, marks: [item] });
  fixture.review.sendEntry.mockResolvedValue(item.entries[0]);
  const owner = htmlOwner("a_triage", "Triage");
  const nexus = nexusSend();
  const delivery = { ...htmlDelivery([owner]), send: nexus.send };
  render(<FileReviewHost path="/sample.pdf" kind="pdf" projectRoot="/repo"
    standaloneAgent={{ path: "/sample.pdf", target: owner, delivery, saving: false, selectOwner: vi.fn() }} />);
  await screen.findByText("bytes-1");
  // No footer picker and no Retry: the island is the one Send.
  expect(screen.queryByRole("button", { name: "Choose recipient" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Send to" })).toBeNull();
  fireEvent.click(within(await sendIsland()).getByRole("button", { name: "Send 1 to Triage" }));
  await waitFor(() => expect(nexus.send).toHaveBeenCalledTimes(1));
  expect(fixture.review.sendEntry).toHaveBeenCalledWith("/sample.pdf", "thread", undefined, "entry");
  expect(sentTo(nexus.send)).toEqual([["a_triage", "Align here"]]);
  expect(fixture.port.addressEntry).toHaveBeenCalledExactlyOnceWith("entry", [expect.objectContaining({ label: "Triage" })]);
  expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
});

it("Send again keeps the note on the newest version and then sends it with that version, once", async () => {
  const item = { ...mark(), sent: true, resend: true };
  item.thread = { ...item.thread, project_id: null };
  item.entries = [{ ...item.entries[0], recipients: [{ label: "Triage", recipient: { kind: "nexus-agent", source: "test", target_id: "a_triage" },
    delivery: { state: "accepted_by_bus" } }] }] as never;
  entryText.set("repeat", "Align here");
  const first = { ...doc(), project_id: null, marks: [item] };
  const newest = { ...first, versions: [...first.versions, { ...first.versions[0], number: 2, hash: "h2", source_hash: "h2" }] };
  fixture.review.open.mockResolvedValue(first);
  const steps: unknown[][] = [];
  fixture.review.keep.mockImplementation(async (...args) => { steps.push(["keep", ...args]); return newest; });
  fixture.review.sendEntry.mockImplementation(async (...args) => { steps.push(["send", ...args]); return { ...item.entries[0], id: "repeat" }; });
  const owner = htmlOwner("a_triage", "Triage");
  const nexus = nexusSend();
  const delivery = { ...htmlDelivery([owner]), send: nexus.send };
  render(<FileReviewHost path="/sample.pdf" kind="pdf" projectRoot="/repo"
    standaloneAgent={{ path: "/sample.pdf", target: owner, delivery, saving: false, selectOwner: vi.fn() }} />);
  await screen.findByText("bytes-1");
  fireEvent.click(screen.getByRole("button", { name: /Align here/ }));
  // The file is saved once more right before the click.
  fixture.review.open.mockResolvedValue(newest);
  fireEvent.click(await screen.findByRole("button", { name: "Send again" }));
  await waitFor(() => expect(nexus.send).toHaveBeenCalledTimes(1));
  expect(steps).toEqual([["keep", "/sample.pdf", "thread", 2], ["send", "/sample.pdf", "thread", 2]]);
  expect(sentTo(nexus.send)).toEqual([["a_triage", "Align here"]]);
});

it("on a standalone file, a note kept under a project goes to the file's owner plus whom it mentions, like any other note", async () => {
  const path = "/external.html";
  const owner = htmlOwner("a_box", "Box");
  const nexus = nexusSend();
  const delivery = { ...htmlDelivery([owner]), send: nexus.send };
  const notes = [
    namedMark("old-project-mark", "project-entry", "p", 1, "@Box a note from the linked project"),
    namedMark("standalone", "standalone-entry", null, 2, "@Box new owner note"),
  ];
  const { view } = standaloneHtml(path, owner, notes, delivery);
  render(view());
  fireEvent.click(within(await sendIsland()).getByRole("button", { name: "Send 2 to Box" }));
  await waitFor(() => expect(nexus.send).toHaveBeenCalledTimes(2));
  expect(fixture.port.listRecipients).not.toHaveBeenCalled();
  expect(sentTo(nexus.send).map(([agent]) => agent)).toEqual(["a_box", "a_box"]);
});

// Sender r1.2 (kept): the Send island belongs to the FILE under review, by path. Another path is
// another review: its island starts idle, and an earlier file's send never changes it.
it.each(["accepted", "refused"] as const)(
  "switching to another HTML file while a send is pending gives it an idle island that the old send never changes (%s)",
  async (outcome) => {
    const pathA = `/r12-a-${outcome}.html`;
    const pathB = `/r12-b-${outcome}.html`;
    const owner = htmlOwner("agent-a", "Owner A");
    const answer = deferred<Awaited<ReturnType<CommentDelivery["send"]>>>();
    const send = vi.fn<CommentDelivery["send"]>(() => answer.promise);
    const delivery = { ...htmlDelivery([owner]), send };
    const files = new Map([pathA, pathB].map((path, i) => [path, {
      ...doc(path), project_id: null, marks: [namedMark(`mark-${i}`, `entry-${i}`, null, 1, `@Owner A Note on ${path}`)],
    }]));
    fixture.review.open.mockImplementation(async (path: string) => files.get(path) ?? doc(path));
    fixture.review.sendEntry.mockImplementation(async (path: string, threadId: string) =>
      files.get(path)!.marks.find((m) => m.thread.id === threadId)!.entries.at(-1)!);
    const view = (path: string) => (
      <FileReviewHost path={path} kind="html" projectRoot={null}
        standaloneAgent={{ path, target: owner, delivery, saving: false, selectOwner: vi.fn() }} />
    );
    const rendered = render(view(pathA));
    fireEvent.click(within(await sendIsland()).getByRole("button", { name: "Send 1 to Owner A" }));
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect((await sendIsland()).getAttribute("data-state")).toBe("sending");
    rendered.rerender(view(pathB));
    await screen.findByText(`Note on ${pathB}`, { exact: false });
    await waitFor(async () => expect((await sendIsland()).getAttribute("data-state")).toBe("ready"));
    await act(async () => answer.resolve(outcome === "accepted"
      ? { status: "accepted", providerId: "lens.nexus", messageId: "m-held" }
      : { status: "refused", reason: "The provider refused the send." }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const after = await sendIsland();
    expect(after.getAttribute("data-state")).toBe("ready");
    expect(within(after).getByRole<HTMLButtonElement>("button", { name: "Send 1 to Owner A" }).disabled).toBe(false);
    expect(within(after).queryByRole("alert")).toBeNull();
    expect(within(after).queryByRole("status")).toBeNull();
    expect(send).toHaveBeenCalledOnce();
  },
);

it("keeps an older HTML version visible but refuses the snapshot send", async () => {
  const file = doc("/sample.html");
  file.marks = [mark()];
  //: no project-manager default; the note names its recipient.
  file.marks[0].entries[0] = { ...file.marks[0].entries[0], body: "@Triage Align here" };
  file.versions.push({ ...file.versions[0], number: 2, hash: "h2", source_hash: "h2" });
  fixture.review.open.mockResolvedValue(file);
  render(<FileReviewHost path={file.path} kind="html" projectRoot={null} />);
  await screen.findByText("bytes-2");
  fireEvent.click(screen.getByRole("button", { name: "v1" }));
  await screen.findByText("bytes-1");
  const bar = await sendIsland();
  expect(within(bar).getByText("Switch to the latest HTML review version to send.")).toBeTruthy();
  const send = within(bar).getByRole<HTMLButtonElement>("button", { name: "Send 1 to Triage" });
  expect(send.disabled).toBe(true);
  fireEvent.click(send);
  expect(fixture.review.sendEntry).not.toHaveBeenCalled();
});

it("shows the sidecar failure for durable notes and retries a failed first review read", async () => {
  const value = {
    ...doc(),
    sidecar_error: "Folder is read only",
    marks: [mark()],
  };
  fixture.review.open
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValue(value);
  render(open());
  await screen.findByText(/Offline/);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByText("bytes-1");
  expect(screen.getByText(/Folder is read only/)).toBeTruthy();
  expect(screen.getByRole("button", { name: /Align here/ })).toBeTruthy();
});

it("rejects stale file responses when the Files pane switches to another path", async () => {
  let done: (v: ReviewFile) => void = () => {};
  fixture.review.open.mockImplementation(async (path) =>
    path === "/slow.pdf"
      ? new Promise<ReviewFile>((ok) => {
          done = ok;
        })
      : doc(path),
  );
  const view = render(open("/slow.pdf"));
  view.rerender(open("/fast.pdf"));
  await screen.findByText("fast.pdf");
  await act(async () => done({ ...doc("/slow.pdf"), marks: [mark()] }));
  expect(screen.queryByText("slow.pdf")).toBeNull();
  expect(screen.queryByText("Align here")).toBeNull();
});

it("compares an acknowledged anchor to its last kept version after unrelated edits", async () => {
  const first = doc().versions[0];
  const newer = {
    ...first,
    number: 2,
    hash: "h2",
    texts: { "pdf:1:2": "Short" },
  };
  const value = {
    ...doc(),
    marks: [{ ...mark(), key: "pdf:1:2", kept_version: 2 }],
    versions: [
      first,
      newer,
      {
        ...newer,
        number: 3,
        hash: "h3",
        texts: { ...newer.texts, "pdf:1:5": "Elsewhere" },
      },
    ],
  };
  fixture.review.open.mockResolvedValue(value);
  render(open());
  await screen.findByText("bytes-3");
  fireEvent.click(screen.getByRole("button", { name: /Align here/ }));
  expect(screen.queryByText("Still applies")).toBeNull();
});

it("with no file owner, a note that mentions nobody is not sent to the project manager", async () => {
  const item = mark();
  fixture.review.open.mockResolvedValue({ ...doc(), marks: [item] });
  fixture.review.sendEntry.mockResolvedValue(item.entries[0]);
  render(open());
  await screen.findByText("bytes-1");
  const bar = await sendIsland();
  const send = within(bar).getByRole("button", { name: /^Send 1/ }) as HTMLButtonElement;
  expect(send.getAttribute("aria-label")).toBe("Send 1");
  expect(send.disabled).toBe(true);
  fireEvent.click(send);
  await act(async () => {});
  expect(fixture.port.addressEntry).not.toHaveBeenCalled();
});

it("an HTML reply saved under a file owner is led by the owner's @name; one that already names them keeps its place", async () => {
  const path = "/owned.html";
  const note1 = namedMark("mark-1", "entry-1", null, 1, "@triage Initial local note");
  const coordinator = htmlOwner("a_triage", "triage");
  const delivery: CommentDelivery = { ...htmlDelivery([coordinator]), ownerLinkId: coordinator.linkId };
  fixture.review.open.mockImplementation(async () => ({ ...doc(path), project_id: null, marks: [note1] }));
  fixture.port.appendComment.mockImplementation(async (_threadId: string, body: string) => ({ ...note1.entries[0], id: "entry-2", body }));
  const capture = vi.fn(async () => ({ sha256: "a".repeat(64) }));
  vi.stubGlobal("lensElectron", { captureReviewSnapshot: capture });
  const { container } = render(
    <FileReviewHost path={path} kind="html" projectRoot={null}
      standaloneAgent={{ path, target: coordinator, delivery, saving: false, selectOwner: vi.fn() }} />,
  );
  await setHtmlViewport(container, "mark-1");
  fireEvent.click(screen.getByRole("button", { name: /Initial local note/ }));
  const card = await screen.findByRole("dialog", { name: "Note 1" });
  const replyInput = within(card).getByRole("textbox", { name: "Reply" });

  fireEvent.change(replyInput, { target: { value: "tighten this" } });
  fireEvent.keyDown(replyInput, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(fixture.port.appendComment).toHaveBeenCalledTimes(1));
  fireEvent.change(replyInput, { target: { value: "thanks @triage" } });
  fireEvent.keyDown(replyInput, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(fixture.port.appendComment).toHaveBeenCalledTimes(2));
  expect(fixture.port.appendComment.mock.calls).toEqual([
    ["mark-1", "@triage tighten this"],
    ["mark-1", "thanks @triage"],
  ]);
  expect(capture).not.toHaveBeenCalled();
  expect(fixture.port.addressEntry).not.toHaveBeenCalled();
  expect(delivery.send).not.toHaveBeenCalled();
});

it("a project HTML file's notes go to its file owner plus the mentions, and its reply is owner-led", async () => {
  const path = "/project-owned.html";
  const architect: CommentDeliveryTarget = { ...fixture.target, linkId: "link-tech", label: "tech", recipient: { ...fixture.target.recipient, targetId: "a_tech" } };
  const worker: CommentDeliveryTarget = { ...fixture.target, linkId: "link-bot", label: "bot", recipient: { ...fixture.target.recipient, targetId: "a_bot" } };
  fixture.projectDeliveryFor.mockReturnValue({
    targets: [architect, worker], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, send: vi.fn(),
  });
  const note = namedMark("mark-1", "entry-1", "p", 1, "@bot align here");
  fixture.review.open.mockImplementation(async () => ({ ...doc(path), marks: [note] }));
  fixture.port.appendComment.mockImplementation(async (_id: string, body: string) => ({ ...note.entries[0], id: "entry-2", body }));
  vi.stubGlobal("lensElectron", { captureReviewSnapshot: vi.fn() });
  const { container } = render(
    <FileReviewHost path={path} kind="html" projectRoot="/repo"
      {...({ projectFileOwner: { path, target: architect } } as Record<string, unknown>)} />,
  );
  await setHtmlViewport(container, "mark-1");
  // The waiting note is routed to the owner first, then reviewer.
  expect(within(await sendIsland()).getByRole("button", { name: /^Send 1 to tech, bot/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /align here/ }));
  const card = await screen.findByRole("dialog", { name: "Note 1" });
  const reply = within(card).getByRole("textbox", { name: "Reply" });
  fireEvent.change(reply, { target: { value: "tighten this" } });
  fireEvent.keyDown(reply, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(fixture.port.appendComment).toHaveBeenCalledWith("mark-1", "@tech tighten this"));
});
