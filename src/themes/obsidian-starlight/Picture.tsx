import { useEffect, useId, useRef } from "react";
import type { PictureOf } from "@/ui/theme-views/Picture";
import { CoverPicture, COVERS, type Cover } from "./covers";
import { isPlace, PlacePicture, type Place } from "./places";
import { HorizonPicture, isStage, MoonPicture, OpenSkyPicture, StagePicture, type Stage } from "./skies";
import "./pictures.css";

type Scene = `cover-${Cover}` | Place | Stage | "horizon" | "open-sky" | "moon";
const COVER_ORDER: readonly Scene[] = ["cover-observatory", "cover-relay", "cover-sail", "cover-forest", "cover-skyline", "cover-peaks"];
const SECTION: Record<string, Scene> = { plans: "road", specs: "site", briefs: "camp", reports: "weather", documents: "library", decisions: "crossroads", rcas: "storm" };
const STAGE: Record<string, Scene> = { backlog: "snow", todo: "boats", in_progress: "mills", in_review: "headland", done: "balloon", blocked: "storm" };
const PEEK: Record<string, Scene> = { ticket: "bridge", decision: "observatory", agent: "blocks", channel: "tower", file: "lighthouse" };
/** A thread shows what it is about; one that is named otherwise gets one of them. */
const ABOUT: Record<string, Scene> = { decision: "observatory", task: "bridge", file: "lighthouse", page: "tower", file_mark: "balloon", element: "blocks", range: "summits", file_range: "summits" };
const THREAD: readonly Scene[] = ["observatory", "bridge", "lighthouse", "tower", "balloon", "blocks", "summits"];
/** Behind a page. The first one stands there until something is chosen; what is chosen picks one of them. */
const BACKDROP: Record<string, readonly Scene[]> = {
  start: ["horizon"], today: ["horizon"], agents: ["open-sky"], projects: ["cover-sail", "cover-relay", "cover-forest", "cover-observatory", "cover-skyline", "cover-peaks"],
  guides: ["road", "library", "camp", "crossroads", "lighthouse"], settings: ["summits", "tower", "balloon", "weather", "bridge"],
};
const chosen = (from: readonly Scene[], name: string) => from[Array.from(name).reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) >>> 0, 0) % from.length]!;

function sceneOf(of: PictureOf): Scene {
  switch (of.kind) {
    case "project": return COVER_ORDER[of.index % COVER_ORDER.length] ?? "cover-observatory";
    case "section": return SECTION[of.name] ?? "library";
    case "stage": return STAGE[of.name] ?? "snow";
    case "peek": return PEEK[of.name] ?? "bridge";
    case "computer": return "moon";
    case "thread": return ABOUT[of.name] ?? chosen(THREAD, of.name);
    case "backdrop": { const from = BACKDROP[of.name] ?? ["horizon"]; return of.of ? chosen(from, of.of) : from[0]!; }
  }
}

/** Large pictures move while they are in sight, small ones while the pointer is over their card. One that has moved holds still where it is. */
function useLife(large: boolean, calm: boolean) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const picture = ref.current;
    if (!picture || calm) return;
    const live = (on: boolean) => { if (on || picture.dataset.life) picture.dataset.life = on ? "on" : "held"; };
    const stop = () => { delete picture.dataset.life; };
    if (large) {
      const watch = new IntersectionObserver((seen) => live(seen.at(-1)!.isIntersecting));
      watch.observe(picture);
      return () => { watch.disconnect(); stop(); };
    }
    const room = picture.parentElement, card = room?.parentElement?.closest("a, button, article, li, figure, [role=button], [tabindex]") ?? room?.parentElement;
    const enter = () => live(true), leave = () => live(false);
    card?.addEventListener("pointerenter", enter); card?.addEventListener("pointerleave", leave);
    return () => { card?.removeEventListener("pointerenter", enter); card?.removeEventListener("pointerleave", leave); stop(); };
  }, [large, calm]);
  return ref;
}

export default function Picture(of: PictureOf) {
  const id = `sl${useId().replaceAll(":", "")}`, scene = sceneOf(of);
  const ref = useLife(of.kind === "backdrop" || of.kind === "thread", of.kind === "backdrop" && !!of.calm);
  const cover = COVERS.find((name) => scene === `cover-${name}`);
  return <span ref={ref} className="starlight" data-scene={scene} aria-hidden="true">
    {cover ? <CoverPicture name={cover} id={id}/> : isPlace(scene) ? <PlacePicture name={scene} id={id}/> : isStage(scene) ? <StagePicture name={scene} id={id}/>
      : scene === "open-sky" ? <OpenSkyPicture id={id}/> : scene === "moon" ? <MoonPicture id={id}/> : <HorizonPicture id={id} open={of.kind === "backdrop" && of.name === "start"}/>}
  </span>;
}
