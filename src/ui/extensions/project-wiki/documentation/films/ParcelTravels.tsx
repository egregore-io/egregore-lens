import { useCallback, useEffect, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import { usePlaysInView, wantsStill } from "../../knowledge/playing";
import { FilmSheet, said, type Sheet } from "./FilmSheet";
import { chapterAt, CHAPTERS, drawParcelStory, endOf, FIRST_PICTURE, LONG } from "./parcelStory";
import "./films.css";

/** How a parcel gets from one program to another, and what happens when a receiver crashes. It starts when somebody presses Play, and every moment can be reached by hand. */
export default function ParcelTravels() {
  const stage = useRef<HTMLButtonElement>(null), draws = useRef<(() => void) | null>(null), bars = useRef<(HTMLElement | null)[]>([]);
  const time = useRef(FIRST_PICTURE), begun = useRef(false), rests = useRef(false);
  const [playing, setPlaying] = useState(false), [chapter, setChapter] = useState(0), [covered, setCovered] = useState(true);
  const show = useCallback((moment: number) => {
    time.current = moment;
    setChapter(chapterAt(moment));
    CHAPTERS.forEach(({ from }, at) => { const bar = bars.current[at]; if (bar) bar.style.transform = `scaleX(${Math.max(0, Math.min(1, (moment - from) / (endOf(at) - from)))})`; });
    draws.current?.();
  }, []);
  useEffect(() => { show(time.current); }, [show]);
  useEffect(() => {
    if (!playing) return;
    let last = performance.now(), frame = requestAnimationFrame(function step(now) {
      show(Math.min(LONG, time.current + Math.max(0, Math.min(.05, (now - last) / 1000))));
      last = now;
      if (time.current < LONG) frame = requestAnimationFrame(step);
      else { setPlaying(false); setCovered(true); }
    });
    return () => cancelAnimationFrame(frame);
  }, [playing, show]);
  // Out of view it waits, and goes on where it was.
  usePlaysInView(stage, () => { if (rests.current) { rests.current = false; setPlaying(true); } }, () => { if (playing) { rests.current = true; setPlaying(false); } });
  const press = () => {
    rests.current = false;
    if (playing) { setPlaying(false); setCovered(true); return; }
    const again = !begun.current || time.current >= LONG - .05;
    begun.current = true;
    setCovered(false);
    // Without motion every press shows the next picture.
    if (wantsStill()) show(CHAPTERS[again ? 0 : (chapter + 1) % CHAPTERS.length].shows);
    else { if (again) show(0); setPlaying(true); }
  };
  const go = (at: number, along: number | null) => {
    const { from, shows } = CHAPTERS[at];
    begun.current = true;
    setCovered(false);
    show(along !== null && !wantsStill() ? from + (endOf(at) - from) * Math.max(0, Math.min(1, along)) : playing ? from + .01 : shows);
  };
  const draw = useCallback((sheet: Sheet) => drawParcelStory(sheet, time.current), []);
  const word = playing ? "Pause" : "Play";
  return <div className="docs-film">
    <div className="docs-film-box docs-film-parcel">
      <button ref={stage} type="button" className="docs-film-stage" tabIndex={-1} aria-label={word} onClick={press}>
        <FilmSheet draw={draw} draws={draws} />
        {!playing && covered && <span className="docs-film-start"><Play size={28} aria-hidden="true" /></span>}
      </button>
      <p className="docs-film-line docs-film-says" aria-live="polite">{said(CHAPTERS[chapter].says)}</p>
      <div className="docs-film-bar">
        <button type="button" aria-label={word} onClick={press}>{playing ? <Pause size={20} aria-hidden="true" /> : <Play size={20} aria-hidden="true" />}</button>
        <div>{CHAPTERS.map(({ from, name }, at) => <button key={name} type="button" aria-current={at === chapter || undefined} style={{ flexGrow: endOf(at) - from }}
          onClick={event => { const { left, width } = event.currentTarget.getBoundingClientRect(); go(at, event.detail ? (event.clientX - left) / width : null); }}>
          <span><i ref={bar => { bars.current[at] = bar; }} /></span>{name}
        </button>)}</div>
      </div>
    </div>
  </div>;
}
