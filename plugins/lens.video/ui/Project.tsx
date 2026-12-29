import {AudioBin,type Stems} from "./Stems";
import type { LayerStack } from "./layers";
import {exportOptions} from "./exportOptions";
import type { Media } from "./media";
import {useEffect,useRef} from "react";
import {sourceFrame,type Sequence} from "./sequence";
import { FPS, timecode } from "./cut";

import { Artwork, scenes as clips } from "./Artwork";
const scenes = ["Fade the title up. Bring in the subtitle on the next beat.", "Reveal the three operations in sequence.",
  "Introduce four capabilities, one at a time.", "Draw the fork as the narrator says “branch”.", "Hold on the wordmark, then fade to black."];
const labels = ["Intro", "Memory", "Layers", "Branch", "Outro"];
const stamp = (frame:number) => timecode(frame).slice(0,5);
export type Project = {
  stems?:Stems;
  layers?:LayerStack;
  exportSource?:"full"|"selection"; resolution?:720|1080; fps?:24|30|60; captions?:"Burn in"|"Sidecar"|"None";
  media?: Media; id: string; name: string; brief: string; direction: string; storyboard: string[]; approved: boolean; preset: string;
};
export function sampleProject(): Project {
  return { id: "sample", name: "Context trees", brief: "Explain how an agent keeps context in an ordered tree. Show how it can rewind and try another branch.",
    direction: "Slate canvas. Teal and indigo paths. One motion per scene, with space for the narration.", storyboard: scenes, approved: true, preset: "Source" };
}
type Props = {
  store?:import("./storage").VideoStorage;sourceUrl?:string;
  range?:import("./cut").Span;cut?:import("./composition").Cut;actions?:React.ReactNode; output?:React.ReactNode; tab: "Media" | "Export"; project: Project; onChange: (p: Project) => void;
  onSeek: (source: number) => void; canSeek: (source: number) => boolean;
  revision: number; duration: number; onStoryboard: () => void;
};
function ImportedScenes({url,media,duration,sequence,onSeek}:{
  url?:string;media:Media;duration:number;sequence:Sequence;onSeek:(frame:number)=>void;
}){
  const strip=useRef<HTMLDivElement>(null);
  const count=Math.min(5,Math.ceil(duration/(FPS*5)));
  const start=(i:number)=>Math.floor(i*duration/count);
  useEffect(()=>{
    if(!url||!strip.current)return;
    const frames=strip.current.querySelectorAll("canvas");
    const decoder=document.createElement("video");
    decoder.muted=true;
    decoder.playsInline=true;
    let index=0;
    const seek=()=>{decoder.currentTime=sourceFrame(sequence,Math.floor((index+.5)*duration/count))/FPS;};
    decoder.onloadedmetadata=seek;
    decoder.onseeked=()=>{
      frames[index].getContext("2d")?.drawImage(decoder,0,0,160,90);
      if(++index<count)seek();
      else decoder.removeAttribute("src");
    };
    decoder.src=url;
    return ()=>{decoder.onloadedmetadata=null;decoder.onseeked=null;decoder.removeAttribute("src");decoder.load();};
  },[sequence,url,duration,count]);
  return <div ref={strip}>{Array.from({length:count},(_,i)=>
    <button key={i} className="lv-asset" onClick={()=>onSeek(sourceFrame(sequence,start(i)))}>
      <canvas width={160} height={90} aria-hidden="true"/>
      <span>{media.name}<small>{stamp(start(i))} – {stamp(start(i+1))}</small></span>
    </button>)}</div>;
}

export function ProjectPanel({store,sourceUrl,actions,output,tab,range,cut,project:p,onChange, onSeek, canSeek, revision, duration, onStoryboard}:Props) {
  if (tab === "Media") return <>
    <div className="lv-bar"><b>Media bin</b>{actions}</div>
    {p.media&&cut?<ImportedScenes media={p.media} url={sourceUrl} duration={duration} sequence={cut.sequence} onSeek={onSeek}/>:clips.map(({start,end},i) => <button className="lv-asset" key={start} disabled={!canSeek(start)}
      onClick={() => onSeek(start)}><Artwork source={start}/><span>{labels[i]}<small>{stamp(end-start)}</small></span></button>)}
    <h3>Audio</h3>
    <AudioBin store={store} stems={p.stems} change={stems=>onChange({...p,stems})}/>
    <h3>Project memory</h3>
    <p>{p.direction === sampleProject().direction ? "One motion per scene." : [p.brief, p.direction].filter(Boolean).join(" · ") || "No direction yet"}</p>
    <button className="lv-direction" onClick={onStoryboard}>Direction · {p.approved ? "Storyboard approved" : "Awaiting approval"}</button>
  </>;
  const options=cut&&range?exportOptions(p,range,cut):undefined;
  return <section className="lv-inspector">
    <h2>Export</h2>
    <p className={p.approved ? "lv-approved" : undefined}>{p.approved ? "✓ Storyboard & direction approved" :
      <button onClick={onStoryboard}>Approve storyboard & direction</button>}</p>
    <label>Preset<select aria-label="Preset" value={p.preset} onChange={e=>onChange({...p,preset:e.target.value})}>
      <option value="Source">Source · MP4</option><option value="Landscape">Landscape · 16:9</option>
      <option value="Vertical">Vertical · 9:16</option><option value="Square">Square · 1:1</option>
    </select></label>
    <label>Source<select aria-label="Source" value={p.exportSource??"full"} onChange={e=>onChange({...p,exportSource:e.target.value as Project["exportSource"]})}>
      <option value="full">Full cut · {stamp(duration)}</option><option value="selection">Selection · {range&&stamp(range.end-range.start)}</option>
    </select></label>
    <label>Resolution<select aria-label="Resolution" value={p.resolution??0} onChange={e=>onChange({...p,resolution:Number(e.target.value) as Project["resolution"]||undefined})}>
      <option value="0">{!p.resolution&&options?options.width+" × "+options.height:"Source"}</option>
      <option value="720">720p</option><option value="1080">1080p</option>
    </select></label>
    <label>Frame rate<select aria-label="Frame rate" value={p.fps??FPS} onChange={e=>onChange({...p,fps:Number(e.target.value) as Project["fps"]})}>
      {[24,30,60].map(n=><option value={n} key={n}>{n} fps</option>)}
    </select></label>
    <label>Captions<select aria-label="Captions" value={p.captions??"Burn in"} onChange={e=>onChange({...p,captions:e.target.value as Project["captions"]})}>
      <option>Burn in</option><option>Sidecar</option><option>None</option>
    </select></label>
    {actions}
    <h3>Local queue · v{revision}</h3>
    {output}
  </section>;
}
