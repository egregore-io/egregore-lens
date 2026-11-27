// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ReviewPages, type ReviewPagesProps } from "./ReviewPages";
import { dragAnchor, pdfTextTarget, closestTarget } from "./reviewGeometry";
import { TextRunEditor } from "./TextRunEditor";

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
afterEach(cleanup);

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
  expect(screen.getByRole("dialog").closest("[data-review-page]")).toBeTruthy();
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
