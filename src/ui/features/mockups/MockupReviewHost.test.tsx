// @vitest-environment jsdom
import { useEffect } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReviewFile, ReviewMark } from "@/runtime/types/reviews";
import type { MockupCanvasProps } from "./MockupCanvas";
import { MOCKUP_SEND_PENDING, MockupReviewHost, htmlFromDataUrl } from "./MockupReviewHost";

const fixture = vi.hoisted(() => {
  const review = { open: vi.fn(), content: vi.fn(), note: vi.fn(), edit: vi.fn(), keep: vi.fn(), remove: vi.fn() };
  const port = {
    subscribe: vi.fn(() => () => undefined),
    appendComment: vi.fn(),
    closeThread: vi.fn(),
    reopenThread: vi.fn(),
  };
  return { review, runtime: { comments: { review } }, port };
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
