// @vitest-environment jsdom
//: a ticket link clicked in a channel opened the ticket in a
// SPLIT PANE at the bottom ("I don't want this behavior for any nexus link").
// Clicking a reference never opens a bottom or side split: a ticket opens
// over the window (the Action Board's pop-up), a decision its card in the
// same overlay, a message over the window with the messages around it; a
// channel goes to the channel, an agent to its lane, a file to Files. Every
// chip has a right-click menu: Go to source, Open in overlay, Open in right
// rail (tickets), Copy link, Copy id or path; the pinned peek has Go to source.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ProjectReferenceScope, ReferenceScope, ReferenceText } from "../ReferenceLink";
import { registerScopedReferenceKind } from "../references";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { registerOverlay } from "@/ui/workbench/overlays/overlayRegistry";
import { __resetOverlaysForTest } from "@/stores/workbench/overlays/overlayStore";
import { PeekFor } from "./kindChips";
import { resetReferenceDataForTests } from "./referenceData";
import { resetReferenceOverlayForTests } from "./referenceOverlay";
import * as ticketOpen from "@/ui/extensions/action-board/actionBoardTicketOpen";

const calls = vi.hoisted(() => ({
  popup: [] as Array<{ id: string; ref: string | null | undefined; options?: unknown }>,
  closePopup: 0,
  files: [] as string[],
  to: [] as unknown[],
  layout: [] as Array<[string, ...unknown[]]>,
}));

const StubTicketPopupModal = () => null;
vi.mock("@/ui/extensions/action-board/ActionBoardTicketPopup", () => ({
  registerTicketPopupOverlay: () => {
    registerOverlay("ticket-popup", StubTicketPopupModal, { escape: true, backdrop: true });
  },
}));
vi.mock("@/ui/extensions/projects-dashboard/ProjectNeedsYouPanel", () => ({
  DecisionOverlayCard: ({ decisionRef }: { decisionRef: string }) => <div data-testid="decision-card">answerable card {decisionRef}</div>,
}));
vi.mock("@/stores/workbench/explorer/explorerOpenRequests", async (original) => ({
  ...(await original<object>()),
  requestExplorerFileOpen: (path: string) => { calls.files.push(path); },
}));
vi.mock("@/stores/workbench/navigation/NavigationProvider", async (original) => ({
  ...(await original<object>()),
  useNavigationOptional: () => ({ to: (ref: unknown) => { calls.to.push(ref); } }), useNavigationOnPress: () => ({ to: (ref: unknown) => { calls.to.push(ref); } }),
}));
// A layout whose clicked pane is a channel in the right rail (the case).
const layout = vi.hoisted(() => ({
  state: {
    surfaces: { channel: { id: "channel", regionAffinity: "right", chatBinding: { resolverId: "nexus" } } },
    regions: {
      right: { id: "right", mode: "open", tree: { type: "leaf", id: "r1", surfaceId: "channel", surfaceIds: ["channel"], tabs: ["channel"] } },
      main: { id: "main", mode: "open", tree: null },
      // A production layout always carries every region (the file Open walks them).
      left: { id: "left", mode: "closed", tree: null },
      bottom: { id: "bottom", mode: "closed", tree: null },
    },
    floating: [],
    activeSurfaceId: "channel",
    maximized: null,
  },
  openSurface: (input: { regionAffinity: string }) => { calls.layout.push(["openSurface", input.regionAffinity]); return "t"; },
  moveSurface: (id: string, to: string) => { calls.layout.push(["moveSurface", id, to]); },
  focusSurface: (id: string) => { calls.layout.push(["focusSurface", id]); },
  restoreRegion: () => undefined,
  floatSurface: () => undefined,
  focusFloatingSurface: () => undefined,
}));
// The Action Board task surface's open input (a shared right-panel surface per ticket).
vi.mock("@/stores/extensions/extensionStore", async (original) => ({
  ...(await original<object>()),
  buildExtensionSurfaceOpenInputs: (args: { params: { taskRef: string } }) => [{
    surfaceId: `task:${args.params.taskRef}`, regionAffinity: "right", regionClaim: "shared", kind: "extension", params: args.params,
  }],
}));
vi.mock("@/stores/workbench/layout", async (original) => ({
  ...(await original<object>()),
  useLayoutPortOptional: () => noLayout.current ? null : layout, useLayoutOnPress: () => noLayout.current ? null : layout,
}));

const noLayout = vi.hoisted(() => ({current:false}));
const task = { id: "task-242", ref: "T-242", title: "Message refused", description: "", status: "in_review", assignee: { type: "profile", id: "navigator" }, project: "Nexus", egregoreProjectId: "p1", updatedAt: 0 };
const decided = { id: "dec-45", ref: "D-45", project_id: "p1", title: "Report inside the lane?", context: "", options: [{ key: "a", label: "Yes", description: "" }], recommended_key: "a", state: "decided", asked_by: { type: "agent", id: "t", label: "triage" }, answer: { option_label: "Yes", option_key: "a", text: null, note: "", by: { type: "user", id: "e", label: "Host" } }, created_at: 0, decided_at: 0 };
const open = { ...decided, id: "dec-46", ref: "D-46", state: "open", answer: null, title: "Open one?" };
const scopedOpened: unknown[] = [];
const disposers: Array<() => void> = [];

beforeEach(() => {
  __resetOverlaysForTest();
  resetReferenceDataForTests();
  resetReferenceOverlayForTests();
  ticketOpen.resetTicketOpenForTest();
  registerOverlay("ticket-popup", StubTicketPopupModal, { escape: true, backdrop: true });
  calls.popup.length = 0;
  calls.closePopup = 0;
  calls.files.length = 0;
  calls.to.length = 0;
  calls.layout.length = 0;
  scopedOpened.length = 0;
  const unsubPopup = ticketOpen.subscribeTicketPopup(() => {
    const current = ticketOpen.readTicketPopup();
    if (current) {
      calls.popup.push({
        id: current.taskId,
        ref: current.taskRef,
        options: {
          outsideBoard: current.outsideBoard,
          initialTask: current.initialTask,
          returnFocusTo: current.returnFocusTo,
        },
      });
    } else {
      calls.closePopup += 1;
    }
  });
  disposers.push(unsubPopup);
  installLensRuntime(createTestRuntime({
    projects: {
      lookupRef: async (ref: string) => {
        if (ref === "T-243") return { ref, kind: "task", task: { ...task, id: "standalone", ref, egregoreProjectId: "" } };
        if (ref === "T-242") return { ref, kind: "task", task };
        if (ref === "D-45") return { ref, kind: "decision", decision: decided };
        if (ref === "D-46") return { ref, kind: "decision", decision: open };
        throw new Error("reference not found");
      },
      list: async () => ({ projects: [{ id: "p1", name: "Nexus" }] }),
      get: async () => ({ resources: [{ kind: "repo", role: "primary", path: "/home/u/proj" }] }),
    },
    workspace: { getUserHomePath: async () => "/home/u", readFile: async (path: string) => ({ path, contents: "x", lines: 1, tokens: 0, size_bytes: 1, binary: false }) },
  } as never));
  const id = "ab".repeat(16);
  for (const [kind, grammar, names] of [
    ["t.nexus/agent", { type: "sigil-name", sigil: "@" }, { navigator: "a_navigator" }],
    ["t.nexus/channel", { type: "sigil-name", sigil: "#" }, { Nexus: "g\n#Nexus" }],
    ["t.nexus/message", { type: "prefixed-hex", prefix: "m_" }, { [id]: `m_${id}` }],
  ] as const) {
    disposers.push(registerScopedReferenceKind({
      id: kind,
      grammar: grammar as never,
      provider: {
        index: () => new Map(Object.entries(names).map(([token, entry]) => [token, { id: entry, label: token }])),
        confirm: (token) => ({ target: token }),
        context: () => ({ where: "&Nexus", messages: [
          { from: "triage", text: "before it", when: 1 },
          { from: "peer", text: "Official c41b7476 HELD", when: 2, focus: true },
          { from: "navigator", text: "after it", when: 3 },
        ] }),
      },
      open: (params) => { scopedOpened.push(params); return true; },
    }));
  }
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  cleanup();
  await act(async () => undefined);
});

const MESSAGE = `m_${"ab".repeat(16)}`;
function View({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <ReferenceScope value={{ gateway: "g" }}>
      <OverlayHost />
      <StreamdownMarkdown content={text} />
      {children}
    </ReferenceScope>
  );
}
const chip = (kind: string) => document.querySelector<HTMLElement>(`.lens-refchip--${kind}`)!;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const noSplit = () => calls.layout.every(([method, , to]) => !(method === "openSurface" && to === "bottom") && !(method === "moveSurface" && to === "bottom"));

describe("a click never opens a split", () => {
  it("opens a ticket reference in a board row in the right rail, even with an overlay host mounted", async () => {
    render(<ProjectReferenceScope inActionBoard projectId="p1" ticketTarget="rail"><View text="See T-242" /></ProjectReferenceScope>);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    act(() => chip("ticket").focus());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 700)); });
    expect(screen.queryByRole("dialog", { name: "T-242 preview" })).toBeNull();
    fireEvent.click(chip("ticket"));
    await settle();
    expect(calls.layout).toContainEqual(["openSurface", "right"]);
    expect(calls.popup).toEqual([]);
  });

  it("keeps Board navigation when an alternate click needs the alias lookup fallback", async () => {
    render(<ProjectReferenceScope inActionBoard projectId="p1"><View text="See T-242" /></ProjectReferenceScope>);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    fireEvent.click(chip("ticket"), { ctrlKey: true });
    await waitFor(() => expect(calls.popup).toHaveLength(1));
    expect(ticketOpen.readTicketPopup()?.outsideBoard).toBeFalsy();
    expect(calls.layout).toEqual([]);
  });

  it("opens the ActionBoardTicketPopup modal (never pinning ReferencePeek) inside an ordinary docked ChatPanel despite its default rail preference", async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const msg = { id: "m1", role: "assistant" as const, content: "See T-242 in ordinary chat", timestamp: 1 };
      const contract = createChatPlaneContract().buildConversation({
        identity: { chatId: "ordinary-chat", scope: "primary", surfaceId: "ordinary-chat" },
        transcript: {
          messages: [msg],
          rows: [{ ...msg, kind: "message" as const }],
        },
        composer: { submit: async () => undefined },
      });
      render(
        <ReferenceScope value={{ gateway: "g" }}>
          <OverlayHost />
          <ChatPanel contract={contract} surfaceId="ordinary-chat" />
        </ReferenceScope>,
      );
      await waitFor(() => expect(chip("ticket")?.dataset.chipState).toBe("ready"));

      // Plain click inside ordinary ChatPanel opens the Action Board ticket popup (does NOT pin ReferencePeek or open right rail).
      fireEvent.click(chip("ticket"));
      await waitFor(() => expect(calls.popup).toHaveLength(1));
      expect(calls.popup[0]).toMatchObject({ id: "task-242", ref: "T-242", options: { outsideBoard: true } });
      expect(screen.queryByRole("dialog", { name: "T-242 preview" })).toBeNull();
      expect(calls.layout).toEqual([]);

      // Close the first modal before returning keyboard focus to the covered chat.
      act(() => ticketOpen.closeTicketPopup({ restoreFocus: false }));
      fireEvent.pointerMove(document.body);
      act(() => chip("ticket").focus());
      await screen.findByRole("dialog", { name: "T-242 preview" }, { timeout: 2000 });
      expect(calls.layout).toEqual([]);
      fireEvent.click(chip("ticket"));
      await waitFor(() => expect(calls.popup).toHaveLength(2));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "T-242 preview" })).toBeNull());
      expect(calls.layout).toEqual([]);

      // Alternate click (Ctrl+click) also opens the popup directly.
      fireEvent.click(chip("ticket"), { ctrlKey: true });
      await waitFor(() => expect(calls.popup).toHaveLength(3));
    } finally {
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  it("outside an Action Board, hovering previews and clicking dismisses the peek to open ActionBoardTicketPopup", async () => {
    render(<View text="see T-242 in the channel" />);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    const trigger = chip("ticket");

    // Hover/focus opens the hover peek with Go to Action Board action.
    act(() => trigger.focus());
    const preview = await screen.findByRole("dialog", { name: "T-242 preview" }, { timeout: 2000 });
    expect(preview.getAttribute("data-pinned")).toBe("false");
    expect(await screen.findByRole("button", { name: "Go to Action Board" })).toBeTruthy();

    // Clicking the chip dismisses the hover peek and opens the ticket popup modal.
    fireEvent.click(trigger);
    await waitFor(() => expect(calls.popup).toHaveLength(1));
    expect(calls.popup[0]).toMatchObject({
      id: "task-242",
      ref: "T-242",
      options: { outsideBoard: true },
    });
    expect((calls.popup[0]?.options as { returnFocusTo?: unknown } | undefined)?.returnFocusTo).toBe(trigger);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "T-242 preview" })).toBeNull());
    expect(calls.layout).toEqual([]);
  });

  it("a decision opens its card in the overlay: answerable while open, its recorded answer once decided", async () => {
    render(<View text="answer D-46, see D-45" />);
    await waitFor(() => expect(document.querySelectorAll('.lens-refchip--decision[data-chip-state="ready"]').length).toBe(2));
    fireEvent.click(document.querySelectorAll<HTMLElement>(".lens-refchip--decision")[0]);
    const dialog = await screen.findByRole("dialog", { name: "Decision D-46" });
    expect(await screen.findByTestId("decision-card")).toBeTruthy();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(document.querySelectorAll<HTMLElement>(".lens-refchip--decision")[1]);
    const decidedDialog = await screen.findByRole("dialog", { name: "Decision D-45" });
    await waitFor(() => expect(decidedDialog.textContent).toContain("Yes"));
    expect(decidedDialog.textContent).toContain("you");
    expect(calls.layout).toEqual([]);
  });

  it("a message opens over the window with the messages around it, and Go to conversation goes where it was said", async () => {
    render(<View text={`see ${MESSAGE}`} />);
    await waitFor(() => expect(chip("link")).toBeTruthy());
    fireEvent.click(chip("link"));
    const dialog = await screen.findByRole("dialog", { name: `Message ${MESSAGE}` });
    await waitFor(() => expect(dialog.querySelectorAll("li")).toHaveLength(3));
    expect(dialog.querySelector('li[data-focus="true"]')?.textContent).toContain("Official c41b7476 HELD");
    fireEvent.click(screen.getByRole("button", { name: "Go to conversation" }));
    // Go to source moves once the overlay has closed (a frame and a task).
    await waitFor(() => expect(scopedOpened).toEqual([{ target: "ab".repeat(16) }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a channel goes to the channel, an agent goes to its session, a file to Files: no overlay, no split", async () => {
    render(<View text="in &Nexus ask @navigator about /home/u/proj/app.ts" />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    fireEvent.click(chip("channel"));
    fireEvent.click(chip("file"));
    fireEvent.click(chip("agent"));
    expect(scopedOpened).toEqual([{ target: "Nexus" }, { target: "navigator" }]);
    expect(calls.files).toEqual(["/home/u/proj/app.ts"]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.layout).toEqual([]);
  });

  it("opens a named agent from its face in the enclosing scope; focus and hover show no peek, only its name", async () => {
    render(<View text=""><PeekFor openOnClick person={{ name: "navigator", role: "Wrote this comment" }}>
      <span>author face</span>
    </PeekFor></View>);
    fireEvent.click(screen.getByText("author face"));
    expect(scopedOpened).toEqual([{ target: "navigator" }]);
    const trigger = screen.getByRole("button", { name: "Open navigator’s lane" });
    expect(trigger.getAttribute("title")).toBe("navigator");
    act(() => trigger.focus());
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    fireEvent.pointerMove(trigger, { pointerType: "mouse" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("outside an Action Board without an overlay host, clicking a ticket falls back without pinning a peek and never opens a split", async () => {
    render(<ReferenceScope value={{ gateway: "g" }}><ReferenceText text="see T-242" /></ReferenceScope>);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    fireEvent.click(chip("ticket"));
    await waitFor(() => expect(calls.layout).toContainEqual(["openSurface", "right"]));
    expect(screen.queryByRole("dialog", { name: "T-242 preview" })).toBeNull();
    expect(calls.popup).toEqual([]);
    expect(noSplit()).toBe(true);
  });
});

describe("the right-click menu, the same for every kind", () => {
  async function menuOf(element: HTMLElement) {
    fireEvent.contextMenu(element);
    const menu = await screen.findByRole("menu");
    return [...menu.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
  }
  function pick(name: string) {
    fireEvent.click(screen.getByRole("menuitem", { name }));
  }

  it("a ticket: Go to board (its project's Action Board, the ticket in the rail), overlay, right rail, copies", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<View text="see !T-242" />);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    expect(await menuOf(chip("ticket"))).toEqual(["Open", "Open in rail", "Open tab", "Go to board", "Open in overlay", "Copy link", "Copy id"]);
    pick("Go to board");
    await waitFor(() => expect(calls.to).toHaveLength(1));
    expect(calls.to).toEqual([expect.objectContaining({ extensionSurfaceId: "projects-dashboard", params: expect.objectContaining({ projectId: "p1", tab: "action-board" }) })]);
    expect(calls.layout).toEqual([["openSurface", "right"]]);
    expect(noSplit()).toBe(true);
    expect(await menuOf(chip("ticket"))).toContain("Copy link");
    pick("Copy link");
    expect(await menuOf(chip("ticket"))).toContain("Copy id");
    pick("Copy id");
    expect(writeText.mock.calls.map((call) => call[0])).toEqual(["!T-242", "T-242"]);
  });

  it("opens a projectless ticket on the global Action Board with that ticket selected", async () => {
    render(<View text="see T-243" />);
    await waitFor(() => expect(chip("ticket")?.dataset.chipState).toBe("ready"));
    await menuOf(chip("ticket"));
    pick("Go to board");
    await settle();
    expect(calls.to).toEqual([{
      kind: "extension-surface", extensionId: "lens.action-board", extensionSurfaceId: "action-board", params: { taskRef: "T-243" },
    }]);
    expect(calls.layout).toEqual([]);
  });

  it("a decision, a channel, an agent, a message and a file each offer Go to source and their copies", async () => {
    render(<View text={`D-45 &Nexus @navigator ${MESSAGE} /home/u/proj/app.ts`} />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(await menuOf(chip("decision"))).toEqual(["Go to board", "Open in overlay", "Copy link", "Copy id"]);
    pick("Go to board");
    await settle();
    expect(calls.to.at(-1)).toEqual(expect.objectContaining({ params: expect.objectContaining({ tab: "action-board", decisionRef: "D-45" }) }));
    expect(await menuOf(chip("channel"))).toEqual(["Open", "Open in rail", "Open tab", "Copy link", "Copy id"]);
    pick("Open");
    await settle();
    expect(await menuOf(chip("agent"))).toEqual(["Open", "Open in rail", "Open tab", "Copy link", "Copy id"]);
    pick("Open");
    await settle();
    expect(await menuOf(chip("link"))).toEqual(["Go to conversation", "Open in overlay", "Copy link", "Copy id"]);
    pick("Go to conversation");
    await settle();
    expect(scopedOpened).toEqual([{ target: "Nexus" }, { target: "navigator" }, { target: "ab".repeat(16) }]);
    expect(await menuOf(chip("file"))).toEqual(["Open", "Open in rail", "Open tab", "Copy link", "Copy path"]);
    const accept = (event: Event) => { (event as CustomEvent).detail.__resolution.surfaceId = "editor"; };
    window.addEventListener("lens:activate-pane", accept, { once: true });
    pick("Open");
    await waitFor(() => expect(calls.files).toEqual(["/home/u/proj/app.ts"]));
    expect(noSplit()).toBe(true);
  });

  it("the menu opens from the keyboard (the context-menu event the menu key and Shift+F10 send to the focused chip)", async () => {
    render(<View text="see T-242" />);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    act(() => chip("ticket").focus());
    fireEvent.contextMenu(document.activeElement!);
    expect(await screen.findByRole("menuitem", { name: "Go to board" })).toBeTruthy();
  });

  it("the compact peek offers the same board destination", async () => {
    render(<View text="see T-242" />);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    act(() => chip("ticket").focus());
    await screen.findByRole("dialog", {}, { timeout: 2000 });
    fireEvent.click(await screen.findByRole("button", { name: "Go to Action Board" }));
    await settle();
    expect(calls.to).toEqual([expect.objectContaining({ params: expect.objectContaining({ tab: "action-board" }) })]);
  });
});


it("uses board navigation when a chat ticket host has neither layout nor overlay", async () => {
  noLayout.current=true;
  try {
    render(<ProjectReferenceScope inActionBoard projectId="p1" ticketTarget="rail"><ReferenceText text="T-242" /></ProjectReferenceScope>);
    await waitFor(()=>expect(chip("ticket").dataset.chipState).toBe("ready"));
    fireEvent.click(chip("ticket"));
    await waitFor(()=>expect(calls.to).toHaveLength(1));
    expect(calls.to[0]).toMatchObject({extensionId:"lens.projects",params:{projectId:"p1",tab:"action-board",taskId:"task-242"}});
    expect(calls.layout).toEqual([]);
  }finally{noLayout.current=false;}
});

describe("hover peek card mockup fidelity", () => {
  it("renders priority, Now/Left cap with overflow + Open, latest non-status update, closed omission, and missing card without Discuss/Expand", async () => {
    installLensRuntime(createTestRuntime({
      projects: {
        lookupRef: async (ref: string) => {
          if (ref === "T-510") {
            return {
              ref,
              kind: "task",
              task: {
                ...task,
                id: "task-510",
                ref: "T-510",
                title: "Clicking a task chip outside Action Board should pop out its card",
                status: "in_progress",
                priority: "urgent",
                description: [
                  "**Now:** Implementing 1:1 pop-out card layout",
                  "**Left:**",
                  "- Wire click toggle and data-state open",
                  "- Render priority badge and label",
                  "- Parse Now and Left sections",
                  "- Render latest non-status update row",
                  "- Add Close X button to footer",
                  "- Verify live Electron build",
                ].join("\n"),
                latestUpdate: {
                  id: "u1",
                  kind: "started",
                  author: "verifier",
                  body: "Wired pop-out card and latest update row",
                  auto: false,
                  createdAt: Date.now() - 120_000,
                },
                updateCount: 1,
              },
            };
          }
          if (ref === "T-511") {
            return {
              ref,
              kind: "task",
              task: {
                ...task,
                id: "task-511",
                ref: "T-511",
                title: "Closed task omits Now and Left",
                status: "done",
                priority: "low",
                description: "**Now:** Done\n**Left:**\n- Nothing",
                latestUpdate: {
                  id: "u2",
                  kind: "shipped",
                  author: "peer",
                  body: "Merged to main",
                  auto: false,
                  createdAt: Date.now() - 60_000,
                },
                updateCount: 1,
              },
            };
          }
          throw new Error("reference not found");
        },
        list: async () => ({ projects: [{ id: "p1", name: "Nexus" }] }),
        get: async () => ({ resources: [] }),
      },
    } as never));

    const { rerender } = render(<View text="Open T-510" />);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    act(() => chip("ticket").focus());
    const dialog = await screen.findByRole("dialog", { name: "T-510 preview" }, { timeout: 2000 });
    expect(dialog.querySelector(".lens-peek-prio")?.getAttribute("data-priority")).toBe("urgent");
    expect(dialog.querySelector(".lens-peek-prio")?.textContent).toContain("Urgent");
    expect(dialog.querySelector(".lens-peek-parts")?.textContent).toContain("Implementing 1:1 pop-out card layout");
    expect(dialog.querySelectorAll(".lens-peek-part ul li:not(.lens-peek-part-more)")).toHaveLength(4);
    expect(dialog.querySelector(".lens-peek-part-more")?.textContent).toBe("and 2 more");
    expect(dialog.querySelector(".lens-peek-latest .lens-upd-mark")).toBeTruthy();
    expect(dialog.querySelector(".lens-peek-latest")?.textContent).toContain("verifier");
    expect(dialog.querySelector(".lens-peek-latest")?.textContent).toContain("Wired pop-out card");

    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const ref = within(dialog).getByRole("button", { name: "Copy T-510" });
    expect(ref.closest(".lens-peek-shell-head")).toBeTruthy();
    fireEvent.click(ref);
    expect(writeText).toHaveBeenCalledWith("T-510");
    expect(await within(ref).findByText(/Copied/)).toBeTruthy();
    writeText.mockRejectedValueOnce(new Error("Clipboard denied"));
    fireEvent.click(ref);
    expect(await within(ref).findByText("Copy failed")).toBeTruthy();
    expect(within(ref).queryByText("Copied")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Expand" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Open" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Closed ticket omits Now/Left when not expanded, keeps latest shipped update.
    act(() => chip("ticket").blur());
    rerender(<View text="Closed T-511" />);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("done"));
    act(() => chip("ticket").focus());
    const closedDialog = await screen.findByRole("dialog", { name: "T-511 preview" }, { timeout: 2000 });
    expect(closedDialog.querySelector(".lens-peek-parts")).toBeNull();
    expect(closedDialog.querySelector(".lens-peek-latest")?.textContent).toContain("Merged to main");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Missing ticket shows Not found, Go to Action Board + Close X, no Discuss or Expand.
    act(() => chip("ticket").blur());
    rerender(<View text="Missing T-999" />);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("missing"));
    act(() => chip("ticket").focus());
    const missingDialog = await screen.findByRole("dialog", { name: "T-999 preview" }, { timeout: 2000 });
    expect(missingDialog.textContent).toContain("Not found");
    expect(screen.getByRole("button", { name: "Go to Action Board" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Expand" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Discussion/i })).toBeNull();
  });

  it("focusing a cold ticket opens the hover peek once lookup resolves without stealing focus", async () => {
    let resolveFirst!: (value: unknown) => void;
    installLensRuntime(createTestRuntime({
      projects: {
        lookupRef: (ref: string) => {
          if (ref === "T-520") {
            return new Promise((resolve) => {
              resolveFirst = resolve;
            });
          }
          return Promise.reject(new Error("reference not found"));
        },
        list: async () => ({ projects: [{ id: "p1", name: "Nexus" }] }),
        get: async () => ({ resources: [] }),
      },
    } as never));

    render(
      <>
        <button type="button">Outside target</button>
        <View text="Cold T-520" />
      </>,
    );

    await waitFor(() => expect(chip("ticket")).toBeTruthy());
    const firstChip = chip("ticket");
    expect(firstChip.dataset.chipState).not.toBe("ready");
    act(() => firstChip.focus());
    await screen.findByRole("dialog", { name: "T-520 preview" }, { timeout: 2000 });

    await new Promise((resolve) => setTimeout(resolve, 60));
    act(() => {
      resolveFirst({
        ref: "T-520",
        kind: "task",
        task: {
          ...task,
          id: "task-520",
          ref: "T-520",
          title: "Cold ticket lookup renders in hover peek without stealing focus",
          status: "in_progress",
        },
      });
    });

    await screen.findByRole("button", { name: "Go to Action Board" });
    expect(document.activeElement).toBe(firstChip);
  });

  it("parses dated Now (YYYY-MM-DD): headings alongside Left items in the structured peek card", async () => {
    installLensRuntime(createTestRuntime({
      projects: {
        lookupRef: async (ref: string) => ({
          ref,
          kind: "task",
          task: {
            ...task,
            id: "task-522",
            ref: "T-522",
            title: "Dated Now heading stays visible",
            status: "in_progress",
            description: [
              "**Now (2026-11-30):** Reusing ticketBrief dated-heading parser",
              "**Left:**",
              "- Confirm dated Now renders in compact and expanded views",
              "- Verify Bot control passes",
            ].join("\n"),
          },
        }),
        list: async () => ({ projects: [{ id: "p1", name: "Nexus" }] }),
        get: async () => ({ resources: [] }),
      },
    } as never));

    render(<View text="See T-522" />);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    act(() => chip("ticket").focus());
    const dialog = await screen.findByRole("dialog", { name: "T-522 preview" }, { timeout: 2000 });
    expect(dialog.querySelector(".lens-peek-parts")?.textContent).toContain("Reusing ticketBrief dated-heading parser");
    expect(dialog.querySelector(".lens-peek-parts")?.textContent).toContain("Confirm dated Now renders in compact and expanded views");

    expect(within(dialog).getByRole("button", { name: "Open" })).toBeTruthy();
  });
});
