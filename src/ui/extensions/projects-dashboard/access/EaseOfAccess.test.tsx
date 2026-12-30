// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_NEEDS_YOU_NOTIFY_EVENT, LENS_NEEDS_YOU_REFRESH_EVENT } from "@/lib/protocol";
import type { WaitingAgentRequest } from "@/ports/attention";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import type { NeedsYouItem } from "@/runtime/types/projects";
import { registerAgentReach, type AgentNotice, type AgentReach, type ReachableAgent } from "@/stores/workbench/agentReach";
import { leaveChatPlace, readChatPlace, returnFromChat } from "@/stores/workbench/chatPlace";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { setActiveViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import { setOsWindows, type PublishedSurface } from "@/stores/workbench/windows/osWindows";
import { resetAgentPeekDraftsForTests } from "@/ui/features/references/chips/agentPeekDrafts";
import type { AgentPeekLiveState } from "@/ui/features/references/references";
import { publishSurfaceHeader, resetSurfaceHeadersForTest } from "@/ui/workbench/frame/surfaceHeader";
import { createDefaultLayout, createIdFactory, maximizeSurface, openSurface } from "@/ui/workbench/protocol";

const navigation = vi.hoisted(() => ({ to: vi.fn(), back: vi.fn() }));
vi.mock("@/stores/workbench/navigation/NavigationProvider", async (original) => ({ ...await original<object>(), useNavigation: () => navigation }));

import { EaseOfAccess } from "./EaseOfAccess";
import { FAINT_AFTER_MS, GONE_AFTER_MS } from "./useStepsBack";

const T0 = Date.UTC(2026, 5, 16, 8, 0, 0);
const item = (id: string, extra: Partial<NeedsYouItem> = {}): NeedsYouItem => ({
  id, ref: id, type: "action", status: "open", project_id: "lens", project_name: "Lens", agent_id: "a_scout", agent_name: "scout",
  reason: `Reason ${id}`, detail: `Because of ${id}`, link: "", dedupe_key: id, version_key: "", created_at: T0 - 60_000, updated_at: T0, revision: 1,
  request_count: 1, resolved_at: null, resolved_by: null, resolution_reason: "", decision: null, conversation: null,
  action: { action_kind: "command", command: "make install", cwd: null, sign_in_url: null, link: "" }, metadata: {}, ...extra,
});
const agent = (name: string, extra: Partial<ReachableAgent> = {}): ReachableAgent =>
  ({ key: `a_${name}`, seat: "s1", name, agentId: `a_${name}`, seed: name, working: false, offline: false, state: "Idle", ...extra });
const EVERYBODY = [agent("scout", { working: true, state: "Working" }), agent("mason"), agent("tiler"), agent("glazier"), agent("roofer", { offline: true, state: "Offline" })];

let open: NeedsYouItem[];
let notices: readonly AgentNotice[];
const noticeListeners = new Set<() => void>();
const tellOf = (next: readonly AgentNotice[]) => act(() => { notices = next; noticeListeners.forEach((listener) => listener()); });
const send = vi.fn(async (_text: string, _files?: readonly unknown[]) => {});
const openChat = vi.fn((_key: string) => true);
const dockChat = vi.fn<AgentReach["dockChat"]>(() => true);
let chat: AgentPeekLiveState;
const reach: AgentReach = {
  useAgents: () => ({ agents: EVERYBODY, recent: ["a_mason", "a_tiler", "a_glazier"] }),
  openSession: () => ({ getSnapshot: () => chat, subscribe: () => () => {} }),
  openChat,
  dockChat,
  notices: {
    getSnapshot: () => notices,
    subscribe: (listener) => { noticeListeners.add(listener); return () => { noticeListeners.delete(listener); }; },
    dismiss: (keys) => { notices = notices.filter(({ key }) => !keys.includes(key)); noticeListeners.forEach((listener) => listener()); },
  },
};
let layout!: ReturnType<typeof useLayoutPort>;
function Watch() { layout = useLayoutPort(); return null; }

/** The window: a mock-up that fills it over the chat with one agent, or that chat itself. */
function Window({ covered, requests = [] }: { covered: boolean; requests?: WaitingAgentRequest[] }) {
  const ids = createIdFactory();
  const talk = openSurface(createDefaultLayout(ids), {
    kind: "extension", extensionId: "lens.nexus", extensionSurfaceId: "nexus-conversation", presentation: "chat", title: "scout",
    params: { target: "scout", agentId: "a_scout" }, regionAffinity: "right", placement: "tab",
  }, ids);
  const drawing = openSurface(talk.state, { kind: "mockups", title: "Mock-ups", regionAffinity: "right", placement: "tab" }, ids);
  const state = covered ? maximizeSurface(drawing.state, drawing.surfaceId) : talk.state;
  if (covered) publishSurfaceHeader(drawing.surfaceId, { identity: { title: "garden-wall" }, link: "/work/garden-wall.html" });
  const runtime = createTestRuntime({ windows: { getPathForFile: (file: File) => `/work/${file.name}` } as never, actionItems: {
    listNeedsYou: async () => ({ items: open, counts: { total: open.length, decision: 0, conversation: 0, action: open.length }, has_more: false, limit: 50 }),
    resolveNeedsYou: async ({ id }: { id?: string }) => {
      open = open.filter((entry) => entry.id !== id);
      return { cleared: true, item: null, verification: null, agent_notified: true, agent_notify_error: null };
    },
  } as never });
  return <LensRuntimeProvider runtime={runtime}><WorkbenchEngineProvider><LayoutStoreProvider ephemeral initialLayout={state}>
    <Watch /><EaseOfAccess popout requests={requests} />
  </LayoutStoreProvider></WorkbenchEngineProvider></LensRuntimeProvider>;
}
const button = () => document.querySelector<HTMLButtonElement>(".lens-access-button");
const corner = () => document.querySelector<HTMLElement>(".lens-access");
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(20); });
const escape = () => act(() => void (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: T0 });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  open = [];
  notices = [];
  chat = { name: "scout", state: "idle", messages: [{ id: "1", mine: false, author: "scout", body: "The wall stands." }], canSend: true, send };
  localStorage.clear();
  send.mockClear();
  openChat.mockClear();
  dockChat.mockClear();
  setActiveViewSlotLocks({});
});
let stop: () => void;
beforeEach(() => { stop = registerAgentReach(reach); });
afterEach(() => {
  cleanup();
  stop();
  leaveChatPlace();
  resetAgentPeekDraftsForTests();
  resetSurfaceHeadersForTest();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("when it is there", () => {
  it("is not there without a reason", async () => {
    render(<Window covered={false} />);
    await settle();
    expect(button()).toBeNull();
  });

  it("comes when something needs the person, and goes with it", async () => {
    open = [item("one"), item("two")];
    render(<Window covered={false} />);
    await waitFor(() => expect(button()?.getAttribute("aria-label")).toBe("2 need you"));
    open = [];
    act(() => void window.dispatchEvent(new CustomEvent(LENS_NEEDS_YOU_REFRESH_EVENT, { detail: {} })));
    await waitFor(() => expect(button()).toBeNull());
  });

  it("gets faint and stays, over a mock-up and while something waits", async () => {
    const { unmount } = render(<Window covered />);
    await settle();
    expect(corner()!.dataset.looked).toBe("there");
    act(() => void vi.advanceTimersByTime(FAINT_AFTER_MS + 50));
    expect(corner()!.dataset.looked).toBe("faint");
    act(() => void vi.advanceTimersByTime(GONE_AFTER_MS));
    expect(corner()!.dataset.looked).toBe("faint");
    act(() => void window.dispatchEvent(new MouseEvent("pointermove", { clientX: window.innerWidth - 60, clientY: window.innerHeight - 60 })));
    expect(corner()!.dataset.looked).toBe("there");
    unmount();
    open = [item("one")];
    render(<Window covered={false} />);
    await waitFor(() => expect(button()).toBeTruthy());
    act(() => void vi.advanceTimersByTime(GONE_AFTER_MS * 2));
    expect(corner()!.dataset.looked).toBe("faint");
  });
});

describe("needs you", () => {
  it("opens the only card at once, and the list where there are more", async () => {
    open = [item("one")];
    const { unmount } = render(<Window covered={false} />);
    await waitFor(() => expect(button()).toBeTruthy());
    fireEvent.click(button()!);
    const card = await screen.findByRole("dialog", { name: "Needs you" });
    expect(within(card).getByRole("heading", { name: "Reason one" })).toBeTruthy();
    expect(within(card).getByText("Because of one")).toBeTruthy();
    unmount();
    open = [item("one"), item("two", { created_at: T0 - 120_000 })];
    render(<Window covered={false} />);
    await waitFor(() => expect(button()?.getAttribute("aria-label")).toBe("2 need you"));
    fireEvent.click(button()!);
    const rows = within(await screen.findByRole("list", { name: "Needs you" })).getAllByRole("button");
    expect(rows.map((row) => row.querySelector("b")!.textContent)).toEqual(["Reason two", "Reason one"]);
  });

  it("goes back one step for each Escape and gives the focus back", async () => {
    open = [item("one"), item("two")];
    render(<Window covered />);
    await waitFor(() => expect(button()?.getAttribute("aria-label")).toBe("2 need you"));
    button()!.focus();
    fireEvent.click(button()!);
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /Write to scout/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Needs you, 2" }));
    fireEvent.click(within(screen.getByRole("list", { name: "Needs you" })).getAllByRole("button")[0]!);
    expect(screen.getByRole("heading", { name: "Reason one" })).toBeTruthy();
    escape();
    expect(screen.getByRole("list", { name: "Needs you" })).toBeTruthy();
    escape();
    expect(screen.getByRole("menu")).toBeTruthy();
    escape();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it("answers in the card, and folds when nothing is left", async () => {
    open = [item("one")];
    render(<Window covered={false} />);
    await waitFor(() => expect(button()).toBeTruthy());
    fireEvent.click(button()!);
    fireEvent.click(await screen.findByRole("button", { name: "Done" }));
    expect(await screen.findByText("Done, not checked")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    await waitFor(() => expect(corner()).toBeNull());
  });

  it("grows into one line for something new, and only for something new", async () => {
    open = [item("one")];
    render(<Window covered={false} />);
    await waitFor(() => expect(button()).toBeTruthy());
    open = [item("one"), item("two")];
    act(() => void window.dispatchEvent(new CustomEvent(LENS_NEEDS_YOU_NOTIFY_EVENT, { detail: { id: "two", type: "action", reason: "Reason two" } })));
    const line = await screen.findByRole("status");
    expect(line.textContent).toContain("scout Reason two");
    fireEvent.click(within(line).getByRole("button", { name: "Look" }));
    expect(screen.getByRole("heading", { name: "Reason two" })).toBeTruthy();
  });

  it.each([
    ["an action", { type: "action" }],
    ["a conversation", { type: "conversation", action: null }],
    ["a decision that is not on the board", { type: "decision", action: null, decision: null }],
  ] as const)("comes for %s", async (_what, extra) => {
    open = [item("ask", extra as Partial<NeedsYouItem>)];
    render(<Window covered={false} />);
    await waitFor(() => expect(button()?.getAttribute("aria-label")).toBe("1 needs you"));
    // The only thing that waits opens at once.
    fireEvent.click(button()!);
    expect(await screen.findByText("Reason ask")).toBeTruthy();
    expect(screen.getByText("Because of ask")).toBeTruthy();
  });

  it("comes for a decision of the board", async () => {
    open = [item("ask", { type: "decision", action: null, decision: {
      id: "d1", ref: "D-1", context: "Both are ready.", area: null, options: [], recommended_key: null, recommendation: null, revision: 1,
    } as never })];
    render(<Window covered={false} />);
    await waitFor(() => expect(button()?.getAttribute("aria-label")).toBe("1 needs you"));
  });

  it("opens the chat at the place of the question and comes back to where one was", async () => {
    open = [item("ask", { type: "conversation", action: null, conversation: {
      agent_id: "a_mason", agent_name: "mason", session_id: "s_mason", message_id: "m_ask", link: "", gateway_url: null, ask_user: null, ask_user_set_id: null,
    } })];
    const opened = vi.fn((event: Event) => { (event as CustomEvent).detail.handled = true; });
    window.addEventListener("lens:plugin-nav-open-surface", opened);
    try {
      render(<Window covered />);
      await waitFor(() => expect(button()?.getAttribute("aria-label")).toBe("1 needs you"));
      fireEvent.click(button()!);
      fireEvent.click(screen.getByRole("menuitem", { name: "Needs you, 1" }));
      fireEvent.click(await screen.findByRole("button", { name: "Open chat with scout" }));
      await waitFor(() => expect(opened).toHaveBeenCalledOnce());
      expect(readChatPlace()).toMatchObject({ agent: "mason", question: { key: "ask", messageId: "m_ask" }, origin: { title: "garden-wall" } });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      act(() => layout.restoreMaximizedSurface());
      expect(layout.state.maximized).toBeNull();
      act(() => returnFromChat());
      expect(layout.state.maximized).not.toBeNull();
      expect(readChatPlace()).toBeNull();
    } finally {
      window.removeEventListener("lens:plugin-nav-open-surface", opened);
    }
  });
});

describe("a few words to an agent", () => {
  const fan = async () => {
    render(<Window covered />);
    await settle();
    fireEvent.click(button()!);
    return screen.getByRole("menu");
  };

  it("offers the agent of the covered chat first, then those written to last, and everybody", async () => {
    const menu = await fan();
    expect(within(menu).getAllByRole("menuitem").map((entry) => entry.getAttribute("aria-label"))).toEqual([
      "Write to scout, working", "Write to mason, idle", "Write to tiler, idle", "All agents",
    ]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "All agents" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Find an agent" }), { target: { value: "roof" } });
    fireEvent.click(within(screen.getByRole("list", { name: "Agents" })).getByRole("button"));
    expect(screen.getByRole("textbox", { name: "Message roofer" })).toBeTruthy();
  });

  it("sends what one looks at along, and leaves it out when asked", async () => {
    fireEvent.click(within(await fan()).getByRole("menuitem", { name: /mason/ }));
    const field = screen.getByRole("textbox", { name: "Message mason" });
    fireEvent.change(field, { target: { value: "Higher, please" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenLastCalledWith("Higher, please\n\n(I am looking at this mock-up: /work/garden-wall.html)"));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Leave out this mock-up" }));
    // Some input methods commit the last edit without another change event.
    fireEvent.compositionStart(field);
    fireEvent.compositionEnd(field, { target: { value: "Thanks" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenLastCalledWith("Thanks"));
  });

  it("keeps the words when they could not be sent, and when it is closed", async () => {
    send.mockRejectedValueOnce(new Error("Nobody is there."));
    fireEvent.click(within(await fan()).getByRole("menuitem", { name: /mason/ }));
    const words = () => (screen.getByRole("textbox", { name: "Message mason" }) as HTMLTextAreaElement).value;
    fireEvent.change(screen.getByRole("textbox", { name: "Message mason" }), { target: { value: "Higher" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Not sent: Nobody is there.");
    expect(words()).toBe("Higher");
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(button()!);
    fireEvent.click(screen.getByRole("menuitem", { name: /mason/ }));
    expect(words()).toBe("Higher");
  });

  it("restores a rejected message before the newer draft even after closing the chat", async () => {
    let reject!: (error: Error) => void;
    send.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    fireEvent.click(within(await fan()).getByRole("menuitem", { name: /mason/ }));
    const field = () => screen.getByRole("textbox", { name: "Message mason" });
    fireEvent.change(field(), { target: { value: "  Keep the gate" } });
    fireEvent.keyDown(field(), { key: "Enter" });
    fireEvent.change(field(), { target: { value: "Paint it green" } });
    fireEvent.pointerDown(document.body);
    await act(async () => reject(new Error("Offline")));
    fireEvent.click(button()!);
    fireEvent.click(screen.getByRole("menuitem", { name: /mason/ }));
    expect(field()).toHaveProperty("value", "  Keep the gate\n\nPaint it green");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("takes a pasted file along, keeps it while closed and after a refusal, and sends it without words", async () => {
    const plan = { label: "plan.txt", media_kind: "file" as const, path: "/work/plan.txt" };
    fireEvent.click(within(await fan()).getByRole("menuitem", { name: /mason/ }));
    const file = new File(["wall"], "plan.txt", { type: "text/plain" });
    const field = () => screen.getByRole("textbox", { name: "Message mason" });
    fireEvent.click(screen.getByRole("button", { name: "Leave out this mock-up" }));
    fireEvent.paste(field(), { clipboardData: { files: [file], items: [{ kind: "file", type: file.type, getAsFile: () => file }], types: ["Files"] } });
    expect(await screen.findByText("plan.txt")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    fireEvent.click(button()!);
    fireEvent.click(screen.getByRole("menuitem", { name: /mason/ }));
    fireEvent.click(screen.getByRole("button", { name: "Leave out this mock-up" }));
    expect(screen.getByText("plan.txt")).toBeTruthy();
    send.mockRejectedValueOnce(new Error("Nobody is there."));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByText(/Not sent/)).textContent).toBe("Not sent: Nobody is there.");
    expect(screen.getByText("plan.txt")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(screen.queryByText("plan.txt")).toBeNull());
    expect(send).toHaveBeenLastCalledWith("", [expect.objectContaining({ label: plan.label, media_kind: plan.media_kind, path: plan.path })]);
  });

  it("folds by itself only while nothing goes on in it", async () => {
    fireEvent.click(within(await fan()).getByRole("menuitem", { name: /scout/ }));
    act(() => void vi.advanceTimersByTime(120_000));
    expect(screen.getByRole("textbox", { name: "Message scout" })).toBeTruthy();
    fireEvent.pointerDown(document.body);
    fireEvent.click(button()!);
    fireEvent.click(screen.getByRole("menuitem", { name: /mason/ }));
    act(() => void vi.advanceTimersByTime(31_000));
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("moves into the right rail with the words that were not sent, where the page has a rail", async () => {
    fireEvent.click(within(await fan()).getByRole("menuitem", { name: /mason/ }));
    fireEvent.click(screen.getByRole("button", { name: "Show the chat with mason" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Message mason" }), { target: { value: "Higher" } });
    act(() => setActiveViewSlotLocks({ right: { mode: "locked-closed" } }));
    expect(screen.queryByRole("button", { name: "Dock to right rail" })).toBeNull();
    act(() => setActiveViewSlotLocks({}));
    dockChat.mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Dock to right rail" }));
    expect(screen.getByRole("alert").textContent).toContain("Try again");
    expect(screen.getByRole("textbox", { name: "Message mason" })).toHaveProperty("value", "Higher");
    fireEvent.click(screen.getByRole("button", { name: "Dock to right rail" }));
    expect(dockChat).toHaveBeenCalledWith("a_mason", expect.objectContaining({ text: "Higher" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    act(() => dockChat.mock.lastCall![1].clear());
    fireEvent.click(button()!);
    fireEvent.click(screen.getByRole("menuitem", { name: /mason/ }));
    expect(screen.getByRole("textbox", { name: "Message mason" })).toHaveProperty("value", "");
  });

  it("says how much of the page an open chat covers, and nothing once it is closed", async () => {
    const room = () => document.documentElement.style.getPropertyValue("--lens-corner-room");
    const tall = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
    try {
      const menu = await fan();
      expect(room()).toBe("");
      fireEvent.click(within(menu).getByRole("menuitem", { name: /mason/ }));
      expect(parseInt(room(), 10)).toBeGreaterThanOrEqual(338);
      escape();
      fireEvent.pointerDown(document.body);
      expect(room()).toBe("");
    } finally {
      tall.mockRestore();
    }
  });

  it("keeps a pinned chat open, with the menu within reach, until it is let go", async () => {
    fireEvent.click(within(await fan()).getByRole("menuitem", { name: /mason/ }));
    fireEvent.click(screen.getByRole("button", { name: "Pin this chat" }));
    const field = () => screen.queryByRole("textbox", { name: "Message mason" });
    fireEvent.pointerDown(document.body);
    escape();
    act(() => void vi.advanceTimersByTime(120_000));
    expect(field()).toBeTruthy();
    // The menu, and back to the chat when it is closed.
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    expect(screen.getByRole("menuitem", { name: "All agents" })).toBeTruthy();
    fireEvent.click(button()!);
    await waitFor(() => expect(field()).toBeTruthy());
    // Beside the chat with somebody else it stays; in its own chat there is no second one.
    const talk = Object.values(layout.state.surfaces).find(({ params }) => params?.target === "scout")!;
    const drawing = layout.state.maximized!.surfaceId;
    act(() => layout.focusSurface(talk.id));
    await settle();
    expect(field()).toBeTruthy();
    const its = (name: string) => act(() => layout.updateSurfaceParams(talk.id, { target: name, agentId: `a_${name}` }));
    its("mason");
    await waitFor(() => expect(field()).toBeNull());
    its("scout");
    await waitFor(() => expect(field()).toBeTruthy());
    expect(corner()!.contains(document.activeElement)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Let go of this chat" }));
    fireEvent.pointerDown(document.body);
    expect(field()).toBeNull();
    // In a chat, with nothing new, there is no button either.
    expect(button()).toBeNull();
    act(() => layout.maximizeSurface(drawing));
    await settle();
    fireEvent.click(button()!);
    fireEvent.click(screen.getByRole("menuitem", { name: /mason/ }));
    fireEvent.click(screen.getByRole("button", { name: "Show the chat with mason" }));
    expect(screen.getByRole("log").textContent).toContain("The wall stands.");
    fireEvent.click(screen.getByRole("button", { name: "Open chat" }));
    expect(openChat).toHaveBeenCalledWith("a_mason");
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});

describe("notifications", () => {
  const answer = (name: string): AgentNotice => ({ key: `answer:${name}`, kind: "answer", agentKey: `a_${name}`, agentId: `a_${name}`, name, seed: name, text: "Done, have a look.", at: T0 });

  it("brings an answer as one line, and it is gone when it was read", async () => {
    render(<Window covered={false} />);
    await settle();
    tellOf([answer("mason")]);
    const line = await screen.findByRole("status");
    expect(line.textContent).toContain("mason Done, have a look.");
    // Not looked at, it passes and waits in the list.
    act(() => void vi.advanceTimersByTime(10_050));
    expect(button()!.getAttribute("aria-label")).toBe("1 new");
    fireEvent.click(button()!);
    expect(within(screen.getByRole("list", { name: "Notifications" })).getAllByRole("listitem")).toHaveLength(1);
    escape();
    await waitFor(() => expect(corner()).toBeNull());
  });

  it("shows the whole chat to who replies", async () => {
    render(<Window covered />);
    await settle();
    tellOf([answer("mason")]);
    fireEvent.click(within(await screen.findByRole("status")).getByRole("button", { name: "Reply" }));
    expect(screen.getByRole("log", { name: "Messages with mason" }).textContent).toContain("The wall stands.");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message mason" })));
  });

  it("can be ticked off without reading it, on the line and in the list", async () => {
    render(<Window covered={false} />);
    await settle();
    tellOf([answer("mason")]);
    fireEvent.click(within(await screen.findByRole("status")).getByRole("button", { name: "Mark as read" }));
    await settle();
    expect(notices).toEqual([]);
    expect(corner()).toBeNull();
    tellOf([{ ...answer("mason"), key: "answer:second" }, answer("tiler"), answer("glazier")]);
    act(() => void vi.advanceTimersByTime(10_050));
    fireEvent.click(button()!);
    fireEvent.click(screen.getByRole("button", { name: "Mark as read: tiler" }));
    expect(within(screen.getByRole("list", { name: "Notifications" })).getAllByRole("listitem")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Mark all as read" }));
    await settle();
    expect(notices).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("takes the line away when the person goes into that chat", async () => {
    render(<Window covered />);
    await settle();
    tellOf([answer("scout")]);
    expect((await screen.findByRole("status")).textContent).toContain("Done, have a look.");
    const chatTab = Object.values(layout.state.surfaces).find(({ params }) => params?.target === "scout")!;
    act(() => layout.focusSurface(chatTab.id));
    await settle();
    expect(screen.queryByRole("status")).toBeNull();
    expect(notices).toEqual([]);
  });

  it("says nothing about an answer that is being read in another window", async () => {
    const elsewhere = (inSight: boolean) => act(() => setOsWindows([{ windowId: "popout-1", kind: "popout", title: "mason", surfaces: [
      { id: "s1", kind: "extension", title: "mason", extensionId: "lens.nexus", extensionSurfaceId: "nexus-conversation", presentation: "chat",
        params: { target: "mason", agentId: "a_mason" }, ...(inSight && { inSight }) } as unknown as PublishedSurface] }]));
    render(<Window covered />);
    await settle();
    elsewhere(true);
    tellOf([answer("mason")]);
    await settle();
    expect(screen.queryByRole("status")).toBeNull();
    expect(notices).toEqual([]);
    elsewhere(false);
    tellOf([{ ...answer("mason"), key: "answer:later" }]);
    expect((await screen.findByRole("status")).textContent).toContain("mason");
    act(() => setOsWindows([]));
  });

  it("says nothing about an answer in a chat that is in sight", async () => {
    render(<Window covered={false} />);
    await settle();
    tellOf([answer("scout")]);
    await settle();
    expect(corner()).toBeNull();
    expect(notices).toEqual([]);
  });
});
