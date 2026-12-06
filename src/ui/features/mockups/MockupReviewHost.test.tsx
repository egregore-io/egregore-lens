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
  return { review, readTree, runtime: { comments: { review }, workspace: { readTree } }, port };
});
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => fixture.runtime }));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => fixture.port }));
vi.mock("@/ui/features/explorer/useFileReaderComments", () => ({
  useActiveProjectId: () => "p-active",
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
        {p.overlay}
        {p.card}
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

it("transitions cleanly between Edit text, Look (via button and V), and Edit text again", async () => {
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
        author: { type: "user", id: "op", label: "Earl" },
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
      { number: 2, hash: "h2", source_hash: "h2", author: "Earl", created_at: 2, edits: [], texts: {} },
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
  const tools = screen.getByRole("group", { name: "Canvas tool" });
  const look = within(tools).getByRole("button", { name: "Look" });

  act(() => {
    header!.onToggleEditText();
  });
  expect(header!.editingText).toBe(true);
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });

  fireEvent.click(look);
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
      { number: 2, hash: "h2", source_hash: "s2", author: "Earl", created_at: 2, edits: [], texts: { "element:0.3": "v2" } },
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
      { number: 2, hash: "h2", source_hash: "s2", author: "Earl", created_at: 2, edits: [], texts: { "element:0.3": "New" } },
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
  const pathV1a = "/work/topic-mockups/notify-settings-v1a.html";
  const pathV1b = "/work/topic-mockups/notify-settings-v1b.html";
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
  fixture.review.open.mockResolvedValue({ ...doc(), path: pathV1b });
  fixture.readTree.mockResolvedValue({
    path: "/work/topic-mockups",
    root: {
      name: "topic-mockups",
      path: "/work/topic-mockups",
      is_dir: true,
      children: [
        { name: "notify-settings-v1b.html", path: pathV1b, is_dir: false },
        { name: "notify-settings-v1a.html", path: pathV1a, is_dir: false },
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
      path={pathV1b}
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
  expect(onSelectPath).toHaveBeenCalledWith(pathV1a);

  act(() => {
    header!.onToggleCompare?.();
  });
  await waitFor(() => expect(screen.getAllByTestId("mockups-compare-webview")).toHaveLength(2));
  expect(mockupOpen).toHaveBeenCalledWith({ filePath: pathV1a });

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
      { number: 2, hash: "h2", source_hash: "s2", author: "Earl", created_at: 2, edits: [], texts: { k: "b" } },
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
  const pathV1 = "/work/topic-mockups/notify-settings-v1.html";
  const pathV2 = "/work/topic-mockups/notify-settings-v2.html";
  const pathV3 = "/work/topic-mockups/notify-settings-v3.html";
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
  fixture.review.open.mockResolvedValue({ ...doc(), path: pathV3 });
  fixture.readTree.mockResolvedValue({
    path: "/work/topic-mockups",
    root: {
      name: "topic-mockups",
      path: "/work/topic-mockups",
      is_dir: true,
      children: [
        { name: "notify-settings-v1.html", path: pathV1, is_dir: false },
        { name: "notify-settings-v2.html", path: pathV2, is_dir: false },
        { name: "notify-settings-v3.html", path: pathV3, is_dir: false },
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
      path={pathV3}
    />,
  );

  await screen.findByTestId("served");
  await waitFor(() => expect(header!.versionOptions).toHaveLength(3));
  expect(header!.versionLabel).toBe("v3");

  act(() => {
    header!.onToggleCompare?.();
  });
  await waitFor(() => expect(screen.getAllByTestId("mockups-compare-webview")).toHaveLength(2));
  expect((screen.getByLabelText("Compare left version") as HTMLSelectElement).value).toBe(pathV2);
  expect((screen.getByLabelText("Compare right version") as HTMLSelectElement).value).toBe(pathV3);

  fireEvent.change(screen.getByLabelText("Compare right version"), { target: { value: pathV1 } });
  await waitFor(() => expect(mockupOpen).toHaveBeenCalledWith({ filePath: pathV1 }));
  expect(onSelectPath).not.toHaveBeenCalled();
  expect(header!.comparing).toBe(true);
  expect((screen.getByLabelText("Compare left version") as HTMLSelectElement).value).toBe(pathV2);
  expect((screen.getByLabelText("Compare right version") as HTMLSelectElement).value).toBe(pathV1);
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
  expect(screen.queryByRole("group", { name: "Canvas tool" })).toBeNull();
  expect(header?.canvasMode).toBe("note");

  act(() => {
    header?.onSelectLook?.();
  });
  await waitFor(() => expect(header?.canvasMode).toBe("look"));
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: false });

  act(() => {
    header?.onToggleEditText();
  });
  await waitFor(() => expect(header?.editingText).toBe(true));

  act(() => {
    header?.onSelectNote?.();
  });
  await waitFor(() => expect(header?.editingText).toBe(false));
  expect(header?.canvasMode).toBe("note");
  expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, picking: true });
});
