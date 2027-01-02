import { timeOfDay } from "@/ui/design/utils/dayClock";
import { StackMotion } from "@/ui/design/motion/StackMotion";
import { TicketRowsComing } from "./TicketComing";
import { agentFaceSeed } from "@/lib/ticketOwnerDisplay";
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, ListFilter } from "lucide-react";
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger, Identicon,
} from "@/ui/design/primitives";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import { formatDuration } from "@/ui/design/utils/duration";
import { CommentMic, MarkdownPathLink, MentionField, openFileInApp, PeekFor, PersonChip, ReferenceText, useDocumentNoteMentions, type MentionFieldHandle } from "@/ui/extensions/host";
import { MANUAL_UPDATE_KINDS, updateKindSpec } from "./ActionBoardLatestUpdateMark";
import { StatusRing } from "./ActionBoardShared";
import { TaskCut } from "./ActionBoardTaskOpen";
import { cleanUpdateError, parseFindingsInput } from "./ActionBoardUpdates";
import { formatActorDisplay, formatUpdateSummary, isCommitHash, statusLabel, type ActionItem } from "./actionBoardModel";
import { readActionBoardItems, useActionItemUpdates } from "./actionBoardStore";
import { FileFollowUp } from "./FileFollowUp";
import { statusChangeOf, ticketEventKindLabel, type TicketEvent } from "./ticketEvents";
import {
  dayWord, happenedFilters, happenedMatches, ticketHappenings, workWords,
  type Happening, type HappenedFilter,
} from "./ticketHappenings";
import { useBoardActivity, useBoardEvents, useReviewRounds } from "./ticketHistory";
import { useTicketOwnerDisplay } from "./ticketOwnerNames";
import { useUpdateText } from "./useActionBoardDraft";
import { wordOf } from "@/lib/boardWord";

const SHOWN = 30;
const kindWord = (kind: string) => kind === "held" ? "Sent back" : kind === "shipped" ? "Shipped" : updateKindSpec(kind).label;


/** Everything that happened on a ticket, read once for the page. */
export function useTicketHappened(item: ActionItem) {
  const history = useBoardEvents(item.id);
  const updates = useActionItemUpdates(item.id);
  const rounds = useReviewRounds(item.id);
  const work = useBoardActivity(item.id);
  const known = rounds.rows.length ? rounds.rows : item.activeReview
    ? [{ ...item.activeReview, linkId: "", state: "active", body: "", pin: item.activeReview.pin ?? null, verdict: item.activeReview.verdict ?? null,
      receipt: item.activeReview.receipt ?? null, repro: item.activeReview.repro ?? null, createdAt: item.updatedAt / 1000, updatedAt: item.updatedAt / 1000 }] : [];
  const errors = ([["the changes", history], ["the progress", updates], ["the reviews", rounds], ["the work", work]] as const)
    .filter(([, read]) => read.error).map(([what, read]) => ({ what, again: () => void read.refresh() }));
  return {
    rows: ticketHappenings(item.id, updates.updates, history.rows, known, work.rows),
    loading: history.loading || updates.loading || rounds.loading || work.loading,
    errors,
    more: work.more, paging: work.paging,
    cut: history.rows.length === 500,
    tests: work.rows.filter((row) => row.testTotals).sort((a, b) => b.timestampMs - a.timestampMs)[0]?.testTotals ?? null,
    addUpdate: updates.addUpdate,
  };
}

export type TicketHappenedRead = ReturnType<typeof useTicketHappened>;

const isAgent = (id: string) => !["", "user", "local_user", "system", "you"].includes(id.trim().toLowerCase());

function Who({ id, item, children }: { id: string; item: ActionItem; children: (name: string) => ReactNode }) {
  const display = useTicketOwnerDisplay();
  const actor = formatActorDisplay(id, (known) => display(item.egregoreProjectId, known));
  return <>{children(actor.name || "Lens")}</>;
}

/** A face at the start of a row; it peeks at whose it is. */
export function TicketFace({ id, name, projectId }: { id: string; name: string; projectId: string | null }) {
  const face = <span className="ticket-face" title={name}><Identicon seed={agentFaceSeed(name, id)} /></span>;
  return isAgent(id) ? <PeekFor openOnClick person={{ name, projectId }}>{face}</PeekFor> : face;
}

function Source({ path, children }: { path: string; children: string }) {
  return /^https?:\/\//i.test(path) ? <MarkdownPathLink href={path}>{children}</MarkdownPathLink>
    : <button type="button" title={path} onClick={() => openFileInApp(path)}>{children}</button>;
}

function Told({ row, item }: { row: Exclude<Happening, { kind: "line" | "work" }>; item: ActionItem }) {
  const display = useTicketOwnerDisplay();
  const project = item.egregoreProjectId || null;
  const review = row.kind === "review" ? row : null;
  const text = review ? review.text : row.kind === "note"
    ? formatUpdateSummary(row.event.kind, row.event.summary, (id) => display(project, id), item).text : "";
  const findings = review ? review.findings : row.kind === "note" ? row.event.detailLines ?? [] : [];
  const source = review ? review.source : row.id;
  const receipt = review?.receipt && !isCommitHash(review.receipt) ? review.receipt : null;
  return <Who id={row.who} item={item}>{(name) => <>
    {review ? <StatusRing status={review.passed ? "done" : "blocked"} /> : <TicketFace id={row.who} name={name} projectId={project} />}
    <div>
      <header>
        <b>{name}</b>
        {review ? <strong data-passed={review.passed}>{review.passed ? "passed it" : "sent it back"}</strong> : null}
        {review?.round ? <span>round {review.round}</span> : null}
        {row.kind === "note" && row.word ? <span>{row.word}</span> : null}
        {source?.startsWith("update:") && review?.passed !== false ? <FileFollowUp item={item} label={`Make a ${wordOf(item.egregoreProjectId)} of it`}
        source={source} sourceLabel={row.kind === "note" ? ticketEventKindLabel(row.event.kind) : "Review"} author={name} body={text} /> : null}
        <time title={new Date(row.at).toLocaleString()}>{timeOfDay(row.at)}</time>
      </header>
      {text ? <TaskCut cut><ReferenceText text={text} code projectId={project} /></TaskCut> : null}
      {findings.length ? <ul>{findings.map((finding, index) => <li key={index}><ReferenceText text={finding} code projectId={project} /></li>)}</ul> : null}
      {review?.repro || receipt ? <div className="ticket-happened-sources">
        {review?.repro ? <Source path={review.repro}>How to see it</Source> : null}
        {receipt ? <Source path={receipt}>The full review</Source> : null}
      </div> : null}
    </div>
  </>}</Who>;
}

/** What one change did, after the name of who did it. */
function lineWords(event: TicketEvent, item: ActionItem, display: ReturnType<typeof useTicketOwnerDisplay>): string {
  const scope = item.egregoreProjectId || "";
  const { text } = formatUpdateSummary(event.kind, event.summary, (id) => display(scope, id), item,
    (id) => readActionBoardItems().find((row) => row.id === id)?.ref ?? null);
  const change = event.kind === "status_change" ? statusChangeOf(text, scope) : null;
  if (change) return `moved it to ${statusLabel(change.to, item)}`;
  const known: [RegExp, string][] = [
    [/^Assigned to (.+)$/, "gave it to $1"], [/^Unassigned$/, "took it from its owner"], [/^Ticket created$/, "made it"],
    [/^Priority: (?:.+ → )?(.+)$/, "changed the priority to $1"], [/^Linked (.+)$/, "linked $1"], [/^Unlinked (.+)$/, "unlinked $1"],
    [/^Review requested · (.+)$/, "asked $1 for a review"], [/^Review requested$/, "asked for a review"],
  ];
  for (const [pattern, words] of known) if (pattern.test(text)) return text.replace(pattern, words);
  return text;
}

function Quiet({ row, item }: { row: Extract<Happening, { kind: "line" | "work" }>; item: ActionItem }) {
  const display = useTicketOwnerDisplay();
  const [open, setOpen] = useState(false);
  const project = item.egregoreProjectId || null;
  const time = <time title={new Date(row.at).toLocaleString()}>{timeOfDay(row.at)}</time>;
  return <Who id={row.who} item={item}>{(name) => {
    // Lens itself and the reader are no agents: they are named, without a marker.
    const who = row.who && (isAgent(row.who) ? <PersonChip name={name} projectId={project} /> : <b>{name}</b>);
    if (row.kind === "line") return <><i aria-hidden="true" /><p><span>{who} <ReferenceText text={lineWords(row.event, item, display)} projectId={project} /></span>{time}</p></>;
    return <><i aria-hidden="true" /><div>
      <p><span>{who}{" "}
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{workWords(row.group, row.rows)}<ChevronDown aria-hidden="true" /></button>
      </span>{time}</p>
      {open ? <ul>{row.rows.map((event) => <li key={event.eventId}>
        <span><ReferenceText text={event.summary} projectId={project} /></span>
        {event.testTotals ? <span>{event.testTotals.passed} passed, {event.testTotals.failed} failed</span>
          : event.exitCode != null ? <span data-passed={event.exitCode === 0}>{event.exitCode === 0 ? "passed" : "failed"}</span> : null}
        {event.durationMs != null ? <span>{formatDuration(event.durationMs, {
          inputUnit: "milliseconds", underMinute: "seconds", subSecondLabel: event.durationMs + " ms",
        })}</span> : null}
        <time>{timeOfDay(event.timestampMs)}</time>
        {event.detailLines?.map((line, index) => <p key={index}><ReferenceText text={line} projectId={project} /></p>)}
      </li>)}</ul> : null}
    </div></>;
  }}</Who>;
}

export function HappenedFilterMenu({ value, onChange }: { value: HappenedFilter; onChange: (value: HappenedFilter) => void }) {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <button type="button" className="ticket-tool" data-pressed={value !== "all" || undefined}
        aria-label={`Show: ${happenedFilters[value]}`} title={happenedFilters[value]}><ListFilter aria-hidden="true" /></button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      {(Object.keys(happenedFilters) as HappenedFilter[]).map((filter) => <DropdownMenuItem key={filter} onSelect={() => onChange(filter)}>
        <span className="lens-menu-indicator">{filter === value ? <Check aria-hidden="true" size={14} /> : null}</span>{happenedFilters[filter]}
      </DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu>;
}

export function TicketHappenedList({ item, read, filter, goTo }: {
  item: ActionItem;
  read: TicketHappenedRead;
  filter: HappenedFilter;
  /** A row to bring into view, a new object per request. */
  goTo?: { id: string } | null;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(SHOWN);
  const all = read.rows.filter((row) => happenedMatches(row, filter));
  const rows = all.slice(-shown);
  const last = rows.at(-1)?.id;
  const seen = useRef<string | undefined>(undefined);
  // The newest stands last, and is what is seen first.
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
    // Written here just now: where the page scrolls as one, it comes into view too.
    if (seen.current && seen.current !== last && ["user", "local_user"].includes(rows.at(-1)?.who ?? "")) {
      node.lastElementChild?.scrollIntoView?.({ block: "nearest" });
    }
    seen.current = last;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [last, filter, read.loading]);
  useLayoutEffect(() => {
    if (!goTo) return;
    const node = [...list.current?.querySelectorAll<HTMLElement>("[data-row]") ?? []].find((row) => row.dataset.row === goTo.id);
    node?.scrollIntoView?.({ block: "nearest" });
    node?.focus({ preventScroll: true });
  }, [goTo, read.loading]);
  // Four reads make this list. Drawn one by one they would push each other around.
  if (read.loading) return <TicketRowsComing label="Loading updates" />;
  let day = "";
  return <div ref={list} className="ticket-happened" role="region" aria-label="Updates">
    <StackMotion within={list} news="last" list={`${item.id} ${filter}`} stamp={rows.map(({ id }) => id).join("\n")} pieces={(within) => within.querySelectorAll(":scope > .ticket-happened-day")} />
    {read.errors.map(({ what, again }) => <p key={what} role="alert">Lens could not read {what}. <button type="button" onClick={again}>Try again</button></p>)}
    {all.length > rows.length || read.more ? <button type="button" className="ticket-quiet-action" disabled={read.paging} onClick={() => {
      read.more?.();
      setShown((count) => count + SHOWN);
    }}>{read.paging ? "Loading…" : "Earlier updates"}</button> : null}
    {read.cut ? <small>Lens keeps the first 500 changes.</small> : null}
    {!all.length && !read.errors.length ? <p className="ticket-nothing" role="status">
      {filter === "all" ? "Nothing has happened yet." : "None of these yet."}
    </p> : null}
    {rows.map((row) => {
      const word = dayWord(row.at);
      const heading = word === day ? null : <h4>{word}</h4>;
      day = word;
      return <div key={row.id} className="ticket-happened-day">
        {heading}
        <article data-row={row.id} data-kind={row.kind} tabIndex={-1}>
          {row.kind === "line" || row.kind === "work" ? <Quiet row={row} item={item} /> : <Told row={row} item={item} />}
        </article>
      </div>;
    })}
  </div>;
}

/** Adds progress. It goes into the updates and is written to nobody. */
export function TicketProgressBox({ item, addUpdate }: { item: ActionItem; addUpdate: TicketHappenedRead["addUpdate"] }) {
  const { text, change, posted } = useUpdateText(item.id);
  const { kind, body, findings } = text;
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement | null>(null);
  const mentionControl = useDocumentNoteMentions(item.egregoreProjectId || null).control;
  const [heard, setHeard] = useState("");
  const [error, setError] = useState<{ id: string; text: string } | null>(null);
  const post = async () => {
    if (!body.trim() || busy) return;
    setBusy(true);
    setError(null);
    const listed = kind === "held" ? parseFindingsInput(findings) : [];
    try {
      await addUpdate({ kind, body: body.trim(), ...(listed.length ? { findings: listed } : {}), source: "ui" });
      posted(text);
    } catch (cause) {
      setError({ id: item.id, text: cleanUpdateError(cause) });
    } finally {
      setBusy(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" || event.shiftKey || isImeComposing(event)) return;
    event.preventDefault();
    void post();
  };
  return <div className="ticket-say">
    {error?.id === item.id ? <p role="alert">{error.text}</p> : null}
    <div className="ticket-say-box" data-written={body.trim() || findings ? "" : undefined}>
      <MentionField
        ref={(handle: MentionFieldHandle | null) => { field.current = handle?.element ?? null; }}
        rows={1}
        autoGrow={false}
        showStatus={false}
        label="Add progress"
        placeholder={(!body && heard) || "Add progress"}
        value={body}
        disabled={busy}
        control={mentionControl}
        onChange={(next) => change({ body: next })}
        onKeyDown={onKeyDown}
      />
      {kind === "held" ? <input aria-label="What was found" placeholder="What was found, separated with commas" value={findings} disabled={busy}
        onChange={(event) => change({ findings: event.target.value })} onKeyDown={onKeyDown} /> : null}
      <footer>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="ticket-tool" disabled={busy} aria-label={`Kind of progress: ${kindWord(kind)}`}>
              {kindWord(kind)}<ChevronDown aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {[...MANUAL_UPDATE_KINDS].reverse().map((option) => <DropdownMenuItem key={option} onSelect={() => change({ kind: option })}>
              <span className="lens-menu-indicator">{option === kind ? <Check aria-hidden="true" size={14} /> : null}</span>{kindWord(option)}
            </DropdownMenuItem>)}
            <DropdownMenuLabel className="ticket-menu-note">Goes into the updates. No one is written to; for that, use Comments.</DropdownMenuLabel>
          </DropdownMenuContent>
        </DropdownMenu>
        <span />
        <CommentMic everywhere field={field} scope={item.id} value={body} busy={busy} onPreview={setHeard} onChange={(next) => change({ body: next })} />
        <Button size="sm" variant="primary" className="ticket-key" disabled={!body.trim() || busy} onClick={() => void post()}>Add</Button>
      </footer>
    </div>
  </div>;
}
