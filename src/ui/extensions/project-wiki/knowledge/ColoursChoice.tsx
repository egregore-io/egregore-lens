import { useSyncExternalStore } from "react";
import { Choice } from "./Choice";

/** Whether the Knowledge Base wears its own look or the theme of the Lens around it. */
type Colours = "own" | "theme";
const KEPT = "lens.knowledge-base.colours";
const heard = new Set<() => void>();
// Where nothing can be kept, the choice still holds until the window closes.
let now: Colours | null = null;
const read = (): Colours => {
  if (now) return now;
  try { now = window.localStorage.getItem(KEPT) === "theme" ? "theme" : "own"; } catch { now = "own"; }
  return now;
};
/** Another window of Lens writes the same choice. */
const fromElsewhere = (event: StorageEvent) => { if (event.key === KEPT || event.key === null) { now = null; heard.forEach(tell => tell()); } };
function subscribe(tell: () => void) {
  if (!heard.size) window.addEventListener("storage", fromElsewhere);
  heard.add(tell);
  return () => { heard.delete(tell); if (!heard.size) { window.removeEventListener("storage", fromElsewhere); now = null; } };
}
function choose(colours: Colours) {
  now = colours;
  try { window.localStorage.setItem(KEPT, colours); } catch { /* private browsing */ }
  heard.forEach(tell => tell());
}

export const useKnowledgeColours = (): Colours => useSyncExternalStore(subscribe, read);
export function ColoursChoice() {
  return <Choice label="Colours of the Knowledge Base" value={useKnowledgeColours()} onChange={choose} options={[["own", "Own colours"], ["theme", "Lens theme"]]} />;
}
