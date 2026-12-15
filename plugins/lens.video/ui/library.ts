import { useEffect, useRef, useState } from "react";
import type { VideoStorage } from "./storage";
import type { Workspace } from "./VideoEditor";
import { lengthOf } from "./sequence";

type Library = { version:1; projects:Workspace[]; index:number };
export function recover(value:Library):Library {
  if (value.version !== 1 || !Array.isArray(value.projects) || !Number.isInteger(value.index) ||
      !value.projects[value.index]) throw Error("Unsupported library");
  for (const w of value.projects) {
    const total=lengthOf(w.cut.sequence);
    if (!w.project.id || !Number.isSafeInteger(total) || total<1 || !(0<=w.range.start && w.range.start<w.range.end && w.range.end<=total))
      throw Error("Invalid range");
    if(w.tab==="Compare"&&!w.cut.notes.some(n=>n.id===w.selected&&n.status==="Ready"))w.tab="Range";
    if ((w.job?.status==="running" || w.job?.status==="queued" || w.job?.status==="provisioning") && w.job.engine !== "ffmpeg") {
      w.job={...w.job,status:"failed",error:"Render interrupted. Retry to restart."};
    }
    for (const n of w.cut.notes) {
      if (n.delivery?.state==="sending") n.delivery.state="unknown";
    }
  }
  return value;
}

// Serialize writes and coalesce intermediate slider/typing updates. A stale pane
// never automatically rebases over another writer's revision.
export function writer(store:VideoStorage,revision:number,fail:()=>void) {
  let latest:Library|undefined, work:Promise<void>|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  function flush():Promise<void> {
    clearTimeout(timer);
    if (work) return work.then(()=>latest ? flush() : undefined);
    if (!latest) return Promise.resolve();
    work=(async()=>{
      while(latest) {
        const next=latest;
        latest=undefined;
        try { revision=await store.save(next,revision); }
        catch(error) { latest=latest ?? next; fail(); throw error; }
      }
    })().finally(()=>{work=undefined;});
    return work;
  }
  return {flush,queue(value:Library) {
    latest=value;
    clearTimeout(timer);
    timer=setTimeout(()=>void flush().catch(()=>{}),180);
  }};
}

export function useLibrary(store:VideoStorage|undefined,initial:()=>Workspace[]) {
  const [projects,setProjects]=useState(initial);
  const [index,setIndex]=useState(0);
  const [ready,setReady]=useState(!store);
  const [error,setError]=useState("");
  const saves=useRef<ReturnType<typeof writer>>();
  const previous=useRef<Library>();
  useEffect(()=>{
    if (!store) return;
    let live=true;
    store.load<Library>().then(({state,revision})=>{
      if (!live) return;
      if (state) {
        const data=recover(state);
        previous.current=data;
        setProjects(data.projects);
        setIndex(data.index);
      }
      saves.current=writer(store,revision,()=>{if(live)setError("Changes not saved. Check storage or another open Video pane.");});
      if(!state)previous.current={version:1,projects,index};
      setReady(true);
    }).catch(()=>{if(live)setError("Cannot open saved video projects. Reopen Video to retry.");});
    const flush=()=>void saves.current?.flush().catch(()=>{});
    window.addEventListener("pagehide",flush);
    return ()=>{live=false;window.removeEventListener("pagehide",flush);flush();};
  },[store]);
  useEffect(()=>{
    if (!ready || !saves.current) return;
    const prev=previous.current;
    if (prev && index===prev.index && projects.length===prev.projects.length &&
      projects.every((p,i)=>p===prev.projects[i] || (Object.keys(p) as (keyof Workspace)[]).every(k=>k==="frame" || p[k]===prev.projects[i][k]))) return;
    const snapshot:Library={version:1,projects,index};
    previous.current=snapshot;
    saves.current.queue(snapshot);
  },[ready,index,projects]);
  return {projects,setProjects,index,setIndex,ready,error,flush:async()=>{
    await saves.current?.flush();
    setError("");
  }};
}
