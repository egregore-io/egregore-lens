import {expect,it} from "vitest";
import {background,focus,cropRect} from "./framing";
import {atFrame,initialCut} from "./composition";
import {emptyEffects} from "./effects";

it("follows a contrasting subject in a vertical crop without crossing either source edge",()=>{
  for(const x of [1,90]){
    const pixels=new Uint8ClampedArray(96*54*4);
    for(let row=4;row<50;row++) pixels[(row*96+x)*4]=230;
    const point=focus(pixels,96,54,background(pixels,96,54));
    const rect=cropRect(96,54,9/16,point);
    expect(rect.width/rect.height).toBeCloseTo(9/16);
    expect(rect.x).toBeCloseTo(x===1?0:96-rect.width);
    expect(rect.x<=x&&rect.x+rect.width>x).toBe(true);
  }
});
it("limits auto reframe to the selected frames after saving",()=>{
  const cut=initialCut(false);
  const effects=emptyEffects();
  effects.groups=["Picture"];effects.follow=true;
  cut.layers.push({start:1,end:3,id:-1,body:"",status:"Done",revision:1,effects});
  const edits=JSON.parse(JSON.stringify(cut.layers));
  for(const f of [0,1,2,3]){
    const on=f===1||f===2;
    expect(atFrame(edits,f,cut.sequence).framing).toEqual({follow:on});
  }
});
