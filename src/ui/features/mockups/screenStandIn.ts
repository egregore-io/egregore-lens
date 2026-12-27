import { vi } from "vitest";

/** Test helper: what the browser says about which elements are on the screen. All are until told otherwise. */
export function screenStandIn() {
  const hidden = new Set<Element>();
  const observers = new Set<{ tell(): void }>();
  const shown = (element: Element) => ![...hidden].some((outer) => outer.contains(element));
  vi.stubGlobal("IntersectionObserver", class {
    private readonly watched = new Set<Element>();
    constructor(private readonly answer: (entries: { target: Element; isIntersecting: boolean }[]) => void) { observers.add(this); }
    tell() { if (this.watched.size) this.answer([...this.watched].map((target) => ({ target, isIntersecting: shown(target) }))); }
    observe(target: Element) {
      this.watched.add(target);
      queueMicrotask(() => { if (this.watched.has(target)) this.answer([{ target, isIntersecting: shown(target) }]); });
    }
    unobserve(target: Element) { this.watched.delete(target); }
    disconnect() { this.watched.clear(); observers.delete(this); }
    takeRecords() { return []; }
  });
  return {
    show(element: Element, now: boolean) {
      if (now) hidden.delete(element);
      else hidden.add(element);
      for (const observer of [...observers]) observer.tell();
    },
  };
}
