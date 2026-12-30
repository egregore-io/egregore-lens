import { useEffect, useRef } from "react";
import type { PictureOf } from "@/ui/theme-views/Picture";
import { Body } from "./Body";
import { ANY, BY_NAME, COVERS, hills, type Scene } from "./scenes";
import { Large } from "./shapes";
import "./paper.css";

/** The same name always gives the same number, never 0. */
const seedOf = (name: string) => { let s = 7; for (const letter of name) s = Math.imul(s ^ letter.codePointAt(0)!, 16777619) >>> 0; return ((s ^ s >>> 15) >>> 0) % 9973 + 1; };
type SceneOf = Exclude<PictureOf, { kind: "computer" }>;
function sceneOf(of: SceneOf): [Scene, number] {
  if (of.kind === "project") return [COVERS[(of.index % 6 + 6) % 6]!, 0];
  const name = of.kind === "thread" ? of.name : of.kind === "backdrop" ? of.of : undefined;
  // The page of the agents puts its own round body before the hills.
  if (of.kind === "backdrop" && of.name === "agents") return [hills, name === undefined ? 0 : seedOf(name)];
  if (name === undefined) return [BY_NAME[of.name] ?? ANY[0]!, 0];
  const seed = seedOf(name);
  return [ANY[seed % ANY.length]!, seed];
}

export default function Picture(of: PictureOf) {
  const round = of.kind === "computer", [Drawn, v] = round ? [Body, seedOf(of.name)] : sceneOf(of), cover = of.kind === "project", large = of.kind === "backdrop", small = !large && !round && of.kind !== "thread", calm = of.kind === "backdrop" && of.calm;
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const art = root.current;
    if (small || calm || !art) return;
    const seen = new IntersectionObserver(([entry]) => { art.toggleAttribute("data-seen", !!entry?.isIntersecting); });
    seen.observe(art);
    return () => { seen.disconnect(); art.removeAttribute("data-seen"); };
  }, [small, calm]);
  // Once a small picture has moved it is only held, so that it does not jump back when the pointer leaves.
  // The covers have their subject in the middle, everything else on the right: a narrow box cuts the empty side.
  return <span ref={root} className="paper-art" data-small={small || undefined} data-round={round || undefined} aria-hidden="true" onAnimationStart={(event) => { if (small) event.currentTarget.toggleAttribute("data-woken", true); }}>
    <Large.Provider value={large}><svg viewBox={round ? "-100 -100 200 200" : cover ? "0 0 1050 440" : large ? "-350 -160 1400 600" : "-90 0 1050 440"} preserveAspectRatio={cover || round ? "xMidYMid slice" : "xMaxYMid slice"}><Drawn v={v} /></svg></Large.Provider></span>;
}
