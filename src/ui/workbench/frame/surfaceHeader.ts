/**
 * The INDIVIDUAL part of the surface header (docs/contracts/surface-frame.md).
 *
 * The frame (SurfaceFrame) owns the GENERAL header of every surface except the
 * left rail: identity on the left, and expand, "more" and close on hover or
 * keyboard focus. A surface supplies only what is its own, as data, by calling
 * `useSurfaceHeader(...)` from inside its render: identity overrides (mark,
 * title, crumb, a details card) and a list of items (icon, label, state,
 * action, optional toggle). The frame draws them, muted, in the same row, in
 * every placement (main tile, split pane, right rail tab, overlay, window).
 * A surface never draws expand, split, pop out, dock or close.
 *
 * Declarations are kept in a small keyed store (the key is the surface id)
 * so the app header can draw the active main surface's row from the same
 * declaration the tile would draw.
 */
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";

export type SurfacePlacement = "main" | "split" | "rail" | "overlay" | "window";

export type SurfaceHeaderTone = "neutral" | "positive" | "warning" | "danger";

export type SurfaceHeaderOption = Readonly<{
  id: string;
  label: string;
  icon?: ReactNode;
  selected: boolean;
  onSelect: () => void;
  /** Disabled, with the reason shown as its tooltip. */
  disabled?: string | null;
}>;

/** One thing a surface shows in its header row. All but `id` and `label` are optional. */
export type SurfaceHeaderItem = Readonly<{
  id: string;
  /** Accessible name and tooltip; the visible text unless `display` is "icon". */
  label: string;
  icon?: ReactNode;
  /** Short secondary text after the label ("2m", "edited"). */
  state?: string;
  tone?: SurfaceHeaderTone;
  /** "item" sits beside identity; "center" sits centered in wide/floating headers (omitted in rail); "tool" sits at the right end. */
  kind?: "item" | "center" | "tool";
  /** "chip" (bordered), "text" (plain) or "icon" (the label is only the name). */
  display?: "chip" | "text" | "icon";
  /** The action; absent means the item only informs. */
  onSelect?: () => void;
  /** A two-state toggle's state (drawn pressed). */
  pressed?: boolean;
  /** A segmented switch (Chat | Terminal, Read | Edit): one option is selected. */
  options?: readonly SurfaceHeaderOption[];
  /** Disabled, with the reason shown as its tooltip. */
  disabled?: string | null;
  /**
   * The fold level at which the item leaves the row for the top of the "more"
   * menu: 1 (row ≤520 px), 2 (≤440), 3 (≤400), 4 (≤330). 0 or absent: never.
   * "always": kept in ⋯ at every width (detail one step away, not at rest).
   */
  fold?: number | "always";
  /** Drawn in place of icon + label (an avatar stack, a member menu). */
  content?: ReactNode;
  /** Dropdown menu rows for this item's submenu when it folds into More. */
  menuContent?: ReactNode;
  /** Takes the room left in the row and truncates first (a ticket's title). */
  grow?: boolean;
  /**
   * Also drawn on the surface's tab, after its title, the same way as in the
   * row (story 2, main design "Sender ●": a chat's presence dot).
   */
  tab?: boolean;
  /**
   * Also listed on the surface's tab right-click menu (story 3: a Shell tab's
   * "End shell"). Only a plain action (`onSelect`) is listed there.
   */
  tabMenu?: boolean;
  /**
   * Also drawn in the phone head, after the title (its `content`, or nothing).
   * For a small status mark the phone must not lose (a silenced
   * banner's dot); keep targets 44px there.
   */
  phone?: boolean;
}>;

/** the phone chat header's agent switcher. The lane's plugin draws the
 * list; the frame owns the sheet, the header tap and the swipe up. */
export type PhoneAgentSwitcher = Readonly<{
  /** The line under "Switch agent" (how many agents). */
  subtitle?: ReactNode;
  /** The sheet body. `close` dismisses it; `settings` swaps it for the agent settings sheet. */
  render(controls: { close(): void; settings(): void }): ReactNode;
  /** This agent's chat is showing on the phone (feeds the recent list). */
  seen?(): void;
}>;

export type SurfaceHeaderIdentity = Readonly<{
  /** Bound lane contributions; a different key revokes the open sheet. */
  phoneAgent?: {
    key: string; subtitle: string; settings: ReactNode; inbox?: () => void;
    /** When present, tapping the phone header opens this instead of settings. */
    switcher?: PhoneAgentSwitcher;
  };
  /** Optional leading control before the mark (A-060: ← Chat while terminal face is open). */
  leading?: ReactNode;
  /** The leading mark (an avatar, a file glyph); the frame's default otherwise. */
  mark?: ReactNode;
  title?: string;
  /** A short path or parent shown before the title; leaves first when narrow. */
  crumb?: string;
  /** A details card opened by hovering, focusing or clicking the title. */
  card?: ReactNode;
}>;

export type SurfaceHeaderDeclaration = Readonly<{
  identity?: SurfaceHeaderIdentity;
  /** This surface presents its own details and the bound brief inside its tools. */
  inlineSessionTools?: boolean;
  items?: readonly SurfaceHeaderItem[];
  /**
   * This pane is made for two sizes. The frame draws its Expand (Restore while
   * large) in the row at rest, beside the folded capsule. In the right rail the
   * pane grows out of its place over the centre, its right edge standing still,
   * and keeps its tab strip and row in both sizes.
   */
  growsInPlace?: boolean;
  /**
   * Minimum fraction of the content row (the space beside the left rail) this
   * pane prefers when opened in the right rail. Applied only while the rail is
   * narrower and the user has not dragged it; restored when this pane closes.
   */
  preferredRailShare?: number;
  /** What "Copy link" copies; the menu row is greyed without it. */
  link?: string;
  /**
   * The surface's own pop-out (the ticket's approved pop-up). The frame still
   * draws the control and the menu row; only what happens is supplied.
   */
  popOut?: () => void;
  /** On the phone this surface runs under the head: what scrolls in it carries `data-phone-scroll` and gets
   *  the free room above its first line itself. Without it the whole body of the frame scrolls. */
  phoneEdge?: boolean;
  /** False on the page that lists what needs the person: the number would say it twice. */
  phoneNeeds?: boolean;
  /** "Keep tab open" for a tab the next open would otherwise replace. */
  keepOpen?: Readonly<{ kept: boolean; onToggle: () => void }>;
}>;

/** All a side pane needs to be made for two sizes: declare it through this. */
export function madeForTwoSizes(decl: SurfaceHeaderDeclaration = {}): SurfaceHeaderDeclaration {
  return { ...decl, growsInPlace: true };
}

// --- The keyed store -------------------------------------------------------

type Publication = { token: number; decl: SurfaceHeaderDeclaration };

const publications = new Map<string, Publication[]>();
const listeners = new Set<() => void>();
let nextToken = 0;

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** Publish a declaration under a key; the latest publication of a key wins. */
export function publishSurfaceHeader(
  key: string,
  decl: SurfaceHeaderDeclaration,
): { update(next: SurfaceHeaderDeclaration): void; retire(): void } {
  const publication: Publication = { token: (nextToken += 1), decl };
  const stack = publications.get(key) ?? [];
  stack.push(publication);
  publications.set(key, stack);
  notify();
  return {
    update(next) {
      if (publication.decl === next) return;
      publication.decl = next;
      notify();
    },
    retire() {
      const current = publications.get(key);
      if (!current) return;
      const index = current.indexOf(publication);
      if (index < 0) return;
      current.splice(index, 1);
      if (current.length === 0) publications.delete(key);
      notify();
    },
  };
}

export function readSurfaceHeader(key: string | null | undefined): SurfaceHeaderDeclaration | null {
  if (!key) return null;
  const stack = publications.get(key);
  return stack?.[stack.length - 1]?.decl ?? null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The declaration published under `key`, live. Another pane that changes its header draws nothing here. */
export function useSurfaceHeaderDeclaration(
  key: string | null | undefined,
): SurfaceHeaderDeclaration | null {
  const read = () => readSurfaceHeader(key);
  return useSyncExternalStore(subscribe, read, read);
}

/** Whether the surface asked for two sizes. Renders again only when that answer
 *  changes, so the layout around a pane never follows every header update. */
export function useSurfaceAsksToGrow(key: string | null | undefined): boolean {
  const read = () => readSurfaceHeader(key)?.growsInPlace === true;
  return useSyncExternalStore(subscribe, read, read);
}

/** Minimum content-row share the surface prefers when open in the right rail. */
export function useSurfacePreferredRailShare(key: string | null | undefined): number | null {
  const read = () => {
    const share = readSurfaceHeader(key)?.preferredRailShare;
    if (typeof share !== "number" || !Number.isFinite(share) || share <= 0) return null;
    return Math.min(0.8, share);
  };
  return useSyncExternalStore(subscribe, read, read);
}

/** Tests only. */
export function resetSurfaceHeadersForTest(): void {
  publications.clear();
  notify();
}

// --- The frame context -----------------------------------------------------

export type SurfaceFrameContextValue = Readonly<{
  /** The store key the frame reads (the surface id, or a frame-local id). */
  key: string;
  placement: SurfacePlacement;
  /** True only when the surface body sits directly beneath the floating global
   *  app header without an enclosing frame row or body offset. */
  underAppHeader: boolean;
}>;

export const SurfaceFrameContext = createContext<SurfaceFrameContextValue | null>(null);

/** The enclosing frame's key (the surface id), or null outside any frame. Two
 *  tiles of the same agent have different keys. */
export function useSurfaceFrameKey(): string | null {
  return useContext(SurfaceFrameContext)?.key ?? null;
}

/** Where the surface is drawn now, or null outside any frame. */
export function useSurfaceFramePlacement(): SurfacePlacement | null {
  return useContext(SurfaceFrameContext)?.placement ?? null;
}

/** Whether the enclosing SurfaceFrame body sits directly beneath the floating
 *  global app header, or null when mounted outside any SurfaceFrame. */
export function useSurfaceFrameUnderAppHeader(): boolean | null {
  const frame = useContext(SurfaceFrameContext);
  return frame ? frame.underAppHeader : null;
}

/**
 * Declare this surface's header. Call it from the surface's render with a
 * memoised declaration; outside a frame (a test, a standalone embed) it does
 * nothing, so the surface can keep its own bar there.
 * Returns true when a frame draws the declaration.
 */
export function useSurfaceHeader(decl: SurfaceHeaderDeclaration | null): boolean {
  const frame = useContext(SurfaceFrameContext);
  const key = frame?.key ?? null;
  const handle = useRef<ReturnType<typeof publishSurfaceHeader> | null>(null);
  const latest = useRef(decl);
  latest.current = decl;
  useLayoutEffect(() => {
    if (!key || !latest.current) return undefined;
    const published = publishSurfaceHeader(key, latest.current);
    handle.current = published;
    return () => {
      published.retire();
      if (handle.current === published) handle.current = null;
    };
  }, [key, decl === null]);
  useLayoutEffect(() => {
    if (decl) handle.current?.update(decl);
  }, [decl]);
  return key !== null && decl !== null;
}

// --- What a frame holds ------------------------------------------------------

const held = new Map<string, readonly string[]>();
const heldReaders = new Set<() => void>();
const readHeld = (read: () => void) => {
  heldReaders.add(read);
  return () => void heldReaders.delete(read);
};

/**
 * Say what the enclosing frame holds ("ticket", "chat"), so that its row can be styled by
 * `.lens-surface-frame[data-holds~="ticket"]`. Never ask the frame with :has(): with one such
 * rule the browser looks at the whole pane again for every element that is added anywhere in it.
 */
export function useFrameHolds(what: string): void {
  const key = useSurfaceFrameKey();
  useLayoutEffect(() => {
    if (!key) return;
    const tell = (next: readonly string[]) => {
      if (next.length) held.set(key, next);
      else held.delete(key);
      heldReaders.forEach((read) => read());
    };
    tell([...(held.get(key) ?? []), what]);
    return () => {
      const left = [...(held.get(key) ?? [])];
      left.splice(left.indexOf(what), 1);
      tell(left);
    };
  }, [key, what]);
}

/** What the surface with this key said it holds, or nothing. */
export function useHeldByFrame(key: string): string | undefined {
  const read = () => held.get(key);
  return useSyncExternalStore(readHeld, read, read)?.join(" ");
}
