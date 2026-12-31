import { MovingList } from "@/ui/design/motion/MovingList";
import { PageComing } from "@/ui/design/patterns/layout";
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Button, Identicon } from "@lens/plugin";
import { GitMerge } from "lucide-react";
import { MakerFaces, ProofSummary } from "./changesParts";
import { useTicketChanges, type ChangesStore, type ChangeSummary } from "./changesStore";
import { useActivity, type ActivityStore, type Commit, type Entry } from "./store";
import { ago, how, lastOf, who } from "./words";

const COMMITS_SHOWN = 6;
/** Room for the words "n earlier", and for one mark with its gap. */
const EARLIER_ROOM = 72, MARK_ROOM = 7, MOST_MARKS = 80;
type Open = ((target: string, from?: Element | null) => boolean) | null;

/** As many marks as stand side by side: the newest must never be the one that is cut off. */
function useMarksThatFit(box: RefObject<HTMLElement | null>): number {
  const [fit, setFit] = useState(MOST_MARKS);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    const measure = () => {
      const { width } = node.getBoundingClientRect();
      if (width) setFit(Math.max(10, Math.min(MOST_MARKS, Math.floor((width - EARLIER_ROOM) / MARK_ROOM))));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const size = new ResizeObserver(measure);
    size.observe(node);
    return () => size.disconnect();
  }, [box]);
  return fit;
}

/** One mark per build, oldest first. Tall passed, short failed, outline did not run, green runs. Only the latest result has a colour when it failed. */
function Builds({ builds, total, reading, readEarlier, open }: {
  builds: readonly Entry[]; total: number; reading: boolean; readEarlier: () => Promise<void>; open: Open;
}) {
  const box = useRef<HTMLElement>(null);
  const fit = useMarksThatFit(box);
  const [all, setAll] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const marks = useRef<HTMLDivElement>(null);
  const shown = all ? builds : builds.slice(-fit);
  const running = builds.filter(({ state }) => state === "running");
  const last = lastOf(builds);
  const one = shown.find(({ key }) => key === chosen) ?? running.at(-1) ?? last ?? builds.at(-1);
  const earlier = Math.max(0, total - shown.length);
  const onKeyDown = (event: KeyboardEvent) => {
    const at = shown.findIndex(({ key }) => key === one?.key);
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: shown.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = shown[Math.max(0, Math.min(shown.length - 1, to))];
    if (!next) return;
    setChosen(next.key);
    [...marks.current?.querySelectorAll<HTMLElement>("[data-key]") ?? []].find(({ dataset }) => dataset.key === next.key)?.focus();
  };
  return <section aria-label="Builds" ref={box}>
    <header>
      <h3>Builds</h3>
      {running.length ? <span data-live="">{running.length} running</span> : null}
      {last ? <span>last one {last.state} {ago(last.finishedAt ?? last.startedAt)}</span> : null}
    </header>
    {one ? <>
      <div className="activity-marks" data-all={all || undefined} ref={marks} role="group" aria-label="Builds, oldest first" onKeyDown={onKeyDown}>
        {earlier ? <button type="button" className="activity-earlier" disabled={reading} onClick={() => { setAll(true); void readEarlier(); }}>
          {reading ? "Loading…" : `${earlier} earlier`}</button> : null}
        {shown.map((entry) => {
          const says = `${entry.label}, ${who(entry)}: ${how(entry)}`;
          return <button key={entry.key} type="button" className="activity-bar" data-key={entry.key} data-state={entry.state} data-last={entry === last || undefined}
            aria-pressed={entry === one} tabIndex={entry === one ? 0 : -1} aria-label={says} title={says} onClick={() => setChosen(entry.key)}><i /></button>;
        })}
      </div>
      <div className="activity-one" aria-live="polite">
        <i className="activity-dot" data-state={one.state} data-last={one === last || undefined} />
        <span className="activity-face" title={who(one)}><Identicon seed={one.byName || one.by} /></span>
        <b title={one.label}>{one.label}</b>
        <span>{how(one)}</span>
        {one.logPath && open ? <Button size="sm" variant="ghost" className="activity-open" onClick={(event) => open(one.logPath!, event.currentTarget)}>{one.state === "running" ? "Watch" : "Open log"}</Button> : null}
      </div>
    </> : <p role="status">Nothing was built for it yet.</p>}
  </section>;
}

function Commits({
  rows,
  more,
  projectId,
  open,
  heading = "Commits",
}: {
  rows: readonly Commit[];
  more: boolean;
  projectId: string | null;
  open: Open;
  heading?: string;
}) {
  const [all, setAll] = useState(false);
  const rest = rows.length - COMMITS_SHOWN;
  return <section aria-label={heading}>
    <header><h3>{heading}</h3><span>{rows.length}{more ? "+" : ""}</span></header>
    {rows.length ? <MovingList as="ul" news="first" keys={(all ? rows : rows.slice(0, COMMITS_SHOWN)).map(({ oid }) => oid)}>{(all ? rows : rows.slice(0, COMMITS_SHOWN)).map(({ oid, at, text }) => {
      const words = <><GitMerge aria-hidden="true" /><span>{text}</span><small>{ago(at)}</small></>;
      return <li key={oid}>{open && projectId ? <button type="button" title={text} aria-haspopup="dialog"
        onClick={(event) => open(`lens://project/${projectId}/commit/${oid}`, event.currentTarget)}>{words}</button> : <div title={text}>{words}</div>}</li>;
    })}</MovingList> : <p role="status">No commit names it yet.</p>}
    {!all && rest > 0 ? <button type="button" className="activity-rest" onClick={() => setAll(true)}>{rest} more</button> : null}
  </section>;
}

function changeStatusText(change: ChangeSummary): string {
  if (change.notNeeded) return "Not needed any more";
  if (change.mergedAnotherWay) return "Merged · came in another way";
  if (change.inProgress) return "In progress";
  if (change.historical) return change.merged ? "History" : "Older branch";
  const gate = change.gate;
  if (!gate) return change.merged ? "Merged" : "Branch";
  if (gate.stopped) return gate.reason || `Stopped by ${gate.stoppedBy || "reviewer"}`;
  if (gate.waitingForAnswer) return `${gate.gateName} · Waits for your answer`;
  if (gate.turn === "You") return `${gate.gateName} · Your turn`;
  if (gate.turn) return `${gate.gateName} · ${gate.turn}`;
  return gate.reason ? `${gate.gateName} · ${gate.reason}` : gate.gateName;
}

function TicketChanges({
  rows,
  projectId,
  onOpenChange,
}: {
  rows: readonly ChangeSummary[];
  projectId: string | null;
  onOpenChange?: (change: ChangeSummary, projectId: string) => void;
}) {
  const [all, setAll] = useState(false);
  const rest = rows.length - COMMITS_SHOWN;
  return (
    <section aria-label="Changes">
      <header>
        <h3>Changes</h3>
        {rows.length > 0 ? <span>{rows.length}</span> : null}
      </header>
      {rows.length > 0 ? (
        <ul className="activity-changes">
          {(all ? rows : rows.slice(0, COMMITS_SHOWN)).map((change) => {
            const when = change.endedAt ?? change.startedAt;
            const status = changeStatusText(change);
            const tone = change.gate?.stopped
              ? "stop"
              : change.gate?.turn === "You"
                ? "you"
                : undefined;
            const content = (
              <>
                <MakerFaces makers={change.makers} agents={change.agents} max={2} />
                <span className="activity-change-body">
                  <b>{change.title}</b>
                  <em data-tone={tone}>
                    {status}
                    {change.branch ? ` · ${change.branch}` : ""}
                  </em>
                </span>
                <span className="activity-change-end">
                  <ProofSummary proofs={change.proofs} builds={change.builds} />
                  {when ? <small>{ago(when)}</small> : null}
                </span>
              </>
            );
            return (
              <li key={change.changeKey}>
                {onOpenChange && projectId ? (
                  <button
                    type="button"
                    className="activity-change-row"
                    title={change.title}
                    onClick={() => onOpenChange(change, projectId)}
                  >
                    {content}
                  </button>
                ) : (
                  <div className="activity-change-row" title={change.title}>
                    {content}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p role="status">No changes for this ticket yet.</p>
      )}
      {!all && rest > 0 ? (
        <button type="button" className="activity-rest" onClick={() => setAll(true)}>
          {rest} more
        </button>
      ) : null}
    </section>
  );
}

export function ActivityTab({
  store,
  changesStore,
  itemId,
  projectId,
  open,
  onOpenChange,
}: {
  store: ActivityStore;
  changesStore?: ChangesStore | null;
  itemId: string;
  projectId: string | null;
  open: Open;
  onOpenChange?: (change: ChangeSummary, projectId: string) => void;
}) {
  const showChanges = Boolean(changesStore);
  const { entries, total, commits, failed, reading, readEarlier, again } = useActivity(store, itemId, {
    includeCommits: !showChanges,
  });
  const ticketChanges = useTicketChanges(changesStore, itemId, projectId);
  const builds = useMemo(() => entries?.filter(({ kind }) => kind === "build") ?? null, [entries]);
  const resolvedProjectId = ticketChanges.projectId ?? projectId;
  const hasChangesList = Array.isArray(ticketChanges.changes) && ticketChanges.changes.length > 0;
  const hasCommitsList = Array.isArray(ticketChanges.commits) && ticketChanges.commits.length > 0;
  const bothSearchedEmpty =
    !ticketChanges.loading &&
    !ticketChanges.failed &&
    !ticketChanges.incomplete &&
    Array.isArray(ticketChanges.changes) &&
    ticketChanges.changes.length === 0 &&
    Array.isArray(ticketChanges.commits) &&
    ticketChanges.commits.length === 0;

  return <div className="activity-tab">
    {failed.entries ? <p role="alert">Lens could not read the builds. <button type="button" onClick={again}>Try again</button></p> : null}
    {builds ? <Builds builds={builds} total={total} reading={reading} readEarlier={readEarlier} open={open} />
      : failed.entries ? null : <PageComing label="Loading…" />}
    {showChanges ? (
      ticketChanges.loading && ticketChanges.changes === undefined ? (
        <section aria-label="Changes">
          <header><h3>Changes</h3></header>
          <PageComing label="Loading…" />
        </section>
      ) : ticketChanges.failed && ticketChanges.changes === undefined ? (
        <p role="alert">Lens could not read the changes. <button type="button" onClick={ticketChanges.reload}>Try again</button></p>
      ) : (
        <>
          {ticketChanges.failed ? (
            <p role="alert">Lens could not refresh the changes. <button type="button" onClick={ticketChanges.reload}>Try again</button></p>
          ) : ticketChanges.incomplete ? (
            <p role="alert">Some linked repositories could not be read. <button type="button" onClick={ticketChanges.reload}>Try again</button></p>
          ) : null}
          {hasChangesList ? (
            <TicketChanges
              rows={ticketChanges.changes!}
              projectId={resolvedProjectId}
              onOpenChange={onOpenChange}
            />
          ) : null}
          {hasCommitsList ? (
            <Commits
              rows={ticketChanges.commits!}
              more={ticketChanges.commitsMore}
              projectId={resolvedProjectId}
              open={open}
              heading={hasChangesList ? "Other commits" : "Commits"}
            />
          ) : null}
          {bothSearchedEmpty ? (
            <section aria-label="Changes">
              <header><h3>Changes</h3></header>
              <p role="status">No changes for this ticket yet.</p>
            </section>
          ) : null}
        </>
      )
    ) : failed.commits ? <p role="alert">Lens could not read the commits. <button type="button" onClick={again}>Try again</button></p>
      : commits?.rows ? <Commits rows={commits.rows} more={commits.more} projectId={projectId} open={open} /> : null}
  </div>;
}
