import { Pin, X } from "lucide-react";
import type { AccessView } from "@/ui/extensions/projects-dashboard/access/AccessPlace";
import "./views.css";
import "./access.css";

const at = (angle: number, far: number) => `${(27 + Math.sin(angle * Math.PI / 180) * far).toFixed(1)} ${(27 - Math.cos(angle * Math.PI / 180) * far).toFixed(1)}`;
const TICKS = Array.from({ length: 12 }, (_, n) => `M${at(n * 30, n % 3 ? 22.5 : 20.5)}L${at(n * 30, 25)}`).join("");
/** Where the points come up, so that none covers another one. */
const POINTS = [[104, 18], [246, 17], [318, 14], [168, 10], [196, 19], [148, 18], [284, 9]].map(([angle, far]) => at(angle!, far!).split(" "));

/** The scope of a submarine: every point is something that waits for the person, seven at most, and the number stands at its rim. */
export default function Access({ open, waiting, news, held }: AccessView) {
  if (open) return <X aria-hidden="true" />;
  // What is new sends the beam round once.
  return <span className="ds-scope" data-reason={waiting || news ? "" : undefined} aria-hidden="true">
    <i key={`${waiting} ${news}`} />
    <svg viewBox="0 0 54 54"><circle cx="27" cy="27" r="25.5" /><circle cx="27" cy="27" r="14.5" data-in="" /><path d={TICKS} /><circle cx="27" cy="27" r="1.3" data-mid="" />
      {POINTS.slice(0, waiting).map(([x, y]) => <circle key={`${x} ${y}`} cx={x} cy={y} r="2.6" data-waits="" />)}
      {!waiting && news > 0 && <circle cx={POINTS[0]![0]} cy={POINTS[0]![1]} r="2.6" data-new="" />}
    </svg>
    {held && <em><Pin fill="currentColor" /></em>}{waiting ? <b>{waiting}</b> : news ? <b data-new="">{news}</b> : null}
  </span>;
}
