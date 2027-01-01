// The composer as a frame with named places. What stands in a place is registered there by the
// part of Lens that owns it (the extension host's chips); the frame itself knows no item.
import {
  Component,
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { ComposerPlace as Place } from "@/ports/extensions/ExtensionPort";
import type { FileBlock, ToolCallChip } from "@/lib/types";
import { useQuietLayout } from "@/lib/lensTheme";
import { listRegisteredChips, registeredExtensionsRevision, subscribeRegisteredExtensions } from "@/stores/extensions/extensionHost";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import type { ChatContract } from "@/ui/workbench/contracts";
import { useComposerHost } from "./composerHost";
import type { StopFeedbackPhase } from "./composerStopContext";
import { watchBoxMoves } from "./boxMoves";
import "./composerFrame.css";

/** The framed composer belongs to Obsidian Deco. Every other theme and the phone keep today's. */
export function useFramedComposer(): boolean {
  const deco = useQuietLayout();
  const phone = usePhoneLayout();
  return deco && !phone;
}

/** What happens in the chat, for the bar on top. */
export type ComposerActivity = Readonly<{
  chatId: string;
  /** Changes when the frame shows another conversation. */
  visit: string;
  inFlight: boolean;
  backgroundWork: boolean;
  stopPhase: StopFeedbackPhase;
  /** Commands reported as running. Empty where nothing reports them. */
  commands: readonly string[];
  queue: Extract<ChatContract["addOns"]["queue"], { available: true }> | null;
  changedFiles: readonly FileBlock[];
  contextFiles: readonly FileBlock[];
}>;

type Seat = Exclude<Place, "plus" | "model-menu"> | "above" | "drawer" | "line";
type Frame = Readonly<{
  seats: Partial<Record<Seat, HTMLElement | null>>;
  /** The item whose content is open under the bar. */
  open: string | null;
  setOpen(next: string | null | ((open: string | null) => string | null)): void;
  /** One row in a small chat: what happens stands in the line itself, and the rest in the plus menu. */
  small: boolean;
  lineRef(element: HTMLElement | null): void;
}>;

const FrameContext = createContext<Frame | null>(null);
const ActivityContext = createContext<ComposerActivity | null>(null);

/** Null outside a framed composer. */
export const useComposerFrame = () => useContext(FrameContext);
export const useComposerActivity = () => useContext(ActivityContext);

/** The bar on top and the box as one frame, and the line under it. */
export function ComposerFrame({ activity, above, children }: {
  activity: ComposerActivity;
  /** Questions, notices and the agent's cards. */
  above: ReactNode;
  children: ReactNode;
}) {
  const [seats, setSeats] = useState<Frame["seats"]>({});
  // An open list belongs to the chat it was opened in.
  const [opened, setOpened] = useState<{ visit: typeof activity.visit; list: string | null }>({ visit: activity.visit, list: null });
  const { visit } = activity;
  const open = opened.visit === visit ? opened.list : null;
  const setOpen = useCallback<Frame["setOpen"]>((next) => setOpened((was) => {
    const list = was.visit === visit ? was.list : null;
    return { visit, list: typeof next === "function" ? next(list) : next };
  }), [visit]);
  // What was open belongs to the conversation it was opened in.
  const seat = useSeatRefs(setSeats);
  const small = useComposerHost()?.foldLevel === 2;
  const box = useBarRoom(small);
  const lineRef = seat("line");
  const frame = useMemo<Frame>(() => ({ seats, open, setOpen, small, lineRef }), [seats, open, setOpen, small, lineRef]);
  return (
    <FrameContext.Provider value={frame}>
      <ActivityContext.Provider value={activity}>
        <div ref={box} className="lens-composer-frame" data-small={small || undefined}>
          <div className="lens-composer-frame-above">{above}<div ref={seat("above")} className="lens-composer-frame-seat" /></div>
          <div className="lens-composer-strip" data-live={activity.inFlight || activity.backgroundWork || undefined}>
            <div ref={seat("bar-left")} className="lens-composer-strip-left" />
            <div ref={seat("bar-right")} className="lens-composer-strip-right" />
          </div>
          <div ref={seat("drawer")} className="lens-composer-drawer" />
          {children}
        </div>
        <div className="lens-composer-under" data-small={small || undefined}>
          <div ref={seat("under-left")} />
          <div ref={seat("under-right")} />
        </div>
      </ActivityContext.Provider>
    </FrameContext.Provider>
  );
}

/** Whether something stands over the message box is told to the frame and to the chat as a mark. A rule that
 * looked into them for it (`:has`) would be asked again, with all of the chat, for every letter one writes. */
const HOLDS = [
  ":scope > .lens-composer-strip > * > *",
  ":scope > .lens-composer-frame-above > :not(.lens-composer-frame-seat, .lens-composer-auxbar-action-band, :empty)",
  ':scope > .lens-composer-frame-above > .lens-composer-auxbar-action-band > :not([data-empty="true"])',
  ":scope > .lens-composer-frame-above > .lens-composer-frame-seat > *",
].join();

function useBarRoom(small: boolean) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const frame = box.current;
    if (!frame) return;
    const chat = frame.closest(".lens-chat-shell-root");
    const bars = [frame.querySelector(":scope > .lens-composer-strip"), frame.nextElementSibling].filter((bar) => bar !== null);
    const look = () => {
      for (const bar of bars) bar.toggleAttribute("data-bare", bar.querySelector(":scope > * > *") === null);
      const holds = frame.querySelector(HOLDS) !== null;
      frame.toggleAttribute("data-holds", holds);
      // In a small chat the bar is there only while it has something to say, and nothing is kept free for it.
      chat?.toggleAttribute("data-bar-room", !holds && !small);
    };
    look();
    const moves = watchBoxMoves(frame);
    const watch = new MutationObserver((records) => {
      look();
      moves.changed(records);
    });
    for (const place of frame.querySelectorAll(":scope > .lens-composer-strip, :scope > .lens-composer-frame-above")) {
      watch.observe(place, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["data-empty"] });
    }
    // Only what comes and goes in the drawer and beside the line one writes on, not what is written.
    for (const place of frame.querySelectorAll(":scope > .lens-composer-drawer, :scope > .lens-composer-shell")) watch.observe(place, { childList: true, subtree: true });
    const under = new MutationObserver(look);
    for (const seat of frame.nextElementSibling?.children ?? []) under.observe(seat, { childList: true });
    return () => {
      moves.stop();
      watch.disconnect();
      under.disconnect();
      chat?.removeAttribute("data-bar-room");
    };
  }, [small]);
  return box;
}

function useSeatRefs(setSeats: (update: (seats: Frame["seats"]) => Frame["seats"]) => void) {
  const refs = useRef(new Map<Seat, (element: HTMLElement | null) => void>());
  return (seat: Seat) => {
    let ref = refs.current.get(seat);
    if (!ref) {
      ref = (element) => setSeats((seats) => ({ ...seats, [seat]: element }));
      refs.current.set(seat, ref);
    }
    return ref;
  };
}

/** Puts something the composer itself owns into a seat of the frame. */
export function ComposerSeat({ seat, children }: { seat: Seat; children: ReactNode }) {
  const element = useComposerFrame()?.seats[seat];
  return element ? createPortal(children, element) : null;
}

/** Everything registered for one place. */
export function ComposerPlace({ place }: { place: Place }) {
  const revision = useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  const small = useComposerFrame()?.small;
  // What the person has to press never hides behind the words one writes.
  const failed = useComposerActivity()?.stopPhase === "failed";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const chips = useMemo(() => listRegisteredChips(place), [place, revision]);
  const items = chips.map(({ chip, extension }) => chip.Render ? (
    <ItemBoundary key={`${extension.id}/${chip.id}`} name={`${extension.id}/${chip.id}`} draws={chip.Render}>
      <chip.Render chip={chip} extension={extension} />
    </ItemBoundary>
  ) : null);
  return place === "plus" || place === "model-menu" ? <>{items}</> : <ComposerSeat seat={place === "bar-left" && small && !failed ? "line" : place}>{items}</ComposerSeat>;
}

/** An item that cannot be drawn takes only itself away. */
class ItemBoundary extends Component<{ name: string; draws: unknown; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error) {
    console.error(`[composer] ${this.props.name} could not be drawn`, error);
  }
  componentDidUpdate(before: { draws: unknown }) {
    // Registered anew, by an update of its extension: it gets another try.
    if (this.state.failed && before.draws !== this.props.draws) this.setState({ failed: false });
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** One item's content under the bar, opened in place. */
export function useComposerDrawer(id: string) {
  const frame = useComposerFrame();
  const open = frame?.open === id;
  const setOpen = frame?.setOpen;
  const show = useCallback(() => setOpen?.(id), [id, setOpen]);
  const toggle = useCallback(() => setOpen?.(open ? null : id), [id, open, setOpen]);
  return {
    open, show, toggle,
    /** `keep`: stays alive while closed, so nothing typed or timed in it is lost. */
    draw: (content: ReactNode, keep = false) => open || keep
      ? <ComposerSeat seat="drawer"><div className="lens-composer-drawer-body" hidden={!open}>{content}</div></ComposerSeat> : null,
  };
}

const textOf = (value: unknown) => typeof value === "string" ? value.trim() : "";

/** What a tool step runs, in one line. Empty when it runs no command. */
export function commandOf(call: ToolCallChip): string {
  const command = call.params?.command ?? call.params?.cmd;
  return Array.isArray(command) ? command.map(textOf).filter(Boolean).join(" ") : textOf(command);
}

/** The commands that the current turn reports as running. */
export function runningCommands(rows: ChatContract["core"]["transcript"]["rows"], inFlight: boolean): string[] {
  const found: string[] = [];
  if (!inFlight) return found;
  for (let at = rows.length - 1; at >= 0; at--) {
    const row = rows[at]!;
    if (row.kind === "message" && row.role === "user") break;
    if (row.kind !== "tool_call_group") continue;
    for (const call of row.calls) {
      const command = call.status === "running" ? commandOf(call) : "";
      if (command) found.push(command);
    }
  }
  return found;
}

/** What the items around the box need from it. */
export type ComposerControls = Readonly<{
  /** Runs once the menu has closed and given the focus back. */
  afterMenu(action: () => void): void;
  focusText(): void;
  attach: Readonly<{ note: string; title: string; files: boolean; pick(): void }>;
  /** Null where it cannot be used now; undefined where the chat has none. */
  mention: (() => void) | null | undefined;
  channel: (() => void) | null;
  commands: (() => void) | null;
  /** Lets the message wait for the end of the turn; null when there is nothing to wait for. */
  later: (() => void) | null;
  terminal: ChatContract["core"]["composer"]["terminalDoor"] | null;
  runtimeMode: "headed" | "headless" | null;
  brief: Readonly<{ open: (() => void) | null; disabledReason: string | null }> | null;
  limits: Readonly<{ shown: boolean; open: boolean; setOpen(open: boolean): void }>;
  /** The model button with its menu. */
  model: ReactNode;
  openModel(): void;
  openPermissions(): void;
  project: Readonly<{ open: boolean; setOpen(open: boolean): void }>;
}>;

const ControlsContext = createContext<ComposerControls | null>(null);
export const ComposerControlsProvider = ControlsContext.Provider;
/** Null outside a framed composer. */
export const useComposerControls = () => useContext(ControlsContext);

/** A menu of the framed composer gives the focus back to the text, except after a press elsewhere. */
export function useBackToText() {
  const focusText = useComposerControls()?.focusText;
  const outside = useRef(false);
  if (!focusText) return {};
  return {
    onInteractOutside: () => { outside.current = true; },
    onCloseAutoFocus: (event: Event) => {
      const away = outside.current;
      outside.current = false;
      event.preventDefault();
      if (!away) focusText();
    },
  };
}
