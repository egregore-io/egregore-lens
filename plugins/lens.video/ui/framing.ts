// Local, deterministic auto-reframe following foreground contrast.
export type Framing = { follow?: boolean };

export function background(data: Uint8ClampedArray, width: number, height: number) {
  const channels = [0,1,2].map(c => {
    const values = [];
    for (let n=0; n<16; n++) {
      const x=Math.floor(n*width/16), y=Math.floor(n*height/16);
      for (const i of [x,(height-1)*width+x,y*width,y*width+width-1]) values.push(data[i*4+c]);
    }
    return values.sort((a,b)=>a-b)[32];
  });
  return channels;
}

function distance(d: Uint8ClampedArray, i:number, bg:number[]) {
  return Math.max(Math.abs(d[i]-bg[0]),Math.abs(d[i+1]-bg[1]),Math.abs(d[i+2]-bg[2]));
}

export function focus(data:Uint8ClampedArray,w:number,h:number,bg:number[]) {
  let weight=0,cx=0,cy=0;
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const amount=Math.max(0,distance(data,(y*w+x)*4,bg)-30);
    weight+=amount;cx+=(x+.5)*amount;cy+=(y+.5)*amount;
  }
  return weight ? [cx/(w*weight),cy/(h*weight)] : [.5,.5];
}

export function cropRect(w:number,h:number,ratio:number,[cx,cy]:number[]) {
  const width=Math.min(w,ratio*h),height=Math.min(h,w/ratio);
  return {x:Math.max(0,Math.min(w-width,w*cx-width/2)),
    y:Math.max(0,Math.min(h-height,h*cy-height/2)),width,height};
}

export function createFramer() {
  const probe=document.createElement("canvas");
  probe.width=96;probe.height=54;
  const tiny=probe.getContext("2d",{willReadFrequently:true});
  const result=document.createElement("canvas");
  const ctx=result.getContext("2d",{willReadFrequently:true});
  return (video:HTMLVideoElement, mode:Framing) => {
    if(!mode.follow)return video;
    if(!tiny||!ctx)throw Error("Frame processing unavailable");
    const w=video.videoWidth,h=video.videoHeight;
    tiny.drawImage(video,0,0,96,54);
    const pixels=tiny.getImageData(0,0,96,54).data;
    const bg=background(pixels,96,54);
    const rect=cropRect(w,h,9/16,focus(pixels,96,54,bg));
    const scale=Math.min(1,1920/Math.max(rect.width,rect.height));
    const rw=Math.max(1,Math.round(rect.width*scale)),rh=Math.max(1,Math.round(rect.height*scale));
    if(result.width!==rw||result.height!==rh){result.width=rw;result.height=rh;}
    ctx.drawImage(video,rect.x,rect.y,rect.width,rect.height,0,0,rw,rh);
    return result;
  };
}
