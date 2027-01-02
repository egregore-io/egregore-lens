import { createElement, lazy, Suspense, useState, type ComponentProps, type ComponentType, type ReactElement, type ReactNode } from "react";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Page = ComponentType<any>;

const waiting: (() => Promise<unknown>)[] = [];
let asked = false;

/** One page at a time, each in a quiet moment after Lens has started. A phone fetches only what it opens. */
function loadNext() {
  if (asked || !waiting.length || typeof requestIdleCallback !== "function") return;
  asked = true;
  requestIdleCallback(() => {
    asked = false;
    if (document.documentElement.hasAttribute("data-lens-phone")) return;
    if (document.readyState !== "complete") {
      window.addEventListener("load", loadNext, { once: true });
      return;
    }
    void waiting.shift()?.().catch(() => undefined).then(loadNext);
  });
}

/**
 * A page whose code is fetched before somebody opens it. React draws the placeholder of a lazy page for a moment even
 * when its code is there; this one is drawn at once, so a pane changes from page to page without an empty one between.
 */
export function pageReadyAhead<C extends Page>(
  load: () => Promise<{ default: C }>,
  placeholder: () => ReactNode = () => null,
): (props: NonNullable<ComponentProps<C>>) => ReactElement {
  let ready: C | null = null;
  const fetched = () => load().then((page) => { ready = page.default; return page; });
  const Late = lazy(fetched);
  waiting.push(fetched);
  loadNext();
  return function PageReadyAhead(props: NonNullable<ComponentProps<C>>) {
    // What a page was first drawn with stays, or it would lose what was typed in it.
    const [Ready] = useState(() => ready);
    return Ready
      ? createElement(Ready as Page, props)
      : createElement(Suspense, { fallback: placeholder() }, createElement(Late as Page, props));
  };
}
