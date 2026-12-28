/**
 * ONE action list for the general header (docs/contracts/surface-frame.md).
 * The hover buttons, the "more" (⋯) menu, the tab's right-click menu and the
 * keyboard shortcuts all come from `surfaceFrameActions`. Placements differ
 * only by policy: which rows are offered, which show as an icon in the row,
 * and which are greyed with a one-line reason.
 *
 * (story 4): in the desktop app "Pop out" moves the tab to a new OS
 * window (a real window with its own tabs and panes); "Move to ... window" moves
 * it to another open window, one row per window. Where native windows are not
 * available (the browser build, the phone) Pop out keeps the in-window float,
 * which only closes, and closing returns it to where it came from.
 */
import type { LucideIcon } from "lucide-react";
import {
  AppWindow,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpToLine,
  Columns2,
  Link2,
  Maximize2,
  Minimize2,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelTop,
  Pin,
  PictureInPicture2,
  Rows2,
  X,
} from "lucide-react";
import type { SurfacePlacement } from "./surfaceHeader";
import { paneSplittingEnabled } from "@/lib/buildFeatures";

export type SurfaceFrameActionId =
  | "expand"
  | "split-right"
  | "split-down"
  | "move-to-main"
  | "move-to-right"
  | "move-tab-left"
  | "move-tab-right"
  /** (Operator): tab in deliberately beside main's one thing. */
  | "open-as-tab-in-main"
  | "dock-left"
  | "dock-right"
  | "dock-center"
  | "dock-bottom"
  | "pop-out"
  /** one row per other open OS window. */
  | "move-to-window"
  | "copy-link"
  | "keep-open"
  | "close"
  | "close-others";

/** The keys, shown in every menu row and tooltip; registered from the same table. */
export const SURFACE_FRAME_SHORTCUTS: Readonly<Partial<Record<SurfaceFrameActionId, string>>> = {
  expand: "Ctrl+K Ctrl+M",
  "split-right": "Ctrl+\\",
  "split-down": "Ctrl+Shift+\\",
  "move-to-main": "Ctrl+K Ctrl+T",
  "pop-out": "Ctrl+K Ctrl+F",
  "copy-link": "Ctrl+K Ctrl+L",
  "keep-open": "double-click tab",
  "move-tab-left": "Ctrl+Shift+Page Up",
  "move-tab-right": "Ctrl+Shift+Page Down",
  close: "Ctrl+W",
};

export type SurfaceFrameAction = Readonly<{
  id: SurfaceFrameActionId;
  /** Unique among one surface's actions (a "move-to-window" row per window). */
  key: string;
  label: string;
  icon: LucideIcon;
  shortcut?: string;
  enabled: boolean;
  /** Why it cannot apply here (shown in place of the key). */
  reason?: string;
  /** Drawn as an icon in the row (on hover or focus), besides the menu row. */
  inRow: boolean;
  /** Menu group (separators between groups). */
  group: 0 | 1 | 2 | 3;
  run: () => void;
}>;

export type SurfaceFrameHandlers = Readonly<Partial<Record<SurfaceFrameActionId, () => void>>>;

export type SurfaceFramePolicyInput = Readonly<{
  placement: SurfacePlacement;
  title: string;
  /** closePolicy "locked" (the main lane). */
  locked?: boolean;
  /** The main lane may stand in the right side: the same rule as carrying it there by hand. */
  laneMayMove?: boolean;
  /** Its place in its strip; without it there is nothing to reorder. */
  strip?: Readonly<{ at: number; count: number }>;
  closeLabel?: string;
  /** Holds an exclusive region claim (the ticket in the rail): no split. */
  exclusive?: boolean;
  singleton?: boolean;
  moveToMainReason?: string;
  moveToRightReason?: string;
  openAsTabInMainReason?: string;
  dockLeftReason?: string;
  dockRightReason?: string;
  dockCenterReason?: string;
  dockBottomReason?: string;
  /** May open in its own OS window. */
  detachable?: boolean;
  /** The session/agent brief: never pops out. */
  inspector?: boolean;
  /** Expanded now (the row offers Restore). */
  expanded?: boolean;
  /** Other tabs or tiles exist beside it (Close others). */
  hasSiblings?: boolean;
  link?: string | null;
  keepOpen?: Readonly<{ kept: boolean }> | null;
  handlers: SurfaceFrameHandlers;
  /** the other open OS windows this tab can move to. */
  moveToWindows?: ReadonlyArray<Readonly<{ windowId: string; label: string; run: () => void }>>;
}>;

/** Which rows each placement offers, and which of them sit in the row as icons.
 * corner capsule (register A-007, B-092): every docked pane carries the
 * same capsule, in this order: Split right, Expand, Pop out, ⋯, Close. Split
 * down stays in the menu. An action that cannot apply here is left out. */
const POLICY: Readonly<Record<SurfacePlacement, Readonly<{
  menu: readonly SurfaceFrameActionId[];
  row: readonly SurfaceFrameActionId[];
}>>> = {
  // (Operator): every tab menu offers both moves, each disabled only
  // where the tab already is.
  main: {
    menu: ["expand", "split-right", "split-down", "move-to-main", "move-to-right", "move-tab-left", "move-tab-right", "open-as-tab-in-main", "pop-out", "move-to-window", "copy-link", "close", "close-others"],
    row: ["split-right", "expand", "pop-out", "close"],
  },
  split: {
    menu: ["expand", "split-right", "split-down", "move-to-main", "move-to-right", "move-tab-left", "move-tab-right", "open-as-tab-in-main", "pop-out", "move-to-window", "copy-link", "close", "close-others"],
    row: ["split-right", "expand", "pop-out", "close"],
  },
  rail: {
    menu: ["expand", "split-right", "split-down", "move-to-main", "move-to-right", "move-tab-left", "move-tab-right", "open-as-tab-in-main", "pop-out", "move-to-window", "copy-link", "keep-open", "close", "close-others"],
    row: ["split-right", "expand", "pop-out", "close"],
  },
  overlay: {
    menu: ["dock-left", "dock-right", "dock-center", "dock-bottom", "copy-link", "close"],
    row: ["close"],
  },
  // Its own window: the OS bar closes it; no extra controls.
  window: { menu: [], row: [] },
};

/** The actions that make a second pane. Not offered where panes do not split. */
const SPLITTING_ACTIONS: ReadonlySet<SurfaceFrameActionId> = new Set(["split-right", "split-down", "dock-left"]);

export function surfaceFramePolicy(placement: SurfacePlacement, splitting = paneSplittingEnabled) {
  const policy = POLICY[placement];
  if (splitting) return policy;
  const offered = (id: SurfaceFrameActionId) => !SPLITTING_ACTIONS.has(id);
  return { menu: policy.menu.filter(offered), row: policy.row.filter(offered) };
}

const GROUP: Readonly<Record<SurfaceFrameActionId, SurfaceFrameAction["group"]>> = {
  expand: 0,
  "split-right": 1,
  "split-down": 1,
  "move-to-main": 1,
  "move-to-right": 1,
  "move-tab-left": 1,
  "move-tab-right": 1,
  "open-as-tab-in-main": 1,
  "dock-left": 1,
  "dock-right": 1,
  "dock-center": 1,
  "dock-bottom": 1,
  "pop-out": 1,
  "move-to-window": 1,
  "copy-link": 2,
  "keep-open": 2,
  close: 3,
  "close-others": 3,
};

function describe(
  id: SurfaceFrameActionId,
  input: SurfaceFramePolicyInput,
): { label: string; icon: LucideIcon; reason?: string } {
  const { placement } = input;
  const splitReason = input.exclusive ? (placement === "rail" ? "one ticket per rail" : "this surface holds its region")
    // The right rail's Split pairs with another tab or a New pane picker and
    // never duplicates the source, so a one-per-region surface may use it there.
    : input.singleton && placement !== "rail" ? "one per region" : undefined;
  switch (id) {
    case "expand":
      return input.expanded
        ? { label: "Restore", icon: Minimize2 }
        : { label: "Expand", icon: Maximize2 };
    case "split-right":
      return {
        label: "Split right",
        icon: Columns2,
        reason: splitReason,
      };
    case "split-down":
      return {
        label: "Split down",
        icon: Rows2,
        reason: splitReason,
      };
    case "move-to-main":
      return {
        label: "Move to center",
        icon: ArrowUpToLine,
        reason: input.locked
          ? "locked here"
          : input.exclusive
            ? "fills the region"
            : input.moveToMainReason,
      };
    case "move-tab-left":
      return { label: "Move left", icon: ArrowLeftToLine, reason: input.strip?.at === 0 ? "first tab" : undefined };
    case "move-tab-right":
      return { label: "Move right", icon: ArrowRightToLine, reason: input.strip && input.strip.at === input.strip.count - 1 ? "last tab" : undefined };
    case "move-to-right":
      return {
        label: "Move to right rail",
        icon: PanelRight,
        // (B-085): the main chat lane stays in the centre. (A lone
        // non-chat surface keeps live Lens's Move to right rail: keep-list.)
        reason: input.locked && !input.laneMayMove
          ? "main lane stays open"
          : input.exclusive
            ? "fills the region"
            : input.moveToRightReason,
      };
    case "open-as-tab-in-main":
      return {
        label: "Open as tab in main",
        icon: PanelTop,
        reason: input.locked
          ? "locked here"
          : input.exclusive
            ? "fills the region"
            : input.openAsTabInMainReason,
      };
    case "dock-left":
      return {
        label: "Dock left",
        icon: PanelLeft,
        ...(input.dockLeftReason ? { reason: input.dockLeftReason } : {}),
      };
    case "dock-right":
      return {
        label: "Dock right",
        icon: PanelRight,
        ...(input.dockRightReason ? { reason: input.dockRightReason } : {}),
      };
    case "dock-center":
      // (B-098): a floating pane's way back to the centre reads "Move to center".
      return {
        label: "Move to center",
        icon: ArrowUpToLine,
        ...(input.dockCenterReason ? { reason: input.dockCenterReason } : {}),
      };
    case "dock-bottom":
      return {
        label: "Dock bottom",
        icon: PanelBottom,
        ...(input.dockBottomReason ? { reason: input.dockBottomReason } : {}),
      };
    case "pop-out":
      return {
        label: "Pop out",
        icon: PictureInPicture2,
        // (B-086): the Brief never pops out; neither does the main chat lane.
        ...(input.inspector
          ? { reason: "the brief stays in the rail" }
          : input.locked
            ? { reason: "main lane stays open" }
            : {}),
      };
    case "move-to-window":
      return { label: "Move to another window", icon: AppWindow };
    case "copy-link":
      return {
        label: "Copy link",
        icon: Link2,
        ...(input.link ? {} : { reason: "no link for this surface" }),
      };
    case "keep-open":
      return {
        label: input.keepOpen?.kept ? "Tab kept open" : "Keep tab open",
        icon: Pin,
        // (B-089): once kept, the row reads "Tab kept open", disabled.
        ...(input.keepOpen ? (input.keepOpen.kept ? { reason: "this tab stays open" } : {}) : { reason: "this tab stays open" }),
      };
    case "close":
      return {
        label: input.closeLabel ?? "Close",
        icon: X,
        // (A-017): the main chat lane cannot be closed.
        ...(input.locked ? { reason: "main lane stays open" } : {}),
      };
    case "close-others":
      return {
        label: "Close others",
        icon: X,
        ...(input.hasSiblings ? {} : { reason: "nothing else open here" }),
      };
  }
}

/** Every general action for this surface in this placement, from one table. */
export function surfaceFrameActions(
  input: SurfaceFramePolicyInput,
  splitting = paneSplittingEnabled,
): SurfaceFrameAction[] {
  const policy = surfaceFramePolicy(input.placement, splitting);
  const ids = [...new Set([...policy.menu, ...policy.row])];
  return ids.flatMap((id): SurfaceFrameAction[] => {
    if (id === "move-to-window") {
      // One row per other open window; none when this is the only window.
      if (input.inspector || input.locked || input.exclusive) return [];
      return (input.moveToWindows ?? []).map((target) => ({
        id,
        key: `${id}:${target.windowId}`,
        label: `Move to ${target.label}`,
        icon: AppWindow,
        enabled: true,
        inRow: false,
        group: GROUP[id],
        run: target.run,
      }));
    }
    const { label, icon, reason } = describe(id, input);
    const handler = input.handlers[id];
    const missing = !handler && !reason ? "not available here" : undefined;
    const why = reason ?? missing;
    return [{
      id,
      key: id,
      label,
      icon,
      ...(SURFACE_FRAME_SHORTCUTS[id] ? { shortcut: SURFACE_FRAME_SHORTCUTS[id] } : {}),
      enabled: why === undefined,
      ...(why !== undefined ? { reason: why } : {}),
      // A row icon that cannot apply is not drawn (the menu keeps it, greyed).
      inRow: policy.row.includes(id) && why === undefined,
      group: GROUP[id],
      run: () => {
        if (why === undefined) handler?.();
      },
    }];
  });
}

/** The rows of the "more" menu (the row icons are also listed there). */
export function surfaceFrameMenuActions(
  input: SurfaceFramePolicyInput,
  splitting = paneSplittingEnabled,
): SurfaceFrameAction[] {
  const policy = surfaceFramePolicy(input.placement, splitting);
  if (
    input.placement === "overlay" &&
    !input.handlers["dock-left"] &&
    !input.handlers["dock-right"] &&
    !input.handlers["dock-center"] &&
    !input.handlers["dock-bottom"] &&
    !input.handlers["copy-link"]
  ) {
    // Modal overlays (e.g. ActionBoardTicketPopup) pass only `{ close }` and
    // must keep strictly `[X]` with no `⋯` menu or dock items.
    return [];
  }
  return surfaceFrameActions(input, splitting).filter((action) => policy.menu.includes(action.id));
}

export function placementLabel(placement: SurfacePlacement): string {
  switch (placement) {
    case "main":
      return "in main";
    case "split":
      return "in a split";
    case "rail":
      return "in the right rail";
    case "overlay":
      return "popped out";
    case "window":
      return "in its own window";
  }
}
