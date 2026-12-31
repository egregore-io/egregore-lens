import { useMemo } from "react";
import { Check, GitBranch } from "lucide-react";
import { PageComing } from "@/ui/design/patterns/layout";
import { Skeleton } from "@/ui/design/primitives";
import { formatChangeWhen, formatTicketStatus, MakerFace, MakerFaces, makerNames, ticketTone } from "./changesParts";
import type { ChangesStore, ChangeSummary, GateDef } from "./changesStore";

type Wanted = Readonly<{ repoId: string; oid?: string | null; branch?: string | null }>;

/** What the lists already know of a change, before it is read itself. */
export function useKnownChange(store: ChangesStore, projectId: string, { repoId, oid, branch }: Wanted, parts: readonly ChangeSummary[] = []) {
  return useMemo(() => {
    const { merges, branches, olderBranches, gates } = store.getSnapshot(projectId);
    const known = [...parts, ...merges, ...branches, ...(olderBranches ?? [])].find((change) =>
      change.repoId === repoId && (oid ? change.oid === oid : Boolean(branch) && change.branch === branch));
    return { known: known ?? null, gates };
  }, [store, projectId, repoId, oid, branch, parts]);
}

/** Somebody the list has no name for: the page itself says who, or offers to choose. */
function PersonComing() {
  return (
    <span className="chg-person">
      <MakerFace name="?" small />
      <Skeleton width="7rem" height="0.7em" />
      {/* As high as the line of words that comes here. */}
      <span aria-hidden="true">{"\u00a0"}</span>
    </span>
  );
}

/** A change that is still being read. What the list knows of it stands where it will stay. */
export function ChangeComing({ known, gates, branch }: {
  known: ChangeSummary | null;
  gates: readonly GateDef[];
  branch?: string | null;
}) {
  const at = known?.gate ? gates.findIndex((gate) => gate.id === known.gate?.gateId) : -1;
  const maker = known?.makers.some((name) => name && name !== "?");
  const words = known?.explained ? known.summary ?? known.explanation : null;
  const where = known?.branch ?? branch;
  return (
    <div className="chg-stage" data-lens-opening-pending="">
      <section className="chg-pane" aria-label="Explained" aria-busy="true">
        <div className="chg-in">
          {known || where ? <h1>{known?.title ?? where}</h1> : null}
          {known ? (
            <div className="chg-meta chg-people">
              {maker ? (
                <span className="chg-person">
                  <MakerFaces makers={known.makers} agents={known.agents} max={6} small />
                  <span>Built by <b>{makerNames(known.makers)}</b></span>
                </span>
              ) : <PersonComing />}
              {known.reviewerName ? (
                <span className="chg-person">
                  <MakerFace name={known.reviewerName} seed={known.reviewerAvatarSeed ?? undefined} small />
                  <span>Review by <b>{known.reviewerName}</b></span>
                </span>
              ) : known.merged ? null : <PersonComing />}
              {known.endedAt ? <span>{formatChangeWhen(known.endedAt)}</span> : null}
            </div>
          ) : null}
          {known ? (
            <div className="chg-tags">
              <span className="chg-where">
                {known.branch && !known.endedAt ? <span className="chg-branch" title={known.branch}><GitBranch aria-hidden="true" />{known.branch}</span> : null}
                <span className="chg-oid">{known.shortOid}</span>
              </span>
            </div>
          ) : null}
          {at >= 0 ? (
            <div className="chg-track-wrap">
              <ol className="chg-track" aria-label="Where it stands">
                {gates.map((gate, index) => {
                  const done = index < at || (index === at && gate.kind === "done");
                  return (
                    <li key={gate.id} className={`${done ? "is-ok" : index === at ? "is-now" : ""}${index === at && known?.gate?.stopped ? " is-stop" : ""}`}>
                      <i aria-hidden="true">{done ? <Check /> : null}</i>
                      {gate.name}
                    </li>
                  );
                })}
              </ol>
            </div>
          ) : null}
          {words ? <p className="chg-lead">{words}</p> : known ? (
            <div className="chg-unexplained">
              <p className="chg-sm">Nobody has explained this change yet.</p>
              {known.body ? <p className="chg-lead">{known.body}</p> : null}
            </div>
          ) : null}
          {known?.tickets.length ? (
            <section className="chg-section">
              <h2>{known.tickets.length === 1 ? "Ticket" : "Tickets"}</h2>
              {known.tickets.map((ticket) => (
                <div key={ticket.ref} className="chg-tl">
                  <i className="changes-status-dot" data-tone={ticketTone(ticket.status)} aria-hidden="true" />
                  <small>{ticket.ref}</small>
                  <b>{ticket.title || ticket.ref}</b>
                  <em>{formatTicketStatus(ticket.status)}</em>
                </div>
              ))}
            </section>
          ) : null}
          <PageComing className="chg-coming" shape={known ? "rows" : "text"} label="Reading change…" />
        </div>
      </section>
    </div>
  );
}
