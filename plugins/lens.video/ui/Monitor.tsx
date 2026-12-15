import {stemMixer,useStemBuffers,type Stems} from "./Stems";
import {connectMix} from "./audio";
import {createFramer} from "./framing";
import { useLayoutEffect, useRef, useState } from "react";
import { Maximize, Pause, Play, SkipBack, SkipForward, Volume2, VolumeX } from "lucide-react";
import sampleSource from "../assets/context.webm?inline";
import { atFrame } from "./composition";
import { indexOfSource, lengthOf, sourceFrame, type Sequence } from "./sequence";
import { contains, FPS, picture, timecode, type Note, type Span } from "./cut";

export function Titles({ title, fork, sample }: ReturnType<typeof picture>&{sample:boolean}) {
  if(!title&&!fork)return null;
  return <div className="lv-titles" data-fork={fork}>
    {(sample||fork)&&<svg viewBox="0 0 480 270" aria-hidden="true">
      {Array.from({ length: 13 }, (_, n) => {
        const y = 48 + n * 14;
        const x = 18 + (n * 29) % 76;
        return <g key={n} opacity={fork ? 0.9 : 0.24}>
          <path d={`M${x} ${y} C 170 ${y}, 155 135, 240 135 S 310 ${y}, ${480 - x} ${y}`}
            fill="none" stroke="currentColor" strokeWidth=".65" />
          <circle cx={x} cy={y} r="2" /><circle cx={480 - x} cy={y} r="2" />
        </g>;
      })}
    </svg>}
    <strong>{title}</strong>
  </div>;
}

type Props = {store?:import("./storage").VideoStorage;stems?:Stems; url?:string; media?:import("./media").Media;
  sequence: Sequence;
  initialLoop: boolean;
  frame: number;
  range: Span;
  accepted: Note[];
  proposal?: Note;
  onFrame: (value: number) => void;
  seek: (value: number) => void;
  video: React.RefObject<HTMLVideoElement>;
};

export function Monitor({ store,stems,media,url,sequence, initialLoop, frame, range, accepted, proposal, onFrame, seek, video }: Props) {
  const {buffers,error:stemError}=useStemBuffers(store,stems);
  const source=url??sampleSource;
  const size=media?{aspectRatio:media.width+"/"+media.height}:undefined;
  const mirror = useRef<HTMLCanvasElement>(null);
  const processed = useRef<HTMLCanvasElement>(null);
  const framer = useRef<ReturnType<typeof createFramer>>();
  const [playing, setPlaying] = useState(false);
  const loop = initialLoop;
  const [muted, setMuted] = useState(true);
  const [audition, setAudition] = useState<"proposed" | "before">("proposed");
  const [error, setError] = useState("");
  const total = lengthOf(sequence);
  const before = atFrame(accepted, frame, sequence);
  const after = proposal ? atFrame([...accepted, proposal], frame, sequence) : before;
  const heard = proposal && audition === "before" ? before : after;
  const processing=!!before.framing.follow;
  const sound=useRef<{context:AudioContext;lanes:ReturnType<typeof stemMixer>;apply:ReturnType<typeof connectMix>}>();
  const outgoing=useRef<HTMLCanvasElement>(null);
  const snapshot=useRef<HTMLCanvasElement>();
  useLayoutEffect(()=>()=>{void sound.current?.context.close();sound.current=undefined;},[]);
  function enableAudio(){
    const el=video.current;
    if(!el)return;
    if(!sound.current&&typeof AudioContext!=="undefined"){
      const context=new AudioContext();
      sound.current={context,lanes:stemMixer(context,context.destination),apply:connectMix(context,context.createMediaElementSource(el),context.destination)};
    }
    sound.current?.apply(heard);
    void sound.current?.context.resume();
  }
  const srcFrame = sourceFrame(sequence, frame);
  useLayoutEffect(() => {
    if (!video.current) return;
    sound.current?.apply(heard);
    if(!muted&&playing)sound.current?.lanes.tick(stems,buffers,sourceFrame(sequence,frame)/FPS,heard.speed,heard.mix);
    else sound.current?.lanes.pause();
    video.current.volume = heard.volume;
    video.current.playbackRate = heard.speed;
  }, [video, heard]);
  const bounded = loop || !!proposal;

  // Decode one local stream. Both views share the same pixels and sound;
  // compare the two compositions without starting another audio stream. No file or render service involved.
  useLayoutEffect(() => {
    const el = video.current;
    if (!el) return;
    let raf = 0;
    const draw = () => {
      if(el.readyState<2)return;
      if(before.dissolve>0&&outgoing.current&&snapshot.current){
        outgoing.current.getContext("2d")?.drawImage(snapshot.current,0,0);
      }else if(!before.dissolve&&accepted.some(n=>n.effects?.transition)){
        const canvas=snapshot.current??=document.createElement("canvas");
        if(canvas.width!==el.videoWidth||canvas.height!==el.videoHeight){
          canvas.width=el.videoWidth;canvas.height=el.videoHeight;
        }
        canvas.getContext("2d")?.drawImage(el,0,0);
      }
      const paint=(target:HTMLCanvasElement|null,fx:typeof before)=>{
        if(!target)return;
        const ctx=target.getContext("2d");
        if(!ctx)return;
        const source=fx.framing.follow?
          (framer.current??=createFramer())(el,fx.framing):el;
        ctx.clearRect(0,0,target.width,target.height);
        const w=target.width,h=target.height;
        const width=fx.framing.follow?Math.min(w,h*9/16):w;
        const height=fx.framing.follow?Math.min(h,w*16/9):h;
        ctx.drawImage(source,(w-width)/2,(h-height)/2,width,height);
      };
      paint(processed.current,before);
      paint(mirror.current,after);
    };
    const tick = () => {
      if (!el.seeking) {
        const source = Math.floor(el.currentTime * FPS + 0.0001);
        let f = indexOfSource(sequence, source);
        if (f < 0) {
          const next = sequence.clips.find(c => c.start > source);
          f = next ? indexOfSource(sequence, next.start) : total;
        }
        if (bounded && (f >= range.end || f < range.start)) f = range.start;
        if (f >= total) {
          el.pause();
          seek(0);
          return;
        }
        const target = sourceFrame(sequence, f);
        if (target !== source) {
          el.currentTime = target / FPS;
          onFrame(f);
        } else {
          onFrame(f);
          draw();
        }
      }
      raf = requestAnimationFrame(tick);
    };
    draw();
    el.addEventListener("seeked", draw);
    el.addEventListener("loadeddata", draw);
    if (playing) raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("seeked", draw);
      el.removeEventListener("loadeddata", draw);
    };
  }, [video, playing, bounded, range, onFrame, sequence, total,media]);

  function toggle() {
    const el = video.current;
    if (!el) return;
    if (!el.paused) return el.pause();
    if (bounded && !contains(range, frame)) seek(range.start);
    setError("");
    if(!muted)enableAudio();
    void el.play().catch(err => {
      if (err.name !== "AbortError") setError("Playback unavailable. Try again.");
    });
  }

  return <div className="lv-viewer" data-imported={!!media} style={{"--lv-ratio":media?media.width/media.height:16/9} as React.CSSProperties}>
    <div className="lv-screens" data-compare={!!proposal}>
      <div>
        {proposal && <small>Before</small>}
        <div className="lv-screen" style={size}>
          {before.dissolve>0&&<canvas ref={outgoing} width={media?.width??480} height={media?.height??270} aria-hidden="true"/>}
          <div className="lv-layer" style={before.style}>
          {processing&&<canvas ref={processed} width={media?.width??480} height={media?.height??270} aria-hidden="true"/>}
          <video ref={video} src={source} playsInline muted={muted} preload="auto" style={processing?{visibility:"hidden"}:undefined}
            aria-label={media?.name??"Context trees sample"}
            onLoadedMetadata={e => { e.currentTarget.currentTime = srcFrame / FPS; }}
            onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
            onError={() => setError("The video could not be decoded.")}
            onEnded={() => {
              if (bounded) {
                seek(range.start);
                toggle();
              } else seek(0);
            }} />
          <Titles sample={!media} {...picture(frame, accepted, undefined, srcFrame, !media)} />
          </div>
          {before.caption && <span className="lv-caption" style={before.captionStyle}>{before.caption}</span>}
        </div>
      </div>
      {proposal && <div>
        <small>Proposed · v{proposal.revision}</small>
        <div className="lv-screen" style={size}>
          <div className="lv-layer" style={after.style}>
          <canvas ref={mirror} width={media?.width??480} height={media?.height??270} aria-hidden="true" />
          <Titles sample={!media} {...picture(frame, accepted, proposal, srcFrame, !media)} />
          </div>
          {after.caption && <span className="lv-caption" style={after.captionStyle}>{after.caption}</span>}
        </div>
      </div>}
    </div>
    <div className="lv-controls">
      {!proposal && <button aria-label="Previous frame" onClick={() => seek(frame - 1)}><SkipBack /></button>}
      <button aria-label={playing ? "Pause" : "Play"} onClick={toggle}>{playing ? <Pause /> : <Play fill={proposal ? "currentColor" : "none"}/>}</button>
      {!proposal && <button aria-label="Next frame" onClick={() => seek(frame + 1)}><SkipForward /></button>}
      <time title={timecode(frame)}>{timecode(frame).slice(0,5)} <span>/ {timecode(proposal ? range.end : total).slice(0,5)}</span></time>
      {proposal && <small className="lv-push">Linked playback · {Number(((range.end-range.start)/FPS).toFixed(2))}s loop</small>}
      {proposal && <button aria-label="Monitor audio" aria-pressed={audition === "proposed"} onClick={() => setAudition((a) => a === "proposed" ? "before" : "proposed")}>Audio: {audition === "proposed" ? "Proposed" : "Before"}</button>}
      <button className={proposal ? undefined : "lv-push"} aria-label={muted ? "Unmute" : "Mute"} onClick={() => {if(muted)enableAudio();setMuted(!muted);}}>{muted ? <VolumeX /> : <Volume2 />}</button>
      {!proposal&&<button aria-label="Fullscreen" onClick={e => { if (document.fullscreenElement) void document.exitFullscreen(); else void e.currentTarget.closest(".lv-viewer")?.requestFullscreen?.().catch(()=>setError("Fullscreen unavailable.")); }}><Maximize/></button>}
    </div>
    {(error||stemError) && <p role="alert">{error||stemError}</p>}
  </div>;
}
