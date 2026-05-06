import { useEffect } from "react";
import { useLayoutMax } from "@/shell/LayoutMaxContext";

// Dev-only inspector. Periodically snapshots layout state (CSS vars,
// React context flags, DOM rects of key panels and header sections) and
// POSTs to the vite plugin at /__inspect/state. External clients curl
// /__inspect/state to read the latest snapshot.
//
// Selectors are intentionally hard-coded against the current Shell layout —
// when the layout shape changes, update both this component and whatever
// the host is reading.

const INTERVAL_MS = 250;

export function DevInspector() {
  const { railOpen, sideOpen, dockOpen, maximized } = useLayoutMax();

  useEffect(() => {
    let cancelled = false;

    const snapshot = () => {
      const root = document.documentElement;
      const rs = getComputedStyle(root);

      const cssVars = {
        "--rail-width": root.style.getPropertyValue("--rail-width"),
        "--rail-width-stable": root.style.getPropertyValue("--rail-width-stable"),
        "--side-width": root.style.getPropertyValue("--side-width"),
        "--side-width-stable": root.style.getPropertyValue("--side-width-stable"),
        "--background": rs.getPropertyValue("--background").trim(),
        "--card": rs.getPropertyValue("--card").trim(),
        "--panel": rs.getPropertyValue("--panel").trim(),
      };

      const rect = (sel: string) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
          bg: cs.backgroundColor,
        };
      };

      // AppHeader is now an absolute-positioned overlay inside the layout
      // area; we match it by its h-9 + absolute classes. Inside it the
      // first <div> is the rail-control cluster, the second is the title.
      const headerSelector = "div.absolute.h-9";
      const railControl = `${headerSelector} > div:nth-child(1)`;
      const titleSection = `${headerSelector} > div:nth-child(2)`;

      // v4 marks each panel element with `data-panel`. We grab them in
      // document order under the outer group and label by the layout's
      // known shape: rail | content (where content holds chat + side + dock).
      const allPanels = Array.from(
        document.querySelectorAll("[data-group][id='group:generalist/root'] > [data-panel]"),
      );
      const railPanelEl = allPanels[0] as HTMLElement | undefined;
      const contentPanelEl = allPanels[1] as HTMLElement | undefined;
      const elRect = (el: HTMLElement | undefined) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
          bg: cs.backgroundColor,
        };
      };

      // What does elementFromPoint see at each header button's center?
      // If something's blocking clicks (a maximized panel painted on top
      // of the header, etc.), we'll see a non-button element here.
      const probe = (sel: string): string | null => {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width === 0) return null;
        const cx = r.x + r.width / 2;
        const cy = r.y + r.height / 2;
        const hit = document.elementFromPoint(cx, cy) as HTMLElement | null;
        if (!hit) return "no-hit";
        // Walk up to find the closest interactive ancestor or the panel
        // boundary so the report reads cleanly.
        const tag = hit.tagName.toLowerCase();
        const titleAttr = hit.getAttribute("title") ?? hit.closest("[title]")?.getAttribute("title");
        const slot = hit.closest("[data-slot]")?.getAttribute("data-slot");
        return `${tag}${titleAttr ? ` title="${titleAttr}"` : ""}${slot ? ` slot=${slot}` : ""}`;
      };

      // Inspect the first resize handle so we can see its actual classes
      // and computed bg — confirms whether hover:bg-ring etc. is still
      // sneaking in via HMR cache or some default.
      const handleEl = document.querySelector(
        "[data-slot='resizable-handle']",
      ) as HTMLElement | null;
      const handleInfo = handleEl
        ? {
            className: handleEl.className,
            bg: getComputedStyle(handleEl).backgroundColor,
            dataSeparator: handleEl.getAttribute("data-separator"),
          }
        : null;

      // Dump everything that looks like a scrollbar in the rail so we can
      // tell whether the user is seeing two Radix scrollbars, a Radix +
      // a native one, or some other element entirely.
      const railRoot = document.querySelector(
        "[id='panel:generalist/root/0']",
      );
      const scrollEls = railRoot
        ? Array.from(
            railRoot.querySelectorAll(
              "[data-slot^='scroll-area'], [data-radix-scroll-area-viewport], [data-radix-scroll-area-thumb], [role='scrollbar']",
            ),
          ).map((el) => {
            const e = el as HTMLElement;
            const r = e.getBoundingClientRect();
            const cs = getComputedStyle(e);
            return {
              tag: e.tagName.toLowerCase(),
              slot: e.getAttribute("data-slot") ?? null,
              radixViewport: e.hasAttribute("data-radix-scroll-area-viewport"),
              orientation: e.getAttribute("data-orientation"),
              x: Math.round(r.x),
              y: Math.round(r.y),
              w: Math.round(r.width),
              h: Math.round(r.height),
              bg: cs.backgroundColor,
              overflowY: cs.overflowY,
            };
          })
        : null;

      const data = {
        viewport: { w: window.innerWidth, h: window.innerHeight },
        flags: { railOpen, sideOpen, dockOpen, maximized },
        cssVars,
        rects: {
          appHeader: rect(headerSelector),
          railControl: rect(railControl),
          titleSection: rect(titleSection),
          railPanel: elRect(railPanelEl),
          contentColumn: elRect(contentPanelEl),
        },
        clickProbe: {
          railToggle: probe('[aria-label="Hide sidebar"], [aria-label="Show sidebar"]'),
          terminalToggle: probe('[title^="Hide terminal"], [title^="Open terminal"]'),
          modelChip: probe('button[title*="model" i], button[title*="active model" i]'),
          conversationMenu: probe('button[title="Conversation menu"]'),
        },
        handle: handleInfo,
        railScroll: scrollEls,
      };

      fetch("/__inspect/state", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(data),
      }).catch(() => {
        /* dev plugin not loaded — silent */
      });
    };

    snapshot();
    const id = window.setInterval(() => {
      if (!cancelled) snapshot();
    }, INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [railOpen, sideOpen, dockOpen, maximized]);

  return null;
}
