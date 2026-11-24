import { expect, it } from "vitest";
import { isRowMarkdownSettled, NexusSessionStreamStore } from "./sessionStreamStore";
const row = (text:string, seq?:number) => ({id:"m",messageId:"m",role:"agent",when:1,text,sourceSeq:seq});
it("a rejected terminal redraw cannot settle the newer version currently on screen",()=>{
  const s = new NexusSessionStreamStore();
  s.seed("lane",[row("new **open",21)],true);
  // Paired mutations emitted by ObserveReader._settle_terminal_rows for the old snapshot.
  s.applyBatch([
    {session:"lane",op:"upsert",row:row("old **terminal",20)},
    {session:"lane",op:"settle",rowId:"m"},
  ]);
  const state=s.getSnapshot("lane");
  expect(state.rows.get("m")?.text).toBe("new **open");
  expect(isRowMarkdownSettled(state,"m")).toBe(false);
});
it("two legacy snapshots without a source version cannot establish the same exact revision",()=>{
  const s = new NexusSessionStreamStore();
  s.seed("lane",[{...row("same **prefix"),settled:true}],false,0,{headRootId:"previous",hasBefore:false,beforeCursor:null},true);
  s.seed("lane",[row("same **prefix")],true,s.getSnapshot("lane").revision,{headRootId:"replacement",hasBefore:false,beforeCursor:null},true);
  expect(isRowMarkdownSettled(s.getSnapshot("lane"),"m")).toBe(false);
});
