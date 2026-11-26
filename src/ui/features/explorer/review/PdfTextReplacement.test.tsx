// @vitest-environment jsdom
import { useEffect } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ReviewPages } from "./ReviewPages";
import type { ReviewPagesProps } from "./ReviewPages";
import type { PageMeasure } from "./ReviewMedia";

vi.mock("./ReviewMedia", () => ({
  useReviewPdf: () => ({ pdf: { numPages: 1 } }),
  useReviewHtml: () => undefined,
  ReviewPdfPage: ({
    onMeasure,
  }: {
    onMeasure: (page: PageMeasure) => void;
  }) => {
    useEffect(
      () =>
        onMeasure({
          width: 400,
          height: 600,
          targets: [
            {
              page: 1,
              x: 0.1,
              y: 0.1,
              width: 0.25,
              height: 0.05,
              key: "pdf:1:0",
              quote: "Projects Center",
              lineWidth: 100,
              fontSize: 24,
              angle: 0,
            },
            {
              page: 1,
              x: 0.5,
              y: 0.1,
              width: 0.075,
              height: 1 / 6,
              key: "pdf:1:1",
              quote: "Rotated",
              lineWidth: 100,
              fontSize: 24,
              angle: 90,
            },
          ],
        }),
      [onMeasure],
    );
    return <canvas />;
  },
}));

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(SVGElement.prototype, "getComputedTextLength");
});

it("fits the complete replacement within the PDF run at both zooms, including rotated runs", () => {
  Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
    configurable: true,
    value: () => 236,
  });
  const props: ReviewPagesProps = {
    kind: "pdf",
    dataUrl: "data:application/pdf;base64,QQ==",
    filePath: "/a.pdf",
    projectRoot: null,
    texts: {
      "pdf:1:0": "Projects Center decisions",
      "pdf:1:1": "A rotated replacement heading",
    },
    zoom: 1,
    tool: "note",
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
  };
  const view = render(<ReviewPages {...props} />);
  for (const zoom of [1, 1.4]) {
    view.rerender(<ReviewPages {...props} zoom={zoom} />);
    for (const [value, angle] of [
      ["Projects Center decisions", 0],
      ["A rotated replacement heading", 90],
    ] as const) {
      const text = screen.getByText(value);
      expect(text.tagName.toLowerCase()).toBe("text");
      expect(text.getAttribute("lengthAdjust")).toBe("spacingAndGlyphs");
      expect(Number(text.getAttribute("textLength"))).toBe(100);
      expect(text.parentElement?.getAttribute("transform")).toContain(
        "rotate(" + angle + ")",
      );
    }
  }
});
