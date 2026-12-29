import { type Span, type Note, contains, sample } from "./cut";
import { emptyEffects, evaluate } from "./effects";
import { type Sequence, initialSequence, mapSpan, sourceFrame, indexOfSource } from "./sequence";

export type Cut = {
  sequence: Sequence;
  notes: Note[];
  accepted: number[];
  layers: Note[];
};

export function initialCut(example: boolean): Cut {
  const layers: Note[] = [];
  if (example) {
    const effects = emptyEffects();
    effects.keys.scale = [{frame:0,value:100},{frame:105,value:105},{frame:209,value:100}];
    effects.caption = "Branch, rewind and replay.";
    effects.captionStart = 60;
    effects.captionEnd = 150;
    effects.groups = ["Picture"];
    layers.push({id:-1, start:930, end:1140, effects, body:"", status:"Done", revision:1});
  }
  return { layers, sequence: initialSequence(), notes: example ? sample : [], accepted: example ? [1] : [] };
}

export function replaceNote(cut: Cut, note: Note): Cut {
  const notes = cut.notes.some(n => n.id === note.id)
    ? cut.notes.map(n => n.id === note.id ? note : n) : [note, ...cut.notes];
  return { ...cut, notes };
}

export function acceptEdit(cut: Cut, id: number, revision: number): Cut {
  const n = cut.notes.find(note => note.id === id);
  if (n?.status !== "Ready" || n.base !== revision) return cut;
  return { ...replaceNote(cut, { ...n, status: "Done" }), accepted: [...cut.accepted, id] };
}

// Preserve the original effect clock across cuts. Removed material must not
// stretch a fade or move a keyframe onto an unrelated source frame.
export function recut(cut: Cut, sequence: Sequence): Cut {
  const notes: Note[] = [];
  const layers: Note[] = [];
  for (const note of [...cut.notes,...cut.layers]) {
    const next = mapSpan(cut.sequence, sequence, note);
    if (!next) continue;
    const cue = note.cue == null ? undefined :
      indexOfSource(sequence, sourceFrame(cut.sequence, note.cue));
    (cut.layers.includes(note) ? layers : notes).push({ ...note, ...next, cue: cue === -1 ? undefined : cue,
      fork: note.fork && cue !== -1,
      clock: note.effects ? note.clock ?? { sequence: cut.sequence, start: note.start, end: note.end } : undefined });
  }
  return { sequence, notes, layers, accepted: cut.accepted.filter(id => notes.some(n => n.id === id)) };
}

export function atFrame(edits: Note[], frame: number, sequence: Sequence) {
  const output = evaluate(emptyEffects(), 0, 1);
  for (const edit of edits) {
    if (!edit.effects || !contains(edit, frame)) continue;
    const clock = edit.clock;
    const f = clock ? indexOfSource(clock.sequence, sourceFrame(sequence, frame)) : frame;
    const { start, end } = clock ?? edit;
    const layer = evaluate(edit.effects, f - start, end - start);
    for (const group of edit.effects.groups) {
      if (group === "Sound") {
        output.volume = layer.volume;
        output.mix = layer.mix;
      }
      if (group === "Picture") {
        output.style = layer.style;
        if (layer.crop !== undefined) output.crop = layer.crop;
        output.framing = layer.framing;
        output.dissolve = layer.dissolve;
        output.speed = layer.speed;
      }
      if (group === "Captions" && layer.caption) {
        output.caption = layer.caption;
        output.captionStyle = layer.captionStyle;
      }
    }
  }
  return output;
}

export function cues(edits: Note[], sequence: Sequence) {
  const captions: Array<Span & { text: string }> = [];
  const beats: number[] = [];
  for (const n of edits) {
    if (!n.effects) continue;
    const { caption, captionStart, captionEnd } = n.effects;
    const { start, end } = n.clock ?? n;
    const from = n.clock?.sequence ?? sequence;
    const span = mapSpan(from, sequence, {
      start: start + captionStart, end: captionEnd == null ? end : start + captionEnd,
    });
    if (span && caption && n.effects.groups.includes("Captions")) captions.push({ ...span, text: caption });
    for (const beat of n.effects.beats) {
      const f = indexOfSource(sequence, sourceFrame(from, start + beat));
      if (f >= 0) beats.push(f);
    }
  }
  return { captions, beats };
}

// Direct edits and approved proposals must preview and export in the same order.
export function committed(cut:Cut) {
  const byId=new Map(cut.notes.map(n=>[n.id,n]));
  return [...cut.layers,...cut.accepted.map(id=>byId.get(id)!).filter(Boolean)]
    .sort((a,b)=>(a.base??a.revision)-(b.base??b.revision));
}
