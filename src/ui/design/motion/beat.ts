import { isMovementActive } from "@/ui/workbench/routing/panelDragSignals";
import { watchStrongCard } from "./strongCard";

/** Full, a little less, low, a little less. Two pictures a second and a bit, for all marks together. */
const STEPS = [["", 600], ["mid", 260], ["low", 600], ["mid", 260]] as const;
/** The same steps in little more than half the time, where Lens draws on a card of its own. */
const LIVELY = 0.55;

const listeners = new Set<() => void>();
/** Told each time the beat begins anew, for something that happens only now and then. */
export function onBeat(run: () => void): () => void {
  listeners.add(run);
  return () => { listeners.delete(run); };
}

/** The one beat that every mark of something at work goes by. The marks read it from the root (`data-beat`) and
 * change with it. An endless animation on each of them, however small, has the window put together anew for
 * every picture the screen can show: a dozen dots took a third of a small graphics card.
 * It rests while nobody can see the window, while something moves or changes its size, and for whoever wants less motion. */
export function startBeat(root: HTMLElement = document.documentElement): () => void {
  let at = 0;
  let pace = 1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const next = () => {
    if (!isMovementActive()) {
      at = (at + 1) % STEPS.length;
      const [name] = STEPS[at];
      if (name) root.dataset.beat = name;
      else delete root.dataset.beat;
      if (!at) for (const run of listeners) run();
    }
    timer = setTimeout(next, STEPS[at][1] * pace);
  };
  const look = () => {
    clearTimeout(timer);
    at = 0;
    delete root.dataset.beat;
    if (!document.hidden && !calm?.matches) timer = setTimeout(next, STEPS[0][1] * pace);
  };
  look();
  // The next step goes by the new pace; the one that runs is not cut short.
  const forgetCard = watchStrongCard((strong) => { pace = strong ? LIVELY : 1; });
  document.addEventListener("visibilitychange", look);
  calm?.addEventListener("change", look);
  return () => {
    clearTimeout(timer);
    forgetCard();
    delete root.dataset.beat;
    document.removeEventListener("visibilitychange", look);
    calm?.removeEventListener("change", look);
  };
}
