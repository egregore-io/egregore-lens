import type { Effects } from "./effects";
export const FPS = 30;
export const FRAMES = FPS * 44;

export type Span = { start: number; end: number };
export type Note = Span & {
  id: number;
  body: string;
  status: "Open" | "Editing" | "Ready" | "Done";
  title?: string;
  summary?: string;
  refusal?: string;
  agentName?: string;
  fork?: boolean;
  cue?: number;
  effects?: Effects;
  clock?: Span & { sequence: import("./sequence").Sequence };
  replies?: string[];
  delivery?: {
    requestId: string;
    session: string;
    state: "sending" | "delivered" | "unknown";
    messageId?: string;
    agentName?: string;
    agentId?: string;
    skill?: string;
  };
  anchor?: { media: string; fps: number; start: number; end: number; revision: number };
  base?: number;
  revision: number;
};

export const sample: Note[] = [
  { id: 1, start: 90, end: 210, body: "Hold the opening title.", status: "Done", title: "Context trees", agentName: "Editor", revision: 1 },
  { id: 2, start: 360, end: 480, body: "Lower music during narration.", status: "Editing", agentName: "Mixer", revision: 1 },
  { id: 3, start: 930, end: 1140, body: "Sync the fork to “branch”.", status: "Ready", fork: true, cue: 990, agentName: "Lead", base: 1, revision: 2 },
];

export function timecode(f: number) {
  const pair = (n: number) => String(n).padStart(2, "0");
  return [Math.floor(f / (FPS * 60)), Math.floor(f / FPS) % 60, f % FPS].map(pair).join(":");
}

export function shortClock(f: number) {
  const totalSec = Math.max(0, Math.floor(f / FPS));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function contains({ start, end }: Span, frame: number) {
  return frame >= start && frame < end;
}

// Commit order, not creation order, determines which overlapping title is visible.
export function picture(frame: number, accepted: Note[], proposal?: Note, source = frame, isSample = true) {
  let title = !isSample ? "" : source < 210 ? "Context" : source < 510 ? "Memory" : source < 930 ? "Capabilities" :
    source < 1140 ? "Branch · Rewind · Replay" : "Replay the path";
  let fork = false;
  for (const edit of proposal ? [...accepted, proposal] : accepted) {
    if (!contains(edit, frame)) continue;
    title = edit.title ?? title;
    if (edit.fork && frame >= (edit.cue ?? edit.start)) fork = true;
  }
  return { title, fork };
}
