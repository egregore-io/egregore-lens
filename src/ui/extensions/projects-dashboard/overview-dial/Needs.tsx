// What waits for the person, in the one dark card. Closed it shows one matter
// after the other with its nearest answers; opened, all of them at the side and
// everything about the chosen one. Both are the same card, so nothing that was
// begun in the small one is lost.
import { useState } from "react";
import { ArrowLeft, ArrowRight, Maximize2, Minimize2, X } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { ProjectFigure } from "../ProjectFigure";
import { SubjectDiscussionProvider, useHeldControlPressGuard, waitingRequestLabel } from "@/ui/extensions/host";
import { AgentRequestCard, NeedsYouCard, useNameOf } from "../NeedsYouCard";
import { NeedDiscussions } from "../ProjectMatters";
import type { useOverviewNeeds } from "../OverviewNeeds";
import type { ProjectsHomeNeed } from "../ProjectsHomeNeedsModel";
import { ageOf } from "./parts";

export type Needs = ReturnType<typeof useOverviewNeeds>;
type Matter = { key: string; since: number; title: string; kind: string } & (
  { request: Needs["requests"][number]; row?: undefined } | { row: ProjectsHomeNeed; request?: undefined });

const KIND: Record<ProjectsHomeNeed["body"]["kind"], string> = {
  decision: "Question", ticket: "Ticket to accept", install: "Install", discussion: "Discussion", request: "Request", archive: "Archive",
};

/** Agents that have stopped come first, then the rest; the longest waiting on top. */
export function mattersOf({ requests, rows }: Pick<Needs, "requests" | "rows">): Matter[] {
  return [
    ...[...requests].sort((a, b) => a.openedAtMs - b.openedAtMs).map((request): Matter => ({
      key: `request/${request.key}`, since: request.openedAtMs, title: request.control.presentation?.details?.command ?? request.title,
      kind: waitingRequestLabel(request), request,
    })),
    ...rows.map((row): Matter => ({ key: row.key, since: row.since, title: row.title, kind: KIND[row.body.kind], row })),
  ];
}

export function NeedsPlate({ needs, open, turn, putAway }: { needs: Needs; open: boolean; turn(): void; putAway(): void }) {
  const matters = mattersOf(needs);
  const [place, setPlace] = useState({ key: "", at: 0 });
  const pressGuard = useHeldControlPressGuard();
  const nameOf = useNameOf();
  if (!matters.length) return null;
  // When the chosen one has left, the one that took its place is shown.
  const found = matters.findIndex(matter => matter.key === place.key);
  const at = found >= 0 ? found : Math.min(place.at, matters.length - 1);
  const chosen = matters[at];
  const choose = (next: number) => {
    const to = (next + matters.length) % matters.length;
    setPlace({ key: matters[to].key, at: to });
  };
  const receipts = new Map(needs.receipts.map(receipt => [receipt.row.key, receipt]));
  const brief = open ? undefined : { more: () => { setPlace({ key: chosen.key, at }); turn(); } };
  const words = needs.count === 1 && !needs.unknown ? "thing needs you" : "things need you";
  const count = <h2><b title={needs.unknown ? "Some of the project could not be read" : undefined}>{needs.count}{needs.unknown && "+"}</b><span>{words}</span></h2>;
  return <SubjectDiscussionProvider><NeedDiscussions rows={needs.rows}>
    <section className="od-card od-needs" data-card="needs" data-part="needs" data-open={open ? "" : undefined} aria-label="Needs you">
      <div className="od-plate" aria-hidden="true" />
      <div className="od-body">
        {open && <aside>
          {count}
          <ul>{matters.map((matter, i) => {
            const who = matter.request ? matter.request.agent.name : nameOf(matter.row.askedBy, matter.row.project.id);
            return <li key={matter.key}><button type="button" className="od-matter" aria-current={i === at || undefined} onClick={() => choose(i)}>
              {who ? <Identicon seed={(matter.request?.agent.seed) ?? who} /> : <ProjectFigure id={matter.row!.project.id} />}
              <span><b>{matter.title}</b><small>{matter.kind}, {ageOf(matter.since, needs.now)}</small></span>
            </button></li>;
          })}</ul>
        </aside>}
        <div className="od-matter-room" key="room">
          <header>
            {open ? <p>{chosen.kind}</p> : count}
            {!open && matters.length > 1 && <span className="od-steps">
              <button type="button" aria-label="The one before" onClick={() => choose(at - 1)}><ArrowLeft aria-hidden="true" /></button>
              <small>{at + 1} of {matters.length}</small>
              <button type="button" aria-label="The next" onClick={() => choose(at + 1)}><ArrowRight aria-hidden="true" /></button>
            </span>}
            <button type="button" className="od-turn" data-turn aria-expanded={open} aria-label={open ? "Back to the overview" : "Show everything about it"}
              title={open ? "Back" : "Open"} onClick={() => { setPlace({ key: chosen.key, at }); turn(); }}>
              {open ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}</button>
            {!open && <button type="button" className="od-turn" aria-label="Put away for now" title="Put away for now" onClick={putAway}><X aria-hidden="true" /></button>}
          </header>
          <div className="od-matter-card" key={chosen.key}>
            {chosen.request ? <AgentRequestCard request={chosen.request} inProject now={needs.now} pressGuard={pressGuard} brief={brief} />
              : <NeedsYouCard row={chosen.row} inProject now={needs.now} receipt={receipts.get(chosen.row.key)} decisions={needs.decisions}
                label={[chosen.row.ref, chosen.row.title].filter(Boolean).join(" ")} brief={brief} />}
          </div>
        </div>
      </div>
    </section>
  </NeedDiscussions></SubjectDiscussionProvider>;
}
