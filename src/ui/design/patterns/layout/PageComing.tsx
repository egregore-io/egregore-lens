import { cn } from "@/lib/utils";
import { Skeleton } from "@/ui/design/primitives";
import "./pageComing.css";

/** How wide the lines of each shape are; an empty string leaves a gap. */
const LINES = {
  text: ["96%", "90%", "98%", "62%", "", "94%", "88%", "44%"],
  code: ["34%", "58%", "52%", "71%", "46%", "", "39%", "64%", "57%", "28%"],
  rows: ["38%", "52%", "31%", "46%", "42%"],
  cards: ["44%", "58%", "36%"],
} as const;

/**
 * Stands in for a page, or a large part of one, until it is read: still lines in the shape of what comes.
 * It is seen only when the reading takes a moment, so what is there at once does not flash.
 */
export function PageComing({ label, shape = "rows", className }: {
  /** What is being read, for a screen reader. */
  label: string;
  shape?: keyof typeof LINES;
  className?: string;
}) {
  const paired = shape === "rows" || shape === "cards";
  return (
    <div className={cn("lens-page-coming", className)} data-shape={shape} role="status" aria-busy="true" data-lens-opening-pending="">
      <span className="lens-page-coming-label">{label}</span>
      {LINES[shape].map((width, index) => paired ? (
        <div key={index} className="lens-page-coming-one">
          <Skeleton width={width} height="0.8em" />
          <Skeleton width={`${Number.parseInt(width, 10) + 24}%`} height="0.65em" />
        </div>
      ) : width ? <Skeleton key={index} width={width} height="0.7em" /> : <br key={index} />)}
    </div>
  );
}
