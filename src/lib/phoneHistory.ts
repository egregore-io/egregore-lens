/// <reference lib="es2021.weakref" />
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

type Page = { key: string; restore(key: string): void };
type Overlay = { open: boolean; key: string; restore(): boolean };
type Controls = {
  active: boolean; canGoBack: boolean; canGoForward: boolean;
  back(): void; forward(): void;
};
const inactive: Controls = {
  active: false, canGoBack: false, canGoForward: false, back() {}, forward() {},
};
let controls = inactive;
const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
function publish(value: Controls) {
  controls = value;
  for (const fn of listeners) fn();
}
export function usePhoneHistory() {
  return useSyncExternalStore(subscribe, () => controls, () => inactive);
}

const pages = new Map<string, Page>();
const overlays = new Map<number, Overlay>();
const previews = new Set<() => void>();
let refreshButtons: (() => void) | undefined;
let nextId = 0;
let changed: (() => void) | undefined;

/** Owners register the current presentation only, never a send/open command.
 * A null key unregisters the owner; "" is a valid page (e.g. All files). */
export function usePhonePage(slot: string, identity: string | null, restore: Page["restore"]) {
  const current = useRef(restore);
  useLayoutEffect(() => { current.current = restore; });
  useLayoutEffect(() => {
    if (identity == null || !changed) return;
    const page: Page = { key: identity, restore: key => current.current(key) };
    pages.set(slot, page);
    changed();
    return () => {
      if (pages.get(slot) === page) pages.delete(slot);
      changed?.();
    };
  }, [slot, identity]);
}

// A peek is dismissible, but has no restoration callback or history identity.
export function usePhonePreview(open: boolean, close: () => void) {
  const current = useRef(close);
  useLayoutEffect(() => { current.current = close; });
  useLayoutEffect(() => {
    if (!open || !refreshButtons) return;
    const dismiss = () => current.current();
    previews.add(dismiss);
    refreshButtons();
    return () => { if (previews.delete(dismiss)) refreshButtons?.(); };
  }, [open]);
}

function closePreview() {
  if (!previews.size) return false;
  // A peek above a rail closes first, without also dismissing the rail.
  Array.from(previews).at(-1)!();
  return true;
}

export function usePhoneOverlay(open: boolean, restore: Overlay["restore"], id?: string) {
  const current = useRef(restore);
  const owner = useRef(0);
  useLayoutEffect(() => { current.current = restore; });
  useLayoutEffect(() => {
    if (!changed || (!open && !id && !owner.current)) return;
    const token = owner.current ||= ++nextId;
    overlays.set(token, { open, key: id ?? "#"+token, restore: () => current.current() });
    if (open) changed();
    return () => {
      overlays.delete(token);
      if (open) changed?.();
    };
  }, [open, id]);
}

type Layer = { token: number; key: string };
type ScrollEntry = {
  left: number;
  top: number;
  kind: "id" | "testid" | "class";
  value: string;
  ref: WeakRef<HTMLElement>;
};
type Visit = {
  pages: Map<string, string>;
  layers: Layer[];
  scroll: Map<string, ScrollEntry>;
};
function snapshot(): Visit {
  const layers: Layer[] = [];
  for (const [token, layer] of overlays) {
    if (layer.open) layers.push({ token, key: layer.key });
  }
  return {
    pages: new Map(Array.from(pages, ([name, owner]) => [name, owner.key])),
    layers, scroll: new Map(),
  };
}
function same(a: Visit | undefined, b: Visit) {
  return a && a.pages.size === b.pages.size
    && Array.from(a.pages).every(([name, key]) => b.pages.get(name) === key)
    && a.layers.length === b.layers.length
    && a.layers.every(({ key }, i) => b.layers[i].key === key);
}

// A lazy page registers its initial sub-tab after the surface is visible.
// Mount/unmount is not navigation; only a change between two known keys is.
function registrationOnly(a: Visit, b: Visit) {
  return a.layers.length === b.layers.length &&
    a.layers.every(({ key }, i) => b.layers[i].key === key) &&
    a.pages.get("surface") === b.pages.get("surface") &&
    Array.from(a.pages).every(([k, v]) => !b.pages.has(k) || b.pages.get(k) === v);
}

const selector = 'dialog[open],[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]';
function dismiss() {
  const top = Array.from(document.querySelectorAll<HTMLElement>(selector))
    .reverse().find(el => !el.closest('[hidden],[inert],[aria-hidden="true"],[data-state="closed"]'));
  if (!top) return;
  if (top instanceof HTMLDialogElement) {
    if (top.dispatchEvent(new Event("cancel", { cancelable: true }))) top.close();
  } else {
    const focus = document.activeElement;
    const target = focus && top.contains(focus) ? focus : top;
    target.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", code: "Escape", bubbles: true, cancelable: true,
    }));
  }
}

// Native dialogs and third-party menus that do not use PhoneSheet. Never
// replay arbitrary clicks; only a still-mounted menu trigger may reopen it.
function watchMenus(opened: () => void) {
  const seen = new Map<HTMLElement, number>();
  const ids = new WeakMap<HTMLElement, number>();
  const update = () => {
    for (const [el, token] of seen) {
      if (el.isConnected && el.matches(selector) && !el.matches('[hidden],[data-state="closed"]')) continue;
      seen.delete(el);
      const layer = overlays.get(token);
      if (layer && (el instanceof HTMLDialogElement || layer.key.startsWith("trigger:"))) layer.open = false;
      else overlays.delete(token);
      changed?.();
    }
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      if (seen.has(el) || el.closest('[data-phone-history-overlay],[hidden],[data-state="closed"]')
        || !el.getClientRects().length) continue;
      const trigger = el.id && Array.from(document.querySelectorAll<HTMLElement>('[aria-controls][aria-haspopup]'))
        .find(btn => btn.getAttribute("aria-controls") === el.id);
      const anchor = trigger || el;
      const token = ids.get(anchor) ?? ++nextId;
      ids.set(anchor, token);
      const ref = new WeakRef(anchor);
      seen.set(el, token);
      overlays.set(token, {
        open: true, key: (trigger ? "trigger:" : "menu:") + token,
        restore: () => {
          const node = ref.deref();
          if (!node?.isConnected) return false;
          if (node instanceof HTMLDialogElement) node.showModal();
          else if (node.hasAttribute("aria-haspopup") && node.getAttribute("aria-expanded") === "false") node.click();
          else return false;
          return true;
        },
      });
      opened();
    }
  };
  const observer = new MutationObserver(records => {
    if (records.some(rec => {
      if (rec.target instanceof Element && rec.target.closest(".term-grid")) return false;
      return rec.type === "attributes"
        ? rec.target instanceof HTMLElement && (seen.has(rec.target) || rec.target.matches(selector))
        : [...rec.addedNodes, ...rec.removedNodes].some(node =>
          node instanceof HTMLElement && (node.matches(selector) || node.querySelector(selector)));
    })) update();
  });
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open", "data-state", "hidden"] });
  return () => observer.disconnect();
}

function scrollDescriptor(el: HTMLElement): { key: string; kind: "id" | "testid" | "class"; value: string } | null {
  if (el.id) return { key: el.id, kind: "id", value: el.id };
  if (el.dataset.testid) return { key: el.dataset.testid, kind: "testid", value: el.dataset.testid };
  const cls = el.classList[0];
  if (cls) return { key: cls, kind: "class", value: cls };
  return null;
}
function findScrollTargets(entry: ScrollEntry): HTMLElement[] {
  const direct = entry.ref.deref();
  if (direct?.isConnected) return [direct];
  if (entry.kind === "id") {
    const byId = document.getElementById(entry.value);
    return byId ? [byId] : [];
  }
  if (entry.kind === "testid") {
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(entry.value)
      : entry.value.replace(/["\\]/g, "\\$&");
    return Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${escaped}"]`));
  }
  return Array.from(document.getElementsByClassName(entry.value)).filter(
    (node): node is HTMLElement => node instanceof HTMLElement && node.classList[0] === entry.value,
  );
}
function restoreScroll(visit: Visit) {
  if (!visit.scroll.size) return;
  // Batch all DOM lookups and visibility reads before writing scroll positions
  // so restoring multiple scrollers never triggers interleaved read/write layout thrash.
  const writes: Array<[HTMLElement, number, number]> = [];
  for (const entry of visit.scroll.values()) {
    for (const el of findScrollTargets(entry)) {
      if (el.getClientRects().length) {
        writes.push([el, entry.left, entry.top]);
      }
    }
  }
  for (const [el, left, top] of writes) {
    el.scrollLeft = left;
    el.scrollTop = top;
  }
}

/** One in-document trail shared by the browser, Lens controls and Android.
 * The trail writes only a run/index marker (asset reload can add a build hash). Nothing is restored from a
 * previous login or load; surface IDs, file paths and callbacks stay local. */
export function installPhoneHistory() {
  const run = crypto.randomUUID();
  const visits = new Map<number, Visit>();
  let first = 0, index = -1, last = -1;
  let frame = 0, restoring = false, stepping = false;
  const previous = history.scrollRestoration;
  const mark = (at: number) => ({ phone: run, at });
  const update = () => publish({
    active: true, canGoBack: previews.size > 0 || index > first, canGoForward: index < last,
    back: () => { if (!closePreview()) go(-1); },
    forward: () => { closePreview(); go(1); },
  });
  refreshButtons = update;
  function go(direction: number) {
    if (stepping || !visits.has(index + direction)) return;
    stepping = true;
    history.go(direction);
  }
  function record() {
    frame = 0;
    if (restoring || stepping || !pages.has("surface")) return;
    const next = snapshot();
    const current = visits.get(index);
    const surface = next.pages.get("surface");
    const files = `files:${surface}`;
    const file = next.pages.get(files);
    // The full Files pane has two levels: tree, then the selected file.
    // Its owner registers "" for the tree and unregisters in the chat drawer.
    if (current && current.pages.get("surface") === surface && !current.layers.length && !next.layers.length) {
      const previous = current.pages.get(files);
      if (file && previous && file !== previous) {
        // Switching tabs changes Forward's destination without adding a Back step.
        visits.set(index, next);
        return;
      }
      // A lazy pane can first register after the surface already has a marker.
      if (file && previous === undefined) current.pages.set(files, "");
    }
    if (current && registrationOnly(current, next)) {
      current.pages = next.pages;
      current.layers = next.layers;
      return;
    }
    if (current && current.layers.length > next.layers.length
        && same(visits.get(index - 1), next)) {
      go(-1);
      return;
    }
    if (index === -1) {
      history.scrollRestoration = "manual";
      history.replaceState(mark(-1), "");
    }
    // Opening a sheet does not scroll the underlying view. Preserve its
    // position even when the next navigation unmounts the entire page.
    if (current && next.layers.length > current.layers.length &&
        same(current, { ...next, layers: current.layers })) {
      next.scroll = new Map(current.scroll);
    }
    if (file && !next.layers.length && current?.pages.get("surface") !== surface) {
      // Direct entry with an existing selection needs a tree visit underneath.
      pushVisit({ ...next, pages: new Map(next.pages).set(files, ""), scroll: new Map() });
    }
    pushVisit(next);
  }
  function pushVisit(next: Visit) {
    while (last > index) visits.delete(last--);
    visits.set(++index, next);
    last = index;
    if (visits.size > 100) visits.delete(first++);
    for (const [token, layer] of overlays) {
      if (!layer.open && /^(menu|trigger):\d+$/.test(layer.key)
        && !Array.from(visits.values()).some(v => v.layers.some(item => item.token === token))) {
        overlays.delete(token);
      }
    }
    history.pushState(mark(index), "");
    update();
  }
  changed = () => {
    if (!restoring && !stepping && !frame) frame = requestAnimationFrame(record);
  };

  function pop(event: PopStateEvent) {
    if (event.state?.phone !== run) return;
    // Our own step (a closed sheet going back over itself) never dismisses a preview under it:
    // only the reader's Back does. Closing a sheet in the Mock-ups drawer kept closing the drawer.
    const own = stepping;
    stepping = false;
    const at = event.state.at;
    // Browser Back has already moved the cursor. Consume it by dismissing
    // the preview and returning to the existing marker, preserving Forward.
    if (at === index) return;
    if (!own && closePreview() && at < index) {
      stepping = true;
      history.go(index - at);
      return;
    }
    if (at < first) {
      history.go(first - at);
      return;
    }
    const entry = visits.get(at);
    if (!entry) return;
    const target: Visit = entry;
    cancelAnimationFrame(frame);
    restoring = true;
    index = at;
    update();
    // Restore outer containers first. Children can register only once their
    // parent has remounted. Avoid dispatching the same action twice.
    const attempted = new Set<string>();
    let tries = 0;
    function apply() {
      const now = snapshot();
      const top = now.layers[now.layers.length - 1];
      if (top && !target.layers.some(layer => layer.key === top.key)) {
        if (!attempted.has(top.key)) {
          attempted.add(top.key);
          dismiss();
        }
      } else {
        const keys = new Set(["surface", ...target.pages.keys()]);
        let ready = true;
        for (const name of keys) {
          const key = target.pages.get(name);
          if (key == null || now.pages.get(name) === key) continue;
          ready = false;
          const owner = pages.get(name);
          if (owner && !attempted.has(name)) {
            attempted.add(name);
            owner.restore(key);
          }
          if (name === "surface") break;
        }
        if (ready) {
          const next = target.layers.find(layer => !now.layers.some(open => open.key === layer.key));
          if (next && !attempted.has(next.key)) {
            const original = overlays.get(next.token);
            const owner = original?.key === next.key ? original :
              Array.from(overlays.values()).find(layer => layer.key === next.key);
            if (owner?.restore()) attempted.add(next.key);
          }
        }
      }
      if (++tries < 8 && !same(now, target)) {
        frame = requestAnimationFrame(apply);
        return;
      }
      frame = requestAnimationFrame(() => {
        frame = 0;
        restoreScroll(target);
        restoring = false;
      });
    }
    apply();
  }
  function scroll(event: Event) {
    const el = event.target;
    if (restoring || stepping || !(el instanceof HTMLElement)) return;
    const desc = scrollDescriptor(el);
    if (desc) {
      visits.get(index)?.scroll.set(desc.key, {
        left: el.scrollLeft,
        top: el.scrollTop,
        kind: desc.kind,
        value: desc.value,
        ref: new WeakRef(el),
      });
    }
  }
  // A new physical gesture takes precedence over the final scroll-restoration
  // frame, e.g. a tap on Open tabs as soon as Forward paints Files.
  function interrupt() {
    if (!restoring) return;
    cancelAnimationFrame(frame);
    frame = 0;
    restoring = false;
  }
  const stopWatching = watchMenus(() => {
    if (restoring || stepping) return;
    cancelAnimationFrame(frame);
    record();
  });
  document.addEventListener("pointerdown", interrupt, true);
  function androidBack(event: Event) {
    if (index < 0) return;
    event.preventDefault();
    controls.back();
  }
  window.addEventListener("lens:android-back", androidBack, true);
  window.addEventListener("popstate", pop);
  document.addEventListener("scroll", scroll, true);
  return () => {
    window.removeEventListener("lens:android-back", androidBack, true);
    window.removeEventListener("popstate", pop);
    document.removeEventListener("pointerdown", interrupt, true);
    document.removeEventListener("scroll", scroll, true);
    stopWatching();
    cancelAnimationFrame(frame);
    history.scrollRestoration = previous;
    pages.clear();
    overlays.clear();
    previews.clear();
    refreshButtons = undefined;
    changed = undefined;
    publish(inactive);
  };
}
