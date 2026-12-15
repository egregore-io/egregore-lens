import {useEffect,useState} from "react";
import {useMedia} from "./media";
import type {VideoStorage} from "./storage";

export const tracks=["Voice","Music","Effects"] as const;
export type Track=typeof tracks[number];
export type Stems=Partial<Record<Track,{name:string;id:string;muted:boolean;level:number}>>;

function Lane({track,stems,store,change}:{track:Track;stems:Stems;store?:VideoStorage;change:(s:Stems)=>void}){
  const lane=stems[track],source=useMedia(store,lane?.id);
  const [status,set]=useState("");
  const placeholder={Voice:"Narration",Music:"Music",Effects:"Impact"}[track];
  return <div className="lv-stem">
    <label>∿　{lane?.name??placeholder+" · Import"}
      <input type="file" aria-label={"Import "+track} disabled={!store||status==="Loading…"}
        accept="audio/wav,audio/mpeg,audio/ogg,audio/webm,audio/mp4,audio/x-wav" onChange={async e=>{
          const file=e.currentTarget.files?.[0];e.currentTarget.value="";
          if(!file||!store)return;
          set("Loading…");
          try{
            if(file.size>32*1024*1024||!file.type.startsWith("audio/"))throw Error();
            const data=await new OfflineAudioContext(1,1,24000).decodeAudioData(await file.arrayBuffer());
            if(!data.duration||data.duration>1800)throw Error();
            const id=await store.putMedia(file);
            change({...stems,[track]:{name:file.name.slice(0,120),id,muted:false,level:100}});
            set("");
          }catch{set("Choose decodable audio up to 32 MiB and 30 minutes.");}
        }}/>
    </label>
    {(status||source?.error)&&<small role="status">{status||source?.error}</small>}
    {lane&&<>
      {source?.url&&<audio aria-label={"Audition "+track} controls src={source.url}/>}
      <div className="lv-actions"><input type="range" min={0} max={100} aria-label={track+" level"} value={lane.level}
        onChange={e=>change({...stems,[track]:{...lane,level:Number(e.target.value)}})}/>
        <button aria-pressed={lane.muted} onClick={()=>change({...stems,[track]:{...lane,muted:!lane.muted}})}>{lane.muted?"Unmute":"Mute"} {track}</button>
        <button aria-label={"Remove "+track} onClick={()=>change({...stems,[track]:undefined})}>×</button></div>
    </>}
  </div>;
}

export function AudioBin({store,stems={},change}:{store?:VideoStorage;stems?:Stems;change:(s:Stems)=>void}){
  return <>{tracks.map(track=><Lane key={track} track={track} store={store} stems={stems} change={change}/>)}</>;
}

export function useStemBuffers(store?:VideoStorage,stems?:Stems){
  const [data,set]=useState<{buffers:Buffers;error?:string}>({buffers:{}});
  const ids=tracks.map(t=>stems?.[t]?.id).join(":");
  useEffect(()=>{
    const ctl=new AbortController();
    set({buffers:{}});
    if(store&&ids!=="::")void loadStems(store,stems,ctl.signal).then(buffers=>{
      if(!ctl.signal.aborted)set({buffers});
    }).catch(()=>{if(!ctl.signal.aborted)set({buffers:{},error:"Audio lane unavailable"});});
    return ()=>ctl.abort();
  },[store,ids]);
  return data;
}
export type Buffers=Partial<Record<Track,AudioBuffer>>;
export async function loadStems(store:VideoStorage,stems:Stems|undefined,signal:AbortSignal){
  const buffers:Buffers={};
  for(const track of tracks){
    const lane=stems?.[track];
    if(!lane)continue;
    const blob=await store.getMedia(lane.id,signal);
    buffers[track]=await new OfflineAudioContext(2,1,44100).decodeAudioData(await blob.arrayBuffer());
    signal.throwIfAborted();
  }
  return buffers;
}

export function stemMixer(context:AudioContext,out:AudioNode){
  const active=new Map<Track,{node:AudioBufferSourceNode;gain:GainNode;offset:number;when:number}>();
  function stop(track:Track){
    const item=active.get(track);
    if(item){item.node.stop();item.node.disconnect();item.gain.disconnect();active.delete(track);}
  }
  return {
    pause:()=>tracks.forEach(stop),
    tick(stems:Stems|undefined,buffers:Buffers,at:number,speed:number,mix:{track:string;gain:number;duck:boolean;reduceNoise:boolean}){
      const voice=buffers.Voice;
      let duck=false;
      if(voice&&mix.duck&&!stems?.Voice?.muted&&stems?.Voice?.level){
        const data=voice.getChannelData(0),i=Math.floor(at*voice.sampleRate);
        duck=data.subarray(i,i+1024).some(x=>Math.abs(x)>.035);
      }
      for(const track of tracks){
        const lane=stems?.[track],buf=buffers[track];
        if(!buf||!lane||lane.muted||at>=buf.duration){stop(track);continue;}
        let item=active.get(track);
        if(!item||item.node.buffer!==buf||speed!==item.node.playbackRate.value||
          Math.abs(item.offset+(context.currentTime-item.when)*speed-at)>.12){
          stop(track);
          const node=context.createBufferSource(),gain=context.createGain();
          node.buffer=buf;node.playbackRate.value=speed;
          node.connect(gain).connect(out);node.start(0,at);
          item={node,gain,offset:at,when:context.currentTime};
          active.set(track,item);
        }
        const level=lane.level/100*(mix.track===track||mix.track==="Mix"?mix.gain:1);
        item.gain.gain.setTargetAtTime(level*(duck&&track==="Music"?.25:1),context.currentTime,.01);
      }
    }
  };
}
