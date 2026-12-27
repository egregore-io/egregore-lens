// The real mock-up canvas with a page in it: the phone's sandboxed frame, or the
// desktop guest with the real picker, whose webview is a plain frame here.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/features/mockups/mockups.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { ReviewNote } from "@/ui/features/explorer/review/reviewTypes";
import { MockupCanvas } from "@/ui/features/mockups/MockupCanvas";
import { createMockupPicking } from "../../../../electron/mockupPicker.cjs";

const query = new URLSearchParams(location.search);
const phone = query.get("on") === "phone";
const file = query.get("page") ?? "page.html";
const width = Number(query.get("board")) || 0;
const w = window as unknown as Record<string, unknown>;
const state = { reports: 0, missing: [] as string[], card: 0 };
w.state = state;

const read = window.fetch;
window.fetch = ((input: string, init?: RequestInit) => String(input).startsWith("/lens/mockup-data/")
  ? read("./" + String(input).split("/").pop(), { signal: init?.signal }) : read(input, init)) as typeof fetch;

if (!phone) {
  type Listener = (value: unknown) => void;
  let send: Listener = () => undefined;
  const picking = createMockupPicking({ randomNonce: () => "fixture" });
  const heard: Listener[] = [];
  const frame = () => document.querySelector<HTMLIFrameElement>("webview iframe")!;
  const guest = {
    id: 7, hostWebContents: { getZoomFactor: () => 1 }, on: (name: string, f: Listener) => { if (name === "console-message") heard.push(f); }, once: () => undefined,
    executeJavaScriptInIsolatedWorld: async (_: number, [{ code }]: { code: string }[]) => (frame().contentWindow as unknown as { eval(c: string): unknown }).eval(code),
  };
  w.lensElectron = {
    mockupPick: async (spec: Record<string, unknown>) => picking.set(guest, spec.picking, (report: { type: string }) => {
      if (report.type === "anchors") state.reports += 1;
      send({ webContentsId: 7, ...report });
    }, spec.targets, spec.focusKey, spec.texts, spec.edit, spec.theme),
    onMockupReport: (f: Listener) => { send = f; return () => undefined; },
  };
  new MutationObserver(() => {
    const view = document.querySelector("webview") as (HTMLElement & Record<string, unknown>) | null;
    if (!view || view.firstElementChild) return;
    view.getWebContentsId = () => 7;
    view.insertCSS = async () => "";
    const inside = document.createElement("iframe");
    inside.style.cssText = "border:0;width:100%;height:100%;transform-origin:0 0";
    // A guest's zoom enlarges its page inside the same box.
    view.setZoomFactor = (by: number) => {
      Object.assign(inside.style, { width: `${100 / by}%`, height: `${100 / by}%`, transform: `scale(${by})` });
    };
    inside.src = "./" + file;
    inside.onload = () => {
      const console = (inside.contentWindow as unknown as { console: Console }).console;
      console.debug = (message: string) => heard.forEach((f) => f({ message }));
      view.dispatchEvent(new Event("dom-ready"));
    };
    view.append(inside);
  }).observe(document.documentElement, { childList: true, subtree: true });
}

function Fixture() {
  const [notes, setNotes] = useState<ReviewNote[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [jump, setJump] = useState<{ id: string; serial: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [shown, setShown] = useState(width);
  Object.assign(w, { setNotes, setActive, setJump, setZoom, setShown });
  return (
    <MockupCanvas
      tool="note" zoom={zoom} version={1} canEditText={false} notes={notes} activeNoteId={active} draftAnchor={null}
      onAnchor={() => undefined} onOpenNote={setActive} jumpTo={jump} onPageCount={() => undefined}
      onMissingNotes={(ids) => { state.missing = ids; }}
      pendingEdits={[]} onTextEdit={() => undefined} card={active ? <div id="card"><textarea aria-label="Reply" /></div> : null}
      path="/work/page.html" name="Page" url={`https://lens-mockups.invalid/${"a".repeat(32)}/${file}`}
      partition={phone ? "lens-mobile" : "lens-mockups"} texts={{}} picking={false}
      board={width ? { width: 1360, height: 850, displayWidth: shown } : undefined}
    />
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
