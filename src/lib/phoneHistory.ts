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
type Visit = {
  pages: Map<string, string>;
  layers: Layer[];
  scroll: Map<string, [number, number]>;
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
    ["surface", "drawer", "panel"].every(k => a.pages.get(k) === b.pages.get(k)) &&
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
    if (records.some(rec => rec.type === "attributes"
      ? rec.target instanceof HTMLElement && (seen.has(rec.target) || rec.target.matches(selector))
      : [...rec.addedNodes, ...rec.removedNodes].some(node =>
        node instanceof HTMLElement && (node.matches(selector) || node.querySelector(selector))))) update();
  });
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open", "data-state", "hidden"] });
  return () => observer.disconnect();
}

function scrollKey(el: HTMLElement) {
  return el.id || el.dataset.testid || el.classList[0];
}
function restoreScroll(visit: Visit) {
  if (!visit.scroll.size) return;
  for (const el of document.querySelectorAll<HTMLElement>("[id],[data-testid],[class]")) {
    const pos = visit.scroll.get(scrollKey(el));
    if (pos && el.getClientRects().length) {
      el.scrollLeft = pos[0];
      el.scrollTop = pos[1];
    }
  }
}

/** One in-document trail shared by the browser, Lens controls and Android.
 * Only a run/index marker reaches history.state. Nothing is restored from a
 * previous login or load; surface IDs, file paths and callbacks stay local. */
export function installPhoneHistory() {
  const run = crypto.randomUUID();
  const visits = new Map<number, Visit>();
  let first = 0, index = -1, last = -1;
  let frame = 0, restoring = false, stepping = false;
  const previous = history.scrollRestoration;
  const mark = (at: number) => ({ phone: run, at });
  const update = () => publish({
    active: true, canGoBack: index > first, canGoForward: index < last,
    back: () => go(-1), forward: () => go(1),
  });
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
    if (current && registrationOnly(current, next)) {
      current.pages = next.pages;
      current.layers = next.layers;
      return;
    }
    if (current && (current.layers.length > next.layers.length
        || (current.pages.get("drawer") && !next.pages.get("drawer")))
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
    stepping = false;
    const at = event.state.at;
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
        const keys = new Set(["surface", "panel", "drawer", ...target.pages.keys()]);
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
          // Focusing a surface closes the roster. Restore the panel only
          // after focus has settled, then allow its chips to mount.
          if (name === "surface" || name === "panel") break;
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
    const key = scrollKey(el);
    if (key) visits.get(index)?.scroll.set(key, [el.scrollLeft, el.scrollTop]);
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
    changed = undefined;
    publish(inactive);
  };
}
