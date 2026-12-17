import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { mobileDocument } from "../MobileMockupFrame";

// C47 R (plan: "metadata and lazy thumbnails"): a canvas board at rest is a captured picture of its
// page. One hidden guest renders boards one at a time, captures them and is released. Pictures are a
// rebuildable projection keyed by file, review version and size: nothing is written to disk.

export type PreviewRequest = {
  key: string;
  path: string;
  /** The review version shown (text edits); absent serves the file itself. */
  review?: { version: number; sourceHash: string };
  /** That version's saved text edits: applied to the page before it is pictured (T-1576). */
  texts?: readonly { key: string; text: string }[];
  width: number;
  height: number;
};

/** Applies saved text edits in a guest the way the desktop picker does: leaf elements, body paths. */
export function applyTextsScript(texts: readonly { key: string; text: string }[]): string {
  return `(() => { for (const { key, text } of ${JSON.stringify(texts)}) {
    if (!/^element:\\d{1,6}(\\.\\d{1,6}){0,200}$/.test(key)) continue;
    let el = document.body;
    for (const i of key.slice(8).split(".")) { el = el && el.childNodes[Number(i)]; if (!el) break; }
    if (el && el.nodeType === 1 && !el.firstElementChild && el.textContent !== text) el.textContent = text;
  } return true; })()`;
}

type CaptureImage = { resize(opts: { width: number }): CaptureImage; toDataURL(): string; isEmpty?(): boolean };
type CaptureWebview = HTMLElement & {
  executeJavaScript?: (code: string) => Promise<unknown>;
  capturePage?: () => Promise<CaptureImage>;
  insertCSS?: (css: string) => Promise<string>;
  setZoomFactor?: (factor: number) => void;
};

const PREVIEW_WIDTH = 760;
const MAX_CACHED = 400;
const pictures = new Map<string, string>();
/** Each captured page's full height in CSS px, so page-fraction pins land on the picture. */
const heights = new Map<string, number>();
const failed = new Set<string>();
/** The phone (Gateway web entry) has no capturing guest: a board at rest is its inlined page, drawn
 * scaled in a script-only sandbox. Bounded, since each holds the page and its assets. */
const documents = new Map<string, string>();
const MAX_DOCUMENTS = 48;
let queue: PreviewRequest[] = [];
let version = 0;
const listeners = new Set<() => void>();

function notify() {
  version += 1;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function previewKey(path: string, review: PreviewRequest["review"], width: number, height: number): string {
  return `${path}|${review ? `${review.version}:${review.sourceHash}` : "file"}|${width}x${height}`;
}

/** The picture of one board, queued on first use. Null until it has been captured. */
export function useBoardPreview(request: PreviewRequest | null): {
  src: string | null;
  failed: boolean;
  pageHeight: number | null;
  /** Phone only: the board's inlined page, for a scaled, inert frame. */
  html: string | null;
} {
  useSyncExternalStore(subscribe, () => version, () => version);
  useEffect(() => {
    if (!request || pictures.has(request.key) || documents.has(request.key) || failed.has(request.key)) return;
    if (!queue.some((item) => item.key === request.key)) {
      queue.push(request);
      notify();
    }
    return () => {
      // Off-screen boards leave the queue; captured pictures stay.
      queue = queue.filter((item) => item.key !== request.key);
    };
  }, [request?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!request) return { src: null, failed: false, pageHeight: null, html: null };
  return {
    src: pictures.get(request.key) ?? null,
    failed: failed.has(request.key),
    pageHeight: heights.get(request.key) ?? null,
    html: documents.get(request.key) ?? null,
  };
}

/** Record a picture taken elsewhere (the live board's own guest), so returning to Canvas is instant. */
/** T-1574: the page height a phone frame reports for its picture, so pins land on it. */
export function rememberPageHeight(key: string, height: number) {
  if (!(height > 0) || heights.get(key) === height) return;
  heights.set(key, height);
  notify();
}

export function rememberPreview(key: string, src: string) {
  pictures.set(key, src);
  if (pictures.size > MAX_CACHED) pictures.delete(pictures.keys().next().value!);
  notify();
}

export async function captureGuest(element: CaptureWebview | null): Promise<string | null> {
  try {
    const image = await element?.capturePage?.();
    if (!image || image.isEmpty?.()) return null;
    return image.resize({ width: PREVIEW_WIDTH }).toDataURL();
  } catch {
    return null;
  }
}

/** The one hidden guest that renders queued boards. Mount once per design run view. */
export function BoardPreviewRenderer() {
  useSyncExternalStore(subscribe, () => version, () => version);
  const next = queue[0] ?? null;
  const [served, setServed] = useState<{ key: string; url: string; partition: string; token: string } | null>(null);
  const webview = useRef<CaptureWebview | null>(null);

  useEffect(() => {
    const bridge = window.lensElectron;
    if (!next || !bridge?.mockupOpen) return;
    let live = true;
    let token: string | null = null;
    const controller = new AbortController();
    const input = next.review ? { filePath: next.path, review: next.review } : { filePath: next.path };
    const release = () => {
      if (token) void bridge.mockupClose?.(token);
      token = null;
    };
    const drop = () => {
      failed.add(next.key);
      queue = queue.filter((item) => item.key !== next.key);
      notify();
    };
    bridge.mockupOpen(input).then(
      (result) => {
        if (!result) return;
        token = result.token;
        if (!live) {
          void bridge.mockupClose?.(result.token);
          return;
        }
        if (result.partition === "lens-mobile") {
          // No guest can be captured in the phone's browser: keep the inlined page instead.
          mobileDocument(result.url, controller.signal, next.texts ?? []).then(
            (html) => {
              release();
              if (controller.signal.aborted) return;
              if (!html) return drop();
              documents.set(next.key, html);
              if (documents.size > MAX_DOCUMENTS) documents.delete(documents.keys().next().value!);
              queue = queue.filter((item) => item.key !== next.key);
              notify();
            },
            () => {
              release();
              if (!controller.signal.aborted) drop();
            },
          );
          return;
        }
        setServed({ key: next.key, url: result.url, partition: result.partition, token: result.token });
      },
      () => {
        if (live) drop();
      },
    );
    return () => {
      live = false;
      controller.abort();
      setServed(null);
      release();
    };
  }, [next?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const element = webview.current;
    if (!element || !served || !next || served.key !== next.key) return;
    let done = false;
    const finish = async () => {
      if (done) return;
      done = true;
      // Fonts and images settle after load; a short wait keeps pictures stable.
      await new Promise((resolve) => window.setTimeout(resolve, 350));
      if (next.texts?.length) await element.executeJavaScript?.(applyTextsScript(next.texts)).catch(() => null);
      const src = await captureGuest(element);
      const height = await element.executeJavaScript?.("document.documentElement.scrollHeight").catch(() => null);
      if (typeof height === "number" && height > 0) heights.set(next.key, height);
      if (src) rememberPreview(next.key, src);
      else failed.add(next.key);
      queue = queue.filter((item) => item.key !== next.key);
      notify();
    };
    const ready = () => {
      try {
        element.setZoomFactor?.(1);
        void element.insertCSS?.("html{scrollbar-width:none}").catch(() => undefined);
      } catch {
        // Detached; the next load arms it.
      }
    };
    element.addEventListener("dom-ready", ready);
    element.addEventListener("did-finish-load", finish);
    return () => {
      element.removeEventListener("dom-ready", ready);
      element.removeEventListener("did-finish-load", finish);
    };
  }, [served, next]);

  if (!next || !served || served.key !== next.key) return null;
  return (
    <div aria-hidden className="dr-preview-host" style={{ width: next.width, height: next.height }}>
      <webview
        key={served.key}
        allowpopups={false}
        partition={served.partition}
        ref={(element: CaptureWebview | null) => {
          webview.current = element;
        }}
        src={served.url}
        style={{ width: next.width, height: next.height }}
      />
    </div>
  );
}
