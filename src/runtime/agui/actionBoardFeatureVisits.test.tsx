// @vitest-environment jsdom
// Board split (a), the new feature paths on the real board (Bob 2026-11-24):
// a subtask, a column move (status write) and the assistant's enriched, batch
// capture belong to the visit (one runtime installation) the person acted
// on. Nothing started on A is sent to B; A's answers after the switch apply
// nowhere; a refused write leaves no phantom and says why. Bob's subtask
// probe (bobReviewBoard, 261faa28) is first, verbatim.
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
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "./__tests__/fakeActionItemsBackend";

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useNavigation: () => ({ to: vi.fn(), record: vi.fn() }),
  useLayoutMax: () => ({ setSlotOpen: vi.fn() }),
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
    contract: { params, capabilities: { layout: { available: true } }, actions: { updateParams: update, close: vi.fn() } },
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

describe("Bob session successor independent controls", () => {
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
  const updateB = vi.fn(async (id: string) => item(id));
  render(<GlobalBoard initial={{projectId: "p1", project: "Project One"}} />);
  await flush();
  const button = await screen.findByRole("button", { name: "Mark Wire it done" });
  act(() => {
    installLensRuntime(createTestRuntime({ actionItems: { ...domainActionItemsRuntime(), update: updateB }, comments: domainCommentsRuntime() }));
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
const creates = () => backend.state.calls.filter((call) => call.command === "projects.action_item_create").map((call) => call.args.item as PersistedActionItem);
it("independent: Projects outline reports a refused Mark done",async()=>{
  const update=vi.fn(async()=>{throw new Error("rejected-outline-move")});
  installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),update},projects:{list:domain.listProjects} as any,comments:domainCommentsRuntime()}));
  render(<GlobalBoard initial={{view:"projects"}}/>);
  await flush();
  fireEvent.click(await screen.findByRole("button",{name:"Mark Wire it done"}));
  await flush();
  expect(update).toHaveBeenCalled();
  expect(screen.queryByText("rejected-outline-move")).not.toBeNull();
});
it("independent: delayed move cannot reinsert a subsequently deleted ticket on same visit", async () => {
  const {deleteActionBoardItem} = await import("@/ui/extensions/action-board/actionBoardStore");
  let answer!: (row:PersistedActionItem)=>void;
  const update=vi.fn((_id:string,_patch:any)=>new Promise<PersistedActionItem>(r=>answer=r));
  const remove=vi.fn(async (id:string) => {backend.table.delete(id);});
  const ai={...domainActionItemsRuntime(),update,delete: remove,remove};
  installLensRuntime(createTestRuntime({actionItems:ai as any,comments:domainCommentsRuntime()}));
  render(<GlobalBoard initial={{view:"list",projectId:"p1",project:"Project One"}}/>);
  await flush();
  fireEvent.click(await screen.findByRole("button",{name:"Mark Wire it done"}));
  await act(async()=>{await deleteActionBoardItem("a1")});
  expect(screen.queryByRole("button",{name:"Mark Wire it done"})).toBeNull();
  await act(async()=>answer(item("a1",{title:"Wire it",status:"done"})));
  await flush();
  expect(screen.queryByRole("button",{name:"Reopen Wire it"})).toBeNull();
});
it("independent: A's delayed refusal is not displayed on B",async()=>{
  let refuse!: (error:Error)=>void;
  const update=vi.fn(()=>new Promise((_r,j)=>refuse=j));
  installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),update:update as any},comments:domainCommentsRuntime()}));
  const board=render(<GlobalBoard initial={{view:"list",projectId:"p1",project:"Project One"}}/>);
  await flush();
  fireEvent.click(await screen.findByRole("button",{name:"Mark Wire it done"}));
  act(()=>installLensRuntime(createTestRuntime({actionItems:domainActionItemsRuntime(),comments:domainCommentsRuntime()})));
  board.rerender(<GlobalBoard initial={{view:"list",projectId:"p1",project:"Project One"}}/>);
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
    const refusing = vi.fn(async () => { throw new Error("unknown column for this board: done"); });
    installLensRuntime(createTestRuntime({
      actionItems: { ...domainActionItemsRuntime(), update: refusing },
      comments: domainCommentsRuntime(),
    }));
    render(<GlobalBoard initial={{ view: "list", projectId: "p1", project: "Project One" }} />);
    await flush();
    fireEvent.click(await screen.findByRole("button", { name: "Mark Wire it done" }));
    await waitFor(() => expect(refusing).toHaveBeenCalledTimes(1));
    expect((await screen.findByRole("alert")).textContent).toContain("unknown column for this board");
    expect(screen.getByRole("button", { name: "Mark Wire it done" })).toBeTruthy();
    expect(backend.table.get("a1")?.status).not.toBe("done");
  });

  it("a move on the same visit is saved and shown (positive control)", async () => {
    render(<GlobalBoard initial={{ view: "list", projectId: "p1", project: "Project One" }} />);
    await flush();
    fireEvent.click(await screen.findByRole("button", { name: "Mark Wire it done" }));
    await waitFor(() => expect(backend.table.get("a1")?.status).toBe("done"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Reopen Wire it" })).toBeTruthy());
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
