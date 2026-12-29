import { WaveLines } from "@/ui/design/primitives/WaveLines";
import { ProjectLandscape } from "@/ui/design/ProjectLandscape";
import { usePictureFamily } from "@/ui/extensions/projects-dashboard/projectDesign";

/** Starlight reuses the Relay and Observatory covers without looking up a project on hover.
 * Deco has no landscapes: there a ticket and a decision wear the lines that agents and channels wear. */
export function PeekScene({ kind }: { kind: "ticket" | "decision" }) {
  if (usePictureFamily() === "deco") return <WaveLines className="lens-peek-wave" />;
  return <span className="lens-peek-scene" data-scene={kind} aria-hidden="true">
    <ProjectLandscape index={kind === "ticket" ? 1 : 0} />
  </span>;
}
