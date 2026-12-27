// types for the measure of the marks when a test imports it (the renderer injects its source text).
export function mockupMarks(doc: Document): {
  quoteOf(el: Element): string;
  measure(targets: { key: string; quote?: string }[]): { el: Element | null }[];
};
