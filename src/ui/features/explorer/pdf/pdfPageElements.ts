import type { ReviewSuggestionRect } from "@/runtime/types/reviews";

/** Where something stands on the page as it is shown, each from 0 to 1. */
export type PdfPageRect = ReviewSuggestionRect;
export type PdfTextRun = PdfPageRect & { str: string };
/** Something a person can point at: a heading, a paragraph, a table cell or a picture. */
export type PdfPageElement = Readonly<{ rect: PdfPageRect; quote?: string }>;

type Line = PdfTextRun & { last: PdfTextRun };

const right = (at: PdfPageRect) => at.x + at.width;
const bottom = (at: PdfPageRect) => at.y + at.height;

export function rectAround(rects: readonly PdfPageRect[]): PdfPageRect {
  const x = Math.min(...rects.map((at) => at.x));
  const y = Math.min(...rects.map((at) => at.y));
  return { x, y, width: Math.max(...rects.map(right)) - x, height: Math.max(...rects.map(bottom)) - y };
}

export const isInside = (at: PdfPageRect, x: number, y: number, room = 0) =>
  x >= at.x - room && x <= right(at) + room && y >= at.y - room && y <= bottom(at) + room;

/** Pieces of the same line that lie close together. A wide gap is a column. */
function linesOf(runs: readonly PdfTextRun[], ratio: number): Line[] {
  const lines: Line[] = [];
  for (const run of runs) {
    const line = lines.findLast((one) => {
      const shared = Math.min(bottom(one), bottom(run)) - Math.max(one.y, run.y);
      const gap = Math.max(run.x - right(one), one.x - right(run));
      return shared > Math.min(one.height, run.height) * 0.5 && gap < Math.max(one.height, run.height) * ratio * 1.2;
    });
    if (!line) {
      lines.push({ ...run, last: run });
      continue;
    }
    const apart = run.x - right(line.last) > run.height * ratio * 0.12;
    Object.assign(line, rectAround([line, run]), { str: line.str + (apart ? " " : "") + run.str, last: run });
  }
  return lines;
}

/** `ratio` is the height of the page by its width. */
export function textElementsOf(runs: readonly PdfTextRun[], ratio: number): PdfPageElement[] {
  const blocks: Array<{ lines: Line[]; rect: PdfPageRect }> = [];
  for (const line of linesOf(runs, ratio).sort((a, b) => a.y - b.y || a.x - b.x)) {
    const block = blocks.findLast(({ lines, rect }) => {
      const above = lines.at(-1)!;
      const gap = line.y - bottom(above);
      const larger = Math.max(line.height, above.height) / Math.min(line.height, above.height);
      return gap < Math.min(line.height, above.height) * 0.75 && gap > -line.height * 0.5 && larger < 1.2 &&
        line.x < right(rect) && right(line) > rect.x;
    });
    if (block) {
      block.lines.push(line);
      block.rect = rectAround([block.rect, line]);
    } else {
      blocks.push({ lines: [line], rect: rectAround([line]) });
    }
  }
  return blocks.map(({ lines, rect }) => ({ rect, quote: lines.map((line) => line.str).join(" ") }));
}

/** The smallest that lies under the point. */
export function elementAt(elements: readonly PdfPageElement[], x: number, y: number): PdfPageElement | null {
  let found: PdfPageElement | null = null;
  for (const one of elements) {
    if (!isInside(one.rect, x, y, 0.004)) continue;
    if (!found || one.rect.width * one.rect.height < found.rect.width * found.rect.height) found = one;
  }
  return found;
}

export function mulAffine(m1: readonly number[], m2: readonly number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

type Operators = Readonly<{ fnArray: readonly number[]; argsArray: readonly unknown[] }>;
type OperatorCodes = Readonly<Record<string, number>>;

/** Where the pictures of a page are drawn. One that fills the page is its background. */
export function pictureElementsOf(
  { fnArray, argsArray }: Operators,
  codes: OperatorCodes,
  page: Readonly<{ transform: readonly number[]; width: number; height: number }>,
): PdfPageElement[] {
  const found: PdfPageElement[] = [];
  const kept: number[][] = [];
  let at: number[] = [...page.transform];
  fnArray.forEach((code, index) => {
    const args = argsArray[index] as unknown[] | null;
    if (code === codes.save) kept.push(at);
    else if (code === codes.restore || code === codes.paintFormXObjectEnd) at = kept.pop() ?? at;
    else if (code === codes.transform) at = mulAffine(at, args as number[]);
    else if (code === codes.paintFormXObjectBegin) {
      kept.push(at);
      if (args?.[0]) at = mulAffine(at, Array.from(args[0] as ArrayLike<number>));
    } else if (code === codes.paintImageXObject || code === codes.paintInlineImageXObject || code === codes.paintImageMaskXObject) {
      const xs = [at[4], at[4] + at[0], at[4] + at[2], at[4] + at[0] + at[2]].map((x) => Math.max(0, Math.min(1, x / page.width)));
      const ys = [at[5], at[5] + at[1], at[5] + at[3], at[5] + at[1] + at[3]].map((y) => Math.max(0, Math.min(1, y / page.height)));
      const rect = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
      if (rect.width > 0.01 && rect.height > 0.01 && rect.width * rect.height < 0.9) found.push({ rect });
    }
  });
  return found;
}
