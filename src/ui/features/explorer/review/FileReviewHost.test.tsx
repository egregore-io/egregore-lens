// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  act,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReviewFile, ReviewMark } from "@/runtime/types/reviews";
import type { ReviewCanvasRenderProps } from "./reviewTypes";
import type { CommentsChange, CommentRecipientView } from "@/ports/comments/CommentsPort";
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
    admitForDelivery: vi.fn(),
    recordReceipt: vi.fn(),
  };
  const target = {
    linkId: "link-a",
    label: "Trisha",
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
  ReviewPages: (p: ReviewCanvasRenderProps & { dataUrl: string }) => (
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
        author: { type: "user", id: "op", label: "Earl" },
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
afterEach(cleanup);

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
  fireEvent.click(screen.getByRole("button", { name: "Send 1 to Trisha" }));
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
  fireEvent.click(await screen.findByRole("button", { name: "Send 1 to Trisha" }));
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
    label: "Bob",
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
    fireEvent.click(screen.getByRole("button", { name: "Send 1 to Bob" }));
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
  fireEvent.click(screen.getByRole("button", { name: "Send 1 to Trisha" }));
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
    item.agent = "Bea";
    item.entries[0].recipients = [
      {
        id: "snap-old",
        origin: "thread",
        thread_recipient_id: "row-old",
        recipient: {
          project_id: "p",
          kind: "nexus-agent",
          source: "http://127.0.0.1:8765",
          target_id: "a_bea",
        },
        label: "Bea",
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
      name: "Send 1 to Trisha",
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
