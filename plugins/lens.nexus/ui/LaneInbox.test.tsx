// @vitest-environment jsdom
// The floating lane inbox (card): the tab and its counts, the pulse,
// the quiet state, the hover peek, the panel (open, close, focus), its two
// tabs, an item shown whole with Reply and Open, held and failed deliveries,
// the narrow form, and a trace opening the inbox on its items.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LaneInbox, useLaneInboxState } from "./LaneInboxPanel";
import type { InboxItem, InboxReads } from "./laneInbox";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

const T0 = new Date(2026, 10, 25, 14, 0).getTime();
const minute = 60_000;

function message(id: string, from: string, at: number, extra: Partial<InboxItem> = {}): InboxItem {
  return {
    id, rowKey: `r_${id}`, from, kind: "agent", scope: "dm", thread: null, category: "dm",
    body: `${from} says ${id}`, when: T0 + at * minute, delivery: "delivered", ...extra,
    ...(extra.thread ? { category: "channel" as const } : {}),
  };
}

function notification(id: string, from: string, at: number, body: string, extra: Partial<InboxItem> = {}): InboxItem {
  return {
    id, rowKey: `r_${id}`, from, kind: "notification", scope: "dm", thread: null, category: "notification",
    body, when: T0 + at * minute, delivery: "delivered", ...extra,
  };
}

const FAILED = notification("m_fail", "nexus", 48,
  "Delivery to maintainer (s_6e6d) failed (contract_error): headed raw PTY did not show the pasted turn in its composer within 5s; refusing to send Enter.",
  { delivery: "failed", failure: { to: "maintainer", session: "s_6e6d", error: "contract_error", reason: "headed raw PTY did not show the pasted turn in its composer within 5s; refusing to send Enter." } });

const ITEMS: InboxItem[] = [
  message("m_implementer1", "Implementer", 49, { body: "T-221 | source passed" }),
  message("m_implementer2", "Implementer", 51, { body: "Early install-scope finding: the existing s1d install.sh restarts the Gateway" }),
  message("m_maintainer", "maintainer", 55, { body: "Never received the review request" }),
  message("m_inspector", "inspector", 56, { body: "Official c41b7476 **HELD** on three P1s" }),
  message("m_principal", "Principal One", 30, { scope: "thread", thread: "Nexus", body: "any way can I restart" }),
  notification("m_pr", "pr-watch", 58, "PR #32 Approvals: verify passed. 14 checks green"),
  notification("m_rem", "stale-check-reminder", 59, "Hourly reminder (set by Principal 2026-11-22): check for stale branches"),
  FAILED,
];

// Before the first sight nothing is new; Reviewer's first and Operator's are read.
const READS: InboxReads = { since: T0 + 40 * minute, read: new Set(["m_implementer1"]), dismissed: new Set() };

type HarnessProps = {
  items?: InboxItem[];
  reads?: InboxReads | null;
  width?: number;
  children?: ReactNode;
  landings?: ReadonlyMap<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handlers?: Partial<Record<"onRead" | "onDismiss" | "onReply" | "onOpen" | "onOpenLane" | "onShow", (...args: any[]) => void>>;
};

function Harness({ items = ITEMS, reads = READS, children, handlers = {}, landings }: HarnessProps) {
  const { state, setState } = useLaneInboxState();
  const [current, setCurrent] = useState(reads);
  useEffect(() => setCurrent(reads), [reads]);
  return (
    <div className="lens-chat-shell-root" data-testid="shell">
      <div className="lens-chat-shell-occlusion-top" />
      <>
        {children}
        <textarea aria-label="Prompt" />
        <input aria-label="Field" />
        <select aria-label="Choice"><option>a</option></select>
        <div data-testid="editable" contentEditable suppressContentEditableWarning tabIndex={0}>notes</div>
        <div className="cm-editor"><div className="cm-content" data-testid="cm-content" tabIndex={0}>code</div></div>
        <div role="dialog" aria-label="Other dialog"><button type="button">In a dialog</button></div>
        <button type="button" data-testid="mark" onClick={() => setCurrent(reads)}>refresh</button>
        <LaneInbox
          owner="coordinator"
          items={items}
          reads={current}
          state={state}
          setState={setState}
          onRead={handlers.onRead ?? ((ids: string[]) => setCurrent((previous) => previous && { ...previous, read: new Set([...previous.read, ...ids]) }))}
          onDismiss={handlers.onDismiss ?? vi.fn()}
          onReply={handlers.onReply ?? vi.fn()}
          onOpen={handlers.onOpen ?? vi.fn()}
          onOpenLane={handlers.onOpenLane ?? vi.fn()}
          landings={landings}
          onShowInConversation={handlers.onShow}
          now={() => T0 + 62 * minute}
        />
      </>
      <div className="lens-chat-shell-bottom-chrome"><div className="lens-chat-shell-bottom-chrome-inner"><textarea aria-label="Composer" /></div></div>
    </div>
  );
}

let width = 900;
beforeEach(() => {
  width = 900;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("fake-row")) {
      return { x: 100, y: 300, top: 300, left: 100, right: 600, bottom: 340, width: 500, height: 40, toJSON: () => ({}) } as DOMRect;
    }
    const isShell = this.classList.contains("lens-chat-shell-root") || this.hasAttribute("data-lens-copilot-messages");
    return { x: 0, y: 0, top: 0, left: 0, bottom: isShell ? 800 : 0, right: isShell ? width : 0,
      width: isShell ? width : 0, height: isShell ? 800 : 0, toJSON: () => ({}) } as DOMRect;
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const tab = () => screen.getByRole("button", { name: /^Inbox/ });

it("a new message fades in, and the ones below glide to make room", () => {
  const moves: { item?: string; from: Keyframe; duration: unknown }[] = [];
  Element.prototype.animate = function (this: Element, frames: Keyframe[], timing: KeyframeAnimationOptions) {
    moves.push({ item: (this as HTMLElement).dataset.item, from: frames[0], duration: timing.duration });
    return { cancel: vi.fn(), pause: vi.fn(), play: vi.fn() } as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const at = [...document.querySelectorAll(".nx-inbox-group > *")].indexOf(this);
    return new DOMRect(0, Math.max(0, at) * 40, width, at < 0 ? 800 : 40);
  });
  try {
    const { rerender } = render(<Harness />);
    fireEvent.click(tab());
    moves.length = 0;
    rerender(<Harness items={[...ITEMS, message("m_newest", "Implementer", 61)]} />);
    expect(moves.find(({ item }) => item === "m_newest")!.from).toEqual({ opacity: 0 });
    expect(moves.find(({ item }) => item === "m_maintainer")).toMatchObject({ from: { translate: "0px -40px" }, duration: 240 });
  } finally {
    Reflect.deleteProperty(Element.prototype, "animate");
  }
});

describe("the tab", () => {
  it("shows new DMs, channel posts and notifications apart, and a red dot for a failed delivery", () => {
    render(<Harness />);
    expect(tab().getAttribute("aria-label")).toBe("Inbox, 3 new DMs, 3 notifications, 1 failed delivery");
    expect(tab().querySelector("[data-kind='dms'] b")!.textContent).toBe("3");
    expect(tab().querySelector("[data-kind='notifications']")!.textContent).toBe("3");
    expect(tab().querySelector("[data-kind='notifications'] .nx-inbox-alert")).not.toBeNull();
    expect(tab().getAttribute("aria-keyshortcuts")).toBe("Alt+I");
  });

  it("is quiet when nothing is new: a dim icon, no numbers, the failed delivery's dot kept", () => {
    render(<Harness reads={{ since: T0 + 90 * minute, read: new Set(), dismissed: new Set() }} />);
    expect(tab().dataset.quiet).toBe("true");
    expect(tab().textContent).toBe("");
    expect(tab().querySelector(".nx-inbox-alert")).not.toBeNull();
    expect(tab().getAttribute("aria-label")).toBe("Inbox, nothing new, 1 failed delivery");
  });

  it("is quiet with no dot when nothing is new and nothing failed", () => {
    render(<Harness reads={{ since: T0 + 90 * minute, read: new Set(), dismissed: new Set(["m_fail"]) }} />);
    expect(tab().querySelector(".nx-inbox-alert")).toBeNull();
  });

  it("pulses for a new message only, never for a notification", () => {
    const { rerender } = render(<Harness items={ITEMS} />);
    expect(tab().querySelector(".nx-inbox-pulse")).toBeNull();
    rerender(<Harness items={[...ITEMS, notification("m_pr2", "pr-watch", 61, "PR #33")]} />);
    expect(tab().querySelector(".nx-inbox-pulse")).toBeNull();
    rerender(<Harness items={[...ITEMS, notification("m_pr2", "pr-watch", 61, "PR #33"), message("m_new", "scribe", 61)]} />);
    expect(tab().querySelector(".nx-inbox-pulse")).not.toBeNull();
  });

  it("shows held messages in amber beside the new ones", () => {
    const held = message("m_held", "Principal One", 61, { delivery: "held", heldSince: T0 + 61 * minute, thread: "Nexus", scope: "thread", rowKey: null });
    render(<Harness items={[...ITEMS, held]} />);
    expect(tab().querySelector("[data-kind='held']")!.textContent).toBe("1");
    expect(tab().getAttribute("aria-label")).toContain("1 held");
  });
});

describe("before the read state is known", () => {
  it("the tab shows no count, only a neutral loading state, and does not pulse when it arrives", () => {
    const { rerender } = render(<Harness reads={null} />);
    expect(tab().dataset.loading).toBe("true");
    expect(tab().textContent).toBe("");
    expect(tab().getAttribute("aria-label")).toBe("Inbox, loading");
    rerender(<Harness reads={READS} items={[...ITEMS, message("m_late", "scribe", 61)]} />);
    expect(tab().querySelector(".nx-inbox-pulse")).toBeNull();
  });
});

describe("the peek", () => {
  it("can dismiss the preview or use its inbox action without selecting a message", () => {
    const onRead = vi.fn();
    render(<Harness handlers={{ onRead }} />);
    fireEvent.mouseEnter(tab());
    fireEvent.click(screen.getByRole("button", { name: "Dismiss inbox preview" }));
    expect(screen.queryByTestId("nexus-inbox-peek")).toBeNull();
    expect(onRead).not.toHaveBeenCalled();
    fireEvent.mouseEnter(tab());
    fireEvent.click(screen.getByRole("button", { name: "Open inbox" }));
    expect(screen.getByTestId("nexus-inbox-panel")).toBeTruthy();
    expect(screen.queryByTestId("nexus-inbox-peek")).toBeNull();
  });

  it("hovering shows the newest three across the kinds and a line for notifications, and marks nothing", () => {
    const onRead = vi.fn();
    render(<Harness handlers={{ onRead }} />);
    fireEvent.mouseEnter(tab());
    const peek = screen.getByTestId("nexus-inbox-peek");
    const rows = [...peek.querySelectorAll(".nx-inbox-row")].map((row) => row.getAttribute("data-item-id"));
    expect(rows).toEqual(["m_rem", "m_pr", "m_inspector"]);
    expect(peek.textContent).toContain("3 notifications");
    expect(peek.textContent).toContain("1 not delivered");
    expect(onRead).not.toHaveBeenCalled();
  });

  it("closes a moment after the pointer leaves, and stays while it is on the peek", () => {
    vi.useFakeTimers();
    render(<Harness />);
    fireEvent.mouseEnter(tab());
    fireEvent.mouseLeave(tab());
    fireEvent.mouseEnter(screen.getByTestId("nexus-inbox-peek"));
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.queryByTestId("nexus-inbox-peek")).not.toBeNull();
    fireEvent.mouseLeave(screen.getByTestId("nexus-inbox-peek"));
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.queryByTestId("nexus-inbox-peek")).toBeNull();
  });

  it("clicking a peeked message opens the inbox on it", () => {
    render(<Harness />);
    fireEvent.mouseEnter(tab());
    fireEvent.click(screen.getByTestId("nexus-inbox-peek").querySelector("[data-item-id='m_inspector']")!);
    expect(screen.getByTestId("nexus-inbox-detail").textContent).toContain("Official c41b7476");
  });
});

describe("the panel", () => {
  it("opens on click over a scrim that stops above the composer; focus moves in and returns on Esc", () => {
    render(<Harness />);
    tab().focus();
    fireEvent.click(tab());
    const panel = screen.getByRole("dialog", { name: "coordinator's inbox" });
    expect(screen.getByTestId("nexus-inbox-scrim")).toBeTruthy();
    expect(panel.contains(document.activeElement)).toBe(true);
    expect(screen.getByTestId("nexus-lane-inbox").querySelector<HTMLButtonElement>(".nx-inbox-tab")!.hidden).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "coordinator's inbox" })).toBeNull();
    expect(document.activeElement).toBe(tab());
  });

  it("a click outside (on the dimmed conversation) closes it; the composer stays usable", () => {
    render(<Harness />);
    fireEvent.click(tab());
    screen.getByRole("textbox", { name: "Composer" }).focus();
    expect(screen.getByRole("dialog", { name: "coordinator's inbox" })).toBeTruthy();
    fireEvent.mouseDown(screen.getByTestId("nexus-inbox-scrim"));
    expect(screen.queryByRole("dialog", { name: "coordinator's inbox" })).toBeNull();
  });

  it("Alt+I opens and closes it from the lane, the tab or the panel", () => {
    render(<Harness />);
    const lane = screen.getByTestId("shell");
    fireEvent.keyDown(lane, { key: "i", code: "KeyI", altKey: true });
    expect(screen.getByRole("dialog", { name: "coordinator's inbox" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "i", code: "KeyI", altKey: true });
    expect(screen.queryByRole("dialog", { name: "coordinator's inbox" })).toBeNull();
  });

  // Reviewer probe L1 (2d574538): Alt+I was taken in the capture phase from
  // wherever focus was. Typing places keep their keys.
  it.each([
    ["the composer", () => screen.getByRole("textbox", { name: "Composer" })],
    ["an input", () => screen.getByRole("textbox", { name: "Field" })],
    ["a select", () => screen.getByRole("combobox", { name: "Choice" })],
    ["a contenteditable editor", () => screen.getByTestId("editable")],
    ["an editor surface", () => screen.getByTestId("cm-content")],
    ["another dialog", () => screen.getByRole("button", { name: "In a dialog" })],
  ])("Alt+I typed in %s is left alone: no inbox, the key not taken", (_label, target) => {
    render(<Harness />);
    const event = new KeyboardEvent("keydown", { key: "i", code: "KeyI", altKey: true, bubbles: true, cancelable: true });
    target().dispatchEvent(event);
    expect(screen.queryByRole("dialog", { name: "coordinator's inbox" })).toBeNull();
    expect(event.defaultPrevented).toBe(false);
  });

  it("Esc pressed in the composer, an editor or another dialog never closes the inbox or is swallowed", () => {
    render(<Harness />);
    fireEvent.click(tab());
    for (const target of [
      screen.getByRole("textbox", { name: "Composer" }),
      screen.getByTestId("cm-content"),
      screen.getByRole("button", { name: "In a dialog" }),
    ]) {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      expect(screen.getByRole("dialog", { name: "coordinator's inbox" })).toBeTruthy();
      expect(event.defaultPrevented).toBe(false);
    }
  });

  it("DMs holds the direct messages, Channels the channel posts, Notifications everything else", () => {
    render(<Harness />);
    fireEvent.click(tab());
    const ids = () => [...screen.getByRole("list").querySelectorAll(".nx-inbox-row")].map((row) => row.getAttribute("data-item-id"));
    expect(ids()).toEqual(["m_inspector", "m_maintainer", "m_implementer2", "m_implementer1"]);
    fireEvent.click(screen.getByRole("tab", { name: /Channels/ }));
    expect(ids()).toEqual(["m_principal"]);
    fireEvent.click(screen.getByRole("tab", { name: /Notifications/ }));
    expect(ids()).toEqual(["m_fail", "m_rem", "m_pr"]);
    // The failed delivery is pinned under "Needs you".
    expect(screen.getByText("Needs you")).toBeTruthy();
  });

  it("the arrow keys move and switch tabs; selecting shows the item whole and marks it read", () => {
    const onRead = vi.fn();
    render(<Harness handlers={{ onRead }} />);
    fireEvent.click(tab());
    // Opening selects the newest message and reads it.
    expect(onRead).toHaveBeenLastCalledWith(["m_inspector"]);
    const detail = () => screen.getByTestId("nexus-inbox-detail");
    expect(detail().textContent).toContain("Official c41b7476");
    expect(detail().textContent).toContain("DM to coordinator");
    expect(detail().textContent).toContain("delivered");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(detail().textContent).toContain("Never received the review request");
    expect(onRead).toHaveBeenLastCalledWith(["m_maintainer"]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: /Channels/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(screen.getByRole("dialog", { name: "coordinator's inbox" }), { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: /Notifications/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(screen.getByRole("dialog", { name: "coordinator's inbox" }), { key: "ArrowLeft" });
    fireEvent.keyDown(screen.getByRole("dialog", { name: "coordinator's inbox" }), { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: /DMs/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("Reply and Open act on the selected message, by button or by R and O", () => {
    const onReply = vi.fn();
    const onOpen = vi.fn();
    render(<Harness handlers={{ onReply, onOpen }} />);
    fireEvent.click(tab());
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(onReply).toHaveBeenLastCalledWith(expect.objectContaining({ id: "m_inspector" }));
    fireEvent.click(screen.getByRole("button", { name: "Open DM with inspector" }));
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ id: "m_inspector" }));
    fireEvent.click(screen.getByRole("tab", { name: /Channels/ }));
    fireEvent.click(screen.getByRole("list").querySelector("[data-item-id='m_principal']")!);
    expect(screen.getByRole("button", { name: "Open #Nexus" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "r" });
    expect(onReply).toHaveBeenLastCalledWith(expect.objectContaining({ id: "m_principal" }));
    fireEvent.keyDown(document.activeElement!, { key: "o" });
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ id: "m_principal" }));
  });

  it("new, read, held and failed are told apart", () => {
    const held = message("m_held", "Principal One", 61, { delivery: "held", heldSince: T0 + 61 * minute, thread: "Nexus", scope: "thread", rowKey: null });
    render(<Harness items={[...ITEMS, held]} handlers={{ onRead: vi.fn() }} />);
    fireEvent.click(tab());
    const row = (id: string) => screen.getByRole("dialog", { name: "coordinator's inbox" }).querySelector<HTMLElement>(`[data-item-id='${id}']`)!;
    expect(row("m_maintainer").dataset.new).toBe("true");
    expect(row("m_implementer1").dataset.new).toBeUndefined();
    fireEvent.click(screen.getByRole("tab", { name: /Channels/ }));
    expect(row("m_held").dataset.delivery).toBe("held");
    expect(row("m_held").querySelector(".nx-inbox-when")!.textContent).toBe("1m");
    expect(row("m_held").querySelector(".nx-inbox-av-wait")).not.toBeNull();
    expect(screen.getByText("Held · coordinator is busy, delivered when the turn ends")).toBeTruthy();
    fireEvent.click(row("m_held"));
    expect(screen.getByTestId("nexus-inbox-detail").textContent).toContain("held 1m, coordinator is busy");
    fireEvent.click(screen.getByRole("tab", { name: /Notifications/ }));
    expect(row("m_fail").dataset.delivery).toBe("failed");
    expect(row("m_fail").querySelector(".nx-inbox-pill[data-tone='danger']")!.textContent).toBe("not delivered");
  });

  it("a failed delivery shows why, to whom, its error and session; Dismiss and the recipient's lane", () => {
    const onDismiss = vi.fn();
    const onOpenLane = vi.fn();
    render(<Harness handlers={{ onDismiss, onOpenLane }} />);
    fireEvent.click(tab());
    fireEvent.click(screen.getByRole("tab", { name: /Notifications/ }));
    const detail = screen.getByTestId("nexus-inbox-detail");
    expect(detail.textContent).toContain("Delivery to maintainer failed");
    expect(detail.textContent).toContain("refusing to send Enter");
    expect(within(detail).getByText("contract_error")).toBeTruthy();
    expect(within(detail).getByText("s_6e6d")).toBeTruthy();
    fireEvent.click(within(detail).getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledWith("m_fail");
    fireEvent.click(within(detail).getByRole("button", { name: "Open maintainer's lane" }));
    expect(onOpenLane).toHaveBeenCalledWith("maintainer");
  });
});

describe("times", () => {
  it("each row and the selected item show the Gateway's time, relative, exact on hover; an undated message shows none", () => {
    const now = T0 + 62 * minute;
    const items = [
      message("m_a", "inspector", 56, { created: now - 6 * minute }),
      message("m_b", "maintainer", 55, { created: null }),
      notification("m_n", "pr-watch", 58, "PR #32", { created: null }),
    ];
    render(<Harness items={items} />);
    fireEvent.click(tab());
    const row = (id: string) => screen.getByRole("dialog", { name: "coordinator's inbox" }).querySelector<HTMLElement>(`[data-item-id='${id}'] .nx-inbox-when`);
    expect(row("m_a")!.textContent).toBe("6m");
    expect(row("m_a")!.getAttribute("title")).toMatch(/2026/);
    expect(row("m_b")).toBeNull();
    const detail = screen.getByTestId("nexus-inbox-detail");
    expect(detail.querySelector("time")!.textContent).toBe("6m");
    expect(detail.querySelector("time")!.getAttribute("title")).toMatch(/2026/);
    fireEvent.click(screen.getByRole("tab", { name: /Notifications/ }));
    // A notification the Gateway could not date: no time, never the time Lens received it.
    expect(row("m_n")).toBeNull();
  });
});

describe("a narrow lane", () => {
  it("drops the tab's second count, keeps its dot; the list takes the lane and an item replaces it", () => {
    width = 340;
    render(<Harness />);
    expect(screen.getByTestId("nexus-lane-inbox").dataset.narrow).toBe("true");
    expect(tab().querySelector("[data-kind='notifications']")!.textContent).toBe("");
    expect(tab().querySelector(".nx-inbox-alert")).not.toBeNull();
    fireEvent.click(tab());
    expect(screen.getByRole("dialog", { name: "coordinator's inbox" }).dataset.mode).toBe("list");
    expect(screen.queryByTestId("nexus-inbox-detail")).toBeNull();
    fireEvent.click(screen.getByRole("list").querySelector("[data-item-id='m_implementer2']")!);
    expect(screen.getByRole("dialog", { name: "coordinator's inbox" }).dataset.mode).toBe("item");
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to the list" }));
    expect(screen.getByRole("list")).toBeTruthy();
  });
});

describe("the quiet mark beside the conversation", () => {
  // A drawn message row (its marker has no box; its child is measured).
  const Chat = ({ children }: { children: ReactNode }) => <div data-lens-copilot-messages=""><div className="lens-copilot__column">{children}</div></div>;
  function Row() {
    return <Chat><div className="lens-chat-row" data-chat-row-id="row_b"><div className="fake-row">I am on it.</div></div></Chat>;
  }
  const landings = new Map([["r_m_maintainer", "row_b"], ["r_m_implementer2", "row_b"]]);

  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
      return (this.classList.contains("fake-row") ? [{}] : []) as unknown as DOMRectList;
    });
  });

  it("sits in the gutter right of the row it arrived at, adds no row, and shows a tiny count for more than one", () => {
    render(<Harness landings={landings}><Row /></Harness>);
    const mark = screen.getByTestId("nexus-inbox-mark");
    expect(mark.getAttribute("aria-label")).toBe("coordinator received 2 DMs here. Open in the inbox.");
    expect(parseFloat(mark.style.left)).toBeGreaterThanOrEqual(600);
    expect(parseFloat(mark.style.left)).toBeLessThan(900 - 12);
    expect(parseFloat(mark.style.top)).toBeGreaterThanOrEqual(300);
    expect(mark.querySelector(".nx-inbox-mark-n")!.textContent).toBe("2");
    expect(mark.textContent).not.toMatch(/PM|AM/);
    // An overlay of the inbox, never a conversation row.
    expect(mark.closest("[data-chat-row-id]")).toBeNull();
  });

  it("stands once at a line of work that both rows are told in", () => {
    const apart = new Map([["r_m_maintainer", "row_a"], ["r_m_implementer2", "row_b"]]);
    render(<Harness landings={apart}><Chat><div className="fake-row" data-chat-row-ids="row_a row_b">Read 2 files</div></Chat></Harness>);
    expect(screen.getAllByTestId("nexus-inbox-mark")).toHaveLength(1);
    expect(screen.getByTestId("nexus-inbox-mark").querySelector(".nx-inbox-mark-n")!.textContent).toBe("2");
  });

  it("hover peeks inside the gutter, never over the text beside it; a click opens the inbox at that item", () => {
    render(<Harness landings={landings}><Row /></Harness>);
    const mark = screen.getByTestId("nexus-inbox-mark");
    fireEvent.mouseEnter(mark);
    const peek = screen.getByRole("tooltip");
    expect(parseFloat(peek.style.left)).toBeGreaterThanOrEqual(600);
    expect(parseFloat(peek.style.left) + parseFloat(peek.style.width)).toBeLessThanOrEqual(900 - 12);
    expect(peek.textContent).toContain("maintainer");
    expect(peek.textContent).toContain("Never received the review request");
    fireEvent.click(mark);
    expect(screen.getByTestId("nexus-inbox-detail").textContent).toContain("Never received the review request");
  });

  it("shows inline code (and references) in the gutter peek and the list as elsewhere, never literal backticks or markup", () => {
    const items = ITEMS.map((item) => (item.id === "m_maintainer"
      ? { ...item, body: "Merged `c41b7476` for `T-242` <img src=x onerror=\"window.__pwned=1\">" }
      : item));
    render(<Harness items={items} landings={landings}><Row /></Harness>);
    fireEvent.mouseEnter(screen.getByTestId("nexus-inbox-mark"));
    const peek = screen.getByRole("tooltip");
    expect(peek.textContent).not.toContain("`");
    expect([...peek.querySelectorAll("code")].map((code) => code.textContent)).toContain("c41b7476");
    expect(peek.querySelector("img")).toBeNull();
    fireEvent.mouseLeave(screen.getByTestId("nexus-inbox-mark"));
    fireEvent.click(tab());
    const row = screen.getByRole("list").querySelector("[data-item-id='m_maintainer']")!;
    expect(row.textContent).not.toContain("`");
    expect(row.querySelector("code")?.textContent).toBe("c41b7476");
    expect(row.querySelector("img")).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it("goes along with its row in what the chat scrolls, and asks nothing of the page for that", () => {
    render(<Harness landings={landings}><Row /></Harness>);
    const mark = screen.getByTestId("nexus-inbox-mark");
    const chat = document.querySelector("[data-lens-copilot-messages]")!;
    expect(mark.parentElement).toBe(chat);
    const asked = vi.spyOn(Element.prototype, "getBoundingClientRect");
    const looked = vi.spyOn(Element.prototype, "querySelectorAll");
    asked.mockClear();
    looked.mockClear();
    for (let n = 0; n < 20; n += 1) fireEvent.scroll(chat);
    expect(asked).not.toHaveBeenCalled();
    expect(looked).not.toHaveBeenCalled();
  });

  it("toggles the marks of an open chat without closing its inbox", async () => {
    render(<Harness landings={landings}><Row /></Harness>);
    const root = document.documentElement;
    expect(screen.getByTestId("nexus-inbox-mark")).toBeTruthy();
    try {
      root.dataset.chatSenders = "false";
      await waitFor(() => expect(screen.queryByTestId("nexus-inbox-mark")).toBeNull());
      fireEvent.click(tab());
      expect(screen.getByRole("list")).toBeTruthy();
      root.dataset.chatSenders = "true";
      await screen.findByTestId("nexus-inbox-mark");
      expect(screen.getByRole("list")).toBeTruthy();
    } finally {
      delete root.dataset.chatSenders;
    }
  });

  it("switched off in Appearance it does nothing at all, and the inbox stays", () => {
    document.documentElement.dataset.chatSenders = "false";
    try {
      const listens = vi.spyOn(MutationObserver.prototype, "observe");
      render(<Harness landings={landings}><Row /></Harness>);
      expect(screen.queryByTestId("nexus-inbox-mark")).toBeNull();
      const chat = document.querySelector("[data-lens-copilot-messages]")!;
      expect(listens.mock.calls.some(([node]) => node instanceof Element && (node === chat || chat.contains(node)))).toBe(false);
      expect(tab()).toBeTruthy();
    } finally {
      delete document.documentElement.dataset.chatSenders;
    }
  });

  it("is hidden in a lane with no gutter for it", () => {
    width = 610;
    render(<Harness landings={landings}><Row /></Harness>);
    expect(screen.queryByTestId("nexus-inbox-mark")).toBeNull();
  });

  it("the selected item can show where it arrived in the conversation", () => {
    const onShow = vi.fn();
    render(<Harness landings={landings} handlers={{ onShow }}><Row /></Harness>);
    fireEvent.click(tab());
    fireEvent.click(screen.getByRole("list").querySelector("[data-item-id='m_maintainer']")!);
    fireEvent.click(screen.getByRole("button", { name: "Show in conversation" }));
    expect(onShow).toHaveBeenCalledWith(expect.objectContaining({ id: "m_maintainer" }));
  });

  it("moves tab focus with ArrowRight, ArrowLeft, Home and End across inbox tabs", () => {
    render(<Harness />);
    fireEvent.click(tab());
    const dmTab = screen.getByRole("tab", { name: /Direct messages/ });
    const channelsTab = screen.getByRole("tab", { name: /Channels/ });
    const notificationsTab = screen.getByRole("tab", { name: /Notifications/ });

    dmTab.focus();
    fireEvent.keyDown(dmTab, { key: "ArrowRight" });
    expect(channelsTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(channelsTab);

    fireEvent.keyDown(channelsTab, { key: "End" });
    expect(notificationsTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(notificationsTab);

    fireEvent.keyDown(notificationsTab, { key: "Home" });
    expect(dmTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(dmTab);
  });
});
