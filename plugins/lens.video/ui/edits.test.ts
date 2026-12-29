// @vitest-environment jsdom
import {exportOptions} from "./exportOptions";
import {sidecar} from "./subtitles";
import {sampleProject} from "./Project";
import { expect, it, vi } from "vitest";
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

it("supports ten layers of each kind in layer stack, ordering within kind, legacy stems, and backend export request", async () => {
  const {
    addLayer,
    dropClipOntoPictureLayer,
    reorderLayer,
    resolveLayerStack,
    setSoundLayerMedia,
    splitLayerGroups,
    toggleLayerHidden,
    toggleLayerMuted,
    upsertTextLayerClip,
  } = await import("./layers");

  // Backward compatibility: legacy project with stems and no layers resolves cleanly.
  const legacyStack = resolveLayerStack({
    stems: {
      Voice: { id: "v".repeat(32), name: "narration.wav", muted: false, level: 85 },
      Music: { id: "m".repeat(32), name: "score.mp3", muted: true, level: 40 },
    },
  });
  expect(splitLayerGroups(legacyStack).soundLayers.map((l) => [l.name, l.media?.name, l.muted, l.level])).toEqual([
    ["Voice", "narration.wav", false, 85],
    ["Music", "score.mp3", true, 40],
    ["Effects", undefined, false, 100],
  ]);

  let stack = resolveLayerStack({});
  // Add up to 10 picture layers (1 base + 9 upper), 10 text layers (1 base + 9 extra), 10 sound layers (3 default + 7 extra).
  for (let i = 0; i < 9; i++) {
    const added = addLayer(stack, "picture", `Overlay ${i + 1}`);
    stack = dropClipOntoPictureLayer(added.stack, {
      targetLayerId: added.layer.id,
      name: `Shot ${i + 1}`,
      start: 0,
      end: 120,
      sourceStart: i * 10,
      mediaId: "b".repeat(32),
    }).stack;
  }
  for (let i = 0; i < 9; i++) {
    const added = addLayer(stack, "text", `Title ${i + 2}`);
    stack = upsertTextLayerClip(added.stack, {
      layerId: added.layer.id,
      text: `Line ${i + 2}`,
      start: 0,
      end: 120,
    });
  }
  for (let i = 0; i < 7; i++) {
    const added = addLayer(stack, "sound", `SFX ${i + 1}`);
    stack = setSoundLayerMedia(added.stack, added.layer.id, { id: "c".repeat(32), name: `sfx-${i + 1}.wav` });
  }
  // Attach media to default 3 sound layers too so all 10 sound layers are active.
  for (const l of splitLayerGroups(stack).soundLayers) {
    if (!l.media) {
      stack = setSoundLayerMedia(stack, l.id, { id: "c".repeat(32), name: `${l.name}.wav` });
    }
  }

  const groups = splitLayerGroups(stack);
  expect(groups.upperPictures).toHaveLength(9);
  expect(groups.textLayers).toHaveLength(10);
  expect(groups.soundLayers).toHaveLength(10);

  // Reordering works within a kind and is ignored across kinds or against base Picture.
  const firstUpper = groups.upperPictures[0]!.id;
  const secondUpper = groups.upperPictures[1]!.id;
  const reordered = reorderLayer(stack, firstUpper, secondUpper);
  expect(splitLayerGroups(reordered).upperPictures[0]!.id).toBe(secondUpper);
  expect(reorderLayer(stack, firstUpper, groups.textLayers[0]!.id)).toBe(stack);
  expect(reorderLayer(stack, firstUpper, groups.basePicture.id)).toBe(stack);

  // Hiding one upper picture layer, one text layer, and muting one sound layer omits them from export request.
  let filtered = toggleLayerHidden(stack, firstUpper);
  filtered = toggleLayerHidden(filtered, groups.textLayers[1]!.id);
  filtered = toggleLayerMuted(filtered, groups.soundLayers[0]!.id);

  const ws = createWorkspace(
    {
      ...sampleProject(),
      media: { id: "a".repeat(32), name: "source.mp4", frames: 180, width: 1280, height: 720 },
      layers: filtered,
    },
    false,
  );
  ws.range = { start: 0, end: 120 };
  ws.cut.sequence = { clips: [{ start: 0, end: 180 }], markers: [] };

  const req = buildBackendRequest(ws, "job-ten-layers").req;
  expect(req.pictureOverlays).toHaveLength(8);
  expect(req.textOverlays).toHaveLength(8);
  expect(req.soundLayers).toHaveLength(9);
});

it("places sequential and partially overlapping titles at exact preview bottomPct instead of stacking by export index", async () => {
  const { activeTextClipsAt, addLayer, resolveLayerStack, upsertTextLayerClip } = await import("./layers");
  const { atFrame, committed } = await import("./composition");

  let stack = resolveLayerStack({});
  const secondTitle = addLayer(stack, "text", "Title 2");
  stack = secondTitle.stack;
  const thirdTitle = addLayer(stack, "text", "Title 3");
  stack = thirdTitle.stack;

  const baseTextId = stack.layers.find((l) => l.kind === "text")!.id;
  // Sequential titles on separate layers: Title 1 [0, 30), Title 2 [30, 60), plus Title 3 [45, 90) overlapping only [45, 60).
  stack = upsertTextLayerClip(stack, { layerId: baseTextId, text: "First", start: 0, end: 30 });
  stack = upsertTextLayerClip(stack, { layerId: secondTitle.layer.id, text: "Second", start: 30, end: 60 });
  stack = upsertTextLayerClip(stack, { layerId: thirdTitle.layer.id, text: "Third", start: 45, end: 90 });

  const ws = createWorkspace(
    {
      ...sampleProject(),
      media: { id: "a".repeat(32), name: "source.mp4", frames: 90, width: 1280, height: 720 },
      layers: stack,
    },
    false,
  );
  ws.range = { start: 0, end: 90 };
  ws.cut.sequence = { clips: [{ start: 0, end: 90 }], markers: [] };
  // Base caption active ONLY during [0, 30).
  ws.cut.layers = [
    {
      id: -10,
      start: 0,
      end: 30,
      body: "",
      status: "Done",
      revision: 1,
      effects: { ...emptyEffects(), caption: "Opening line", groups: ["Captions"] },
    },
  ];

  const req = buildBackendRequest(ws, "job-seq-titles").req;
  const overlays = req.textOverlays ?? [];
  const edits = committed(ws.cut);

  // Verify frame-for-frame agreement with preview activeTextClipsAt across all 4 regimes.
  for (const frame of [10, 35, 50, 75]) {
    const hasBaseCaption = Boolean(atFrame(edits, frame, ws.cut.sequence).caption);
    const preview = activeTextClipsAt(stack, frame, hasBaseCaption).map((x) => ({
      text: x.text,
      bottomPct: x.bottomPct,
      style: x.style,
    }));
    const exported = overlays
      .filter((ov) => frame >= ov.start && frame < ov.end)
      .map((ov) => ({
        text: ov.text,
        bottomPct: ov.bottomPct,
        style: ov.style,
      }));
    expect(exported).toEqual(preview);
  }

  // Sequential Title 2 [30, 60) sits at bottomPct=6 (never stacked on top of ended Title 1 or ended base caption).
  expect(overlays.find((o) => o.text === "Second")).toMatchObject({ start: 30, end: 60, bottomPct: 6 });
  // Title 3 sits at 14 while overlapping Title 2 [45, 60) and drops to 6 once Title 2 ends [60, 90).
  expect(overlays.filter((o) => o.text === "Third")).toEqual([
    expect.objectContaining({ start: 45, end: 60, bottomPct: 14 }),
    expect.objectContaining({ start: 60, end: 90, bottomPct: 6 }),
  ]);
});

it("browser renderCut draws distinct overlay media decoders seeked to sourceStart + frame offset", async () => {
  const { addLayer, dropClipOntoPictureLayer, resolveLayerStack } = await import("./layers");
  const { renderCut } = await import("./render");
  const { exportOptions } = await import("./exportOptions");

  let stack = resolveLayerStack({});
  const firstOverlay = addLayer(stack, "picture", "B-Roll 1");
  stack = dropClipOntoPictureLayer(firstOverlay.stack, {
    targetLayerId: firstOverlay.layer.id,
    name: "Clip One",
    start: 0,
    end: 90,
    sourceStart: 45,
    mediaId: "1".repeat(32),
  }).stack;
  const secondOverlay = addLayer(stack, "picture", "B-Roll 2");
  stack = dropClipOntoPictureLayer(secondOverlay.stack, {
    targetLayerId: secondOverlay.layer.id,
    name: "Clip Two",
    start: 0,
    end: 90,
    sourceStart: 90,
    mediaId: "2".repeat(32),
  }).stack;

  const drawnCalls: Array<{ src: string; currentTime: number }> = [];
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];

  const origCreateElement = document.createElement.bind(document);
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  const origAudioContext = globalThis.AudioContext;
  const origMediaRecorder = globalThis.MediaRecorder;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  let urlCounter = 0;
  URL.createObjectURL = (blob: Blob) => {
    const url = `blob:overlay-${++urlCounter}-${blob.type}`;
    createdUrls.push(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
  };

  class FakeAudioContext {
    currentTime = 0;
    createMediaStreamDestination() {
      return { stream: { getAudioTracks: () => [], getTracks: () => [] } };
    }
    createGain() {
      return { gain: { value: 1, setTargetAtTime: () => {} }, connect: (dest: unknown) => dest };
    }
    createMediaElementSource() {
      return { connect: (dest: unknown) => dest };
    }
    createBiquadFilter() {
      return {
        type: "peaking",
        frequency: { value: 0 },
        gain: { value: 0, setTargetAtTime: () => {} },
        Q: { value: 1 },
        connect: (dest: unknown) => dest,
      };
    }
    createAnalyser() {
      return {
        fftSize: 1024,
        getFloatTimeDomainData: () => {},
        connect: (dest: unknown) => dest,
      };
    }
    createDynamicsCompressor() {
      return { threshold: { value: 0 }, ratio: { value: 1 }, connect: (dest: unknown) => dest };
    }
    resume() {
      return Promise.resolve();
    }
    close() {
      return Promise.resolve();
    }
  }

  class FakeMediaRecorder {
    state = "inactive";
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    start() {
      this.state = "recording";
    }
    pause() {
      this.state = "paused";
    }
    resume() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["ok"], { type: "video/webm" }) });
      this.onstop?.();
    }
  }

  let rafTickCount = 0;
  const createElementSpy = vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
    if (tag === "video") {
      let srcVal = "";
      let currentTimeVal = 0;
      const fakeVideo: Record<string, unknown> = {
        playsInline: false,
        muted: false,
        preload: "",
        paused: true,
        ended: false,
        playbackRate: 1,
        videoWidth: 320,
        videoHeight: 180,
        onloadeddata: null as (() => void) | null,
        onseeked: null as (() => void) | null,
        onerror: null as (() => void) | null,
        play() {
          fakeVideo.paused = false;
          return Promise.resolve();
        },
        pause() {
          fakeVideo.paused = true;
        },
        removeAttribute(name: string) {
          if (name === "src") srcVal = "";
        },
        load() {},
      };
      Object.defineProperty(fakeVideo, "src", {
        get: () => srcVal,
        set: (v: string) => {
          srcVal = v;
          queueMicrotask(() => (fakeVideo.onloadeddata as (() => void) | null)?.());
        },
      });
      Object.defineProperty(fakeVideo, "currentTime", {
        get: () => currentTimeVal,
        set: (v: number) => {
          currentTimeVal = v;
          queueMicrotask(() => (fakeVideo.onseeked as (() => void) | null)?.());
        },
      });
      return fakeVideo as unknown as HTMLElement;
    }
    if (tag === "canvas") {
      const fakeCtx = {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        globalAlpha: 1,
        filter: "",
        font: "",
        textAlign: "center",
        textBaseline: "middle",
        shadowColor: "",
        shadowBlur: 0,
        save: () => {},
        restore: () => {},
        translate: () => {},
        scale: () => {},
        beginPath: () => {},
        rect: () => {},
        clip: () => {},
        fillRect: () => {},
        strokeRect: () => {},
        fillText: () => {},
        measureText: (t: string) => ({ width: t.length * 8 }),
        drawImage: (img: { src?: string; currentTime?: number }) => {
          if (img && typeof img.src === "string") {
            drawnCalls.push({ src: img.src, currentTime: Number(img.currentTime ?? 0) });
          }
        },
      };
      return {
        width: 320,
        height: 180,
        getContext: () => fakeCtx,
        captureStream: () => ({ addTrack: () => {}, getTracks: () => [] }),
      } as unknown as HTMLElement;
    }
    return origCreateElement(tag);
  }) as typeof document.createElement);

  (globalThis as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
  (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = FakeMediaRecorder;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafTickCount += 1;
    if (rafTickCount <= 1) {
      queueMicrotask(() => {
        // Advance main video past end of selection on the second tick so export completes.
        cb(16);
      });
    }
    return rafTickCount;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = () => {};

  try {
    const ws = createWorkspace(
      {
        ...sampleProject(),
        exportSource: "selection",
        media: { id: "a".repeat(32), name: "base.mp4", frames: 90, width: 320, height: 180 },
        layers: stack,
      },
      false,
    );
    ws.range = { start: 30, end: 60 };
    ws.cut.sequence = { clips: [{ start: 0, end: 90 }], markers: [] };
    const opts = exportOptions(ws.project, ws.range, ws.cut);

    const store = {
      getMedia: async (id: string) => new Blob([id], { type: `video/mp4;id=${id.slice(0, 4)}` }),
    } as unknown as import("./storage").VideoStorage;

    // Make the base video end right after drawing frame 30.
    const origPlay = Object.getOwnPropertyDescriptor(Object.prototype, "play");
    void origPlay;
    let firstFrameDrawn = false;
    const origRafImpl = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      if (!firstFrameDrawn) {
        firstFrameDrawn = true;
        // Mark base video ended on next callback so MediaRecorder finishes after drawing frame 30.
        queueMicrotask(() => {
          const baseCall = drawnCalls.find((c) => c.src === "blob:base-video");
          expect(baseCall).toBeDefined();
          cb(32);
        });
      }
      return 1;
    }) as typeof requestAnimationFrame;
    void origRafImpl;

    // Override createElement one layer deeper to mark base video ended after first draw.
    let baseVideoRef: Record<string, unknown> | undefined;
    const baseImpl = createElementSpy.getMockImplementation()!;
    createElementSpy.mockImplementation(((tag: string) => {
      const el = baseImpl(tag) as unknown as Record<string, unknown>;
      if (tag === "canvas") {
        const ctx = (el.getContext as () => Record<string, (...args: unknown[]) => unknown>)();
        const prevDraw = ctx.drawImage;
        ctx.drawImage = (...args: unknown[]) => {
          prevDraw(...args);
          const img = args[0] as { src?: string };
          if (img?.src === "blob:base-video" && baseVideoRef) {
            baseVideoRef.ended = true;
          }
        };
      }
      if (tag === "video" && !baseVideoRef) {
        baseVideoRef = el;
      }
      return el as unknown as HTMLElement;
    }) as typeof document.createElement);

    const blob = await renderCut("blob:base-video", ws.cut, new AbortController().signal, () => {}, false, opts, {
      store,
      layers: stack,
    });
    expect(blob.size).toBeGreaterThan(0);

    // Base video drawn at t=1.0s (frame 30); each overlay drawn from its OWN distinct mediaId decoder
    // at (sourceStart + (30 - 0)) / 30 = 2.5s and 4.0s (matching PictureStage preview).
    const overlayDraws = drawnCalls.filter((c) => c.src !== "blob:base-video");
    expect(overlayDraws).toHaveLength(2);
    expect(overlayDraws[0]!.src).toContain("id=1111");
    expect(overlayDraws[0]!.currentTime).toBeCloseTo(2.5, 2);
    expect(overlayDraws[1]!.src).toContain("id=2222");
    expect(overlayDraws[1]!.currentTime).toBeCloseTo(4.0, 2);
    expect(revokedUrls).toEqual(createdUrls);
  } finally {
    createElementSpy.mockRestore();
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    (globalThis as unknown as { AudioContext: unknown }).AudioContext = origAudioContext;
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = origMediaRecorder;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  }
});

it("cuts sound clips independently without overlap, fades linearly, and exports matching soundClips", async () => {
  const {
    defaultLayerStack,
    moveSoundClip,
    placeSoundClip,
    removeSoundClip,
    setSoundClipFades,
    setSoundClipVolume,
    soundClipEnvelope,
    soundClipsOnLayer,
    splitSoundClipAt,
    trimSoundClipEnd,
    trimSoundClipStart,
    LEGACY_SOUND_IDS,
  } = await import("./layers");
  const { stemMixer } = await import("./Stems");

  let stack = defaultLayerStack();
  const voiceId = LEGACY_SOUND_IDS.Voice;

  // Place first clip [30..150) (1s..5s) on Voice layer.
  const first = placeSoundClip(stack, {
    layerId: voiceId,
    mediaId: "a".repeat(32),
    name: "First words",
    atFrame: 30,
    durationFrames: 120,
    sourceDuration: 300,
    fadeIn: 0.5,
    fadeOut: 0.5,
    timelineTotal: 600,
  });
  expect(first).not.toBeNull();
  stack = first!.stack;
  expect(first!.clip.start).toBe(30);
  expect(first!.clip.end).toBe(150);

  // Placing a second clip at an overlapping frame (60) slides it after the first clip (150), never overlapping.
  const second = placeSoundClip(stack, {
    layerId: voiceId,
    mediaId: "b".repeat(32),
    name: "Second phrase",
    atFrame: 60,
    durationFrames: 90,
    sourceDuration: 180,
    timelineTotal: 600,
  });
  expect(second).not.toBeNull();
  stack = second!.stack;
  expect(second!.clip.start).toBe(150);
  expect(second!.clip.end).toBe(240);

  // Move second clip forward to 210, then attempt to move it back over first clip (100) -> clamps at 150.
  stack = moveSoundClip(stack, second!.clip.id, 210, 600);
  expect(soundClipsOnLayer(stack, voiceId)[1]!.start).toBe(210);
  stack = moveSoundClip(stack, second!.clip.id, 100, 600);
  expect(soundClipsOnLayer(stack, voiceId)[1]!.start).toBe(150);

  // Shorten first clip from both ends: start 30->45 advances sourceStart by 15; end 150->135 leaves 90 frames.
  stack = trimSoundClipStart(stack, first!.clip.id, 45);
  stack = trimSoundClipEnd(stack, first!.clip.id, 135, 600);
  const trimmedFirst = soundClipsOnLayer(stack, voiceId)[0]!;
  expect(trimmedFirst.start).toBe(45);
  expect(trimmedFirst.end).toBe(135);
  expect(trimmedFirst.sourceStart).toBe(15);

  // Set fades and verify linear envelope matches [0..1] ramps.
  stack = setSoundClipFades(stack, trimmedFirst.id, { fadeIn: 1.0, fadeOut: 0.5 });
  const faded = soundClipsOnLayer(stack, voiceId)[0]!;
  expect(soundClipEnvelope(faded, 45 / 30)).toBeCloseTo(0, 3);
  expect(soundClipEnvelope(faded, 60 / 30)).toBeCloseTo(0.5, 2);
  expect(soundClipEnvelope(faded, 90 / 30)).toBeCloseTo(1.0, 3);
  expect(soundClipEnvelope(faded, 127.5 / 30)).toBeCloseTo(0.5, 2);
  expect(soundClipEnvelope(faded, 135 / 30)).toBe(0);

  // Split first clip at frame 90 -> two contiguous clips with continuous sourceStart (15 and 60).
  const split = splitSoundClipAt(stack, faded.id, 90);
  expect(split).not.toBeNull();
  stack = split!.stack;
  expect(split!.leftClip.start).toBe(45);
  expect(split!.leftClip.end).toBe(90);
  expect(split!.leftClip.sourceStart).toBe(15);
  expect(split!.leftClip.fadeOut).toBe(0);
  expect(split!.rightClip.start).toBe(90);
  expect(split!.rightClip.end).toBe(135);
  expect(split!.rightClip.sourceStart).toBe(60);
  expect(split!.rightClip.fadeIn).toBe(0);

  // Remove split right clip and set volume on left clip.
  stack = removeSoundClip(stack, split!.rightClip.id);
  stack = setSoundClipVolume(stack, split!.leftClip.id, 80);
  expect(soundClipsOnLayer(stack, voiceId)).toHaveLength(2);

  // Export request emits discrete soundClips (and does not duplicate Voice in legacy stems/soundLayers).
  const ws = createWorkspace({ ...sampleProject(), layers: stack }, false);
  ws.project.exportSource = "full";
  const { req } = buildBackendRequest(ws, "job_sound_clips");
  expect(req.soundClips).toHaveLength(2);
  expect(req.soundClips![0]).toMatchObject({
    layerId: voiceId,
    start: 45,
    end: 90,
    sourceStart: 15,
    level: 80,
  });
  expect(req.soundLayers).toBeUndefined();
  expect(req.stems).toBeUndefined();

  // Verify stemMixer schedules playback independently on timeline time (not source video time) and applies fade envelope.
  const startedOffsets: number[] = [];
  const gainTargets: number[] = [];
  const fakeCtx = {
    currentTime: 0,
    createBufferSource: () => ({
      buffer: null as unknown,
      playbackRate: { value: 1 },
      connect: (dest: unknown) => dest,
      start: (_when: number, offset: number) => startedOffsets.push(offset),
      stop: () => {},
      disconnect: () => {},
    }),
    createGain: () => ({
      gain: { setTargetAtTime: (val: number) => gainTargets.push(val) },
      connect: (dest: unknown) => dest,
      disconnect: () => {},
    }),
  } as unknown as AudioContext;
  const fakeBuf = { duration: 10, sampleRate: 44100, getChannelData: () => new Float32Array(44100) } as unknown as AudioBuffer;
  const mixer = stemMixer(fakeCtx, {} as AudioNode);
  // Timeline at frame 60 (2.0s) while picture sourceAt is 0.0s -> must still play clip at sourceStart(15/30) + (2.0 - 1.5) = 1.0s!
  mixer.tick(
    undefined,
    { ["a".repeat(32)]: fakeBuf },
    0.0,
    1.0,
    { track: "Mix", gain: 1, duck: false, reduceNoise: false },
    stack.layers.filter((l) => l.kind === "sound"),
    stack.soundClips,
    60 / 30,
  );
  expect(startedOffsets).toHaveLength(1);
  expect(startedOffsets[0]).toBeCloseTo(1.0, 2);
  // Envelope at frame 60 is 0.5, clip volume is 0.8 -> effective gain 0.4.
  expect(gainTargets[gainTargets.length - 1]).toBeCloseTo(0.4, 2);
});

it("applies per-layer mixer channels (dB, pan, EQ, comp, presets, solo, master dial) in preview and export", async () => {
  const {
    defaultLayerStack,
    placeSoundClip,
    setMasterDb,
    toggleLayerSolo,
    updateSoundChannel,
    LEGACY_SOUND_IDS,
  } = await import("./layers");
  const {
    applyChannelPreset,
    applyStereoPan,
    dbFromFaderPosition,
    faderPositionFromDb,
    isSoundLayerAudible,
    panStereoMatrix,
  } = await import("./mixer");
  const { stemMixer } = await import("./Stems");

  // Perceptual fader round-trip & W3C StereoPannerNode asymmetric stereo crossfeed law.
  for (const db of [-40, -12, -6, 0, 6, 12]) {
    expect(dbFromFaderPosition(faderPositionFromDb(db))).toBeCloseTo(db, 1);
  }
  expect(panStereoMatrix(0)).toEqual({ ll: 1, lr: 0, rl: 0, rr: 1 });
  expect(applyStereoPan(0, 1, -100)).toEqual({ left: 1, right: 0 });
  expect(applyStereoPan(1, 0, 100)).toEqual({ left: 0, right: 1 });
  const halfLeft = applyStereoPan(0, 1, -50);
  expect(halfLeft.left).toBeCloseTo(Math.SQRT1_2, 4);
  expect(halfLeft.right).toBeCloseTo(Math.SQRT1_2, 4);

  let stack = defaultLayerStack();
  const voiceId = LEGACY_SOUND_IDS.Voice;
  const musicId = LEGACY_SOUND_IDS.Music;

  stack = placeSoundClip(stack, {
    layerId: voiceId,
    mediaId: "a".repeat(32),
    name: "Voice clip",
    atFrame: 0,
    durationFrames: 90,
    timelineTotal: 300,
  })!.stack;
  stack = placeSoundClip(stack, {
    layerId: musicId,
    mediaId: "b".repeat(32),
    name: "Music bed",
    atFrame: 0,
    durationFrames: 90,
    timelineTotal: 300,
  })!.stack;

  // Apply Clear voice preset + pan -50 + -6 dB fader on Voice, and -3 dB master dial.
  stack = updateSoundChannel(stack, voiceId, (prev) => ({
    ...applyChannelPreset(prev, "Clear voice"),
    db: -6,
    pan: -50,
  }));
  stack = setMasterDb(stack, -3);

  // Solo Voice -> Music becomes inaudible and is excluded from backend export!
  stack = toggleLayerSolo(stack, voiceId);
  const soundLayers = stack.layers.filter((l) => l.kind === "sound");
  expect(isSoundLayerAudible(soundLayers, voiceId)).toBe(true);
  expect(isSoundLayerAudible(soundLayers, musicId)).toBe(false);

  const ws = createWorkspace({ ...sampleProject(), layers: stack }, false);
  ws.project.exportSource = "full";
  const { req } = buildBackendRequest(ws, "job_mixer_channel");
  expect(req.masterDb).toBe(-3);
  expect(req.soundClips).toHaveLength(1);
  expect(req.soundClips![0]!.layerId).toBe(voiceId);
  expect(req.soundClips![0]!.channel).toMatchObject({
    db: -6,
    pan: -50,
    eq: [-8, -2, 4, 3],
    threshold: -22,
    ratio: 3,
    noise: 45,
    deEss: 35,
    enabled: { eq: true, comp: true, noise: true, room: false },
  });

  // Verify stemMixer respects solo (starts ONLY Voice, never Music) and routes through channel DSP nodes.
  const startedMedia: AudioBuffer[] = [];
  const pannedValues: number[] = [];
  const fakeCtx = {
    currentTime: 0,
    sampleRate: 44100,
    createBufferSource: () => {
      const node = {
        buffer: null as unknown as AudioBuffer,
        playbackRate: { value: 1 },
        connect: (dest: unknown) => dest,
        start: () => startedMedia.push(node.buffer),
        stop: () => {},
        disconnect: () => {},
      };
      return node;
    },
    createGain: () => ({
      gain: { value: 1, setTargetAtTime: () => {} },
      connect: (dest: unknown) => dest,
      disconnect: () => {},
    }),
    createBiquadFilter: () => ({
      type: "peaking",
      frequency: { value: 0, setTargetAtTime: () => {} },
      Q: { value: 1 },
      gain: { value: 0, setTargetAtTime: () => {} },
      connect: (dest: unknown) => dest,
      disconnect: () => {},
    }),
    createDynamicsCompressor: () => ({
      threshold: { value: 0, setTargetAtTime: () => {} },
      ratio: { value: 1, setTargetAtTime: () => {} },
      attack: { value: 0.01 },
      release: { value: 0.2 },
      reduction: -3.5,
      connect: (dest: unknown) => dest,
      disconnect: () => {},
    }),
    createStereoPanner: () => ({
      pan: {
        value: 0,
        setTargetAtTime: (v: number) => pannedValues.push(v),
      },
      connect: (dest: unknown) => dest,
      disconnect: () => {},
    }),
  } as unknown as AudioContext;

  const voiceBuf = { duration: 10, sampleRate: 44100, getChannelData: () => new Float32Array(44100) } as unknown as AudioBuffer;
  const musicBuf = { duration: 10, sampleRate: 44100, getChannelData: () => new Float32Array(44100) } as unknown as AudioBuffer;
  const mixer = stemMixer(fakeCtx, {} as AudioNode);
  mixer.tick(
    undefined,
    { ["a".repeat(32)]: voiceBuf, ["b".repeat(32)]: musicBuf },
    1.0,
    1.0,
    { track: "Mix", gain: 1, duck: false, reduceNoise: false },
    soundLayers,
    stack.soundClips,
    1.0,
    stack.masterDb,
  );
  expect(startedMedia).toEqual([voiceBuf]);
  expect(pannedValues[pannedValues.length - 1]).toBeCloseTo(-0.5, 2);
  expect(mixer.readMeters().channels[voiceId]?.reductionDb).toBeCloseTo(3.5, 1);
  expect(mixer.master).toBeDefined();
  mixer.setMasterDb(-6);
});

it("disconnects and resets wet delay and reverb tails immediately on pause, mute, and solo exclusion", async () => {
  const {
    defaultLayerStack,
    placeSoundClip,
    toggleLayerMuted,
    toggleLayerSolo,
    updateSoundChannel,
    LEGACY_SOUND_IDS,
  } = await import("./layers");
  const { stemMixer } = await import("./Stems");

  type TrackedNode = {
    kind: string;
    id: number;
    targets: Set<TrackedNode>;
    disconnected: boolean;
    hasWetTail: boolean;
    gain?: { value: number; setTargetAtTime: (v: number) => void; setValueAtTime: (v: number) => void; cancelScheduledValues: () => void };
    connect: (dest: TrackedNode) => TrackedNode;
    disconnect: () => void;
  };

  let nextId = 1;
  const allNodes: TrackedNode[] = [];
  const makeNode = (kind: string, extra: Record<string, unknown> = {}): TrackedNode => {
    const node: TrackedNode = {
      kind,
      id: nextId++,
      targets: new Set(),
      disconnected: false,
      hasWetTail: false,
      connect(dest: TrackedNode) {
        if (dest && typeof dest === "object") node.targets.add(dest);
        return dest;
      },
      disconnect() {
        node.targets.clear();
        node.disconnected = true;
      },
      ...extra,
    };
    allNodes.push(node);
    return node;
  };

  const outNode = makeNode("destination");
  const fakeCtx = {
    currentTime: 0,
    sampleRate: 44100,
    createBuffer: (ch: number, len: number) => ({
      numberOfChannels: ch,
      length: len,
      getChannelData: () => new Float32Array(len),
    }),
    createBufferSource: () =>
      makeNode("source", {
        buffer: null,
        playbackRate: { value: 1 },
        start: () => {
          // Feeding an impulse charges every currently connected delay/convolver tail.
          for (const n of allNodes) {
            if ((n.kind === "delay" || n.kind === "convolver") && !n.disconnected) {
              n.hasWetTail = true;
            }
          }
        },
        stop: () => {},
      }),
    createGain: () => {
      const gain = {
        value: 1,
        setTargetAtTime(v: number) {
          gain.value = v;
        },
        setValueAtTime(v: number) {
          gain.value = v;
        },
        cancelScheduledValues() {},
      };
      return makeNode("gain", { gain, channelCount: 2, channelCountMode: "max", channelInterpretation: "speakers" });
    },
    createDelay: () => makeNode("delay", { delayTime: { value: 0 } }),
    createConvolver: () => makeNode("convolver", { buffer: null }),
    createStereoPanner: () =>
      makeNode("panner", { pan: { value: 0, setTargetAtTime: () => {} } }),
  } as unknown as AudioContext;

  const canReachOut = (start: TrackedNode): boolean => {
    const seen = new Set<TrackedNode>();
    const queue = [start];
    while (queue.length) {
      const cur = queue.shift()!;
      if (cur === outNode) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (cur.kind === "gain" && (cur.gain?.value ?? 1) === 0) continue;
      for (const next of cur.targets) queue.push(next);
    }
    return false;
  };

  const liveWetTailsReachingOut = () =>
    allNodes.filter((n) => (n.kind === "delay" || n.kind === "convolver") && n.hasWetTail && canReachOut(n));

  const voiceId = LEGACY_SOUND_IDS.Voice;
  const musicId = LEGACY_SOUND_IDS.Music;
  let baseStack = defaultLayerStack();
  baseStack = placeSoundClip(baseStack, {
    layerId: voiceId,
    mediaId: "a".repeat(32),
    name: "Voice impulse",
    atFrame: 0,
    durationFrames: 90,
    timelineTotal: 300,
  })!.stack;
  baseStack = updateSoundChannel(baseStack, voiceId, (prev) => ({
    ...prev,
    reverb: 80,
    delay: 80,
    enabled: { ...prev.enabled, room: true },
  }));

  const impulseBuf = { duration: 10, sampleRate: 44100, getChannelData: () => new Float32Array(44100) } as unknown as AudioBuffer;
  const buffers = { ["a".repeat(32)]: impulseBuf };
  const mixer = stemMixer(fakeCtx, outNode as unknown as AudioNode);
  const tickWith = (st: typeof baseStack) =>
    mixer.tick(
      undefined,
      buffers,
      0.5,
      1.0,
      { track: "Mix", gain: 1, duck: false, reduceNoise: false },
      st.layers.filter((l) => l.kind === "sound"),
      st.soundClips,
      0.5,
      0,
    );

  // 1. Pause after impulse must immediately disconnect delay & reverb tails from master.
  tickWith(baseStack);
  expect(liveWetTailsReachingOut()).toHaveLength(2);
  const firstWetIds = liveWetTailsReachingOut().map((n) => n.id);
  mixer.pause();
  expect(liveWetTailsReachingOut()).toHaveLength(0);

  // 2. Resuming allocates fresh delay/reverb nodes (no stale impulse buffer) and mute cuts them immediately.
  tickWith(baseStack);
  const secondWetIds = liveWetTailsReachingOut().map((n) => n.id);
  expect(secondWetIds).toHaveLength(2);
  expect(secondWetIds).not.toEqual(firstWetIds);
  const mutedStack = toggleLayerMuted(baseStack, voiceId);
  tickWith(mutedStack);
  expect(liveWetTailsReachingOut()).toHaveLength(0);

  // 3. Soloing another layer (Music) excludes Voice and immediately disconnects Voice's wet tails.
  tickWith(baseStack);
  expect(liveWetTailsReachingOut()).toHaveLength(2);
  const soloOtherStack = toggleLayerSolo(baseStack, musicId);
  tickWith(soloOtherStack);
  expect(liveWetTailsReachingOut()).toHaveLength(0);
});

it("preserves intentional silence on export when soloing an empty layer with a legacy Voice stem", async () => {
  const { defaultLayerStack, syncLegacyStems, toggleLayerSolo, LEGACY_SOUND_IDS } = await import("./layers");
  const { isSoundLayerAudible } = await import("./mixer");
  const { stemMixer } = await import("./Stems");

  const legacyVoice = { name: "voice.wav", id: "c".repeat(32), muted: false, level: 100 };
  const initialStack = defaultLayerStack({ Voice: legacyVoice });
  const soloEmptyEffects = toggleLayerSolo(initialStack, LEGACY_SOUND_IDS.Effects);
  const syncedStems = syncLegacyStems(soloEmptyEffects);

  // Preview silences Voice when empty Effects is soloed.
  const soundLayers = soloEmptyEffects.layers.filter((l) => l.kind === "sound");
  expect(isSoundLayerAudible(soundLayers, LEGACY_SOUND_IDS.Voice)).toBe(false);

  const started: AudioBuffer[] = [];
  const fakeCtx = {
    currentTime: 0,
    createBufferSource: () => {
      const node = {
        buffer: null as unknown as AudioBuffer,
        playbackRate: { value: 1 },
        connect: (d: unknown) => d,
        start: () => started.push(node.buffer),
        stop: () => {},
        disconnect: () => {},
      };
      return node;
    },
    createGain: () => ({
      gain: { value: 1, setTargetAtTime: () => {}, setValueAtTime: () => {}, cancelScheduledValues: () => {} },
      connect: (d: unknown) => d,
      disconnect: () => {},
    }),
  } as unknown as AudioContext;
  const voiceBuf = { duration: 5, sampleRate: 44100, getChannelData: () => new Float32Array(44100) } as unknown as AudioBuffer;
  const mixer = stemMixer(fakeCtx, {} as AudioNode);
  mixer.tick(
    syncedStems,
    { [LEGACY_SOUND_IDS.Voice]: voiceBuf, Voice: voiceBuf, ["c".repeat(32)]: voiceBuf },
    0.5,
    1.0,
    { track: "Mix", gain: 1, duck: false, reduceNoise: false },
    soundLayers,
    soloEmptyEffects.soundClips,
    0.5,
    0,
  );
  expect(started).toHaveLength(0);

  // Export must NOT fall back to syncedStems.Voice (which omits solo) — it stays intentionally silent.
  const silentWs = createWorkspace({ ...sampleProject(), stems: syncedStems, layers: soloEmptyEffects }, false);
  silentWs.project.exportSource = "full";
  const { req: silentReq } = buildBackendRequest(silentWs, "job_solo_empty_effects");
  expect(silentReq.soundLayers).toBeUndefined();
  expect(silentReq.soundClips).toBeUndefined();
  expect(silentReq.stems).toBeUndefined();

  // Without solo exclusion, the legacy Voice file exports normally via soundLayers (not duplicate stems).
  const audibleWs = createWorkspace({ ...sampleProject(), stems: { Voice: legacyVoice }, layers: initialStack }, false);
  audibleWs.project.exportSource = "full";
  const { req: audibleReq } = buildBackendRequest(audibleWs, "job_legacy_voice_audible");
  expect(audibleReq.soundLayers).toHaveLength(1);
  expect(audibleReq.soundLayers![0]).toMatchObject({
    id: LEGACY_SOUND_IDS.Voice,
    mediaId: "c".repeat(32),
    role: "Voice",
  });
  expect(audibleReq.stems).toBeUndefined();
});
