import { useQuietLayout } from "@/lib/lensTheme";
import { Picture } from "@/ui/theme-views/Picture";
import { WaveLines } from "@/ui/design/primitives/WaveLines";
import { ProjectLandscape } from "@/ui/design/ProjectLandscape";

/** Reuse the Relay and Observatory covers without looking up a project on hover.
 * Deco has no landscapes: there a ticket and a decision wear the lines that agents and channels wear. */
export function PeekScene({ kind }: { kind: "ticket" | "decision" }) {
  const deco = useQuietLayout();
  return <Picture kind="peek" name={kind} className="lens-peek-wave">{deco ? <WaveLines className="lens-peek-wave" /> : <span className="lens-peek-scene" data-scene={kind} aria-hidden="true">
    <ProjectLandscape index={kind === "ticket" ? 1 : 0} />
  </span>}</Picture>;
}
