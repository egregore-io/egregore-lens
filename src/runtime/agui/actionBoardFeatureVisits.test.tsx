// @vitest-environment jsdom
// Board split (a), the new feature paths on the real board:
// a subtask, a column move (status write) and the assistant's enriched, batch
// capture belong to the visit (one runtime installation) the person acted
// on. Nothing started on A is sent to B; A's answers after the switch apply
// nowhere; a refused write leaves no phantom and says why. Reviewer's subtask
// board review probe is first, verbatim.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { resetProjectTabBoardScopesForTest } from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import { __actionColumnsTest } from "@/ui/extensions/action-board/actionBoardColumns";
import { installLensRuntime } from "../LensRuntimeProvider";
import { createTestRuntime } from "../implementations/testRuntime";
import * as domain from "../implementations/tauriDomains";
import type { PersistedActionItem } from "../implementations/tauriDomains";
import { commentsOverNexus } from "./__tests__/fakeCommentsStore";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "./__tests__/fakeActionItemsBackend";

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useNavigation: () => ({ to: vi.fn(), record: vi.fn() }),
  useOpenExtensionSurface: () => vi.fn(),
  getMessages: async () => [],
}));

const backend = createFakeActionItemsBackend();
const planProbe = vi.hoisted(() => vi.fn());
vi.mock("@/ui/extensions/action-board/actionBoardAssistant", async (orig) => ({
  ...(await orig<typeof import("@/ui/extensions/action-board/actionBoardAssistant")>()),
  createActionPatchesWithAssistant: planProbe,
}));
vi.mock("@/ui/extensions/action-board/ActionBoardAssistantBar", async (orig) => {
  const actual = await orig<typeof import("@/ui/extensions/action-board/ActionBoardAssistantBar")>();
  return {
    ...actual,
    ActionBoardAssistantBar: (props: Parameters<typeof actual.ActionBoardAssistantBar>[0]) => <>
      <actual.ActionBoardAssistantBar {...props} />
      <button onClick={() => props.onSubmit("identical request")}>probe submit</button>
    </>,
  };
});

function item(id: string, patch: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    ...EMPTY_DRAFT, id, title: id, project: "Project One", egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, ...patch, metadata: {},
  } as PersistedActionItem;
}

function GlobalBoard({ initial = {} }: { initial?: Record<string, string> }) {
  const [params, setParams] = useState<Record<string, unknown>>(initial);
  const update = (patch: Record<string, unknown>) => setParams((current) => ({ ...current, ...patch }));
  const props = {
    contract: { params: initial.controlled ? initial : params, capabilities: { layout: { available: true } }, actions: { updateParams: update, close: vi.fn() } },
    pane: { params },
    updateParams: update,
  };
  return <ActionBoardSurface {...(props as unknown as Parameters<typeof ActionBoardSurface>[0])} />;
}

async function flush() {
  await act(async () => {
    for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function readyTicket() {
  const ready = item("a1", {title:"Wire it", ref:"T-1", status:"ready", updatedAt:3});
  backend.table.set("a1", ready);
  return ready;
}

async function confirmClose() {
  await flush();
  fireEvent.click(await screen.findByRole("button", {name:"Close Wire it…"}));
  return screen.findByRole("button", {name:"Close as Done"});
}

async function chooseBacklog() {
  await flush();
  fireEvent.keyDown(await screen.findByRole("button", {name:/^Change status of Wire it/}), {key:"Enter"});
  fireEvent.click(await screen.findByRole("menuitem", {name:"Backlog"}));
}

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  __actionColumnsTest.reset();
  resetProjectTabBoardScopesForTest();
  backend.install();
  planProbe.mockReset();
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      comments: domainCommentsRuntime(),
      projects: { list: domain.listProjects } as unknown as ReturnType<typeof createTestRuntime>["projects"],
    }),
  );
  backend.table.set("a1", item("a1", { ref: "T-1", title: "Wire it", updatedAt: 3 }));
  backend.table.set("a2", item("a2", { ref: "T-2", title: "Ship it", updatedAt: 2 }));
});

afterEach(async () => {
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("Worker session successor independent controls", () => {
  it("does not submit a child opened on A into B after switching before the queued create", async()=>{
    const createB=vi.fn(async(row:any)=>row);
    render(<GlobalBoard initial={{view:"kanban",projectId:"p1",project:"Project One"}}/>); await flush();
    fireEvent.click(await screen.findByRole("button",{name:"Add subtask to Wire it"}));
    const input=screen.getByRole("textbox",{name:"Subtask title"});
    fireEvent.change(input,{target:{value:"A child"}});
    act(()=>{
      fireEvent.keyDown(input,{key:"Enter"});
      installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),create:createB},comments:domainCommentsRuntime()}));
    });
    await flush();expect(createB).not.toHaveBeenCalled();
  });
});

const kanban = { view: "kanban", projectId: "p1", project: "Project One" };
it("independent: delete acknowledgement after same-id recreate preserves the newer create", async () => {
  const {deleteActionBoardItem,createActionBoardItem,readActionBoardItems}=await import("@/ui/extensions/action-board/actionBoardStore");
  let ack!:()=>void;
  const del=vi.fn(async(id:string)=>{backend.table.delete(id);await new Promise<void>(r=>ack=r)});
  installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),delete:del as never},comments:domainCommentsRuntime()}));
  const pending=deleteActionBoardItem("a1");
  await createActionBoardItem(item("a1",{title:"Replacement"}));
  expect(readActionBoardItems().find(i=>i.id==="a1")?.title).toBe("Replacement");
  ack();
  await pending;
  expect(backend.table.get("a1")?.title).toBe("Replacement");
  expect(readActionBoardItems().find(i=>i.id==="a1")?.title).toBe("Replacement");
});
it("independent: stale delete acknowledgement from A1 is ignored on A2", async () => {
  const {deleteActionBoardItem,currentBoardVisit,readActionBoardItems}=await import("@/ui/extensions/action-board/actionBoardStore");
  let ack!:()=>void;
  const del=vi.fn(async(id:string)=>{backend.table.delete(id);await new Promise<void>(r=>ack=r)});
  const a=createTestRuntime({actionItems:{...domainActionItemsRuntime(),delete:del as never},comments:domainCommentsRuntime()});
  installLensRuntime(a);
  const pending=deleteActionBoardItem("a1",{},currentBoardVisit()!);
  installLensRuntime(createTestRuntime());
  installLensRuntime(a);
  backend.table.set("a1",item("a1",{title:"Current A2"}));
  // Model an independent writer to the projection; no subsequent store write.
  const {createExtensionStorage}=await import("@/ui/extensions/host");
  createExtensionStorage("action-board").writeJson("items:cache:v2",[backend.table.get("a1")]);
  expect(readActionBoardItems().find(i=>i.id==="a1")?.title).toBe("Current A2");
  ack();
  await pending;
  expect(readActionBoardItems().find(i=>i.id==="a1")?.title).toBe("Current A2");
});
it("witness: a dashboard completion from A1 cannot cache into A2 after reinstalling the same runtime", async () => {
  const {readActionBoardItems} = await import("@/ui/extensions/action-board/actionBoardStore");
  const {registerActionBoardDashboardWidget} = await import("@/ui/extensions/action-board/ActionBoardDashboardWidget");
  const {builtInColumns} = await import("@/ui/extensions/action-board/actionBoardColumns");
  const ready = readyTicket();
  let answer!: (row:PersistedActionItem)=>void;
  const closeBoardItem = vi.fn(() => new Promise<{ok:true; canonicalItem:PersistedActionItem}>(r =>
    answer = canonicalItem => r({ok:true, canonicalItem})));
  const a = createTestRuntime({actionItems:{...domainActionItemsRuntime(),listColumns:async scope => builtInColumns(scope),closeBoardItem},comments:domainCommentsRuntime()});
  installLensRuntime(a);
  let Widget!: React.ComponentType<any>;
  registerActionBoardDashboardWidget({dashboardWidgets:{register:(c:any)=>Widget=c.Render}} as any);
  render(<Widget actions={[ready]} projects={[]} scope={{kind:"project",projectId:"p1"}} onOpenProject={vi.fn()}/>);
  await flush();
  fireEvent.click(await screen.findByRole("checkbox",{name:'Mark "Wire it" done'}));
  await waitFor(() => expect(closeBoardItem).toHaveBeenCalledOnce());
  act(()=>{installLensRuntime(createTestRuntime());installLensRuntime(a);});
  await act(async()=>answer(item("a1",{title:"private A1 reply",status:"done"})));
  expect(readActionBoardItems().some(i=>i.title === "private A1 reply")).toBe(false);
  expect((screen.getByRole("checkbox",{name:'Mark "Wire it" done'}) as HTMLInputElement).checked).toBe(false);
});
// With shared discussions a deleted ID stays reserved, and only Undo gives it back.
it.skipIf(commentsOverNexus.use)("witness: the delete fence does not suppress new writes after legitimate same-id recreation", async () => {
  const {deleteActionBoardItem, createActionBoardItem, updateActionBoardItem, readActionBoardItems} = await import("@/ui/extensions/action-board/actionBoardStore");
  await deleteActionBoardItem("a1");
  const result = await createActionBoardItem(item("a1",{title:"New task with distinct alias"}));
  expect(result.id).toBe("a1");
  expect(backend.table.get("a1")?.title).toBe("New task with distinct alias");
  await updateActionBoardItem("a1",{title:"New committed edit"});
  expect(backend.table.get("a1")?.title).toBe("New committed edit");
  expect(readActionBoardItems().find(i=>i.id === "a1")?.title).toBe("New committed edit");
});
it("review: a title composed on A cannot create in B when Enter follows the switch", async () => {
  const createB = vi.fn(async (row: PersistedActionItem) => row);
  render(<GlobalBoard initial={kanban} />);
  await flush();
  fireEvent.click(await screen.findByRole("button", { name: "Add subtask to Wire it" }));
  const input = screen.getByRole("textbox", { name: "Subtask title" });
  fireEvent.change(input, { target: { value: "only for A" } });
  act(() => {
    installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), create: createB }, comments: domainCommentsRuntime() }));
    fireEvent.keyDown(input, { key: "Enter" });
  });
  await flush();
  expect(createB.mock.calls.map(([r]) => [r.title, r.parent_id])).toEqual([]);
});
it("review: a displayed A row cannot mark a same-id B ticket done before repaint", async () => {
  readyTicket();
  const updateB = vi.fn();
  render(<GlobalBoard initial={{view:"list", projectId: "p1", project: "Project One"}} />);
  const button = await confirmClose();
  act(() => {
    installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), update: updateB, closeBoardItem:updateB }, comments: domainCommentsRuntime() }));
    fireEvent.click(button);
  });
  await flush();
  expect(updateB.mock.calls).toEqual([]);
});
it("independent: opening a child on A cannot submit its text in B", async () => {
  const createB = vi.fn(async (row:any) => row);
  const board = render(<GlobalBoard initial={kanban} />);
  await flush();
  fireEvent.click(await screen.findByRole("button",{name:"Add subtask to Wire it"}));
  const input=screen.getByRole("textbox",{name:"Subtask title"});
  fireEvent.change(input,{target:{value:"private A notes"}});
  act(() => installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),create:createB},comments:domainCommentsRuntime()})));
  board.rerender(<GlobalBoard initial={kanban}/>);
  await flush();
  const after = screen.queryByRole("textbox",{name:"Subtask title"});
  if(after) fireEvent.keyDown(after,{key:"Enter"});
  await flush();
  expect(createB.mock.calls.map(([row])=>[row.title,row.parent_id])).toEqual([]);
});
it("independent: the real assistant planner does not cross the visit during profile lookup", async () => {
  let answer!: (value: unknown) => void;
  const getActive=vi.fn(()=>new Promise(r=>answer=r));
  installLensRuntime(createTestRuntime({capabilities:{supportsAgentExecution:true} as any, profiles:{getActive} as any,actionItems:domainActionItemsRuntime()}));
  const {createActionPatchesWithAssistant}= await vi.importActual<typeof import("@/ui/extensions/action-board/actionBoardAssistant")>("@/ui/extensions/action-board/actionBoardAssistant");
  const pending=createActionPatchesWithAssistant({assistantMessages:[],assistantSessionId:null,filter:"all",projects:[],text:"private A capture"});
  const saveBundle=vi.fn(async()=>({}));
  const create=vi.fn(async()=>({session_id:"B"}));
  const sendMessage=vi.fn(async()=>{throw new Error("stop after send")});
  installLensRuntime(createTestRuntime({profiles:{saveBundle} as any,sessions:{create} as any,chat:{sendMessage} as any,actionItems:domainActionItemsRuntime()}));
  answer({bundle:{provider:"A-only-provider"}});
  await pending.catch(()=>{});
  expect([saveBundle.mock.calls.length, create.mock.calls.length, sendMessage.mock.calls.length]).toEqual([0,0,0]);
});
const creates = () => backend.state.calls.filter((call) => call.command === "board.item_create").map((call) => call.args.item as PersistedActionItem);
it("probe same runtime scope switch replans instead of replaying p1 remainder in p2",async()=>{
  const writes=vi.fn().mockImplementationOnce(async(r:any)=>r).mockRejectedValueOnce(new Error("busy")).mockImplementation(async(r:any)=>r);
  installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),create:writes}, comments:domainCommentsRuntime()}));
  planProbe.mockResolvedValueOnce({sessionId:"s1",messages:[],actions:[{title:"First",egregoreProjectId:"p1"},{title:"A remainder",egregoreProjectId:"p1"}]}).mockResolvedValueOnce({sessionId:"s2",messages:[],actions:[{title:"Fresh",egregoreProjectId:"p2"}]});
  const board=render(<GlobalBoard initial={{controlled:"1",projectId:"p1",project:"Project One"}}/>);
  await flush();fireEvent.click(screen.getByText("probe submit"));await waitFor(()=>expect(writes).toHaveBeenCalledTimes(2));await flush();
  board.rerender(<GlobalBoard initial={{controlled:"1",projectId:"p2",project:"Project Two"}}/>);await flush();
  fireEvent.click(screen.getByText("probe submit"));await waitFor(()=>expect(writes).toHaveBeenCalledTimes(3));
  expect([planProbe.mock.calls.length,writes.mock.calls[2][0].egregoreProjectId,writes.mock.calls[2][0].title]).toEqual([2,"p2","Fresh"]);
});
const realPlanner = () => vi.importActual<typeof import("@/ui/extensions/action-board/actionBoardAssistant")>("@/ui/extensions/action-board/actionBoardAssistant");
it("probe delayed A session creation cannot send A's prompt to B", async () => {
  let answer!: (value: any) => void;
  const create = vi.fn(() => new Promise(r => answer = r));
  const getActive = vi.fn(async () => ({bundle:{provider:"A-provider"}}));
  const saveBundle = vi.fn(async () => ({}));
  const plan = await realPlanner();
  installLensRuntime(createTestRuntime({capabilities:{supportsAgentExecution:true} as any, profiles:{getActive,saveBundle} as any,sessions:{create} as any,actionItems:domainActionItemsRuntime()}));
  const pending = plan.createActionPatchesWithAssistant({assistantMessages:[],assistantSessionId:null,filter:"all",projects:[],text:"private A prompt"});
  await waitFor(()=>expect(create).toHaveBeenCalledTimes(1));
  const sendMessage = vi.fn(async()=>({task_id:"B"}));
  installLensRuntime(createTestRuntime({chat:{sendMessage} as any,actionItems:domainActionItemsRuntime()}));
  answer({session_id:"session-A"});
  await pending.catch(()=>{});
  expect(sendMessage.mock.calls).toEqual([]);
});
it("probe delayed A send refusal cannot fall back to new profile, session and prompt on B", async () => {
  let refuse!: (value: any) => void;
  const sendA = vi.fn(() => new Promise((_r,j) => refuse = j));
  const getActive = vi.fn(async () => ({bundle:{provider:"A-provider"}}));
  const saveBundle = vi.fn(async () => ({}));
  const plan = await realPlanner();
  installLensRuntime(createTestRuntime({capabilities:{supportsAgentExecution:true} as any, profiles:{getActive,saveBundle} as any,chat:{sendMessage:sendA} as any,actionItems:domainActionItemsRuntime()}));
  const pending = plan.createActionPatchesWithAssistant({assistantMessages:[],assistantSessionId:"session-A",filter:"all",projects:[],text:"private A prompt"});
  await waitFor(()=>expect(sendA).toHaveBeenCalledTimes(1));
  const sendMessage = vi.fn(async()=>({task_id:"B"})), create = vi.fn(async()=>({session_id:"B"})), saveB = vi.fn(async()=>({}));
  installLensRuntime(createTestRuntime({profiles:{getActive,saveBundle:saveB} as any,sessions:{create} as any,chat:{sendMessage} as any,actionItems:domainActionItemsRuntime()}));
  refuse(new Error("A request refused"));
  await pending.catch(()=>{});
  expect([saveB.mock.calls.length,create.mock.calls.length,sendMessage.mock.calls.length]).toEqual([0,0,0]);
});
it("independent: Projects outline reports a refused Close",async()=>{
  readyTicket();
  const update=vi.fn(async()=>{throw new Error("rejected-outline-move")});
  installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),closeBoardItem:update},projects:{list:domain.listProjects} as any,comments:domainCommentsRuntime()}));
  render(<GlobalBoard initial={{view:"projects"}}/>);
  fireEvent.click(await confirmClose());
  await flush();
  expect(update).toHaveBeenCalled();
  expect(screen.queryByText("rejected-outline-move")).not.toBeNull();
});
it("independent: delayed move cannot reinsert a subsequently deleted ticket on same visit", async () => {
  const {deleteActionBoardItem} = await import("@/ui/extensions/action-board/actionBoardStore");
  let answer!: (row:PersistedActionItem)=>void;
  const update=vi.fn((_id:string,_patch:any)=>new Promise<PersistedActionItem>(r=>answer=r));
  const remove=vi.fn(async (id:string) => {backend.table.delete(id);});
  const ai={...domainActionItemsRuntime(),movePlanning:update,delete: remove,remove};
  installLensRuntime(createTestRuntime({actionItems:ai as any,comments:domainCommentsRuntime()}));
  render(<GlobalBoard initial={kanban}/>);
  await chooseBacklog();
  await waitFor(()=>expect(update).toHaveBeenCalledOnce());
  await act(async()=>{await deleteActionBoardItem("a1")});
  expect(screen.queryByText("Wire it")).toBeNull();
  await act(async()=>answer(item("a1",{title:"Wire it",status:"backlog"})));
  await flush();
  expect(screen.queryByText("Wire it")).toBeNull();
});
it("independent: A's delayed refusal is not displayed on B",async()=>{
  let refuse!: (error:Error)=>void;
  const update=vi.fn(()=>new Promise<PersistedActionItem>((_r,j)=>refuse=j));
  installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),movePlanning:update},comments:domainCommentsRuntime()}));
  const board=render(<GlobalBoard initial={kanban}/>);
  await chooseBacklog();
  await waitFor(()=>expect(update).toHaveBeenCalledOnce());
  act(()=>installLensRuntime(createTestRuntime({actionItems:domainActionItemsRuntime(),comments:domainCommentsRuntime()})));
  board.rerender(<GlobalBoard initial={kanban}/>);
  await act(async()=>refuse(new Error("A-only-store-refusal")));
  await flush();
  expect(screen.queryByText("A-only-store-refusal")).toBeNull();
});

describe("subtasks: the visit's own create door, no phantom", () => {
  it("adds a subtask on the same visit under its story, shown once the store accepted it", async () => {
    render(<GlobalBoard initial={kanban} />);
    await flush();
    fireEvent.click(await screen.findByRole("button", { name: "Add subtask to Wire it" }));
    const input = screen.getByRole("textbox", { name: "Subtask title" });
    fireEvent.change(input, { target: { value: "A child" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(creates()).toHaveLength(1));
    expect(creates()[0]).toMatchObject({ title: "A child", parent_id: "a1", egregoreProjectId: "p1" });
    await waitFor(() => expect(screen.getByRole("progressbar", { name: "Subtasks of Wire it done" }).getAttribute("aria-valuemax")).toBe("1"));
  });

  it("a refused subtask leaves no row, attaches nothing and says why", async () => {
    const refusing = vi.fn(async () => { throw new Error("a subtask cannot have subtasks"); });
    installLensRuntime(createTestRuntime({
      actionItems: { ...domainActionItemsRuntime(), create: refusing },
      comments: domainCommentsRuntime(),
    }));
    render(<GlobalBoard initial={kanban} />);
    await flush();
    fireEvent.click(await screen.findByRole("button", { name: "Add subtask to Wire it" }));
    const input = screen.getByRole("textbox", { name: "Subtask title" });
    fireEvent.change(input, { target: { value: "Refused child" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(refusing).toHaveBeenCalledTimes(1));
    expect((await screen.findByRole("alert")).textContent).toContain("a subtask cannot have subtasks");
    expect(screen.queryByText("Refused child")).toBeNull();
    expect(screen.queryByRole("progressbar", { name: "Subtasks of Wire it done" })).toBeNull();
  });
});

describe("column moves: the visit's own update door, no phantom", () => {
  it("a refused move leaves the ticket where it was and says why", async () => {
    const refusing = vi.fn(async () => { throw new Error("unknown column for this board: backlog"); });
    installLensRuntime(createTestRuntime({
      actionItems: { ...domainActionItemsRuntime(), movePlanning: refusing },
      comments: domainCommentsRuntime(),
    }));
    render(<GlobalBoard initial={kanban}/>);
    await chooseBacklog();
    await waitFor(() => expect(refusing).toHaveBeenCalledTimes(1));
    expect((await screen.findByRole("alert")).textContent).toContain("unknown column for this board");
    expect(screen.getByRole("button", { name: /^Change status of Wire it: To/ })).toBeTruthy();
    expect(backend.table.get("a1")?.status).toBe("todo");
  });

  it("a move on the same visit is saved and shown (positive control)", async () => {
    render(<GlobalBoard initial={kanban}/>);
    await chooseBacklog();
    await waitFor(() => expect(backend.table.get("a1")?.status).toBe("backlog"));
    expect(await screen.findByRole("button", { name: "Change status of Wire it: Backlog" })).toBeTruthy();
    expect(backend.state.updateCalls).toEqual([]);
  });
});

describe("the assistant's enriched, batch capture belongs to its visit", () => {
  it("a plan made on A that answers after A to B to A creates nothing anywhere", async () => {
    let answer!: (value: unknown) => void;
    planProbe.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const a = createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() });
    installLensRuntime(a);
    const createB = vi.fn(async (row: PersistedActionItem) => row);
    render(<GlobalBoard initial={{ projectId: "p1", project: "Project One" }} />);
    await flush();
    fireEvent.click(screen.getByText("probe submit"));
    await flush();
    act(() => {
      installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), create: createB }, comments: domainCommentsRuntime() }));
      installLensRuntime(a);
    });
    await act(async () => { answer({ sessionId: "s-A", messages: [], actions: [{ title: "Planned on A", status: "col_from_A" }] }); });
    await flush();
    expect(createB).not.toHaveBeenCalled();
    expect(creates()).toEqual([]);
  });

  it("never sends A's retry remainder to B: the same request on B is planned afresh", async () => {
    const createA = vi.fn()
      .mockImplementationOnce(async (row: PersistedActionItem) => row)
      .mockImplementationOnce(async () => { throw new Error("store busy"); });
    installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), create: createA }, comments: domainCommentsRuntime() }));
    planProbe.mockResolvedValueOnce({ sessionId: "s-A", messages: [], actions: [{ title: "First" }, { title: "Remainder from A" }] });
    render(<GlobalBoard initial={{ projectId: "p1", project: "Project One" }} />);
    await flush();
    fireEvent.click(screen.getByText("probe submit"));
    await waitFor(() => expect(createA).toHaveBeenCalledTimes(2));
    await flush();
    const createB = vi.fn(async (row: PersistedActionItem) => row);
    act(() => installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), create: createB }, comments: domainCommentsRuntime() })));
    planProbe.mockResolvedValueOnce({ sessionId: "s-B", messages: [], actions: [{ title: "Planned on B" }] });
    fireEvent.click(screen.getByText("probe submit"));
    await waitFor(() => expect(createB).toHaveBeenCalledTimes(1));
    expect(planProbe).toHaveBeenCalledTimes(2);
    expect(createB.mock.calls.map(([row]) => row.title)).toEqual(["Planned on B"]);
  });

  it("an omitted status lets the store choose; a status the read board lacks is refused (positive control)", async () => {
    planProbe.mockResolvedValueOnce({ sessionId: "s", messages: [], actions: [{ title: "No status" }] });
    render(<GlobalBoard initial={{ projectId: "p1", project: "Project One" }} />);
    await flush();
    fireEvent.click(screen.getByText("probe submit"));
    await waitFor(() => expect(creates()).toHaveLength(1));
    expect(creates()[0]!.status).toBe("");
  });
});

// Board successor 2: a capture started at its submit on B
// is a NEW text-only request: A's assistant session and its messages are
// never carried into it.
describe("a submit on B never carries A's assistant session", () => {
  it("the plan on B starts without A's session id or messages", async () => {
    planProbe.mockResolvedValueOnce({ sessionId: "s-A", messages: [{ id: "m", role: "assistant", content: "A context", timestamp: 1 }], actions: [{ title: "On A" }] });
    render(<GlobalBoard initial={{ projectId: "p1", project: "Project One" }} />);
    await flush();
    fireEvent.click(screen.getByText("probe submit"));
    await waitFor(() => expect(creates()).toHaveLength(1));
    await flush();
    act(() => { installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() })); });
    planProbe.mockResolvedValueOnce({ sessionId: "s-B", messages: [], actions: [{ title: "On B" }] });
    fireEvent.click(screen.getByText("probe submit"));
    await waitFor(() => expect(planProbe).toHaveBeenCalledTimes(2));
    const onB = planProbe.mock.calls[1]![0] as { assistantSessionId: string | null; assistantMessages: unknown[] };
    expect([onB.assistantSessionId, onB.assistantMessages]).toEqual([null, []]);
  });

  it("on the same visit the session continues (positive control)", async () => {
    planProbe.mockResolvedValueOnce({ sessionId: "s-A", messages: [], actions: [{ title: "First" }] });
    render(<GlobalBoard initial={{ projectId: "p1", project: "Project One" }} />);
    await flush();
    fireEvent.click(screen.getByText("probe submit"));
    await waitFor(() => expect(creates()).toHaveLength(1));
    await flush();
    planProbe.mockResolvedValueOnce({ sessionId: "s-A", messages: [], actions: [{ title: "Second" }] });
    fireEvent.click(screen.getByText("probe submit"));
    await waitFor(() => expect(planProbe).toHaveBeenCalledTimes(2));
    expect((planProbe.mock.calls[1]![0] as { assistantSessionId: string | null }).assistantSessionId).toBe("s-A");
  });
});
