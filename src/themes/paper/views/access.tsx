import { Pin, X } from "lucide-react";
import type { AccessOffer, AccessView } from "@/ui/extensions/projects-dashboard/access/AccessPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./access.css";

const { Face } = partsOfLens<AccessOffer>();

/** The pocket of the book. Who was written to last looks out of it: high when there is a reason, else deep and quiet. */
export default function Access({ open, hand, waiting, news, held }: AccessView) {
  return <span className="pp-pocket" data-open={open ? "" : undefined} data-reason={waiting || news ? "" : undefined} aria-hidden="true">
    <span>{hand.map((agent) => <i key={agent.key} data-waits={agent.waits ? "" : undefined}><Face of={agent} /></i>)}</span>
    <span />
    {open ? <X /> : <>{held && <em><Pin fill="currentColor" /></em>}{waiting ? <b>{waiting}</b> : news ? <b data-new="" /> : null}</>}
  </span>;
}
