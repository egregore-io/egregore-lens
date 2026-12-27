/** Keep lazy surface fallbacks measurable without taking up layout space. The place stays
 * empty; only who listens is told what is coming. */
export function SurfacePending({ label }: { label?: string }) {
  return (
    <span
      {...(label ? { role: "status", "aria-busy": true, "aria-label": label } : { "aria-hidden": true })}
      data-lens-opening-pending=""
      style={{ position: "absolute", width: 1, height: 1, pointerEvents: "none" }}
    />
  );
}
