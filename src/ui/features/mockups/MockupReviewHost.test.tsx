// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReviewFile, ReviewMark } from "@/runtime/types/reviews";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { fileOwnerRecipient, type CommentFileOwnershipView } from "@/ports/comments/CommentsPort";
import type { MockupCanvasProps } from "./MockupCanvas";
import type { MockupHeaderState } from "./mockupHeader";
import { MockupReviewHost, htmlFromDataUrl } from "./MockupReviewHost";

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
    subscribe: vi.fn(() => () => undefined),
    appendComment: vi.fn(),
    closeThread: vi.fn(),
    reopenThread: vi.fn(),
    getFileOwner: vi.fn(),
    setFileOwner: vi.fn(),
    listRecipients: vi.fn(async () => []),
    addRecipient: vi.fn(),
    admitForDelivery: vi.fn(),
    recordReceipt: vi.fn(),
    prepareDeliveryBatch: vi.fn(),
    recordBatchReceipt: vi.fn(),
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
// T-1128 step 2: a test can mount the real canvas, so it sees the marks a screenshot shows.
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
const base64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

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
  fixture.review.content.mockImplementation(async () => ({ data_url: "data:text/html;base64," + base64(HTML) }));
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
  vi.restoreAllMocks();
  delete (window as { lensElectron?: unknown }).lensElectron;
});

it("serves the shown version's HTML from memory on the mock-up partition", async () => {
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  expect((await screen.findByTestId("served")).textContent).toBe(
    "lens-mockups https://lens-mockups.invalid/t1/notify-settings.html",
  );
  expect(fixture.review.content).toHaveBeenCalledWith(PATH, 1);
  expect(mockupOpen).toHaveBeenCalledWith({ filePath: PATH, html: HTML });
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
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  const send = screen.getByRole("button", { name: /^Send/ });
  expect((send as HTMLButtonElement).disabled).toBe(true);
  expect(send.getAttribute("title")).toBe("Agent delivery is unavailable");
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

it("reads stored versions from base64 and percent-encoded data URLs", () => {
  expect(htmlFromDataUrl("data:text/html;base64," + base64(HTML))).toBe(HTML);
  expect(htmlFromDataUrl("data:text/html," + encodeURIComponent(HTML))).toBe(HTML);
  expect(() => htmlFromDataUrl("bytes-1")).toThrow("This version has no readable HTML.");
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
        author: { type: "user", id: "op", label: "Operator" },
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
      { number: 2, hash: "h2", source_hash: "h2", author: "Operator", created_at: 2, edits: [], texts: {} },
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
  const send = within(rail).getByRole("button", { name: /^Send/ }) as HTMLButtonElement;
  expect(send.disabled).toBe(true);
  expect(send.getAttribute("title")).toBe("Agent delivery is unavailable");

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

it("header version change closes an open draft and Edit text from an older version jumps to latest", async () => {
  fixture.review.open.mockResolvedValue({
    ...doc(),
    versions: [
      { number: 1, hash: "h1", source_hash: "s1", author: "File", created_at: 1, edits: [], texts: { "element:0.3": "v1" } },
      { number: 2, hash: "h2", source_hash: "s2", author: "Operator", created_at: 2, edits: [], texts: { "element:0.3": "v2" } },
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
      { number: 2, hash: "h2", source_hash: "s2", author: "Operator", created_at: 2, edits: [], texts: { "element:0.3": "New" } },
    ],
  });
  fixture.review.content.mockImplementation(async (_p, v) => ({
    data_url: "data:text/html;base64," + base64(`<h1>v${v}</h1>`),
  }));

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
  expect(fixture.review.content).toHaveBeenCalledWith(PATH, 1);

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
      { number: 2, hash: "h2", source_hash: "s2", author: "Operator", created_at: 2, edits: [], texts: { k: "b" } },
      { number: 3, hash: "h3", source_hash: "s3", author: "Box", created_at: 3, edits: [], texts: { k: "c" } },
    ],
  });
  fixture.review.content.mockImplementation(async (_p, v) => ({
    data_url: "data:text/html;base64," + base64(`<h1>v${v}</h1>`),
  }));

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
  await waitFor(() => expect(fixture.review.content).toHaveBeenCalledWith(PATH, 2));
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

it("does not call mockupOpen when unmounted while content loading is in flight", async () => {
  let resolveContent!: (value: { data_url: string }) => void;
  fixture.review.content.mockImplementation(
    () =>
      new Promise<{ data_url: string }>((resolve) => {
        resolveContent = resolve;
      }),
  );

  const { unmount } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await waitFor(() => expect(fixture.review.content).toHaveBeenCalledTimes(1));

  unmount();
  await act(async () => {
    resolveContent({ data_url: "data:text/html;base64," + base64(HTML) });
  });
  expect(mockupOpen).not.toHaveBeenCalled();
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
        linkId: "link-coordinator",
        label: "coordinator",
        recipient: { projectId: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "coordinator" },
        state: "online",
      },
      {
        linkId: "link-bravo",
        label: "bravo",
        recipient: { projectId: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "bravo" },
        state: "online",
      },
    ],
    projectManagerLinkId: "link-coordinator",
    askerLinkId: null,
    assigneeLinkId: null,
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
  expect(screen.getByText("To send to an agent, type @")).toBeTruthy();
  const draftField = screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  draftField.focus();
  fireEvent.change(draftField, { target: { value: "@tr", selectionStart: 3 } });

  await screen.findByRole("option", { name: /coordinator/i });
  // Escape closes mention popover without closing the note card
  fireEvent.keyDown(draftField, { key: "Escape" });
  expect(screen.queryByRole("option", { name: /coordinator/i })).toBeNull();
  expect(screen.getByRole("textbox", { name: /what should change/i })).toBeTruthy();

  // Reopen via @ button and pick coordinator
  fireEvent.click(screen.getByRole("button", { name: "Mention an agent" }));
  fireEvent.click(await screen.findByRole("option", { name: /coordinator/i }));
  expect(draftField.value).toContain("@coordinator ");
  expect(screen.getByRole("group", { name: "Mentions" }).textContent).toContain("@coordinator");
  expect(screen.getByRole("group", { name: "Mentions" }).textContent).not.toContain("mockup delivery lands next");

  // Reply @mention flow on an existing note
  const rail = screen.getByRole("complementary", { name: "Notes" });
  fireEvent.click(within(rail).getByRole("button", { name: /Note 1/ }));
  const replyField = screen.getByRole("textbox", { name: "Reply" }) as HTMLInputElement;
  replyField.focus();
  fireEvent.change(replyField, { target: { value: "Ask @b", selectionStart: 6 } });
  const workerOption = await screen.findByRole("option", { name: /bob/i });
  fireEvent.click(workerOption);
  expect(replyField.value).toContain("@bravo ");
  expect(screen.getByRole("group", { name: "Mentions" }).textContent).toContain("@bravo");
});

it("shows mention chips and Not sent yet on saved @mentioned notes, and omits Not sent yet on plain notes", async () => {
  const mentionedMark = makeMark("t-mention", 1, "open");
  mentionedMark.entries[0]!.body = "Please ask @coordinator to tighten spacing";
  const plainMark = makeMark("t-plain", 2, "open");
  plainMark.entries[0]!.body = "Personal reminder about contrast";

  fixture.review.open.mockResolvedValue(doc([mentionedMark, plainMark]));
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");

  const rail = screen.getByRole("complementary", { name: "Notes" });
  const mentionRow = within(rail).getByRole("button", { name: /Please ask @coordinator/ });
  const plainRow = within(rail).getByRole("button", { name: /Personal reminder/ });

  expect(within(mentionRow).getByText("@coordinator")).toBeTruthy();
  expect(within(mentionRow).getByText("Not sent yet")).toBeTruthy();
  expect(within(plainRow).queryByText("Not sent yet")).toBeNull();
  expect(rail.querySelector(".review-unsent")).toBeNull();

  // Opening the mentioned note shows @coordinator chip + Not sent yet in the card too
  fireEvent.click(mentionRow);
  const mentionedPanel = within(rail).getByRole("region", { name: "Note 1" });
  expect(within(mentionedPanel).getByText("@coordinator")).toBeTruthy();
  expect(within(mentionedPanel).getByText("Not sent yet")).toBeTruthy();

  // Opening the plain note has neither @mention chip nor Not sent yet
  fireEvent.click(plainRow);
  const plainPanel = within(rail).getByRole("region", { name: "Note 2" });
  expect(within(plainPanel).queryByText("Not sent yet")).toBeNull();
});

it("keeps qualified namesake @worker.ops@agent-box as plain text without @worker.ops or Not sent yet promotion across delayed roster load", async () => {
  const qualifiedMark = makeMark("t-qualified", 1, "open");
  qualifiedMark.entries[0]!.body = "Ask @bravo.ops@agent-box about this";
  fixture.review.open.mockResolvedValue(doc([qualifiedMark]));
  // Delayed roster: starts empty/loading
  fixture.delivery = {
    loading: true,
    targets: [],
    projectManagerLinkId: null,
    askerLinkId: null,
    assigneeLinkId: null,
    unavailableReason: null,
    storedRecipientLabel: () => null,
    send: vi.fn(),
  };

  const { rerender } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");

  const rail = screen.getByRole("complementary", { name: "Notes" });
  const row = within(rail).getByRole("button", { name: /Ask @bob\.ops@agent-box about this/ });
  expect(within(row).queryByText("@bravo.ops")).toBeNull();
  expect(within(row).queryByText("Not sent yet")).toBeNull();

  // Delayed roster resolves with local agent bravo.ops
  fixture.delivery = {
    loading: false,
    targets: [
      {
        linkId: "link-bravo-ops",
        label: "bravo.ops",
        recipient: { projectId: "p", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "bravo.ops" },
        state: "online",
      },
    ],
    projectManagerLinkId: "link-bravo-ops",
    askerLinkId: null,
    assigneeLinkId: null,
    unavailableReason: null,
    storedRecipientLabel: () => null,
    send: vi.fn(),
  };
  rerender(<MockupReviewHost name="notify-settings" path={PATH} />);

  const updatedRail = screen.getByRole("complementary", { name: "Notes" });
  const updatedRow = within(updatedRail).getByRole("button", { name: /Ask @bob\.ops@agent-box about this/ });
  expect(within(updatedRow).queryByText("@bravo.ops")).toBeNull();
  expect(within(updatedRow).queryByText("Not sent yet")).toBeNull();

  fireEvent.click(updatedRow);
  const card = within(updatedRail).getByRole("region", { name: "Note 1" });
  expect(within(card).getByText("Ask @bravo.ops@agent-box about this")).toBeTruthy();
  expect(within(card).queryByText("@bravo.ops")).toBeNull();
  expect(within(card).queryByText("Not sent yet")).toBeNull();
});

it("displays operator name + human avatar for user notes when proved, falls back to You when unproved, keeps Identicon for agents, and never stamps author on write", async () => {
  fixture.operator = { name: "Operator" };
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
        author: { type: "agent", id: "coordinator", label: "Coordinator" },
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
  expect(row.querySelector('[data-avatar="human"]')?.textContent).toBe("E");

  fireEvent.click(row);
  const threadCard = within(rail).getByRole("region", { name: "Note 1" });
  expect(within(threadCard).getByText("Operator")).toBeTruthy();
  expect(within(threadCard).queryByText("User")).toBeNull();
  const articles = threadCard.querySelectorAll("article.review-entry");
  expect(articles[0]!.querySelector('[data-avatar="human"]')?.textContent).toBe("E");
  expect(articles[1]!.querySelector('[data-avatar="human"]')).toBeNull();
  expect(articles[1]!.querySelector(".review-avatar svg")).toBeTruthy();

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
  expect(within(unprovedCard).queryByText("Operator")).toBeNull();
});

it("passes file projectId null (not activeProjectId) to operator attribution for projectless mock-ups so user notes render You", async () => {
  fixture.activeProjectId = "p";
  fixture.operator = { name: "Operator" };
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
  expect(within(card).queryByText("Operator")).toBeNull();
});

// T-1172: notes reach the agent who owns the mock-up, inside or outside a project.

const GATEWAY = "http://127.0.0.1:4100";
const SNAPSHOT = "a".repeat(64);
const BATCH_BODY =
  "HTML review comments on " + PATH + ":\n\n1. Tighten header\n\nAttachments:\n- Review snapshot: /lens/review-snapshots/a.png\n  thumbnail: /lens/review-snapshots/a.png";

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
    askerLinkId: null,
    assigneeLinkId: null,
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
  // T-1128 step 2: a screenshot needs each sent note's pin on the visible canvas.
  container.querySelectorAll<HTMLElement>("[data-review-pin]").forEach((pin, index) => {
    vi.spyOn(pin, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100 + index * 40, 19, 19));
  });
}

function wireBatch(target: CommentDeliveryTarget, marks: ReviewMark[]) {
  fixture.review.sendEntry.mockImplementation(async (_path: string, threadId: string, _version?: number, entryId?: string) => {
    const mark = marks.find((m) => m.thread.id === threadId)!;
    return entryId ? mark.entries.find((e) => e.id === entryId)! : mark.entries.at(-1)!;
  });
  fixture.port.admitForDelivery.mockImplementation(async (entryId: string) => ({
    recipients: [{ recipient: target.recipient, snapshotId: `s-${entryId}`, label: target.label }],
  }));
  fixture.port.prepareDeliveryBatch.mockResolvedValue({
    replayed: false,
    batch: { id: "b1", state: "pending", idempotencyKey: "k1", members: marks.map(() => ({})), messageBody: BATCH_BODY },
  });
  fixture.port.recordBatchReceipt.mockResolvedValue({});
  const capture = vi.fn(async (_bounds: { x: number; y: number; width: number; height: number }) => ({ sha256: SNAPSHOT }));
  window.lensElectron = {
    ...(window.lensElectron as object),
    captureReviewSnapshot: capture,
  } as unknown as NonNullable<Window["lensElectron"]>;
  return capture;
}

it("defaults the owner of a mock-up outside any project to the agent whose chat message opened it", async () => {
  const coordinator = rosterTarget("coordinator");
  fixture.crossDelivery = rosterDelivery([coordinator, rosterTarget("bravo")]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  render(<MockupReviewHost name="notify-settings" path={PATH} sourceAgent="coordinator" />);
  await waitFor(() =>
    expect(fixture.port.setFileOwner).toHaveBeenCalledWith(PATH, {
      kind: "agent",
      id: "coordinator",
      label: "coordinator",
      direct: coordinator.direct,
    }),
  );
  expect(await screen.findByRole("button", { name: "File owner: @coordinator" })).toBeTruthy();
});

it("falls back to the folder's .mockup-owner for a mock-up outside any project", async () => {
  const worker = rosterTarget("bravo");
  fixture.crossDelivery = rosterDelivery([rosterTarget("coordinator"), worker]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue({
    path: PATH,
    storageKind: "record",
    owner: { kind: "agent", id: "bravo", label: "bravo", recipient: null },
    source: "mockup_owner",
    projectId: null,
  });
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await waitFor(() =>
    expect(fixture.port.setFileOwner).toHaveBeenCalledWith(PATH, { kind: "agent", id: "bravo", label: "bravo", direct: worker.direct }),
  );
  expect(await screen.findByRole("button", { name: "File owner: @bravo" })).toBeTruthy();
});

it("the maker in.mockup-owner outranks the agent whose chat opened the mock-up", async () => {
  const scribe = rosterTarget("scribe");
  fixture.crossDelivery = rosterDelivery([rosterTarget("coordinator"), scribe]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue({
    path: PATH,
    storageKind: "record",
    owner: { kind: "agent", id: "Scribe", label: "Scribe", recipient: null },
    source: "mockup_owner",
    projectId: null,
  });
  render(<MockupReviewHost name="notify-settings" path={PATH} sourceAgent="coordinator" />);
  await waitFor(() =>
    expect(fixture.port.setFileOwner).toHaveBeenCalledWith(PATH, {
      kind: "agent",
      id: "scribe",
      label: "scribe",
      direct: scribe.direct,
    }),
  );
  expect(fixture.port.setFileOwner).toHaveBeenCalledTimes(1);
  expect(await screen.findByRole("button", { name: "File owner: @scribe" })).toBeTruthy();
});

it("never saves the chat agent over a.mockup-owner it cannot reach", async () => {
  fixture.crossDelivery = rosterDelivery([rosterTarget("coordinator")]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue({
    path: PATH,
    storageKind: "record",
    owner: { kind: "agent", id: "Scribe", label: "Scribe", recipient: null },
    source: "mockup_owner",
    projectId: null,
  });
  render(<MockupReviewHost name="notify-settings" path={PATH} sourceAgent="coordinator" />);
  expect(await screen.findByRole("button", { name: "File owner: @Scribe" })).toBeTruthy();
  await act(async () => undefined);
  expect(fixture.port.setFileOwner).not.toHaveBeenCalled();
});

it("never saves the chat agent over a.mockup-owner naming Operator", async () => {
  fixture.crossDelivery = rosterDelivery([rosterTarget("coordinator")]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue({
    path: PATH,
    storageKind: "record",
    owner: { kind: "human", id: "operator", label: "Operator", recipient: null },
    source: "mockup_owner",
    projectId: null,
  });
  render(<MockupReviewHost name="notify-settings" path={PATH} sourceAgent="coordinator" />);
  expect(await screen.findByRole("button", { name: "File owner: Operator" })).toBeTruthy();
  await act(async () => undefined);
  expect(fixture.port.setFileOwner).not.toHaveBeenCalled();
});

it("keeps an owner already stored in Lens over the chat it was opened from", async () => {
  const worker = rosterTarget("bravo");
  fixture.crossDelivery = rosterDelivery([rosterTarget("coordinator"), worker]) as unknown as Record<string, unknown>;
  fixture.review.open.mockResolvedValue({ ...doc(), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue(storedOwner(worker));
  render(<MockupReviewHost name="notify-settings" path={PATH} sourceAgent="coordinator" />);
  expect(await screen.findByRole("button", { name: "File owner: @bravo" })).toBeTruthy();
  await act(async () => undefined);
  expect(fixture.port.setFileOwner).not.toHaveBeenCalled();
});

it("puts the owner chip in the pane header when hosted in the surface frame", async () => {
  const coordinator = rosterTarget("coordinator");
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
  expect(await screen.findByRole("button", { name: "File owner: @coordinator" })).toBeTruthy();
});

it.each([false, true])("Send all delivers every unsent note to the owner in one marked batch, outside any project (screenshot asked: %s)", async (asked) => {
  // T-1128: the mock-up screenshot goes only when the camera toggle is on.
  const coordinator = rosterTarget("coordinator");
  const delivery = rosterDelivery([coordinator]);
  fixture.crossDelivery = delivery as unknown as Record<string, unknown>;
  const marks = [looseMark("t1", 1, "Tighten header"), looseMark("t2", 2, "Bigger button")];
  fixture.review.open.mockResolvedValue({ ...doc(marks), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue(storedOwner(coordinator));
  const capture = wireBatch(coordinator, marks);
  const { container } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  showCanvas(container);
  const send = await screen.findByRole("button", { name: "Send 2 to coordinator" });
  await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
  const toggle = screen.getByRole("button", { name: "Include screenshot" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  if (asked) fireEvent.click(toggle);
  fireEvent.click(send);
  await waitFor(() => expect(delivery.send).toHaveBeenCalledExactlyOnceWith(coordinator, { text: BATCH_BODY, key: "k1" }));
  expect(fixture.port.admitForDelivery).toHaveBeenCalledWith("e-t1", [], { fileOwner: coordinator.direct, forBatch: true });
  expect(fixture.port.admitForDelivery).toHaveBeenCalledWith("e-t2", [], { fileOwner: coordinator.direct, forBatch: true });
  expect(fixture.port.prepareDeliveryBatch).toHaveBeenCalledWith(
    expect.objectContaining({
      path: PATH,
      recipient: coordinator.recipient,
      members: [
        { entryRecipientId: "s-e-t1", threadId: "t1", entryId: "e-t1" },
        { entryRecipientId: "s-e-t2", threadId: "t2", entryId: "e-t2" },
      ],
      reviewSnapshot: { sha256: asked ? SNAPSHOT : null },
    }),
  );
  expect(capture).toHaveBeenCalledTimes(asked ? 1 : 0);
  expect(fixture.port.recordBatchReceipt).toHaveBeenCalledWith("b1", {
    state: "accepted_by_bus",
    providerId: "lens.nexus",
    messageId: "m1",
  });
  expect(await screen.findByText(/Sent 2 notes to coordinator/)).toBeTruthy();
});

it("offers @mention candidates for a mock-up outside any project and delivers a mentioned note", async () => {
  const coordinator = rosterTarget("coordinator");
  const delivery = rosterDelivery([coordinator, rosterTarget("bravo")]);
  fixture.crossDelivery = delivery as unknown as Record<string, unknown>;
  const created = looseMark("t-new", 1, "@coordinator tighten this");
  let current: ReviewFile = { ...doc(), project_id: null };
  fixture.review.open.mockImplementation(async () => current);
  fixture.review.note.mockImplementation(async () => {
    current = { ...doc([created]), project_id: null };
    return { ...current, created_thread_id: "t-new" };
  });
  const capture = wireBatch(coordinator, [created]);
  const { container } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  showCanvas(container);

  fireEvent.click(screen.getByText("Pick element"));
  const field = screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  field.focus();
  fireEvent.change(field, { target: { value: "@tr", selectionStart: 3 } });
  fireEvent.click(await screen.findByRole("option", { name: /coordinator/i }));
  expect(field.value).toContain("@coordinator ");
  fireEvent.change(field, { target: { value: "@coordinator tighten this" } });
  fireEvent.click(screen.getByText("Save"));

  await waitFor(() => expect(delivery.send).toHaveBeenCalledTimes(1));
  expect(fixture.review.sendEntry).toHaveBeenCalledWith(PATH, "t-new", 1, "e-t-new");
  expect(fixture.port.admitForDelivery).toHaveBeenCalledWith("e-t-new", [], {
    directRecipient: { endpoint: coordinator.direct, label: "coordinator" },
    forBatch: true,
  });
  expect((delivery.send as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toEqual(coordinator);
  // T-1128: a mention sends the note without a screenshot.
  expect(capture).not.toHaveBeenCalled();
  expect(fixture.port.prepareDeliveryBatch).toHaveBeenCalledWith(expect.objectContaining({ reviewSnapshot: { sha256: null } }));
});

it("regression a standalone mock-up resolves @Maintainer over a stale same-name project link and names who was not sent", async () => {
  // Operator's case: discussion owns the mock-up (no project). Maintainer is live on the roster and
  // also linked into a project under an older session id, so the roster cannot shadow
  // that link and the cross-project delivery carries two "Maintainer" targets.
  const names = ["Maintainer", "Orst", "nel", "discussion", "integrator", "Tester", "coordinator"];
  const live = Object.fromEntries(names.map((name) => [name, rosterTarget(name)]));
  const staleIntegratorLink: CommentDeliveryTarget = {
    linkId: "link-egregore-lens-maintainer", label: "Maintainer", state: "online",
    recipient: { projectId: "egregore-lens", kind: "nexus-agent", source: GATEWAY, targetId: "a_s_old_orbit_session" },
  };
  const delivery = rosterDelivery([...names.map((name) => live[name]!), staleIntegratorLink]);
  fixture.crossDelivery = delivery as unknown as Record<string, unknown>;
  fixture.port.getFileOwner.mockResolvedValue(storedOwner(live.discussion!));
  const body = "trying to add someone else like @Maintainer however Maintainer doesnt resolve @coordinator";
  const created = looseMark("t-maintainer", 1, body);
  let current: ReviewFile = { ...doc(), project_id: null };
  fixture.review.open.mockImplementation(async () => current);
  fixture.review.note.mockImplementation(async () => {
    current = { ...doc([created]), project_id: null };
    return { ...current, created_thread_id: "t-maintainer" };
  });
  wireBatch(live.Maintainer!, [created]);
  // T-1128: a mention send carries no screenshot, so the host builds a text-only body.
  fixture.port.prepareDeliveryBatch.mockResolvedValue({
    replayed: false,
    batch: {
      id: "b1", state: "pending", idempotencyKey: "k1", members: [{}],
      messageBody: `HTML review comments on ${PATH}:\n\n1. ${body}\nHistory (TH-1): lens-thread history TH-1`,
    },
  });
  const { container } = render(<MockupReviewHost name="compact-composer-mockups" path={PATH} />);
  await screen.findByTestId("served");
  showCanvas(container);

  fireEvent.click(screen.getByText("Pick element"));
  const field = screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  field.focus();
  fireEvent.change(field, { target: { value: "@Or", selectionStart: 3 } });
  expect(await screen.findByRole("option", { name: /Maintainer/ })).toBeTruthy();
  fireEvent.change(field, { target: { value: body } });
  fireEvent.click(screen.getByText("Save"));

  await waitFor(() => expect(delivery.send).toHaveBeenCalledTimes(1));
  expect((delivery.send as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toEqual(live.Maintainer);
  expect(fixture.port.admitForDelivery).toHaveBeenCalledExactlyOnceWith("e-t-maintainer", [], {
    directRecipient: { endpoint: live.Maintainer!.direct, label: "Maintainer" },
    forBatch: true,
  });
  expect(await screen.findByText(/Sent 1 note to Maintainer\..*Not sent to @coordinator/)).toBeTruthy();
});

// T-1128 step 2: "if I send a screenshot it should have a mark of what I was talking about."
// The mock-up canvas draws each note as a box on the element and a numbered pin. These tests
// mount the real canvas and look at what is on it while Lens captures.

const MARK_STYLES = [
  readFileSync(resolve(__dirname, "../explorer/review/ReviewPages.css"), "utf8"),
  readFileSync(resolve(__dirname, "./mockups.css"), "utf8"),
]
  .join("\n")
  .replace(/\/\*[\s\S]*?\*\//g, "");
/** Style rules in source order; jsdom does not resolve var() or lay out, so the test applies them. */
const MARK_RULES = [...MARK_STYLES.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map((m) => ({ selector: m[1]!.trim(), body: m[2]! }))
  .filter((rule) => rule.selector && !rule.selector.startsWith("@"));

function ruleMatches(element: Element, selector: string): boolean {
  try {
    return element.matches(selector);
  } catch {
    return false;
  }
}

/** The value the last matching rule declares for `property` on this element, if any. */
function declared(element: Element, property: string): string | null {
  const name = property.replace(/[-]/g, "\\-");
  let value: string | null = null;
  for (const rule of MARK_RULES) {
    if (!ruleMatches(element, rule.selector)) continue;
    const found = rule.body.match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`));
    if (found) value = found[1]!.trim();
  }
  return value;
}

/** A custom property inherits: the nearest element that declares it wins. */
function inherited(element: Element, property: string): string | null {
  for (let node: Element | null = element; node; node = node.parentElement) {
    const value = declared(node, property);
    if (value) return value;
  }
  return null;
}

/** Whether a capture-time rule hides this element or one of its ancestors. */
function hiddenWhileCapturing(element: Element): boolean {
  const hiding = MARK_RULES.filter(
    (rule) =>
      rule.selector.includes("data-review-snapshot-capturing") &&
      /(?:visibility\s*:\s*hidden|display\s*:\s*none)/.test(rule.body),
  );
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (hiding.some((rule) => ruleMatches(node!, rule.selector))) return true;
  }
  return false;
}

/** How Files draws a mark on an HTML review sheet: the style a mock-up mark reuses. */
function filesHtmlMarkStyle() {
  const sheet = document.createElement("div");
  sheet.className = "review-sheet review-sheet-html";
  sheet.innerHTML =
    '<div class="review-page-mark-group"><div class="review-page-mark"></div><button class="review-page-pin">1</button></div>';
  document.body.append(sheet);
  try {
    const box = sheet.querySelector(".review-page-mark")!;
    const pin = sheet.querySelector(".review-page-pin")!;
    return {
      boxBorder: declared(box, "border"),
      boxColour: inherited(box, "--mark"),
      pinBackground: declared(pin, "background"),
      pinColour: declared(pin, "color"),
    };
  } finally {
    sheet.remove();
  }
}

type MarkSeen = {
  id: string;
  number: string | null;
  box: { left: string; top: string; width: string; height: string } | null;
  boxBorder: string | null;
  boxColour: string | null;
  pinBackground: string | null;
  pinColour: string | null;
  hidden: boolean;
  pinInsideCapture: boolean;
};

function marksOnCanvas(root: ParentNode, ids: string[], bounds: { x: number; y: number; width: number; height: number }) {
  return ids.map((id): MarkSeen => {
    const pin = root.querySelector<HTMLElement>(`[data-review-pin="${id}"]`);
    const box = pin?.closest(".review-page-mark-group")?.querySelector<HTMLElement>(".review-page-mark") ?? null;
    const rect = pin?.getBoundingClientRect();
    const cx = rect ? rect.x + rect.width / 2 : NaN;
    const cy = rect ? rect.y + rect.height / 2 : NaN;
    return {
      id,
      number: pin?.textContent ?? null,
      box: box ? { left: box.style.left, top: box.style.top, width: box.style.width, height: box.style.height } : null,
      boxBorder: box ? declared(box, "border") : null,
      boxColour: box ? inherited(box, "--mark") : null,
      pinBackground: pin ? declared(pin, "background") : null,
      pinColour: pin ? declared(pin, "color") : null,
      hidden: Boolean((pin && hiddenWhileCapturing(pin)) || (box && hiddenWhileCapturing(box))),
      pinInsideCapture:
        Boolean(rect && rect.width > 0 && rect.height > 0) &&
        cx >= bounds.x && cx < bounds.x + bounds.width && cy >= bounds.y && cy < bounds.y + bounds.height,
    };
  });
}

/** Lay the real canvas's pins where the mock-up artboard puts them (artboard at 20,20, 860 x 1200). */
function placePins(container: HTMLElement, rects: Record<string, [number, number, number, number]>) {
  for (const [id, [x, y]] of Object.entries(rects)) {
    const pin = container.querySelector<HTMLElement>(`[data-review-pin="${id}"]`)!;
    vi.spyOn(pin, "getBoundingClientRect").mockReturnValue(new DOMRect(20 + x * 860 - 9.5, 20 + y * 1200 - 9.5, 19, 19));
  }
}

function markAt(id: string, number: number, body: string, rect: [number, number, number, number]): ReviewMark {
  return { ...looseMark(id, number, body), rect } as ReviewMark;
}

it("regression with Include screenshot on, the mock-up capture shows a numbered box on every element being sent", async () => {
  fixture.realCanvas = true;
  const coordinator = rosterTarget("coordinator");
  const delivery = rosterDelivery([coordinator]);
  fixture.crossDelivery = delivery as unknown as Record<string, unknown>;
  const rects: Record<string, [number, number, number, number]> = {
    t1: [0.1, 0.2, 0.3, 0.1],
    t2: [0.5, 0.4, 0.2, 0.05],
  };
  const marks = [markAt("t1", 1, "Tighten header", rects.t1!), markAt("t2", 2, "Bigger button", rects.t2!)];
  fixture.review.open.mockResolvedValue({ ...doc(marks), project_id: null });
  fixture.port.getFileOwner.mockResolvedValue(storedOwner(coordinator));
  const capture = wireBatch(coordinator, marks);
  const { container } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("mockups-webview");
  showCanvas(container);
  placePins(container, rects);
  let seen: MarkSeen[] = [];
  let capturing: string | null = null;
  capture.mockImplementation(async (bounds: { x: number; y: number; width: number; height: number }) => {
    capturing = container.querySelector(".review-host")!.getAttribute("data-review-snapshot-capturing");
    seen = marksOnCanvas(container, ["t1", "t2"], bounds);
    return { sha256: SNAPSHOT };
  });
  const send = await screen.findByRole("button", { name: "Send 2 to coordinator" });
  await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Include screenshot" }));
  fireEvent.click(send);
  await waitFor(() => expect(delivery.send).toHaveBeenCalledOnce());
  expect(capture).toHaveBeenCalledExactlyOnceWith({ x: 20, y: 20, width: 860, height: 680 });
  expect(capturing).toBe("true");
  const files = filesHtmlMarkStyle();
  expect(files.boxColour).toBeTruthy();
  expect(files.pinBackground).toBeTruthy();
  const pct = (n: number) => `${n * 100}%`;
  expect(seen).toEqual(
    (["t1", "t2"] as const).map((id, index) => ({
      id,
      number: String(index + 1),
      // The box sits on the element's rect, as on the page.
      box: { left: pct(rects[id]![0]), top: pct(rects[id]![1]), width: pct(rects[id]![2]), height: pct(rects[id]![3]) },
      // Drawn as Files draws a mark on an HTML sheet: a grey box and a white pin with a black number.
      boxBorder: files.boxBorder,
      boxColour: files.boxColour,
      pinBackground: files.pinBackground,
      pinColour: files.pinColour,
      hidden: false,
      pinInsideCapture: true,
    })),
  );
  expect(fixture.port.prepareDeliveryBatch).toHaveBeenCalledWith(
    expect.objectContaining({ reviewSnapshot: { sha256: SNAPSHOT } }),
  );
});

it.each([true, false])(
  "regression a note whose mark is off the captured canvas (screenshot asked: %s)",
  async (asked) => {
    fixture.realCanvas = true;
    const coordinator = rosterTarget("coordinator");
    const delivery = rosterDelivery([coordinator]);
    fixture.crossDelivery = delivery as unknown as Record<string, unknown>;
    const rects: Record<string, [number, number, number, number]> = {
      t1: [0.1, 0.2, 0.3, 0.1],
      // Below the fold: the canvas shows the artboard only down to y = 700.
      t2: [0.1, 0.8, 0.3, 0.1],
    };
    const marks = [markAt("t1", 1, "Tighten header", rects.t1!), markAt("t2", 2, "Bigger button", rects.t2!)];
    fixture.review.open.mockResolvedValue({ ...doc(marks), project_id: null });
    fixture.port.getFileOwner.mockResolvedValue(storedOwner(coordinator));
    const capture = wireBatch(coordinator, marks);
    const { container } = render(<MockupReviewHost name="notify-settings" path={PATH} />);
    await screen.findByTestId("mockups-webview");
    showCanvas(container);
    placePins(container, rects);
    const send = await screen.findByRole("button", { name: "Send 2 to coordinator" });
    await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
    if (asked) fireEvent.click(screen.getByRole("button", { name: "Include screenshot" }));
    fireEvent.click(send);
    if (asked) {
      // A screenshot without note 2's mark would not show what it is about: nothing is sent.
      expect(await screen.findByText(/note 2 .*on the canvas/i)).toBeTruthy();
      expect(capture).not.toHaveBeenCalled();
      expect(fixture.port.admitForDelivery).not.toHaveBeenCalled();
      expect(fixture.port.prepareDeliveryBatch).not.toHaveBeenCalled();
      expect(delivery.send).not.toHaveBeenCalled();
    } else {
      // The default stays: no screenshot, so where the marks are does not matter.
      await waitFor(() => expect(delivery.send).toHaveBeenCalledOnce());
      expect(capture).not.toHaveBeenCalled();
      expect(fixture.port.prepareDeliveryBatch).toHaveBeenCalledWith(
        expect.objectContaining({ reviewSnapshot: { sha256: null } }),
      );
    }
  },
);
