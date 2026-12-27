import {
  SOURCE_END_ATTRIBUTE, SOURCE_PART_END_ATTRIBUTE, SOURCE_PART_START_ATTRIBUTE, SOURCE_ROW_ATTRIBUTE, SOURCE_START_ATTRIBUTE,
} from "@/ui/features/comments/fileComments";
import type { Place } from "@/ui/features/editor/place";

const MARKED = `[${SOURCE_START_ATTRIBUTE}], [${SOURCE_PART_START_ATTRIBUTE}], [${SOURCE_ROW_ATTRIBUTE}]`;

type Part = Readonly<{ element: Element; start: number; end: number }>;

function part(element: Element): Part {
  const read = (...names: string[]) => Number(names.map((name) => element.getAttribute(name)).find((value) => value !== null));
  return {
    element,
    start: read(SOURCE_ROW_ATTRIBUTE, SOURCE_PART_START_ATTRIBUTE, SOURCE_START_ATTRIBUTE),
    end: read(SOURCE_ROW_ATTRIBUTE, SOURCE_PART_END_ATTRIBUTE, SOURCE_END_ATTRIBUTE),
  };
}

const partsOf = (page: HTMLElement) => [...page.querySelectorAll(MARKED)].map(part);

/** The line of the file at the top of a page that is read. Null at its beginning. */
export function placeOnPage(page: HTMLElement): Place | null {
  if (page.scrollTop < 4) return null;
  const top = page.getBoundingClientRect().top + 1;
  let inside: { part: Part; box: DOMRect } | null = null;
  for (const one of partsOf(page)) {
    const box = one.element.getBoundingClientRect();
    if (box.bottom <= top) continue;
    if (box.top > top) return inside ? within(inside, top) : one.start;
    // The innermost one says it best.
    inside = { part: one, box };
  }
  return inside && within(inside, top);
}

function within({ part: { start, end }, box }: { part: Part; box: DOMRect }, top: number): Place {
  return start + (box.height ? Math.max(0, top - 1 - box.top) / box.height : 0) * (end - start + 1);
}

/** Puts this line at the top of the page, or the next one that is drawn. */
export function goToPlaceOnPage(page: HTMLElement, place: Place) {
  const line = Math.floor(place);
  let best: Part | null = null;
  for (const one of partsOf(page)) {
    if (one.start <= line && one.end >= line) best = one;
    else if (one.start > line) {
      best ??= one;
      break;
    }
  }
  if (!best) return;
  const box = best.element.getBoundingClientRect();
  const into = best.start > line ? 0 : (place - best.start) / (best.end - best.start + 1);
  page.scrollTop += box.top + into * box.height - page.getBoundingClientRect().top;
}
