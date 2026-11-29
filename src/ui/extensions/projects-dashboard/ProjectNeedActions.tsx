import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { Check, Clock3, CornerUpLeft, ExternalLink, Send, X } from "lucide-react";
import { useDecisionCardSender } from "./DecisionDiscussSlot";
import { actionItemKind, InlineSubjectDiscussion, openReferenceOverlay, openTicketAnywhere } from "@/ui/extensions/host";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type { CommentEntryView } from "@/ports/comments/CommentsPort";
import { Button, IconButton, Identicon, Input } from "@/ui/design/primitives";
import { KeyboardHint } from "@/ui/design/patterns";
import {
  changeNeedTicket,
  deferNeedWrite,
  recordDecision,
  recordNeed,
  type ProjectsHomeNeed,
} from "./ProjectsHomeNeedsModel";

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

function Discussion({ row, threadId }: { row: ProjectsHomeNeed; threadId: string }) {
  const port = useRuntimeCommentsPort();
  const [entries, setEntries] = useState<CommentEntryView[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!port) return;
    let version = 0;
    const read = async () => {
      const current = ++version;
      try {
        const page = await port.listEntries(threadId, { limit: 20 });
        if (version === current) {
          setEntries(page.entries);
          setError("");
        }
      } catch (error) {
        if (version === current) setError(String(error));
      }
    };
    void read();
    const unsubscribe = port.subscribe((change) => {
      if (change.threadId === threadId) void read();
    });
    return () => {
      version++;
      unsubscribe();
    };
  }, [port, threadId]);
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {!port ? <p>Discussion unavailable.</p> : !entries && !error ? <p>Reading discussion…</p> : null}
      {entries?.map((entry) => (
        <div key={entry.id} className="project-need-message">
          <Identicon seed={entry.author.id || entry.author.label || "user"} />
          <div>
            <small>{entry.author.label}</small>
            <p>{entry.body}</p>
          </div>
        </div>
      ))}
      {port && (
        <Reply
          label="Reply"
          placeholder="Reply…"
          disabled={!entries || !!error}
          submit={(text) => deferNeedWrite(row, "Adding reply", () => port.appendComment(threadId, text))}
        />
      )}
    </>
  );
}

function DecisionActions({ row, body }: { row: ProjectsHomeNeed; body: Extract<ProjectsHomeNeed["body"], { kind: "decision" }> }) {
  const sender = useDecisionCardSender(body.decision);
  const answer = (given: Parameters<typeof recordDecision>[1], label: string) => {
    const who = sender?.outcomeRecipientLabel;
    const expected = {recipientKey: sender?.outcomeRecipientKey ?? null, purpose: "outcome" as const, revision: body.decision.revision + 1};
    const tell = async (): Promise<import("./projectDecisions").DecisionNotice> => {
      if (!sender) return {tone:"done",text:body.decision.ref + " recorded."};
      const result = await sender.send("", expected);
      return result.ok ? {tone:"done",text:body.decision.ref + " recorded and accepted by the bus for " + who + "."}
        : {tone:"done",text:body.decision.ref + " recorded.",notification:{detail:result.message,retry:tell}};
    };
    void recordNeed(row, label, () => recordDecision(body, given, ...(who ? [async () => { body.source.setNotice?.(await tell()); }] as const : [])));
  };
  return (
      <>
        {body.decision.context && <p>{body.decision.context}</p>}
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
  const [mode, setMode] = useState<"normal" | "return" | "later">("normal");
  const [windowTime, setWindowTime] = useState("");
  let content: ReactNode;
  if (body.kind === "decision") {
    content = <DecisionActions row={row} body={body} />;
  } else if (body.kind === "discussion") {
    content = <Discussion row={row} threadId={body.threadId} />;
  } else if (body.kind === "ticket" || body.kind === "install") {
    const ticket = body.ticket;
    const Description = body.review?.Description;
    const install = body.kind === "install";
    const review = actionItemKind(ticket) === "review";
    const brief = ticketBrief(ticket.description);
    const full = ticket.description && (
      <div className="project-need-description">
        {Description ? <Description text={ticket.description} /> : <p>{ticket.description}</p>}
      </div>
    );
    const open = (event: MouseEvent<HTMLElement>) => {
      if (openTicketAnywhere(ticket.id, "rail", event.currentTarget) !== "fallback") return;
      if (ticket.ref) openReferenceOverlay({ kind: "ticket", alias: ticket.ref });
    };
    const openButton = (
      <Button variant="outline" size="sm" type="button" title="Open this ticket on the Action Board" onClick={open}>
        <ExternalLink />
        Open
      </Button>
    );
    content = (
      <>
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
            <Button
              variant="primary"
              size="sm"
              type="button"
              title={install ? "Approve this install window" : review ? "Accept and move this ticket to Done" : "Move this ticket to Done"}
              onClick={() => changeNeedTicket(row, ticket, { kind: install ? "approve-install" : "accept" })}
            >
              <Check />
              {install ? "Go" : review ? "Accept" : "Done"}
            </Button>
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
    {body.kind === "decision" && <InlineSubjectDiscussion alias={body.decision.ref} subject={{
      kind: "decision", decisionId: body.decision.id, alias: body.decision.ref, projectId: body.decision.projectId,
    }} />}
    {(body.kind === "ticket" || body.kind === "install") && <InlineSubjectDiscussion alias={body.ticket.ref ?? body.ticket.title}
      subject={{ kind: "task", taskId: body.ticket.id, alias: body.ticket.ref ?? undefined }} />}
  </div>;
}

/** The board's four-part shape: the "Now:" paragraph and the "Left:" items, plain. */
export function ticketBrief(description: string): { now: string; left: string[] } | null {
  const lines = description.split("\n");
  const strip = (text: string) => text.replace(/\*\*|__/g, "").trim();
  const head = (line: string, word: string) => new RegExp(`^\\s*(?:\\*\\*|__)?${word}(?:\\s*\\([^)\\n]*\\))?\\s*:(?:\\*\\*|__)?\\s*(.*)$`, "i").exec(line);
  const sectionHead = /^\s*(?:---|(?:\*\*|__)?[A-Z][\w ]{0,30}(?:\s*\([^)\n]*\))?\s*:(?:\*\*|__)?)/;
  const nowAt = lines.findIndex((line) => head(line, "now"));
  const leftAt = lines.findIndex((line) => head(line, "left"));
  if (nowAt < 0 && leftAt < 0) return null;
  const nowParts: string[] = [];
  if (nowAt >= 0) {
    const firstNow = strip(head(lines[nowAt]!, "now")![1]!);
    if (firstNow) nowParts.push(firstNow);
    for (const line of lines.slice(nowAt + 1)) {
      if (!line.trim() || sectionHead.test(line)) break;
      nowParts.push(strip(line));
    }
  }
  const now = nowParts.join(" ");
  const left: string[] = [];
  if (leftAt >= 0) {
    const first = strip(head(lines[leftAt]!, "left")![1]!);
    if (first) left.push(first);
    for (const line of lines.slice(leftAt + 1)) {
      // The list runs until a blank line or the next section.
      if (!line.trim() || sectionHead.test(line)) break;
      left.push(strip(line.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "")));
    }
  }
  return now || left.length ? { now, left } : null;
}
