// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewNote } from "@/ui/features/explorer/review/reviewTypes";
import { MockupCanvas, mockupLayoutWidth, type MockupCanvasProps } from "./MockupCanvas";

type Report = Parameters<Parameters<NonNullable<NonNullable<Window["lensElectron"]>["onMockupReport"]>>[0]>[0];
let listener: ((report: Report) => void) | null;
let mockupPick: ReturnType<typeof vi.fn>;

beforeEach(() => {
  listener = null;
  mockupPick = vi.fn(async () => true);
  window.lensElectron = {
    mockupPick,
    onMockupReport: (callback: (report: Report) => void) => {
      listener = callback;
      return () => {
        listener = null;
      };
    },
  } as unknown as NonNullable<Window["lensElectron"]>;
});

afterEach(() => {
  cleanup();
  delete (window as { lensElectron?: unknown }).lensElectron;
});

const note: ReviewNote = {
  id: "n1",
  number: 1,
  version: 1,
  anchor: { page: 1, x: 0.1, y: 0.5, width: 0.2, height: 0.1, key: "element:0" },
  entries: [],
  resolved: false,
  state: "unsent",
};

function props(over: Partial<MockupCanvasProps> = {}): MockupCanvasProps {
  return {
    tool: "note",
    zoom: 1,
    version: 1,
    canEditText: true,
    notes: [],
    activeNoteId: null,
    draftAnchor: null,
    onAnchor: vi.fn(),
    onOpenNote: vi.fn(),
    jumpTo: null,
    onPageCount: vi.fn(),
    pendingEdits: [],
    onTextEdit: vi.fn(),
    card: null,
    path: "/work/mockups/a.html",
    name: "a",
    url: "https://lens-mockups.invalid/t/a.html",
    partition: "lens-mockups",
    texts: { "element:0": "Quiet hours" },
    ...over,
  };
}

/** The guest is ready: Lens arms the picker for that webview. */
function guestReady(id = 7) {
  const view = screen.getByTestId("mockups-webview") as HTMLElement & Record<string, unknown>;
  view.getWebContentsId = () => id;
  view.setZoomFactor = vi.fn();
  act(() => {
    view.dispatchEvent(new Event("dom-ready"));
  });
  return view;
}

const pick = (over: Partial<Report> = {}) =>
  act(() =>
    listener?.({
      webContentsId: 7,
      type: "pick",
      key: "element:0",
      label: "h1",
      quote: "Quiet hours",
      rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 },
      ...over,
    } as Report),
  );

describe("MockupCanvas (C47 N1)", () => {
  it("arms picking on its own webview once the guest is ready", () => {
    render(<MockupCanvas {...props()} />);
    guestReady();
    expect(mockupPick).toHaveBeenCalledWith({ webContentsId: 7, targets: [], picking: true });
  });

  it("centres the reflowed element after docking and removes a missing pin", () => {
    const onMissingNotes = vi.fn();
    const p = props({ notes: [note], activeNoteId: note.id, jumpTo: { id: note.id, serial: 1 }, onMissingNotes });
    const { container } = render(<MockupCanvas {...p} />);
    const canvas = container.querySelector(".mockups-canvas")!;
    const scrollTo = vi.fn();
    Object.defineProperties(canvas, { scrollTo: { value: scrollTo }, clientHeight: { value: 400 } });
    guestReady();
    expect(mockupPick).toHaveBeenCalledWith(expect.objectContaining({ focusKey: "element:0" }));
    const measure = (rect: [number, number, number, number] | null) => act(() =>
      listener?.({ webContentsId: 7, type: "anchors", anchors: [{key:"element:0", rect}] }));
    act(() => listener?.({ webContentsId: 7, type: "size", width: 500, height: 1000 }));
    measure([0.3, 0.6, 0.2, 0.1]);
    expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: 450 }));
    expect(screen.getByRole("button").style.left).toBe("30%");
    measure([0.4, 0.7, 0.2, 0.1]);
    expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: 550 }));
    expect(screen.getByRole("button").style.left).toBe("40%");
    measure(null);
    expect(onMissingNotes).toHaveBeenLastCalledWith(["n1"]);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("hides the mark of an element that is out of sight, keeps its open comment and does not call it missing", () => {
    const onMissingNotes = vi.fn();
    render(<MockupCanvas {...props({ notes: [note], activeNoteId: note.id, onMissingNotes, card: <textarea aria-label="Reply" /> })} />);
    guestReady();
    const say = (anchor: { rect: [number, number, number, number] | null; hidden?: boolean }) => act(() =>
      listener?.({ webContentsId: 7, type: "anchors", anchors: [{ key: "element:0", ...anchor }] }));
    say({ rect: [0.3, 0.6, 0.2, 0.1] });
    const box = screen.getByLabelText("Reply");
    say({ rect: null, hidden: true });
    expect(screen.queryByRole("button", { name: "Note 1" })).toBeNull();
    expect(screen.getByLabelText("Reply")).toBe(box);
    expect(onMissingNotes).toHaveBeenLastCalledWith([]);
    say({ rect: null });
    expect(onMissingNotes).toHaveBeenLastCalledWith(["n1"]);
  });

  it("anchors a note on the picked element", () => {
    const p = props();
    render(<MockupCanvas {...p} />);
    guestReady();
    pick();
    expect(p.onAnchor).toHaveBeenCalledWith({
      page: 1,
      x: 0.1,
      y: 0.2,
      width: 0.3,
      height: 0.05,
      key: "element:0",
      quote: "Quiet hours",
    });
  });

  it("ignores reports from another mock-up", () => {
    const p = props();
    render(<MockupCanvas {...p} />);
    guestReady();
    pick({ webContentsId: 8 } as Partial<Report>);
    expect(p.onAnchor).not.toHaveBeenCalled();
  });

  it("shows the whole page: the artboard takes the reported height", () => {
    render(<MockupCanvas {...props({ zoom: 1.5 })} />);
    guestReady();
    act(() => listener?.({ webContentsId: 7, type: "size", width: 752, height: 2000 }));
    const board = screen.getByTestId("mockups-webview").parentElement!;
    expect(board.style.height).toBe("3000px");
    expect(board.getAttribute("data-review-page")).toBe("1");
    expect((board.querySelector(".mockups-marks") as HTMLElement).style.width).toBe("1128px");
  });

  it("opens the text run under the pointer with Edit text, not a note", () => {
    const p = props({ tool: "edit" });
    render(<MockupCanvas {...p} />);
    guestReady();
    pick();
    expect(p.onAnchor).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("Quiet hours")).toBeTruthy();
  });

  it("does not edit an element that is not a text run", () => {
    const p = props({ tool: "edit" });
    render(<MockupCanvas {...p} />);
    guestReady();
    pick({ key: "element:4" } as Partial<Report>);
    expect(screen.queryByDisplayValue("Quiet hours")).toBeNull();
    expect(p.onAnchor).not.toHaveBeenCalled();
  });

  it("puts a numbered pin on each note and opens it on click", () => {
    const p = props({ notes: [note] });
    render(<MockupCanvas {...p} />);
    fireEvent.click(screen.getByRole("button", { name: "Note 1" }));
    expect(p.onOpenNote).toHaveBeenCalledWith("n1");
  });

  it("yields clicks in look mode while still applying size reports", () => {
    const p = props({ picking: false });
    const { container } = render(<MockupCanvas {...p} />);
    guestReady();
    expect(mockupPick).toHaveBeenCalledWith({ webContentsId: 7, targets: [], picking: false });
    expect(container.querySelector(".mockups-canvas")?.getAttribute("data-tool")).toBe("look");
    act(() => listener?.({ webContentsId: 7, type: "size", width: 752, height: 1800 }));
    expect(screen.getByTestId("mockups-webview").parentElement?.style.height).toBe("1800px");
    pick();
    expect(p.onAnchor).not.toHaveBeenCalled();
  });

  it("updates mockupPick when picking toggles without dropping size reports", () => {
    const p = props({ picking: true });
    const { rerender } = render(<MockupCanvas {...p} />);
    guestReady();
    expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, targets: [], picking: true });
    act(() => listener?.({ webContentsId: 7, type: "size", width: 752, height: 1500 }));
    rerender(<MockupCanvas {...p} picking={false} />);
    expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, targets: [], picking: false });
    expect(screen.getByTestId("mockups-webview").parentElement?.style.height).toBe("1500px");
    rerender(<MockupCanvas {...p} picking={true} />);
    expect(mockupPick).toHaveBeenLastCalledWith({ webContentsId: 7, targets: [], picking: true });
    expect(screen.getByTestId("mockups-webview").parentElement?.style.height).toBe("1500px");
    pick();
    expect(p.onAnchor).toHaveBeenCalledTimes(1);
  });

  it("reports onTextEditActive when TextRunEditor opens, when picking turns off, and when the editor closes", () => {
    const onTextEditActive = vi.fn();
    const p = props({ tool: "edit", picking: true, onTextEditActive });
    const { rerender } = render(<MockupCanvas {...p} />);
    guestReady();
    expect(onTextEditActive).toHaveBeenLastCalledWith(false);

    pick();
    expect(onTextEditActive).toHaveBeenLastCalledWith(true);

    rerender(<MockupCanvas {...p} picking={false} />);
    expect(onTextEditActive).toHaveBeenLastCalledWith(false);

    rerender(<MockupCanvas {...p} picking={true} />);
    pick();
    expect(onTextEditActive).toHaveBeenLastCalledWith(true);

    fireEvent.keyDown(screen.getByDisplayValue("Quiet hours"), { key: "Escape" });
    expect(onTextEditActive).toHaveBeenLastCalledWith(false);
  });

  it("passes resolved Lens accent, contrast, and scale to mockupPick and updates on lens:appearance-changed and theme <style> changes", async () => {
    const appearanceStyle = document.createElement("style");
    appearanceStyle.id = "lens-appearance-css";
    appearanceStyle.textContent = ":root { --lens-accent: #16a34a; --lens-text-on-accent: #111111; --lens-font-ui-size: 24px; }";
    document.head.appendChild(appearanceStyle);
    const themeStyle = document.createElement("style");
    themeStyle.id = "lens-theme-css";
    document.head.appendChild(themeStyle);
    try {
      const p = props({ picking: true });
      render(<MockupCanvas {...p} />);
      guestReady();
      expect(mockupPick).toHaveBeenLastCalledWith({
        webContentsId: 7,
        targets: [],
        picking: true,
        theme: { accent: "#16a34a", onAccent: "#111111", scale: 1.412 },
      });

      // Live Appearance update via <style id="lens-appearance-css"> + lens:appearance-changed (no html.style mutation).
      await act(async () => {
        appearanceStyle.textContent = ":root { --lens-accent: #d97706; --lens-text-on-accent: #111111; --lens-font-ui-size: 14px; }";
        window.dispatchEvent(new CustomEvent("lens:appearance-changed"));
        await Promise.resolve();
      });
      expect(mockupPick).toHaveBeenLastCalledWith({
        webContentsId: 7,
        targets: [],
        picking: true,
        theme: { accent: "#d97706", onAccent: "#111111", scale: 0.824 },
      });

      // Live theme update via <style id="lens-theme-css"> mutation alone (without lens:appearance-changed or html.style).
      await act(async () => {
        themeStyle.textContent = ":root { --lens-accent: #e11d48; --lens-text-on-accent: #ffffff; --lens-font-ui-size: 17px; }";
        await Promise.resolve();
      });
      expect(mockupPick).toHaveBeenLastCalledWith({
        webContentsId: 7,
        targets: [],
        picking: true,
        theme: { accent: "#e11d48", onAccent: "#ffffff", scale: 1 },
      });
    } finally {
      appearanceStyle.remove();
      themeStyle.remove();
    }
  });
});

it("lays the mock-up out between phone and desktop widths", () => {
  expect(mockupLayoutWidth(200)).toBe(320);
  expect(mockupLayoutWidth(800)).toBe(752);
  expect(mockupLayoutWidth(4000)).toBe(1280);
});

it("lays a design-run board out at its own size on the phone and scales it, as the desktop guest is", () => {
  render(<MockupCanvas {...props({ partition: "lens-mobile", url: "https://lens-mockups.invalid/" + "a".repeat(32) + "/a.html",
    board: { width: 1360, height: 850, displayWidth: 340 } })} />);
  const frame = document.querySelector(".mockups-mobile-board") as HTMLElement;
  expect(frame.style.width).toBe("1360px");
  expect(frame.style.height).toBe("850px");
  expect(frame.style.transform).toBe("scale(0.25)");
  expect(frame.style.transformOrigin).toBe("0 0");
  // The artboard keeps the board's display size; a plain phone mock-up keeps a full-width frame.
  expect((frame.closest(".mockups-artboard") as HTMLElement).style.width).toBe("340px");
  cleanup();
  render(<MockupCanvas {...props({ partition: "lens-mobile", url: "https://lens-mockups.invalid/" + "a".repeat(32) + "/a.html" })} />);
  expect(document.querySelector(".mockups-mobile-board")).toBeNull();
});

it("replays the tap that made a run board live at the same point once the picker is armed", async () => {
  const onPickAtDone = vi.fn();
  render(<MockupCanvas {...props({ board: { width: 1360, height: 850, displayWidth: 340 }, pickAt: { x: 0.25, y: 0.5, serial: 7 }, onPickAtDone })} />);
  const view = screen.getByTestId("mockups-webview") as HTMLElement & Record<string, unknown>;
  const sendInputEvent = vi.fn();
  view.sendInputEvent = sendInputEvent;
  guestReady();
  await act(async () => {});
  expect(sendInputEvent).toHaveBeenCalledWith({ type: "mouseDown", x: 340, y: 425, button: "left", clickCount: 1 });
  expect(sendInputEvent).toHaveBeenCalledWith({ type: "mouseUp", x: 340, y: 425, button: "left", clickCount: 1 });
  expect(onPickAtDone).toHaveBeenCalledOnce();
});
