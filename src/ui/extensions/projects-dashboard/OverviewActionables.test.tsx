// @vitest-environment jsdom
// The Overview's Actionables, wired: a ticket opens in the right rail, a
// decision as its answer card in a pop-up, a question at its comment (the
// ticket opened at that thread). Sources unread: the count says so.
import { useState } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const openTaskTab = vi.fn();
// The board's one action (registered by the Action Board): "rail" when a board door took it.
const openTicketAnywhere = vi.fn((..._args: unknown[]) => "rail");
vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useOpenTaskTabOptional: () => openTaskTab,
  openTicketAnywhere: (...args: unknown[]) => openTicketAnywhere(...args),
}));
const senders = vi.hoisted(() => ({current: null as unknown}));
vi.mock("./DecisionDiscussSlot", () => ({ useDecisionCardSender: () => senders.current }));

import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { OverviewActionablesBlock, useOverviewActionables } from "./OverviewActionables";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";

const HOUR = 3_600_000;
const now = Date.now();
const decision = {
  id: "d1", ref: "D-45", projectId: "p1", title: "Which recorder owns the window?", context: "", recommendation: "",
  options: [{ key: "a", label: "The daemon", description: "", recommended: true }, { key: "b", label: "The Gateway", description: "", recommended: false }],
  askedBy: { type: "agent" as const, id: "triage", label: "triage" }, createdAt: now - 8 * HOUR, revision: 1,
};
const decisions = (state: "current" | "loading" = "current") => ({
  view: state === "current" ? { state, decisions: [decision], openTotal: 1, readAt: now } : { state },
  retry: null,
  answer: vi.fn(async () => ({ ok: true })),
  remove: null,
}) as unknown as ProjectOpenDecisions;
const actions = [
  { id: "t1", ref: "T-1", title: "Gateway r9 fixes", description: "", status: "in_review", egregoreProjectId: "p1",
    assignee: { type: "user", id: "owner" }, origin: { type: "agent", id: "triage" }, createdAt: now - 9 * HOUR, updatedAt: now - HOUR, statusChangedAt: now - 5 * HOUR },
  { id: "t2", ref: "T-2", title: "Recorder window", description: "", status: "todo", egregoreProjectId: "p1",
    assignee: { type: "user", id: "nimbus" }, createdAt: now - 9 * HOUR, updatedAt: now - HOUR },
] as never;
const threads = [{ taskId: "t2", threadId: "th1", state: "open", count: 1, createdAt: now - 4 * HOUR,
  latest: { id: "e1", preview: "Is 4 GB per agent?", author: { kind: "agent", label: "nimbus" }, createdAt: now - 3 * HOUR, addressedToPerson: true } }] as never;

afterEach(() => {
  cleanup();
  senders.current = null;
  openTaskTab.mockClear();
  openTicketAnywhere.mockClear();
  openTicketAnywhere.mockImplementation(() => "rail");
});

describe("the Overview's Actionables", () => {
  it("reads every source, and says when one is unread", () => {
    const read = renderHook(() => useOverviewActionables({ projectId: "p1", actions, actionsUnavailable: false, decisions: decisions(), discussionThreads: threads }));
    expect(read.result.current.items.map((item) => item.kind)).toEqual(["decision", "ticket", "discussion"]);
    expect(read.result.current.unknown).toBe(false);
    const partial = renderHook(() => useOverviewActionables({ projectId: "p1", actions, actionsUnavailable: false, decisions: decisions("loading"), discussionThreads: null }));
    expect(partial.result.current.items.map((item) => item.kind)).toEqual(["ticket"]);
    expect(partial.result.current.unknown).toBe(true);
  });

  it("opens a ticket in the rail, a question at its comment, a decision as its card in a pop-up", async () => {
    const onOpenActionBoardTab = vi.fn();
    const owned = decisions();
    function Block() {
      const actionables = useOverviewActionables({ projectId: "p1", actions, actionsUnavailable: false, decisions: owned, discussionThreads: threads });
      return (
        <>
          <OverviewActionablesBlock actionables={actionables} decisions={owned} onOpenActionBoardTab={onOpenActionBoardTab} />
          <OverlayHost />
        </>
      );
    }
    render(<Block />);
    // Hand check 2026-11-25 (rail closed: it opened in the Action Board tab's detail): a ticket
    // goes through the board's openTicket(id, "rail"), like the list, the board and the widget.
    const row = screen.getByRole("button", { name: /^Open T-1 Gateway r9 fixes/ });
    fireEvent.click(row);
    expect(openTicketAnywhere).toHaveBeenCalledWith("t1", "rail", row);
    fireEvent.click(row, { ctrlKey: true });
    expect(openTicketAnywhere).toHaveBeenLastCalledWith("t1", "popup", row);
    fireEvent(row, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(openTicketAnywhere).toHaveBeenCalledTimes(3);
    expect(openTicketAnywhere).toHaveBeenLastCalledWith("t1", "popup", row);
    expect(openTaskTab).not.toHaveBeenCalled();
    expect(onOpenActionBoardTab).not.toHaveBeenCalled();
    // No board mounted to take it: the rail through the layout, never the tab's detail while a layout exists.
    openTicketAnywhere.mockImplementation(() => "fallback");
    fireEvent.click(row);
    expect(openTaskTab).toHaveBeenCalledWith("T-1");
    expect(onOpenActionBoardTab).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /^Open T-2 Recorder window: answer/ }));
    expect(onOpenActionBoardTab).toHaveBeenCalledWith("t2", "th1");
    const trigger = screen.getByRole("button", { name: /^Open D-45/ });
    trigger.focus();
    fireEvent.click(trigger);
    const popup = await screen.findByRole("dialog", { name: "D-45 Which recorder owns the window?" });
    expect(popup.closest(".lens-dialog-frame-overlay")).toBeTruthy();
    expect(popup.contains(document.activeElement)).toBe(true);
    expect(within(popup).getByText("The daemon")).toBeTruthy();
    act(() => void fireEvent.keyDown(window, { key: "Escape" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});


it("keeps the Widget decision outcome warning and Retry after the popup closes", async () => {
  const send = vi.fn().mockResolvedValueOnce({ok:false,saved:false,message:"Gateway offline"}).mockResolvedValue({ok:true,threadRef:"unused"});
  senders.current = {recipientLabel:"triage",recipientKey:"triage",send};
  function Widget() {
    const [recorded, setRecorded] = useState(false);
    const [notice, setNotice] = useState<import("./projectDecisions").DecisionNotice | null>(null);
    const owned = {...decisions(),notice,setNotice,view:{state:"current" as const,decisions:recorded?[]:[decision],openTotal:recorded?0:1,readAt:now},
      answer:async (_d: unknown,_a: unknown,once?:()=>Promise<void>) => {await once?.();setRecorded(true);return {ok:true as const,revision:2};}};
    const actionables=useOverviewActionables({projectId:"p1",actions:[],actionsUnavailable:false,decisions:owned,discussionThreads:[]});
    return <><OverviewActionablesBlock actionables={actionables} decisions={owned} onOpenActionBoardTab={()=>{}} /><OverlayHost /></>;
  }
  render(<Widget />);
  fireEvent.click(screen.getByRole("button",{name:/Open D-45/}));
  fireEvent.click(await screen.findByRole("button",{name:/Approve A: The daemon/}));
  const mark=await screen.findByRole("img",{name:"Decision notification needs attention"});
  expect(mark.getAttribute("title")).toBe("Gateway offline");
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"Retry decision notification"}));
  expect(await screen.findByText(/accepted by the bus for trisha/)).toBeTruthy();
  expect(send).toHaveBeenCalledTimes(2);
});
