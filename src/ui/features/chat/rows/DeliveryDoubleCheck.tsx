/** First check: short arm, then the long arm up to the right. */
export const DELIVERY_FIRST_CHECK = "M1.5 12.5 6 17l9.5-10.5";
/** Second check. It starts on the first check's long arm, so the two strokes
 *  overlap and read as one glyph rather than two checks side by side. */
export const DELIVERY_SECOND_CHECK = "M9.3 13.3 13 17l9.5-10.5";

/** In-context delivery mark: one overlapping, rounded double check drawn in
 *  the current text colour (the muted token where it is used). Decorative:
 *  the surrounding status carries the accessible label. */
export function DeliveryDoubleCheck() {
  return (
    <svg
      className="lens-delivery-double-check"
      viewBox="0 4 24 16"
      width={15}
      height={10}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={`${DELIVERY_FIRST_CHECK} ${DELIVERY_SECOND_CHECK}`} />
    </svg>
  );
}
