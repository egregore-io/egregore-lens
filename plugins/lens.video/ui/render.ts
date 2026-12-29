import { loadAudioLayerBuffers, soundEntriesFrom, stemMixer, type Stems } from "./Stems";
import {
  activePictureOverlaysAt,
  activeTextClipsAt,
  isBasePictureHidden,
  isBaseTextHidden,
  splitLayerGroups,
  type LayerStack,
  type PictureOverlayClip,
} from "./layers";
import {connectMix} from "./audio";
import {createFramer} from "./framing";
import type {exportOptions} from "./exportOptions";
import {atFrame,committed,type Cut} from "./composition";
import {FPS,picture} from "./cut";
import {cropInsetsPct} from "./effects";
import {sourceFrame,trim} from "./sequence";

// Film canvas colours and typography are independent of the host Lens UI theme
// so preview and export match identically in Obsidian Deco and light themes.
export const FILM_FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", sans-serif';
export const FILM_PALETTE = {
  canvas: "#050505", // lens-style-allow: exported film canvas stays dark across host UI themes
  text: "#f8fafc", // lens-style-allow: exported film text stays light across host UI themes
  artwork: "#d5d6d5", // lens-style-allow: exported film title artwork defaults to silver across host UI themes
  captionBg: "rgba(5, 5, 5, 0.78)", // lens-style-allow: exported film caption scrim matches preview
  shadow: "rgba(0, 0, 0, 0.6)", // lens-style-allow: exported film title shadow for bright footage
} as const;

export function drawFilmTitle(
  ctx: Pick<CanvasRenderingContext2D, "fillStyle" | "strokeStyle" | "textAlign" | "textBaseline" | "font" | "globalAlpha" | "shadowColor" | "shadowBlur" | "save" | "restore" | "scale" | "lineWidth" | "beginPath" | "moveTo" | "bezierCurveTo" | "arc" | "stroke" | "fill" | "fillText">,
  { w, h, title, fork, sample }: { w: number; h: number; title: string; fork: boolean; sample: boolean },
): void {
  if (sample || fork) {
    ctx.save();
    ctx.strokeStyle = FILM_PALETTE.artwork;
    ctx.fillStyle = FILM_PALETTE.artwork;
    ctx.scale(w / 480, h / 270);
    ctx.lineWidth = 0.65;
    ctx.globalAlpha *= fork ? 0.9 : 0.24;
    for (let n = 0; n < 13; n++) {
      const x = 18 + (n * 29) % 76, y = 48 + n * 14;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.bezierCurveTo(170, y, 155, 135, 240, 135);
      ctx.bezierCurveTo(325, 135, 310, y, 480 - x, y);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(480 - x, y, 2, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  if (!title) return;
  ctx.save();
  ctx.fillStyle = FILM_PALETTE.text;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `700 ${w * 0.056}px ${FILM_FONT_FAMILY}`;
  ctx.shadowColor = FILM_PALETTE.shadow;
  ctx.shadowBlur = h * 0.04;
  ctx.fillText(title, w / 2, h * (fork ? 0.3 : 0.5), w * 0.88);
  ctx.restore();
}

function wrapCaptionLines(
  caption: string,
  maxTextW: number,
  nowrap: boolean,
  measure: (text: string) => number,
): string[] {
  if (nowrap) return [caption.replace(/\r?\n/g, " ")];
  const out: string[] = [];
  for (const rawPara of caption.split(/\r?\n/)) {
    const para = rawPara.replace(/[ \t]+/g, " ").trim();
    if (!para) {
      out.push("");
      continue;
    }
    let current = "";
    const pushBrokenWord = (word: string) => {
      let chunk = "";
      for (const ch of word) {
        const next = chunk + ch;
        if (chunk && measure(next) > maxTextW) {
          out.push(chunk);
          chunk = ch;
        } else {
          chunk = next;
        }
      }
      current = chunk;
    };
    for (const word of para.split(" ")) {
      const candidate = current ? `${current} ${word}` : word;
      if (measure(candidate) <= maxTextW) {
        current = candidate;
        continue;
      }
      if (current) {
        out.push(current);
        current = "";
      }
      if (measure(word) <= maxTextW) {
        current = word;
      } else {
        pushBrokenWord(word);
      }
    }
    if (current) out.push(current);
  }
  return out.length ? out : [""];
}

export function drawFilmCaption(
  ctx: Pick<CanvasRenderingContext2D, "fillStyle" | "font" | "textAlign" | "textBaseline" | "shadowColor" | "shadowBlur" | "save" | "restore" | "fillRect" | "fillText" | "measureText">,
  {
    w,
    h,
    caption,
    captionStyle,
  }: {
    w: number;
    h: number;
    caption: string;
    captionStyle: {
      textAlign?: unknown;
      fontWeight?: unknown;
      fontSize?: unknown;
      whiteSpace?: unknown;
      bottom?: unknown;
    };
  },
): void {
  if (!caption) return;
  ctx.save();
  const isBold = captionStyle.fontWeight?.toString() === "700";
  const rawFontSize = typeof captionStyle.fontSize === "string" ? captionStyle.fontSize.trim() : "";
  const parsedCqw = rawFontSize.endsWith("cqw") ? parseFloat(rawFontSize) : Number.NaN;
  const fontSize =
    Number.isFinite(parsedCqw) && parsedCqw > 0
      ? w * (parsedCqw / 100)
      : w * (isBold ? 0.06 : 0.036);
  const nowrap = captionStyle.whiteSpace === "nowrap";
  const padX = fontSize * 0.4;
  const maxTextW = Math.max(1, w * 0.9 - padX * 2);
  ctx.font = `${isBold ? "700" : "500"} ${fontSize}px ${FILM_FONT_FAMILY}`;
  const lines = wrapCaptionLines(caption, maxTextW, nowrap, (text) => ctx.measureText(text).width);
  const lineH = fontSize * 1.25;
  const padY = fontSize * 0.15;
  const boxH = lines.length * lineH + padY * 2;
  const bottomPct = parseFloat(String(captionStyle.bottom ?? 5));
  const boxY = h * (1 - bottomPct / 100) - boxH;
  ctx.fillStyle = FILM_PALETTE.captionBg;
  ctx.fillRect(w * 0.05, boxY, w * 0.9, boxH);
  ctx.fillStyle = FILM_PALETTE.text;
  const left = captionStyle.textAlign === "left";
  ctx.textAlign = left ? "left" : "center";
  ctx.textBaseline = "middle";
  const x = left ? w * 0.05 + padX : w / 2;
  for (let i = 0; i < lines.length; i++) {
    const y = boxY + padY + (i + 0.5) * lineH;
    if (nowrap) ctx.fillText(lines[i], x, y, maxTextW);
    else ctx.fillText(lines[i], x, y);
  }
  ctx.restore();
}

export function overlayTimeSec(
  clip: Pick<PictureOverlayClip, "start" | "sourceStart">,
  frame: number,
): number {
  return Math.max(0, (clip.sourceStart + Math.max(0, frame - clip.start)) / FPS);
}

export function drawOverlayFrame(
  ctx: Pick<CanvasRenderingContext2D, "save" | "restore" | "fillStyle" | "fillRect" | "drawImage" | "strokeStyle" | "lineWidth" | "strokeRect" | "beginPath" | "rect" | "clip">,
  source: HTMLVideoElement,
  box: { x: number; y: number; w: number; h: number },
  canvasW: number,
  canvasH: number,
): void {
  const ox = box.x * canvasW;
  const oy = box.y * canvasH;
  const ow = box.w * canvasW;
  const oh = box.h * canvasH;
  ctx.save();
  ctx.fillStyle = FILM_PALETTE.canvas;
  ctx.fillRect(ox, oy, ow, oh);
  ctx.beginPath();
  ctx.rect(ox, oy, ow, oh);
  ctx.clip();
  const vw = source.videoWidth || ow;
  const vh = source.videoHeight || oh;
  const cover = Math.max(ow / Math.max(1, vw), oh / Math.max(1, vh));
  const dw = vw * cover;
  const dh = vh * cover;
  ctx.drawImage(source, ox + (ow - dw) / 2, oy + (oh - dh) / 2, dw, dh);
  ctx.restore();
  ctx.save();
  ctx.strokeStyle = "rgba(248, 250, 252, 0.25)";
  ctx.lineWidth = Math.max(1, canvasW * 0.002);
  ctx.strokeRect(ox, oy, ow, oh);
  ctx.restore();
}

async function prepareOverlayDecoders(
  layers: LayerStack | undefined,
  store: import("./storage").VideoStorage | undefined,
  fallbackSource: string,
  startFrame: number,
  endFrame: number,
  signal: AbortSignal,
): Promise<{ decoders: Map<string, HTMLVideoElement>; objectUrls: string[] }> {
  const decoders = new Map<string, HTMLVideoElement>();
  const objectUrls: string[] = [];
  if (!layers) return { decoders, objectUrls };

  const { upperPictures } = splitLayerGroups(layers);
  const visibleIds = new Set(upperPictures.filter((l) => !l.hidden).map((l) => l.id));
  const clips = layers.pictureClips.filter(
    (c) => visibleIds.has(c.layerId) && c.end > startFrame && c.start < endFrame,
  );
  if (!clips.length) return { decoders, objectUrls };

  const urlByMediaId = new Map<string, string>();
  const loadVideo = (src: string, initialSec: number): Promise<HTMLVideoElement> =>
    new Promise((resolve, reject) => {
      const el = document.createElement("video");
      el.playsInline = true;
      el.muted = true;
      el.preload = "auto";
      const onAbort = () => {
        cleanup();
        reject(signal.reason);
      };
      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        el.onloadeddata = null;
        el.onseeked = null;
        el.onerror = null;
      };
      signal.addEventListener("abort", onAbort, { once: true });
      el.onerror = () => {
        cleanup();
        reject(Error("Cannot decode overlay video clip."));
      };
      el.onloadeddata = () => {
        if (initialSec > 0.001 && Math.abs((el.currentTime || 0) - initialSec) > 0.02) {
          el.onseeked = () => {
            cleanup();
            resolve(el);
          };
          el.currentTime = initialSec;
        } else {
          cleanup();
          resolve(el);
        }
      };
      el.src = src;
    });

  try {
    for (const clip of clips) {
      signal.throwIfAborted();
      let src = fallbackSource;
      if (clip.mediaId && store) {
        let cached = urlByMediaId.get(clip.mediaId);
        if (!cached) {
          const blob = await store.getMedia(clip.mediaId);
          signal.throwIfAborted();
          if (blob) {
            cached = URL.createObjectURL(blob);
            urlByMediaId.set(clip.mediaId, cached);
            objectUrls.push(cached);
          }
        }
        if (cached) src = cached;
      }
      const initialSec = overlayTimeSec(clip, Math.max(startFrame, clip.start));
      const el = await loadVideo(src, initialSec);
      decoders.set(clip.id, el);
    }
    return { decoders, objectUrls };
  } catch (err) {
    for (const el of decoders.values()) {
      el.pause();
      el.removeAttribute("src");
      el.load();
    }
    for (const url of objectUrls) URL.revokeObjectURL(url);
    throw err;
  }
}

// Render from a separate decoder so scrubbing never affects the export clock.
export async function renderCut(source:string,cut:Cut,signal:AbortSignal,progress:(n:number)=>void,sample:boolean,options:ReturnType<typeof exportOptions>,tracks?:{store:import("./storage").VideoStorage;stems?:Stems;layers?:LayerStack}):Promise<Blob>{
  signal.throwIfAborted();
  const audio=new AudioContext();
  const input=document.createElement("video");
  const canvas=document.createElement("canvas");
  const out=audio.createMediaStreamDestination();
  let stream:MediaStream|undefined,recorder:MediaRecorder|undefined;
  let raf=0,timer=0;
  const parts:Blob[]=[];
  let overlayDecoders = new Map<string, HTMLVideoElement>();
  let overlayObjectUrls: string[] = [];
  let abort=()=>{};
  try{
    input.playsInline=true;
    input.preload="auto";
    const lanes=stemMixer(audio,out);
    const soundLayers = tracks?.layers ? splitLayerGroups(tracks.layers).soundLayers : undefined;
    const soundClips = tracks?.layers?.soundClips;
    const buffers=tracks?await loadAudioLayerBuffers(tracks.store,soundEntriesFrom(tracks.stems,soundLayers),signal,soundClips):{};
    const preparedOverlays = await prepareOverlayDecoders(
      tracks?.layers,
      tracks?.store,
      source,
      options.start,
      options.end,
      signal,
    );
    overlayDecoders = preparedOverlays.decoders;
    overlayObjectUrls = preparedOverlays.objectUrls;
    const gain=audio.createGain();
    const mix=connectMix(audio,audio.createMediaElementSource(input),gain);
    gain.connect(lanes.master);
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
              lanes.tick(tracks?.stems,buffers,input.currentTime,fx.speed,fx.mix,soundLayers,soundClips,frame/FPS,tracks?.layers?.masterDb??0);
              if(remember&&!fx.dissolve)previous.getContext("2d")?.drawImage(input,0,0,w,h);
              ctx.fillStyle = FILM_PALETTE.canvas;
              ctx.fillRect(0, 0, w, h);
              const hideBasePic = tracks?.layers ? isBasePictureHidden(tracks.layers) : false;
              const hideBaseText = tracks?.layers ? isBaseTextHidden(tracks.layers) : false;
              if(!hideBasePic){
                if(fx.dissolve)ctx.drawImage(previous,0,0);
                ctx.save();
                const [,x,y,k]=String(fx.style.transform).match(/translate\(([^%]+)%,([^%]+)%\) scale\(([^)]+)\)/)??[];
                ctx.translate(w*(.5+Number(x)/100),h*(.5+Number(y)/100));
                ctx.scale(Number(k),Number(k));ctx.translate(-w/2,-h/2);
                ctx.globalAlpha=Number(fx.style.opacity);
                const { x: insetX, y: insetY } = cropInsetsPct(fx.crop, w / h, fx.framing.follow);
                if (insetX > 0 || insetY > 0) {
                  const ix = (insetX * w) / 100;
                  const iy = (insetY * h) / 100;
                  ctx.beginPath();
                  ctx.rect(ix, iy, w - 2 * ix, h - 2 * iy);
                  ctx.clip();
                }
                ctx.filter=String(fx.style.filter);
                const scale=Math.max(w/input.videoWidth,h/input.videoHeight);
                const dw=input.videoWidth*scale,dh=input.videoHeight*scale;
                const pixels=frameSource(input,fx.framing);
                const fw=fx.framing.follow?Math.min(w,h*9/16):dw;
                const fh=fx.framing.follow?Math.min(h,w*16/9):dh;
                ctx.drawImage(pixels,(w-fw)/2,(h-fh)/2,fw,fh);
                ctx.filter="none";
                if(!hideBaseText){
                  const {title,fork}=picture(frame,edits,undefined,sourceFrame(cut.sequence,frame),sample);
                  drawFilmTitle(ctx, { w, h, title, fork, sample });
                }
                ctx.restore();
              }
              if(tracks?.layers){
                const activeOverlays = activePictureOverlaysAt(tracks.layers, frame);
                const activeClipIds = new Set(activeOverlays.map((ov) => ov.clip.id));
                for (const [clipId, ovVideo] of overlayDecoders) {
                  if (!activeClipIds.has(clipId) && !ovVideo.paused) {
                    ovVideo.pause();
                  }
                }
                for(const ov of activeOverlays){
                  const ovVideo = overlayDecoders.get(ov.clip.id) ?? input;
                  const targetSec = overlayTimeSec(ov.clip, frame);
                  if (ovVideo !== input) {
                    if (ovVideo.playbackRate !== fx.speed) ovVideo.playbackRate = fx.speed;
                    if (Math.abs((ovVideo.currentTime || 0) - targetSec) > 0.12) {
                      ovVideo.currentTime = targetSec;
                    }
                    if (ovVideo.paused) {
                      void ovVideo.play().catch(() => {});
                    }
                  }
                  drawOverlayFrame(ctx, ovVideo, ov.box, w, h);
                }
              }
              const hasBaseCaption = Boolean(options.captions && !hideBaseText && fx.caption);
              if(hasBaseCaption){
                drawFilmCaption(ctx, { w, h, caption: fx.caption, captionStyle: fx.captionStyle });
              }
              if(tracks?.layers && options.captions){
                for(const tx of activeTextClipsAt(tracks.layers, frame, hasBaseCaption)){
                  drawFilmCaption(ctx, {
                    w,
                    h,
                    caption: tx.text,
                    captionStyle: {
                      bottom: `${tx.bottomPct}%`,
                      textAlign: tx.style === "Lower third" ? "left" : "center",
                      fontWeight: tx.style === "Chapter" ? "700" : "500",
                    },
                  });
                }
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
    for (const ovVideo of overlayDecoders.values()) {
      ovVideo.onloadeddata = ovVideo.onseeked = ovVideo.onerror = null;
      ovVideo.pause();
      ovVideo.removeAttribute("src");
      ovVideo.load();
    }
    for (const url of overlayObjectUrls) URL.revokeObjectURL(url);
    if(recorder&&recorder.state!=="inactive")recorder.stop();
    stream?.getTracks().forEach(t=>t.stop());out.stream.getTracks().forEach(t=>t.stop());
    await audio.close();
  }
}
