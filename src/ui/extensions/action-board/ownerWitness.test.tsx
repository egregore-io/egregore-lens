// @vitest-environment jsdom
// Bravo's owner witness (bravo-witnesses-board-round3), kept verbatim apart from the capture assertion (stop is acceptable, per Bravo: A=1, B=0).
import {act,renderHook,waitFor,cleanup} from "@testing-library/react";
import {beforeEach,afterEach,it,expect,vi} from "vitest";
import {installLensRuntime} from "@/runtime/LensRuntimeProvider";
import {createTestRuntime} from "@/runtime/implementations/testRuntime";
import {domainActionItemsRuntime} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import {useActionColumns,builtInColumns,__actionColumnsTest} from "./actionBoardColumns";
import {refreshActionColumns} from "@/stores/actionColumns/actionColumns";
import {createAssistantItems,parseAssistantJsonActions} from "./actionBoardAssistant";
import {createActionBoardItem,readActionBoardItems,updateActionBoardItem} from "./actionBoardStore";
import {EMPTY_DRAFT} from "./actionBoardModel";
function bind(overrides:any){installLensRuntime(createTestRuntime({actionItems:{...domainActionItemsRuntime(),...overrides}}));}
const delay=()=>{let yes!:(v:any)=>void,no!:(e:Error)=>void; const p=new Promise<any>((r,j)=>{yes=r;no=j});return {p,yes,no}};
beforeEach(()=>{window.localStorage.clear();__actionColumnsTest.reset();});afterEach(cleanup);
it("a newer failed read retains authority over an older late success",async()=>{
 const a=delay(),b=delay();bind({listColumns:vi.fn().mockReturnValueOnce(a.p).mockReturnValueOnce(b.p)});
 const v=renderHook(()=>useActionColumns("p"));act(()=>refreshActionColumns());
 await act(async()=>b.no(Error("offline")));expect(v.result.current.state).toBe("unavailable");
 await act(async()=>a.yes(builtInColumns("p")));expect(v.result.current.state).toBe("unavailable");
});
it("failure of a read issued during a write cannot disable the committed board",async()=>{
 const a=delay(),b=delay();bind({listColumns:vi.fn().mockResolvedValueOnce(builtInColumns("p")).mockReturnValueOnce(b.p),updateColumn:()=>a.p});
 const v=renderHook(()=>useActionColumns("p"));await waitFor(()=>expect(v.result.current.state).toBe("loaded"));
 const w=v.result.current.admin.update("todo",{name:"QA"});act(()=>refreshActionColumns());
 await act(async()=>{a.yes(builtInColumns("p"));await w;});await act(async()=>b.no(Error("offline")));
 expect(v.result.current.state).toBe("loaded");
});
it("read carrying external change is not lost when concurrent local write refuses",async()=>{
 const a=delay(), refreshed={...builtInColumns("p"),fallback_id:"backlog"};
 bind({listColumns:vi.fn().mockResolvedValueOnce(builtInColumns("p")).mockResolvedValue(refreshed),updateColumn:()=>a.p});
 const v=renderHook(()=>useActionColumns("p"));await waitFor(()=>expect(v.result.current.state).toBe("loaded"));
 const w=v.result.current.admin.update("todo",{name:"QA"});await act(async()=>refreshActionColumns());
 await act(async()=>{a.no(Error("refused"));await w.catch(()=>{});});
 expect(v.result.current.fallback_id).toBe("backlog");
});
it("a capture started on runtime A never writes its second item on B",async()=>{
 const a=delay(),first=vi.fn((i:any)=>a.p.then(()=>i)),second=vi.fn(async(i:any)=>i);
 bind({create:first});const capture=createAssistantItems([{title:"First"},{title:"Second"}],{},createActionBoardItem,1922);
 bind({create:second});a.yes(true);
 await capture.catch(()=>{});expect({onA:first.mock.calls.length,onB:second.mock.calls.length}).toEqual({onA:1,onB:0});
});
it("late create acknowledgement must not overwrite a newer acknowledged edit",async()=>{
 const a=delay();const initial:any={...EMPTY_DRAFT,id:"same",title:"First",status:"todo"};
 bind({create:()=>a.p,update:async()=>({...initial,title:"Newer"})});
 const create=createActionBoardItem(initial);await updateActionBoardItem("same",{title:"Newer"});
 a.yes(initial);await create;
 expect(readActionBoardItems().find(i=>i.id==="same")?.title).toBe("Newer");
});
it("real parser -> real writer -> IPC preserves status bytes and rejection leaves no row",async()=>{
 const create=vi.fn(async(v:any)=>{if(v.status)throw Error("unknown column "+v.status);return {...v,status:"backlog"}});
 bind({create});
 const patch=(raw:any)=>parseAssistantJsonActions(JSON.stringify({actions:[{title:"sample",...raw}]}),[]);
 for(const bad of ["doing","shipping"," todo "])await expect(createAssistantItems(patch({status:bad}),{},createActionBoardItem)).rejects.toThrow("unknown column");
 expect(readActionBoardItems()).toHaveLength(0);
 await createAssistantItems(patch({}),{},createActionBoardItem);
 expect(create.mock.calls.map(([i])=>i.status)).toEqual(["doing","shipping"," todo ",""]);
 expect(readActionBoardItems().map(i=>i.status)).toEqual(["backlog"]);
});
it("retrying a partially refused capture must not duplicate an accepted item",async()=>{
 const db:any[]=[],create=async(i:any)=>{if(i.title==="Bad")throw Error("unknown column shipping");db.push(i);return i};
 bind({create});const batch=[{title:"Good"},{title:"Bad"}];
 await expect(createAssistantItems(batch,{},createActionBoardItem,1)).rejects.toThrow("unknown column shipping");
 await expect(createAssistantItems(batch,{},createActionBoardItem,2)).rejects.toThrow("unknown column shipping");
 expect(db.filter(i=>i.title==="Good").map(i=>i.id)).toEqual(["action-1-0"]);
});
