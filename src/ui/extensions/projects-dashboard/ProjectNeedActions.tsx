import { useMemo, useState } from "react";
import { needsOversight as readyForReview } from "@/runtime/types/boardStatus";
import { Archive, Check, ChevronRight, Clock3, CornerUpLeft, ExternalLink, Send, Ticket, X } from "lucide-react";
import {
  actionItemKind,
  CommentThreads,
  openReferenceOverlay,
  openTicketAnywhere,
  TaskDiscussionSummaries,
  ticketBrief,
  useOpenTaskTabOptional,
  useOpenTaskTabReplacing,
  useProjectCommentDelivery,
  useWholeTicket,
  type CommentSubjectInput,
  type PersistedActionItem,
} from "@/ui/extensions/host";
import { Button, IconButton, Input } from "@/ui/design/primitives";
import type { DecisionAnswer, DecisionNoteSender, DecisionNotice } from "./projectDecisions";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";
import {
  changeNeedTicket,
  recordDecision,
  recordNeed,
  type ProjectsHomeNeed,
} from "./ProjectsHomeNeedsModel";

export { ticketBrief, readyForReview };

export function NeedReply({
  label,
  placeholder = label,
  submit,
  cancel,
  disabled,
  maxLength,
  autoFocus,
}: {
  label: string;
  placeholder?: string;
  submit: (text: string) => void;
  cancel?: () => void;
  disabled?: boolean;
  maxLength?: number;
  autoFocus?: boolean;
}) {
  const [text, setText] = useState("");
  return (
    <form
      className="project-need-reply"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim() && !disabled) submit(text.trim());
      }}
    >
      <Input
        aria-label={label}
        placeholder={placeholder}
        value={text}
        maxLength={maxLength}
        autoFocus={autoFocus}
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
      />
      <IconButton
        variant="ghost"
        size="icon-sm"
        type="submit"
        disabled={!text.trim() || disabled}
        aria-label={"Submit " + label.toLowerCase()}
      >
        <Send />
      </IconButton>
      {cancel && (
        <IconButton variant="ghost" size="icon-sm" type="button" aria-label="Cancel" onClick={cancel}>
          <X />
        </IconButton>
      )}
    </form>
  );
}

const EMPTY_TASKS: readonly { id: string }[] = [];

/** The ticket rail's card discussion and C40 delivery, hosted inline on a Needs you row. */
export function TicketNeedDiscussion({
  ticket,
  threadId,
}: {
  ticket: PersistedActionItem;
  threadId?: string;
}) {
  const delivery = useProjectCommentDelivery({
    projectId: ticket.egregoreProjectId || null,
    assigneeId: ticket.assignee?.id ?? null,
  });
  const subject = useMemo<CommentSubjectInput>(
    () => ({ kind: "task", taskId: ticket.id, alias: ticket.ref ?? null, title: ticket.title }),
    [ticket.id, ticket.ref, ticket.title],
  );
  const initial = useMemo(() => (threadId ? { taskId: ticket.id, threadId } : undefined), [ticket.id, threadId]);
  const panel = (
    <CommentThreads
      subject={subject}
      presentation="card"
      label={`Comments on ${ticket.ref ?? ticket.title}`}
      delivery={delivery}
    />
  );
  if (!initial) return panel;
  return (
    <TaskDiscussionSummaries tasks={EMPTY_TASKS} initialCommentThread={initial}>
      {panel}
    </TaskDiscussionSummaries>
  );
}

export type NeedBody<Kind extends ProjectsHomeNeed["body"]["kind"]> = Extract<ProjectsHomeNeed["body"], { kind: Kind }>;

/** Sent when an answer the agent was told of is taken back. */
const TAKEN_BACK = "I took my answer back. This is open again.";

/** Records an answer to a decision and tells the agent who asked, also when it is taken back. */
export function useDecisionAnswer(row: ProjectsHomeNeed, body: NeedBody<"decision">, sender: DecisionNoteSender | null) {
  return (given: DecisionAnswer, label: string) => {
    const { ref } = body.decision;
    const who = sender?.outcomeRecipientLabel;
    const unreachable = sender?.outcomeUnreachableReason ?? null;
    const expected = { recipientKey: sender?.outcomeRecipientKey ?? null, purpose: "outcome" as const, revision: body.decision.revision + 1 };
    let told: DecisionNotice = { tone: "done", text: `${ref} recorded.`, ...(unreachable && { text: `${ref} recorded. Not sent: ${unreachable}`, unsent: unreachable }) };
    const tell = async (): Promise<DecisionNotice> => {
      const result = await sender!.send("", expected);
      told = result.ok
        ? { tone: "done", text: `${ref} recorded and sent to ${who}.`, to: who! }
        : { tone: "done", text: `${ref} recorded.`, notification: { detail: result.message, retry: tell } };
      return told;
    };
    const afterRecorded = who || unreachable ? [async () => {
      if (who) await tell();
      body.source.setNotice?.(told);
    }] as const : [] as const;
    return recordNeed(row, label, async () => {
      const undo = await recordDecision(body, given, ...afterRecorded);
      return { told, ...(undo && { undo: async (current?: ProjectOpenDecisions) => {
        await undo(current);
        if (!told.to) return;
        const sent = await sender!.send(TAKEN_BACK);
        if (!sent.ok) throw new Error(`It is open again, but ${told.to} was not told: ${sent.message}`);
      } }) };
    });
  };
}

function useOpenNeedTicket() {
  const openTaskTab = useOpenTaskTabOptional();
  const openTaskTabReplacing = useOpenTaskTabReplacing();
  return (ticket: PersistedActionItem, from: HTMLElement, threadId?: string) => {
    if (ticket.ref && openReferenceOverlay({ kind: "ticket", alias: ticket.ref, from, threadRef: threadId })) return;
    if (!threadId && openTicketAnywhere(ticket.id, "popup", from) !== "fallback") return;
    if (ticket.ref) {
      if (threadId && openTaskTabReplacing) {
        openTaskTabReplacing(ticket.ref, null, threadId);
        return;
      }
      if (openTaskTab) {
        openTaskTab(ticket.ref);
        return;
      }
      if (threadId && openTicketAnywhere(ticket.id, "rail", from) !== "fallback") return;

    } else if (threadId) {
      openTicketAnywhere(ticket.id, "rail", from);
    }
  };
}

export function OpenNeedTicket({ ticket, threadId }: { ticket: PersistedActionItem; threadId?: string }) {
  const openTicket = useOpenNeedTicket();
  return (
    <Button
      variant="outline"
      size="sm"
      type="button"
      data-opens-ticket=""
      title="Open this ticket on the Action Board"
      onClick={(event) => openTicket(ticket, event.currentTarget, threadId)}
    >
      <ExternalLink />
      Open
    </Button>
  );
}

/** More than this is folded: the card stays a card. */
const LONG_TEXT = 420;

/** The ticket something is about, by its title. */
export function AboutTicket({ ticket }: { ticket: PersistedActionItem }) {
  const openTicket = useOpenNeedTicket();
  return <Button variant="ghost" size="sm" title="Open this ticket" onClick={(event) => openTicket(ticket, event.currentTarget)}>
    <Ticket aria-hidden="true" /><span>{ticket.title}</span><ChevronRight aria-hidden="true" />
  </Button>;
}

/** What a ticket says to whoever has to decide about it. */
export function TicketNeedText({ body }: { body: NeedBody<"ticket" | "install"> }) {
  const { state, ticket: whole } = useWholeTicket(body.ticket, read => read);
  const ticket = whole ?? body.ticket;
  const Description = body.review?.Description;
  const install = body.kind === "install";
  const ready = readyForReview(ticket.status);
  const changed = ticket.metadata?.what_changed;
  const latest = ticket.latestUpdate?.body.trim();
  const howToTest = ticket.metadata?.how_to_test;
  const brief = ticketBrief(ticket.description);
  const full = state !== "whole" ? <p>{state === "loading" ? "Loading the text…" : "The text could not be loaded."}</p> : ticket.description && (
    <div className="project-need-description">
      {Description ? <Description text={ticket.description} /> : <p>{ticket.description}</p>}
    </div>
  );
  return (
    <>
      {ready && <>
        {typeof changed === "string" && changed.trim()
          ? <p><strong>What changed</strong> {changed}</p>
          : latest && latest !== brief?.now && <p><strong>Latest update</strong> {latest}</p>}
        {typeof howToTest === "string" && howToTest.trim() && <p><strong>How to test</strong> {howToTest}</p>}
      </>}
      {brief ? (
        // The board's Now / Left first; the whole ticket stays one click away.
        <div className="project-need-brief" data-testid="project-need-brief">
          {brief.now && <p><strong>Now</strong> {brief.now}</p>}
          {brief.left.length > 0 && (
            <div>
              <strong>Left</strong>
              {brief.left.length === 1 ? <span> {brief.left[0]}</span> : (
                <ol>{brief.left.map((line, index) => <li key={index}>{line}</li>)}</ol>
              )}
            </div>
          )}
          {full && <details className="project-need-full"><summary>Full ticket</summary>{full}</details>}
        </div>
      ) : full && ticket.description.length > LONG_TEXT ? (
        <details className="project-need-full"><summary>Full ticket</summary>{full}</details>
      ) : full}
      {install && ticket.scheduledStart && (
        <p>
          <Clock3 /> {ticket.scheduledStart.replace("T", " ")}
        </p>
      )}
    </>
  );
}

/** Accept, send back, install now or later, or open: whatever this ticket waits for. */
export function TicketNeedButtons({ row, body, asker = row.askedBy }: {
  row: ProjectsHomeNeed; body: NeedBody<"ticket" | "install">;
  /** How the one who asked is named here. */
  asker?: string | null;
}) {
  const [mode, setMode] = useState<"normal" | "return" | "later">("normal");
  const [windowTime, setWindowTime] = useState("");
  const ticket = body.ticket;
  const install = body.kind === "install";
  const ready = readyForReview(ticket.status);
  const review = ready || actionItemKind(ticket) === "review";
  return !body.review ? (
    <p>Ticket actions are unavailable.</p>
  ) : mode === "return" ? (
    <NeedReply
      label="Reason"
      placeholder="Reason, in one line…"
      maxLength={500}
      cancel={() => setMode("normal")}
      submit={(reason) => changeNeedTicket(row, ticket, { kind: "return", reason })}
    />
  ) : mode === "later" ? (
    <form
      className="project-need-actions"
      onSubmit={(event) => {
        event.preventDefault();
        if (new Date(windowTime).getTime() > Date.now())
          changeNeedTicket(row, ticket, { kind: "later", time: windowTime });
      }}
    >
      <Input
        type="datetime-local"
        aria-label="Next install window"
        value={windowTime}
        onChange={(event) => setWindowTime(event.target.value)}
      />
      <Button
        variant="outline"
        size="sm"
        type="submit"
        disabled={!(new Date(windowTime).getTime() > Date.now())}
      >
        Save window
      </Button>
      <Button variant="outline" size="sm" type="button" onClick={() => setMode("normal")}>
        Cancel
      </Button>
    </form>
  ) : (
    <div className="project-need-actions">
      {(install || ready) && <Button
        variant="primary"
        size="sm"
        type="button"
        title={install ? "Approve this install window" : review ? "Accept and move this ticket to Done" : "Move this ticket to Done"}
        onClick={() => changeNeedTicket(row, ticket, { kind: install ? "approve-install" : "accept" })}
      >
        <Check />
        {install ? "Go" : review ? "Accept" : "Done"}
      </Button>}
      <OpenNeedTicket ticket={ticket} />
      {(install || review) && <Button
        variant="outline"
        size="sm"
        type="button"
        title={
          install
            ? "Choose the next install window"
            : asker
              ? "Return to " + asker
              : "Return to active work, unassigned"
        }
        onClick={() => setMode(install ? "later" : "return")}
      >
        {install ? <Clock3 /> : <CornerUpLeft />}
        {install ? "Later" : "Send back"}
      </Button>}
    </div>
  );
}

type ArchivePrompt = NeedBody<"archive">["prompt"];

export function ArchiveNeedButtons({ row, prompt }: { row: ProjectsHomeNeed; prompt: ArchivePrompt }) {
  return <>
    <Button variant="outline" size="sm" onClick={() => void recordNeed(row, "Archived", prompt.archive)}>
      <Archive/>Archive
    </Button>
    <Button variant="outline" size="sm" title="Ask again in five days"
      onClick={() => void recordNeed(row, "Kept · asks again in 5 days", prompt.keep)}>
      <Clock3/>Keep
    </Button>
  </>;
}
