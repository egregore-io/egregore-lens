/**
 * One door for a link tapped in the phone web app (the PWA). The PWA must
 * never navigate its own document: that tears down the app and its socket,
 * and with it the chat. So on the phone:
 *  - a web link (http/https), and mailto:/tel:, open through window.open in a
 *    new tab or the system handler, leaving the PWA where it is;
 *  - an in-app path (a relative or absolute file path, file:, lens:,
 *    lens-wiki:, a fragment) routes inside the app, never through its href;
 *  - every other scheme (javascript:, data:, vbscript:, ...) does nothing.
 * Off the phone the caller keeps its own (desktop) behaviour.
 */
export type PhoneLinkTarget =
  | { kind: "external"; url: string }
  | { kind: "in-app" }
  | { kind: "blocked" };

const EXTERNAL_SCHEMES = new Set(["http:", "https:", "mailto:", "tel:"]);
const IN_APP_SCHEMES = new Set(["file:", "lens:", "lens-wiki:"]);

export function phoneLinkTarget(href: string | null | undefined): PhoneLinkTarget {
  const source = href?.trim() ?? "";
  if (!source || !/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(source)) return { kind: "in-app" };
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return { kind: "blocked" };
  }
  const scheme = url.protocol.toLowerCase();
  if (EXTERNAL_SCHEMES.has(scheme)) return { kind: "external", url: url.href };
  if (IN_APP_SCHEMES.has(scheme)) return { kind: "in-app" };
  return { kind: "blocked" };
}

/** The phone web app (mobile transport), not a narrow desktop window. */
export function isPhoneApp(): boolean {
  return typeof document !== "undefined" && Boolean(document.documentElement?.dataset?.lensMobile);
}

/**
 * Handles a tapped link on the phone without navigating the app. Returns
 * false off the phone (the caller keeps its desktop behaviour); true when
 * handled. An in-app target goes to `openInApp` when given, else nothing.
 */
export function openLinkFromPhone(
  event: { preventDefault(): void } | null | undefined,
  href: string | null | undefined,
  options?: { openInApp?: () => void },
): boolean {
  if (!isPhoneApp()) return false;
  event?.preventDefault();
  const target = phoneLinkTarget(href);
  if (target.kind === "external") window.open(target.url, "_blank", "noopener,noreferrer");
  else if (target.kind === "in-app") options?.openInApp?.();
  return true;
}
