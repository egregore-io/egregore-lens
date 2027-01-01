import { memo, useEffect, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { normalizePageRotation, type PdfPageItem } from "./pdfDocumentModel";
import { rectAround, type PdfPageRect } from "./pdfPageElements";

/** The words of a page over its picture, unseen, so that they can be selected like any other text. */
export const PdfTextLayer = memo(function PdfTextLayer({ doc, item, width }: {
  doc: pdfjs.PDFDocumentProxy | null;
  item: PdfPageItem;
  width: number;
}) {
  const place = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (near || !place.current || typeof IntersectionObserver !== "function") return;
    const seen = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { rootMargin: "600px 0px" });
    seen.observe(place.current);
    return () => seen.disconnect();
  }, [near]);

  useEffect(() => {
    const container = place.current;
    if (!near || !container || !doc || item.origin === "blank") return;
    let live = true;
    let layer: pdfjs.TextLayer | null = null;
    void doc.getPage(item.sourceIndex + 1).then(async (page) => {
      const rotation = normalizePageRotation((page.rotate ?? 0) + item.rotationDelta);
      const scale = width / Math.max(1, page.getViewport({ scale: 1, rotation }).width);
      const textContentSource = await page.getTextContent();
      if (!live) return;
      // Built off the page and put in whole: each word is measured after it is added, and on the page the
      // browser would style the window again for every single one.
      const words = container.cloneNode(false) as HTMLDivElement;
      layer = new pdfjs.TextLayer({ textContentSource, container: words, viewport: page.getViewport({ scale, rotation }) });
      await layer.render();
      if (!live) return;
      container.style.cssText = words.style.cssText;
      container.style.setProperty("--total-scale-factor", String(scale));
      container.dataset.mainRotation = words.dataset.mainRotation;
      container.replaceChildren(...words.childNodes);
      const rest = document.createElement("div");
      rest.className = "pdf-text-rest";
      container.append(rest);
    }).catch(() => {
      // Without its words the page still takes comments on areas.
    });
    return () => {
      live = false;
      layer?.cancel();
    };
  }, [near, doc, item.origin, item.sourceIndex, item.rotationDelta, width]);

  // Between two words the browser would jump to the end of the page. The filler stands right behind the
  // word one is at, so that empty places belong to it.
  useEffect(() => {
    const container = place.current;
    if (!container) return;
    let selecting = false;
    const follow = () => {
      const selection = document.getSelection();
      const rest = container.querySelector<HTMLElement>(".pdf-text-rest");
      if (!selecting || !rest || !selection?.rangeCount || selection.isCollapsed) return;
      const range = selection.getRangeAt(0);
      const backwards = range.startContainer === selection.focusNode && range.startOffset === selection.focusOffset;
      const node = backwards ? range.startContainer : range.endContainer;
      const word = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(".pdf-text > *");
      if (!word || word === rest || word.parentElement !== container) return;
      if (backwards) word.before(rest);
      else word.after(rest);
    };
    const start = (event: PointerEvent) => {
      if (event.button !== 0 || !isPdfText(event.target)) return;
      selecting = true;
      container.dataset.selecting = "";
    };
    const end = () => {
      if (!selecting) return;
      selecting = false;
      delete container.dataset.selecting;
      const rest = container.querySelector(".pdf-text-rest");
      if (rest) container.append(rest);
    };
    container.addEventListener("pointerdown", start);
    document.addEventListener("selectionchange", follow);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      container.removeEventListener("pointerdown", start);
      document.removeEventListener("selectionchange", follow);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, []);

  return <div ref={place} className="pdf-text" />;
});

export const isPdfText = (target: EventTarget | null) =>
  target instanceof Element && Boolean(target.closest(".pdf-text span"));

/** What is selected on this page, line by line. Null when nothing is. */
export function selectedPdfText(sheet: HTMLElement): { quote: string; lines: PdfPageRect[] } | null {
  const layer = sheet.querySelector(".pdf-text");
  const selection = document.getSelection();
  if (!layer || !selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(layer)) return null;
  const box = sheet.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  const lines: PdfPageRect[] = [];
  let quote = "";
  const words = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  for (let node = words.nextNode() as Text | null; node; node = words.nextNode() as Text | null) {
    if (!range.intersectsNode(node)) continue;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.length;
    if (to <= from) continue;
    const piece = document.createRange();
    piece.setStart(node, from);
    piece.setEnd(node, to);
    const at = piece.getBoundingClientRect();
    if (at.width < 1 || at.height < 1) continue;
    const rect = { x: (at.left - box.left) / box.width, y: (at.top - box.top) / box.height, width: at.width / box.width, height: at.height / box.height };
    const line = lines.at(-1);
    const sameLine = line && Math.min(line.y + line.height, rect.y + rect.height) - Math.max(line.y, rect.y) > Math.min(line.height, rect.height) * 0.5;
    const text = node.data.slice(from, to);
    const gap = !line || (sameLine && rect.x - (line.x + line.width) < 0.002) || /\s$/.test(quote) || /^\s/.test(text);
    quote += (gap ? "" : " ") + text;
    if (sameLine) Object.assign(line, rectAround([line, rect]));
    else lines.push(rect);
  }
  quote = quote.trim();
  return quote && lines.length ? { quote, lines } : null;
}
