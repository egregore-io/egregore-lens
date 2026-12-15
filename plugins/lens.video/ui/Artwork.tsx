import { memo } from "react";
import { initialSequence } from "./sequence";

export const scenes = initialSequence().clips;
export const Artwork = memo(function Artwork({source}:{source:number}) {
  const index = scenes.findIndex(c => c.end > source);
  return <svg className="lv-art" data-scene={index} viewBox="0 0 160 80" preserveAspectRatio="none" aria-hidden="true">
    {Array.from({length:19},(_,i) => {
      const y = i*3+12;
      const x = 5+(i*37)%31;
      return <g key={i}>
        <path d={`M${x} ${y} C70 ${y} 58 40 80 40 S100 ${y} ${160-x} ${y}`} stroke="currentColor" opacity=".32" strokeWidth=".45" fill="none"/>
        <circle cx={x} cy={y} r=".8"/><circle cx={160-x} cy={y} r=".8"/>
      </g>;
    })}
  </svg>;
});
