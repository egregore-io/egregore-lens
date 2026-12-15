import {stemMixer,loadStems,type Stems} from "./Stems";
import {connectMix} from "./audio";
import {createFramer} from "./framing";
import type {exportOptions} from "./exportOptions";
import {atFrame,committed,type Cut} from "./composition";
import {FPS,picture} from "./cut";
import {sourceFrame,trim} from "./sequence";

// Render from a separate decoder so scrubbing never affects the export clock.
export async function renderCut(source:string,cut:Cut,signal:AbortSignal,progress:(n:number)=>void,sample:boolean,options:ReturnType<typeof exportOptions>,tracks?:{store:import("./storage").VideoStorage;stems?:Stems}):Promise<Blob>{
  signal.throwIfAborted();
  const audio=new AudioContext();
  const input=document.createElement("video");
  const canvas=document.createElement("canvas");
  const out=audio.createMediaStreamDestination();
  let stream:MediaStream|undefined,recorder:MediaRecorder|undefined;
  let raf=0,timer=0;
  const parts:Blob[]=[];
  let abort=()=>{};
  try{
    input.playsInline=true;
    input.preload="auto";
    const lanes=stemMixer(audio,out);
    const buffers=tracks?await loadStems(tracks.store,tracks.stems,signal):{};
    const gain=audio.createGain();
    const mix=connectMix(audio,audio.createMediaElementSource(input),gain);
    gain.connect(out);
    await audio.resume();
    signal.throwIfAborted();
    return await new Promise<Blob>((resolve,reject)=>{
      const fail=()=>reject(Error("Cannot render this video. Check the clip and retry."));
      abort=()=>reject(signal.reason);
      signal.addEventListener("abort",abort,{once:true});
      input.onerror=fail;
      const watch=()=>{clearTimeout(timer);timer=window.setTimeout(fail,15000);};
      watch();
      input.onloadeddata=()=>{
        try{
          canvas.width=options.width;canvas.height=options.height;
          const ctx=canvas.getContext("2d");
          if(!ctx)return fail();
          stream=canvas.captureStream(options.fps);
          out.stream.getAudioTracks().forEach(track=>stream!.addTrack(track));
          const writer=recorder=new MediaRecorder(stream,{mimeType:"video/webm"});
          let bytes=0;
          writer.onerror=fail;
          writer.ondataavailable=e=>{
            bytes+=e.data.size;
            if(bytes>128*1024*1024)reject(Error("Export exceeds 128 MiB."));
            else if(e.data.size)parts.push(e.data);
          };
          writer.onstop=()=>bytes?resolve(new Blob(parts,{type:"video/webm"})):fail();
          const edits=committed(cut);
          const frameSource=createFramer();
          const total=options.end-options.start;
          const sequence=trim(cut.sequence,options,false);
          const previous=document.createElement("canvas");
          previous.width=canvas.width;previous.height=canvas.height;
          const remember=edits.some(n=>n.effects?.transition);
          const {width:w,height:h}=canvas;
          const theme=getComputedStyle(document.documentElement);
          let offset=0,i=0;
          const tick=()=>{
            try{
              if(signal.aborted)return;
              const src=Math.floor(input.currentTime*FPS+.0001);
              const clip=sequence.clips[i];
              if(input.ended||src>=clip.end){
                offset+=clip.end-clip.start;
                const next=sequence.clips[++i];
                if(!next){input.pause();if(writer.state==='inactive')fail();else writer.stop();return;}
                if(src!==next.start){
                  input.pause();lanes.pause();writer.pause();
                  input.onseeked=()=>{input.onseeked=null;writer.resume();play();};
                  input.currentTime=next.start/FPS;
                  return;
                }
              }
              const frame=options.start+offset+Math.max(0,src-sequence.clips[i].start);
              const fx=atFrame(edits,frame,cut.sequence);
              if(input.playbackRate!==fx.speed)input.playbackRate=fx.speed;
              gain.gain.value=fx.volume;
              mix(fx);
              lanes.tick(tracks?.stems,buffers,input.currentTime,fx.speed,fx.mix);
              if(remember&&!fx.dissolve)previous.getContext("2d")?.drawImage(input,0,0,w,h);
              ctx.clearRect(0,0,w,h);
              if(fx.dissolve)ctx.drawImage(previous,0,0);
              ctx.save();
              const [,x,y,k]=String(fx.style.transform).match(/translate\(([^%]+)%,([^%]+)%\) scale\(([^)]+)\)/)??[];
              ctx.translate(w*(.5+Number(x)/100),h*(.5+Number(y)/100));
              ctx.scale(Number(k),Number(k));ctx.translate(-w/2,-h/2);
              ctx.globalAlpha=Number(fx.style.opacity);
              const inset=Number(fx.style.clipPath?.match(/0 ([\d.]+)%/)?.[1]??0)*w/100;
              if(inset){ctx.beginPath();ctx.rect(inset,0,w-2*inset,h);ctx.clip();}
              ctx.filter=String(fx.style.filter);
              const scale=Math.max(w/input.videoWidth,h/input.videoHeight);
              const dw=input.videoWidth*scale,dh=input.videoHeight*scale;
              const pixels=frameSource(input,fx.framing);
              const fw=fx.framing.follow?Math.min(w,h*9/16):dw;
              const fh=fx.framing.follow?Math.min(h,w*16/9):dh;
              ctx.drawImage(pixels,(w-fw)/2,(h-fh)/2,fw,fh);
              ctx.filter="none";
              const {title,fork}=picture(frame,edits,undefined,sourceFrame(cut.sequence,frame),sample);
              ctx.fillStyle=theme.getPropertyValue("--lens-text-on-accent").trim();
              ctx.textAlign="center";
              if(sample||fork){
                ctx.strokeStyle=theme.getPropertyValue("--lens-accent-hover").trim()||ctx.fillStyle;
                ctx.save();ctx.scale(w/480,h/270);ctx.lineWidth=.65;
                ctx.globalAlpha*=fork ? .9 : .24;
                for(let n=0;n<13;n++){
                  const x=18+n*29%76,y=48+n*14;
                  ctx.beginPath();ctx.moveTo(x,y);ctx.bezierCurveTo(170,y,155,135,240,135);ctx.bezierCurveTo(325,135,310,y,480-x,y);ctx.stroke();
                }
                ctx.restore();
              }
              ctx.font="bold "+w*.055+"px sans-serif";
              ctx.fillText(title,w/2,h*(fork ? .32 : .52),w*.9);
              ctx.restore();
              if(options.captions&&fx.caption){
                ctx.fillStyle=theme.getPropertyValue("--lens-text-on-accent").trim();
                const left=fx.captionStyle.textAlign==="left";
                ctx.font=w*(fx.captionStyle.fontWeight?.toString()==="700" ? .06 : .036)+"px sans-serif";
                ctx.textAlign=left?"left":"center";
                ctx.fillText(fx.caption,left?w*.05:w/2,h*(1-parseFloat(String(fx.captionStyle.bottom??10))/100),w*.9);
              }
              if(writer.state==="inactive")writer.start(500);
              progress((frame-options.start)/total);watch();
              raf=requestAnimationFrame(tick);
            }catch{fail();}
          };
          function play(){void input.play().then(tick,fail);}
          const first=sequence.clips[0].start;
          if(!first)play();
          else {input.onseeked=()=>{input.onseeked=null;play();};input.currentTime=first/FPS;}
        }catch{fail();}
      };
      input.src=source;
    });
  }finally{
    signal.removeEventListener("abort",abort);
    clearTimeout(timer);cancelAnimationFrame(raf);
    input.onloadeddata=input.onseeked=input.onerror=null;
    input.pause();input.removeAttribute("src");input.load();
    if(recorder&&recorder.state!=="inactive")recorder.stop();
    stream?.getTracks().forEach(t=>t.stop());out.stream.getTracks().forEach(t=>t.stop());
    await audio.close();
  }
}
