// @vitest-environment jsdom
import { reviewEntry } from "./reviewEntryTestKit";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ReviewLayer } from "./ReviewLayer";
import { ReviewNoteCard } from "./ReviewNoteCard";
import { ReviewPages, type ReviewPagesProps } from "./ReviewPages";
import { rectsOverlap } from "./reviewCardPosition";
import {
  getRememberedReviewCardPosition,
  resetRememberedReviewCardPositionsForTest,
  setRememberedReviewCardPosition,
} from "./reviewCardPositionStore";
import { dragAnchor, pdfTextTarget, closestTarget } from "./reviewGeometry";
import { TextRunEditor } from "./TextRunEditor";

vi.mock("./ReviewMedia", async () => {
  const actual =
    await vi.importActual<typeof import("./ReviewMedia")>("./ReviewMedia");
  return {
    ...actual,
    useReviewPdf: (dataUrl: string | null) =>
      dataUrl
        ? {
            source: dataUrl,
            pdf: { numPages: dataUrl.includes("v2-short") ? 1 : 2 },
          }
        : undefined,
    ReviewPdfPage: ({ page }: { page: number }) => (
      <canvas aria-label={`PDF page ${page}`} />
    ),
  };
});

const anchor = { page: 1, x: 0.2, y: 0.3, width: 0.2, height: 0.1 };
const props = (): ReviewPagesProps => ({
  kind: "image",
  dataUrl: "data:image/png;base64,AA==",
  filePath: "/tmp/sample.png",
  projectRoot: null,
  texts: {},
  zoom: 1,
  tool: "note",
  notes: [],
  activeNoteId: null,
  draftAnchor: null,
  onOpenNote: vi.fn(),
  onAnchor: vi.fn(),
  jumpTo: null,
  onPageCount: vi.fn(),
  pendingEdits: [],
  onTextEdit: vi.fn(),
  card: null,
});
afterEach(() => {
  cleanup();
  resetRememberedReviewCardPositionsForTest();
});

it("clamps a reverse drag to the painted content; zoom and pixel density have no effect", () => {
  const a = dragAnchor(2, [0.8, 0.9], [-1, 0.1]);
  expect(a).toMatchObject({ page: 2, x: 0, y: 0.1, width: 0.8, height: 0.8 });
});
it("maps a rotated PDF text run to the oriented page and retains its locator", () => {
  const run = pdfTextTarget(
    2,
    7,
    { str: "Title", transform: [10, 0, 0, 10, 10, 20], width: 30, height: 10 },
    { ascent: 0.8, descent: -0.2 },
    { width: 100, height: 200, transform: [0, 1, 1, 0, 0, 0] },
  );
  expect(run).toMatchObject({
    page: 2,
    key: "pdf:2:7",
    quote: "Title",
    x: 0.18,
    y: 0.05,
  });
  expect(run).toMatchObject({ angle: 90, fontSize: 10, lineWidth: 30 });
  expect(run.width).toBeCloseTo(0.1);
  expect(run.height).toBeCloseTo(0.15);
});
it("picks the smallest rendered target, restricting edits to text", () => {
  const container = { ...anchor, key: "element:1" };
  const text = { ...anchor, width: 0.1, key: "html:1.0", quote: "Heading" };
  expect(closestTarget([container, text], [0.25, 0.31], false)).toBe(text);
  expect(closestTarget([container], [0.25, 0.31], true)).toBeUndefined();
});
it("renders saved pins and anchored cards over actual image bytes; selecting a pin opens its thread", () => {
  const p = props();
  const note = {
    id: "t1",
    number: 3,
    anchor,
    version: 1,
    entries: [],
    resolved: false,
    state: "unsent" as const,
  };
  render(
    <ReviewPages
      {...p}
      notes={[note]}
      activeNoteId="t1"
      card={<div role="dialog">Thread</div>}
    />,
  );
  expect(screen.getByRole("img").getAttribute("src")).toBe(p.dataUrl);
  const pin = screen.getByRole("button", { name: "Note 3" });
  expect(pin.style.left).toBe("20%");
  fireEvent.click(pin);
  expect(p.onOpenNote).toHaveBeenCalledWith("t1");
  const slot = screen
    .getByRole("dialog")
    .closest(".review-floating-card-slot") as HTMLElement;
  expect(slot).toBeTruthy();
  expect(slot.closest(".review-media-stage")).toBeTruthy();
  expect(slot.getAttribute("data-review-card-page")).toBe("1");
  expect(slot.getAttribute("data-minimized")).toBe("false");
  expect(Number.isFinite(parseFloat(slot.style.left))).toBe(true);
  expect(Number.isFinite(parseFloat(slot.style.top))).toBe(true);
});
it("plain-text edits commit against the visible version and escape restores it", () => {
  const apply = vi.fn(),
    done = vi.fn();
  const setup = () =>
    render(
      <TextRunEditor
        anchor={{ ...anchor, key: "pdf:1:4", quote: "Old" }}
        value="Saved"
        original="Saved"
        onCommit={apply}
        onClose={done}
      />,
    );
  setup();
  const el = screen.getByRole("textbox", { name: "Edit page text" });
  fireEvent.change(el, { target: { value: "Another" } });
  fireEvent.keyDown(el, { key: "Escape" });
  expect(apply).not.toHaveBeenCalled();
  cleanup();
  setup();
  const second = screen.getByRole("textbox", { name: "Edit page text" });
  fireEvent.change(second, { target: { value: "Changed" } });
  fireEvent.keyDown(second, { key: "Enter" });
  expect(apply).toHaveBeenCalledWith(
    expect.objectContaining({
      key: "pdf:1:4",
      page: 1,
      before: "Saved",
      after: "Changed",
    }),
  );
});

it("reuses the frozen HTML picture for a later text version and paints the edited run at the same location", async () => {
  const capture = vi.fn().mockResolvedValue({
    width: 1200,
    height: 760,
    image: "data:image/png;base64,AA==",
    targets: [{ ...anchor, key: "html:1.0", quote: "Original" }],
  });
  Object.defineProperty(window, "lensElectron", {
    value: { captureReviewHtml: capture },
    configurable: true,
  });
  try {
    const p = {
      ...props(),
      kind: "html" as const,
      filePath: "/tmp/index.html",
      dataUrl: "data:text/html;base64,QQ==",
    };
    const view = render(<ReviewPages {...p} />);
    await screen.findByRole("img", { name: "Mock-up page" });
    view.rerender(<ReviewPages {...p} texts={{ "html:1.0": "Edited once" }} />);
    const changed = await screen.findByText("Edited once");
    expect(changed.style.left).toBe("20%");
    expect(capture).toHaveBeenCalledTimes(1);
    const overlay = screen.getByRole("group", {
      name: "Review selections on page 1",
    });
    vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 200, 100),
    );
    Object.defineProperty(overlay, "setPointerCapture", { value: vi.fn() });
    fireEvent.pointerDown(overlay, {
      pointerId: 1,
      clientX: 55,
      clientY: 33,
      button: 0,
    });
    fireEvent.pointerUp(overlay, {
      pointerId: 1,
      clientX: 55,
      clientY: 33,
      button: 0,
    });
    expect(p.onAnchor).toHaveBeenCalledWith(
      expect.objectContaining({ key: "html:1.0", quote: "Edited once" }),
    );
  } finally {
    Reflect.deleteProperty(window, "lensElectron");
  }
});

it("admits pointer selections only on a decoded image, retaining the region through zoom", () => {
  const p = props();
  const view = render(<ReviewPages {...p} />);
  const overlay = screen.getByRole("group", {
    name: "Review selections on page 1",
  });
  vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue(
    new DOMRect(20, 10, 200, 100),
  );
  Object.defineProperty(overlay, "setPointerCapture", { value: vi.fn() });
  const drag = () => {
    fireEvent.pointerDown(overlay, {
      pointerId: 1,
      clientX: 60,
      clientY: 30,
      button: 0,
    });
    fireEvent.pointerUp(overlay, {
      pointerId: 1,
      clientX: 140,
      clientY: 80,
      button: 0,
    });
  };
  drag();
  expect(p.onAnchor).not.toHaveBeenCalled();
  const img = screen.getByRole("img");
  Object.defineProperties(img, {
    naturalWidth: { value: 200 },
    naturalHeight: { value: 100 },
  });
  fireEvent.load(img);
  drag();
  expect(p.onAnchor).toHaveBeenCalledWith(
    expect.objectContaining({ page: 1, x: 0.2, y: 0.2 }),
  );
  const first = (p.onAnchor as ReturnType<typeof vi.fn>).mock.calls[0][0];
  expect(first.width).toBeCloseTo(0.4);
  expect(first.height).toBeCloseTo(0.5);
  view.rerender(<ReviewPages {...p} zoom={1.6} draftAnchor={first} />);
  expect(
    (view.container.querySelector(".review-page-mark.preview") as HTMLElement)
      .style.left,
  ).toBe("20%");
});
it("respects manual scrolling after handling a rail jump even when notes refresh", () => {
  const p = props();
  const note = {
    id: "same",
    number: 1,
    version: 1,
    anchor,
    entries: [],
    resolved: false,
    state: "unsent" as const,
  };
  const view = render(
    <ReviewPages {...p} notes={[note]} jumpTo={{ id: "same", serial: 1 }} />,
  );
  const sc = view.container.querySelector(".review-page-scroll")!;
  sc.scrollTop = 123;
  view.rerender(
    <ReviewPages
      {...p}
      notes={[{ ...note }]}
      jumpTo={{ id: "same", serial: 1 }}
    />,
  );
  expect(sc.scrollTop).toBe(123);
});

it("keeps keyboard focus in the text editor opened by a pointer press", async () => {
  const captureReviewHtml = vi.fn().mockResolvedValue({
    width: 200,
    height: 100,
    image: "data:image/png;base64,AA==",
    targets: [{ ...anchor, key: "html:1.0", quote: "Heading" }],
  });
  Object.defineProperty(window, "lensElectron", {
    value: { captureReviewHtml },
    configurable: true,
  });
  try {
    render(
      <ReviewPages
        {...props()}
        kind="html"
        filePath="/tmp/heading.html"
        tool="edit"
        dataUrl="data:text/html;base64,QQ=="
      />,
    );
    await screen.findByRole("img", { name: "Mock-up page" });
    const overlay = screen.getByRole("group", {
      name: "Review selections on page 1",
    });
    vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 200, 100),
    );
    const allowDefault = fireEvent.pointerDown(overlay, {
      pointerId: 1,
      button: 0,
      clientX: 55,
      clientY: 33,
      cancelable: true,
    });
    // Chrome applies its default focus to the pressed overlay after React mounts the textarea.
    if (allowDefault) overlay.focus();
    expect(document.activeElement).toBe(
      screen.getByRole("textbox", { name: "Edit page text" }),
    );
  } finally {
    Reflect.deleteProperty(window, "lensElectron");
  }
});

it("fits longer HTML replacements inside their frozen text box at each zoom", async () => {
  const target = {
    page: 1,
    x: 0.1,
    y: 0.1,
    width: 0.3,
    height: 0.05,
    key: "html:0.0",
    quote: "Review file",
    fontSize: 20,
    fontWeight: "700",
  };
  const captureReviewHtml = vi
    .fn()
    .mockResolvedValue({
      width: 400,
      height: 480,
      image: "data:image/png;base64,AA==",
      targets: [target],
    });
  Object.defineProperty(window, "lensElectron", {
    configurable: true,
    value: { captureReviewHtml },
  });
  let zoom = 1;
  const clientWidth = vi
    .spyOn(Element.prototype, "clientWidth", "get")
    .mockImplementation(function (this: Element) {
      return this.classList.contains("review-html-edit") ? 120 * zoom : 444;
    });
  const clientHeight = vi
    .spyOn(Element.prototype, "clientHeight", "get")
    .mockImplementation(function (this: Element) {
      return this.classList.contains("review-html-edit") ? 24 * zoom : 480;
    });
  const scrollHeight = vi
    .spyOn(Element.prototype, "scrollHeight", "get")
    .mockImplementation(function (this: HTMLElement) {
      if (!this.classList.contains("review-html-edit")) return 0;
      const font = parseFloat(this.style.fontSize);
      return (
        Math.ceil(
          ((this.textContent?.length ?? 0) * font * 0.55) / this.clientWidth,
        ) *
        font *
        1.05
      );
    });
  try {
    const p = {
      ...props(),
      kind: "html" as const,
      filePath: "/tmp/header.html",
      dataUrl: "data:text/html;base64,QQ==",
      texts: { "html:0.0": "Review the final implementation decisions" },
    };
    const view = render(<ReviewPages {...p} />);
    for (zoom of [1, 1.4]) {
      view.rerender(<ReviewPages {...p} zoom={zoom} />);
      const run = await screen.findByText(p.texts["html:0.0"]);
      expect(parseFloat(run.style.fontSize)).toBeGreaterThan(0);
      expect(run.scrollHeight).toBeLessThanOrEqual(run.clientHeight);
      expect(run.style.width).toBe("30%");
    }
    expect(captureReviewHtml).toHaveBeenCalledTimes(1);
  } finally {
    clientWidth.mockRestore();
    clientHeight.mockRestore();
    scrollHeight.mockRestore();
    Reflect.deleteProperty(window, "lensElectron");
  }
});

it("tracks the mark and clamps at the pane edge while scrolling when auto-positioned or minimized", () => {
  const rafQueue: FrameRequestCallback[] = [];
  const rafSpy = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
  const cafSpy = vi
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation(() => {});

  const note1 = {
    id: "n1",
    number: 1,
    version: 1,
    anchor: { page: 1, x: 0.2, y: 0.5, width: 0.2, height: 0.1 },
    entries: [reviewEntry({ author: "Host", body: "Scroll track", time: "now" })],
    resolved: false,
    state: "unsent" as const,
  };
  let sheetTop = 100;
  const getSpy = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("review-media-stage"))
        return new DOMRect(0, 0, 1200, 720);
      if (this.classList.contains("review-page-scroll"))
        return new DOMRect(0, 0, 1200, 720);
      if (this.classList.contains("review-sheet"))
        return new DOMRect(120, sheetTop, 600, 500);
      if (this.classList.contains("review-floating-card-slot")) {
        return this.getAttribute("data-minimized") === "true"
          ? new DOMRect(0, 0, 96, 28)
          : new DOMRect(0, 0, 300, 200);
      }
      return new DOMRect(0, 0, 0, 0);
    });

  try {
    const view = render(
      <ReviewPages
        {...props()}
        notes={[note1]}
        activeNoteId="n1"
        card={makeCard({ noteId: "n1", number: 1 })}
      />,
    );
    const slot = view.container.querySelector(
      ".review-floating-card-slot",
    ) as HTMLElement;
    const scrollEl = view.container.querySelector(
      ".review-page-scroll",
    ) as HTMLElement;

    // Initial mark top = 100 + 0.5 * 500 = 350
    expect(parseFloat(slot.style.top)).toBe(350);

    // Scroll document up so mark moves above viewport top (100 - 400 + 250 = -50) -> clamps to 12
    sheetTop = -400;
    fireEvent.scroll(scrollEl);
    act(() => {
      while (rafQueue.length) rafQueue.shift()!(0);
    });
    expect(parseFloat(slot.style.top)).toBe(12);

    // Minimized pin also tracks mark and clamps at pane bottom edge
    sheetTop = 500; // mark top = 500 + 250 = 750 > bottom (720 - 12 - 28 = 680)
    view.rerender(
      <ReviewPages
        {...props()}
        notes={[note1]}
        activeNoteId="n1"
        cardMinimized
        card={makeCard({ noteId: "n1", number: 1, minimized: true })}
      />,
    );
    expect(parseFloat(slot.style.top)).toBe(680);
  } finally {
    rafSpy.mockRestore();
    cafSpy.mockRestore();
    getSpy.mockRestore();
  }
});

function makeCard(overrides?: {
  noteId?: string;
  number?: number;
  minimized?: boolean;
  onMinimize?: () => void;
  onRestore?: () => void;
  onResolve?: () => void;
  onClose?: () => void;
}) {
  return (
    <ReviewNoteCard
      draftPlace="file"
      note={{
        id: overrides?.noteId ?? "n1",
        number: overrides?.number ?? 1,
        version: 1,
        anchor,
        entries: [reviewEntry({ author: "Host", body: "Check spacing", time: "now" })],
        resolved: false,
        state: "unsent",
      }}
      number={overrides?.number ?? 1}
      ready={false}
      showPage={false}
      busy={false}
      minimized={overrides?.minimized}
      onMinimize={overrides?.onMinimize}
      onRestore={overrides?.onRestore}
      onClose={overrides?.onClose ?? vi.fn()}
      onReplyDraft={vi.fn()}
      onDelete={vi.fn()}
      onResolve={overrides?.onResolve ?? vi.fn()}
      onKeep={vi.fn()}
      onSubmit={vi.fn().mockResolvedValue(true)}
    />
  );
}

it("places the card beside the mark without overlapping and drags/persists per filePath", () => {
  const note1 = {
    id: "n1",
    number: 1,
    version: 1,
    anchor: { page: 1, x: 0.2, y: 0.25, width: 0.25, height: 0.1 },
    entries: [reviewEntry({ author: "Host", body: "Note one", time: "now" })],
    resolved: false,
    state: "unsent" as const,
  };
  const note2 = {
    ...note1,
    id: "n2",
    number: 2,
    anchor: { page: 1, x: 0.3, y: 0.6, width: 0.2, height: 0.1 },
  };
  const baseProps = {
    ...props(),
    filePath: "/docs/alpha.png",
    notes: [note1, note2],
    activeNoteId: "n1",
    card: makeCard({ noteId: "n1", number: 1 }),
  };

  let stageRect = new DOMRect(0, 0, 1200, 720);
  let scrollRect = new DOMRect(0, 0, 1200, 720);
  const sheetRect = new DOMRect(120, 24, 600, 500);
  const slotRect = new DOMRect(0, 0, 300, 200);

  const getSpy = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("review-media-stage")) return stageRect;
      if (this.classList.contains("review-page-scroll")) return scrollRect;
      if (this.classList.contains("review-sheet")) return sheetRect;
      if (this.classList.contains("review-floating-card-slot")) return slotRect;
      return new DOMRect(0, 0, 0, 0);
    });

  try {
    const view = render(<ReviewPages {...baseProps} />);
    const slot = view.container.querySelector(
      ".review-floating-card-slot",
    ) as HTMLElement;
    // Right of sheet: sheet.right (720) + gap (12) = 732
    const initialX = parseFloat(slot.style.left);
    const initialY = parseFloat(slot.style.top);
    expect(initialX).toBe(732);
    const markRect = {
      left: sheetRect.left + note1.anchor.x * sheetRect.width,
      top: sheetRect.top + note1.anchor.y * sheetRect.height,
      right:
        sheetRect.left + (note1.anchor.x + note1.anchor.width) * sheetRect.width,
      bottom:
        sheetRect.top + (note1.anchor.y + note1.anchor.height) * sheetRect.height,
    };
    expect(
      rectsOverlap(
        {
          left: initialX,
          top: initialY,
          right: initialX + 300,
          bottom: initialY + 200,
        },
        markRect,
      ),
    ).toBe(false);

    const head = view.container.querySelector(
      ".review-card-head",
    ) as HTMLElement;
    Object.defineProperty(head, "setPointerCapture", {
      value: vi.fn(),
      configurable: true,
    });

    // Clicking interactive child buttons inside header must NOT start drag
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Resolve" }),
      { pointerId: 1, button: 0, clientX: 750, clientY: 160 },
    );
    expect(head.dataset.dragging).toBeUndefined();

    // Tiny <3px click must NOT commit or lock auto-placement
    fireEvent.pointerDown(head, {
      pointerId: 1,
      button: 0,
      clientX: 750,
      clientY: 160,
    });
    expect(head.dataset.dragging).toBe("true");
    fireEvent.pointerUp(head, {
      pointerId: 1,
      button: 0,
      clientX: 751,
      clientY: 161,
    });
    expect(getRememberedReviewCardPosition("/docs/alpha.png")).toBeNull();

    // Real drag >=3px commits & persists per filePath
    fireEvent.pointerDown(head, {
      pointerId: 2,
      button: 0,
      clientX: 750,
      clientY: 160,
    });
    fireEvent.pointerMove(head, { pointerId: 2, clientX: 600, clientY: 260 });
    fireEvent.pointerUp(head, {
      pointerId: 2,
      button: 0,
      clientX: 600,
      clientY: 260,
    });

    expect(slot.style.transform).toBe("");
    expect(slot.style.willChange).toBe("");
    expect(parseFloat(slot.style.left)).toBe(initialX - 150);
    expect(parseFloat(slot.style.top)).toBe(initialY + 100);
    expect(getRememberedReviewCardPosition("/docs/alpha.png")).toEqual({
      x: initialX - 150,
      y: initialY + 100,
    });

    // Switching to another note on the same file restores remembered position
    view.rerender(
      <ReviewPages
        {...baseProps}
        activeNoteId="n2"
        card={makeCard({ noteId: "n2", number: 2 })}
      />,
    );
    expect(parseFloat(slot.style.left)).toBe(initialX - 150);
    expect(parseFloat(slot.style.top)).toBe(initialY + 100);

    // Shrinking stage clamps remembered position inside live stage bounds
    stageRect = new DOMRect(0, 0, 500, 320);
    scrollRect = new DOMRect(0, 0, 500, 320);
    view.rerender(
      <ReviewPages
        {...baseProps}
        activeNoteId="n2"
        zoom={1.2}
        card={makeCard({ noteId: "n2", number: 2 })}
      />,
    );
    expect(parseFloat(slot.style.left)).toBe(500 - 12 - 300);
    expect(parseFloat(slot.style.top)).toBe(320 - 12 - 200);

    // Switching to a different filePath does NOT reuse alpha.png's position
    stageRect = new DOMRect(0, 0, 1200, 720);
    scrollRect = new DOMRect(0, 0, 1200, 720);
    view.rerender(
      <ReviewPages
        {...baseProps}
        filePath="/docs/beta.png"
        activeNoteId="n1"
        card={makeCard({ noteId: "n1", number: 1 })}
      />,
    );
    expect(parseFloat(slot.style.left)).toBe(732);
    expect(parseFloat(slot.style.top)).toBe(initialY);
  } finally {
    getSpy.mockRestore();
  }
});

it("clears transform and capture cleanly on pointercancel, lostpointercapture, and window blur", () => {
  const note1 = {
    id: "n1",
    number: 1,
    version: 1,
    anchor,
    entries: [reviewEntry({ author: "Host", body: "Cancel test", time: "now" })],
    resolved: false,
    state: "unsent" as const,
  };
  const rafQueue: FrameRequestCallback[] = [];
  const rafSpy = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
  const cafSpy = vi
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation(() => {});
  const getSpy = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("review-media-stage"))
        return new DOMRect(0, 0, 1100, 700);
      if (this.classList.contains("review-page-scroll"))
        return new DOMRect(0, 0, 1100, 700);
      if (this.classList.contains("review-sheet"))
        return new DOMRect(100, 20, 500, 400);
      if (this.classList.contains("review-floating-card-slot"))
        return new DOMRect(0, 0, 300, 200);
      return new DOMRect(0, 0, 0, 0);
    });

  try {
    const view = render(
      <ReviewPages
        {...props()}
        notes={[note1]}
        activeNoteId="n1"
        card={makeCard({ noteId: "n1", number: 1 })}
      />,
    );
    const slot = view.container.querySelector(
      ".review-floating-card-slot",
    ) as HTMLElement;
    const head = view.container.querySelector(
      ".review-card-head",
    ) as HTMLElement;
    Object.defineProperty(head, "setPointerCapture", {
      value: vi.fn(),
      configurable: true,
    });
    Object.defineProperty(head, "hasPointerCapture", {
      value: vi.fn().mockReturnValue(true),
      configurable: true,
    });
    const releaseSpy = vi.fn();
    Object.defineProperty(head, "releasePointerCapture", {
      value: releaseSpy,
      configurable: true,
    });

    // 1. pointercancel
    fireEvent.pointerDown(head, {
      pointerId: 3,
      button: 0,
      clientX: 650,
      clientY: 160,
    });
    fireEvent.pointerMove(head, { pointerId: 3, clientX: 700, clientY: 200 });
    while (rafQueue.length) rafQueue.shift()!(0);
    expect(slot.style.transform).toContain("translate3d");
    fireEvent.pointerCancel(head, { pointerId: 3 });
    expect(slot.style.transform).toBe("");
    expect(slot.style.willChange).toBe("");
    expect(head.dataset.dragging).toBeUndefined();
    expect(releaseSpy).toHaveBeenCalledWith(3);

    // 2. lostpointercapture
    fireEvent.pointerDown(head, {
      pointerId: 4,
      button: 0,
      clientX: 650,
      clientY: 160,
    });
    fireEvent.pointerMove(head, { pointerId: 4, clientX: 710, clientY: 210 });
    while (rafQueue.length) rafQueue.shift()!(0);
    expect(slot.style.transform).toContain("translate3d");
    fireEvent(
      head,
      new Event("lostpointercapture", { bubbles: true }),
    );
    expect(slot.style.transform).toBe("");
    expect(slot.style.willChange).toBe("");

    // 3. window blur
    fireEvent.pointerDown(head, {
      pointerId: 5,
      button: 0,
      clientX: 650,
      clientY: 160,
    });
    fireEvent.pointerMove(head, { pointerId: 5, clientX: 720, clientY: 220 });
    while (rafQueue.length) rafQueue.shift()!(0);
    expect(slot.style.transform).toContain("translate3d");
    fireEvent(window, new Event("blur"));
    expect(slot.style.transform).toBe("");
    expect(slot.style.willChange).toBe("");
    expect(getRememberedReviewCardPosition("/tmp/sample.png")).toBeNull();
  } finally {
    rafSpy.mockRestore();
    cafSpy.mockRestore();
    getSpy.mockRestore();
  }
});

it("uses the unified floating card slot across PDF, Image, HTML, and detached missing-page cards and restores dragged position after minimize", async () => {
  const note1 = {
    id: "n1",
    number: 1,
    version: 1,
    anchor: { page: 1, x: 0.2, y: 0.2, width: 0.2, height: 0.1 },
    entries: [reviewEntry({ author: "Host", body: "PDF note", time: "now" })],
    resolved: false,
    state: "unsent" as const,
  };
  const missingNote = {
    ...note1,
    id: "n-missing",
    number: 2,
    anchor: { page: 2, x: 0.2, y: 0.2, width: 0.2, height: 0.1 },
    entries: [reviewEntry({ author: "Host", body: "Missing page note", time: "now" })],
  };

  let sheetTop = 24;
  const getSpy = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("review-media-stage"))
        return new DOMRect(0, 0, 1200, 720);
      if (this.classList.contains("review-page-scroll"))
        return new DOMRect(64, 0, 1136, 720);
      if (this.classList.contains("review-sheet"))
        return new DOMRect(160, sheetTop, 600, 500);
      if (this.classList.contains("review-floating-card-slot")) {
        return this.getAttribute("data-minimized") === "true"
          ? new DOMRect(0, 0, 96, 28)
          : new DOMRect(0, 0, 300, 200);
      }
      return new DOMRect(0, 0, 0, 0);
    });

  try {
    function PdfHarness({
      dataUrl = "data:application/pdf;v1",
      filePath = "/docs/report.pdf",
    }: {
      dataUrl?: string;
      filePath?: string;
    }) {
      const [version, setVersion] = useState(1);
      return (
        <ReviewLayer
          fileName="report.pdf"
          kind="pdf"
          versions={[
            { number: 1, author: "Host" },
            { number: 2, author: "Triage" },
          ]}
          version={version}
          notes={[note1, missingNote]}
          onVersionChange={setVersion}
          onCreateNote={vi.fn().mockResolvedValue("new")}
          onReply={vi.fn().mockResolvedValue(undefined)}
          onResolve={vi.fn().mockResolvedValue(undefined)}
          onDelete={vi.fn().mockResolvedValue(undefined)}
          onKeep={vi.fn().mockResolvedValue(undefined)}
          onSend={vi.fn().mockResolvedValue(undefined)}
          onSaveEdits={vi.fn().mockResolvedValue(undefined)}
          renderCanvas={(controls) => (
            <ReviewPages
              {...controls}
              kind="pdf"
              filePath={filePath}
              projectRoot="/docs"
              dataUrl={dataUrl}
              texts={{}}
            />
          )}
        />
      );
    }

    const view = render(<PdfHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Note 1" }));
    const slot = view.container.querySelector(
      ".review-floating-card-slot",
    ) as HTMLElement;
    expect(slot).toBeTruthy();
    expect(slot.getAttribute("data-review-card-page")).toBe("1");

    // Drag card to a custom stage location
    const head = view.container.querySelector(
      ".review-card-head",
    ) as HTMLElement;
    Object.defineProperty(head, "setPointerCapture", {
      value: vi.fn(),
      configurable: true,
    });
    const beforeDragLeft = parseFloat(slot.style.left);
    const beforeDragTop = parseFloat(slot.style.top);
    fireEvent.pointerDown(head, {
      pointerId: 1,
      button: 0,
      clientX: 780,
      clientY: 130,
    });
    fireEvent.pointerUp(head, {
      pointerId: 1,
      button: 0,
      clientX: 680,
      clientY: 210,
    });
    const draggedLeft = beforeDragLeft - 100;
    const draggedTop = beforeDragTop + 80;
    expect(parseFloat(slot.style.left)).toBe(draggedLeft);
    expect(parseFloat(slot.style.top)).toBe(draggedTop);

    // Scrolling keeps dragged card steady
    const scrollEl = view.container.querySelector(
      ".review-page-scroll",
    ) as HTMLElement;
    sheetTop = -120;
    fireEvent.scroll(scrollEl);
    expect(parseFloat(slot.style.left)).toBe(draggedLeft);
    expect(parseFloat(slot.style.top)).toBe(draggedTop);

    // Minimize -> renders compact pin badge; restore -> returns to exact dragged position
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    expect(slot.getAttribute("data-minimized")).toBe("true");
    const restoreBtn = screen.getByRole("button", { name: "Restore Note 1" });
    fireEvent.click(restoreBtn);
    expect(slot.getAttribute("data-minimized")).toBe("false");
    expect(parseFloat(slot.style.left)).toBe(draggedLeft);
    expect(parseFloat(slot.style.top)).toBe(draggedTop);

    // Detached missing-page note uses the same unified floating slot and remembers file position
    view.rerender(<PdfHarness dataUrl="data:application/pdf;v2-short" />);
    fireEvent.click(screen.getByRole("button", { name: /Missing page note/ }));
    const detachedSlot = view.container.querySelector(
      ".review-floating-card-slot",
    ) as HTMLElement;
    expect(detachedSlot.getAttribute("data-missing-page")).toBe("2");
    expect(parseFloat(detachedSlot.style.left)).toBe(draggedLeft);
    expect(parseFloat(detachedSlot.style.top)).toBe(draggedTop);

    // HTML viewer also uses the same floating slot
    const capture = vi.fn().mockResolvedValue({
      width: 1000,
      height: 700,
      image: "data:image/png;base64,AA==",
      targets: [],
    });
    Object.defineProperty(window, "lensElectron", {
      value: { captureReviewHtml: capture },
      configurable: true,
    });
    try {
      const htmlView = render(
        <ReviewPages
          {...props()}
          kind="html"
          filePath="/docs/mock.html"
          dataUrl="data:text/html;base64,QQ=="
          notes={[note1]}
          activeNoteId="n1"
          card={makeCard({ noteId: "n1", number: 1 })}
        />,
      );
      await screen.findByRole("img", { name: "Mock-up page" });
      expect(
        htmlView.container.querySelector(".review-floating-card-slot"),
      ).toBeTruthy();
    } finally {
      Reflect.deleteProperty(window, "lensElectron");
    }
  } finally {
    getSpy.mockRestore();
  }
});

it("clamps both position and rendered dimensions inside a narrow scroll pane when thumbs rail is present", () => {
  const note1 = {
    id: "n1",
    number: 1,
    version: 1,
    anchor,
    entries: [reviewEntry({ author: "Host", body: "Narrow clamp", time: "now" })],
    resolved: false,
    state: "unsent" as const,
  };
  setRememberedReviewCardPosition("/docs/narrow.pdf", { x: 400, y: 20 });

  const getSpy = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("review-media-stage"))
        return new DOMRect(0, 0, 320, 500);
      if (this.classList.contains("review-page-scroll"))
        return new DOMRect(64, 0, 256, 500);
      if (this.classList.contains("review-sheet"))
        return new DOMRect(80, 20, 220, 300);
      if (this.classList.contains("review-floating-card-slot")) {
        const w = Math.min(296, parseFloat(this.style.maxWidth) || 296);
        return new DOMRect(0, 0, w, 200);
      }
      return new DOMRect(0, 0, 0, 0);
    });

  try {
    const view = render(
      <ReviewPages
        {...props()}
        kind="pdf"
        filePath="/docs/narrow.pdf"
        dataUrl="data:application/pdf;v1"
        notes={[note1]}
        activeNoteId="n1"
        card={makeCard({ noteId: "n1", number: 1 })}
      />,
    );
    const stage = view.container.querySelector(
      ".review-media-stage",
    ) as HTMLElement;
    expect(stage.getAttribute("data-has-thumbs")).toBe("true");
    const slot = view.container.querySelector(
      ".review-floating-card-slot",
    ) as HTMLElement;
    expect(parseFloat(slot.style.left)).toBe(76);
    expect(parseFloat(slot.style.maxWidth)).toBe(232);
    expect(
      parseFloat(slot.style.left) + slot.getBoundingClientRect().width,
    ).toBeLessThanOrEqual(308);
  } finally {
    getSpy.mockRestore();
  }
});

it("cancels an active drag cleanly when switching active notes on the same file", () => {
  const note1 = {
    id: "n1",
    number: 1,
    version: 1,
    anchor,
    entries: [reviewEntry({ author: "Host", body: "First note", time: "now" })],
    resolved: false,
    state: "unsent" as const,
  };
  const note2 = {
    ...note1,
    id: "n2",
    number: 2,
    anchor: { page: 1, x: 0.4, y: 0.5, width: 0.2, height: 0.1 },
  };
  const rafQueue: FrameRequestCallback[] = [];
  const rafSpy = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
  const cafSpy = vi
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation(() => {});
  const getSpy = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("review-media-stage"))
        return new DOMRect(0, 0, 1200, 720);
      if (this.classList.contains("review-page-scroll"))
        return new DOMRect(0, 0, 1200, 720);
      if (this.classList.contains("review-sheet"))
        return new DOMRect(100, 20, 500, 400);
      if (this.classList.contains("review-floating-card-slot"))
        return new DOMRect(0, 0, 300, 200);
      return new DOMRect(0, 0, 0, 0);
    });

  try {
    const view = render(
      <ReviewPages
        {...props()}
        notes={[note1, note2]}
        activeNoteId="n1"
        card={makeCard({ noteId: "n1", number: 1 })}
      />,
    );
    const slot = view.container.querySelector(
      ".review-floating-card-slot",
    ) as HTMLElement;
    const head = view.container.querySelector(
      ".review-card-head",
    ) as HTMLElement;
    Object.defineProperty(head, "setPointerCapture", {
      value: vi.fn(),
      configurable: true,
    });

    fireEvent.pointerDown(head, {
      pointerId: 7,
      button: 0,
      clientX: 650,
      clientY: 160,
    });
    fireEvent.pointerMove(head, { pointerId: 7, clientX: 720, clientY: 220 });
    while (rafQueue.length) rafQueue.shift()!(0);
    expect(slot.style.transform).toContain("translate3d");
    expect(head.dataset.dragging).toBe("true");

    // Switching active note mid-drag cancels drag and clears transform/willChange
    view.rerender(
      <ReviewPages
        {...props()}
        notes={[note1, note2]}
        activeNoteId="n2"
        card={makeCard({ noteId: "n2", number: 2 })}
      />,
    );
    expect(slot.style.transform).toBe("");
    expect(slot.style.willChange).toBe("");
    expect(head.dataset.dragging).toBeUndefined();
    expect(getRememberedReviewCardPosition("/tmp/sample.png")).toBeNull();
  } finally {
    rafSpy.mockRestore();
    cafSpy.mockRestore();
    getSpy.mockRestore();
  }
});

it("maintains stable maxHeight across successive ResizeObserver notifications on a short pane", () => {
  const note1 = {
    id: "n1",
    number: 1,
    version: 1,
    anchor,
    entries: [reviewEntry({ author: "Host", body: "Short pane resize", time: "now" })],
    resolved: false,
    state: "unsent" as const,
  };
  setRememberedReviewCardPosition("/docs/short.png", { x: 400, y: 20 });

  const rafQueue: FrameRequestCallback[] = [];
  const rafSpy = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
  const cafSpy = vi
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation(() => {});

  const resizeCallbacks: ResizeObserverCallback[] = [];
  const OriginalResizeObserver = globalThis.ResizeObserver;
  class FakeResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      resizeCallbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver =
    FakeResizeObserver as unknown as typeof ResizeObserver;

  const getSpy = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("review-media-stage"))
        return new DOMRect(0, 0, 800, 200);
      if (this.classList.contains("review-page-scroll"))
        return new DOMRect(0, 0, 800, 200);
      if (this.classList.contains("review-sheet"))
        return new DOMRect(100, 12, 400, 300);
      if (this.classList.contains("review-floating-card-slot")) {
        const h = Math.min(300, parseFloat(this.style.maxHeight) || 300);
        return new DOMRect(0, 0, 300, h);
      }
      return new DOMRect(0, 0, 0, 0);
    });

  try {
    const view = render(
      <ReviewPages
        {...props()}
        filePath="/docs/short.png"
        notes={[note1]}
        activeNoteId="n1"
        card={makeCard({ noteId: "n1", number: 1 })}
      />,
    );
    const slot = view.container.querySelector(
      ".review-floating-card-slot",
    ) as HTMLElement;
    const heights: number[] = [parseFloat(slot.style.maxHeight)];

    for (let i = 0; i < 2; i++) {
      act(() => {
        for (const cb of resizeCallbacks) {
          cb([], {} as ResizeObserver);
        }
        while (rafQueue.length) rafQueue.shift()!(0);
      });
      heights.push(parseFloat(slot.style.maxHeight));
    }

    expect(heights).toEqual([176, 176, 176]);
  } finally {
    globalThis.ResizeObserver = OriginalResizeObserver;
    rafSpy.mockRestore();
    cafSpy.mockRestore();
    getSpy.mockRestore();
  }
});

it.each([
  {
    label: "width",
    prop: "maxWidth" as const,
    stage: new DOMRect(0, 0, 640, 480),
    sheet: new DOMRect(20, 20, 600, 440),
    noteAnchor: { page: 1, x: 0.15, y: 0.1, width: 0.5, height: 0.7 },
    natural: { width: 300, height: 220 },
    expandedHeight: undefined,
    expected: [206, 206, 206, 206],
  },
  {
    label: "height",
    prop: "maxHeight" as const,
    stage: new DOMRect(0, 0, 400, 310),
    sheet: new DOMRect(20, 20, 360, 250),
    noteAnchor: { page: 1, x: 0.1, y: 0.12, width: 0.7, height: 0.4 },
    natural: { width: 280, height: 280 },
    expandedHeight: undefined,
    expected: [136, 136, 136, 136],
  },
  {
    label: "after card expands",
    prop: "maxHeight" as const,
    stage: new DOMRect(0, 0, 400, 310),
    sheet: new DOMRect(20, 20, 360, 250),
    noteAnchor: { page: 1, x: 0.1, y: 0.12, width: 0.7, height: 0.4 },
    natural: { width: 280, height: 130 },
    expandedHeight: 350,
    expected: [136, 136, 136, 136],
  },
])(
  "maintains stable auto beside-mark $label cap across successive ResizeObserver notifications",
  ({ label, prop, stage, sheet, noteAnchor, natural, expandedHeight, expected }) => {
    const liveNatural = { ...natural };
    const note1 = {
      id: "n1",
      number: 1,
      version: 1,
      anchor: noteAnchor,
      entries: [reviewEntry({ author: "Host", body: "Auto cap stability", time: "now" })],
      resolved: false,
      state: "unsent" as const,
    };

    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      });
    const cafSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation(() => {});

    const resizeCallbacks: ResizeObserverCallback[] = [];
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver =
      FakeResizeObserver as unknown as typeof ResizeObserver;

    const getSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("review-media-stage")) return stage;
        if (this.classList.contains("review-page-scroll")) return stage;
        if (this.classList.contains("review-sheet")) return sheet;
        if (this.classList.contains("review-floating-card-slot")) {
          const w = Math.min(
            liveNatural.width,
            parseFloat(this.style.maxWidth) || liveNatural.width,
          );
          const h = Math.min(
            liveNatural.height,
            parseFloat(this.style.maxHeight) || liveNatural.height,
          );
          return new DOMRect(0, 0, w, h);
        }
        return new DOMRect(0, 0, 0, 0);
      });

    try {
      const view = render(
        <ReviewPages
          {...props()}
          filePath={`/docs/auto-${label.replace(/\s+/g, "-")}.png`}
          notes={[note1]}
          activeNoteId="n1"
          card={makeCard({ noteId: "n1", number: 1 })}
        />,
      );
      const slot = view.container.querySelector(
        ".review-floating-card-slot",
      ) as HTMLElement;
      const recorded: number[] = [parseFloat(slot.style[prop])];

      if (expandedHeight !== undefined) {
        liveNatural.height = expandedHeight;
      }

      for (let i = 0; i < 3; i++) {
        act(() => {
          for (const cb of resizeCallbacks) {
            cb([], {} as ResizeObserver);
          }
          while (rafQueue.length) rafQueue.shift()!(0);
        });
        recorded.push(parseFloat(slot.style[prop]));
      }

      expect(recorded).toEqual(expected);
      if (expandedHeight !== undefined) {
        const boundsBottom = stage.bottom - 12;
        expect(
          parseFloat(slot.style.top) +
            Math.min(expandedHeight, parseFloat(slot.style.maxHeight)),
        ).toBeLessThanOrEqual(boundsBottom);
      }
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
      rafSpy.mockRestore();
      cafSpy.mockRestore();
      getSpy.mockRestore();
    }
  },
);

// step 2: an HTML review screenshot shows each sent note's box and number. The host
// captures the sheet with data-review-snapshot-capturing set on its root; the marks stay.
it("keeps each note's box on its element and its numbered pin while a screenshot is captured", async () => {
  const styles = readFileSync(resolve(__dirname, "./ReviewPages.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...styles.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1]!.trim(), body: m[2]! }));
  const matches = (element: Element, selector: string) => {
    try {
      return element.matches(selector);
    } catch {
      return false;
    }
  };
  const markColour = (element: Element) => {
    for (let node: Element | null = element; node; node = node.parentElement) {
      const found = rules.filter((r) => matches(node!, r.selector)).map((r) => r.body.match(/(?:^|;)\s*--mark\s*:\s*([^;]+)/)?.[1]).filter(Boolean);
      if (found.length) return found.at(-1)!.trim();
    }
    return null;
  };
  const hidden = (element: Element) => {
    const hiding = rules.filter((r) => r.selector.includes("data-review-snapshot-capturing") && /visibility\s*:\s*hidden|display\s*:\s*none/.test(r.body));
    for (let node: Element | null = element; node; node = node.parentElement) {
      if (hiding.some((r) => matches(node!, r.selector))) return true;
    }
    return false;
  };
  Object.defineProperty(window, "lensElectron", {
    value: {
      captureReviewHtml: vi.fn().mockResolvedValue({ width: 1200, height: 760, image: "data:image/png;base64,AA==", targets: [] }),
    },
    configurable: true,
  });
  try {
    const notes = [
      { id: "t1", number: 1, anchor, version: 1, entries: [], resolved: false, state: "unsent" as const },
      {
        id: "t2", number: 2, anchor: { page: 1, x: 0.5, y: 0.6, width: 0.3, height: 0.05 },
        version: 1, entries: [], resolved: false, state: "unsent" as const,
      },
    ];
    const p = { ...props(), kind: "html" as const, filePath: "/tmp/index.html", dataUrl: "data:text/html;base64,QQ==" };
    const { container } = render(
      <div className="review-host" data-review-snapshot-capturing="true">
        <ReviewPages {...p} notes={notes} />
      </div>,
    );
    await screen.findByRole("img", { name: "Mock-up page" });
    for (const note of notes) {
      const pin = container.querySelector<HTMLElement>(`[data-review-pin="${note.id}"]`)!;
      const box = pin.closest(".review-page-mark-group")!.querySelector<HTMLElement>(".review-page-mark")!;
      expect(pin.textContent).toBe(String(note.number));
      expect([box.style.left, box.style.top, box.style.width, box.style.height]).toEqual(
        [note.anchor.x, note.anchor.y, note.anchor.width, note.anchor.height].map((n) => `${n * 100}%`),
      );
      expect(markColour(box)).toBe("gray");
      expect([hidden(pin), hidden(box)]).toEqual([false, false]);
    }
  } finally {
    Reflect.deleteProperty(window, "lensElectron");
  }
});
