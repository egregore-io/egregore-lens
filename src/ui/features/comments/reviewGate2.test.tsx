// @vitest-environment jsdom
// The owner's Gate 2 review probes for a738b817, copied verbatim from his
// read-only review archive (reviewGate2.test.tsx); both failed at a738b817.
// Kept as witnesses: do not reword them; new cases go in
// useCommentThreads.test.tsx.
import {act, cleanup, renderHook, waitFor} from "@testing-library/react";
import {afterEach, expect, it, vi} from "vitest";
import {CommentsPortError, type CommentsPort, type CommentsChange} from "@/ports/comments/CommentsPort";
import {useCommentThreads} from "./useCommentThreads";

afterEach(() => cleanup());
const subject = {kind:"task" as const, taskId:"a"};
const thread = {id:"t1", alias:"TH-1", state:"open" as const, title:null, subjectAlias:"T-1", entryCount:0, createdAt:1, closedAt:null};
const entry = {id:"e1", alias:"TH-1#1", number:1, threadId:"t1", author:{kind:"user" as const,label:"User"}, provenance:"local" as const, body:"body",createdAt:1,delivery:[]};
const page = {threads:[{thread,entries:[],olderEntries:null}],olderThreads:null};
const refused = () => new CommentsPortError("store_unavailable","comment store unavailable: unknown schema");
function deferred<T>() {
  let resolve!: (v:T)=>void, reject!: (e:unknown)=>void;
  const promise = new Promise<T>((a,b)=>{resolve=a;reject=b;});
  return {promise,resolve,reject};
}
function fixture() {
  let notify = (_:CommentsChange)=>{};
  const port = {
    subjectKey:()=> "a", listThreads:vi.fn(async()=>page), listRecipients:vi.fn(async()=>[]),
    appendComment:vi.fn(async()=>entry),openThread:vi.fn(async()=>thread),
    closeThread:vi.fn(),reopenThread:vi.fn(),listEntries:vi.fn(),addRecipient:vi.fn(),removeRecipient:vi.fn(),
    subscribe:(f:typeof notify)=>{notify=f; return ()=>{};},
  };
  return {port, emit:(change="appended")=>notify({subjectKind:"task",subjectKey:"a",threadId:"t1",change})};
}

it("malformed recovery must leave both the UI and dispatch latch closed", async()=>{
  const f=fixture();
  const hook=renderHook(()=>useCommentThreads(f.port as CommentsPort,subject));
  await waitFor(()=>expect(hook.result.current.state.threads[0]?.recipientsLoaded).toBe(true));
  f.port.listThreads.mockRejectedValueOnce(refused());
  act(()=>f.emit());
  await waitFor(()=>expect(hook.result.current.state.storeUnavailable).not.toBeNull());
  f.port.listThreads.mockResolvedValueOnce({threads:null,olderThreads:null} as never);
  act(()=>f.emit());
  await waitFor(()=>expect(hook.result.current.state.loadError?.message).toBe("Comments could not be read."));
  expect(hook.result.current.state.storeUnavailable).not.toBeNull();
  await act(async()=>{await hook.result.current.appendTo("t1","must not dispatch");});
  expect(f.port.appendComment).not.toHaveBeenCalled();
});

it("a superseded recipient refusal is still evidence of an unavailable store", async()=>{
  const f=fixture();
  const old=deferred<never[]>();
  f.port.listRecipients.mockReturnValueOnce(old.promise);
  const hook=renderHook(()=>useCommentThreads(f.port as CommentsPort,subject));
  await waitFor(()=>expect(f.port.listRecipients).toHaveBeenCalledTimes(1));
  act(()=>f.emit("recipient_added"));
  await waitFor(()=>expect(f.port.listRecipients).toHaveBeenCalledTimes(2));
  await waitFor(()=>expect(hook.result.current.state.threads[0]?.recipientsLoaded).toBe(true));
  await act(async()=>{old.reject(refused());await Promise.resolve();});
  expect(hook.result.current.state.storeUnavailable).not.toBeNull();
  await act(async()=>{await hook.result.current.appendTo("t1","must not dispatch");});
  expect(f.port.appendComment).not.toHaveBeenCalled();
});
