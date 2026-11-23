// Highlighted words of file comments, painted with the CSS Custom Highlight
// API: no element is added to the document, so painting never moves text.
// Where the API is missing (jsdom) nothing is painted.

/** The first occurrence of `quote` in `root`'s rendered text, whitespace-insensitive. */
export function findTextRange(root: Node, quote: string): Range | null {
  const needle = quote.replace(/\s+/g, " ").trim();
  if (!needle || typeof document === "undefined") return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const at: { node: Text; offset: number }[] = [];
  let text = "";
  let space = true;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const value = node.data;
    for (let offset = 0; offset < value.length; offset += 1) {
      if (/\s/.test(value[offset])) {
        if (space) continue;
        text += " ";
        space = true;
      } else {
        text += value[offset];
        space = false;
      }
      at.push({ node, offset });
    }
  }
  const found = text.indexOf(needle);
  if (found < 0) return null;
  const start = at[found];
  const end = at[found + needle.length - 1];
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset + 1);
  return range;
}

type HighlightRegistry = { set(name: string, value: unknown): void; delete(name: string): void };

function registry(): { highlights: HighlightRegistry; Highlight: new (...ranges: Range[]) => unknown } | null {
  const highlights = (globalThis.CSS as unknown as { highlights?: HighlightRegistry } | undefined)?.highlights;
  const Highlight = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  return highlights && Highlight ? { highlights, Highlight } : null;
}

/** Paint `ranges` under `name`; the returned function removes them. */
export function paintHighlight(name: string, ranges: readonly Range[]): () => void {
  const api = registry();
  if (!api) return () => undefined;
  if (!ranges.length) {
    api.highlights.delete(name);
    return () => undefined;
  }
  api.highlights.set(name, new api.Highlight(...ranges));
  return () => api.highlights.delete(name);
}

/** The text position under a point, for hit-testing highlighted words. */
export function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const position = doc.caretPositionFromPoint?.(x, y);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = doc.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}
