// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { useBoardActivity } from "./ticketHistory";
import { useTicketHappened } from "./TicketHappened";
import { readTicketsAhead } from "./ticketReadAhead";
import * as store from "./actionBoardStore";
import { type LensRuntimeContract } from "@/runtime";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import type { ActionItemUpdate, BoardEvent } from "@/runtime/types/projects";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { ticketEvents } from "./ticketEvents";
import { TicketActivity } from "./TicketActivity";
import { TicketReview } from "./TicketReview";
import { TicketPage } from "./TicketPage";
import { TaskSubtasks } from "./ActionBoardTaskOpen";
import * as host from "@/ui/extensions/host";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const item: ActionItem = { ...EMPTY_DRAFT, id: "i", createdAt: 1000, updatedAt: 2000 };
const update: ActionItemUpdate = {
  itemId: "i", id: "u1", author: "", createdAt: 2000, auto: true, kind: "status_change",
  body: "Status: todo -> done", findings: [], source: "auto",
};
const status: BoardEvent = {
  key: "i", id: "e", createdAt: 2, type: "item.status_changed",
  payload: { before: {status: "todo"}, after: {status: "done"} },
};
function runtime(api: Record<string, unknown>) {
  return { actionItems: { listUpdates: async () => ({ updates: [update] }), ...api } } as unknown as LensRuntimeContract;
}

it("merges legacy and board events without repeating mirrored changes or showing comments or raw payloads", () => {
  const events = ticketEvents("i", [update, {...update, itemId: "other", id: "foreign"}], [
    status,
    { ...status, id: "a", type: "item.assigned", payload: { after: {owner: "Bot"} }, createdAt: 3 },
    { ...status, id: "r", type: "review.verdict", payload: {verdict: "HOLD", body: "Check inputs", stdout: "private"}, createdAt: 4 },
    { ...status, id: "c", type: "item.commented", payload: {body: "private"} },
    { ...status, id: "d", key: "other" },
  ]);
  expect(events.map(e => e.summary)).toEqual(["Held · Check inputs", "Assigned to Bot", update.body]);
  expect(events[0]?.timestampMs).toBe(4000);
  expect(JSON.stringify(events)).not.toContain("private");
});

it("labels confirmed inbox assignments once even when mirrored, never inferring from non-urgent intent", () => {
  const mirror = { ...update, kind: "assignee_change" as const, body: "Assigned to Bot" };
  const event = { ...status, type: "item.assigned", payload: { after: {owner:"Bot"}, skipInbox: false } };
  expect(ticketEvents("i", [mirror], [event]).map(e => e.summary)).toEqual(["Assigned to Bot"]);
  const receipt = { ...status, id: "receipt", type: "inbox.queued", createdAt: 4,
    payload: { itemId:"i", rule:"assigned,comment", recipientId:"Bot", queuedInInbox:true, topic:"private" } };
  expect(ticketEvents("i", [mirror], [event, receipt, receipt,
    {...receipt, id:"other", payload:{...receipt.payload, rule:"reassigned"}},
    {...receipt, id:"no", payload:{...receipt.payload, queuedInInbox:false}},
  ]).map(e => e.summary)).toEqual(["Assignment to Bot · queued in inbox", "Assigned to Bot"]);
});

it("keeps compact subtasks open on ticket refresh and preserves nested card interaction", () => {
  const child = { ...item, id: "child", title: "Check playback", parent_id: item.id };
  const view = (story: ActionItem) => <TaskSubtasks compact story={story} subtasks={[child]}
    depth={0} onOpenOwn={null} renderOpen={() => <p>Nested detail</p>} />;
  const { rerender } = render(view(item));
  const summary = screen.getByText("Subtasks · 0/1");
  expect(summary.closest("details")?.open).toBe(false);
  fireEvent.click(summary);
  fireEvent.click(screen.getByRole("button", { name: "Open Check playback" }));
  rerender(view({...item, updatedAt: 3000}));
  expect(summary.closest("details")?.open).toBe(true);
  expect(screen.getByText("Nested detail")).toBeTruthy();
});

it("uses the ticket's typed, active Story evidence, not stale metadata or other tickets' links", () => {
  const design = { id:"doc", fromId:item.id, kind:"documented_by", toType:"document", toRef:"/design-v3.html",
    state:"active", metadata:{docKind:"design"}, toVersion:null, createdAt:1, updatedAt:2 };
  render(<TicketPage item={{ ...item, metadata:{design:"stale.html", tests:"stale test"},
    boardLinks:[design, {...design, id:"test", kind:"tested_by", toType:"test_case", toRef:"check changes"},
      {...design, id:"old", state:"superseded", toRef:"old.html", updatedAt:3},
      {...design, id:"other", fromId:"other", toRef:"different.html", updatedAt:4}] }}
    editing={false} story="Story" subtasks={null} comments={null} related={null}/>);
  const story = document.querySelector(".ticket-story")?.textContent;
  expect(story).toContain("design-v3.html");
  expect(story).toContain("check changes");
  expect(story).not.toMatch(/old.html|different.html|stale/);
});

it("keeps activity read-only, filters by work kind, refreshes from the board lane", async () => {
  const listBoardEvents = vi.fn(async () => ({ events: [status] }));
  const listBoardActivity = vi.fn(async () => ({ events: [{
      eventId: "test", timestampMs: 3000, kind: "test.run", agentId: "", summary: "Suite finished",
      exitCode: 0, testTotals: {passed: 5, failed: 0},
    }], nextCursor: null }));
  render(<LensRuntimeProvider runtime={runtime({ listBoardEvents, listBoardActivity })}>
    <TicketActivity item={item} />
  </LensRuntimeProvider>);
  expect(await screen.findByLabelText("Todo → Done")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"Tests"}));
  expect(screen.queryByLabelText("Todo → Done")).toBeNull();
  expect(screen.getByText("5 passed · 0 failed")).toBeTruthy();
  const before = listBoardEvents.mock.calls.length;
  const activityBefore = listBoardActivity.mock.calls.length;
  fireEvent(window, new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT));
  await waitFor(() => expect(listBoardEvents.mock.calls.length).toBeGreaterThan(before));
  expect(listBoardActivity.mock.calls.length).toBeGreaterThan(activityBefore);
});

it("filters cmd.exec and projects only condensed fields, once per event", async () => {
  const command = {
    eventId: "cmd", timestampMs: 3000, kind: "cmd.exec", agentId: "", summary: "cargo test",
    exitCode: 1, durationMs: 158000, stdout: "private",
  };
  const events = ticketEvents(item.id, [], [], [command, command]);
  expect(events).toHaveLength(1);
  expect(events[0]).not.toHaveProperty("stdout");
  const listBoardActivity = async () => ({ events: [command], nextCursor: null });
  render(<LensRuntimeProvider runtime={runtime({ listBoardActivity })}>
    <TicketActivity item={item} />
  </LensRuntimeProvider>);
  await screen.findByLabelText("Todo → Done");
  fireEvent.click(screen.getByRole("button", { name: "Commands" }));
  expect(screen.getByText("cargo test")).toBeTruthy();
  expect(screen.getByText("Failed").getAttribute("data-verdict")).toBe("HOLD");
  expect(screen.getByText("2m 38s")).toBeTruthy();
  expect(screen.queryByLabelText("Todo → Done")).toBeNull();
});

it("loads the producer cursor, retries a failed page without losing prior rows and deduplicates overlaps", async () => {
  const event = { eventId: "a", timestampMs: 3000, agentId: "", kind: "cmd.exec", summary: "cargo test" };
  const listBoardActivity = vi.fn()
    .mockResolvedValueOnce({ events: [event], nextCursor: "older" })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ events: [event, { ...event, eventId: "b", summary: "cargo build" }], nextCursor: null });
  render(<LensRuntimeProvider runtime={runtime({ listBoardActivity })}><TicketActivity item={item}/></LensRuntimeProvider>);
  await screen.findByText("cargo test");
  expect(listBoardActivity).toHaveBeenCalledWith({ itemId: "i", limit: 30 });
  fireEvent.click(screen.getByText("Earlier activity"));
  await screen.findByRole("alert");
  expect(screen.getByText("cargo test")).toBeTruthy();
  fireEvent.click(screen.getByText("Retry"));
  await screen.findByText("cargo build");
  expect(listBoardActivity).toHaveBeenLastCalledWith({ itemId: "i", limit: 30, cursor: "older" });
  expect(screen.getAllByText("cargo test")).toHaveLength(1);
  expect(screen.queryByText("Earlier activity")).toBeNull();
});

function watchActivity(listBoardActivity: ReturnType<typeof vi.fn>) {
  const api = runtime({ listBoardActivity });
  return renderHook(() => useBoardActivity(item.id), {
    wrapper: ({ children }: { children: ReactNode }) => <LensRuntimeProvider runtime={api}>{children}</LensRuntimeProvider>,
  });
}

it("polls just the head, retaining loaded older activity and its cursor until the head no longer overlaps", async () => {
  vi.useFakeTimers();
  const page = (ids: string, nextCursor: string | null) => ({
    events: [...ids].map(eventId => ({ eventId, summary:eventId })), nextCursor,
  });
  const list = vi.fn()
    .mockResolvedValueOnce(page("cd", "d"))
    .mockResolvedValueOnce(page("ef", "f"))
    .mockResolvedValueOnce(page("bc", "c"))
    .mockResolvedValueOnce(page("fg", null))
    .mockResolvedValueOnce(page("xy", "y"));
  const { result } = watchActivity(list);
  await act(async () => {});
  await act(async () => { result.current.more?.(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(list).toHaveBeenLastCalledWith({itemId:"i", limit:30});
  const ids = () => result.current.rows.map(row => row.eventId).join("");
  expect(ids()).toBe("bcdef");
  await act(async () => { result.current.more?.(); });
  expect(list).toHaveBeenLastCalledWith({itemId:"i", limit:30, cursor:"f"});
  expect(ids()).toBe("bcdefg");
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(ids()).toBe("xy");
  expect(result.current.more).toBeTruthy();
});

it("pauses hidden activity, backs off failed polls, and does not overlap a pending read or poll after unmount", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let release!: () => void;
  const list = vi.fn().mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({events:[], nextCursor:null});
  })).mockRejectedValue(new Error("offline"));
  const { unmount } = watchActivity(list);
  const advance = (ms:number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await advance(30000);
  expect(list).toHaveBeenCalledTimes(1);
  await act(async () => { release(); });
  await advance(5000);
  expect(list).toHaveBeenCalledTimes(2);
  await advance(9999);
  expect(list).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(list).toHaveBeenCalledTimes(3);
  visibility.mockReturnValue("hidden");
  fireEvent(document, new Event("visibilitychange"));
  fireEvent(window, new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT));
  await advance(60000);
  expect(list).toHaveBeenCalledTimes(3);
  visibility.mockReturnValue("visible");
  await act(async () => { fireEvent(document, new Event("visibilitychange")); });
  expect(list).toHaveBeenCalledTimes(4);
  unmount();
  await advance(60000);
  expect(list).toHaveBeenCalledTimes(4);
});

it("offers project linking for plain tickets even before review, never for linked tickets", () => {
  const onLinkProject = vi.fn();
  const page = (egregoreProjectId = "") => <TicketPage item={{ ...item, egregoreProjectId }}
    editing={false} onLinkProject={onLinkProject} story="Story" subtasks={null} comments={null} related={null}/>;
  const view = render(page());
  expect(screen.getByText("Not delivered: no PM")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Link to project" }));
  expect(onLinkProject).toHaveBeenCalledOnce();
  view.rerender(page("project"));
  expect(screen.queryByText("Not delivered: no PM")).toBeNull();
  expect(screen.queryByText("Link to project")).toBeNull();
});

it("suppresses only explicitly removable automatic links and rereads the board on success", async () => {
  const link = { id: "branch", fromId: item.id, kind: "implemented_in", toType: "branch", toRef: "fix/t12",
    origin: "auto", rule: "branch_name", removable: true };
  const listBoardLinks = vi.fn().mockResolvedValueOnce({ links: [
    link, { ...link, id: "keep", toRef: "main", origin: "manual" },
  ] }).mockResolvedValue({ links: [] });
  const removeBoardLink = vi.fn().mockRejectedValueOnce(new Error("refused")).mockResolvedValue({ removed: true });
  render(<LensRuntimeProvider runtime={runtime({ listBoardLinks, removeBoardLink })}>
    <TicketPage item={item} editing={false} story="Story body" subtasks={null} comments={null} related={null} />
  </LensRuntimeProvider>);
  await screen.findByTitle("Auto-linked from branch name");
  fireEvent.click(screen.getByText("Work & tests"));
  expect(screen.queryByLabelText("Remove auto-link to main")).toBeNull();
  expect(screen.getByLabelText("Remove link to main")).toBeTruthy();
  const button = screen.getByLabelText("Remove auto-link to fix/t12");
  fireEvent.click(button);
  await screen.findByRole("alert");
  expect(removeBoardLink).toHaveBeenCalledWith({ itemId: "i", linkId: "branch", suppressAuto: true });
  fireEvent.click(button);
  await waitFor(() => expect(screen.queryByText("fix/t12")).toBeNull());
});

it("removes a manual link without suppressing future attribution", async () => {
  const listBoardLinks = vi.fn().mockResolvedValueOnce({ links: [
    { id: "manual", fromId: item.id, kind: "documented_by", toType: "document", toRef: "/test/incident.md",
      origin: "manual", metadata: { docKind: "rca" }, removable: true },
  ] }).mockResolvedValue({ links: [] });
  const removeBoardLink = vi.fn().mockResolvedValue({ removed:true });
  render(<LensRuntimeProvider runtime={runtime({ listBoardLinks, removeBoardLink })}>
    <TicketPage item={item} editing={false} story="Story body" subtasks={null} comments={null} related={null} />
  </LensRuntimeProvider>);
  await screen.findByText("RCA");
  fireEvent.click(screen.getByText("Work & tests"));
  fireEvent.click(screen.getByLabelText("Remove link to /test/incident.md"));
  await waitFor(() => expect(screen.queryByText("RCA")).toBeNull());
  expect(removeBoardLink).toHaveBeenCalledWith({ itemId: "i", linkId: "manual", suppressAuto:false });
});

it("shows automatic link provenance, and a plug-in's tab only while the plug-in is there", async () => {
  const seats = vi.spyOn(host, "useSeatedSurfaces").mockReturnValue([]);
  const seat = (Render: host.SeatedSurface["Render"]): host.SeatedSurface =>
    ({ pluginId: "lens.sample", surfaceId: "a", label: "Sample", showsNotes: [], Render });
  const withSample = (name: string) => name === "ticket-tab" ? [seat(({ params }) => <p>Of {String(params.ticket)}</p>)]
    : name === "ticket-mark" ? [seat(() => <i>at work</i>)] : [];
  const api = runtime({ listBoardLinks: async () => ({ links: [{
    id: "branch", fromId: item.id, kind: "implemented_in", toType: "branch", toRef: "fix/t12-test",
    metadata: { origin: "auto", rule: "branch_name" },
  }] }) });
  const page = () => <LensRuntimeProvider runtime={api}>
    <TicketPage item={{ ...item, ref: "T-12" }} editing={false} story="Story body" subtasks={null} comments={null} related={null} />
  </LensRuntimeProvider>;
  const view = render(page());
  expect(await screen.findByTitle("Auto-linked from branch name")).toBeTruthy();
  const names = () => [...screen.getByRole("navigation", { name: "Task sections" }).querySelectorAll("button")].map(button => button.textContent);
  expect(names()).toEqual(["Brief", "Review", "Updates"]);
  seats.mockImplementation(withSample);
  view.rerender(page());
  expect(names()).toEqual(["Brief", "Review", "Updates", "Sampleat work"]);
  fireEvent.click(screen.getByRole("button", { name: /Sample/ }));
  expect(screen.getByText("Of T-12")).toBeTruthy();
  seats.mockReturnValue([]);
  view.rerender(page());
  expect(names()).toEqual(["Brief", "Review", "Updates"]);
  expect(screen.getByRole("button", { name: "Brief" }).getAttribute("aria-pressed")).toBe("true");
});

it("projects each round's reviewer and verdict, newest first, without substituting the assignee", async () => {
  const listReviewRounds = vi.fn(async () => ({rounds: [
    { round: 1, roundRef: "a", reviewerId: "triage", pin: "abc123", verdict: "HOLD", body:"Missing test" },
    { round: 2, roundRef: "b", reviewerId: "tester", pin: "def456", verdict: "PASS", body:"Verified" },
  ]}));
  render(<LensRuntimeProvider runtime={runtime({ listReviewRounds })}>
    <TicketReview item={{...item, assignee:{type:"profile",id:"builder"}}} />
  </LensRuntimeProvider>);
  expect(await screen.findByText("Passed · Round 2")).toBeTruthy();
  expect(listReviewRounds).toHaveBeenCalledWith("i");
  expect(screen.getByText("tester")).toBeTruthy();
  expect(screen.getByText("Held · Round 1").closest("details")?.open).toBe(false);
  expect(screen.getByText("triage")).toBeTruthy();
  expect(screen.queryByText("builder")).toBeNull();
});

it("displays git provenance on push/commit links and moves a link to another ticket", async () => {
  const commitLink = {
    id: "lnk_pin1",
    fromId: item.id,
    kind: "implemented_in",
    toType: "pin",
    toRef: "deadbeef9",
    toVersion: "feat/t12-work-keeper",
    origin: "auto",
    rule: "branch_name",
    metadata: { agentName: "keeper", harness: "codex", model: "o3", origin: "auto", rule: "branch_name" },
  };
  const pushLink = {
    id: "lnk_push1",
    fromId: item.id,
    kind: "implemented_in",
    toType: "push",
    toRef: "origin/feat/t12-work-keeper",
    toVersion: "deadbeef9",
    origin: "auto",
    rule: "branch_name",
    metadata: { agentName: "keeper", harness: "agy", model: "gemini-2.5-pro", origin: "auto", rule: "branch_name" },
  };
  const listBoardLinks = vi.fn()
    .mockResolvedValueOnce({ links: [commitLink, pushLink] })
    .mockResolvedValue({ links: [pushLink] });
  const reattributeBoardLink = vi.fn().mockResolvedValue({
    ok: true,
    moved: true,
    linkId: "lnk_pin2",
    fromItemId: item.id,
    toItemId: "other",
    toType: "pin",
    toRef: "deadbeef9",
  });
  render(<LensRuntimeProvider runtime={runtime({ listBoardLinks, reattributeBoardLink })}>
    <TicketPage item={{ ...item, ref: "T-12" }} editing={false} story="Story body" subtasks={null} comments={null} related={null} />
  </LensRuntimeProvider>);
  await screen.findByText("keeper · codex · o3");
  expect(screen.getByText("keeper · agy · gemini-2.5-pro")).toBeTruthy();
  expect(screen.getByText("Push")).toBeTruthy();
  expect(screen.getByText("origin/feat/t12-work-keeper")).toBeTruthy();

  fireEvent.click(screen.getByLabelText("Move deadbeef9 to another task"));
  const input = screen.getByLabelText("Target task for deadbeef9");
  fireEvent.change(input, { target: { value: "t-99" } });
  fireEvent.click(screen.getByRole("button", { name: "Move" }));

  await waitFor(() => expect(reattributeBoardLink).toHaveBeenCalledWith({
    linkId: "lnk_pin1",
    toItemRef: "T-99",
    fromItemRef: "T-12",
  }));
  await waitFor(() => expect(screen.queryByText("keeper · codex · o3")).toBeNull());
});

it("renders multiple linked mock-ups in briefOrder inside the Design row", () => {
  const second = {
    id: "m2", fromId: item.id, kind: "approved_mockup", toType: "mockup",
    toRef: "/tmp/analytics-mockups/usage-blocks-v1.html",
    state: "active", metadata: { docType: "mockup", docKind: "mockup", label: "usage-blocks-v1.html", briefOrder: 1, origin: "auto", rule: "brief_parse" },
    toVersion: null, createdAt: 1, updatedAt: 5,
  };
  const first = {
    id: "m1", fromId: item.id, kind: "approved_mockup", toType: "mockup",
    toRef: "/tmp/analytics-mockups/checker-v1.html",
    state: "active", metadata: { docType: "mockup", docKind: "mockup", label: "checker-v1.html", briefOrder: 0, origin: "auto", rule: "brief_parse" },
    toVersion: null, createdAt: 2, updatedAt: 2,
  };
  render(<TicketPage item={{ ...item, boardLinks: [second, first] }}
    editing={false} story="Story" subtasks={null} comments={null} related={null} />);
  const storyEl = document.querySelector(".ticket-story")!;
  expect(storyEl.textContent).not.toContain("No mock-up linked");
  const chips = Array.from(storyEl.querySelectorAll(".ticket-evidence-item")).map(el => el.textContent?.trim() ?? "");
  expect(chips).toHaveLength(2);
  expect(chips[0]).toContain("checker-v1.html");
  expect(chips[1]).toContain("usage-blocks-v1.html");
});

it("opens a ticket that a chat named with its history already there, and asks anew for it", async () => {
  const said = (id: string, content: string) => ({ id, role: "assistant" as const, content, timestamp: 1, kind: "message" as const });
  const refs = host.mentionedTickets([said("a", "T-9 and T-12"), said("b", "T-12, then T-9 again"), said("c", "nothing")]);
  expect(refs).toEqual(["T-9", "T-12"]);
  vi.stubGlobal("requestIdleCallback", (run: () => void) => setTimeout(run));
  vi.stubGlobal("cancelIdleCallback", (timer: number) => clearTimeout(timer));
  vi.spyOn(store, "readActionBoardItems").mockReturnValue([{ ...item, ref: "T-12" }]);
  const api = {
    listUpdates: vi.fn(async () => ({ updates: [update] })),
    listBoardEvents: vi.fn(async () => ({ events: [status] })),
    listReviewRounds: vi.fn(async () => ({ rounds: [] })),
    listBoardActivity: vi.fn(async () => ({ events: [], nextCursor: null })),
  };
  const ready = runtime(api);
  readTicketsAhead(refs, ready);
  await waitFor(() => expect(api.listBoardActivity).toHaveBeenCalledTimes(1));
  await act(async () => undefined);
  const first: boolean[] = [];
  const { result } = renderHook(() => { const read = useTicketHappened({ ...item, ref: "T-12" }); first.push(read.loading); return read; },
    { wrapper: ({ children }: { children: ReactNode }) => <LensRuntimeProvider runtime={ready}>{children}</LensRuntimeProvider> });
  expect(first[0]).toBe(false);
  expect(result.current.rows.length).toBeGreaterThan(0);
  await waitFor(() => expect(api.listUpdates).toHaveBeenCalledTimes(2));
  vi.unstubAllGlobals();
});

it("reads a named ticket once the board has loaded it, and no further one after the chat is hidden", async () => {
  vi.stubGlobal("requestIdleCallback", (run: () => void) => setTimeout(run));
  vi.stubGlobal("cancelIdleCallback", (timer: number) => clearTimeout(timer));
  const loaded = vi.spyOn(store, "readActionBoardItems").mockReturnValue([]);
  let boardChanged = () => {};
  vi.spyOn(store, "subscribeActionBoardItems").mockImplementation((listener) => { boardChanged = listener; return () => {}; });
  let answer = () => {};
  const listBoardActivity = vi.fn(async (_request: unknown) => {
    await new Promise<void>((done) => { answer = done; });
    return { events: [], nextCursor: null };
  });
  const settle = () => act(() => new Promise<void>((done) => { setTimeout(done, 20); }));
  const stop = readTicketsAhead(["T-31", "T-32"], runtime({
    listUpdates: vi.fn(async () => ({ updates: [] })),
    listBoardEvents: vi.fn(async () => ({ events: [] })),
    listReviewRounds: vi.fn(async () => ({ rounds: [] })),
    listBoardActivity,
  }));
  await settle();
  expect(listBoardActivity).not.toHaveBeenCalled();
  loaded.mockReturnValue([{ ...item, id: "late-first", ref: "T-31" }, { ...item, id: "late-second", ref: "T-32" }]);
  boardChanged();
  await waitFor(() => expect(listBoardActivity).toHaveBeenCalledTimes(1));
  stop();
  answer();
  await settle();
  expect(listBoardActivity).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});
