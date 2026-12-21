// @vitest-environment jsdom
// Reviewer's frontend review scenarios (file-save-front-review). Setup and actions are his,
// verbatim; his file documented the broken outcomes, so only the expectations (and the
// titles) are inverted to the fenced behaviour.
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { subscribeUserActions, type UserActionFact } from "@/stores/userActions";
import { useFileEditing, type FileEditBinding } from "./useFileEditing";

const file = { path:"/tmp/test.md", contents:"before", binary:false, truncated:false, size_bytes:6, tokens:1, lines:1 };
const workspace:FileEditBinding = {writer:"workspace", grantId:"id", path:file.path, baseContents:file.contents};
const session:FileEditBinding = {writer:"session", sessionId:"S", path:file.path, baseContents:file.contents};
function defer<T>(){let resolve!:(x:T)=>void; const promise=new Promise<T>(r=>resolve=r); return {resolve,promise};}

it("a version-view toggle cannot cancel an already-started write, and its reply discards no other draft",async()=>{
  const saved=defer<typeof file>();
  const facts:UserActionFact[]=[];
  const stop=subscribeUserActions(f=>facts.push(f));
  const view=renderHook(({canEdit})=>useFileEditing({canEdit,file,openEdit:async()=>workspace,saveFile:()=>saved.promise}),{initialProps:{canEdit:true}});
  const result=view.result;
  await act(async()=>{await result.current.begin()});
  act(()=>result.current.requestSave("old attempt"));
  let pending!:Promise<void>;
  act(()=>{pending=result.current.confirmSave()});
  view.rerender({canEdit:false});
  view.rerender({canEdit:true});
  await act(async()=>{await result.current.begin()});
  act(()=>result.current.setDraft("new attempt"));
  // Locked from dispatch to settlement: no second edit began and the draft did not move.
  expect(result.current.savePending).toBe(true);
  expect(result.current.draft).toBe("old attempt");
  await act(async()=>{saved.resolve({...file,contents:"old attempt"});await pending});
  expect(facts.filter(f=>f.action_id===facts[0].action_id).map(f=>f.phase)).toEqual(["intent","started","succeeded"]);
  expect(facts.filter(f=>f.phase==="intent")).toHaveLength(1);
  expect(result.current.editing).toBe(false);
  expect(result.current.draft).toBe("");
  stop();
});

it("a late successful save drops no newer edit, because editing is locked until it settles",async()=>{
  const saved=defer<typeof file>();
  const saveFile=vi.fn(()=>saved.promise);
  const {result}=renderHook(()=>useFileEditing({canEdit:true,file,openEdit:async()=>workspace,saveFile}));
  await act(async()=>{await result.current.begin()});
  act(()=>result.current.requestSave("confirmed"));
  let pending!:Promise<void>;
  act(()=>{pending=result.current.confirmSave()});
  act(()=>result.current.setDraft("unconfirmed newer edit"));
  expect(result.current.draft).toBe("confirmed");
  expect(result.current.savePending).toBe(true);
  await act(async()=>{saved.resolve({...file,contents:"confirmed"});await pending});
  expect(saveFile).toHaveBeenCalledWith(workspace,"confirmed",expect.any(String));
  expect(result.current.draft).toBe("");
  expect(result.current.editing).toBe(false);
});

it("a discard during writer choice leaves no orphan workspace intent",async()=>{
  const opening=defer<FileEditBinding>();
  const facts:UserActionFact[]=[];
  const stop=subscribeUserActions(f=>facts.push(f));
  const {result}=renderHook(()=>useFileEditing({canEdit:true,file,openEdit:async()=>session,openWorkspaceEdit:()=>opening.promise,saveFile:async()=>{throw new Error("refusal")}}));
  await act(async()=>{await result.current.begin()});
  act(()=>result.current.requestSave("mine"));
  await act(async()=>{await result.current.confirmSave()});
  let pending!:Promise<void>;
  act(()=>{pending=result.current.chooseWorkspaceSave()});
  act(()=>result.current.cancel());
  await act(async()=>{opening.resolve(workspace);await pending});
  expect(result.current.hasPendingEdit).toBe(false);
  expect(result.current.confirmingSave).toBe(false);
  expect(result.current.writer).toBe(null);
  expect(facts.map(f=>[f.phase,f.details?.mode])).toEqual([["intent","session"],["started","session"],["failed","session"]]);
  stop();
});
