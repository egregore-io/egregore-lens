// @vitest-environment jsdom
// Reviewer's round-two display controls (reviewer-witnesses-round2), kept verbatim as the required behaviour.
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DropdownMenuItem } from "@/ui/design/primitives";
import { MarkerMenu } from "./MarkerMenu";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { domainActionItemsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { __actionColumnsTest, builtInColumns, columnsFor, columnsState, useActionColumns } from "./actionBoardColumns";
import { refreshActionColumns } from "@/ui/extensions/host";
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
it("MarkerMenu opens and closes via full pointerdown-to-click presses and passes through Open", async () => {
 const onOpenMarker = vi.fn();
 render(
  <MarkerMenu name="spec.md" items={<DropdownMenuItem>Remove</DropdownMenuItem>}>
   <button type="button" onClick={onOpenMarker}>spec.md</button>
  </MarkerMenu>,
 );
 const marker = screen.getByRole("button", { name: "spec.md" });
 const press = () => {
  fireEvent.pointerDown(marker, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(marker, { button: 0, pointerType: "mouse" });
  fireEvent.click(marker);
 };
 // Full pointerdown -> click opens the menu cleanly without immediately closing it
 press();
 expect(await screen.findByRole("menuitem", { name: "Remove" })).toBeTruthy();
 expect(onOpenMarker).not.toHaveBeenCalled();

 // Second full pointerdown -> click toggles the open menu closed
 press();
 await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Remove" })).toBeNull());
 expect(onOpenMarker).not.toHaveBeenCalled();

 // Re-open and choose Open: passes through to the underlying marker button
 press();
 const openItem = await screen.findByRole("menuitem", { name: "Open" });
 fireEvent.click(openItem);
 await waitFor(() => expect(onOpenMarker).toHaveBeenCalledTimes(1));
});
