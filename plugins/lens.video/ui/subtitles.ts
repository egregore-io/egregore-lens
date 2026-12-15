import {atFrame,committed,type Cut} from "./composition";
import {FPS,type Span} from "./cut";
function stamp(ms:number){
  return new Date(Math.round(ms)).toISOString().slice(11,23);
}
export function sidecar(cut:Cut,range:Span){
  let text="WEBVTT\n\n",last="",start=0,elapsed=0;
  const edits=committed(cut);
  for(let frame=range.start;frame<=range.end;frame++){
    const fx=frame===range.end?null:atFrame(edits,frame,cut.sequence);
    const caption=fx?.caption??"";
    if(last!==caption){
      if(last)text+=stamp(start)+" --> "+stamp(elapsed)+"\n"+last.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replace(/\n+/g," ")+"\n\n";
      last=caption;start=elapsed;
    }
    elapsed+=1000/FPS/(fx?.speed??1);
  }
  return text;
}
