import { useEffect, useRef } from "react";

const BARS = 30;
/** How often a new bar comes in at the right end. */
const STEP_MS = 60;

/** What the microphone hears right now, as bars that move to the left. It runs only while it listens. */
export function PhoneWave({ stream }: { stream: MediaStream }) {
  const seat = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const bars = seat.current?.children;
    if (!bars || typeof AudioContext === "undefined") return;
    const context = new AudioContext();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const heard = new Uint8Array(analyser.fftSize);
    const levels = new Array<number>(BARS).fill(0);
    const timer = setInterval(() => {
      analyser.getByteTimeDomainData(heard);
      let loudest = 0;
      for (const value of heard) loudest = Math.max(loudest, Math.abs(value - 128) / 128);
      levels.shift();
      levels.push(Math.min(1, Math.sqrt(loudest) * 1.15));
      levels.forEach((level, at) => { (bars[at] as HTMLElement).style.transform = `scaleY(${Math.max(0.1, level)})`; });
    }, STEP_MS);
    return () => {
      clearInterval(timer);
      source.disconnect();
      void context.close();
    };
  }, [stream]);
  return (
    <span ref={seat} className="lens-phone-wave" aria-hidden="true">
      {Array.from({ length: BARS }, (_, at) => <i key={at} />)}
    </span>
  );
}
