import { onTestFinished } from "vitest";

const NAMES = ["data-lens-mobile", "data-lens-phone"];

/** The rest of this test stands on a phone, which keeps its own screens. */
export function standOnPhone() {
  const before = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never;
  for (const name of NAMES) document.documentElement.setAttribute(name, "");
  onTestFinished(() => {
    window.matchMedia = before;
    for (const name of NAMES) document.documentElement.removeAttribute(name);
  });
}
