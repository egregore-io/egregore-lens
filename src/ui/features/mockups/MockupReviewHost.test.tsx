// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReviewFile, ReviewMark } from "@/runtime/types/reviews";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { fileOwnerRecipient, type CommentFileOwnershipView } from "@/ports/comments/CommentsPort";
import type { MockupCanvasProps } from "./MockupCanvas";
import type { MockupHeaderState } from "./mockupHeader";
import { MockupReviewHost } from "./MockupReviewHost";
import { screenStandIn } from "./screenStandIn";
import { addressingPort, nexusSend } from "../explorer/review/reviewSendTestKit";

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
  const readTree = vi.fn();
  const port = {
    subscribe: vi.fn((_listener: (event: unknown) => void) => () => undefined),
    appendComment: vi.fn(),
    closeThread: vi.fn(),
    reopenThread: vi.fn(),
    getFileOwner: vi.fn(),
    setFileOwner: vi.fn(),
    listRecipients: vi.fn(async () => []),
    // Send records who a comment goes to, then one Nexus send each.
    addressEntry: vi.fn(),
    recordReceipt: vi.fn(),
  };
  return {
    review,
    readTree,
    runtime: { comments: { review }, workspace: { readTree } },
    port,
    delivery: null as Record<string, unknown> | null,
    crossDelivery: null as Record<string, unknown> | null,
    activeProjectId: "p-active" as string | null,
    operator: null as { name: string } | null,
    operatorOptions: undefined as { projectId?: string | null } | undefined,
    realCanvas: false,
  };
});
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => fixture.runtime }));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => fixture.port }));
vi.mock("@/stores/extensions/commentDelivery", () => ({
  useProjectCommentDelivery: () => fixture.delivery,
}));
vi.mock("@/ui/features/explorer/crossProjectCommentDelivery", () => ({
  useCrossProjectCommentDelivery: ({ enabled }: { enabled: boolean }) => (enabled ? fixture.crossDelivery : null),
}));
vi.mock("@/stores/extensions/operatorIdentity", () => ({
  useOperatorIdentity: (options?: { projectId?: string | null }) => {
    fixture.operatorOptions = options;
    return options?.projectId === null ? null : fixture.operator;
  },
}));
vi.mock("@/ui/features/explorer/useFileReaderComments", () => ({
  useActiveProjectId: () => fixture.activeProjectId,
  fileCommentProjectId: ({ fileProjectId, activeProjectId }: { fileProjectId: string | null; activeProjectId: string | null }) =>
    fileProjectId ?? activeProjectId,
}));
// step 2: a test can mount the real canvas, so it sees the marks a screenshot shows.
vi.mock("./MockupCanvas", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MockupCanvas")>();
  function FakeCanvas(p: MockupCanvasProps) {
    useEffect(() => {
      void window.lensElectron?.mockupPick?.({ webContentsId: 7, picking: p.picking ?? true });
    }, [p.picking]);
    return (
      <div className="mockups-canvas">
        <div className="mockups-artboard">
        <span data-testid="served">{`${p.partition} ${p.url}`}</span>
        <button
          type="button"
          onClick={() =>
            p.onAnchor({ page: 1, x: 0.1, y: 0.2, width: 0.5, height: 0.05, key: "element:0.3", quote: "Quiet hours" })
          }
        >
          Pick element
        </button>
        <div data-testid="mockup-canvas-pins">
          {p.notes.map((n) => (
            <button
              key={n.id}
              type="button"
              data-review-pin={n.id}
              data-selected={n.id === p.activeNoteId ? "true" : "false"}
              onClick={() => p.onOpenNote(n.id)}
            >
              {n.number}
            </button>
          ))}
          {p.draftAnchor && <span data-testid="mockup-draft-pin">draft</span>}
        </div>
        {p.overlay}
        <div data-testid="mockup-canvas-card">{p.card}</div>
        </div>
      </div>
    );
  }
  return {
    ...actual,
    MockupCanvas: (p: MockupCanvasProps) =>
      fixture.realCanvas ? <actual.MockupCanvas {...p} /> : <FakeCanvas {...p} />,
  };
});

const PATH = "/work/topic-mockups/notify-settings.html";
const HTML = "<h1>Réglages</h1>";

const doc = (marks: ReviewMark[] = []): ReviewFile => ({
  path: PATH,
  project_id: "p",
  versions: [{ number: 1, hash: "h1", source_hash: "h1", author: "File", created_at: 1, edits: [], texts: {} }],
  marks,
  suggestions: [],
  sidecar_error: null,
  created_thread_id: null,
});

let mockupOpen: ReturnType<typeof vi.fn>;
let mockupClose: ReturnType<typeof vi.fn>;
let mockupPick: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.realCanvas = false;
  fixture.delivery = null;
  fixture.crossDelivery = null;
  fixture.port.getFileOwner.mockImplementation(async (path: string): Promise<CommentFileOwnershipView> => ({
    path,
    storageKind: "record",
    owner: null,
    source: "none",
    projectId: null,
  }));
  fixture.port.setFileOwner.mockImplementation(async (path: string, owner: CommentFileOwnershipView["owner"]) => ({
    path,
    storageKind: "record",
    owner,
    source: owner ? "record" : "none",
    projectId: null,
    explicitlyCleared: owner === null,
  }));
  fixture.port.listRecipients.mockImplementation(async () => []);
  fixture.activeProjectId = "p-active";
  fixture.operator = null;
  fixture.operatorOptions = undefined;
  fixture.review.open.mockImplementation(async () => doc());
  fixture.readTree.mockResolvedValue({
    path: "/work/topic-mockups",
    root: { name: "topic-mockups", path: "/work/topic-mockups", is_dir: true, children: [] },
    updated_at: 1,
  });
  mockupOpen = vi.fn(async () => ({ token: "t1", url: "https://lens-mockups.invalid/t1/notify-settings.html", partition: "lens-mockups", scripts: false }));
  mockupClose = vi.fn(async () => undefined);
  mockupPick = vi.fn(async () => true);
  window.lensElectron = { mockupOpen, mockupClose, mockupPick } as unknown as NonNullable<Window["lensElectron"]>;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as { lensElectron?: unknown }).lensElectron;
});

it("serves the shown version's HTML from memory on the mock-up partition", async () => {
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  expect((await screen.findByTestId("served")).textContent).toBe(
    "lens-mockups https://lens-mockups.invalid/t1/notify-settings.html",
  );
  expect(fixture.review.content).not.toHaveBeenCalled();
  expect(mockupOpen).toHaveBeenCalledWith({ filePath: PATH, review: { version: 1, sourceHash: "h1" } });
});

it("opens a version by the ID of its file once the store gives one", async () => {
  fixture.review.open.mockResolvedValue({ ...doc(), file_id: "file_1", project_id: null });
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  expect(window.lensElectron!.mockupOpen).toHaveBeenCalledWith({ filePath: PATH,
    review: { version: 1, sourceHash: "h1", fileId: "file_1", projectId: null } });
});

it("saves a picked element as a review note with its key, quote and rect", async () => {
  fixture.review.note.mockResolvedValue({ ...doc(), created_thread_id: "thread" });
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  fireEvent.click(await screen.findByText("Pick element"));
  fireEvent.change(screen.getByRole("textbox", { name: /what should change/i }), { target: { value: "Shorter label" } });
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() =>
    expect(fixture.review.note).toHaveBeenCalledWith({
      path: PATH,
      version: 1,
      page: 1,
      rect: [0.1, 0.2, 0.5, 0.05],
      key: "element:0.3",
      quote: "Quiet hours",
      body: "Shorter label",
      project_id: "p",
    }),
  );
});

it("keeps Send off and says why when no agent can receive the notes", async () => {
  // slice 1: the one Send is the page's island; it shows while a note waits.
  fixture.review.open.mockResolvedValue(doc([makeMark("t1", 1, "open")]));
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  const bar = await screen.findByRole("group", { name: "Send waiting notes" });
  const send = within(bar).getByRole("button", { name: /^Send 1/ });
  expect((send as HTMLButtonElement).disabled).toBe(true);
  expect(send.getAttribute("title")).toBe("Agent delivery is unavailable");
  expect(within(bar).getByText("Agent delivery is unavailable")).toBeTruthy();
});

it("releases the served version when the mock-up closes", async () => {
  const { unmount } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  unmount();
  expect(mockupClose).toHaveBeenCalledWith("t1");
});

it("says plainly when the desktop bridge is missing", async () => {
  delete (window as { lensElectron?: unknown }).lensElectron;
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  expect((await screen.findByRole("alert")).textContent).toBe("Mock-ups open in the Lens desktop app.");
});

it("reports a snapshot read error without trying to decode a bridge response", async () => {
  mockupOpen.mockRejectedValueOnce(new Error("Stored mock-up failed its integrity check."));
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  expect(await screen.findByText(/failed its integrity check/)).toBeTruthy();
  expect(fixture.review.content).not.toHaveBeenCalled();
});


it("toggles Look and Note via the floating tool buttons", async () => {
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  const tools = screen.getByRole("group", { name: "Canvas tool" });
  const look = within(tools).getByRole("button", { name: "Look" });
  const note = within(tools).getByRole("button", { name: "Note" });

  expect(look.getAttribute("aria-pressed")).toBe("false");
  expect(note.getAttribute("aria-pressed")).toBe("true");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });

  fireEvent.click(look);
  expect(look.getAttribute("aria-pressed")).toBe("true");
  expect(note.getAttribute("aria-pressed")).toBe("false");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: false });

  fireEvent.click(note);
  expect(look.getAttribute("aria-pressed")).toBe("false");
  expect(note.getAttribute("aria-pressed")).toBe("true");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });
});

it("toggles Look and Note with V and N shortcuts inside the host while ignoring outside elements and textareas", async () => {
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  const tools = screen.getByRole("group", { name: "Canvas tool" });
  const look = within(tools).getByRole("button", { name: "Look" });
  const note = within(tools).getByRole("button", { name: "Note" });

  fireEvent.keyDown(tools, { key: "v" });
  expect(look.getAttribute("aria-pressed")).toBe("true");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: false });

  fireEvent.keyDown(tools, { key: "n" });
  expect(note.getAttribute("aria-pressed")).toBe("true");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });

  const outside = document.createElement("button");
  document.body.appendChild(outside);
  fireEvent.keyDown(outside, { key: "v" });
  expect(note.getAttribute("aria-pressed")).toBe("true");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });
  outside.remove();

  fireEvent.keyDown(document.body, { key: "v" });
  expect(note.getAttribute("aria-pressed")).toBe("true");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });

  fireEvent.click(screen.getByText("Pick element"));
  const textarea = screen.getByRole("textbox", { name: /what should change/i });
  fireEvent.keyDown(textarea, { key: "v" });
  expect(note.getAttribute("aria-pressed")).toBe("true");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });
});

it("switches cleanly between Edit text, Look (via button and V), and Edit text again", async () => {
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  const tools = screen.getByRole("group", { name: "Canvas tool" });
  const look = within(tools).getByRole("button", { name: "Look" });
  const editText = screen.getByRole("button", { name: "Edit text" });

  fireEvent.click(editText);
  expect(editText.getAttribute("aria-pressed")).toBe("true");
  expect(look.getAttribute("aria-pressed")).toBe("false");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });

  fireEvent.click(look);
  expect(editText.getAttribute("aria-pressed")).toBe("false");
  expect(look.getAttribute("aria-pressed")).toBe("true");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: false });

  fireEvent.click(editText);
  expect(editText.getAttribute("aria-pressed")).toBe("true");
  expect(look.getAttribute("aria-pressed")).toBe("false");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });

  fireEvent.keyDown(tools, { key: "v" });
  expect(editText.getAttribute("aria-pressed")).toBe("false");
  expect(look.getAttribute("aria-pressed")).toBe("true");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: false });

  fireEvent.click(editText);
  expect(editText.getAttribute("aria-pressed")).toBe("true");
  expect(look.getAttribute("aria-pressed")).toBe("false");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });
});

it("ignores V shortcut from an SVG descendant inside a contentEditable element", async () => {
  const { container } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  const tools = screen.getByRole("group", { name: "Canvas tool" });
  const look = within(tools).getByRole("button", { name: "Look" });
  const note = within(tools).getByRole("button", { name: "Note" });

  const editable = document.createElement("div");
  editable.setAttribute("contenteditable", "true");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  editable.appendChild(svg);
  container.querySelector(".mockups-review")!.appendChild(editable);

  fireEvent.keyDown(svg, { key: "v" });
  expect(look.getAttribute("aria-pressed")).toBe("false");
  expect(note.getAttribute("aria-pressed")).toBe("true");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });
});

function makeMark(id: string, number: number, state: "open" | "closed"): ReviewMark {
  return {
    number,
    thread: { id, state, project_id: "p" },
    entries: [
      {
        id: `entry-${id}`,
        number: 1,
        thread_id: id,
        kind: "note",
        source: "local_user",
        author: { type: "user", id: "op", label: "Director" },
        body: `Note ${number}`,
        created_at: 1,
        recipients: [],
      },
    ],
    version: 1,
    page: 1,
    rect: [0.1, 0.2, 0.3, 0.1],
    key: "element:0.1",
    quote: "Heading",
    kept_version: null,
    addressed_version: null,
    sent: false,
    working: false,
    agent: null,
  } as unknown as ReviewMark;
}

it("inSurfaceFrame hides toolbar and rail at rest, publishes header state, and toggles floating Notes (close button + Escape)", async () => {
  fixture.review.open.mockResolvedValue({
    ...doc([makeMark("t-open", 1, "open"), makeMark("t-closed", 2, "closed")]),
    versions: [
      { number: 1, hash: "h1", source_hash: "h1", author: "File", created_at: 1, edits: [], texts: {} },
      { number: 2, hash: "h2", source_hash: "h2", author: "Director", created_at: 2, edits: [], texts: {} },
    ],
  });
  let header: MockupHeaderState | null = null;
  const onHeaderChange = vi.fn((next: MockupHeaderState | null) => {
    header = next;
  });

  const { container } = render(
    <MockupReviewHost inSurfaceFrame name="notify-settings" onHeaderChange={onHeaderChange} path={PATH} />,
  );
  await screen.findByTestId("served");

  expect(container.querySelector(".review-toolbar")).toBeNull();
  expect(screen.queryByRole("complementary", { name: "Notes" })).toBeNull();
  expect(header).not.toBeNull();
  expect(header!.versions.map((v) => v.number)).toEqual([1, 2]);
  expect(header!.version).toBe(2);
  expect(header!.openNotes).toBe(1);
  expect(header!.notesOpen).toBe(false);
  expect(header!.editingText).toBe(false);
  expect(header!.zoom).toBe(1);
  expect(header!.fitZoom).toBe(true);

  act(() => {
    header!.onToggleNotes();
  });
  expect(header!.notesOpen).toBe(true);
  const floating = container.querySelector(".review-floating-notes");
  expect(floating).not.toBeNull();
  const rail = within(floating as HTMLElement).getByRole("complementary", { name: "Notes" });
  // slice 1: the Notes panel has no Send; with nothing waiting, no Send shows at all.
  expect(within(rail).queryByRole("button", { name: /^Send/ })).toBeNull();
  expect(within(rail).queryByRole("group", { name: "Send waiting notes" })).toBeNull();

  fireEvent.click(within(rail).getByRole("button", { name: "Close notes" }));
  expect(header!.notesOpen).toBe(false);
  expect(container.querySelector(".review-floating-notes")).toBeNull();

  act(() => {
    header!.onToggleNotes();
  });
  expect(container.querySelector(".review-floating-notes")).not.toBeNull();
  fireEvent.keyDown(container.querySelector(".review-layer")!, { key: "Escape" });
  expect(header!.notesOpen).toBe(false);
  expect(container.querySelector(".review-floating-notes")).toBeNull();
});

it("inSurfaceFrame toggles Edit text and zoom via header callbacks while keeping picking synced", async () => {
  let header: MockupHeaderState | null = null;
  render(
    <MockupReviewHost
      inSurfaceFrame
      name="notify-settings"
      onHeaderChange={(next) => {
        header = next;
      }}
      path={PATH}
    />,
  );
  await screen.findByTestId("served");

  act(() => {
    header!.onToggleEditText();
  });
  expect(header!.editingText).toBe(true);
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });

  act(() => {
    header!.onSelectLook?.();
  });
  expect(header!.editingText).toBe(false);
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: false });

  act(() => {
    header!.onToggleEditText();
  });
  expect(header!.editingText).toBe(true);
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });

  act(() => {
    header!.onToggleEditText();
  });
  expect(header!.editingText).toBe(false);
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });

  act(() => {
    header!.onZoomIn();
  });
  expect(header!.zoom).toBe(1.2);
  expect(header!.fitZoom).toBe(false);

  act(() => {
    header!.onZoomReset();
  });
  expect(header!.zoom).toBe(1);
  expect(header!.fitZoom).toBe(false);

  act(() => {
    header!.onZoomOut();
  });
  expect(header!.zoom).toBe(0.8);
  expect(header!.fitZoom).toBe(false);

  act(() => {
    header!.onZoomFit();
  });
  expect(header!.zoom).toBe(1);
  expect(header!.fitZoom).toBe(true);
});

it("a version made elsewhere is in the list at once, while the page someone notes on stays", async () => {
  let header: MockupHeaderState | null = null;
  render(<MockupReviewHost path={PATH} name="notify-settings" inSurfaceFrame initialCanvasMode="note" onHeaderChange={(h) => { header = h; }} />);
  await screen.findByTestId("served");
  const at = (number: number) => ({ number, hash: `h${number}`, source_hash: `s${number}`, author: "Agent", created_at: number, edits: [], texts: {} });
  const comes = async (...numbers: number[]) => {
    fixture.review.open.mockResolvedValue({ ...doc(), versions: [doc().versions[0]!, ...numbers.map(at)] });
    await act(async () => { (fixture.port.subscribe.mock.calls.at(-1) as unknown as [(e: { subjectKind: null }) => void])[0]({ subjectKind: null }); });
  };
  await comes(2);
  expect(header!.versions?.map((v) => v.number)).toEqual([1, 2]);
  expect(header!.version).toBe(1);
  await comes(2, 3);
  expect(header!.versions).toHaveLength(3);
  expect(header!.version).toBe(1);
  // Chosen, a version is the newest again, and nothing holds the next one back while only looking.
  act(() => header!.onVersionChange?.(3));
  act(() => header!.onSelectLook?.());
  await comes(2, 3, 4);
  expect(header!.version).toBe(4);
});

it("header version change closes an open draft and Edit text from an older version jumps to latest", async () => {
  fixture.review.open.mockResolvedValue({
    ...doc(),
    versions: [
      { number: 1, hash: "h1", source_hash: "s1", author: "File", created_at: 1, edits: [], texts: { "element:0.3": "v1" } },
      { number: 2, hash: "h2", source_hash: "s2", author: "Director", created_at: 2, edits: [], texts: { "element:0.3": "v2" } },
    ],
  });
  let header: MockupHeaderState | null = null;
  render(
    <MockupReviewHost
      inSurfaceFrame
      name="notify-settings"
      onHeaderChange={(next) => {
        header = next;
      }}
      path={PATH}
    />,
  );
  await screen.findByTestId("served");
  expect(header!.version).toBe(2);

  fireEvent.click(screen.getByText("Pick element"));
  expect(screen.getByRole("textbox", { name: /what should change/i })).toBeTruthy();

  act(() => {
    header!.onVersionChange(1);
  });
  await waitFor(() => expect(header!.version).toBe(1));
  expect(screen.queryByRole("textbox", { name: /what should change/i })).toBeNull();

  act(() => {
    header!.onToggleEditText();
  });
  await waitFor(() => expect(header!.version).toBe(2));
  expect(header!.editingText).toBe(true);
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });
});

it("opens a second token for stored-version Compare, closes it on Escape and toggle while retaining primary, and closes all on unmount", async () => {
  let seq = 0;
  mockupOpen.mockImplementation(async () => {
    seq += 1;
    return {
      token: `t${seq}`,
      url: `https://lens-mockups.invalid/t${seq}/notify-settings.html`,
      partition: "lens-mockups",
      scripts: false,
    };
  });
  fixture.review.open.mockResolvedValue({
    ...doc(),
    versions: [
      { number: 1, hash: "h1", source_hash: "s1", author: "File", created_at: 1, edits: [], texts: { "element:0.3": "Old" } },
      { number: 2, hash: "h2", source_hash: "s2", author: "Director", created_at: 2, edits: [], texts: { "element:0.3": "New" } },
    ],
  });

  let header: MockupHeaderState | null = null;
  const { container, unmount } = render(
    <MockupReviewHost
      inSurfaceFrame
      name="notify-settings"
      onHeaderChange={(next) => {
        header = next;
      }}
      path={PATH}
    />,
  );
  await screen.findByTestId("served");
  expect(header!.canCompare).toBe(true);
  expect(header!.comparing).toBe(false);

  act(() => {
    header!.onToggleEditText();
    header!.onToggleNotes();
  });
  expect(header!.editingText).toBe(true);
  expect(header!.notesOpen).toBe(true);

  act(() => {
    header!.onToggleCompare?.();
  });
  expect(header!.comparing).toBe(true);
  expect(header!.editingText).toBe(false);
  expect(header!.notesOpen).toBe(false);

  await waitFor(() => expect(screen.getAllByTestId("mockups-compare-webview")).toHaveLength(2));
  expect(screen.getByText("1 change")).toBeTruthy();
  expect(mockupOpen).toHaveBeenCalledWith({ filePath: PATH, review: { version: 1, sourceHash: "s1" } });

  fireEvent.keyDown(container.querySelector(".mockups-compare-canvas")!, { key: "Escape" });
  await waitFor(() => expect(header!.comparing).toBe(false));
  expect(mockupClose).toHaveBeenCalledWith("t2");
  expect(mockupClose).not.toHaveBeenCalledWith("t1");
  expect(screen.getByTestId("served")).toBeTruthy();

  act(() => {
    header!.onToggleCompare?.();
  });
  await waitFor(() => expect(screen.getAllByTestId("mockups-compare-webview")).toHaveLength(2));

  act(() => {
    header!.onToggleCompare?.();
  });
  await waitFor(() => expect(header!.comparing).toBe(false));
  expect(mockupClose).toHaveBeenCalledWith("t3");
  expect(mockupClose).not.toHaveBeenCalledWith("t1");

  act(() => {
    header!.onToggleCompare?.();
  });
  await waitFor(() => expect(screen.getAllByTestId("mockups-compare-webview")).toHaveLength(2));

  unmount();
  expect(mockupClose).toHaveBeenCalledWith("t1");
  expect(mockupClose).toHaveBeenCalledWith("t4");
});

it("supports sibling-file version switching and Compare from disk", async () => {
  const firstRevisionAlphaPath = "/work/topic-mockups/notify-settings-v1a.html";
  const firstRevisionBetaPath = "/work/topic-mockups/notify-settings-v1b.html";
  let seq = 0;
  mockupOpen.mockImplementation(async () => {
    seq += 1;
    return {
      token: `t${seq}`,
      url: `https://lens-mockups.invalid/t${seq}/notify-settings.html`,
      partition: "lens-mockups",
      scripts: false,
    };
  });
  fixture.review.open.mockResolvedValue({ ...doc(), path: firstRevisionBetaPath });
  fixture.readTree.mockResolvedValue({
    path: "/work/topic-mockups",
    root: {
      name: "topic-mockups",
      path: "/work/topic-mockups",
      is_dir: true,
      children: [
        { name: "notify-settings-v1b.html", path: firstRevisionBetaPath, is_dir: false },
        { name: "notify-settings-v1a.html", path: firstRevisionAlphaPath, is_dir: false },
      ],
    },
    updated_at: 1,
  });

  const onSelectPath = vi.fn();
  let header: MockupHeaderState | null = null;
  render(
    <MockupReviewHost
      inSurfaceFrame
      name="notify-settings-v1b"
      onHeaderChange={(next) => {
        header = next;
      }}
      onSelectPath={onSelectPath}
      path={firstRevisionBetaPath}
    />,
  );

  await screen.findByTestId("served");
  await waitFor(() => expect(header!.versionOptions).toHaveLength(2));
  expect(header!.canCompare).toBe(true);
  expect(header!.versionOptions!.map((o) => ({ label: o.label, selected: o.selected }))).toEqual([
    { label: "v1a", selected: false },
    { label: "v1b", selected: true },
  ]);

  header!.versionOptions![0].onSelect();
  expect(onSelectPath).toHaveBeenCalledWith(firstRevisionAlphaPath);

  act(() => {
    header!.onToggleCompare?.();
  });
  await waitFor(() => expect(screen.getAllByTestId("mockups-compare-webview")).toHaveLength(2));
  expect(mockupOpen).toHaveBeenCalledWith({ filePath: firstRevisionAlphaPath });

  act(() => {
    header!.onToggleCompare?.();
  });
  await waitFor(() => expect(header!.comparing).toBe(false));
  expect(mockupClose).toHaveBeenCalledWith("t2");
  expect(mockupClose).not.toHaveBeenCalledWith("t1");
});

it("keeps left and right Compare pane selectors independent across 3+ stored versions", async () => {
  let seq = 0;
  mockupOpen.mockImplementation(async () => {
    seq += 1;
    return {
      token: `t${seq}`,
      url: `https://lens-mockups.invalid/t${seq}/notify-settings.html`,
      partition: "lens-mockups",
      scripts: false,
    };
  });
  fixture.review.open.mockResolvedValue({
    ...doc(),
    versions: [
      { number: 1, hash: "h1", source_hash: "s1", author: "File", created_at: 1, edits: [], texts: { k: "a" } },
      { number: 2, hash: "h2", source_hash: "s2", author: "Director", created_at: 2, edits: [], texts: { k: "b" } },
      { number: 3, hash: "h3", source_hash: "s3", author: "Box", created_at: 3, edits: [], texts: { k: "c" } },
    ],
  });

  let header: MockupHeaderState | null = null;
  render(
    <MockupReviewHost
      inSurfaceFrame
      name="notify-settings"
      onHeaderChange={(next) => {
        header = next;
      }}
      path={PATH}
    />,
  );

  await screen.findByTestId("served");
  expect(header!.versionLabel).toBe("v3");
  expect(header!.sourceHash).toBe("s3");

  act(() => {
    header!.onVersionChange(1);
  });
  await waitFor(() => expect(header!.version).toBe(1));

  act(() => {
    header!.onToggleCompare?.();
  });
  await waitFor(() => expect(screen.getAllByTestId("mockups-compare-webview")).toHaveLength(2));

  const leftSelect = screen.getByLabelText("Compare left version") as HTMLSelectElement;
  const rightSelect = screen.getByLabelText("Compare right version") as HTMLSelectElement;
  expect(leftSelect.value).toBe("1");
  expect(rightSelect.value).toBe("3");

  fireEvent.change(leftSelect, { target: { value: "2" } });
  await waitFor(() => expect(mockupOpen).toHaveBeenCalledWith({ filePath: PATH, review: { version: 2, sourceHash: "s2" } }));
  expect((screen.getByLabelText("Compare left version") as HTMLSelectElement).value).toBe("2");
  expect((screen.getByLabelText("Compare right version") as HTMLSelectElement).value).toBe("3");
  expect(header!.comparing).toBe(true);
});

it("keeps sibling Compare pane selectors independent across 3+ siblings without calling onSelectPath", async () => {
  const firstRevisionPath = "/work/topic-mockups/notify-settings-v1.html";
  const secondRevisionPath = "/work/topic-mockups/notify-settings-v2.html";
  const thirdRevisionPath = "/work/topic-mockups/notify-settings-v3.html";
  let seq = 0;
  mockupOpen.mockImplementation(async () => {
    seq += 1;
    return {
      token: `t${seq}`,
      url: `https://lens-mockups.invalid/t${seq}/notify-settings.html`,
      partition: "lens-mockups",
      scripts: false,
    };
  });
  fixture.review.open.mockResolvedValue({ ...doc(), path: thirdRevisionPath });
  fixture.readTree.mockResolvedValue({
    path: "/work/topic-mockups",
    root: {
      name: "topic-mockups",
      path: "/work/topic-mockups",
      is_dir: true,
      children: [
        { name: "notify-settings-v1.html", path: firstRevisionPath, is_dir: false },
        { name: "notify-settings-v2.html", path: secondRevisionPath, is_dir: false },
        { name: "notify-settings-v3.html", path: thirdRevisionPath, is_dir: false },
      ],
    },
    updated_at: 1,
  });

  const onSelectPath = vi.fn();
  let header: MockupHeaderState | null = null;
  render(
    <MockupReviewHost
      inSurfaceFrame
      name="notify-settings-v3"
      onHeaderChange={(next) => {
        header = next;
      }}
      onSelectPath={onSelectPath}
      path={thirdRevisionPath}
    />,
  );

  await screen.findByTestId("served");
  await waitFor(() => expect(header!.versionOptions).toHaveLength(3));
  expect(header!.versionLabel).toBe("v3");

  act(() => {
    header!.onToggleCompare?.();
  });
  await waitFor(() => expect(screen.getAllByTestId("mockups-compare-webview")).toHaveLength(2));
  expect((screen.getByLabelText("Compare left version") as HTMLSelectElement).value).toBe(secondRevisionPath);
  expect((screen.getByLabelText("Compare right version") as HTMLSelectElement).value).toBe(thirdRevisionPath);

  fireEvent.change(screen.getByLabelText("Compare right version"), { target: { value: firstRevisionPath } });
  await waitFor(() => expect(mockupOpen).toHaveBeenCalledWith({ filePath: firstRevisionPath }));
  expect(onSelectPath).not.toHaveBeenCalled();
  expect(header!.comparing).toBe(true);
  expect((screen.getByLabelText("Compare left version") as HTMLSelectElement).value).toBe(secondRevisionPath);
  expect((screen.getByLabelText("Compare right version") as HTMLSelectElement).value).toBe(firstRevisionPath);
});

it("retires a snapshot token returned after the pane unmounts", async () => {
  let finish!: (value: { token: string }) => void;
  mockupOpen.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const { unmount } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await waitFor(() => expect(mockupOpen).toHaveBeenCalledTimes(1));
  unmount();
  await act(async () => { finish({ token: "late" }); });
  expect(mockupClose).toHaveBeenCalledWith("late");
  expect(fixture.review.content).not.toHaveBeenCalled();
});

it("moves Look/Note out of the canvas overlay into header state when hosted in SurfaceFrame", async () => {
  const headerRef: { current: MockupHeaderState | null } = { current: null };
  render(
    <MockupReviewHost
      inSurfaceFrame
      name="notify-settings"
      onHeaderChange={(next) => {
        headerRef.current = next;
      }}
      path={PATH}
    />,
  );

  await screen.findByTestId("served");
  expect(screen.queryByRole("group", { name: "Canvas tool" })).toBeNull();
  expect(headerRef.current?.canvasMode).toBe("note");

  act(() => {
    headerRef.current?.onSelectLook?.();
  });
  await waitFor(() => expect(headerRef.current?.canvasMode).toBe("look"));
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: false });

  act(() => {
    headerRef.current?.onToggleEditText();
  });
  await waitFor(() => expect(headerRef.current?.editingText).toBe(true));

  act(() => {
    headerRef.current?.onSelectNote?.();
  });
  await waitFor(() => expect(headerRef.current?.editingText).toBe(false));
  expect(headerRef.current?.canvasMode).toBe("note");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });
});

it("hides the floating canvas card when floating Notes is open while keeping pins, and shows it when Notes is closed", async () => {
  fixture.review.open.mockResolvedValue({
    ...doc([makeMark("t1", 1, "open")]),
  });
  let header: MockupHeaderState | null = null;
  render(
    <MockupReviewHost
      inSurfaceFrame
      name="notify-settings"
      onHeaderChange={(next) => {
        header = next;
      }}
      path={PATH}
    />,
  );
  await screen.findByTestId("served");

  // Open Notes side panel
  act(() => {
    header!.onToggleNotes();
  });
  expect(screen.getByRole("complementary", { name: "Notes" })).toBeTruthy();

  // Pick an element -> draft renders inside Notes rail, NOT over canvas, while draft pin stays on canvas
  fireEvent.click(screen.getByText("Pick element"));
  expect(screen.getByTestId("mockup-draft-pin")).toBeTruthy();
  expect(within(screen.getByTestId("mockup-canvas-card")).queryByRole("textbox")).toBeNull();
  const rail = screen.getByRole("complementary", { name: "Notes" });
  const railDraft = within(rail).getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  fireEvent.change(railDraft, { target: { value: "Move button" } });

  // Close Notes -> floating card moves onto canvas with draft text preserved
  act(() => {
    header!.onToggleNotes();
  });
  expect(screen.queryByRole("complementary", { name: "Notes" })).toBeNull();
  expect(
    (within(screen.getByTestId("mockup-canvas-card")).getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement).value,
  ).toBe("Move button");

  // Reopen Notes -> floating card disappears from canvas again, numbered pin remains
  act(() => {
    header!.onToggleNotes();
  });
  expect(within(screen.getByTestId("mockup-canvas-card")).queryByRole("textbox")).toBeNull();
  expect(screen.getByTestId("mockup-canvas-pins").querySelector('[data-review-pin="t1"]')).toBeTruthy();

  // Clicking the canvas pin selects & expands the note inline inside Notes rail
  fireEvent.click(screen.getByTestId("mockup-canvas-pins").querySelector('[data-review-pin="t1"]')!);
  const reopenedRail = screen.getByRole("complementary", { name: "Notes" });
  expect(within(reopenedRail).getByRole("textbox", { name: "Reply" })).toBeTruthy();
  expect(within(screen.getByTestId("mockup-canvas-card")).queryByRole("textbox")).toBeNull();
});

it("offers @mention autocomplete in draft and reply, inserts @name + chip, keeps card open on Escape, and shows hint", async () => {
  fixture.delivery = {
    loading: false,
    targets: [
      {
        linkId: "link-translator",
        label: "translator",
        recipient: { projectId: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "translator" },
        state: "online",
      },
      {
        linkId: "link-clerk",
        label: "clerk",
        recipient: { projectId: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "clerk" },
        state: "online",
      },
    ],
    projectManagerLinkId: "link-translator",
    ownerLinkId: null,
    unavailableReason: null,
    storedRecipientLabel: () => null,
    send: vi.fn(),
  };
  fixture.review.open.mockResolvedValue({
    ...doc([makeMark("t1", 1, "open")]),
  });

  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");

  // Draft note @mention flow
  fireEvent.click(screen.getByText("Pick element"));
  // r1.1 #5 (Operator: visual, not wordy): no hint line in the comment box; the field's tooltip says it.
  expect(screen.queryByText("Mention @agent to route this note; Send sends all waiting notes")).toBeNull();
  const draftField = screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  expect(screen.getByRole("button", { name: "Save" }).getAttribute("title")).toBe("Mention @agent to route this note; Send sends all waiting notes");
  draftField.focus();
  fireEvent.change(draftField, { target: { value: "@tr", selectionStart: 3 } });

  await screen.findByRole("option", { name: /translator/i });
  // Escape closes mention popover without closing the note card
  fireEvent.keyDown(draftField, { key: "Escape" });
  expect(screen.queryByRole("option", { name: /translator/i })).toBeNull();
  expect(screen.getByRole("textbox", { name: /what should change/i })).toBeTruthy();

  // Reopen via @ button and pick manager
  fireEvent.click(screen.getByRole("button", { name: "Mention an agent" }));
  fireEvent.click(await screen.findByRole("option", { name: /translator/i }));
  expect(draftField.value).toContain("@translator ");
  // slice 3: the mention is the agent chip INSIDE the field (no chip row above it).
  const inField = (field: HTMLElement) =>
    [...field.closest(".lens-comments-mention-field")!.querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip")]
      .map((chip) => chip.textContent);
  expect(screen.queryByRole("group", { name: "Mentions" })).toBeNull();
  expect(inField(draftField)).toEqual(["@translator"]);
  expect(draftField.closest(".lens-comments-mention-field")!.textContent).not.toContain("mockup delivery lands next");

  // Reply @mention flow on an existing note
  const rail = screen.getByRole("complementary", { name: "Notes" });
  fireEvent.click(within(rail).getByRole("button", { name: /Note 1/ }));
  const replyField = screen.getByRole("textbox", { name: "Reply" }) as HTMLInputElement;
  replyField.focus();
  fireEvent.change(replyField, { target: { value: "Ask @c", selectionStart: 6 } });
  const workerOption = await screen.findByRole("option", { name: /clerk/i });
  fireEvent.click(workerOption);
  expect(replyField.value).toContain("@clerk ");
  expect(inField(replyField)).toEqual(["@clerk"]);
});

it("s1: shows mention chips on @mentioned notes and Not sent yet on every saved note still waiting", async () => {
  const mentionedMark = makeMark("t-mention", 1, "open");
  mentionedMark.entries[0]!.body = "Please ask @translator to tighten spacing";
  const plainMark = makeMark("t-plain", 2, "open");
  plainMark.entries[0]!.body = "Personal reminder about contrast";

  fixture.review.open.mockResolvedValue(doc([mentionedMark, plainMark]));
  // a chip is an agent resolved from the roster; give the project one named manager.
  fixture.delivery = rosterDelivery([rosterTarget("translator")]) as unknown as Record<string, unknown>;
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");

  const rail = screen.getByRole("complementary", { name: "Notes" });
  const mentionRow = within(rail).getByRole("button", { name: /Please ask @translator/ });
  const plainRow = within(rail).getByRole("button", { name: /Personal reminder/ });

  expect(within(mentionRow).getByText("@translator")).toBeTruthy();
  // Save never sends, so both rows carry the waiting dot.
  expect(within(mentionRow).getByTitle("Not sent yet")).toBeTruthy();
  expect(within(plainRow).getByTitle("Not sent yet")).toBeTruthy();

  // Opening the mentioned note shows @translator chip + Not sent yet in the card too
  fireEvent.click(mentionRow);
  const mentionedPanel = within(rail).getByRole("region", { name: "Note 1" });
  expect(within(mentionedPanel).getByText(/Please ask @translator/)).toBeTruthy();
  expect(within(mentionedPanel).getByText("Not sent yet")).toBeTruthy();

  // Opening the plain note: no @mention chip, and it waits like any saved note.
  fireEvent.click(plainRow);
  const plainPanel = within(rail).getByRole("region", { name: "Note 2" });
  expect(plainPanel.querySelector(".review-note-mentions")).toBeNull();
  expect(within(plainPanel).getByText("Not sent yet")).toBeTruthy();
});

it("keeps qualified namesake @worker.ops@other-computer as plain text without @worker.ops or Not sent yet promotion across delayed roster load", async () => {
  const qualifiedMark = makeMark("t-qualified", 1, "open");
  qualifiedMark.entries[0]!.body = "Ask @clerk.ops@other-computer about this";
  fixture.review.open.mockResolvedValue(doc([qualifiedMark]));
  // Delayed roster: starts empty/loading
  fixture.delivery = {
    loading: true,
    targets: [],
    projectManagerLinkId: null,
    ownerLinkId: null,
    unavailableReason: null,
    storedRecipientLabel: () => null,
    send: vi.fn(),
  };

  const { rerender } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");

  const rail = screen.getByRole("complementary", { name: "Notes" });
  const row = within(rail).getByRole("button", { name: /Ask @clerk\.ops@other-computer about this/ });
  expect(within(row).queryByText("@clerk.ops")).toBeNull();
  expect(within(row).queryByText("Not sent yet")).toBeNull();

  // Delayed roster resolves with local agent reviewer.ops
  fixture.delivery = {
    loading: false,
    targets: [
      {
        linkId: "link-clerk-ops",
        label: "clerk.ops",
        recipient: { projectId: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "clerk.ops" },
        state: "online",
      },
    ],
    projectManagerLinkId: "link-clerk-ops",
    ownerLinkId: null,
    unavailableReason: null,
    storedRecipientLabel: () => null,
    send: vi.fn(),
  };
  rerender(<MockupReviewHost name="notify-settings" path={PATH} />);

  const updatedRail = screen.getByRole("complementary", { name: "Notes" });
  const updatedRow = within(updatedRail).getByRole("button", { name: /Ask @clerk\.ops@other-computer about this/ });
  expect(within(updatedRow).queryByText("@clerk.ops")).toBeNull();
  expect(within(updatedRow).queryByText("Not sent yet")).toBeNull();

  fireEvent.click(updatedRow);
  const card = within(updatedRail).getByRole("region", { name: "Note 1" });
  expect(within(card).getByText("Ask @clerk.ops@other-computer about this")).toBeTruthy();
  expect(within(card).queryByText("@clerk.ops")).toBeNull();
  // slice 1: every waiting note says Not sent yet; the qualified handle is still no mention.
  expect(card.querySelector(".review-note-mentions")).toBeNull();
});

it("displays operator name + human avatar for user notes when proved, falls back to You when unproved, keeps Identicon for agents, and never stamps author on write", async () => {
  fixture.operator = { name: "Director" };
  const mark: ReviewMark = {
    number: 1,
    thread: { id: "t1", state: "open", project_id: "p" },
    entries: [
      {
        id: "e1",
        number: 1,
        thread_id: "t1",
        kind: "note",
        source: "local_user",
        author: { type: "user", id: "user", label: "User" },
        body: "Needs more contrast",
        created_at: 1,
        recipients: [],
      },
      {
        id: "e2",
        number: 2,
        thread_id: "t1",
        kind: "note",
        source: "agent",
        author: { type: "agent", id: "translator", label: "Translator" },
        body: "Updated in v2",
        created_at: 2,
        recipients: [],
      },
    ],
    version: 1,
    page: 1,
    rect: [0.1, 0.2, 0.3, 0.1],
    key: "element:0.1",
    quote: "Heading",
    kept_version: null,
    addressed_version: null,
    sent: false,
    working: false,
    agent: null,
  } as unknown as ReviewMark;

  fixture.review.open.mockResolvedValue(doc([mark]));
  fixture.review.note.mockResolvedValue({ ...doc([mark]), created_thread_id: "t-new" });

  const { rerender } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  expect(fixture.operatorOptions).toEqual({ projectId: "p" });

  const rail = screen.getByRole("complementary", { name: "Notes" });
  const row = within(rail).getByRole("button", { name: /Needs more contrast/ });
  expect(row.querySelector('[data-avatar="human"]')?.textContent).toBe("D");

  fireEvent.click(row);
  const threadCard = within(rail).getByRole("region", { name: "Note 1" });
  expect(within(threadCard).getByText("You")).toBeTruthy();
  expect(within(threadCard).queryByText("User")).toBeNull();
  const comments = threadCard.querySelectorAll(".lens-comments-card-entry");
  expect(comments[0]!.querySelector('[data-avatar="user"]')).toBeTruthy();
  expect(comments[1]!.querySelector('[data-avatar="user"]')).toBeNull();

  // Creating a note does NOT stamp durable author label on write
  fireEvent.click(screen.getByText("Pick element"));
  fireEvent.change(screen.getByRole("textbox", { name: /what should change/i }), {
    target: { value: "Tighter header" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(fixture.review.note).toHaveBeenCalledTimes(1));
  expect(fixture.review.note.mock.calls[0]?.[0]).toEqual({
    path: PATH,
    version: 1,
    page: 1,
    rect: [0.1, 0.2, 0.5, 0.05],
    key: "element:0.3",
    quote: "Quiet hours",
    body: "Tighter header",
    project_id: "p",
  });
  expect(fixture.review.note.mock.calls[0]?.[0]).not.toHaveProperty("author");

  // When operator proof drops to null, presentation falls back to "You"
  fixture.operator = null;
  rerender(<MockupReviewHost name="notify-settings" path={PATH} />);
  const updatedRail = screen.getByRole("complementary", { name: "Notes" });
  fireEvent.click(within(updatedRail).getByRole("button", { name: /Needs more contrast/ }));
  const unprovedCard = within(updatedRail).getByRole("region", { name: "Note 1" });
  expect(within(unprovedCard).getByText("You")).toBeTruthy();
  expect(within(unprovedCard).queryByText("Director")).toBeNull();
});

it("passes file projectId null (not activeProjectId) to operator attribution for projectless mock-ups so user notes render You", async () => {
  fixture.activeProjectId = "p";
  fixture.operator = { name: "Director" };
  const projectlessMark: ReviewMark = {
    number: 1,
    thread: { id: "t-projectless", state: "open", project_id: null },
    entries: [
      {
        id: "e1",
        number: 1,
        thread_id: "t-projectless",
        kind: "note",
        source: "local_user",
        author: { type: "user", id: "user", label: "User" },
        body: "Projectless note",
        created_at: 1,
        recipients: [],
      },
    ],
    version: 1,
    page: 1,
    rect: [0.1, 0.2, 0.3, 0.1],
    key: "element:0.1",
    quote: "Heading",
    kept_version: null,
    addressed_version: null,
    sent: false,
    working: false,
    agent: null,
  } as unknown as ReviewMark;

  fixture.review.open.mockResolvedValue({
    ...doc([projectlessMark]),
    project_id: null,
  });

  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  expect(fixture.operatorOptions).toEqual({ projectId: null });

  const rail = screen.getByRole("complementary", { name: "Notes" });
  const row = within(rail).getByRole("button", { name: /Projectless note/ });
  fireEvent.click(row);
  const card = within(rail).getByRole("region", { name: "Note 1" });
  expect(within(card).getByText("You")).toBeTruthy();
  expect(within(card).queryByText("Director")).toBeNull();
});

// notes reach the agent who owns the mock-up, inside or outside a project.

const GATEWAY = "http://127.0.0.1:4100";

function rosterTarget(name: string): CommentDeliveryTarget {
  const direct = { providerId: "lens.nexus", gatewayUrl: GATEWAY, agentId: `a_${name}`, node: null };
  return { linkId: `roster:${name}`, label: name, state: "online", recipient: fileOwnerRecipient(direct), direct, unlinked: true };
}

function rosterDelivery(targets: CommentDeliveryTarget[], send = vi.fn<CommentDelivery["send"]>(async () => ({
  status: "accepted" as const,
  providerId: "lens.nexus",
  messageId: "m1",
}))): CommentDelivery {
  return {
    loading: false,
    targets,
    projectManagerLinkId: null,
    ownerLinkId: null,
    unavailableReason: null,
    send,
  } as CommentDelivery;
}

function looseMark(id: string, number: number, body: string): ReviewMark {
  const mark = makeMark(id, number, "open");
  return {
    ...mark,
    thread: { ...mark.thread, project_id: null },
    entries: [{ ...mark.entries[0]!, id: `e-${id}`, body }],
  } as unknown as ReviewMark;
}

function storedOwner(target: CommentDeliveryTarget): CommentFileOwnershipView {
  return {
    path: PATH,
    storageKind: "record",
    owner: { kind: "agent", id: target.label, label: target.label, direct: target.direct },
    source: "record",
    projectId: null,
  };
}

function showCanvas(container: HTMLElement) {
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1000);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(container.querySelector<HTMLElement>(".mockups-canvas")!, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 900, 700));
  vi.spyOn(container.querySelector<HTMLElement>(".mockups-artboard")!, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(20, 20, 860, 1200));
  // step 2: a screenshot needs each sent note's pin on the visible canvas.
  container.querySelectorAll<HTMLElement>("[data-review-pin]").forEach((pin, index) => {
    vi.spyOn(pin, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100 + index * 40, 19, 19));
  });
}

/**
 * the comments store for a send. `review_send_entry` picks each note's entry;
 * `addressEntry` gives every recipient the note's own text; an accepted receipt makes the note
 * read as sent, as the store computes it. The capture bridge is stubbed so a test can prove no
 * screenshot is taken.
 */
function wireSend(marks: ReviewMark[]) {
  fixture.review.sendEntry.mockImplementation(async (_path: string, threadId: string, _version?: number, entryId?: string) => {
    const mark = marks.find((m) => m.thread.id === threadId)!;
    return entryId ? mark.entries.find((e) => e.id === entryId)! : mark.entries.at(-1)!;
  });
  const store = addressingPort((entryId) => marks.flatMap((m) => m.entries).find((e) => e.id === entryId)?.body ?? "");
  fixture.port.addressEntry.mockImplementation(store.addressEntry);
  fixture.port.recordReceipt.mockImplementation(async (_snapshotId: string, receipt: { state?: string }) => {
    if (receipt?.state !== "accepted_by_bus") return;
    const open = fixture.review.open.getMockImplementation();
    if (open) {
      fixture.review.open.mockImplementation(async (...args: unknown[]) => {
        const file = (await (open as (...a: unknown[]) => Promise<ReviewFile>)(...args));
        return { ...file, marks: file.marks.map((m) => ({ ...m, sent: true })) };
      });
    }
  });
  const capture = vi.fn(async () => ({ sha256: "a".repeat(64) }));
  window.lensElectron = {
    ...(window.lensElectron as object),
    captureReviewSnapshot: capture,
  } as unknown as NonNullable<Window["lensElectron"]>;
  return capture;
}

/** Each Nexus send as [recipient label, text]. */
const sendsOf = (delivery: CommentDelivery) =>
  (delivery.send as ReturnType<typeof vi.fn>).mock.calls.map(([to, message]) =>
    [(to as CommentDeliveryTarget).label, (message as { text: string }).text]);

it("defaults the owner of a mock-up outside any project to the agent whose chat message opened it", async () => {
  const coordinator = rosterTarget("translator");
  fixture.crossDelivery = rosterDelivery([coordinator, rosterTarget("clerk")]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  render(<MockupReviewHost name="notify-settings" path={PATH} sourceAgent="translator" />);
  await waitFor(() =>
    expect(fixture.port.setFileOwner).toHaveBeenCalledWith(PATH, {
      kind: "agent",
      id: "translator",
      label: "translator",
      direct: coordinator.direct,
    }),
  );
  expect(await screen.findByRole("button", { name: "File owner: @translator" })).toBeTruthy();
});

it("falls back to the folder's .mockup-owner for a mock-up outside any project", async () => {
  const worker = rosterTarget("clerk");
  fixture.crossDelivery = rosterDelivery([rosterTarget("translator"), worker]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue({
    path: PATH,
    storageKind: "record",
    owner: { kind: "agent", id: "clerk", label: "clerk", recipient: null },
    source: "mockup_owner",
    projectId: null,
  });
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await waitFor(() =>
    expect(fixture.port.setFileOwner).toHaveBeenCalledWith(PATH, { kind: "agent", id: "clerk", label: "clerk", direct: worker.direct }),
  );
  expect(await screen.findByRole("button", { name: "File owner: @clerk" })).toBeTruthy();
});

it("the maker in.mockup-owner outranks the agent whose chat opened the mock-up", async () => {
  const scribe = rosterTarget("philologist");
  fixture.crossDelivery = rosterDelivery([rosterTarget("translator"), scribe]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue({
    path: PATH,
    storageKind: "record",
    owner: { kind: "agent", id: "Philologist", label: "Philologist", recipient: null },
    source: "mockup_owner",
    projectId: null,
  });
  render(<MockupReviewHost name="notify-settings" path={PATH} sourceAgent="translator" />);
  await waitFor(() =>
    expect(fixture.port.setFileOwner).toHaveBeenCalledWith(PATH, {
      kind: "agent",
      id: "philologist",
      label: "philologist",
      direct: scribe.direct,
    }),
  );
  expect(fixture.port.setFileOwner).toHaveBeenCalledTimes(1);
  expect(await screen.findByRole("button", { name: "File owner: @philologist" })).toBeTruthy();
});

it("never saves the chat agent over a.mockup-owner it cannot reach", async () => {
  fixture.crossDelivery = rosterDelivery([rosterTarget("translator")]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue({
    path: PATH,
    storageKind: "record",
    owner: { kind: "agent", id: "Philologist", label: "Philologist", recipient: null },
    source: "mockup_owner",
    projectId: null,
  });
  render(<MockupReviewHost name="notify-settings" path={PATH} sourceAgent="translator" />);
  expect(await screen.findByRole("button", { name: "File owner: @Philologist" })).toBeTruthy();
  await act(async () => undefined);
  expect(fixture.port.setFileOwner).not.toHaveBeenCalled();
});

it("never saves the chat agent over a.mockup-owner naming Operator", async () => {
  fixture.crossDelivery = rosterDelivery([rosterTarget("translator")]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue({
    path: PATH,
    storageKind: "record",
    owner: { kind: "human", id: "director", label: "Director", recipient: null },
    source: "mockup_owner",
    projectId: null,
  });
  render(<MockupReviewHost name="notify-settings" path={PATH} sourceAgent="translator" />);
  expect(await screen.findByRole("button", { name: "File owner: Director" })).toBeTruthy();
  await act(async () => undefined);
  expect(fixture.port.setFileOwner).not.toHaveBeenCalled();
});

it("keeps an owner already stored in Lens over the chat it was opened from", async () => {
  const worker = rosterTarget("clerk");
  fixture.crossDelivery = rosterDelivery([rosterTarget("translator"), worker]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue(storedOwner(worker));
  render(<MockupReviewHost name="notify-settings" path={PATH} sourceAgent="translator" />);
  expect(await screen.findByRole("button", { name: "File owner: @clerk" })).toBeTruthy();
  await act(async () => undefined);
  expect(fixture.port.setFileOwner).not.toHaveBeenCalled();
});

it("puts the owner chip in the pane header when hosted in the surface frame", async () => {
  const coordinator = rosterTarget("translator");
  fixture.crossDelivery = rosterDelivery([coordinator]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue(storedOwner(coordinator));
  let header: MockupHeaderState | null = null;
  render(
    <MockupReviewHost inSurfaceFrame name="notify-settings" onHeaderChange={(next) => (header = next)} path={PATH} />,
  );
  await screen.findByTestId("served");
  await waitFor(() => expect(header?.ownerControl).toBeTruthy());
  render(<>{header!.ownerControl}</>);
  expect(await screen.findByRole("button", { name: "File owner: @translator" })).toBeTruthy();
});

it("the Send island sends every waiting note to the owner, one Nexus send per note with its own text, no screenshot", async () => {
  const coordinator = rosterTarget("translator");
  const delivery = rosterDelivery([coordinator]);
  fixture.crossDelivery = delivery as unknown as Record<string, unknown>;
  const marks = [looseMark("t1", 1, "@translator Tighten header"), looseMark("t2", 2, "@translator Bigger button")];
  fixture.review.open.mockResolvedValue({ ...doc(marks), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue(storedOwner(coordinator));
  const capture = wireSend(marks);
  const { container } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  showCanvas(container);
  const bar = await screen.findByRole("group", { name: "Send waiting notes" });
  const send = within(bar).getByRole("button", { name: "Send 2 to translator" });
  await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
  expect(within(bar).queryByRole("button", { name: "Include screenshot" })).toBeNull();
  fireEvent.click(send);
  await waitFor(() => expect(delivery.send).toHaveBeenCalledTimes(2));
  expect(sendsOf(delivery)).toEqual([["translator", "@translator Tighten header"], ["translator", "@translator Bigger button"]]);
  expect(fixture.review.sendEntry.mock.calls).toEqual([[PATH, "t1", 1, "e-t1"], [PATH, "t2", 1, "e-t2"]]);
  expect(fixture.port.recordReceipt).toHaveBeenCalledWith("e-t1:translator", {
    state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m1",
  });
  expect(capture).not.toHaveBeenCalled();
  expect(within(await sentIsland()).getByRole("status").textContent).toBe("Sent to @translator");
});

it.each(["desktop", "phone"])("%s: Save keeps the mentioned note and Send delivers it", async (device) => {
  const coordinator = rosterTarget("translator");
  const delivery = rosterDelivery([coordinator, rosterTarget("clerk")]);
  fixture.crossDelivery = delivery as unknown as Record<string, unknown>;
  const created = looseMark("t-new", 1, "@translator tighten this");
  let current: ReviewFile = { ...doc(), project_id: null };
  fixture.review.open.mockImplementation(async () => current);
  fixture.review.note.mockImplementation(async () => {
    current = { ...doc([created]), project_id: null };
    return { ...current, created_thread_id: "t-new" };
  });
  const capture = wireSend([created]);
  if (device === "phone") {
    fixture.realCanvas = true;
    vi.stubGlobal("fetch", async () => new Response(HTML));
    mockupOpen.mockResolvedValue({ partition: "lens-mobile", url: "https://lens-mockups.invalid/" + "a".repeat(32) + "/a.html" });
  }
  const { container } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  if (device === "phone") {
    await waitFor(() => expect(container.querySelector("iframe")?.contentWindow).toBeTruthy());
    const frame = container.querySelector("iframe")!;
    const { port1, port2 } = new MessageChannel();
    const hello = (source: Window | null) => window.dispatchEvent(new MessageEvent("message", {
      data: "lens-mockup-picker", origin: "null", source, ports: [port1],
    }));
    hello(window);
    expect(port1.onmessage).toBeNull();
    hello(frame.contentWindow);
    expect(port1.onmessage).toBeTypeOf("function");
    port2.postMessage({ type: "pick", key: "element:0", quote: "Réglages", x: .1, y: .2, width: .5, height: .05 });
    await screen.findByRole("textbox", { name: /what should change/i });
    port2.close();
  } else {
    await screen.findByTestId("served");
    showCanvas(container);
    fireEvent.click(screen.getByText("Pick element"));
  }
  const field = screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  field.focus();
  fireEvent.change(field, { target: { value: "@tr", selectionStart: 3 } });
  fireEvent.click(await screen.findByRole("option", { name: /translator/i }));
  expect(field.value).toContain("@translator ");
  fireEvent.change(field, { target: { value: "@translator tighten this" } });
  fireEvent.click(screen.getByText("Save"));
  // Save never sends: the mention only says who gets the note.
  const bar = await screen.findByRole("group", { name: "Send waiting notes" });
  expect(delivery.send).not.toHaveBeenCalled();
  fireEvent.click(within(bar).getByRole("button", { name: "Send 1 to translator" }));

  await waitFor(() => expect(delivery.send).toHaveBeenCalledTimes(1));
  expect(fixture.review.sendEntry).toHaveBeenCalledWith(PATH, "t-new", 1, "e-t-new");
  expect(fixture.port.addressEntry).toHaveBeenCalledExactlyOnceWith("e-t-new", [
    expect.objectContaining({ label: "translator", agentId: "a_translator" }),
  ]);
  expect((delivery.send as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toEqual(coordinator);
  expect(sendsOf(delivery)).toEqual([["translator", "@translator tighten this"]]);
  // a send never captures the page.
  expect(capture).not.toHaveBeenCalled();
});

it("a standalone mock-up sends to its owner and each mentioned live agent; a name two live agents share is not sent and says so", async () => {
  // the case: peer owns the mock-up (no project). Author is live on the roster and also linked
  // into a project under an older session id that still reads as present, so two live agents are
  // named Author. a name that is not exactly one live agent is not sent; the
  // island says so. The owner and @translator still get it.
  const names = ["Orator", "Orst", "mentor", "moderator", "validator", "Steward", "translator"];
  const live = Object.fromEntries(names.map((name) => [name, rosterTarget(name)]));
  const staleIntegratorLink: CommentDeliveryTarget = {
    linkId: "link-egregore-lens-orator", label: "Orator", state: "online",
    recipient: { projectId: "egregore-lens", kind: "nexus-agent", source: GATEWAY, targetId: "a_s_old_orator_session" },
  };
  const delivery = rosterDelivery([...names.map((name) => live[name]!), staleIntegratorLink]);
  fixture.crossDelivery = delivery as unknown as Record<string, unknown>;
  fixture.port.getFileOwner.mockResolvedValue(storedOwner(live.moderator!));
  const body = "trying to add someone else like @Orator however Orator doesnt resolve @translator";
  const created = looseMark("t-orator", 1, body);
  let current: ReviewFile = { ...doc(), project_id: null };
  fixture.review.open.mockImplementation(async () => current);
  fixture.review.note.mockImplementation(async () => {
    current = { ...doc([created]), project_id: null };
    return { ...current, created_thread_id: "t-orator" };
  });
  const capture = wireSend([created]);
  const { container } = render(<MockupReviewHost name="compact-composer-mockups" path={PATH} />);
  await screen.findByTestId("served");
  showCanvas(container);

  fireEvent.click(screen.getByText("Pick element"));
  const field = screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  field.focus();
  fireEvent.change(field, { target: { value: "@Or", selectionStart: 3 } });
  expect(await screen.findByRole("option", { name: /Orator/ })).toBeTruthy();
  fireEvent.change(field, { target: { value: body } });
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(fixture.review.note).toHaveBeenCalledWith(expect.objectContaining({ body })));
  const bar = await screen.findByRole("group", { name: "Send waiting notes" });
  fireEvent.click(within(bar).getByRole("button", { name: "Send 1 to moderator, translator" }));

  await waitFor(() => expect(delivery.send).toHaveBeenCalledTimes(2));
  expect((delivery.send as ReturnType<typeof vi.fn>).mock.calls.map(([to]) => to)).toEqual([live.moderator, live.translator]);
  expect(fixture.port.addressEntry).toHaveBeenCalledTimes(1);
  expect(capture).not.toHaveBeenCalled();
  const result = await screen.findByRole("group", { name: "Send waiting notes" });
  await waitFor(() => expect(within(result).getByRole("status").textContent).toBe("Sent to @moderator @translator"));
  expect(within(result).getByRole("alert").textContent).toBe("@Orator matches more than one live agent; it was not sent to them.");
});

// No Mockups comment box offers a
// screenshot, in any layout, and a send never captures the canvas.

type MockupLayout = "rail" | "floating card" | "floating notes";

async function openMockupCommentBox(layout: MockupLayout, pinRect?: DOMRect) {
  let header: MockupHeaderState | null = null;
  const utils = render(
    layout === "rail" ? (
      <MockupReviewHost name="notify-settings" path={PATH} />
    ) : (
      <MockupReviewHost inSurfaceFrame name="notify-settings" onHeaderChange={(next) => (header = next)} path={PATH} />
    ),
  );
  await screen.findByTestId("served");
  if (layout === "floating notes") {
    await waitFor(() => expect(header).not.toBeNull());
    act(() => {
      header!.onToggleNotes();
    });
    expect(utils.container.querySelector(".review-floating-notes")).not.toBeNull();
  }
  showCanvas(utils.container);
  // After showCanvas: its per-element rects stay; the note pin a save draws gets this one.
  if (pinRect) pinsAt(pinRect);
  fireEvent.click(screen.getByText("Pick element"));
  const field = screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  const box = field.closest<HTMLElement>(".review-card-foot")!;
  if (layout === "floating card") {
    expect(within(screen.getByTestId("mockup-canvas-card")).getByRole("dialog", { name: "Note 1" })).toBeTruthy();
  }
  return { ...utils, field, box };
}

/** Every review pin, including one drawn after a save, sits at this spot on the visible canvas. */
function pinsAt(rect: DOMRect) {
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.dataset.reviewPin ? rect : original.call(this);
  });
}

it.each(["rail", "floating card", "floating notes"] as const)(
  "the Mockups comment box (%s) has no camera; Save is its only control beside the field",
  async (layout) => {
    fixture.crossDelivery = rosterDelivery([rosterTarget("translator")]) as unknown as Record<string, unknown>;
    fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
    const { box } = await openMockupCommentBox(layout);
    expect(within(box).queryByRole("button", { name: "Include screenshot" })).toBeNull();
    expect(within(box).getByRole("button", { name: "Save" })).toBeTruthy();
  },
);

// slice 1 (Operator 12-09, TH-544): Save never sends, even with an @mention. A saved
// note waits; ONE Send island at the bottom right of the page sends every waiting note to its
// owner plus the agents it mentions. The Notes footer has no Send.

function island() {
  return screen.findByRole("group", { name: "Send waiting notes" });
}

/** The island once it confirms a send. */
async function sentIsland() {
  return waitFor(() => {
    const group = screen.getByRole("group", { name: "Send waiting notes" });
    expect(group.getAttribute("data-state")).toBe("sent");
    return group;
  });
}

function initialFixture(marks: ReviewMark[] = [], versions?: ReviewFile["versions"]) {
  const coordinator = rosterTarget("translator");
  const worker = rosterTarget("clerk");
  const delivery = rosterDelivery([coordinator, worker]);
  fixture.crossDelivery = delivery as unknown as Record<string, unknown>;
  let current: ReviewFile = { ...doc(marks), project_id: null, ...(versions ? { versions } : {}) };
  fixture.review.open.mockImplementation(async () => current);
  fixture.port.getFileOwner.mockResolvedValue(storedOwner(coordinator));
  const setCurrent = (next: ReviewFile) => {
    current = next;
  };
  return { coordinator, worker, delivery, setCurrent, current: () => current };
}

it("s1: Save never sends, even when the note @mentions an agent; it waits on the one Send island", async () => {
  const { delivery, setCurrent } = initialFixture();
  const created = looseMark("t-new", 1, "@clerk tighten this");
  fixture.review.note.mockImplementation(async () => {
    setCurrent({ ...doc([created]), project_id: null });
    return { ...doc([created]), project_id: null, created_thread_id: "t-new" };
  });
  const { container } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  showCanvas(container);
  // Nothing waits yet: no Send anywhere on the page.
  expect(screen.queryByRole("group", { name: "Send waiting notes" })).toBeNull();
  fireEvent.click(screen.getByText("Pick element"));
  const field = screen.getByRole("textbox", { name: /what should change/i });
  fireEvent.change(field, { target: { value: "@clerk tighten this" } });
  expect(field.closest(".lens-comments-mention-field")?.querySelector('[data-owner="true"]')).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(fixture.review.note).toHaveBeenCalledWith(expect.objectContaining({ body: "@clerk tighten this" })));

  const bar = await island();
  expect(within(bar).getByRole("button", { name: "Send 1 to clerk" })).toBeTruthy();
  expect(fixture.review.sendEntry).not.toHaveBeenCalled();
  expect(fixture.port.addressEntry).not.toHaveBeenCalled();
  expect(delivery.send).not.toHaveBeenCalled();
  // The saved card says it has not gone yet.
  const card = screen.getByRole("region", { name: "Note 1" });
  expect(within(card).getByText("Not sent yet")).toBeTruthy();
});

it("previews and sends a plain saved note to the current owner after reassignment", async () => {
  const { setCurrent, delivery, worker } = initialFixture();
  fixture.review.note.mockImplementation(async ({ body }: { body: string }) => {
    const created = looseMark("t-new", 1, body);
    wireSend([created]);
    setCurrent({ ...doc([created]), project_id: null });
    return { ...doc([created]), project_id: null, created_thread_id: "t-new" };
  });
  const view = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  await screen.findByRole("button", { name: /File owner: @?translator/ });
  fireEvent.click(screen.getByText("Pick element"));
  fireEvent.change(screen.getByRole("textbox", { name: /what should change/i }), { target: { value: "tighten this" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await within(await island()).findByRole("button", { name: "Send 1 to translator" });
  view.unmount();
  fixture.port.getFileOwner.mockResolvedValue(storedOwner(worker));
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  const send = await within(await island()).findByRole<HTMLButtonElement>("button", { name: "Send 1 to clerk" });
  await waitFor(() => expect(send.disabled).toBe(false));
  fireEvent.click(send);
  await sentIsland();
  expect(sendsOf(delivery)).toEqual([["clerk", "tighten this"]]);
});

it("Send sends a note to the owner then to the @worker it mentions, one Nexus send each with the note's text; a note naming the owner reaches it once; nothing is captured or attached", async () => {
  const marks = [looseMark("t1", 1, "@translator @clerk tighten this"), looseMark("t2", 2, "@translator bigger, thanks @translator")];
  const { delivery } = initialFixture(marks);
  const capture = wireSend(marks);
  const { container } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  showCanvas(container);
  const bar = await island();
  const send = within(bar).getByRole<HTMLButtonElement>("button", { name: "Send 2 to translator, clerk" });
  await waitFor(() => expect(send.disabled).toBe(false));
  expect(within(bar).queryByRole("button", { name: "Include screenshot" })).toBeNull();
  fireEvent.click(send);
  await waitFor(() => expect(delivery.send).toHaveBeenCalledTimes(3));
  expect(sendsOf(delivery)).toEqual([
    ["translator", "@translator @clerk tighten this"],
    ["clerk", "@translator @clerk tighten this"],
    ["translator", "@translator bigger, thanks @translator"],
  ]);
  expect(fixture.port.addressEntry.mock.calls.map(([entryId, asked]) =>
    [entryId, (asked as { label: string }[]).map((row) => row.label)])).toEqual([
    ["e-t1", ["translator", "clerk"]],
    ["e-t2", ["translator"]],
  ]);
  expect(capture).not.toHaveBeenCalled();
  for (const [, text] of sendsOf(delivery)) expect(text).not.toMatch(/Attachments|snapshot|\.png/i);
  expect(within(await sentIsland()).getByRole("status").textContent).toBe("Sent to @translator @clerk");
});

it("Send again keeps the note on today's version, sends it with that version, and shows Nexus's error", async () => {
  const sent = { ...looseMark("t1", 1, "@translator tighten this"), sent: true, resend: true };
  sent.entries = [{ ...sent.entries[0], recipients: [{ label: "translator", recipient: { kind: "nexus-agent", source: "test", target_id: "a_triage" },
    delivery: { state: "accepted_by_bus" } }] }] as never;
  const { coordinator, current } = initialFixture([sent]);
  const nexus = nexusSend({ translator: "Gateway refused: session closed" });
  fixture.crossDelivery = rosterDelivery([coordinator], nexus.send) as unknown as Record<string, unknown>;
  wireSend([sent]);
  fixture.review.keep.mockImplementation(async () => current());
  const { container } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  showCanvas(container);
  fireEvent.click(await screen.findByRole("button", { name: /tighten this/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Send again" }));
  expect(await screen.findByText("Not sent to @translator: Gateway refused: session closed")).toBeTruthy();
  expect(fixture.review.keep.mock.calls).toEqual([[PATH, "t1", 1]]);
  expect(fixture.review.sendEntry.mock.calls).toEqual([[PATH, "t1", 1]]);
  expect(nexus.send).toHaveBeenCalledTimes(1);
});

it("a Nexus error for one recipient is shown in Nexus's words, the other is still sent, and there is no Retry", async () => {
  const marks = [looseMark("t1", 1, "@translator @clerk tighten this")];
  const { coordinator, worker } = initialFixture(marks);
  const nexus = nexusSend({ clerk: "Gateway refused: session closed" });
  const delivery = rosterDelivery([coordinator, worker], nexus.send);
  fixture.crossDelivery = delivery as unknown as Record<string, unknown>;
  wireSend(marks);
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  const send = within(await island()).getByRole<HTMLButtonElement>("button", { name: "Send 1 to translator, clerk" });
  await waitFor(() => expect(send.disabled).toBe(false));
  fireEvent.click(send);
  const done = await sentIsland();
  expect(within(done).getByRole("status").textContent).toBe("Sent to @translator");
  expect(within(done).getByRole("alert").textContent).toBe("Not sent to @clerk: Gateway refused: session closed");
  expect(nexus.calls.map(([label]) => label)).toEqual(["translator", "clerk"]);
  expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  // Nothing sends again by itself.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(nexus.send).toHaveBeenCalledTimes(2);
});

it("an owner id that is not a live agent gets nothing and the island says so; the mentioned agent still gets it, and an unknown @name is named", async () => {
  const marks = [looseMark("t1", 1, "Please @clerk fix the label, cc @zed")];
  const { worker } = initialFixture(marks);
  const away = { ...rosterTarget("translator"), state: "unavailable" as const };
  const delivery = rosterDelivery([away, worker]);
  fixture.crossDelivery = delivery as unknown as Record<string, unknown>;
  wireSend(marks);
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  const send = within(await island()).getByRole<HTMLButtonElement>("button", { name: "Send 1 to clerk" });
  await waitFor(() => expect(send.disabled).toBe(false));
  fireEvent.click(send);
  await waitFor(() => expect(delivery.send).toHaveBeenCalledTimes(1));
  expect(sendsOf(delivery)).toEqual([["clerk", "Please @clerk fix the label, cc @zed"]]);
  const done = await sentIsland();
  expect(within(done).getByRole("status").textContent).toBe("Sent to @clerk");
  const problems = within(done).getAllByRole("alert").map((line) => line.textContent);
  expect(problems).toHaveLength(2);
  expect(problems[0]).toMatch(/^The owner \S+ isn't a live agent, so it was not sent to them\.$/);
  expect(problems[1]).toBe("@zed isn't a live agent.");
});

it("Send resolves @worker at the click: worker replaced by another agent named worker after Save, the send reaches the live worker", async () => {
  const { coordinator, worker, setCurrent } = initialFixture();
  const created = looseMark("t-new", 1, "@clerk tighten this");
  fixture.review.note.mockImplementation(async () => {
    setCurrent({ ...doc([created]), project_id: null });
    return { ...doc([created]), project_id: null, created_thread_id: "t-new" };
  });
  wireSend([created]);
  const view = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  fireEvent.click(screen.getByText("Pick element"));
  fireEvent.change(screen.getByRole("textbox", { name: /what should change/i }), { target: { value: "@clerk tighten this" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await island();
  // After Save, the old reviewer leaves and a different agent named reviewer is live.
  const newWorker: CommentDeliveryTarget = {
    ...rosterTarget("clerk"),
    linkId: "roster:clerk-2",
    direct: { providerId: "lens.nexus", gatewayUrl: GATEWAY, agentId: "a_clerk_2", node: null },
  };
  newWorker.recipient = fileOwnerRecipient(newWorker.direct!);
  const after = rosterDelivery([coordinator, newWorker]);
  fixture.crossDelivery = after as unknown as Record<string, unknown>;
  view.rerender(<MockupReviewHost name="notify-settings" path={PATH} />);
  const send = within(await island()).getByRole<HTMLButtonElement>("button", { name: "Send 1 to clerk" });
  await waitFor(() => expect(send.disabled).toBe(false));
  fireEvent.click(send);
  await waitFor(() => expect(after.send).toHaveBeenCalledTimes(1));
  expect((after.send as ReturnType<typeof vi.fn>).mock.calls.map(([to]) => (to as CommentDeliveryTarget).direct?.agentId))
    .toEqual(["a_clerk_2"]);
  expect(worker.direct?.agentId).toBe("a_clerk");
});

it("s1: the Notes footer has no Send and no camera; the island is the one Send", async () => {
  initialFixture([looseMark("t1", 1, "Tighten header")]);
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  const rail = screen.getByRole("complementary", { name: "Notes" });
  expect(within(rail).queryByRole("button", { name: /^Send/ })).toBeNull();
  expect(within(rail).queryByRole("button", { name: "Include screenshot" })).toBeNull();
  const bar = await island();
  expect(within(bar).getAllByRole("button", { name: /^Send/ })).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: /^Send \d/ })).toHaveLength(1);
});

it("s1: notes on a page that is not the newest version cannot be sent; the island says why", async () => {
  const versions = [
    { number: 1, hash: "h1", source_hash: "h1", author: "File", created_at: 1, edits: [], texts: {} },
    { number: 2, hash: "h2", source_hash: "h2", author: "translator", created_at: 2, edits: [], texts: {} },
  ];
  let header: MockupHeaderState | null = null;
  initialFixture([looseMark("t1", 1, "Tighten header")], versions);
  render(<MockupReviewHost inSurfaceFrame name="notify-settings" onHeaderChange={(next) => (header = next)} path={PATH} />);
  await screen.findByTestId("served");
  await waitFor(() => expect(header).not.toBeNull());
  act(() => header!.onVersionChange(1));
  const bar = await island();
  await waitFor(() => expect((within(bar).getByRole("button", { name: /^Send 1/ }) as HTMLButtonElement).disabled).toBe(true));
  expect(within(bar).getByText("Switch to the latest version to send.")).toBeTruthy();
});

it("an unaddressed draft does not block a different note's mentions", async () => {
  const marks = [looseMark("t1", 1, "Tighten header"), looseMark("t2", 2, "Ask (@clerk)")];
  const delivery = rosterDelivery([rosterTarget("translator"), rosterTarget("clerk")]);
  fixture.crossDelivery = delivery as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(marks), project_id: null });
  wireSend(marks);
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  const bar = await island();
  fireEvent.click(within(bar).getByRole("button", { name: "Send 2 to clerk" }));
  await waitFor(() => expect(delivery.send).toHaveBeenCalledOnce());
  expect(sendsOf(delivery)).toEqual([["clerk", expect.stringContaining("Ask (@clerk)")]]);
  expect(await screen.findByText(/Note 1 has no owner and mentions no agent/)).toBeTruthy();
});

it("s1: with no owner, a note without a mention cannot be sent and the island asks for a file owner", async () => {
  fixture.crossDelivery = rosterDelivery([rosterTarget("translator"), rosterTarget("clerk")]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc([looseMark("t1", 1, "Tighten header")]), project_id: null });
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  const bar = await island();
  expect((within(bar).getByRole("button", { name: /^Send 1/ }) as HTMLButtonElement).disabled).toBe(true);
  expect(within(bar).getByText("Choose a file owner")).toBeTruthy();
});

it("s1: a reply is saved, not sent, and waits on the island", async () => {
  const sentMark = { ...looseMark("t1", 1, "@clerk tighten"), sent: true } as unknown as ReviewMark;
  const { delivery, setCurrent } = initialFixture([sentMark]);
  const reply = { ...sentMark.entries[0]!, id: "e-r", number: 2, body: "@clerk and match the radius", recipients: [] };
  fixture.port.appendComment.mockImplementation(async () => {
    // As the store computes it: the latest user entry is unsent, so the mark is no longer sent.
    setCurrent({ ...doc([{ ...sentMark, sent: false, entries: [sentMark.entries[0]!, reply] } as unknown as ReviewMark]), project_id: null });
    return reply;
  });
  // The first entry was delivered already.
  (sentMark.entries[0] as unknown as { recipients: unknown[] }).recipients = [
    { id: "r1", delivery: { state: "accepted_by_bus" }, recipient: { project_id: null, kind: "nexus-agent", source: GATEWAY, target_id: "a_clerk" } },
  ];
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  expect(screen.queryByRole("group", { name: "Send waiting notes" })).toBeNull();
  const rail = screen.getByRole("complementary", { name: "Notes" });
  fireEvent.click(within(rail).getByRole("button", { name: /tighten/ }));
  fireEvent.change(screen.getByRole("textbox", { name: "Reply" }), { target: { value: "@clerk and match the radius" } });
  fireEvent.click(screen.getByRole("button", { name: "Save reply" }));
  await waitFor(() => expect(fixture.port.appendComment).toHaveBeenCalledWith("t1", "@clerk and match the radius"));
  const bar = await island();
  expect(within(bar).getByRole("button", { name: "Send 1 to clerk" })).toBeTruthy();
  expect(fixture.review.sendEntry).not.toHaveBeenCalled();
  expect(delivery.send).not.toHaveBeenCalled();
});

it("a saved reply preserves the authored text without sending", async () => {
  const sentMark = { ...looseMark("t1", 1, "@translator tighten"), sent: true } as unknown as ReviewMark;
  const { delivery } = initialFixture([sentMark]);
  fixture.port.appendComment.mockImplementation(async (_id: string, body: string) => ({ ...sentMark.entries[0]!, id: "e-r", number: 2, body, recipients: [] }));
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  await waitFor(() => expect(screen.getByRole("button", { name: /File owner: @?translator/ })).toBeTruthy());
  const rail = screen.getByRole("complementary", { name: "Notes" });
  fireEvent.click(within(rail).getByRole("button", { name: /tighten/ }));
  fireEvent.change(screen.getByRole("textbox", { name: "Reply" }), { target: { value: "match the radius" } });
  fireEvent.click(screen.getByRole("button", { name: "Save reply" }));
  await waitFor(() => expect(fixture.port.appendComment).toHaveBeenCalledOnce());
  expect(fixture.port.appendComment).toHaveBeenCalledWith("t1", "match the radius");
  expect(fixture.review.sendEntry).not.toHaveBeenCalled();
  expect(fixture.port.addressEntry).not.toHaveBeenCalled();
  expect(delivery.send).not.toHaveBeenCalled();
});

//: a note goes to the agents it @mentions plus the owner, the owner first.
it("the island sends a note that mentions @worker to the owner and to worker, counting the note once", async () => {
  const marks = [looseMark("t1", 1, "@translator @clerk tighten this")];
  const { delivery } = initialFixture(marks);
  wireSend(marks);
  const { container } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  showCanvas(container);
  const bar = await island();
  const send = within(bar).getByRole("button", { name: "Send 1 to translator, clerk" });
  await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
  expect(within(bar).getByTitle("translator: note 1")).toBeTruthy();
  expect(within(bar).getByTitle("clerk: note 1")).toBeTruthy();
  fireEvent.click(send);

  await waitFor(() => expect(delivery.send).toHaveBeenCalledTimes(2));
  const sentTo = (delivery.send as ReturnType<typeof vi.fn>).mock.calls.map(([to]) => (to as CommentDeliveryTarget).label);
  expect(sentTo).toEqual(["translator", "clerk"]);
  // one record of who it goes to, then one Nexus send each.
  expect(fixture.port.addressEntry).toHaveBeenCalledExactlyOnceWith("e-t1", [
    expect.objectContaining({ label: "translator", agentId: "a_translator" }),
    expect.objectContaining({ label: "clerk", agentId: "a_clerk" }),
  ]);
  expect(within(await sentIsland()).getByRole("status").textContent).toBe("Sent to @translator @clerk");
});

// Sender r1.2 (policy, not a defect): the Send island belongs to the FILE under review, by path.
// MockupReviewHost keys its visit by path, so re-selecting the same mock-up keeps its review
// (island, camera, the in-flight send), and that send completes it. Another path is another
// review: its island starts idle and an earlier file's send, whenever it settles, never changes
// it. The earlier send's receipt is still recorded for its own file.
type SendAnswer = Awaited<ReturnType<CommentDelivery["send"]>>;
function heldSend() {
  let settle!: (answer: SendAnswer) => void;
  const send = vi.fn<CommentDelivery["send"]>(() => new Promise<SendAnswer>((resolve) => { settle = resolve; }));
  return { send, settle: (answer: SendAnswer) => settle(answer) };
}
const answerFor = (outcome: "accepted" | "refused"): SendAnswer => outcome === "accepted"
  ? { status: "accepted", providerId: "lens.nexus", messageId: "m-held" }
  : { status: "refused", reason: "The provider refused the send." };

it.each(["accepted", "refused"] as const)(
  "re-selecting the same mock-up while its send is pending keeps the island; that send completes it (%s)",
  async (outcome) => {
    const marks = [looseMark("t1", 1, "Tighten header")];
    const { coordinator, worker } = initialFixture(marks);
    // As review.py computes it, only an accepted receipt makes a note read as sent; a refused
    // send's receipt is recorded as failed and the note keeps waiting.
    wireSend(marks);
    const held = heldSend();
    fixture.crossDelivery = rosterDelivery([coordinator, worker], held.send) as unknown as Record<string, unknown>;
    const view = render(<MockupReviewHost name="notify-settings" path={PATH} />);
    await screen.findByTestId("served");
    showCanvas(view.container);
    const bar = await island();
    const send = within(bar).getByRole<HTMLButtonElement>("button", { name: "Send 1 to translator" });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(held.send).toHaveBeenCalledOnce());
    expect((await island()).getAttribute("data-state")).toBe("sending");

    // The same path again (a re-selection): the same review, still sending.
    view.rerender(<MockupReviewHost name="notify-settings" path={PATH} />);
    const again = await island();
    expect(again.getAttribute("data-state")).toBe("sending");
    expect(within(again).getByRole("button", { name: "Sending 1 to translator" })).toBeTruthy();

    // The pending send settles on this island.
    await act(async () => held.settle(answerFor(outcome)));
    await waitFor(() => expect(fixture.port.recordReceipt).toHaveBeenCalledWith("e-t1:translator", expect.anything()));
    if (outcome === "accepted") {
      const done = await sentIsland();
      expect(within(done).getByRole("status").textContent).toBe("Sent to @translator");
    } else {
      // Nexus's answer is said; the note still waits for the ordinary Send. No Retry.
      expect(await screen.findByText("Not sent to @translator: The provider refused the send.")).toBeTruthy();
      const ready = await island();
      await waitFor(() => expect(ready.getAttribute("data-state")).toBe("ready"));
      expect(within(ready).getByRole<HTMLButtonElement>("button", { name: "Send 1 to translator" }).disabled).toBe(false);
      expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
      expect(held.send).toHaveBeenCalledOnce();
    }
  },
);

it.each(["accepted", "refused"] as const)(
  "switching to another mock-up while a send is pending gives it an idle island that the old send never changes (%s)",
  async (outcome) => {
    const PATH_B = "/work/topic-mockups/other-settings.html";
    const markA = looseMark("t1", 1, "Tighten header");
    const markB = looseMark("tb1", 1, "Note on B");
    const { coordinator, worker } = initialFixture([markA]);
    fixture.review.open.mockImplementation(async (p: string) =>
      ({ ...doc(p === PATH_B ? [markB] : [markA]), path: p, project_id: null }));
    fixture.port.getFileOwner.mockImplementation(async (p: string) => ({ ...storedOwner(coordinator), path: p }));
    wireSend([markA, markB]);
    // Only A's receipt is under test here; it must not mark B's note as sent.
    fixture.port.recordReceipt.mockImplementation(async () => undefined);
    const held = heldSend();
    fixture.crossDelivery = rosterDelivery([coordinator, worker], held.send) as unknown as Record<string, unknown>;
    const view = render(<MockupReviewHost name="notify-settings" path={PATH} />);
    await screen.findByTestId("served");
    showCanvas(view.container);
    const barA = await island();
    const sendA = within(barA).getByRole<HTMLButtonElement>("button", { name: "Send 1 to translator" });
    await waitFor(() => expect(sendA.disabled).toBe(false));
    fireEvent.click(sendA);
    await waitFor(() => expect(held.send).toHaveBeenCalledOnce());
    expect((await island()).getAttribute("data-state")).toBe("sending");

    // Another path: B's own review, idle.
    view.rerender(<MockupReviewHost name="other-settings" path={PATH_B} />);
    await waitFor(() => expect(within(screen.getByRole("group", { name: "Send waiting notes" }))
      .getByRole("button", { name: "Send 1 to translator" })).toBeTruthy());
    const barB = await island();
    expect(barB.getAttribute("data-state")).toBe("ready");

    // A settles: its receipt is recorded for A; B's island and page do not change.
    await act(async () => held.settle(answerFor(outcome)));
    await waitFor(() => expect(fixture.port.recordReceipt).toHaveBeenCalledWith("e-t1:translator", expect.anything()));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const after = await island();
    expect(after.getAttribute("data-state")).toBe("ready");
    expect(within(after).getByRole<HTMLButtonElement>("button", { name: "Send 1 to translator" }).disabled).toBe(false);
    expect(screen.queryByText(/The provider refused the send/)).toBeNull();
    expect(held.send).toHaveBeenCalledOnce();
  },
);

it("two places with the same board share its requests, and neither asks while it cannot be seen", async () => {
  vi.useFakeTimers();
  try {
    const screenOf = screenStandIn();
    let current = doc();
    fixture.review.open.mockImplementation(async () => current);
    render(<>
      <div data-testid="one"><MockupReviewHost name="notify-settings" path={PATH} /></div>
      <div data-testid="two"><MockupReviewHost name="notify-settings" path={PATH} /></div>
    </>);
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await pass(1000);
    expect(fixture.review.open).toHaveBeenCalledTimes(1);
    const askedIn = async (ms: number) => { fixture.review.open.mockClear(); await pass(ms); return fixture.review.open.mock.calls.length; };
    expect(await askedIn(600_000)).toBe(0);
    const comesBack = async () => { fixture.review.open.mockClear(); window.dispatchEvent(new Event("focus")); await pass(100); return fixture.review.open.mock.calls.length; };
    expect(await comesBack()).toBe(1);
    screenOf.show(screen.getByTestId("one"), false);
    await pass(10);
    expect(await comesBack()).toBe(1);
    screenOf.show(screen.getByTestId("two"), false);
    await pass(10);
    expect(await comesBack()).toBe(0);
    current = doc([makeMark("t1", 1, "open")]);
    screenOf.show(screen.getByTestId("one"), true);
    expect(await askedIn(100)).toBe(1);
    expect(within(screen.getByTestId("one")).getAllByTestId("mockup-canvas-pins")[0]!.childElementCount).toBe(1);
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

it("keeps a half-written note while its pane is hidden and shown again, also when an answer came meanwhile", async () => {
  const screenOf = screenStandIn();
  render(<div data-testid="pane"><MockupReviewHost name="notify-settings" path={PATH} /></div>);
  fireEvent.click(await screen.findByText("Pick element"));
  const field = () => screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  fireEvent.change(field(), { target: { value: "Half a tho" } });
  await act(async () => { screenOf.show(screen.getByTestId("pane"), false); });
  fixture.review.open.mockImplementation(async () => doc([makeMark("t1", 1, "open")]));
  fixture.review.open.mockClear();
  await act(async () => { screenOf.show(screen.getByTestId("pane"), true); });
  await waitFor(() => expect(screen.getByTestId("mockup-canvas-pins").querySelector("[data-review-pin=t1]")).toBeTruthy());
  expect(fixture.review.open).toHaveBeenCalledTimes(1);
  expect(field().value).toBe("Half a tho");
});

it("parks an open draft on explicit header version switch, pins restored older drafts across incoming versions, releases after save, and preserves element-edit pins", async () => {
  const testPath = `${PATH}.pin-check`;
  const subs = new Set<(event: unknown) => void>();
  fixture.port.subscribe.mockImplementation((listener: (event: unknown) => void) => {
    subs.add(listener);
    return () => void subs.delete(listener);
  });
  const makeFile = (top: number, marks: ReviewMark[] = []): ReviewFile => ({
    ...doc(marks),
    path: testPath,
    versions: Array.from({ length: top }, (_, i) => ({
      number: i + 1,
      hash: `h${i + 1}`,
      source_hash: `s${i + 1}`,
      author: i === 0 ? "Operator" : "Agent",
      created_at: i + 1,
      edits: [],
      texts: {},
    })),
  });
  let currentTop = 2;
  const savedNotes: { version: number; key?: string; body: string }[] = [];
  fixture.review.open.mockImplementation(async () => makeFile(currentTop));
  fixture.review.note.mockImplementation(async (input: { version: number; key?: string; body: string }) => {
    savedNotes.push({ version: input.version, key: input.key, body: input.body });
    const id = `n-${savedNotes.length}`;
    return { ...makeFile(currentTop, [makeMark(id, input.version, "open")]), created_thread_id: id };
  });
  const pushVersion = async (nextTop: number) => {
    currentTop = nextTop;
    await act(async () => {
      for (const listener of [...subs]) listener({ subjectKind: null });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  };

  let header: MockupHeaderState | null = null;
  const firstMount = render(
    <MockupReviewHost
      inSurfaceFrame
      name="notify-settings"
      onHeaderChange={(next) => { header = next; }}
      path={testPath}
    />,
  );
  await screen.findByTestId("served");
  await waitFor(() => expect(header?.version).toBe(2));

  // 1. Header version switch while a draft is open parks the draft instead of saving it on the new version.
  act(() => { header!.onVersionChange(1); });
  await waitFor(() => expect(header?.version).toBe(1));
  fireEvent.click(screen.getByText("Pick element"));
  const field = () => screen.queryByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement | null;
  fireEvent.change(field()!, { target: { value: "Draft from v1" } });
  act(() => { header!.onVersionChange(2); });
  await waitFor(() => expect(header?.version).toBe(2));
  expect(field()).toBeNull();
  expect(screen.getByRole("list", { name: "Notes not saved yet" }).textContent).toContain("Draft from v1");

  // 2. Resuming "Draft from v1" while viewing v2 restores v1 (never saves v1's anchor onto v2).
  fireEvent.click(screen.getByRole("button", { name: "Go on writing" }));
  await waitFor(() => expect(header?.version).toBe(1));
  await waitFor(() => expect(field()?.value).toBe("Draft from v1"));
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(savedNotes).toHaveLength(1));
  expect(savedNotes[0]).toMatchObject({ version: 1, key: "element:0.3" });
  expect(savedNotes[0]!.body).toContain("Draft from v1");

  // 3. Restore v1 draft while latest is v2, then receive v3: stays pinned on v1 and saves against v1 with exact anchor.
  act(() => { header!.onVersionChange(1); });
  await waitFor(() => expect(header?.version).toBe(1));
  fireEvent.click(screen.getByText("Pick element"));
  fireEvent.change(field()!, { target: { value: "Pinned on v1" } });
  firstMount.unmount();

  header = null;
  const secondMount = render(
    <MockupReviewHost
      inSurfaceFrame
      name="notify-settings"
      onHeaderChange={(next) => { header = next; }}
      path={testPath}
    />,
  );
  await screen.findByTestId("served");
  await waitFor(() => expect(field()?.value).toBe("Pinned on v1"));
  await waitFor(() => expect(header?.version).toBe(1));
  await pushVersion(3);
  await waitFor(() => expect(header?.version).toBe(1));
  expect(screen.getByText(/v3 is ready/)).toBeTruthy();
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(savedNotes).toHaveLength(2));
  expect(savedNotes[1]).toMatchObject({ version: 1, key: "element:0.3" });
  expect(savedNotes[1]!.body).toContain("Pinned on v1");

  // 4. After saving, the automatic pin releases to latest (v3).
  await waitFor(() => expect(header?.version).toBe(3));
  secondMount.unmount();

  // 5. An element-edit auto-pin survives incoming versions, and releases once element edit ends.
  header = null;
  const editMount = render(
    <MockupReviewHost
      inSurfaceFrame
      name="notify-settings"
      onHeaderChange={(next) => { header = next; }}
      path={testPath}
      elementEdit={{ edit: { on: true, ops: [], select: null, marks: [], hot: null }, onInspect: vi.fn() }}
    />,
  );
  await screen.findByTestId("served");
  await waitFor(() => expect(header?.version).toBe(3));
  await pushVersion(4);
  await waitFor(() => expect(header?.version).toBe(3));
  await pushVersion(5);
  await waitFor(() => expect(header?.version).toBe(3));
  act(() => { header!.onSelectLook?.(); });
  editMount.rerender(
    <MockupReviewHost
      inSurfaceFrame
      name="notify-settings"
      onHeaderChange={(next) => { header = next; }}
      path={testPath}
      elementEdit={null}
    />,
  );
  await waitFor(() => expect(header?.version).toBe(5));

  // 6. Leaving Note -> Look without placing a note releases the automatic pin, while a manual version choice stays put.
  act(() => { header!.onSelectNote?.(); });
  await pushVersion(6);
  await waitFor(() => expect(header?.version).toBe(5));
  act(() => { header!.onSelectLook?.(); });
  await waitFor(() => expect(header?.version).toBe(6));
  act(() => { header!.onVersionChange(2); });
  await waitFor(() => expect(header?.version).toBe(2));
  act(() => { header!.onSelectNote?.(); });
  await pushVersion(7);
  act(() => { header!.onSelectLook?.(); });
  await waitFor(() => expect(header?.version).toBe(2));
});
