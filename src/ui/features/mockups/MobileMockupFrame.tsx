import { useEffect, useRef, useState } from "react";
import type { ReviewAnchor } from "@/ui/features/explorer/review/reviewTypes";
import picker from "./mobilePicker.js?raw";
import engine from "../../../../electron/mockupEditEngine.cjs?raw";
import marks from "../../../../electron/mockupMarks.cjs?raw";
import choiceKeys from "../../../../electron/mockupChoiceKeys.cjs?raw";
import { sanitizeInspect, type ElementInfo } from "./elementEdit/elementEditModel";

/** what Lens tells a board's page while Edit is on (the desktop guest gets the same). */
export type MockupEditSpec = {
  on: true;
  ops: unknown[];
  select: { serial: number; selector?: string; key?: string } | null;
  marks: { n: number; selector: string }[];
  hot: string | null;
};

const types: Record<string, string> = {
  css: "text/css", js: "text/javascript", mjs: "text/javascript",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", svg: "image/svg+xml",
  gif: "image/gif", avif: "image/avif", webp: "image/webp",
  ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2",
};

// Resolve in the authenticated parent, not in the opaque guest. Only the
// parent knows the document capability; never expose it in a base URL.
export async function mobileDocument(entry: string, signal: AbortSignal, texts: readonly { key: string; text: string }[] = []) {
  const url = new URL(entry);
  const root = url.pathname.split("/")[1];
  if (url.origin !== "https://lens-mockups.invalid" || !/^[a-f0-9]{32}$/.test(root)) throw Error("Invalid document");
  const read = async (path: string) => {
    const response = await fetch("/lens/mockup-data" + path, { signal, redirect: "error", cache: "no-store" });
    if (!response.ok) throw Error("Mock-up unavailable");
    return response;
  };
  const cache = new Map<string, string>();
  let remaining = 96 * 1024 * 1024;
  function charge(value: string) {
    remaining -= value.length;
    if (remaining < 0) throw Error("Mock-up exceeds the mobile display limit");
    return value;
  }
  async function asset(raw: string, base: URL, depth = 0): Promise<string> {
    if (/^data:(image|font)\//i.test(raw) || raw.startsWith("#")) return raw;
    if (depth > 8 || !raw) return "";
    try {
      const file = new URL(raw, base);
      const path = file.pathname;
      const ext = path.split(".").pop()!.toLowerCase();
      if (file.origin !== url.origin || !path.startsWith("/" + root + "/") || !Object.hasOwn(types, ext)) return "";
      if (cache.has(path)) return charge(cache.get(path)!);
      if (cache.size >= 256) return "";
      cache.set(path, "");
      const response = await read(path);
      const bytes = ext === "css" ? await css(await response.text(), file, depth + 1) : await response.arrayBuffer();
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = reject;
        reader.readAsDataURL(new Blob([bytes], { type: types[ext] }));
      });
      cache.set(path, data);
      return charge(data);
    } catch (error) {
      if (signal.aborted || remaining < 0) throw error;
      return "";
    }
  }
  async function css(text: string, base: URL, depth: number) {
    const refs = /(@import\s+["']|url\(\s*["']?)([^"')]+)(["']?\s*\)|["'])/gi;
    let out = "", last = 0;
    for (const match of text.matchAll(refs)) {
      const source = await asset(match[2].trim(), base, depth);
      out += text.slice(last, match.index) + match[1] + source + match[3];
      last = match.index! + match[0].length;
    }
    return out + text.slice(last);
  }
  // An inert document with no browsing context preserves body attributes.
  const doc = document.implementation.createHTMLDocument("");
  doc.documentElement.innerHTML = await (await read(url.pathname)).text();
  doc.querySelectorAll("base,meta[http-equiv],iframe,object,embed,link:not([rel=stylesheet])").forEach(el => el.remove());
  for (const el of doc.querySelectorAll("script[src],img[src],link[href],source[src]")) {
    const attr = el.localName === "link" ? "href" : "src";
    const data = await asset(el.getAttribute(attr)!, url);
    if (data) el.setAttribute(attr, data);
    else el.removeAttribute(attr);
  }
  for (const el of doc.querySelectorAll("style")) el.textContent = await css(el.textContent ?? "", url, 0);
  for (const el of doc.querySelectorAll("[style]")) el.setAttribute("style", await css(el.getAttribute("style")!, url, 0));
  doc.querySelectorAll("a,area").forEach(el => el.removeAttribute("href"));
  // C47 R (as the desktop picker does): a run board shows its review version's saved text edits.
  // Leaf elements only, addressed by the same element: path from <body>; markup is never rewritten.
  for (const { key, text } of texts) {
    if (!validKey(key)) continue;
    let node: Node | undefined = doc.body;
    for (const index of key.slice("element:".length).split(".")) {
      node = node?.childNodes[Number(index)];
      if (!node) break;
    }
    const el = node?.nodeType === Node.ELEMENT_NODE ? node as Element : null;
    if (el && !el.firstElementChild && el.textContent !== text) el.textContent = text;
  }
  const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; img-src data:; font-src data:; style-src 'unsafe-inline' data:; script-src 'unsafe-inline' data:; worker-src 'none'";
  doc.head.insertAdjacentHTML("afterbegin", `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">`);
  const script = doc.createElement("script");
  // the edit engine (it only previews changes; Lens writes files) and the measure of the marks, then the picker:
  // all in one function, so the page itself sees none of them.
  const parts = [engine, marks, choiceKeys].map(part => part.replace(/\bif \(typeof module !== "undefined"[^\n]*\n?/, ""));
  script.textContent = `(() => {\n${[...parts, picker].join("\n")}\n})();`;
  doc.head.querySelector("meta[http-equiv]")!.after(script);
  return "<!doctype html>" + doc.documentElement.outerHTML;
}

type FrameProps = {
  url: string;
  /** Pick the element at this point of the page (fractions of the frame) once, when connected. */
  pickAt?: { x: number; y: number; serial: number } | null;
  onPickAtDone?: () => void;
  /** A run board's saved text edits, applied to the page before it is shown (C47 R). */
  texts?: readonly { key: string; text: string }[];
  name: string;
  /** Note or Edit text is on: a tap picks. Off (Look), only a press-and-hold picks. */
  picking?: boolean;
  onPick?: (anchor: ReviewAnchor) => void;
  onViewport?: (viewport: { top: number; height: number }) => void;
  targets?: { key: string; quote?: string }[];
  focusKey?: string;
  focusSerial?: number;
  /** `hidden`: in the page but out of sight. Neither a rect nor hidden: not found. */
  onAnchors?: (anchors: { key: string; rect: number[] | null; hidden?: true }[]) => void;
  /** Edit is on: a tap selects, and the page previews the change set. */
  edit?: MockupEditSpec | null;
  onInspect?: (info: ElementInfo | null, failed: string[]) => void;
};

const validKey = (key: unknown): key is string => typeof key === "string" && key.length <= 1420 &&
  /^element:\d{1,6}(\.\d{1,6}){0,200}$/.test(key);

export function MobileMockupFrame(props: FrameProps) {
  const { url, name } = props;
  const frame = useRef<HTMLIFrameElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const [html, setHtml] = useState<string>();
  const sync = useRef<(() => void) | null>(null);
  const pickNow = useRef<(() => void) | null>(null);
  const sendMode = useRef<(() => void) | null>(null);
  const sendEdit = useRef<(() => void) | null>(null);
  useEffect(() => {
    let port: MessagePort | undefined;
    let picked: number | undefined;
    let revision = 0;
    let targets: NonNullable<FrameProps["targets"]> = [];
    let measured = new Set<string>();
    let focused = -1;
    let serial: number | undefined;
    let mode: boolean | undefined;
    const orient = () => {
      const { focusKey, focusSerial } = latest.current;
      const index = focusKey && measured.has(focusKey) ? targets.findIndex(t => t.key === focusKey) : -1;
      if (index === focused && (index < 0 || serial === focusSerial)) return;
      focused = index;
      serial = focusSerial;
      port?.postMessage({ type: "focus", revision, index });
    };
    sync.current = () => {
      if (!port) return;
      const next = (latest.current.targets ?? []).slice(0, 512).filter(t => validKey(t.key));
      if (next.length === targets.length && next.every((t, i) =>
        t.key === targets[i].key && t.quote === targets[i].quote)) return orient();
      targets = next;
      measured.clear();
      focused = -1;
      port.postMessage({ type: "targets", revision: ++revision, keys: targets.map(t => t.key) });
    };
    sendMode.current = () => {
      const picking = latest.current.picking;
      if (!port || picking === undefined || picking === mode) return;
      mode = picking;
      port.postMessage({ type: "mode", picking });
    };
    let editSent = "";
    sendEdit.current = () => {
      const spec = latest.current.edit;
      const text = spec ? JSON.stringify(spec) : "";
      if (!port || text === editSent) return;
      // Leaving Edit tells the page once; it then shows the reviewed file as it is.
      if (!spec && !editSent) return;
      editSent = text;
      port.postMessage(spec ? { type: "edit", ...spec } : { type: "edit", on: false });
    };
    pickNow.current = () => {
      const at = latest.current.pickAt;
      if (!port || !at || picked === at.serial) return;
      picked = at.serial;
      port.postMessage({ type: "pick-at", x: at.x, y: at.y });
      latest.current.onPickAtDone?.();
    };
    const connect = (event: MessageEvent) => {
      if (port || !frame.current || event.source !== frame.current.contentWindow ||
          event.origin !== "null" || event.data !== "lens-mockup-picker" || event.ports.length !== 1) return;
      port = event.ports[0]!;
      sendMode.current?.();
      sync.current?.();
      sendEdit.current?.();
      pickNow.current?.();
      // What was chosen before, and every new choice, is saved beside the mock-up by the computer.
      const token = new URL(url).pathname.split("/")[1]!;
      const show = (chosen: Record<string, string>) => port?.postMessage({ type: "choices", chosen });
      const bridge = window.lensElectron;
      const read = () => bridge?.mockupChoices?.({ token }).then(show, () => undefined);
      void read();
      port.onmessage = ({ data }) => {
        if (!frame.current || !data) return;
        if (data.type === "choice") {
          const { question, choice, chosen } = data;
          if (latest.current.edit || typeof question !== "string" || typeof choice !== "string" || typeof chosen !== "boolean") return;
          // Not saved: the page shows again what is.
          bridge?.mockupChoices?.({ token, change: { question, choice, chosen } }).then(show, read);
          return;
        }
        if (data.type === "inspect") {
          const info = data.info === null ? null : sanitizeInspect(data.info);
          if (info === undefined || !latest.current.edit) return;
          const failed = Array.isArray(data.failed) ? data.failed.filter((id: unknown): id is string => typeof id === "string" && id.length <= 64).slice(0, 400) : [];
          latest.current.onInspect?.(info, failed);
          return;
        }
        const { type, top, height, key, quote, x, y, width } = data;
        if (type === "viewport" && Number.isFinite(top) && Number.isFinite(height) &&
            top >= 0 && top <= height && height >= 1 && height <= 1_000_000) {
          latest.current.onViewport?.({ top, height });
        }
        if (type === "anchors" && data.revision === revision && Array.isArray(data.anchors) &&
            data.anchors.length === targets.length && targets.length) {
          const anchors = targets.map(({ key, quote }, i) => {
            const entry = data.anchors[i];
            if (entry === null) return { key, rect: null };
            if (typeof entry?.quote !== "string" || entry.quote.length > 280) return null;
            const same = !quote || quote === entry.quote;
            if (entry.hidden === true) return { key, rect: null, ...(same ? { hidden: true as const } : {}) };
            if (!Array.isArray(entry.rect) || entry.rect.length !== 4) return null;
            const rect: number[] = Array.from(entry.rect);
            if (!rect.every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return null;
            return { key, rect: same ? rect : null };
          });
          if (!anchors.every(a => a !== null)) return;
          measured = new Set(anchors.filter(a => a.rect || "hidden" in a).map(a => a.key));
          orient();
          latest.current.onAnchors?.(anchors);
          return;
        }
        if (type !== "pick" || !validKey(key) ||
            typeof quote !== "string" || quote.length > 280 ||
            ![x, y, width, height].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return;
        latest.current.onPick?.({ page: 1, key, quote, x, y, width, height });
      };
    };
    window.addEventListener("message", connect);
    return () => {
      window.removeEventListener("message", connect);
      sync.current = null;
      sendMode.current = null;
      sendEdit.current = null;
      pickNow.current = null;
      if (port) port.onmessage = null;
      port?.close();
    };
  }, [url]);
  useEffect(() => { sync.current?.(); }, [props.targets, props.focusKey, props.focusSerial]);
  useEffect(() => { pickNow.current?.(); }, [props.pickAt?.serial]);
  useEffect(() => { sendMode.current?.(); }, [props.picking]);
  const editSpec = props.edit ? JSON.stringify(props.edit) : "";
  useEffect(() => { sendEdit.current?.(); }, [editSpec]);
  const textsSpec = JSON.stringify(props.texts ?? []);
  useEffect(() => {
    const controller = new AbortController();
    mobileDocument(url, controller.signal, JSON.parse(textsSpec)).then(
      result => { if (!controller.signal.aborted) setHtml(result); },
      () => { if (!controller.signal.aborted) setHtml(""); },
    );
    return () => controller.abort();
  }, [url, textsSpec]);
  if (!html) return <p role="status">{html === "" ? "Could not load mock-up." : "Loading mock-up…"}</p>;
  return <iframe ref={frame} title={name} sandbox="allow-scripts" referrerPolicy="no-referrer" className="mockups-webview"
    style={{ border: 0, width: "100%", height: "100%" }} srcDoc={html} />;
}
