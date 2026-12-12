// Only the web entry opts into phone chrome. Share one MediaQueryList so
// stylesheet selection and React subscribers observe the same breakpoint.
let query: MediaQueryList | undefined;
let matcher: typeof window.matchMedia | undefined;
export function phoneMedia() {
  if (typeof document === "undefined" || !document.documentElement.hasAttribute("data-lens-mobile")) return;
  if (matcher !== window.matchMedia) {
    matcher = window.matchMedia;
    query = window.matchMedia?.("(max-width: 760px)");
  }
  return query;
}
