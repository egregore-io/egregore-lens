import type {Project} from "./Project";
import type {Span} from "./cut";
import type {Cut} from "./composition";
import {lengthOf} from "./sequence";

export function exportOptions(p:Project,range:Span,cut:Cut){
  const w=p.media?.width??480,h=p.media?.height??270;
  const ratio=p.preset==="Square"?1:p.preset==="Vertical"?9/16:p.preset==="Landscape"?16/9:w/h;
  const height=p.resolution?Math.round(p.resolution/Math.min(1,ratio)):h;
  const width=Math.round(height*ratio);
  const span=p.exportSource==="selection"?range:{start:0,end:lengthOf(cut.sequence)};
  return {...span,width,height,fps:p.fps??30,captions:!p.captions||p.captions==="Burn in"};
}
