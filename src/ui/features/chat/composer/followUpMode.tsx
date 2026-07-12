import { Forward, Zap } from "lucide-react";
import { Button } from "@/ui/design/primitives";

export type ComposerFollowUpMode = "queue" | "steer";

export function ComposerFollowUpDecision({
  onChoose,
  redirectMode,
}: {
  onChoose(mode: ComposerFollowUpMode): void;
  redirectMode: "native_steer" | "interrupt_and_send" | "none";
}) {
  const interruptAndSend = redirectMode === "interrupt_and_send";
  const immediateLabel = interruptAndSend ? "Interrupt & send" : "Steer";
  return (
    <div className="lens-composer-follow-up-mode u-row">
      <span className="lens-composer-follow-up-label">Send staged message</span>
      <div
        aria-label="Staged message delivery"
        className="lens-composer-follow-up-options u-row"
        role="group"
      >
        <Button
          aria-label="Queue staged message"
          className="lens-composer-follow-up-option"
          onClick={() => onChoose("queue")}
          size="xs"
          title="Queue after the current turn"
          type="button"
          variant="ghost"
        >
          <Forward className="lens-composer-icon-sm" />
          <span>Queue</span>
        </Button>
        <Button
          aria-label={`${immediateLabel} staged message`}
          className="lens-composer-follow-up-option"
          onClick={() => onChoose("steer")}
          size="xs"
          title={
            interruptAndSend
              ? "Interrupt the running turn and send this next"
              : "Steer the running turn at its next yield"
          }
          type="button"
          variant="ghost"
        >
          <Zap className="lens-composer-icon-sm" />
          <span>{immediateLabel}</span>
        </Button>
      </div>
      <span className="lens-composer-follow-up-description u-min-w-0 u-truncate">
        Queue after turn ·{" "}
        {interruptAndSend ? "interrupt and send" : "steer next yield"}
      </span>
    </div>
  );
}
