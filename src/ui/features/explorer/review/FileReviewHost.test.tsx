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
    addRecipient: vi.fn(),
    admitForDelivery: vi.fn(),
    recordReceipt: vi.fn(),
    prepareDeliveryBatch: vi.fn(),
    recordBatchReceipt: vi.fn(),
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
    send: vi.fn(),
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
vi.mock("./sendReviewNote", () => ({
  sendReviewNote: (...args: unknown[]) => fixture.send(...args),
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
        author: { type: "user", id: "op", label: "Owner" },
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
it("routes sends to the project manager and targets the latest local entry using the existing durable sender", async () => {
  const item = mark();
  const value = { ...doc(), marks: [item] };
  fixture.review.open.mockResolvedValue(value);
  fixture.review.sendEntry.mockResolvedValue({
    ...item.entries[0],
    id: "frozen-entry",
  });
  render(open());
  await screen.findByText("bytes-1");
  fireEvent.click(screen.getByRole("button", { name: "Send 1 to Triage" }));
  await waitFor(() =>
    expect(fixture.review.sendEntry).toHaveBeenCalledWith(
      "/sample.pdf",
      "thread",
    ),
  );
  await waitFor(() =>
    expect(fixture.send).toHaveBeenCalledWith(
      fixture.port,
      fixture.delivery,
      fixture.target,
      { threadId: "thread", entryId: "frozen-entry" },
      [],
    ),
  );
});

it.each([
  [false, false], [false, true], [true, true],
])("sends only the visible saved HTML notes in one owner message (peer: %s, screenshot asked: %s)", async (peer, asked) => {
  // T-1128: no screenshot unless the camera toggle is on; a peer still cannot receive one.
  const attached = asked && !peer;
  const first = mark();
  const second = mark();
  second.number = 2;
  second.thread = { ...second.thread, id: "offscreen" };
  second.entries[0] = { ...second.entries[0], thread_id: "offscreen", id: "entry2", body: "Off screen" };
  const source = "http://127.0.0.1:8765";
  const target: CommentDeliveryTarget = peer ? {
    linkId: "peer", label: "Box@peer", state: "online",
    recipient: { projectId: "", kind: "file-owner:lens.nexus", source, targetId: '["box","peer"]' },
    direct: { providerId: "lens.nexus", gatewayUrl: source, agentId: "box", node: "peer" },
  } : {
    linkId: "link-a", label: "Triage", state: "online",
    recipient: { projectId: "p", kind: "nexus-agent", source, targetId: "a" },
  };
  if (peer) {
    first.thread = { ...first.thread, project_id: null };
    second.thread = { ...second.thread, project_id: null };
  }
  const path = "/sample.html";
  const file = { ...doc(path), project_id: peer ? null : "p", marks: [first, second] };
  const body = peer ? "1. Align here\nImage not delivered." : attached ?
    "1. Align here\n\nAttachments:\n- Review snapshot: /snapshot.png\n  thumbnail: /snapshot.png" :
    "1. Align here\nHistory (TH-1): lens-thread history TH-1";
  const send = vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m1" }));
  const delivery: CommentDelivery = {
    targets: [target], projectManagerLinkId: target.linkId, assigneeLinkId: null,
    unavailableReason: null, send,
  };
  fixture.projectDeliveryFor.mockReturnValue(delivery);
  fixture.review.open.mockResolvedValue(file);
  fixture.review.sendEntry.mockResolvedValue(first.entries[0]);
  fixture.port.listRecipients.mockResolvedValue([{ ...target.recipient, id: "row-a", label: target.label, removed: false }]);
  fixture.port.admitForDelivery.mockResolvedValue({ recipients: [{ recipient: target.recipient, snapshotId: "s1" }] });
  fixture.port.prepareDeliveryBatch.mockResolvedValue({
    batch: { id: "b1", state: "pending", idempotencyKey: "k1", members: [{}], messageBody: body },
  });
  const capture = vi.fn(async () => {
    expect(document.querySelector(".review-host")?.getAttribute("data-review-snapshot-capturing")).toBe("true");
    return { sha256: "digest" };
  });
  vi.stubGlobal("lensElectron", { captureReviewSnapshot: capture });
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(700);
  const { container } = render(<FileReviewHost path={path} kind="html" projectRoot={null}
    standaloneAgent={peer ? { path, target, delivery, saving: false, selectOwner: vi.fn() } : undefined} />);
  const image = await screen.findByRole("img", { name: "Mock-up page" });
  Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 480 } });
  const setRect = (selector: string, x: number, y: number, width: number, height: number) => {
    const node = container.querySelector<HTMLElement>(selector)!;
    vi.spyOn(node, "getBoundingClientRect").mockReturnValue(new DOMRect(x, y, width, height));
  };
  setRect(".review-page-scroll", 20, 80, 480, 400);
  setRect(".review-sheet-html", 30, 100, 470, 800);
  setRect('[data-review-pin="thread"]', 60, 115, 20, 20);
  setRect('[data-review-pin="offscreen"]', 60, 650, 20, 20);
  const toggle = screen.getByRole("button", { name: "Include screenshot" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  if (asked) fireEvent.click(toggle);
  fireEvent.click(screen.getByRole("button", { name: `Send visible notes to ${target.label}` }));
  await waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith(target, { text: body, key: "k1" }));
  expect(fixture.review.sendEntry.mock.calls).toEqual([[path, "thread", 1]]);
  expect(fixture.port.appendComment).not.toHaveBeenCalled();
  expect(fixture.port.prepareDeliveryBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    path, recipient: target.recipient,
    // T-1128 P2: a screenshot asked for but not attachable is named, so the host reports it.
    reviewSnapshot: attached ? { sha256: "digest" } : asked ? { sha256: null, requested: true } : { sha256: null },
    members: [{ entryRecipientId: "s1", threadId: "thread", entryId: "entry" }],
  }));
  if (!attached) expect(capture).not.toHaveBeenCalled();
  else expect(capture).toHaveBeenCalledExactlyOnceWith({ x: 30, y: 100, width: 470, height: 380 });
  expect(await screen.findByText(
    peer ? /The image was not delivered/ : attached ? "Sent the marked HTML screenshot." : "Sent the comments.",
  )).toBeTruthy();
  expect(screen.getByRole("button", { name: "Include screenshot" }).getAttribute("aria-pressed")).toBe("false");
});

const source = "http://127.0.0.1:8765";

function htmlOwner(agentId: string, label: string): CommentDeliveryTarget {
  const direct = { providerId: "lens.nexus", gatewayUrl: source, agentId, node: null };
  return { linkId: agentId, recipient: fileOwnerRecipient(direct), label, state: "online", direct };
}

function htmlDelivery(targets: readonly CommentDeliveryTarget[]): CommentDelivery {
  return {
    targets, projectManagerLinkId: targets[0]?.linkId ?? null, assigneeLinkId: null,
    unavailableReason: null,
    send: vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "fixture-accepted" })),
  };
}

function namedMark(threadId: string, entryId: string, projectId: string | null, number: number, body: string) {
  const stored = mark();
  stored.thread = { ...stored.thread, id: threadId, project_id: projectId };
  stored.entries[0] = { ...stored.entries[0], id: entryId, thread_id: threadId, body };
  stored.number = number;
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

it.each(["reassigned", "cleared"] as const)("retries the original standalone HTML batch after its owner is %s", async (change) => {
  const path = "/sample.html";
  const original = htmlOwner("agent-a", "Owner A");
  const current = change === "reassigned" ? htmlOwner("agent-b", "Owner B") : null;
  const frozen = namedMark("old-thread", "old-entry", null, 1, "Already frozen to A");
  const fresh = namedMark("fresh-thread", "fresh-entry", null, 2, "A newer unsent note");
  const { recipient } = original;
  frozen.entries[0].recipients = [{
    id: "frozen-recipient", thread_recipient_id: null,
    recipient: { project_id: recipient.projectId, kind: recipient.kind, source: recipient.source, target_id: recipient.targetId },
    delivery: { state: "unknown" },
  }] as typeof frozen.entries[number]["recipients"];
  fixture.review.open.mockResolvedValue({ ...doc(path), project_id: null, marks: [frozen, fresh] });
  const send = htmlDelivery([]).send;
  const resolveFileOwnerRetry = vi.fn(() => original);
  const home = { ...htmlDelivery([original]), send, resolveFileOwnerRetry };
  const after = { ...htmlDelivery(current ? [current] : []), send, resolveFileOwnerRetry };
  const openHtml = (target: CommentDeliveryTarget | null, delivery: CommentDelivery) => (
    <FileReviewHost path={path} kind="html" projectRoot={null}
      standaloneAgent={{ path, delivery, target, saving: false, selectOwner: vi.fn() }} />
  );
  const frozenText = "1. Already frozen to A\n\nAttachments:\n- Review snapshot: /private/one.png\n  thumbnail: /private/one.png";
  fixture.port.prepareDeliveryBatch.mockResolvedValue({ replayed: true, batch: {
    id: "frozen-batch", state: "unknown", idempotencyKey: "frozen-key", messageBody: frozenText,
    members: [{ threadId: "old-thread", entryId: "old-entry", entryRecipientId: "frozen-recipient" }],
  } });
  const capture = vi.fn();
  vi.stubGlobal("lensElectron", { captureReviewSnapshot: capture });
  const view = render(openHtml(original, home));
  await screen.findByRole("img", { name: "Mock-up page" });
  view.rerender(openHtml(current, after));
  expect(screen.getByRole<HTMLButtonElement>("button", {
    name: current ? "Send visible notes to Owner B" : "Send visible notes…",
  }).disabled).toBe(!current);
  fireEvent.click(screen.getByRole("button", { name: "Retry saved send to Owner A" }));
  expect(await screen.findByText("Retried the saved HTML screenshot. New notes are still unsent.")).toBeTruthy();
  expect(resolveFileOwnerRetry).toHaveBeenCalledWith(original.recipient);
  expect(fixture.port.prepareDeliveryBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    path, recipient: original.recipient, replayOnly: true,
    members: [{ threadId: "old-thread", entryId: "old-entry", entryRecipientId: "frozen-recipient" }],
  }));
  expect(send).toHaveBeenCalledExactlyOnceWith(original, { text: frozenText, key: "frozen-key" });
  expect(capture).not.toHaveBeenCalled();
  expect(fixture.review.sendEntry).not.toHaveBeenCalled();
  expect(fixture.port.addRecipient).not.toHaveBeenCalled();
  expect(fixture.port.admitForDelivery).not.toHaveBeenCalled();
});

it("does not re-register an external HTML mark's stored project recipient removed during capture", async () => {
  const path = "/external.html";
  const historical = namedMark("old-project-mark", "project-entry", "p", 1, "A note from the linked project");
  const linked: CommentDeliveryTarget = {
    ...fixture.target, label: "Project owner", recipient: { ...fixture.target.recipient, kind: "nexus-agent", source },
  };
  const delivery = htmlDelivery([linked]);
  fixture.projectDeliveryFor.mockImplementation((id) => id === "p" ? delivery : undefined);
  fixture.review.open.mockResolvedValue({ ...doc(path), project_id: null, marks: [historical] });
  const member = { ...linked.recipient, id: "original-member", label: linked.label, removed: false };
  fixture.port.listRecipients.mockResolvedValue([member]);
  const frame = deferred<{ sha256: string }>();
  const capture = vi.fn(() => frame.promise);
  vi.stubGlobal("lensElectron", { captureReviewSnapshot: capture });
  const { container } = render(<FileReviewHost path={path} kind="html" projectRoot={null}
    standaloneAgent={{ path, target: null, delivery: htmlDelivery([]), saving: false, selectOwner: vi.fn() }} />);
  await setHtmlViewport(container, "old-project-mark");
  fireEvent.click(screen.getByRole("button", { name: /A note from the linked project/ }));
  const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Send visible notes to Project owner" });
  expect(button.disabled).toBe(false);
  // T-1128: the capture window exists only when the operator asks for a screenshot.
  fireEvent.click(screen.getByRole("button", { name: "Include screenshot" }));
  fireEvent.click(button);
  await waitFor(() => expect(capture).toHaveBeenCalledExactlyOnceWith({ x: 30, y: 100, width: 470, height: 380 }));
  expect(fixture.port.listRecipients).toHaveBeenCalledWith("old-project-mark");
  // Simulate a different window's removal without giving this renderer an
  // event. Only its pre-capture evidence and fresh read can protect the send.
  fixture.port.listRecipients.mockResolvedValue([{ ...member, removed: true }]);
  await act(async () => frame.resolve({ sha256: "image-is-ready" }));
  expect(await screen.findByText("This note’s recipient changed before sending. Nothing was sent.")).toBeTruthy();
  expect(fixture.port.addRecipient).not.toHaveBeenCalled();
  expect(fixture.port.admitForDelivery).not.toHaveBeenCalled();
  expect(fixture.port.prepareDeliveryBatch).not.toHaveBeenCalled();
  expect(delivery.send).not.toHaveBeenCalled();
});

it("does not dispatch a marked HTML batch when its file visit retires during prepare", async () => {
  const path = "/sample.html";
  const marked = namedMark("mark", "entry", null, 1, "Review the original document");
  const owner = htmlOwner("agent-a", "Owner A");
  const delivery = htmlDelivery([owner]);
  const external = (name: string) => <FileReviewHost path={name} kind="html" projectRoot={null}
    standaloneAgent={{ path: name, target: owner, delivery, saving: false, selectOwner: vi.fn() }} />;
  fixture.review.open.mockImplementation(async (name) => ({ ...doc(name), project_id: null, marks: name === path ? [marked] : [] }));
  fixture.review.sendEntry.mockResolvedValue(marked.entries[0]);
  fixture.port.admitForDelivery.mockResolvedValue({ recipients: [{ snapshotId: "frozen-recipient", recipient: owner.recipient }] });
  const prepared = deferred<{ batch: object; replayed: boolean }>();
  fixture.port.prepareDeliveryBatch.mockReturnValue(prepared.promise);
  vi.stubGlobal("lensElectron", { captureReviewSnapshot: vi.fn(async () => ({ sha256: "digest" })) });
  const view = render(external(path));
  await setHtmlViewport(view.container, "mark");
  fireEvent.click(screen.getByRole("button", { name: "Send visible notes to Owner A" }));
  await waitFor(() => expect(fixture.port.prepareDeliveryBatch).toHaveBeenCalledTimes(1));
  view.rerender(external("/other.html"));
  await screen.findByText("other.html");
  await act(async () => prepared.resolve({ replayed: false, batch: {
    id: "batch", state: "pending", idempotencyKey: "key", messageBody: "1. Review the original document", members: [],
  } }));
  expect(delivery.send).not.toHaveBeenCalled();
  expect(fixture.port.recordBatchReceipt).not.toHaveBeenCalled();
});

it("keeps an older HTML version visible but refuses the snapshot send", async () => {
  const file = doc("/sample.html");
  file.marks = [mark()];
  file.versions.push({ ...file.versions[0], number: 2, hash: "h2", source_hash: "h2" });
  fixture.review.open.mockResolvedValue(file);
  render(<FileReviewHost path={file.path} kind="html" projectRoot={null} />);
  await screen.findByText("bytes-2");
  fireEvent.click(screen.getByRole("button", { name: "v1" }));
  await screen.findByText("bytes-1");
  expect(screen.getByText("Switch to the latest HTML review version to send.")).toBeTruthy();
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send visible notes to Triage" });
  expect(send.disabled).toBe(true);
  fireEvent.click(send);
  expect(fixture.review.sendEntry).not.toHaveBeenCalled();
});

it("TH-394: HTML @mention reply sends without owner setup and without a screenshot; plain reply stays local", async () => {
  const path = "/unowned.html";
  const note1 = namedMark("mark-1", "entry-1", null, 1, "Initial local note");
  const coordinator = htmlOwner("a_triage", "triage");
  const send = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m-html" }));
  const delivery: CommentDelivery = { ...htmlDelivery([coordinator]), send };
  const replyEntry = { ...note1.entries[0], id: "entry-2", body: "@triage make this blue", recipients: [] };
  let currentFile = { ...doc(path), project_id: null, marks: [note1] };
  fixture.review.open.mockImplementation(async () => currentFile);
  let nextEntrySeq = 2;
  fixture.port.appendComment.mockImplementation(async (_threadId: string, body: string) => {
    const created = { ...replyEntry, id: `entry-${nextEntrySeq++}`, body };
    currentFile = {
      ...currentFile,
      marks: [{
        ...currentFile.marks[0],
        entries: [...currentFile.marks[0].entries, created],
      }],
    };
    return created;
  });
  fixture.review.sendEntry.mockImplementation(async (_path: string, threadId: string, _ver?: number, entryId?: string) => {
    const m = currentFile.marks.find((x) => x.thread.id === threadId)!;
    return entryId ? m.entries.find((e) => e.id === entryId)! : m.entries.at(-1)!;
  });
  fixture.port.admitForDelivery.mockResolvedValue({
    recipients: [{ snapshotId: "snap-html-2", recipient: coordinator.recipient, label: "triage" }],
  });
  fixture.port.prepareDeliveryBatch.mockResolvedValue({
    replayed: false,
    batch: {
      id: "batch-html-2",
      state: "pending",
      idempotencyKey: "lens-comment-review-batch:html-2",
      messageBody: "HTML review comments\n\n1. @triage make this blue\nHistory (TH-1): lens-thread history TH-1",
      members: [{ threadId: "mark-1", entryId: "entry-2", entryRecipientId: "snap-html-2" }],
    },
  });
  const capture = vi.fn(async () => ({ sha256: "a".repeat(64) }));
  vi.stubGlobal("lensElectron", { captureReviewSnapshot: capture });

  // Standalone HTML with NO owner setup (target: null)!
  const { container } = render(
    <FileReviewHost
      path={path}
      kind="html"
      projectRoot={null}
      standaloneAgent={{ path, target: null, delivery, saving: false, selectOwner: vi.fn() }}
    />,
  );
  await setHtmlViewport(container, "mark-1");

  // Open note 1 card
  fireEvent.click(screen.getByRole("button", { name: /Initial local note/ }));
  const card = await screen.findByRole("dialog", { name: "Note 1" });
  expect(within(card).getByText("To send to an agent, type @")).toBeTruthy();
  const replyInput = within(card).getByRole("textbox", { name: "Reply" });
  expect(replyInput.getAttribute("title")).toBe("To send to an agent, type @");

  // 1) Plain reply without @mention saves locally with ZERO capture/send!
  fireEvent.change(replyInput, { target: { value: "Keep as local note" } });
  fireEvent.submit(replyInput.closest("form")!);
  await waitFor(() => expect(fixture.port.appendComment).toHaveBeenCalledWith("mark-1", "Keep as local note"));
  expect(capture).not.toHaveBeenCalled();
  expect(fixture.port.prepareDeliveryBatch).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();

  // 2) Reply with @triage sends the comment via directRecipient; T-1128: no screenshot by default.
  fireEvent.change(replyInput, { target: { value: "@triage make this blue" } });
  fireEvent.submit(replyInput.closest("form")!);
  expect(await screen.findByText("Sent the comments.")).toBeTruthy();
  expect(capture).not.toHaveBeenCalled();
  expect(fixture.port.prepareDeliveryBatch).toHaveBeenCalledWith(expect.objectContaining({ reviewSnapshot: { sha256: null } }));
  expect(fixture.port.admitForDelivery).toHaveBeenCalledWith(
    "entry-3",
    [],
    { directRecipient: { endpoint: coordinator.direct, label: "triage" }, forBatch: true },
  );
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0]).toEqual(coordinator);
});

it("regression HTML @mention reply binds its exact appended entry under a concurrent local note and retries after prepare failure without duplicating", async () => {
  const path = "/unowned-r2.html";
  const note1 = namedMark("mark-1", "entry-1", null, 1, "Initial local note");
  const coordinator = htmlOwner("a_triage", "triage");
  const send = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m-html-r2" }));
  const resolveFileOwnerRetry = vi.fn(() => coordinator);
  const delivery: CommentDelivery = { ...htmlDelivery([coordinator]), send, resolveFileOwnerRetry };
  const mentionedEntry = { ...note1.entries[0], id: "entry-mentioned", number: 2, body: "@triage fix alignment", recipients: [] };
  const concurrentEntry = { ...note1.entries[0], id: "entry-concurrent", number: 3, body: "Private concurrent local draft", recipients: [] };
  let currentFile = { ...doc(path), project_id: null, marks: [note1] };
  fixture.review.open.mockImplementation(async () => currentFile);
  fixture.port.appendComment.mockImplementation(async () => {
    // Simulate a concurrent local save arriving right after the mentioned reply!
    currentFile = {
      ...currentFile,
      marks: [{
        ...note1,
        entries: [...note1.entries, mentionedEntry, concurrentEntry],
      }],
    };
    return mentionedEntry;
  });
  fixture.review.sendEntry.mockImplementation(async (_p: string, threadId: string, _v?: number, entryId?: string) => {
    const m = currentFile.marks.find((x) => x.thread.id === threadId)!;
    return entryId ? m.entries.find((e) => e.id === entryId)! : m.entries.at(-1)!;
  });
  fixture.port.admitForDelivery.mockImplementation(async (entryId: string) => {
    // Freeze the admitted recipient onto the exact entry in currentFile so Retry appears after prepare failure.
    currentFile = {
      ...currentFile,
      marks: [{
        ...currentFile.marks[0],
        entries: currentFile.marks[0].entries.map((e) =>
          e.id === entryId
            ? {
                ...e,
                recipients: [{
                  id: "snap-mentioned",
                  thread_recipient_id: null,
                  link_id: null,
                  recipient: {
                    project_id: coordinator.recipient.projectId,
                    kind: coordinator.recipient.kind,
                    source: coordinator.recipient.source,
                    target_id: coordinator.recipient.targetId,
                  },
                  agent_id: null,
                  session_id: null,
                  admitted_at: Date.now(),
                  delivery: null,
                }],
              }
            : e,
        ),
      }],
    };
    return { recipients: [{ snapshotId: "snap-mentioned", recipient: coordinator.recipient, label: "triage" }] };
  });
  // First prepare fails after admission froze the recipient; Retry probes replayOnly (resumable: true) and then succeeds!
  const resumedBatch = {
    id: "batch-html-resumed",
    state: "pending",
    idempotencyKey: "lens-comment-review-batch:html-resumed",
    messageBody: "HTML review comments\n\n1. @triage fix alignment\nHistory (TH-1): lens-thread history TH-1",
    members: [{ threadId: "mark-1", entryId: "entry-mentioned", entryRecipientId: "snap-mentioned" }],
  };
  fixture.port.prepareDeliveryBatch
    .mockRejectedValueOnce(new Error("Transient prepare failure"))
    .mockResolvedValueOnce({ batch: null, replayed: false, resumable: true })
    .mockResolvedValueOnce({ batch: resumedBatch, replayed: false });
  const capture = vi.fn(async () => ({ sha256: "a".repeat(64) }));
  vi.stubGlobal("lensElectron", { captureReviewSnapshot: capture });

  const { container } = render(
    <FileReviewHost
      path={path}
      kind="html"
      projectRoot={null}
      standaloneAgent={{ path, target: null, delivery, saving: false, selectOwner: vi.fn() }}
    />,
  );
  await setHtmlViewport(container, "mark-1");

  fireEvent.click(screen.getByRole("button", { name: /Initial local note/ }));
  const card = await screen.findByRole("dialog", { name: "Note 1" });
  const replyInput = within(card).getByRole("textbox", { name: "Reply" });
  fireEvent.change(replyInput, { target: { value: "@triage fix alignment" } });
  fireEvent.submit(replyInput.closest("form")!);

  // 1) Even with concurrentEntry as the latest note on the thread, exact entry-mentioned was queried & admitted.
  expect(await screen.findByText("Transient prepare failure")).toBeTruthy();
  expect(fixture.review.sendEntry).toHaveBeenCalledWith(path, "mark-1", 1, "entry-mentioned");
  expect(fixture.port.admitForDelivery).toHaveBeenCalledWith(
    "entry-mentioned",
    [],
    { directRecipient: { endpoint: coordinator.direct, label: "triage" }, forBatch: true },
  );
  expect(send).not.toHaveBeenCalled();

  // 2) Retry button appears and resumes the EXACT entry-mentioned + triage without duplicating appendComment or re-admitting!
  const retryButton = await screen.findByRole("button", { name: /Retry saved send to trisha/i });
  fireEvent.click(retryButton);
  expect(await screen.findByText(/Sent the comments\./)).toBeTruthy();
  expect(capture).not.toHaveBeenCalled();
  expect(fixture.port.appendComment).toHaveBeenCalledTimes(1);
  expect(fixture.port.admitForDelivery).toHaveBeenCalledTimes(1);
  expect(fixture.port.prepareDeliveryBatch).toHaveBeenLastCalledWith(expect.objectContaining({
    path,
    recipient: coordinator.recipient,
    reviewSnapshot: { sha256: null },
    members: [{ entryRecipientId: "snap-mentioned", threadId: "mark-1", entryId: "entry-mentioned" }],
  }));
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0]).toEqual(coordinator);
});

it("sends an external image's stored-project and standalone notes under separate, accurate labels", async () => {
  const historical = mark();
  const standalone = mark();
  standalone.number = 2;
  standalone.thread = { ...standalone.thread, id: "standalone", project_id: null };
  standalone.entries[0] = { ...standalone.entries[0], thread_id: "standalone", id: "standalone-entry", body: "New owner note" };
  const owner: CommentDeliveryTarget = {
    linkId: "owner", label: "Box", state: "online",
    recipient: { projectId: "", kind: "fixture-direct", source: "test", targetId: "box" },
  };
  const row = { ...fixture.target.recipient, id: "exact-old-member", removed: false, label: fixture.target.label };
  fixture.port.listRecipients.mockResolvedValue([row]);
  const file = { ...doc("/sample.png"), project_id: null, marks: [historical, standalone] };
  fixture.review.open.mockResolvedValue(file);
  fixture.review.sendEntry.mockImplementation(async (_path, id) => file.marks.find((note) => note.thread.id === id)?.entries[0]);
  const ownerDelivery: CommentDelivery = {
    targets: [owner], projectManagerLinkId: null, assigneeLinkId: null,
    unavailableReason: null, send: vi.fn(),
  };
  render(<FileReviewHost
    path={file.path}
    kind="image"
    projectRoot={null}
    standaloneAgent={{ path: file.path, delivery: ownerDelivery, target: owner, saving: false, selectOwner: vi.fn() }}
  />);
  await screen.findByText("bytes-1");
  fireEvent.click(screen.getByRole("button", { name: /Align here/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Send 1 to Triage" }));
  await waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(1));
  expect(fixture.send).toHaveBeenNthCalledWith(1, fixture.port, fixture.delivery, fixture.target,
    { threadId: "thread", entryId: "entry" }, [],
    { recipientId: "exact-old-member", membership: { active: ["exact-old-member"], removed: [] } },
  );
  fireEvent.click(screen.getByRole("button", { name: /New owner note/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Send 1 to Box" }));
  await waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(2));
  expect(fixture.send).toHaveBeenNthCalledWith(2, fixture.port, ownerDelivery, owner,
    { threadId: "standalone", entryId: "standalone-entry" }, []);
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
it("defaults retries to their frozen recipient and routes recipient changes through the ticket picker", async () => {
  const targetB = {
    ...fixture.target,
    linkId: "link-b",
    label: "Bravo",
    recipient: { ...fixture.target.recipient, targetId: "b" },
  };
  fixture.delivery.targets.push(targetB);
  try {
    const item = mark();
    item.entries[0].recipients = [
      {
        thread_recipient_id: "row",
        recipient: {
          project_id: "p",
          kind: "agent",
          source: "test",
          target_id: "b",
        },
        delivery: { state: "failed" },
      },
    ] as (typeof item.entries)[0]["recipients"];
    fixture.review.open.mockResolvedValue({ ...doc(), marks: [item] });
    fixture.review.sendEntry.mockResolvedValue(item.entries[0]);
    render(open());
    await screen.findByText("bytes-1");
    fireEvent.click(screen.getByRole("button", { name: "Send 1 to Bravo" }));
    await waitFor(() =>
      expect(fixture.send).toHaveBeenCalledWith(
        fixture.port,
        fixture.delivery,
        targetB,
        { threadId: "thread", entryId: "entry" },
        item.entries[0].recipients,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Choose recipient" }));
    expect(screen.getByRole("combobox", { name: "Send to" })).toBeTruthy();
  } finally {
    fixture.delivery.targets.pop();
  }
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

it("dismisses the recipient picker on Escape immediately after opening and on send", async () => {
  const item = mark();
  fixture.review.open.mockResolvedValue({ ...doc(), marks: [item] });
  fixture.review.sendEntry.mockResolvedValue(item.entries[0]);
  render(open());
  await screen.findByText("bytes-1");
  const toggle = screen.getByRole("button", { name: "Choose recipient" });
  toggle.focus();
  fireEvent.click(toggle);
  expect(screen.getByRole("combobox", { name: "Send to" })).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("combobox", { name: "Send to" })).toBeNull(),
  );
  expect(document.activeElement).toBe(toggle);
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole("button", { name: "Send 1 to Triage" }));
  await waitFor(() =>
    expect(screen.queryByRole("combobox", { name: "Send to" })).toBeNull(),
  );
  await waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(1));
});

it.each([
  ["reopen", null],
  ["keep", 2],
] as const)(
  "allows fresh send to the current project manager after %s when an earlier accepted recipient is unlinked",
  async (_transition, keptVersion) => {
    const item = mark();
    item.kept_version = keptVersion;
    item.sent = false;
    item.working = false;
    item.agent = "Beacon";
    item.entries[0].recipients = [
      {
        id: "snap-old",
        origin: "thread",
        thread_recipient_id: "row-old",
        recipient: {
          project_id: "p",
          kind: "nexus-agent",
          source: "http://127.0.0.1:8765",
          target_id: "a_beacon",
        },
        label: "Beacon",
        delivery: { state: "accepted_by_bus" },
      },
    ] as (typeof item.entries)[0]["recipients"];
    fixture.review.open.mockResolvedValue({ ...doc(), marks: [item] });
    fixture.review.sendEntry.mockResolvedValue({
      ...item.entries[0],
      id: "fresh-entry",
      number: 2,
      recipients: [],
    });
    render(open());
    await screen.findByText("bytes-1");
    const send = screen.getByRole("button", {
      name: "Send 1 to Triage",
    }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() =>
      expect(fixture.send).toHaveBeenCalledWith(
        fixture.port,
        fixture.delivery,
        fixture.target,
        { threadId: "thread", entryId: "fresh-entry" },
        [],
      ),
    );
  },
);
