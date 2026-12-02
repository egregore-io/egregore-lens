/**
 * v23 rail pair (register B-082, B-083): the companion pane's own controls.
 * Swap trades it with the showing tab of the pane beside it; × clears the
 * pair and puts it back in that pane's tab strip (it does not close it).
 * Drawn always (not in the folded capsule): they are the pair's identity.
 */
import { ArrowLeftRight, X } from "lucide-react";
import type { LayoutPort } from "@/ports";
import { findSplitById } from "@/ui/workbench/protocol";

export function CompanionControls({
  port,
  splitId,
  surfaceId,
}: {
  port: Pick<LayoutPort, "state" | "swapSplitCompanion" | "unpairSurface">;
  splitId: string;
  surfaceId: string;
}) {
  // Swap brings the partner's showing tab into this pane; this pane's surface
  // takes that tab's place beside it.
  const split = findSplitById(port.state.regions.right.tree, splitId);
  const partner = split?.children[0];
  const partnerShowing = partner?.type === "leaf" ? partner.surfaceId : null;
  return (
    <>
      {port.swapSplitCompanion && partnerShowing ? (
        <button
          type="button"
          className="lens-surface-frame-action"
          aria-label="Swap with the tab beside it"
          title="Swap"
          data-frame-companion-action="swap"
          onClick={() => port.swapSplitCompanion?.(splitId, partnerShowing)}
        >
          <ArrowLeftRight className="lens-surface-frame-action-icon" aria-hidden="true" />
        </button>
      ) : null}
      {port.unpairSurface ? (
        <button
          type="button"
          className="lens-surface-frame-action"
          aria-label="Back to the tab strip"
          title="Back to the tab strip"
          data-frame-companion-action="unpair"
          onClick={() => port.unpairSurface?.(surfaceId)}
        >
          <X className="lens-surface-frame-action-icon" aria-hidden="true" />
        </button>
      ) : null}
    </>
  );
}
