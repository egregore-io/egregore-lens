// @vitest-environment jsdom
// Operator: "things sent through channels count as dms, that is
// wrong there should be a separate section for channels". The lane inbox
// keeps three kinds apart: direct messages to the agent, channel posts it
// received, and notifications (everything else Nexus delivers).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NexusConversationRow } from "./chatContract";
import { classifyBusBlock, inboxCounts, inboxItemsFromRows, inboxTabLabel, peekItems, type InboxReads } from "./laneInbox";
import { LaneInbox, useLaneInboxState } from "./LaneInboxPanel";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

const ME = "s_coordinator";
const tag = (attrs: Record<string, string>, body: string) =>
  `<nexus ${Object.entries(attrs).map(([key, value]) => `${key}="${value}"`).join(" ")}>${body}</nexus>`;
const DM = tag({ from: "inspector", kind: "agent", scope: "dm", id: "m_dm1", target: `dm:${ME}` }, "a direct message");
const POST = tag({ from: "Principal One", kind: "agent", scope: "thread", id: "m_ch1", target: "thread:Nexus", thread: "Nexus" }, "any way can I restart");
const POST2 = tag({ from: "maintainer", kind: "agent", scope: "thread", id: "m_ch2", target: "thread:Lens Team", thread: "Lens Team" }, "pin passed");
const NOTE = tag({ from: "pr-watch", kind: "notification", scope: "dm", id: "m_n1" }, "PR #32 passed");
const row = (key: string, body: string, when: number): NexusConversationRow =>
  ({ key, author: "Principal One", authorKind: "human", sessionId: ME, mine: true, when, body });
const ITEMS = inboxItemsFromRows([row("a", DM, 1_000), row("b", POST, 2_000), row("c", POST2, 3_000), row("d", NOTE, 4_000)]);
const READS: InboxReads = { since: 500, read: new Set(), dismissed: new Set() };

describe("three kinds", () => {
  it("a channel post is a channel post, never a DM; a DM is a DM; kind=notification decides first", () => {
    expect(classifyBusBlock({ kind: "agent", scope: "thread", thread: "Nexus" })).toBe("channel");
    expect(classifyBusBlock({ kind: "agent", scope: "", thread: "Nexus" })).toBe("channel");
    expect(classifyBusBlock({ kind: "agent", scope: "dm", thread: null })).toBe("dm");
    expect(classifyBusBlock({ kind: "notification", scope: "dm", thread: null })).toBe("notification");
    expect(ITEMS.map((item) => [item.id, item.category])).toEqual([
      ["m_dm1", "dm"], ["m_ch1", "channel"], ["m_ch2", "channel"], ["m_n1", "notification"],
    ]);
  });

  it("each kind has its own count, and the tab says so", () => {
    const counts = inboxCounts(ITEMS, READS);
    expect(counts).toMatchObject({ dms: 1, channels: 2, notifications: 1 });
    expect(inboxTabLabel(counts)).toBe("Inbox, 1 new DM, 2 new channel posts, 1 notification");
  });

  it("the peek shows the newest across the kinds", () => {
    expect(peekItems(ITEMS).map((item) => item.id)).toEqual(["m_n1", "m_ch2", "m_ch1"]);
  });
});

describe("the panel and the tab", () => {
  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    vi.stubGlobal("cancelAnimationFrame", () => {});
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function Harness() {
    const { state, setState } = useLaneInboxState();
    const [reads] = useState(READS);
    return (
      <div className="lens-chat-shell-root">
        <LaneInbox owner="coordinator" items={ITEMS} reads={reads} state={state} setState={setState}
          onRead={() => {}} onDismiss={() => {}} onReply={() => {}} onOpen={() => {}} onOpenLane={() => {}} />
      </div>
    );
  }

  it("the tab shows DMs, channel posts and notifications apart", () => {
    render(<Harness />);
    const tab = screen.getByRole("button", { name: /^Inbox/ });
    expect(tab.querySelector("[data-kind='dms']")!.textContent).toBe("1");
    expect(tab.querySelector("[data-kind='channels']")!.textContent).toBe("2");
    expect(tab.querySelector("[data-kind='notifications']")!.textContent).toBe("1");
  });

  it("has a Direct messages, a Channels and a Notifications tab, each holding only its kind", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /^Inbox/ }));
    const ids = () => [...screen.getByRole("list").querySelectorAll(".nx-inbox-row")].map((node) => node.getAttribute("data-item-id"));
    expect(screen.getAllByRole("tab").map((node) => node.textContent?.replace(/\d+$/, ""))).toEqual(["DMs", "Channels", "Notifications"]);
    expect(ids()).toEqual(["m_dm1"]);
    fireEvent.click(screen.getByRole("tab", { name: /Channels/ }));
    expect(ids()).toEqual(["m_ch2", "m_ch1"]);
    expect(screen.getByRole("list").querySelector("[data-item-id='m_ch1'] .nx-inbox-place")!.textContent).toBe("#Nexus");
    fireEvent.click(screen.getByRole("tab", { name: /Notifications/ }));
    expect(ids()).toEqual(["m_n1"]);
  });

  it("the peek marks each item's kind", () => {
    render(<Harness />);
    fireEvent.mouseEnter(screen.getByRole("button", { name: /^Inbox/ }));
    const peek = screen.getByTestId("nexus-inbox-peek");
    expect(peek.querySelector("[data-item-id='m_ch2'] .nx-inbox-place")!.textContent).toBe("#Lens Team");
    expect(peek.querySelector("[data-item-id='m_n1'] .nx-inbox-who")!.textContent).toBe("pr-watch");
    expect(peek.querySelector("[data-item-id='m_n1'] .nx-inbox-srcname")).toBeNull();
  });
});
