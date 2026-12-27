// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openingTiming as timing } from "../openingTiming";
import { openingSoundOn, playOpeningSound, setOpeningSound } from ".";

const NAMES = ["notes", "waiting", "shutter", "chord", "glide", "ding"] as const;
vi.mock("./clips", () => ({ clips: Object.fromEntries(["notes", "waiting", "shutter", "chord", "glide", "ding"]
  .map((name, i) => [name, "data:audio/ogg;base64," + btoa(String.fromCharCode(i))])) }));

type Started = { name: string; at: number; from: number; loop: boolean };
let started: Started[];
let contexts: Fake[];
let now = 0;
class Fake {
  outputLatency = 0;
  destination = {};
  closed = false;
  out: { setTargetAtTime: ReturnType<typeof vi.fn> } | null = null;
  constructor() { contexts.push(this); }
  get currentTime() { return now / 1000; }
  createGain() {
    const gain = { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), setTargetAtTime: vi.fn() };
    this.out ??= gain;
    return { gain, connect: (next: unknown) => next };
  }
  createBufferSource() {
    const source = { buffer: null as { name: string } | null, loop: false, connect: (next: unknown) => next,
      start(at: number, from: number) { started.push({ name: source.buffer!.name, at: +at.toFixed(3), from: +from.toFixed(3), loop: source.loop }); } };
    return source;
  }
  async decodeAudioData(data: ArrayBuffer) { return { name: NAMES[new Uint8Array(data)[0]!], duration: 4 }; }
  async close() { this.closed = true; }
}
const loaded = () => vi.waitFor(() => expect(started.length).toBeGreaterThan(0));

beforeEach(() => {
  started = []; contexts = []; now = 0;
  vi.stubGlobal("AudioContext", Fake);
  vi.spyOn(performance, "now").mockImplementation(() => now);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); localStorage.clear(); });

it("sets every sound to its moment in the picture", async () => {
  const sound = playOpeningSound(0);
  await loaded();
  now = timing.wait * 1000;
  sound.release(0);
  expect(started).toEqual([
    { name: "notes", at: 0, from: 0, loop: false },
    { name: "shutter", at: +(timing.shutter - .012).toFixed(3), from: 0, loop: false },
    { name: "chord", at: timing.shutter, from: 0, loop: false },
    { name: "glide", at: timing.transition, from: 0, loop: false },
    { name: "ding", at: timing.transition + 1.5, from: 0, loop: false },
  ]);
});

it("waits with the pieces and snaps when Lens is ready, once", async () => {
  const sound = playOpeningSound(0);
  await loaded();
  now = timing.wait * 1000;
  sound.hold(); sound.hold();
  expect(started.filter(one => one.loop).map(one => one.name)).toEqual(["waiting"]);
  now += 4000;
  sound.release(4); sound.release(4);
  expect(started.filter(one => one.name === "chord").map(one => one.at)).toEqual([timing.shutter + 4]);
});

it("joins in where the picture is when it loads late", async () => {
  const sound = playOpeningSound(0);
  sound.release(0);
  now = 2000;
  await loaded();
  expect(started.find(one => one.name === "chord")).toEqual({ name: "chord", at: 2, from: +(2 - timing.shutter).toFixed(3), loop: false });
  expect(started.find(one => one.name === "glide")).toMatchObject({ at: timing.transition, from: 0 });
});

it("stays silent after a stop, also when it was still loading", async () => {
  playOpeningSound(0).stop();
  await new Promise(done => setTimeout(done, 20));
  expect(contexts).toEqual([]);
  const sound = playOpeningSound(0);
  await loaded();
  vi.useFakeTimers();
  sound.stop();
  expect(contexts[0]!.out!.setTargetAtTime).toHaveBeenCalledWith(0, expect.any(Number), expect.any(Number));
  vi.advanceTimersByTime(300);
  expect(contexts[0]!.closed).toBe(true);
});

it("never throws at a computer without sound", async () => {
  vi.stubGlobal("AudioContext", class { constructor() { throw new Error("no device"); } });
  const sound = playOpeningSound(0);
  await new Promise(done => setTimeout(done, 20));
  sound.hold(); sound.release(1); sound.end();
  expect(started).toEqual([]);
});

it("closes its audio and lets the picture finish when the device fails later on", async () => {
  const sound = playOpeningSound(0);
  await loaded();
  vi.useFakeTimers();
  contexts[0]!.out!.setTargetAtTime.mockImplementation(() => { throw new Error("device lost"); });
  expect(() => { sound.stop(); sound.stop(); }).not.toThrow();
  vi.advanceTimersByTime(300);
  expect(contexts[0]!.closed).toBe(true);
});

it("falls silent when a sound cannot be started", async () => {
  const sound = playOpeningSound(0);
  await loaded();
  vi.useFakeTimers();
  vi.spyOn(contexts[0]!, "createBufferSource").mockImplementation(() => { throw new Error("device lost"); });
  expect(() => { sound.hold(); sound.release(1); sound.stop(); sound.end(); }).not.toThrow();
  vi.advanceTimersByTime(1);
  expect(contexts[0]!.closed).toBe(true);
});

it("is on until the person turns it off", () => {
  expect(openingSoundOn()).toBe(true);
  setOpeningSound(false);
  expect(openingSoundOn()).toBe(false);
  setOpeningSound(true);
  expect(openingSoundOn()).toBe(true);
});
