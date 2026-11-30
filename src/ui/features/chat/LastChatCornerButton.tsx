import { useEffect, useRef, useState } from "react";
import { MessageSquare } from "lucide-react";

const CORNER_PROXIMITY_X_PX = 140;
const CORNER_PROXIMITY_Y_PX = 120;

export type LastChatCornerButtonProps = {
  /** Display title of the chat that will open (e.g. "rover", "New conversation"). */
  chatTitle: string;
  /** True while the floating chat card is already open (hides the trigger). */
  hidden?: boolean;
  onOpen: () => void;
};

/**
 * Hidden bottom-right corner button that reveals smoothly when the pointer
 * approaches the corner (or when keyboard-focused), opening the user's last
 * chat as a small floating card over any active surface.
 */
export function LastChatCornerButton({
  chatTitle,
  hidden = false,
  onOpen,
}: LastChatCornerButtonProps) {
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const [nearCorner, setNearCorner] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (hidden) {
      setNearCorner(false);
      setHovered(false);
      setFocused(false);
      return;
    }

    const handlePointerMove = (event: PointerEvent) => {
      const container = anchorRef.current?.parentElement;
      const rect = container
        ? container.getBoundingClientRect()
        : {
            left: 0,
            top: 0,
            right: window.innerWidth,
            bottom: window.innerHeight,
          };
      const inside =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;
      const withinCorner =
        inside &&
        rect.right - event.clientX <= CORNER_PROXIMITY_X_PX &&
        rect.bottom - event.clientY <= CORNER_PROXIMITY_Y_PX;
      setNearCorner((prev) => (prev === withinCorner ? prev : withinCorner));
    };

    const handlePointerLeave = () => {
      setNearCorner(false);
    };

    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", handlePointerLeave);
    window.addEventListener("blur", handlePointerLeave);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      document.documentElement.removeEventListener("pointerleave", handlePointerLeave);
      window.removeEventListener("blur", handlePointerLeave);
    };
  }, [hidden]);

  const visible = !hidden && (nearCorner || hovered || focused);
  const cleanTitle = chatTitle.trim() || "Chat";
  const ariaLabel = `Open floating chat: ${cleanTitle}`;

  return (
    <div
      ref={anchorRef}
      className="lens-corner-chat-anchor"
      data-visible={visible ? "true" : "false"}
    >
      {!hidden && !visible ? (
        <span
          className="lens-corner-chat-sensor"
          aria-hidden="true"
          onPointerEnter={() => setNearCorner(true)}
        />
      ) : null}
      <button
        type="button"
        className="lens-corner-chat-trigger"
        data-testid="last-chat-corner-button"
        data-visible={visible ? "true" : "false"}
        aria-label={ariaLabel}
        aria-hidden={hidden || undefined}
        title={`Float ${cleanTitle}`}
        tabIndex={hidden ? -1 : 0}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onClick={onOpen}
      >
        <MessageSquare className="lens-corner-chat-icon u-shrink-0" aria-hidden="true" />
        <span className="lens-corner-chat-label u-truncate">{cleanTitle}</span>
      </button>
    </div>
  );
}
