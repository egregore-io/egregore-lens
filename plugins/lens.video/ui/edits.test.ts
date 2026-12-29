import {exportOptions} from "./exportOptions";
import {sidecar} from "./subtitles";
import {sampleProject} from "./Project";
import { expect, it } from "vitest";
import { acceptEdit, atFrame, initialCut, recut } from "./composition";
import { cropInsetPct, cropInsetsPct, emptyEffects, evaluate, keyAt } from "./effects";
import { buildBackendRequest } from "./Jobs";
import { createWorkspace } from "./useEditorWorkspace";
import { importEdit } from "./Handoff";
import { initialSequence, lengthOf, indexOfSource, sourceFrame, splitAt, trim } from "./sequence";
import { sample, type Note } from "./cut";
import { computeWaveformPeaks, detectBeatsInBuffer } from "./audio";
import { recover } from "./library";

it("splits without duration changes, ripple deletes and maps surviving markers and notes", () => {
  const seq = splitAt({ ...initialSequence(), markers: [40, 120, 260] }, 90);
  expect(seq.clips).toHaveLength(6);
  expect(lengthOf(seq)).toBe(1320);
  const next = trim(seq, {start:90,end:210}, true);
  expect(lengthOf(next)).toBe(1200);
  expect(sourceFrame(next,90)).toBe(210);
  expect(indexOfSource(next,120)).toBe(-1);
  expect(next.markers).toEqual([40,140]);
  const cut = recut(initialCut(true),next);
  expect(cut.notes.map(n=>n.id)).toEqual([2,3]);
  expect(cut.notes[1].cue).toBe(870);
  expect(acceptEdit(cut,3,2)).toBe(cut);
  const keep = trim(seq,{start:90,end:210},false);
  expect(keep.clips).toEqual([{start:90,end:210}]);
  expect(keep.markers).toEqual([30]);
});

it("validates project, revision, range and a closed set of edits", () => {
  const note = sample[2];
  const message = {project:"a",base:1,id:3,revision:2,start:930,end:1140,cue:960};
  const parse = (data:object) => importEdit(JSON.stringify(data),note,1,"a");
  expect(parse(message).cue).toBe(960);
  for(const patch of [{project:"b"},{base:0},{cue:1140},{start:1},{code:"test"},{title:42},{cue:931.1}])
    expect(()=>parse({...message,...patch})).toThrow();
  expect(()=>parse({})).toThrow();
});

it("keeps keyframes on original footage and independent effects outside the cut untouched", () => {
  const e = keyAt(keyAt(emptyEffects(),"volume",0,0),"volume",100,100);
  e.groups = ["Sound"];
  expect(evaluate(e,50,120).volume).toBe(.5);
  const note:Note = {...sample[0],effects:e};
  const cut = recut({...initialCut(true),layers:[note]},trim(initialSequence(),{start:100,end:130},true));
  expect(atFrame(cut.layers,100,cut.sequence).volume).toBe(.4);
  const caption = emptyEffects();
  caption.groups=["Captions"];
  caption.caption="Branch";
  caption.captionEnd=10;
  const layers = [...cut.layers,{...note,effects:caption}];
  expect(atFrame(layers,95,cut.sequence)).toMatchObject({volume:.05,caption:"Branch"});
  expect(atFrame(layers,100,cut.sequence).caption).toBe("");
  expect(atFrame(layers,89,cut.sequence).volume).toBe(1);
});
it("exports selected footage with preset dimensions and clipped caption time",()=>{
  const cut=initialCut(true);
  const options=exportOptions({...sampleProject(),preset:"Vertical",resolution:720,fps:24,captions:"Sidecar",exportSource:"selection"},
    {start:990,end:1020},cut);
  expect(options).toEqual({width:720,height:1280,fps:24,captions:false,start:990,end:1020});
  cut.layers[0].effects!.groups.push("Captions");
  expect(sidecar(cut,options)).toContain("00:00:00.000 --> 00:00:01.000");
});
it("applies bounded picture and mix edits only to the proposed interval",()=>{
  const note=sample[2];
  const wire={project:"a",base:1,id:3,revision:2,start:930,end:1140,scale:125,contrast:86,crop:"9:16"};
  const next=importEdit(JSON.stringify(wire),note,1,"a");
  const at=(frame:number)=>atFrame([next],frame,initialSequence());
  expect(at(930).style.transform).toContain("scale(1.25)");
  expect(at(1140).style.transform).toContain("scale(1)");
  expect(()=>importEdit(JSON.stringify({...wire,scale:999}),note,1,"a")).toThrow();
  const fx=emptyEffects();
  fx.transition=-1;fx.track="Music";fx.duck=true;fx.reduceNoise=true;
  expect(evaluate(fx,0,100)).toMatchObject({dissolve:1,mix:{track:"Music",duck:true,reduceNoise:true}});
  expect(evaluate(fx,9,100).dissolve).toBe(0);
});

it("validates full editor control surface and structured refusals in importEdit", () => {
  const note = sample[2];
  const wire = {
    project: "a", base: 1, id: 3, revision: 2, start: 930, end: 1140,
    summary: "Warm grade with lower-third caption and ducking",
    filter: "Warm", brightness: 112, saturation: 120, speed: 1.5, transition: "Dissolve",
    caption: "Watch the fork", preset: "Lower third", captionMode: "Word by word",
    track: "Music", volume: 80, fadeIn: 6, fadeOut: 8, duck: true, reduceNoise: true, beats: true,
  };
  const next = importEdit(JSON.stringify(wire), note, 1, "a");
  expect(next.status).toBe("Ready");
  expect(next.summary).toBe(wire.summary);
  expect(next.effects).toMatchObject({
    filter: "Warm", brightness: 112, saturation: 120, speed: 1.5, transition: -1,
    caption: "Watch the fork", preset: "Lower third", captionMode: "Word by word",
    track: "Music", fadeIn: 6, fadeOut: 8, duck: true, reduceNoise: true,
  });
  expect(next.effects?.beats.length).toBeGreaterThan(0);
  expect(next.effects?.groups).toEqual(expect.arrayContaining(["Picture", "Sound", "Captions"]));

  const refused = importEdit(JSON.stringify({ project: "a", base: 1, id: 3, revision: 2, start: 930, end: 1140, refusal: "Need clearer audio first" }), note, 1, "a");
  expect(refused.status).toBe("Open");
  expect(refused.refusal).toBe("Need clearer audio first");

  expect(() => importEdit(JSON.stringify({ ...wire, speed: 5 }), note, 1, "a")).toThrow();
  expect(() => importEdit(JSON.stringify({ ...wire, transition: "Teleport" }), note, 1, "a")).toThrow();
});

it("detects real transient audio beats and waveform peaks from decoded PCM", () => {
  const sr = 24000;
  const seconds = 4;
  const pcm = new Float32Array(sr * seconds);
  // Put sharp percussive hits at 0.5s (frame 15), 1.5s (frame 45), and 2.5s (frame 75).
  for (const hitSec of [0.5, 1.5, 2.5]) {
    const startIdx = Math.floor(hitSec * sr);
    for (let i = 0; i < 400; i++) pcm[startIdx + i] = 0.9 * Math.sin(i * 0.4);
  }
  const fakeBuf = {
    sampleRate: sr,
    length: pcm.length,
    duration: seconds,
    numberOfChannels: 1,
    getChannelData: () => pcm,
  } as unknown as AudioBuffer;
  const peaks = computeWaveformPeaks(fakeBuf, 32);
  expect(peaks).toHaveLength(32);
  expect(Math.max(...peaks)).toBe(1);
  const beats = detectBeatsInBuffer(fakeBuf, { start: 0, end: 120 }, { clips: [{ start: 0, end: 120 }], markers: [] });
  expect(beats).toEqual([15, 45, 75]);
});

it("preserves in-flight ffmpeg jobs across reload while marking browser renders interrupted", () => {
  const mk = (engine: "ffmpeg" | "browser") => ({
    project: sampleProject(),
    undoCut: undefined,
    job: { jobId: "j1", engine, status: "running" as const, revision: 1, progress: 40 },
    outputs: [],
    events: [],
    undo: undefined,
    revising: null,
    cut: initialCut(true),
    revision: 1,
    selected: null,
    range: { start: 0, end: 300 },
    frame: 0,
    body: "",
    tab: "Export" as const,
  });
  const recovered = recover({ version: 1, index: 0, projects: [mk("ffmpeg"), mk("browser")] });
  expect(recovered.projects[0].job?.status).toBe("running");
  expect(recovered.projects[1].job?.status).toBe("failed");
});

it("draws exported film titles and captions with fixed silver/white film palette and endpoint dots matching preview", async () => {
  const { drawFilmCaption, drawFilmTitle, FILM_FONT_FAMILY, FILM_PALETTE } = await import("./render");
  const recordedTextFills: string[] = [];
  const recordedTexts: string[] = [];
  const recordedStrokes: string[] = [];
  const recordedFonts: string[] = [];
  const scrimHeights: number[] = [];
  let endpointArcs = 0;
  const fakeCtx = {
    fillStyle: "",
    strokeStyle: "",
    textAlign: "left" as CanvasTextAlign,
    textBaseline: "alphabetic" as CanvasTextBaseline,
    font: "",
    globalAlpha: 1,
    shadowColor: "",
    shadowBlur: 0,
    lineWidth: 1,
    save: () => {},
    restore: () => {},
    scale: () => {},
    beginPath: () => {},
    moveTo: () => {},
    bezierCurveTo: () => {},
    arc: () => {
      endpointArcs += 1;
    },
    fill: () => {},
    fillRect(_x: number, _y: number, _w: number, rectH: number) {
      if (this.fillStyle === FILM_PALETTE.captionBg) scrimHeights.push(rectH);
    },
    stroke() {
      recordedStrokes.push(this.strokeStyle);
    },
    measureText(text: string) {
      const px = parseFloat(this.font.split(" ")[1] || "16") || 16;
      return { width: text.length * px * 0.56 } as TextMetrics;
    },
    fillText(text: string) {
      recordedTextFills.push(this.fillStyle);
      recordedTexts.push(text);
      recordedFonts.push(this.font);
    },
  };

  drawFilmTitle(fakeCtx, { w: 960, h: 540, title: "Harbour", fork: true, sample: true });
  drawFilmCaption(fakeCtx, { w: 960, h: 540, caption: "Line one\nLine two", captionStyle: { bottom: 5 } });
  const wrappedCaption = "A long caption without an explicit newline that wraps cleanly onto two lines";
  drawFilmCaption(fakeCtx, { w: 1000, h: 562, caption: wrappedCaption, captionStyle: { bottom: 5 } });
  const longCaption = "A very long single line caption that shrinks to fit across the whole frame";
  const singleLineStyle = evaluate({ ...emptyEffects(), caption: longCaption, captionMode: "Single line" }, 0, 60).captionStyle;
  drawFilmCaption(fakeCtx, { w: 960, h: 540, caption: longCaption, captionStyle: singleLineStyle });

  expect(recordedTextFills.every((c) => c === FILM_PALETTE.text)).toBe(true);
  expect(recordedTexts[0]).toBe("Harbour");
  expect(recordedTexts[1]).toBe("Line one");
  expect(recordedTexts[2]).toBe("Line two");
  // Wrapped caption without newline produces two lines with 100.8px scrim height at w=1000.
  expect(recordedTexts.slice(3, -1).length).toBe(2);
  expect(recordedTexts.slice(3, -1).join(" ")).toBe(wrappedCaption);
  expect(scrimHeights).toHaveLength(3);
  expect(scrimHeights[1]).toBeCloseTo(100.8, 1);
  // Single line mode stays one line and respects evaluated cqw font sizing (< 3.6cqw = 34.56px at w=960).
  expect(recordedTexts[recordedTexts.length - 1]).toBe(longCaption);
  expect(scrimHeights[0]).toBeGreaterThan(scrimHeights[2] * 2);
  const singleFontPx = parseFloat(recordedFonts[recordedFonts.length - 1].split(" ")[1]);
  expect(singleFontPx).toBeLessThan(960 * 0.036);
  expect(recordedStrokes.every((s) => s === FILM_PALETTE.artwork)).toBe(true);
  expect(FILM_PALETTE.artwork).toBe("#d5d6d5");
  expect(FILM_PALETTE.text).toBe("#f8fafc");
  expect(endpointArcs).toBe(26);
  expect(recordedFonts.every((f) => f.includes(FILM_FONT_FAMILY))).toBe(true);
});

it("applies horizontal and vertical crop insets only when an explicit crop differs from the container", () => {
  const untouched = evaluate(emptyEffects(), 0, 30);
  expect(untouched.crop).toBeUndefined();
  expect(cropInsetsPct(untouched.crop, 2560 / 1080)).toEqual({ x: 0, y: 0 });
  expect(cropInsetsPct(untouched.crop, 1440 / 1080)).toEqual({ x: 0, y: 0 });
  expect(cropInsetsPct(untouched.crop, 1080 / 1920)).toEqual({ x: 0, y: 0 });

  // Wider containers than the explicit crop clip horizontally.
  expect(cropInsetPct("16:9", 2560 / 1080)).toBeCloseTo(12.5, 4);
  expect(cropInsetsPct("16:9", 2560 / 1080).y).toBe(0);
  expect(cropInsetsPct("16:9", 16 / 9)).toEqual({ x: 0, y: 0 });

  const upright = evaluate({ ...emptyEffects(), crop: "9:16" }, 0, 30);
  expect(upright.crop).toBe("9:16");
  expect(upright.style.clipPath).toBeUndefined();
  expect(cropInsetsPct("9:16", 9 / 16)).toEqual({ x: 0, y: 0 });
  expect(cropInsetsPct("1:1", 1)).toEqual({ x: 0, y: 0 });
  expect(cropInsetPct("9:16", 16 / 9)).toBeCloseTo(34.18, 2);
  expect(cropInsetPct("1:1", 16 / 9)).toBeCloseTo(21.875, 2);
  expect(cropInsetsPct("9:16", 16 / 9, true)).toEqual({ x: 0, y: 0 });

  // Narrower/taller containers (4:3 and portrait 9:16) clip vertically when Wide or Square is chosen.
  const fourByThreeToWide = cropInsetsPct("16:9", 1440 / 1080);
  expect(fourByThreeToWide.x).toBe(0);
  expect(fourByThreeToWide.y).toBeCloseTo(12.5, 4);

  const portraitToWide = cropInsetsPct("16:9", 1080 / 1920);
  expect(portraitToWide.x).toBe(0);
  expect(portraitToWide.y).toBeCloseTo(34.18, 2);

  const portraitToSquare = cropInsetsPct("1:1", 1080 / 1920);
  expect(portraitToSquare.x).toBe(0);
  expect(portraitToSquare.y).toBeCloseTo(21.875, 4);

  expect(cropInsetsPct("9:16", 1080 / 1920)).toEqual({ x: 0, y: 0 });
});

it("emits per-span backend crop timing instead of snapping only the midpoint", () => {
  const makeWorkspace = (layers: ReturnType<typeof initialCut>["layers"]) => {
    const base = createWorkspace(
      {
        ...sampleProject(),
        media: { id: "a".repeat(32), name: "source.mp4", frames: 300, width: 1440, height: 1080 },
        preset: "Source",
      },
      false,
    );
    return {
      ...base,
      range: { start: 0, end: 300 },
      cut: {
        ...base.cut,
        sequence: { ...base.cut.sequence, clips: [{ start: 0, end: 300 }] },
        layers,
      },
    };
  };

  // Untouched Source emits empty crop and no cropSpans.
  const untouched = buildBackendRequest(makeWorkspace([]), "job-untouched").req;
  expect(untouched.crop).toBe("");
  expect(untouched.cropSpans).toBeUndefined();

  // Wide only on [0, 90) emits distinct per-span framing rather than looking like untouched Source.
  const earlyWideFx = { ...emptyEffects(), crop: "16:9", groups: ["Picture" as const] };
  const earlyWide = buildBackendRequest(
    makeWorkspace([{ id: -1, start: 0, end: 90, effects: earlyWideFx, body: "", status: "Done", revision: 1 }]),
    "job-early-wide",
  ).req;
  expect(earlyWide.crop).toBe("");
  expect(earlyWide.cropSpans).toEqual([
    { start: 0, end: 90, crop: "16:9" },
    { start: 90, end: 300, crop: "" },
  ]);

  // Wide spanning midpoint [100, 200) scopes only to [100, 200) instead of applying globally.
  const midWide = buildBackendRequest(
    makeWorkspace([{ id: -2, start: 100, end: 200, effects: earlyWideFx, body: "", status: "Done", revision: 1 }]),
    "job-mid-wide",
  ).req;
  expect(midWide.crop).toBe("");
  expect(midWide.cropSpans).toEqual([
    { start: 0, end: 100, crop: "" },
    { start: 100, end: 200, crop: "16:9" },
    { start: 200, end: 300, crop: "" },
  ]);

  // Full-span Wide [0, 300) collapses cleanly to uniform crop "16:9".
  const fullWide = buildBackendRequest(
    makeWorkspace([{ id: -3, start: 0, end: 300, effects: earlyWideFx, body: "", status: "Done", revision: 1 }]),
    "job-full-wide",
  ).req;
  expect(fullWide.crop).toBe("16:9");
  expect(fullWide.cropSpans).toBeUndefined();
});
