// @vitest-environment jsdom
// Reviewer's independent review (lens-save2view). Each sequence is his, verbatim; his
// file asserted the broken outcomes, so the assertions marked INVERTED state the
// corrected behaviour instead (and the titles say what now holds).
import { act, renderHook } from "@testing-library/react";
import { useToasts } from "@/stores/toasts";
import { expect, it, vi } from "vitest";
import { subscribeUserActions, type UserActionFact } from "@/stores/userActions";
import { useFileEditing, type FileEditBinding } from "./useFileEditing";
const file = { path:"/repo/test.ts", contents:"old", binary:false, truncated:false, size_bytes:3, tokens:1, lines:1 };
const disk:FileEditBinding = {writer:"workspace", grantId:"g", path:file.path, baseContents:file.contents};
const session:FileEditBinding = {writer:"session", sessionId:"S", path:file.path, baseContents:file.contents};
function defer<T>(){let resolve!:(x:T)=>void; let reject!:(err:Error)=>void; const promise=new Promise<T>((a,b)=>{resolve=a; reject=b}); return {resolve,reject,promise};}
it("retiring the pane before an edit opens publishes no intent",async()=>{
 const open=defer<FileEditBinding>(); const facts:UserActionFact[]=[]; const stop=subscribeUserActions(f=>facts.push(f));
 const view=renderHook(()=>useFileEditing({canEdit:true,file,openEdit:()=>open.promise,saveFile:vi.fn(), visit:1}));
 let p!:Promise<void>; act(()=>{p=view.result.current.begin()}); view.unmount();
 await act(async()=>{open.resolve(disk);await p});
 // INVERTED: was ["intent"].
 expect(facts.map(f=>f.phase)).toEqual([]); stop();
});
it("a disk choice in flight blocks a chat retry, so no write overlaps it and no intent is orphaned",async()=>{
 const open=defer<FileEditBinding>();const retry=defer<typeof file>();const facts:UserActionFact[]=[];const stop=subscribeUserActions(f=>facts.push(f));
 const saveFile=vi.fn().mockRejectedValueOnce(new Error("chat refused")).mockImplementationOnce(()=>retry.promise);
 const {result}=renderHook(()=>useFileEditing({canEdit:true,file,openEdit:async()=>session,openWorkspaceEdit:()=>open.promise,saveFile}));
 await act(async()=>{await result.current.begin()});act(()=>result.current.requestSave("mine"));await act(async()=>{await result.current.confirmSave()});
 let choice!:Promise<void>;act(()=>{choice=result.current.chooseWorkspaceSave()});
 act(()=>result.current.requestSave());let pending!:Promise<void>;act(()=>{pending=result.current.confirmSave()});
 await act(async()=>{open.resolve(disk);await choice});expect(result.current.writer).toBe("workspace");
 // INVERTED: was savePending true (the chat retry had been dispatched).
 expect(result.current.savePending).toBe(false);
 expect(saveFile).toHaveBeenCalledTimes(1);
 expect(result.current.confirmingSave).toBe(true);
 await act(async()=>{retry.resolve({...file,contents:"mine"});await pending});
 // INVERTED: was editing false (the chat retry's success closed the disk edit).
 expect(result.current.editing).toBe(true);
 // The workspace intent belongs to the live disk edit awaiting its confirmation.
 expect(facts.filter(f=>f.details?.mode==="workspace").map(f=>f.phase)).toEqual(["intent"]); stop();
});
it("a refusal while viewing a historical version keeps the user's draft for Current",async()=>{
 const save=defer<typeof file>();const facts:UserActionFact[]=[];const stop=subscribeUserActions(f=>facts.push(f));const saveFile=()=>save.promise;
 const {result,rerender}=renderHook(({canEdit})=>useFileEditing({canEdit,file,openEdit:async()=>disk,saveFile}),{initialProps:{canEdit:true}});
 await act(async()=>{await result.current.begin()});act(()=>result.current.requestSave("mine"));let pending!:Promise<void>;act(()=>{pending=result.current.confirmSave()});
 rerender({canEdit:false});await act(async()=>{save.reject(new Error("disk full"));await pending});
 // INVERTED: were draft "", error null, editing false.
 rerender({canEdit:true});expect(result.current.draft).toBe("mine");expect(result.current.error).toContain("disk full");expect(result.current.editing).toBe(true);
 expect(facts.filter(f=>f.action==="file.edit").map(f=>f.phase)).toEqual(["intent","started","failed"]);stop();
});
// Reviewer's sequence, verbatim; the assertion marked INVERTED replaces his broken-outcome one.
it("a save refusal from a retired visit publishes no global error toast", async()=>{
 let reject!:(e:Error)=>void; const saveFile=()=>new Promise<typeof file>((_r,j)=>{reject=j});
 const toastView=renderHook(()=>useToasts());
 const view=renderHook(({visit})=>useFileEditing({canEdit:true,file,visit,openEdit:async()=>disk,saveFile}),{initialProps:{visit:1}});
 await act(async()=>{await view.result.current.begin()});act(()=>view.result.current.requestSave("edit"));
 let save!:Promise<void>;act(()=>{save=view.result.current.confirmSave()});view.rerender({visit:2});
 await act(async()=>{reject(new Error("retired visit refusal"));await save});
 expect(view.result.current.error).toBeNull();
 // INVERTED: was true (the retired visit's refusal still toasted).
 expect(toastView.result.current.some(t=>t.message.includes("retired visit refusal"))).toBe(false);
});
