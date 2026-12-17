import { ProjectLandscape } from "@/ui/design/ProjectLandscape";

/** Reuse the Relay and Observatory covers without looking up a project on hover. */
export function PeekScene({ kind }: { kind: "ticket" | "decision" }) {
  return <span className="lens-peek-scene" data-scene={kind} aria-hidden="true">
    <ProjectLandscape index={kind === "ticket" ? 1 : 0} />
  </span>;
}
