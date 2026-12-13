import { Camera, CameraOff } from "lucide-react";

export interface ReviewScreenshotToggleProps {
  on: boolean;
  onToggle: () => void;
  disabled?: boolean;
  /**
   * What the camera governs: the Send it sits on ("send"), or the one note in the
   * comment box it sits in, carried until that note is sent ("note", T-1035 slice 2).
   */
  scope?: "send" | "note";
  /** What the screenshot shows, e.g. "the visible pages". */
  subject?: string;
  /** The surface's own icon-button class, so the camera matches the controls beside it. */
  className?: string;
  iconSize?: number;
}

/**
 * T-1128 / T-1035: the one "Include screenshot" camera, on the page's Send island
 * and on each review comment box. Off by default; a crossed-out camera while off,
 * a camera while on.
 */
export function ReviewScreenshotToggle({
  on,
  onToggle,
  disabled,
  scope = "send",
  subject = "the visible page",
  className = "review-icon",
  iconSize = 15,
}: ReviewScreenshotToggleProps) {
  const title =
    scope === "note"
      ? on
        ? `Screenshot on: this note carries ${subject} with its marks when you send it`
        : `Screenshot off: this note goes without a picture. Click to include ${subject}`
      : on
        ? `Screenshot on: this send includes ${subject}`
        : `Screenshot off: send comments only. Click to include ${subject}`;
  return (
    <button
      type="button"
      className={`${className} review-screenshot-toggle`}
      aria-label="Include screenshot"
      aria-pressed={on}
      title={title}
      disabled={disabled}
      onClick={onToggle}
    >
      {on ? <Camera size={iconSize} aria-hidden="true" /> : <CameraOff size={iconSize} aria-hidden="true" />}
    </button>
  );
}
