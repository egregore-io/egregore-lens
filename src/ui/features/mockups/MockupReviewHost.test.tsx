// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReviewFile, ReviewMark } from "@/runtime/types/reviews";
import type { MockupCanvasProps } from "./MockupCanvas";
import type { MockupHeaderState } from "./mockupHeader";
import { MOCKUP_SEND_PENDING, MockupReviewHost, htmlFromDataUrl } from "./MockupReviewHost";

const fixture = vi.hoisted(() => {
  const review = { open: vi.fn(), content: vi.fn(), note: vi.fn(), edit: vi.fn(), keep: vi.fn(), remove: vi.fn() };
  const readTree = vi.fn();
  const port = {
    subscribe: vi.fn(() => () => undefined),
    appendComment: vi.fn(),
    closeThread: vi.fn(),
    reopenThread: vi.fn(),
  };
  return {
    review,
    readTree,
    runtime: { comments: { review }, workspace: { readTree } },
    port,
    delivery: null as Record<string, unknown> | null,
    activeProjectId: "p-active" as string | null,
    operator: null as { name: string } | null,
    operatorOptions: undefined as { projectId?: string | null } | undefined,
  };
});
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => fixture.runtime }));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => fixture.port }));
vi.mock("@/stores/extensions/commentDelivery", () => ({
  useProjectCommentDelivery: () => fixture.delivery,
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
vi.mock("./MockupCanvas", () => ({
  MockupCanvas: (p: MockupCanvasProps) => {
    useEffect(() => {
      void window.lensElectron?.mockupPick?.({ webContentsId: 7, picking: p.picking ?? true });
    }, [p.picking]);
    return (
      <div>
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
    );
  },
}));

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
  fixture.delivery = null;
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

it("keeps Send off until the shared send path lands, and says so", async () => {
  render(<MockupReviewHost name="notify-settings" path={PATH} />);
  await screen.findByTestId("served");
  const send = screen.getByRole("button", { name: /^Send/ });
  expect((send as HTMLButtonElement).disabled).toBe(true);
  expect(send.getAttribute("title")).toBe(MOCKUP_SEND_PENDING);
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
  expect(send.getAttribute("title")).toBe(MOCKUP_SEND_PENDING);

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
  expect(screen.getByRole("group", { name: "Mentions" }).textContent).toContain("Not sent yet — mockup delivery lands next.");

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
