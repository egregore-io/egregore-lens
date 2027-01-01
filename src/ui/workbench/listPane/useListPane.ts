import { useCallback, useLayoutEffect, useMemo, useState, type RefObject } from "react";
import { useWholeScreenLeftHosted, useWholeScreenLeftReveal, useWholeScreenLeftTabActive, type WholeScreenLeftTabSpec } from "@/ui/workbench/wholeScreen";
import { ROOM_FOR_BOTH_PX, usePaneAtLeast } from "./usePaneAtLeast";

/**
 * Where the list is. "beside": a column next to the content. "drawer": over the
 * content, under the bar. "page": with nothing open and little room, the list is
 * the pane itself. "shut": out of sight.
 */
export type ListPlace = "beside" | "drawer" | "page" | "shut";
export type ListPaneWidths = Readonly<{ list: number; drawer: number; aside: number }>;

/** What the pane can ask of the list inside it. */
export type PaneListHandle = {
  /** Puts the cursor in the search. What stands in it is selected, or gone on with. */
  find(goOn?: boolean): void;
  focus(): void;
};

export const USUAL_WIDTHS: ListPaneWidths = { list: 252, drawer: 304, aside: 300 };

type Kept = ListPaneWidths & { folded: boolean };

function readKept(name: string): Kept {
  const usual: Kept = { ...USUAL_WIDTHS, folded: false };
  try {
    const kept: unknown = JSON.parse(window.localStorage.getItem(`lens.listPane.${name}`) ?? "{}");
    if (typeof kept !== "object" || kept === null) return usual;
    const width = (key: keyof ListPaneWidths) => {
      const value = (kept as Record<string, unknown>)[key];
      return typeof value === "number" && Number.isFinite(value) && value >= 100 && value <= 2000 ? value : usual[key];
    };
    return { list: width("list"), drawer: width("drawer"), aside: width("aside"), folded: (kept as Kept).folded === true };
  } catch {
    return usual;
  }
}

export type ListPaneState = Readonly<{
  /** Room for the list beside the content. */
  wide: boolean;
  place: ListPlace;
  /** The list as a tab of the left rail, while this window has the whole screen. */
  tab: WholeScreenLeftTabSpec;
  /** The list is a tab of the left rail now. Its place, its width and its button are the rail's. */
  hosted: boolean;
  shown: boolean;
  /** The list was in sight once and stays as it was left. */
  visited: boolean;
  widths: ListPaneWidths;
  setWidth(which: keyof ListPaneWidths, px: number): void;
  show(focus?: "list" | "find"): void;
  /** Shuts the list, also one that stands beside the content. */
  hide(): void;
  /** Shuts a drawer and gives the focus back to its button. A column stays. */
  leave(): void;
  toggle(): void;
}>;

export function useListPane({ name, tab, root, list, enabled = true, active = true, nothingOpen }: {
  /** Whose widths these are; they are kept for the next start. */
  name: string;
  /** The list's tab in the left rail. */
  tab: WholeScreenLeftTabSpec;
  root: RefObject<HTMLElement | null>;
  list: RefObject<PaneListHandle | null>;
  enabled?: boolean;
  /** Work went on in another pane: a drawer does not stay open behind it. */
  active?: boolean;
  nothingOpen: boolean;
}): ListPaneState {
  const wide = usePaneAtLeast(root, ROOM_FOR_BOTH_PX) && enabled;
  const [kept, setKept] = useState(() => readKept(name));
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [visited, setVisited] = useState(false);
  const [asked, setAsked] = useState<{ focus: "list" | "find" } | null>(null);
  const place: ListPlace = !enabled ? "shut"
    : wide ? kept.folded ? "shut" : "beside"
      : nothingOpen ? "page" : drawerOpen ? "drawer" : "shut";
  const hosted = useWholeScreenLeftHosted(tab.id);
  const inFront = useWholeScreenLeftTabActive(tab.id);
  const reveal = useWholeScreenLeftReveal();
  const shown = hosted ? inFront : place !== "shut";

  const keep = useCallback((change: Partial<Kept>) => setKept((before) => {
    const next = { ...before, ...change };
    try {
      window.localStorage.setItem(`lens.listPane.${name}`, JSON.stringify(next));
    } catch {
      // Storage is optional; the width still holds for this pane.
    }
    return next;
  }), [name]);
  const focusButton = useCallback(() => {
    root.current?.querySelector<HTMLElement>("[data-list-toggle]")?.focus({ preventScroll: true });
  }, [root]);

  // A drawer belongs to a small pane with something open in it.
  useLayoutEffect(() => {
    if (!enabled || !active || wide || nothingOpen) setDrawerOpen(false);
  }, [active, enabled, nothingOpen, wide]);
  useLayoutEffect(() => {
    if (!shown) return;
    setVisited(true);
    // A list that goes hands the focus to its button, never to nowhere.
    return () => {
      const at = document.activeElement;
      if (at === document.body || at?.closest(".pane-list")) focusButton();
    };
  }, [focusButton, shown]);
  useLayoutEffect(() => {
    if (!asked || !shown || !list.current) return;
    setAsked(null);
    if (asked.focus === "find") list.current.find();
    // Something being typed in a row keeps the cursor.
    else if (!document.activeElement?.closest("[data-list-field]")) list.current.focus();
  }, [asked, list, shown, visited]);

  return useMemo(() => {
    const show = (focus: "list" | "find" = "list") => {
      if (hosted) reveal(tab.id);
      else if (wide) {
        if (kept.folded) keep({ folded: false });
      } else if (!nothingOpen) setDrawerOpen(true);
      setAsked({ focus });
    };
    const leave = () => {
      if (hosted || place !== "drawer") return;
      setDrawerOpen(false);
      focusButton();
    };
    const hide = () => {
      if (hosted) return;
      if (place === "beside") {
        keep({ folded: true });
        focusButton();
      } else leave();
    };
    return {
      tab, wide, place, hosted, shown, visited, widths: kept, show, hide, leave,
      setWidth: (which, px) => keep({ [which]: Math.round(px) }),
      toggle: () => shown ? hide() : show(),
    };
  }, [focusButton, hosted, keep, kept, nothingOpen, place, reveal, shown, tab, visited, wide]);
}
