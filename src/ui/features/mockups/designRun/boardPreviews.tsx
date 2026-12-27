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
  /** That version's saved text edits: applied to the page before it is pictured. */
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

type CaptureImage = { resize(opts: { width: number }): CaptureImage; toDataURL(): string; toJPEG?(quality: number): Uint8Array; isEmpty?(): boolean };
type CaptureWebview = HTMLElement & {
  executeJavaScript?: (code: string) => Promise<unknown>;
  capturePage?: () => Promise<CaptureImage>;
  insertCSS?: (css: string) => Promise<string>;
  setZoomFactor?: (factor: number) => void;
};

const PREVIEW_WIDTH = 760;
const PREVIEW_QUALITY = 82;
/** A picture shorter than this, as a data URL, is one flat colour and little else. */
const EMPTY_PICTURE = 9000;
const OPENING_MS = 2400;
/** One page that never finishes must not hold up the others. */
const PICTURE_LIMIT_MS = 20_000;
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
export function useBoardPreview(request: PreviewRequest | null, wanted = true): {
  src: string | null;
  failed: boolean;
  pageHeight: number | null;
  /** Phone only: the board's inlined page, for a scaled, inert frame. */
  html: string | null;
} {
  useSyncExternalStore(subscribe, () => version, () => version);
  useEffect(() => {
    if (!request || !wanted || pictures.has(request.key) || documents.has(request.key) || failed.has(request.key)) return;
    if (!queue.some((item) => item.key === request.key)) {
      queue.push(request);
      notify();
    }
    return () => {
      // Off-screen boards leave the queue; captured pictures stay.
      queue = queue.filter((item) => item.key !== request.key);
    };
  }, [request?.key, wanted]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!request) return { src: null, failed: false, pageHeight: null, html: null };
  return {
    src: pictures.get(request.key) ?? null,
    failed: failed.has(request.key),
    pageHeight: heights.get(request.key) ?? null,
    html: documents.get(request.key) ?? null,
  };
}

/** Record a picture taken elsewhere (the live board's own guest), so returning to Canvas is instant. */
/** the page height a phone frame reports for its picture, so pins land on it. */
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

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

export async function captureGuest(element: CaptureWebview | null): Promise<string | null> {
  try {
    const image = await element?.capturePage?.();
    if (!image || image.isEmpty?.()) return null;
    const small = image.resize({ width: PREVIEW_WIDTH });
    // A run can hold dozens of pictures at once; a JPEG is a small part of the same PNG.
    const bytes = small.toJPEG?.(PREVIEW_QUALITY);
    return bytes?.length ? `data:image/jpeg;base64,${base64(bytes)}` : small.toDataURL();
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
    let live = true;
    let done = false;
    const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
    const settle = (src: string | null) => {
      // Gone from view or replaced meanwhile: the version asks again when it is back.
      if (!live) return;
      live = false;
      if (src) rememberPreview(next.key, src);
      else failed.add(next.key);
      queue = queue.filter((item) => item.key !== next.key);
      notify();
    };
    const finish = async () => {
      if (done) return;
      done = true;
      // Fonts and images settle after load; a short wait keeps pictures stable.
      await wait(350);
      if (!live) return;
      if (next.texts?.length) await element.executeJavaScript?.(applyTextsScript(next.texts)).catch(() => null);
      let src = await captureGuest(element);
      // A page that opens with an animation is still empty now: one more picture once it has shown something.
      if (live && src && src.length < EMPTY_PICTURE) {
        await wait(OPENING_MS);
        if (live) src = await captureGuest(element) ?? src;
      }
      if (!live) return;
      const height = await element.executeJavaScript?.("document.documentElement.scrollHeight").catch(() => null);
      if (live && typeof height === "number" && height > 0) heights.set(next.key, height);
      settle(src);
    };
    const giveUp = (event?: Event) => {
      const detail = event as (Event & { isMainFrame?: boolean; errorCode?: number }) | undefined;
      // A missing picture inside the page, or a load the page itself replaced (-3), is not its failure.
      if (detail?.isMainFrame === false || detail?.errorCode === -3) return;
      done = true;
      settle(null);
    };
    const limit = window.setTimeout(() => giveUp(), PICTURE_LIMIT_MS);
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
    element.addEventListener("did-fail-load", giveUp);
    element.addEventListener("render-process-gone", giveUp);
    return () => {
      live = false;
      window.clearTimeout(limit);
      element.removeEventListener("dom-ready", ready);
      element.removeEventListener("did-finish-load", finish);
      element.removeEventListener("did-fail-load", giveUp);
      element.removeEventListener("render-process-gone", giveUp);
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
