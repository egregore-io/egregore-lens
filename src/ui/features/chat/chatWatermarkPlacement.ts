import type { CSSProperties } from "react";

export type ChatWatermarkPlacement = {
  x: number;
  y: number;
  size: number;
  opacity: number;
};

// Captured from the temporary dev-only placement controls used to tune the
// empty-draft sigil. The controls are documented internally, not shipped.
export const DEFAULT_CHAT_WATERMARK_PLACEMENT: ChatWatermarkPlacement = {
  x: 552,
  y: 140,
  size: 1775,
  opacity: 0.63,
};

export function placementToCssVars(
  placement: ChatWatermarkPlacement,
): CSSProperties {
  return {
    "--lens-chat-watermark-opacity": String(placement.opacity),
    "--lens-chat-watermark-size": `${placement.size}px`,
    "--lens-chat-watermark-x": `${placement.x}px`,
    "--lens-chat-watermark-y": `${placement.y}px`,
  } as CSSProperties;
}
