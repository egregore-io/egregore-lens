import { openingTiming as timing } from "../openingTiming";

const KEY = "lens.opening.sound";
const VOLUME = .63;
/** The camera's click stands this far into its recording. */
const CLICK = .012;
/** The mark has come to rest in the rail. */
const LANDED = 1.5;

export function openingSoundOn() {
  try { return window.localStorage.getItem(KEY) !== "off"; } catch { return false; }
}
export function setOpeningSound(on: boolean) {
  try { window.localStorage.setItem(KEY, on ? "on" : "off"); } catch { /* Then it stays as it is. */ }
}

type Clip = "notes" | "waiting" | "shutter" | "chord" | "glide" | "ding";

/**
 * The sound of one opening. It follows the picture and never the other way round: it loads beside it,
 * and what is not ready in time is left out. `began` is the picture's first moment, by performance.now().
 */
export function playOpeningSound(began: number) {
  let ctx: AudioContext | null = null;
  let out: GainNode | null = null;
  let buffers: Partial<Record<Clip, AudioBuffer>> = {};
  let waiting: GainNode | null = null;
  let released: number | null = null;
  let held = false;
  let over = false;

  /** `at`: seconds after the first moment. A clip that is late starts where it would be by now. */
  function start(clip: Clip, at: number, loop = false) {
    const buffer = buffers[clip];
    if (!ctx || !out || !buffer) return null;
    const inPicture = (performance.now() - began) / 1000;
    const late = Math.max(0, inPicture - at);
    if (!loop && late >= buffer.duration) return null;
    const source = ctx.createBufferSource();
    const gain = ctx.createGain();
    source.buffer = buffer;
    source.loop = loop;
    source.connect(gain).connect(out);
    const when = ctx.currentTime + Math.max(0, at - inPicture - (ctx.outputLatency || 0));
    if (late > .03 && !loop) {
      gain.gain.setValueAtTime(0, when);
      gain.gain.linearRampToValueAtTime(1, when + .05);
    }
    source.start(when, loop ? 0 : late);
    return gain;
  }
  function wait() {
    if (waiting || released !== null) return;
    waiting = start("waiting", timing.wait, true);
    if (!ctx || !waiting) return;
    waiting.gain.setValueAtTime(0, ctx.currentTime);
    waiting.gain.linearRampToValueAtTime(1, ctx.currentTime + 1.2);
  }
  function snap(hold: number) {
    if (ctx && waiting) waiting.gain.setTargetAtTime(0, ctx.currentTime + timing.shutter - timing.wait, .08);
    start("shutter", hold + timing.shutter - CLICK);
    start("chord", hold + timing.shutter);
    start("glide", hold + timing.transition);
    start("ding", hold + timing.transition + LANDED);
  }
  function close(afterMs: number) {
    const ending = ctx;
    ctx = null;
    if (!ending) return;
    window.setTimeout(() => { try { void ending.close().catch(() => {}); } catch { /* It is gone already. */ } }, afterMs);
  }

  void (async () => {
    const { clips } = await import("./clips");
    if (over || typeof AudioContext !== "function") return;
    const made = ctx = new AudioContext({ latencyHint: "interactive" });
    out = made.createGain();
    out.gain.value = VOLUME;
    out.connect(made.destination);
    const names = Object.keys(clips) as Clip[];
    buffers = Object.fromEntries(await Promise.all(names.map(async name => {
      const bytes = Uint8Array.from(atob(clips[name].slice(clips[name].indexOf(",") + 1)), c => c.charCodeAt(0));
      return [name, await made.decodeAudioData(bytes.buffer)] as const;
    })));
    if (over) return;
    start("notes", 0);
    if (released !== null) snap(released);
    else if (held) wait();
  })().catch(() => close(0));

  /** A device can fail at any moment. Then the opening is silent, and the picture goes on. */
  function quietly(run: () => void) {
    try { run(); } catch { over = true; close(0); }
  }
  return {
    /** Lens is not ready yet: the pieces wait out of focus. */
    hold() { held = true; quietly(wait); },
    /** Lens is ready: the picture goes on `hold` seconds later than it would have. */
    release(hold: number) {
      if (released !== null) return;
      released = hold;
      quietly(() => snap(hold));
    },
    /** The picture has ended by itself; the last ding may ring out. */
    end() { over = true; close(3000); },
    /** Stopped by the person: silence at once, without a crack. */
    stop() {
      if (over) return;
      over = true;
      try { if (ctx && out) out.gain.setTargetAtTime(0, ctx.currentTime, .03); } catch { /* Closing ends it too. */ }
      close(250);
    },
  };
}
