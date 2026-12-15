import { useMemo, useState, type ReactNode } from "react";
import { Check, Clock3, CornerUpLeft, ExternalLink, Send, X } from "lucide-react";
import { useDecisionCardSender } from "./DecisionDiscussSlot";
import {
  actionItemKind,
  CommentThreads,
  InlineSubjectDiscussion,
  openReferenceOverlay,
  openTicketAnywhere,
  ReferenceText,
  TaskDiscussionSummaries,
  ticketBrief,
  useOpenTaskTabOptional,
  useOpenTaskTabReplacing,
  useProjectCommentDelivery,
  type CommentSubjectInput,
  type PersistedActionItem,
} from "@/ui/extensions/host";
import { Button, IconButton, Input } from "@/ui/design/primitives";
import { KeyboardHint } from "@/ui/design/patterns";
import {
  changeNeedTicket,
  recordDecision,
  recordNeed,
  type ProjectsHomeNeed,
} from "./ProjectsHomeNeedsModel";

export { ticketBrief };

export function readyForReview(status: string) {
  return status === "ready" || status === "ready_for_earl";
}

function Reply({
  label,
  placeholder = label,
  submit,
  cancel,
  disabled,
  maxLength,
}: {
  label: string;
  placeholder?: string;
  submit: (text: string) => void;
  cancel?: () => void;
  disabled?: boolean;
  maxLength?: number;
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
function TicketNeedDiscussion({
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

function DecisionActions({ row, body }: { row: ProjectsHomeNeed; body: Extract<ProjectsHomeNeed["body"], { kind: "decision" }> }) {
  const sender = useDecisionCardSender(body.decision);
  const answer = (given: Parameters<typeof recordDecision>[1], label: string) => {
    const who = sender?.outcomeRecipientLabel;
    const unreachable = sender?.outcomeUnreachableReason ?? null;
    const expected = {recipientKey: sender?.outcomeRecipientKey ?? null, purpose: "outcome" as const, revision: body.decision.revision + 1};
    const tell = async (): Promise<import("./projectDecisions").DecisionNotice> => {
      if (!sender) return {tone:"done",text:body.decision.ref + " recorded."};
      const result = await sender.send("", expected);
      return result.ok ? {tone:"done",text:body.decision.ref + " recorded and sent to " + who + "."}
        : {tone:"done",text:body.decision.ref + " recorded.",notification:{detail:result.message,retry:tell}};
    };
    const afterRecorded = who
      ? [async () => { body.source.setNotice?.(await tell()); }] as const
      : unreachable
        ? [async () => { body.source.setNotice?.({ tone: "done", text: `${body.decision.ref} recorded. Not sent: ${unreachable}` }); }] as const
        : [] as const;
    void recordNeed(row, label, () => recordDecision(body, given, ...afterRecorded));
  };
  return (
      <>
        {body.decision.context && <p><ReferenceText text={body.decision.context} projectId={body.decision.projectId} /></p>}
        <div className="project-need-options">
          {body.decision.options.map((option) => (
            <Button
              variant="outline"
              size="sm"
              key={option.key}
              type="button"
              disabled={!body.source.answer}
              onClick={() => answer({ kind: "option", key: option.key }, option.key + " · " + option.label)}
            >
              <strong>
                <KeyboardHint>{option.key}</KeyboardHint>
                {option.label}
              </strong>
              {option.description && <span className="project-need-option-description">{option.description}</span>}
            </Button>
          ))}
        </div>
        <Reply
          label="Answer"
          placeholder="Or write an answer…"
          disabled={!body.source.answer}
          submit={(text) => answer({ kind: "text", text }, "Answer recorded")}
        />
      </>
);
}

export function ProjectNeedActions({ row }: { row: ProjectsHomeNeed }) {
  const body = row.body;
  const openTaskTab = useOpenTaskTabOptional();
  const openTaskTabReplacing = useOpenTaskTabReplacing();
  const [mode, setMode] = useState<"normal" | "return" | "later">("normal");
  const [windowTime, setWindowTime] = useState("");
  const openTicket = (ticket: PersistedActionItem, from: HTMLElement, threadId?: string) => {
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
  let content: ReactNode;
  if (body.kind === "decision") {
    content = <DecisionActions row={row} body={body} />;
  } else if (body.kind === "discussion") {
    const ticket = body.ticket;
    content = (
      <>
        <div className="project-need-actions">
          <Button
            variant="outline"
            size="sm"
            type="button"
            title="Open this ticket on the Action Board"
            onClick={(event) => openTicket(ticket, event.currentTarget, body.threadId)}
          >
            <ExternalLink />
            Open
          </Button>
        </div>
        <TicketNeedDiscussion ticket={ticket} threadId={body.threadId} />
      </>
    );
  } else if (body.kind === "ticket" || body.kind === "install") {
    const ticket = body.ticket;
    const Description = body.review?.Description;
    const install = body.kind === "install";
    const ready = readyForReview(ticket.status);
    const review = ready || actionItemKind(ticket) === "review";
    const changed = ticket.metadata?.what_changed;
    const latest = ticket.latestUpdate?.body.trim();
    const howToTest = ticket.metadata?.how_to_test;
    const brief = ticketBrief(ticket.description);
    const full = ticket.description && (
      <div className="project-need-description">
        {Description ? <Description text={ticket.description} /> : <p>{ticket.description}</p>}
      </div>
    );
    const openButton = (
      <Button
        variant="outline"
        size="sm"
        type="button"
        title="Open this ticket on the Action Board"
        onClick={(event) => openTicket(ticket, event.currentTarget)}
      >
        <ExternalLink />
        Open
      </Button>
    );
    content = (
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
        ) : full}
        {install && ticket.scheduledStart && (
          <p>
            <Clock3 /> {ticket.scheduledStart.replace("T", " ")}
          </p>
        )}
        {!body.review ? (
          <p>Ticket actions are unavailable.</p>
        ) : mode === "return" ? (
          <Reply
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
            {openButton}
            {(install || review) && <Button
              variant="outline"
              size="sm"
              type="button"
              title={
                install
                  ? "Choose the next install window"
                  : row.askedBy
                    ? "Return to " + row.askedBy
                    : "Return to active work, unassigned"
              }
              onClick={() => setMode(install ? "later" : "return")}
            >
              {install ? <Clock3 /> : <CornerUpLeft />}
              {install ? "Later" : "Send back"}
            </Button>}
          </div>
        )}
      </>
    );
  }
  return <div className="project-need-detail">{content}
    {body.kind === "decision" && <InlineSubjectDiscussion decisionAsker={body.decision.asker} alias={body.decision.ref} subject={{
      kind: "decision", decisionId: body.decision.id, alias: body.decision.ref, projectId: body.decision.projectId,
    }} />}
    {(body.kind === "ticket" || body.kind === "install") && (
      <TicketNeedDiscussion ticket={body.ticket} />
    )}
  </div>;
}
