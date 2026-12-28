/** An edge between plates that is dragged moves them without React. What hangs on
 * their places follows in the same step, so nothing is a picture late: first what
 * places something itself, then what only draws where things stand. */
type Phase = "place" | "draw";
const followers: Record<Phase, Set<() => void>> = { place: new Set(), draw: new Set() };

export function followEdge(phase: Phase, run: () => void): () => void {
  followers[phase].add(run);
  return () => { followers[phase].delete(run); };
}

/** For as long as an edge goes by itself, what is drawn goes along with it, picture by picture. */
export function drawAlong(): () => void {
  const next = () => {
    edgeMoved("draw");
    frame = requestAnimationFrame(next);
  };
  let frame = requestAnimationFrame(next);
  return () => cancelAnimationFrame(frame);
}

let held = 0;

/** While something slides to its place, what draws where things stand would draw them where they are for a moment. */
export function holdDrawing(): () => void {
  held += 1;
  let over = false;
  return () => {
    if (over) return;
    over = true;
    held -= 1;
    if (!held) queueMicrotask(() => { if (!held) for (const run of followers.draw) run(); });
  };
}

export const isDrawingHeld = () => held > 0;

export function edgeMoved(...phases: Phase[]): void {
  for (const phase of phases.length ? phases : (["place", "draw"] as const)) for (const run of followers[phase]) run();
}
