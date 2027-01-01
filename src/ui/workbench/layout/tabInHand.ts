import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { paneSplittingEnabled } from "@/lib/buildFeatures";
import { Landing } from "@/ui/design/motion/landing";
import { COMES_MS, GOES, GOES_MS, canMove } from "@/ui/design/motion/movement";
import { canPlaceTab, canTabLeaveWindow, findLeafById, leafTabIds, type PaneEdge } from "@/ui/workbench/protocol";
import { getActiveViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import { osWindowsAvailable } from "@/stores/workbench/windows/osWindows";
import { popOutTab } from "@/ui/workbench/windows/tabTransfer";
import { drawAlong, edgeMoved } from "./edgeMoves";
import { beginPaneTabDrag, endPaneTabDrag, paneDropZoneAt, TAB_DROP_DWELL_MS } from "./paneTabStripModel";
import "./tabInHand.css";

type Side = "main" | "right";
type Tab = { id: string; element: HTMLElement; left: number; width: number };
type Strip = { region: Side; leafId?: string; head: DOMRect; tabs: Tab[]; after: HTMLElement[]; held: number };
type Place =
  | { kind: "strip"; region: Side; leafId?: string; before: string | null; at: number }
  | { kind: "body"; region: Side; leafId?: string }
  | { kind: "edge"; edge: PaneEdge; leafId: string }
  | { kind: "window" };

const TAB = "[data-drag-tab]";
const PLATE: Record<Side, string> = {
  main: ".lens-tiled-content-row > .lens-tiled-main:not([hidden])",
  right: ".lens-tiled-content-row > .lens-tiled-side:not([hidden], [data-leaves])",
};
const SIDE_TABS = ".lens-header-side-tabs";
const PANE = "[data-pane-leaf]";
/** So far the pointer goes before a press becomes a drag. */
const FAR = 5;
/** A little above and below its strip a tab still belongs to it. */
const NEAR = 16;
/** At the right end of the center, while the side is closed. */
const OPENS_SIDE = 96;
const MAKES_ROOM = 160;

const place = (element: Element) => element.getBoundingClientRect();
/** What moves for a tab: in a hand of chats it is the card that the tab lies on. */
const bodyOf = (tab: HTMLElement) => tab.closest<HTMLElement>("[data-card]") ?? tab;
const putAway = (tab: HTMLElement) => { tab.dataset.tabAway = ""; bodyOf(tab).dataset.tabAway = ""; };
const inside = (box: DOMRect, x: number, y: number, more = 0) => x >= box.left && x <= box.right && y >= box.top - more && y <= box.bottom + more;

/** A tab that is carried by hand. It follows the pointer without React; the others make room by gliding.
 * The layout changes once, when it is put down. */
class TabInHand {
  private hand: HTMLElement;
  private strips: Strip[] = [];
  private target: Place | null = null;
  private veil = new Landing();
  private rests: { over: string; timer: ReturnType<typeof setTimeout>; ready: boolean } | null = null;
  private stopDrawing: (() => void) | null = null;
  private drawing: ReturnType<typeof setTimeout> | null = null;
  private readonly grip: { x: number; y: number };
  private readonly width: number;
  private readonly home: Side;
  private readonly may: Record<Side, boolean>;
  private frame: number;
  /** Where the pointer is now, not where it was when something began to wait. */
  private at: { x: number; y: number };

  constructor(private port: LayoutPort, private id: string, tab: HTMLElement, x: number, y: number) {
    this.at = { x, y };
    const box = place(tab);
    const state = this.state();
    this.home = tab.closest(SIDE_TABS) ? "right" : "main";
    this.may = { main: canPlaceTab(state, id, "main"), right: getActiveViewSlotLocks().right?.mode !== "locked-closed" && canPlaceTab(state, id, "right") };
    this.width = box.width;
    this.grip = { x: x - box.left, y: y - box.top };
    this.hand = document.createElement("div");
    this.hand.className = "lens-tab-in-hand";
    this.hand.setAttribute("aria-hidden", "true");
    const held = (tab.querySelector(".lens-header-pane-tab-label") ?? tab).cloneNode(true) as HTMLElement;
    held.querySelectorAll(".lens-tab-close, button, [role=button]").forEach((control) => control.remove());
    this.hand.append(held);
    Object.assign(this.hand.style, { minWidth: `${box.width}px`, height: `${box.height}px` });
    this.carry(x, y);
    document.body.append(this.hand);
    document.documentElement.dataset.tabInHand = "";
    beginPaneTabDrag();
    // A center with one thing shows its strip now: only then can one see where the tabs stand.
    this.frame = requestAnimationFrame(() => { this.look(); this.move(this.at.x, this.at.y); });
  }

  private state = () => this.port.getState?.() ?? this.port.state;

  private look() {
    const panes = [...document.querySelectorAll<HTMLElement>(PANE)].map((pane) => ({
      region: "main" as const, leafId: pane.dataset.paneLeaf, strip: pane.querySelector<HTMLElement>("[data-pane-tabs]"), plate: pane as Element | null,
    }));
    const side = { region: "right" as const, leafId: undefined, strip: document.querySelector<HTMLElement>(SIDE_TABS), plate: document.querySelector(PLATE.right) };
    this.strips = [...panes, side].flatMap(({ region, leafId, strip, plate }): Strip[] => {
      if (!strip || !plate || !place(strip).height) return [];
      const [own, whole] = [place(strip), place(plate)];
      const found = [...strip.querySelectorAll<HTMLElement>(TAB)];
      const boxes = found.map(place);
      const tabs = found.map((element, index): Tab => {
        const { left, width } = boxes[index];
        // Cards that overlap count only as far as the next one.
        const next = boxes[index + 1]?.left ?? Infinity;
        return { id: element.dataset.dragTab!, element: bodyOf(element), left, width: next > left ? Math.min(width, next - left) : width };
      });
      const held = tabs.findIndex((tab) => tab.id === this.id);
      if (held >= 0) putAway(found[held]);
      const plus = strip.closest(".lens-header-side-tab-area")?.querySelector<HTMLElement>(".lens-header-add-pane");
      return [{ region, leafId, tabs, held, after: plus ? [plus] : [], head: new DOMRect(whole.left, own.top, whole.width, own.height) }];
    });
  }

  private carry(x: number, y: number) {
    this.hand.style.transform = `translate3d(${x - this.grip.x}px, ${y - this.grip.y}px, 0)`;
  }

  move(x: number, y: number) {
    this.at = { x, y };
    this.carry(x, y);
    const next = this.placeAt(x, y);
    if (JSON.stringify(next) === JSON.stringify(this.target)) return;
    this.target = next;
    this.makeRoom();
    this.showVeil();
  }

  private placeAt(x: number, y: number): Place | null {
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) {
      this.letGoOfBody();
      return osWindowsAvailable() && canTabLeaveWindow(this.state(), this.id) ? { kind: "window" } : null;
    }
    const strip = this.strips.find(({ region, head }) => this.may[region] && inside(head, x, y, NEAR));
    if (strip) {
      this.letGoOfBody();
      const middle = x - this.grip.x + this.width / 2;
      const others = strip.tabs.filter((tab) => tab.id !== this.id);
      let left = strip.tabs[0]?.left ?? 0;
      let at = 0;
      for (; at < others.length && middle > left + others[at].width / 2; at += 1) left += others[at].width;
      return { kind: "strip", region: strip.region, leafId: strip.leafId, before: others[at]?.id ?? null, at };
    }
    const main = document.querySelector(PLATE.main);
    const side = document.querySelector(PLATE.right);
    const pane = [...document.querySelectorAll<HTMLElement>(PANE)].find((one) => inside(place(one), x, y));
    if (!side && main && this.may.right && inside(place(main), x, y) && x > place(main).right - OPENS_SIDE) return { kind: "body", region: "right" };
    if (pane && paneSplittingEnabled && this.may.main) {
      const edge = paneDropZoneAt(place(pane), x, y);
      if (edge !== "center") return { kind: "edge", edge, leafId: pane.dataset.paneLeaf! };
    }
    const body: Place | null = side && inside(place(side), x, y) ? { kind: "body", region: "right" }
      : pane ? { kind: "body", region: "main", leafId: pane.dataset.paneLeaf } : null;
    // Its own pane has it already; another one takes it when the pointer rests there.
    if (!body || body.kind !== "body" || !this.may[body.region] || this.holds(body)) {
      this.letGoOfBody();
      return null;
    }
    const over = body.leafId ?? body.region;
    if (this.rests?.over !== over) {
      this.letGoOfBody();
      const rests = { over, ready: false, timer: setTimeout(() => { rests.ready = true; this.move(this.at.x, this.at.y); }, TAB_DROP_DWELL_MS) };
      this.rests = rests;
    }
    return this.rests?.ready ? body : null;
  }

  private holds(body: { region: Side; leafId?: string }): boolean {
    if (body.region === "right" || this.home === "right") return body.region === this.home;
    const leaf = findLeafById(this.state().regions.main.tree, body.leafId ?? "");
    return Boolean(leaf && leafTabIds(leaf).includes(this.id));
  }

  private letGoOfBody() {
    if (this.rests) clearTimeout(this.rests.timer);
    this.rests = null;
  }

  /** The gap is where the tab would go; where it was, the others close up. */
  private makeRoom() {
    for (const { region, leafId, tabs, held, after } of this.strips) {
      const others = tabs.filter((tab) => tab.id !== this.id);
      const at = this.target?.kind === "strip" && this.target.region === region && this.target.leafId === leafId ? this.target.at : -1;
      let left = tabs[0]?.left ?? 0;
      others.forEach((tab, index) => {
        if (index === at) left += this.width;
        tab.element.style.translate = `${left - tab.left}px 0`;
        left += tab.width;
      });
      const grows = (at >= 0 ? this.width : 0) - (held >= 0 ? this.width : 0);
      for (const element of after) element.style.translate = `${grows}px 0`;
    }
    this.draw();
  }

  /** The outline of the open tab goes along while the tabs glide. */
  private draw() {
    if (this.drawing) clearTimeout(this.drawing);
    this.stopDrawing ??= drawAlong();
    this.drawing = setTimeout(() => { this.stopDrawing?.(); this.stopDrawing = null; }, MAKES_ROOM + 40);
  }

  private showVeil() {
    const { target } = this;
    if (!target || (target.kind !== "body" && target.kind !== "edge")) {
      this.veil.show(null);
      return;
    }
    const plate = target.leafId ? [...document.querySelectorAll<HTMLElement>(PANE)].find((one) => one.dataset.paneLeaf === target.leafId)
      : document.querySelector(PLATE.right) ?? document.querySelector(PLATE.main);
    if (!plate) return;
    const box = place(plate);
    const opens = target.kind === "body" && target.region === "right" && !document.querySelector(PLATE.right);
    const half = target.kind === "edge" ? target.edge : null;
    const [w, h] = [half === "left" || half === "right" ? box.width / 2 : opens ? box.width * 0.3 : box.width, half === "top" || half === "bottom" ? box.height / 2 : box.height];
    this.veil.show({ left: opens || half === "right" ? box.right - w : box.left, top: half === "bottom" ? box.bottom - h : box.top, width: w, height: h });
  }

  /** Everything the drag put on the page, except the tab in the hand. */
  private tidy() {
    cancelAnimationFrame(this.frame);
    this.letGoOfBody();
    this.veil.remove();
    if (this.drawing) clearTimeout(this.drawing);
    this.stopDrawing?.();
    this.stopDrawing = null;
    delete document.documentElement.dataset.tabInHand;
    for (const { tabs, after } of this.strips) {
      for (const element of [...tabs.map((tab) => tab.element), ...after]) element.style.translate = "";
    }
    document.querySelectorAll<HTMLElement>("[data-tab-away]").forEach((element) => { delete element.dataset.tabAway; });
    endPaneTabDrag();
  }

  drop(event: { clientX: number; clientY: number; screenX: number; screenY: number }) {
    // Let go before the first picture: the strips are not known yet.
    if (!this.strips.length) this.look();
    this.move(event.clientX, event.clientY);
    const { target, port, id } = this;
    this.tidy();
    if (target?.kind === "window") {
      this.hand.remove();
      void popOutTab(port, id, { width: 980, height: 720, x: Math.round(event.screenX - 120), y: Math.round(event.screenY - 20) });
      return;
    }
    if (target?.kind === "edge") port.moveTab?.(id, { kind: "split", leafId: target.leafId, edge: target.edge });
    else if (target) {
      const { region } = target;
      port.placeTab?.(id, { region, leafId: target.leafId, before: target.kind === "strip" ? target.before : null });
    }
    this.land();
  }

  cancel() {
    this.tidy();
    this.land();
  }

  /** It glides the last way into its place, wherever that is now. */
  private land() {
    queueMicrotask(() => {
      // The others stand in their places again, also when nothing else has changed: the outline of the open one goes with it.
      edgeMoved("draw");
      const tab = [...document.querySelectorAll<HTMLElement>(TAB)].find((element) => element.dataset.dragTab === this.id && element.getClientRects().length);
      if (!tab || !canMove(this.hand)) { this.hand.remove(); return; }
      const [from, to] = [place(this.hand), place(tab)];
      const far = Math.hypot(to.left - from.left, to.top - from.top);
      putAway(tab);
      this.hand.animate([{ transform: `translate3d(${from.left}px, ${from.top}px, 0)` }, { transform: `translate3d(${to.left}px, ${to.top}px, 0)` }],
        { duration: Math.min(COMES_MS, Math.max(60, Math.min(GOES_MS, far))), easing: GOES, fill: "forwards" })
        .onfinish = () => { delete tab.dataset.tabAway; delete bodyOf(tab).dataset.tabAway; this.hand.remove(); };
    });
  }
}

/** Every tab with `data-drag-tab` can be taken by hand. */
export function watchTabs(port: () => LayoutPort): () => void {
  let pressed: { id: string; tab: HTMLElement; x: number; y: number; pointer: number } | null = null;
  let hand: TabInHand | null = null;
  const swallow = (event: Event) => { event.preventDefault(); event.stopPropagation(); };
  const forget = () => {
    pressed = null;
    hand = null;
  };
  const down = (event: PointerEvent) => {
    if (event.button !== 0 || !event.isPrimary || !(event.target instanceof Element)) return;
    if (document.documentElement.hasAttribute("data-lens-phone")) return;
    const tab = event.target.closest<HTMLElement>(TAB);
    if (!tab || event.target.closest(".lens-tab-close")) return;
    pressed = { id: tab.dataset.dragTab!, tab, x: event.clientX, y: event.clientY, pointer: event.pointerId };
  };
  const move = (event: PointerEvent) => {
    if (!pressed || event.pointerId !== pressed.pointer) return;
    if (!hand) {
      if (Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) < FAR) return;
      if (!pressed.tab.isConnected) { forget(); return; }
      try { document.documentElement.setPointerCapture(event.pointerId); } catch { /* it is gone already */ }
      window.getSelection()?.removeAllRanges();
      hand = new TabInHand(port(), pressed.id, pressed.tab, pressed.x, pressed.y);
    }
    hand.move(event.clientX, event.clientY);
  };
  const up = (event: PointerEvent) => {
    if (!pressed || event.pointerId !== pressed.pointer) return;
    if (hand) {
      // The press was a drag: it does not also choose what lies under it.
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
      hand.drop(event);
    }
    forget();
  };
  const cancel = () => { hand?.cancel(); forget(); };
  const key = (event: KeyboardEvent) => {
    if (!hand || event.key !== "Escape") return;
    swallow(event);
    cancel();
  };
  const listeners: [string, EventListener, boolean?][] = [
    ["pointerdown", down as EventListener, true], ["pointermove", move as EventListener], ["pointerup", up as EventListener],
    ["pointercancel", cancel], ["blur", cancel], ["keydown", key as EventListener, true],
  ];
  for (const [name, run, capture] of listeners) window.addEventListener(name, run, capture);
  return () => {
    cancel();
    for (const [name, run, capture] of listeners) window.removeEventListener(name, run, capture);
  };
}
