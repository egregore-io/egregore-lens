// @vitest-environment jsdom
// Reviewer's round-two display controls (reviewer-witnesses-round2), kept verbatim as the required behaviour.
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { domainActionItemsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { __actionColumnsTest, builtInColumns, columnsFor, columnsState, useActionColumns } from "./actionBoardColumns";
import { refreshActionColumns } from "@/ui/extensions/host";
import { ActionBoardAssistantBar } from "./ActionBoardAssistantBar";
import { TaskSubtasks } from "./ActionBoardTaskOpen";
import { KanbanBoard, TickTickActionList } from "./ActionBoardViews";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { parseAssistantJsonActions } from "./actionBoardAssistant";

const board = (name: string) => ({...builtInColumns("p1"), columns: builtInColumns("p1").columns.map((col) => col.id === "todo" ? {...col, name} : col)});
const defer = () => { let resolve!: (v: ReturnType<typeof board>) => void; const promise = new Promise<ReturnType<typeof board>>(r=>resolve=r); return {promise,resolve} };
const story = {...EMPTY_DRAFT, id:"s", title:"Story", status:"todo", egregoreProjectId:"p1", createdAt:1, updatedAt:1} as ActionItem;
const slice = {...story, id:"child", title:"Needle", parent_id:"s"} as ActionItem;
beforeEach(() => __actionColumnsTest.reset());
afterEach(cleanup);
it.each(["list","kanban"])("visible board to typed child-only search (%s)", async view => {
 const all = [story,slice], props = {scope:"p1",allItems:all,selectedId:null,onMove:vi.fn(),onSelect:vi.fn(),onOpenDetail:vi.fn()};
 const Comp = view === "kanban" ? KanbanBoard : TickTickActionList;
 const ui = render(<Comp {...props} items={all}/>);
 expect(screen.queryByRole("button", {name:"Open Needle"})).toBeNull();
 ui.rerender(<Comp {...props} items={[slice]}/>);
 expect(screen.queryByRole("button", {name:"Open Needle"})).toBeTruthy();
});
it("late write answer cannot overwrite a newer committed write answer", async () => {
 const old = defer(), recent = defer();
 const updateColumn = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(recent.promise);
 installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(), listColumns:async()=>board("Initial"),updateColumn}}));
 const {result}=renderHook(()=>useActionColumns("p1"));
 await waitFor(()=>expect(result.current.state).toBe("loaded"));
 let p1:Promise<any>,p2:Promise<any>;
 act(()=>{p1=result.current.admin.update("todo",{name:"First"});p2=result.current.admin.update("todo",{name:"Second"});});
 await act(async()=>{recent.resolve(board("Second"));await p2;});
 await act(async()=>{old.resolve(board("First")); await p1;});
 expect(columnsFor("p1").columns.find(c=>c.id==="todo")?.name).toBe("Second");
});
it("failed refresh is visible when previously loaded", async () => {
 const listColumns=vi.fn().mockResolvedValueOnce(board("Previously loaded")).mockRejectedValueOnce(Error("disconnected"));
 installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),listColumns}}));
 renderHook(()=>useActionColumns("p1"));
 await waitFor(()=>expect(columnsState("p1")).toBe("loaded"));
 await act(async()=>refreshActionColumns());
 expect(columnsState("p1")).toBe("unavailable");
});
it("runtime without columns cannot expose the former runtime's columns",async()=>{
 installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),listColumns:async()=>board("Old only")}}));
 const ui=renderHook(()=>useActionColumns("p1"));
 await waitFor(()=>expect(ui.result.current.state).toBe("loaded"));
 const unavailable={...domainActionItemsRuntime(),listColumns:undefined} as any;
 installLensRuntime(createTestRuntime({actionItems:unavailable}));
 ui.rerender();
 expect(ui.result.current.state).toBe("unavailable");
 expect(ui.result.current.columns.some(c=>c.name==="Old only")).toBe(false);
});
it("a rejected write leaves the authoritative cache unchanged",async()=>{
 installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),listColumns:async()=>board("Unchanged"),updateColumn:async()=>{throw Error("refused")}}}));
 const ui=renderHook(()=>useActionColumns("p1"));
 await waitFor(()=>expect(ui.result.current.state).toBe("loaded"));
 await expect(ui.result.current.admin.update("todo",{name:"Bad"})).rejects.toThrow("refused");
 expect(columnsFor("p1").columns.find(c=>c.id==="todo")?.name).toBe("Unchanged");
});
it("missing assistant status while cold is not an explicit guess of todo", ()=>{
 const [patch]=parseAssistantJsonActions(JSON.stringify({actions:[{title:"Capture",egregoreProjectId:"p1"}]}),[]);
 expect(patch.status ?? "").toBe("");
});

it("closes New ticket with Escape only when the key is pressed in it", () => {
  function Board() {
    const [mode, setMode] = useState<"idle" | "chooser" | "aided">("idle");
    return <>
      <input aria-label="Message" />
      <ActionBoardAssistantBar projectId="p1" assistantMessages={[]} assistantSessionId={null} error={null} mode={mode}
        onManual={vi.fn()} onModeChange={setMode} onRefreshHistory={vi.fn()} onSubmit={vi.fn()} running={false} />
    </>;
  }
  render(<Board />);
  fireEvent.click(screen.getByRole("button", { name: "New ticket" }));
  const manual = screen.getByRole("button", { name: "Manual" });
  expect(document.activeElement).toBe(manual);
  const message = screen.getByRole("textbox", { name: "Message" });
  message.focus();
  fireEvent.keyDown(message, { key: "Escape" });
  expect(document.activeElement).toBe(message);
  expect(screen.getByRole("button", { name: "Manual" })).toBe(manual);
  fireEvent.keyDown(manual, { key: "Escape" });
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "New ticket" }));
});

it("neither adds nor drops a subtask while its title is still being composed", () => {
  const onAdd = vi.fn(() => Promise.resolve());
  render(<TaskSubtasks story={story} subtasks={[slice]} depth={0} renderOpen={() => null} onOpenOwn={null} onAdd={onAdd} />);
  fireEvent.click(screen.getByRole("button", { name: "Add subtask to Story" }));
  const title = screen.getByRole("textbox", { name: "Subtask title" });
  fireEvent.change(title, { target: { value: "Paint" } });
  fireEvent.keyDown(title, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(title, { key: "Escape", isComposing: true });
  expect(onAdd).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Subtask title" }), { key: "Enter" });
  expect(onAdd).toHaveBeenCalledOnce();
});
