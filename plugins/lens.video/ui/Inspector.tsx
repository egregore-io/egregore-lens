import { useState } from "react";
import { type Effects, type Key, valueAt, keyAt } from "./effects";
import { timecode } from "./cut";

type Props = { stems?:import("./Stems").Stems; width?:number;height?:number; quick:(label:string)=>void;
  tab: "Picture" | "Sound"; start:number;
  effects: Effects; onChange: (e: Effects, group: "Picture" | "Sound" | "Captions") => void;
  frame: number; duration: number; onSeek: (frame: number) => void;
  onDetectBeats?: () => Promise<number>;
};
export function Inspector({stems,width=480,height=270, quick,start, tab, effects: e, onChange, frame, duration, onSeek, onDetectBeats }: Props) {
  const [beatStatus, setBeatStatus] = useState("");
  const patch = (d: Partial<Effects>) => onChange({ ...e, ...d }, Object.keys(d).some(k => k.startsWith("caption") || k === "preset") ? "Captions" : tab);
  const options = (key: "preset" | "captionMode" | "filter" | "crop", label: string, items: string[]) =>
    <label>{label}<select value={e[key] ?? (key === "crop" ? "16:9" : "")} onChange={ev => patch({[key]: ev.target.value,...(key==="crop"?{follow:false}:{})})}>
      {items.map(v => <option key={v}>{v}</option>)}</select></label>;
  const slider = (label: string, value: number, min: number, max: number, set: (n: number) => void) =>
    <label>{label} <output>{Math.round(value)}{label.startsWith("Fade") ? "f" : "%"}</output>
      <input type="range" aria-label={label} min={min} max={max} value={value}
        onChange={ev => set(Number(ev.target.value))} />
    </label>;
  function animated(key: Key, label: string, min = 0, max = 100) {
    const points = e.keys[key] ?? [];
    const value = valueAt(e,key,frame);
    const exists = points.some(p => p.frame === frame);
    return <div className="lv-key">
      {slider(label, value, min, max, v => points.length ? onChange(keyAt(e,key,frame,v),tab) :
        patch({values: {...e.values, [key]: v}}))}
      <button aria-label={(exists ? "Remove" : "Add") + " " + label + " keyframe"} aria-pressed={exists}
        onClick={() => onChange(keyAt(e,key,frame,exists ? undefined : value),tab)}>◆</button>
    </div>;
  }
  const atPosition = e.keys.x?.some(p=>p.frame===frame) || e.keys.y?.some(p=>p.frame===frame);
  const keyTimes = [...new Set(Object.values(e.keys).flatMap(points=>points?.map(p=>p.frame) ?? []))].sort((a,b)=>a-b);
  const end = e.captionEnd ?? duration;
  const beat = e.beats.includes(frame);
  return <section className="lv-inspector">
    <h2>{tab === "Sound" ? "Text & captions" : "Picture"}</h2><time>{timecode(start).slice(0,5)} – {timecode(start+duration).slice(0,5)}</time>
    {tab === "Picture" ? <>
      {options("crop","Crop / reframe",["16:9","9:16","1:1"])}
      <div className="lv-tools"><button aria-pressed={!!e.follow} onClick={()=>quick("Reframe 9:16")}>✧ Reframe 9:16</button></div>
      <label>Speed<select value={e.speed} onChange={ev => patch({speed:Number(ev.target.value)})}>
        {[0.5,0.75,1,1.5,2].map(v => <option key={v} value={v}>{v}×</option>)}</select></label>
      <label>Transition<select aria-label="Transition" value={e.transition}
        onChange={ev => patch({transition:Number(ev.target.value)})}>
        <option value="-1">Dissolve · 8 frames</option><option value="0">Cut</option>
        <option disabled={duration<2} value={Math.max(1,Math.min(8,Math.floor(duration/2)))}>Fade</option><option value="-2">Slide</option>
      </select></label>
      <h3>Motion　◆ Keyframes</h3>
      <div className="lv-position">Position
        {(["x","y"] as const).map(k=>{
          const size=k==="x"?width:height;
          return <label key={k}>{k.toUpperCase()}<input aria-label={"Position "+k.toUpperCase()} type="number"
            min={-size/2} max={1.5*size} value={Math.round((.5+valueAt(e,k,frame)/100)*size)}
            onChange={ev=>{
              const value=Math.max(-100,Math.min(100,(Number(ev.target.value)/size-.5)*100));
              if(e.keys[k]?.length) onChange(keyAt(e,k,frame,value),tab);
              else patch({values:{...e.values,[k]:value}});
            }}/></label>;
        })}
        <button aria-pressed={!!atPosition} aria-label="Position keyframe" onClick={()=>
          onChange(keyAt(keyAt(e,"x",frame,atPosition ? undefined : valueAt(e,"x",frame)),
            "y",frame,atPosition ? undefined : valueAt(e,"y",frame)),tab)}>◆</button>
      </div>
      {animated("scale","Scale",25,250)}
      {animated("opacity","Opacity")}
      <div className="lv-keyline"><time>{timecode(start).slice(0,5)}</time>
        <div>{keyTimes.map((f,i)=><button key={f} aria-label={timecode(start+f)} style={{left:(100*f/duration)+"%"}}
          onClick={()=>onSeek(f)}>{i>0 && i<keyTimes.length-1 ? "◇" : "◆"}</button>)}</div><time>{timecode(start+duration).slice(0,5)}</time></div>
      <h3>Colour</h3>
      {options("filter","Filter",["Original","Warm","Monochrome"])}
      {slider("Brightness",e.brightness,0,200,v => patch({brightness:v}))}
      {slider("Contrast",e.contrast,0,200,v => patch({contrast:v}))}
      {slider("Saturation",e.saturation,0,200,v => patch({saturation:v}))}

    </> : <>
      <div className="lv-tools"><button onClick={()=>quick("Auto captions")}>✧ Auto captions</button><button onClick={()=>quick("Cut silences")}>✧ Cut silences</button></div>
      {options("preset","Title preset",["Quiet title","Lower third","Chapter"])}
      {options("captionMode","Captions",["Two lines","Word by word","Single line"])}
      <div className="lv-draft">
        <time>{timecode(start+e.captionStart).slice(0,5)} – {timecode(start+end).slice(0,5)}</time>
        <textarea aria-label="Caption text" maxLength={100} value={e.caption}
          onChange={ev => patch({caption: ev.target.value})} />
      </div>
      <h3>Audio mix</h3>
      <label>Track<select title="Mix or imported track" value={e.track??"Mix"} onChange={ev=>patch({track:ev.target.value as Effects["track"]})}><option>Mix</option>{(["Music","Voice","Effects"] as const).filter(k=>stems?.[k]).map(k=><option key={k}>{k}</option>)}</select></label>
      {animated("volume","Volume")}
      {slider("Fade in",e.fadeIn,0,duration-1,v => patch({fadeIn:v}))}
      {slider("Fade out",e.fadeOut,0,duration-1,v => patch({fadeOut:v}))}
      <label>Duck music under voice<input type="checkbox" checked={!!e.duck} onChange={()=>patch({duck:!e.duck})}/></label>
      <label>Voice noise reduction<input type="checkbox" checked={!!e.reduceNoise} onChange={()=>patch({reduceNoise:!e.reduceNoise})}/></label>
      <label>Beat markers<input type="checkbox" checked={beat} onChange={() => patch({beats:beat ?
        e.beats.filter(b => b !== frame) : [...e.beats,frame]})}/></label>
      {onDetectBeats && <div className="lv-actions">
        <button onClick={async () => {
          setBeatStatus("Analyzing audio…");
          try {
            const count = await onDetectBeats();
            setBeatStatus(count ? `Placed ${count} beat markers` : "No strong beats found in range");
          } catch (reason) {
            setBeatStatus(reason instanceof Error ? reason.message : "The sound could not be read.");
          }
        }}>Detect beats</button>
        {beatStatus && <small role="status">{beatStatus}</small>}
      </div>}
    </>}
  </section>;
}
