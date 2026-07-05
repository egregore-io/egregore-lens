import { X } from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives";
import { ModalDialog } from "@/ui/design/patterns";
import {
  SessionBrief,
  buildEgregoreBriefContract,
  useEgregoreSessionDetails,
} from "@/ui/features/sessionBrief";
import type { OverlayRenderProps } from "@/ui/workbench/overlays/overlayRegistry";

// Fallback shell for the kernel session brief: the PRIMARY home is the
// right-rail inspector surface (EgregoreBriefSurface, opened by the
// lens:session-inspect claimer). This modal only catches contexts with no
// claimable session — the ⓘ button must never go dead.
export function SessionDetailsModal({
  overlayRef,
  close,
}: OverlayRenderProps<"session-details">) {
  const sessionId = overlayRef.sessionId;
  const { details, directory, meta } = useEgregoreSessionDetails(sessionId);

  return (
    <ModalDialog
      titleId="session-details-title"
      overlayClassName="lens-header-session-overlay"
      panelClassName="lens-header-session-panel"
      header={
        <div className="u-row u-shrink-0 u-gap-3 lens-header-session-head">
          <h2 id="session-details-title" className="lens-header-session-title">
            Session brief
          </h2>
          <IconButton
            type="button"
            aria-label="Close brief"
            variant="ghost"
            size="icon-sm"
            className="lens-header-session-icon-button"
            onClick={close}
          >
            <X className="lens-shell-glyph-md" />
          </IconButton>
        </div>
      }
      footerClassName="lens-header-session-footer u-shrink-0"
      footer={
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="lens-header-session-close"
          onClick={close}
        >
          Close
        </Button>
      }
    >
      <SessionBrief
        contract={buildEgregoreBriefContract({
          directory,
          meta,
          rawRequestCount: details?.raw_request_count,
          sessionId: details?.session_id ?? sessionId,
        })}
        testId="egregore-session-brief"
      />
    </ModalDialog>
  );
}
